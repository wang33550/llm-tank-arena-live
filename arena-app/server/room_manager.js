'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { Worker } = require('worker_threads');
const { computeLineDiff } = require('./ai_sandbox');
const { MAP_PRESETS, resolveBoardSize } = require('./sim_engine');
const {
  getRoundWeight,
  aggregateStandings,
  computeHonors,
  buildPlayerDiagnostic,
} = require('./scoring');

const WORKER_PATH = path.join(__dirname, 'sim_worker.js');
const DATA_DIR = path.join(__dirname, '..', 'data', 'matches');
const MAX_ROOM_SEATS = 32;
const PACKED_WEAPONS = ['Default', 'Laser', 'FragBomb', 'GatlingGun', 'HomingMissile', 'DeathRay', 'Mines', 'RCMissile', 'WallBreaker', 'Tribullet', 'ExtendedMag'];
const WEAPON_INDEX = Object.fromEntries(PACKED_WEAPONS.map((w, i) => [w, i]));

function packGameForClient(header, gameResult, fps = 30) {
  const seats = (header.players || []).map(p => p.seatId);
  const packedFrames = (gameResult.frames || []).map(f => {
    const tMap = new Map((f.tanks || []).map(t => [t.seatId, t]));
    const tanksPacked = seats.map(sid => {
      const t = tMap.get(sid);
      if (!t) return [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 99, 6, 6, 100, 0];
      return [
        t.x,
        t.y,
        t.a,
        t.alive ? 1 : 0,
        WEAPON_INDEX[t.weapon] ?? 0,
        t.danger || 0,
        t.kills || 0,
        t.frame || 0,
        t.keys || 0,
        t.speed || 0,
        t.minPx ?? 99,
        t.ammo ?? 6,
        t.capacity ?? 6,
        t.reloadPct ?? 100,
        t.shield ? 1 : 0,
      ];
    });
    const powerupsPacked = (f.powerups || []).map(p => [
      p[0],
      p[1],
      typeof p[2] === 'number' ? p[2] : (WEAPON_INDEX[p[2]] ?? 0),
      p[3] || 0,
    ]);
    const arr = [
      f.t,
      tanksPacked,
      f.bullets || [],
      f.missiles || [],
      f.mines || [],
      powerupsPacked,
      f.frags || [],
      f.rays || [],
      f.debris || [],
    ];
    if ((f.wbLines && f.wbLines.length) || f.zone || f.powerupPreview) {
      arr.push(f.wbLines || []);
    }
    if (f.zone || f.powerupPreview) {
      arr.push(f.zone || null);
    }
    if (f.powerupPreview) {
      arr.push(f.powerupPreview);
    }
    return arr;
  });

  return {
    format: 'packed_v1',
    fps,
    header,
    seats,
    weapons: PACKED_WEAPONS,
    frames: packedFrames,
    sfx: gameResult.sfxEvents || [],
    killFeed: gameResult.killFeed || [],
    events: gameResult.matchEvents || [],
    wallSnapshots: gameResult.wallSnapshots || [],
    standings: gameResult.standings || [],
    actionTape: gameResult.actionTape || null,
  };
}

function buildPackedWireCache(pack) {
  const jsonBuf = Buffer.from(JSON.stringify(pack), 'utf8');
  const gzBuf = jsonBuf.length >= 1024 ? zlib.gzipSync(jsonBuf, { level: 6 }) : null;
  return { pack, jsonBuf, gzBuf };
}

function buildIntroPack(packed, introFrames = 150) {
  if (!packed || !Array.isArray(packed.frames) || packed.frames.length <= introFrames) {
    return { ...packed, isPartialIntro: false };
  }
  const cutoffSec = (packed.frames[introFrames - 1]?.[0] ?? 5.0) + 0.25;
  return {
    format: packed.format,
    fps: packed.fps,
    header: packed.header,
    seats: packed.seats,
    weapons: packed.weapons,
    frames: packed.frames.slice(0, introFrames),
    sfx: (packed.sfx || []).filter(s => s[0] <= cutoffSec),
    killFeed: (packed.killFeed || []).filter(k => k.t <= cutoffSec),
    events: (packed.events || []).filter(e => e.t <= cutoffSec),
    wallSnapshots: (packed.wallSnapshots || []).filter(w => w.t <= cutoffSec),
    standings: packed.standings || [],
    isPartialIntro: true,
  };
}

function genCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 6; i++) out += chars[crypto.randomInt(chars.length)];
  return out;
}

function genToken() {
  return crypto.randomBytes(16).toString('hex');
}

const WORKER_LIMITS = { maxOldGenerationSizeMb: 384, stackSizeMb: 4 };

function runWorkerTask(type, payload, onProgress = null) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_PATH, { resourceLimits: WORKER_LIMITS });
    const id = 1;
    let settled = false;
    worker.on('message', msg => {
      if (settled) return;
      if (msg && msg.progress) {
        if (onProgress) onProgress(msg);
        return;
      }
      settled = true;
      worker.terminate().catch(() => {});
      if (msg.ok) resolve(msg.result);
      else reject(new Error(msg.error || 'Worker task error'));
    });
    worker.on('error', err => {
      if (settled) return;
      settled = true;
      worker.terminate().catch(() => {});
      reject(err);
    });
    worker.on('exit', code => {
      if (!settled && code !== 0) {
        settled = true;
        reject(new Error(`Worker exited with code ${code}`));
      }
    });
    worker.postMessage({ id, type, payload });
  });
}

function createRoundWorkerPool(maxWorkers = 1) {
  const limit = Math.max(1, Number(maxWorkers) || 1);
  const slots = [];
  const waiters = [];
  let nextTaskId = 1;
  let closed = false;

  const ensureWorker = slot => {
    if (slot.worker) return slot.worker;
    const worker = new Worker(WORKER_PATH, { resourceLimits: WORKER_LIMITS });
    slot.worker = worker;

    const failActive = err => {
      const task = slot.activeTask;
      slot.activeTask = null;
      slot.busy = false;
      if (slot.worker === worker) slot.worker = null;
      if (task) task.reject(err);
      if (!closed) dispatchNext(slot);
    };

    worker.on('message', msg => {
      const task = slot.activeTask;
      if (!task || !msg || msg.id !== task.id) return;
      if (msg.progress) {
        if (task.onProgress) task.onProgress(msg);
        return;
      }
      slot.activeTask = null;
      slot.busy = false;
      if (msg.ok) task.resolve(msg.result);
      else task.reject(new Error(msg.error || 'Worker task error'));
      if (!closed) dispatchNext(slot);
    });

    worker.on('error', err => {
      worker.terminate().catch(() => {});
      failActive(err);
    });

    worker.on('exit', code => {
      if (closed) {
        if (slot.worker === worker) slot.worker = null;
        return;
      }
      failActive(new Error(`Worker exited unexpectedly with code ${code}`));
    });

    return worker;
  };

  const dispatchToSlot = (slot, task) => {
    slot.busy = true;
    slot.activeTask = task;
    try {
      const worker = ensureWorker(slot);
      worker.postMessage({ id: task.id, type: task.type, payload: task.payload });
    } catch (err) {
      slot.activeTask = null;
      slot.busy = false;
      task.reject(err);
    }
  };

  const dispatchNext = slot => {
    if (closed || slot.busy || !waiters.length) return;
    const nextTask = waiters.shift();
    dispatchToSlot(slot, nextTask);
  };

  return {
    run(type, payload, onProgress = null) {
      if (closed) return Promise.reject(new Error('Round worker pool already closed'));
      return new Promise((resolve, reject) => {
        const task = { id: nextTaskId++, type, payload, onProgress, resolve, reject };
        let target = slots.find(s => !s.busy);
        if (!target && slots.length < limit) {
          target = { worker: null, busy: false, activeTask: null };
          slots.push(target);
        }
        if (target) dispatchToSlot(target, task);
        else waiters.push(task);
      });
    },
    busyCount() {
      return slots.reduce((n, s) => n + (s.busy ? 1 : 0), 0) + waiters.length;
    },
    close() {
      if (closed) return;
      closed = true;
      const err = new Error('Round worker pool closed');
      while (waiters.length) {
        const w = waiters.shift();
        w.reject(err);
      }
      for (const s of slots) {
        if (s.activeTask) {
          const t = s.activeTask;
          s.activeTask = null;
          t.reject(err);
        }
        s.busy = false;
        if (s.worker) {
          const w = s.worker;
          s.worker = null;
          w.terminate().catch(() => {});
        }
      }
      slots.length = 0;
    },
  };
}

class RoomManager {
  constructor(opts = {}) {
    this.rooms = new Map();
    this.sockets = new Map(); // roomCode -> Set<{ ws, token }>
    this.disconnectGraceMs = Number.isFinite(Number(opts.disconnectGraceMs))
      ? Math.max(20, Number(opts.disconnectGraceMs))
      : 3000;
    this.emptyRoomTtlMs = Number.isFinite(Number(opts.emptyRoomTtlMs))
      ? Math.max(100, Number(opts.emptyRoomTtlMs))
      : 2 * 60 * 60 * 1000;
    this.finishedRoomTtlMs = Number.isFinite(Number(opts.finishedRoomTtlMs))
      ? Math.max(100, Number(opts.finishedRoomTtlMs))
      : 6 * 60 * 60 * 1000;
    this.idleRoomTtlMs = Number.isFinite(Number(opts.idleRoomTtlMs))
      ? Math.max(100, Number(opts.idleRoomTtlMs))
      : 12 * 60 * 60 * 1000;
    this.disconnectTimers = new Map(); // `${code}:${token}` -> Timeout
    this.gcTimer = setInterval(() => {
      try { this.cleanupStaleRooms(); } catch (_) {}
    }, 15 * 60 * 1000);
    if (this.gcTimer.unref) this.gcTimer.unref();
  }

  _touchRoom(room) {
    if (room) room.lastActivityAt = Date.now();
  }

  cleanupStaleRooms(now = Date.now()) {
    let evicted = 0;
    for (const [code, room] of this.rooms.entries()) {
      if (room.phase === 'ROUND_RUNNING') continue;
      const set = this.sockets.get(code);
      if (set && set.size > 0) continue;

      const occupied = room.seats.filter(s => !!s.playerToken).length;
      const spectators = room.spectators ? room.spectators.size : 0;
      const lastAct = room.lastActivityAt || room.createdAt || now;
      const isEmptyExpired = occupied === 0 && spectators === 0 && (now - lastAct) >= this.emptyRoomTtlMs;
      const isFinishedExpired = room.phase === 'FINISHED' && (now - (room.finishedAt || lastAct)) >= this.finishedRoomTtlMs;
      const isIdleExpired = (now - lastAct) >= this.idleRoomTtlMs;

      if (isEmptyExpired || isFinishedExpired || isIdleExpired) {
        if (room.iterationTimer) {
          clearTimeout(room.iterationTimer);
          room.iterationTimer = null;
        }
        room.prefetchedPacks?.clear();
        room.liveState = null;
        room.rounds = [];
        this.rooms.delete(code);
        this.sockets.delete(code);
        evicted += 1;
      }
    }
    return evicted;
  }

  _clearDisconnectTimer(code, token) {
    const key = `${code}:${token}`;
    const timer = this.disconnectTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.disconnectTimers.delete(key);
    }
  }

  _closeTokensSockets(code, token, closeCode = 4001, reason = 'Left room') {
    const set = this.sockets.get(code);
    if (!set) return;
    for (const c of [...set]) {
      if (c.token === token) {
        set.delete(c);
        try { c.ws.close(closeCode, reason); } catch (_) {}
      }
    }
  }

  destroy() {
    if (this.gcTimer) {
      clearInterval(this.gcTimer);
      this.gcTimer = null;
    }
    for (const timer of this.disconnectTimers.values()) {
      clearTimeout(timer);
    }
    this.disconnectTimers.clear();
    for (const room of this.rooms.values()) {
      if (room.iterationTimer) {
        clearTimeout(room.iterationTimer);
        room.iterationTimer = null;
      }
    }
  }

  createRoom(opts = {}) {
    let code = genCode();
    while (this.rooms.has(code)) code = genCode();

    const rawSeats = opts.initialSeats == null || opts.initialSeats === '' ? 4 : Number(opts.initialSeats);
    if (!Number.isFinite(rawSeats) || !Number.isInteger(rawSeats) || rawSeats < 2 || rawSeats > MAX_ROOM_SEATS) {
      throw new Error(`初始席位人数须为 2 至 ${MAX_ROOM_SEATS} 之间的整数。`);
    }
    const initialSeats = rawSeats;
    const iterMinRaw = Number(opts.iterationMinutes);
    const iterationMinutes = Number.isFinite(iterMinRaw)
      ? Math.max(0.01, Math.min(60, iterMinRaw))
      : 60;
    const maxGameSecRaw = Number(opts.maxGameSec);
    const maxGameSec = Number.isFinite(maxGameSecRaw)
      ? Math.max(5, Math.min(120, maxGameSecRaw))
      : 120;
    const gamesPerRoundRaw = Number(opts.gamesPerRound);
    const gamesPerRound = Number.isFinite(gamesPerRoundRaw)
      ? Math.max(1, Math.min(30, Math.round(gamesPerRoundRaw)))
      : 10;
    const overtimeMaxSecRaw = Number(opts.overtimeMaxSec);
    const overtimeMaxSec = Number.isFinite(overtimeMaxSecRaw)
      ? Math.max(3, Math.min(60, overtimeMaxSecRaw))
      : (maxGameSec >= 30 ? 45 : Math.max(4, Math.round(maxGameSec)));
    const mapSize = opts.mapSize && MAP_PRESETS[opts.mapSize] ? opts.mapSize : 'auto';

    const hostToken = genToken();
    const hostNickname = String(opts.nickname || '房主').trim().slice(0, 18) || '房主';

    const seats = [];
    for (let i = 1; i <= initialSeats; i++) {
      seats.push(this._makeEmptySeat(i));
    }
    seats[0].playerToken = hostToken;
    seats[0].nickname = hostNickname;
    seats[0].tankName = `${hostNickname}-Tank`;
    seats[0].isHost = true;
    seats[0].shareSourceAfterMatch = opts.shareSourceAfterMatch === true;
    if (opts.skinUrl) seats[0].skinUrl = String(opts.skinUrl).slice(0, 120);

    const nowTs = Date.now();
    const room = {
      code,
      createdAt: nowTs,
      lastActivityAt: nowTs,
      finishedAt: null,
      baseSeed: crypto.randomInt(1000, 90000),
      hostToken,
      phase: 'LOBBY', // LOBBY | ROUND_RUNNING | ITERATING | FINISHED
      currentRound: 1, // 1..4
      maxRounds: 4,
      gamesPerRound,
      config: {
        iterationMinutes,
        maxGameSec,
        powerupsOn: opts.powerupsOn !== false,
        magazineOn: Boolean(opts.magazineOn),
        dynamicZoneOn: opts.dynamicZoneOn !== false,
        progressiveScoring: !!opts.progressiveScoring,
        overtimeOn: opts.overtimeOn !== false,
        overtimeMaxSec,
        mapSize,
        interGameDelayMs: Number.isFinite(Number(opts.interGameDelayMs)) ? Number(opts.interGameDelayMs) : 2200,
      },
      playbackSpeed: 1,
      skipGameFlag: false,
      iterationDeadline: null,
      iterationTimer: null,
      seats,
      nextSeatId: initialSeats + 1,
      spectators: new Map(), // token -> { nickname }
      rounds: [], // [{ roundNo, games: [...] }]
      activeRound: null, // live in-progress round for intra-round live standings
      prefetchedPacks: new Map(), // `${roundNo}:${gameNo}` -> { header, gameResult, packed, wireCache }
      liveState: null, // current game snapshot header + last frame
      honors: [],
      archivePath: null,
    };

    this.rooms.set(code, room);
    this.sockets.set(code, new Set());
    return { room, token: hostToken, seatId: 1 };
  }

  _makeEmptySeat(seatId) {
    return {
      seatId,
      playerToken: null,
      isHost: false,
      nickname: '',
      tankName: `Tank #${seatId}`,
      baseModel: 'Claude',
      aiBrand: 'Claude',
      aiModel: '',
      skinUrl: null,
      iterationNote: '',
      currentVersion: 0,
      versions: {}, // roundVersion (0..3) -> { version, code, baseModel, tankName, iterationNote, uploadedAt, diffStats, preflight }
      preflight: null,
      ready: false,
      connected: false,
      shareSourceAfterMatch: false,
    };
  }

  getRoom(code) {
    return this.rooms.get(String(code || '').trim().toUpperCase()) || null;
  }

  joinRoom(code, opts = {}) {
    const room = this.getRoom(code);
    if (!room) throw new Error('房间不存在或已失效。');

    const nickname = String(opts.nickname || '共创者').trim().slice(0, 18) || '共创者';
    const reqToken = opts.token ? String(opts.token) : null;
    const role = opts.role === 'spectator' ? 'spectator' : 'player';

    if (reqToken) {
      if (role !== 'spectator') {
        const existing = room.seats.find(s => s.playerToken === reqToken);
        if (existing) {
          existing.connected = true;
          if (opts.nickname) existing.nickname = nickname;
          this._touchRoom(room);
          this.broadcastRoomState(room);
          return { room, token: reqToken, role: 'player', seatId: existing.seatId };
        }
      }
      if (role !== 'player' && room.spectators.has(reqToken)) {
        this._touchRoom(room);
        return { room, token: reqToken, role: 'spectator', seatId: null };
      }
    }

    if (role === 'spectator' || (room.phase !== 'LOBBY' && room.phase !== 'ITERATING')) {
      const token = genToken();
      room.spectators.set(token, { nickname });
      this._touchRoom(room);
      this.broadcastRoomState(room);
      return { room, token, role: 'spectator', seatId: null };
    }

    const empty = room.seats.find(s => !s.playerToken);
    if (!empty) {
      throw new Error('当前房间席位已满！请联系房主点击「+ 扩容席位」，或选择以观战身份进入。');
    }

    const token = genToken();
    empty.playerToken = token;
    empty.nickname = nickname;
    empty.tankName = `${nickname}-Tank`;
    empty.connected = true;
    empty.shareSourceAfterMatch = opts.shareSourceAfterMatch === true;
    if (opts.skinUrl) empty.skinUrl = String(opts.skinUrl).slice(0, 120);
    if (!room.hostToken) {
      empty.isHost = true;
      room.hostToken = token;
    }
    this._touchRoom(room);
    this.broadcastRoomState(room);
    return { room, token, role: 'player', seatId: empty.seatId };
  }

  leaveRoom(code, token) {
    const room = this.getRoom(code);
    if (!room || !token) return { ok: true, alreadyLeft: true };

    this._touchRoom(room);
    this._touchRoom(room);
    this._clearDisconnectTimer(room.code, token);
    this._closeTokensSockets(room.code, token, 4001, 'Left room');

    if (room.spectators.has(token)) {
      room.spectators.delete(token);
      this.broadcastRoomState(room);
      return { ok: true, role: 'spectator' };
    }

    const seatIdx = room.seats.findIndex(s => s.playerToken === token);
    if (seatIdx >= 0) {
      const seatId = room.seats[seatIdx].seatId;
      const wasHost = room.seats[seatIdx].isHost || room.hostToken === token;
      room.seats[seatIdx] = this._makeEmptySeat(seatId);

      if (wasHost) {
        const nextHost = room.seats.find(s => !!s.playerToken) || null;
        if (nextHost) {
          nextHost.isHost = true;
          room.hostToken = nextHost.playerToken;
        } else {
          room.hostToken = null;
        }
      }

      if (room.phase === 'ITERATING') {
        this._checkAutoStartOnAllReady(room);
      }
      this.broadcastRoomState(room);
      return { ok: true, role: 'player', seatId };
    }

    return { ok: true, alreadyLeft: true };
  }

  adjustCapacity(code, token, newCapacityRaw) {
    const room = this.getRoom(code);
    if (!room) throw new Error('房间不存在。');
    if (token !== room.hostToken) throw new Error('仅房主可以调整房间人数。');
    if (room.phase !== 'LOBBY' && room.phase !== 'ITERATING') {
      throw new Error('战斗进行中暂不可调整席位人数，请等本轮结束。');
    }

    const occupiedCount = room.seats.filter(s => !!s.playerToken).length;
    const minAllowed = Math.max(2, occupiedCount);
    const target = Number(newCapacityRaw);
    if (!Number.isInteger(target) || target < 2) {
      throw new Error('房间人数至少为 2 人。');
    }
    if (target > MAX_ROOM_SEATS) {
      throw new Error(`房间人数上限为 ${MAX_ROOM_SEATS} 人。`);
    }
    if (target < occupiedCount) {
      throw new Error(`缩减人数不能小于当前房间内已有选手数（${occupiedCount} 人）。`);
    }
    if (target < minAllowed) {
      throw new Error(`房间人数不能少于 ${minAllowed} 人。`);
    }

    if (target > room.seats.length) {
      const toAdd = target - room.seats.length;
      for (let i = 0; i < toAdd; i++) {
        room.seats.push(this._makeEmptySeat(room.nextSeatId++));
      }
    } else if (target < room.seats.length) {
      let toRemove = room.seats.length - target;
      for (let i = room.seats.length - 1; i >= 0 && toRemove > 0; i--) {
        if (!room.seats[i].playerToken) {
          room.seats.splice(i, 1);
          toRemove--;
        }
      }
    }

    this._touchRoom(room);
    this.broadcastRoomState(room);
    return room.seats.length;
  }

  setMapSize(code, token, mapSizeRaw) {
    const room = this.getRoom(code);
    if (!room) throw new Error('房间不存在。');
    if (token !== room.hostToken) throw new Error('仅房主可以调整比赛地形大小。');
    if (room.phase !== 'LOBBY' && room.phase !== 'ITERATING') {
      throw new Error('战斗进行中暂不可修改地形大小，请等本轮结束。');
    }
    const nextSize = String(mapSizeRaw || 'auto').trim();
    if (nextSize !== 'auto' && !MAP_PRESETS[nextSize]) {
      throw new Error(`不支持的地形尺寸：${nextSize}`);
    }
    const occupiedCount = room.seats.filter(s => !!s.playerToken).length;
    if (nextSize !== 'auto') {
      const p = MAP_PRESETS[nextSize];
      if (p.cols * p.rows < occupiedCount) {
        throw new Error(`所选地形 ${p.cols}×${p.rows}（${p.cols * p.rows} 格）容不下当前 ${occupiedCount} 名选手。`);
      }
    }
    room.config.mapSize = nextSize;
    this._touchRoom(room);
    this.broadcastRoomState(room);
    return {
      mapSize: room.config.mapSize,
      effective: resolveBoardSize(Math.max(2, occupiedCount), room.config.mapSize),
    };
  }

  setPowerupsMode(code, token, powerupsOnRaw, extra = {}) {
    const room = this.getRoom(code);
    if (!room) throw new Error('房间不存在。');
    if (token !== room.hostToken) throw new Error('仅房主可以调整比赛道具与弹仓规则。');
    if (room.phase !== 'LOBBY') {
      throw new Error('仅第 1 轮开战前（备战室）可切换武器与弹仓模式，开赛后整场 4 轮锁定不可更改。');
    }
    const nextOn = powerupsOnRaw !== undefined ? Boolean(powerupsOnRaw) : room.config.powerupsOn;
    const nextMag = extra && extra.magazineOn !== undefined ? Boolean(extra.magazineOn) : Boolean(room.config.magazineOn);
    const nextZone = extra && extra.dynamicZoneOn !== undefined ? Boolean(extra.dynamicZoneOn) : (room.config.dynamicZoneOn !== false);
    let resetReadyCount = 0;
    if (room.config.powerupsOn !== nextOn || Boolean(room.config.magazineOn) !== nextMag || (room.config.dynamicZoneOn !== false) !== nextZone) {
      room.config.powerupsOn = nextOn;
      room.config.magazineOn = nextMag;
      room.config.dynamicZoneOn = nextZone;
      for (const s of room.seats) {
        if (s.playerToken && s.ready) {
          s.ready = false;
          resetReadyCount += 1;
        }
      }
      this._touchRoom(room);
      this.broadcastEvent(room, {
        type: 'rules_updated',
        powerupsOn: nextOn,
        magazineOn: nextMag,
        dynamicZoneOn: nextZone,
        resetReadyCount,
      });
      this.broadcastRoomState(room);
    }
    return {
      powerupsOn: room.config.powerupsOn,
      magazineOn: Boolean(room.config.magazineOn),
      dynamicZoneOn: room.config.dynamicZoneOn !== false,
      resetReadyCount,
    };
  }

  async uploadAndPreflight(code, token, payload) {
    const room = this.getRoom(code);
    if (!room) throw new Error('房间不存在。');
    if (room.phase !== 'LOBBY' && room.phase !== 'ITERATING') {
      throw new Error('当前正在对战中，无法上传代码。');
    }

    const seat = room.seats.find(s => s.playerToken === token);
    if (!seat) throw new Error('观战席无法上传参战代码。');

    const targetVer = room.currentRound - 1; // R1 -> v0, R2 -> v1, R3 -> v2, R4 -> v3
    const tankName = String(payload.tankName || seat.tankName || `Tank #${seat.seatId}`).trim().slice(0, 22);
    const aiBrand = String(payload.aiBrand || seat.aiBrand || '').trim().slice(0, 28);
    const aiModel = String(payload.aiModel || seat.aiModel || '').trim().slice(0, 36);
    const combinedModel = aiBrand
      ? (aiBrand === '纯手写' || !aiModel ? aiBrand : `${aiBrand} · ${aiModel}`).slice(0, 48)
      : String(payload.baseModel || seat.baseModel || 'Custom').trim().slice(0, 48);
    const baseModel = combinedModel;
    const iterationNote = String(payload.iterationNote || '').trim().slice(0, 160);
    const srcCode = String(payload.code || '');

    const report = await runWorkerTask('preflight', {
      code: srcCode,
      powerupsOn: room.config.powerupsOn !== false,
      magazineOn: Boolean(room.config.magazineOn),
    });

    seat.tankName = tankName || seat.tankName;
    seat.baseModel = baseModel || seat.baseModel;
    if (aiBrand) seat.aiBrand = aiBrand;
    if (payload.aiModel !== undefined) seat.aiModel = aiModel;
    if (payload.skinUrl !== undefined) seat.skinUrl = payload.skinUrl ? String(payload.skinUrl).slice(0, 120) : null;
    seat.iterationNote = iterationNote;

    if (!report.ok) {
      seat.preflight = report;
      seat.ready = false;
      this.broadcastRoomState(room);
      return report;
    }

    const prevVer = targetVer > 0 ? (seat.versions[targetVer - 1] || this._latestVersion(seat)) : null;
    const diffStats = computeLineDiff(prevVer ? prevVer.code : null, srcCode);

    seat.currentVersion = targetVer;
    seat.preflight = report;
    seat.versions[targetVer] = {
      version: targetVer,
      code: srcCode,
      tankName: seat.tankName,
      baseModel: seat.baseModel,
      iterationNote: seat.iterationNote || (targetVer === 0 ? '初版出战代码' : `第 ${targetVer} 次迭代`),
      uploadedAt: new Date().toISOString(),
      diffStats,
      preflight: report,
    };
    seat.ready = false;

    this._touchRoom(room);
    this.broadcastRoomState(room);
    return { ...report, version: targetVer, diffStats };
  }

  usePreviousVersion(code, token, meta = {}) {
    const room = this.getRoom(code);
    if (!room) throw new Error('房间不存在。');
    if (room.phase !== 'ITERATING') throw new Error('仅轮间迭代期支持沿用上一版。');
    const seat = room.seats.find(s => s.playerToken === token);
    if (!seat) throw new Error('未找到选手席位。');

    const prev = this._latestVersion(seat);
    if (!prev) throw new Error('没有可沿用的上一版代码。');

    const targetVer = room.currentRound - 1;
    if (meta.tankName) seat.tankName = String(meta.tankName).trim().slice(0, 22);
    if (meta.baseModel) seat.baseModel = String(meta.baseModel).trim().slice(0, 48);
    seat.iterationNote = String(meta.iterationNote || `沿用 v${prev.version} 未作改动`).trim().slice(0, 160);
    seat.currentVersion = targetVer;
    seat.preflight = prev.preflight;
    seat.versions[targetVer] = {
      version: targetVer,
      code: prev.code,
      tankName: seat.tankName,
      baseModel: seat.baseModel,
      iterationNote: seat.iterationNote,
      uploadedAt: new Date().toISOString(),
      diffStats: { added: 0, removed: 0, label: '沿用上版 (+0/-0)' },
      preflight: prev.preflight,
    };
    seat.ready = true;
    this._touchRoom(room);
    this.broadcastRoomState(room);
    this._checkAutoStartOnAllReady(room);
  }

  setReady(code, token, readyFlag, meta = {}) {
    const room = this.getRoom(code);
    if (!room) throw new Error('房间不存在。');
    if (room.phase !== 'LOBBY' && room.phase !== 'ITERATING') {
      throw new Error('仅备战室或迭代期可以切换准备状态。');
    }
    const seat = room.seats.find(s => s.playerToken === token);
    if (!seat) throw new Error('未找到选手席位。');

    if (meta.tankName) seat.tankName = String(meta.tankName).trim().slice(0, 22);
    if (meta.baseModel) seat.baseModel = String(meta.baseModel).trim().slice(0, 48);
    if (meta.iterationNote !== undefined) seat.iterationNote = String(meta.iterationNote).trim().slice(0, 160);

    const targetVer = room.currentRound - 1;
    if (readyFlag) {
      if (!seat.versions[targetVer] || !seat.versions[targetVer].preflight?.ok) {
        throw new Error(`请先上传通过预检的 v${targetVer} 算法代码后再点「准备」。`);
      }
      seat.versions[targetVer].tankName = seat.tankName;
      seat.versions[targetVer].baseModel = seat.baseModel;
      seat.versions[targetVer].iterationNote = seat.iterationNote || seat.versions[targetVer].iterationNote;
    }

    seat.ready = !!readyFlag;
    this._touchRoom(room);
    this.broadcastRoomState(room);
    if (seat.ready && room.phase === 'ITERATING') {
      this._checkAutoStartOnAllReady(room);
    }
  }

  _checkAutoStartOnAllReady(room) {
    const occupied = room.seats.filter(s => !!s.playerToken);
    if (occupied.length >= 2 && occupied.every(s => s.ready)) {
      // All co-creators finished iterating early; host can click start or auto-notify
      this.broadcastEvent(room, { type: 'all_ready', roundNo: room.currentRound });
    }
  }

  _latestVersion(seat) {
    const keys = Object.keys(seat.versions).map(Number).sort((a, b) => b - a);
    return keys.length ? seat.versions[keys[0]] : null;
  }

  async startRound(code, token, opts = {}) {
    const room = this.getRoom(code);
    if (!room) throw new Error('房间不存在。');
    if (token !== room.hostToken && !opts.fromTimer) {
      throw new Error('仅房主可以开始战斗。');
    }
    if (room.phase !== 'LOBBY' && room.phase !== 'ITERATING') {
      throw new Error('当前已在战斗或已完赛。');
    }

    const occupied = room.seats.filter(s => !!s.playerToken);
    if (occupied.length < 2) {
      throw new Error('至少需要 2 名选手入座并准备才能开始战斗。');
    }

    const targetVer = room.currentRound - 1;
    if (room.phase === 'LOBBY') {
      const notReady = occupied.filter(s => !s.ready || !s.versions[0]);
      if (notReady.length) {
        throw new Error(`仍有选手未完成第 1 轮代码上传与准备：${notReady.map(s => s.nickname).join('、')}`);
      }
    } else if (room.phase === 'ITERATING') {
      // Carry over prior code for anyone who timed out or host forced start
      for (const s of occupied) {
        if (!s.versions[targetVer]) {
          const prev = this._latestVersion(s);
          if (!prev) throw new Error(`选手 ${s.nickname} 缺少可用代码。`);
          s.currentVersion = targetVer;
          s.versions[targetVer] = {
            version: targetVer,
            code: prev.code,
            tankName: s.tankName,
            baseModel: s.baseModel,
            iterationNote: '超时自动沿用上一版',
            uploadedAt: new Date().toISOString(),
            diffStats: { added: 0, removed: 0, label: '沿用上版 (+0/-0)' },
            preflight: prev.preflight,
          };
        }
        s.ready = true;
      }
    }

    if (room.iterationTimer) {
      clearTimeout(room.iterationTimer);
      room.iterationTimer = null;
    }
    room.iterationDeadline = null;
    room.phase = 'ROUND_RUNNING';
    this._touchRoom(room);
    this.broadcastRoomState(room);

    // Run round asynchronously while returning HTTP response promptly
    this._executeRoundLoop(room).catch(err => {
      console.error(`Room ${room.code} round ${room.currentRound} failed:`, err);
      room.phase = room.currentRound === 1 ? 'LOBBY' : 'ITERATING';
      this.broadcastEvent(room, { type: 'error', message: `本轮调度异常：${err.message}` });
      this.broadcastRoomState(room);
    });
  }

  async _executeRoundLoop(room) {
    const roundNo = room.currentRound;
    const occupied = room.seats.filter(s => !!s.playerToken);
    const targetVer = roundNo - 1;
    const roundWeight = getRoundWeight(roundNo, room.config.progressiveScoring);

    const playersPayload = occupied.map(s => {
      const ver = s.versions[targetVer] || this._latestVersion(s);
      return {
        seatId: s.seatId,
        tankName: s.tankName,
        baseModel: s.baseModel,
        aiBrand: s.aiBrand || '',
        aiModel: s.aiModel || '',
        skinUrl: s.skinUrl || null,
        version: ver.version,
        code: ver.code,
      };
    });

    const cpuCount = Math.max(1, (os.cpus() || []).length);
    const maxWorkers = Math.min(2, cpuCount);
    const maxBufferedAhead = 6;
    const simPool = createRoundWorkerPool(maxWorkers);
    const jobs = new Map();
    let currentPlayGameNo = 0;
    let activeNextPrefetch = null;
    let nextJobTimer = null;

    const buildHeaderForGame = (gameResult, priorScores) => ({
      roundNo,
      gameNo: gameResult.gameNo,
      totalGames: room.gamesPerRound,
      seed: gameResult.seed,
      cols: gameResult.cols,
      rows: gameResult.rows,
      board: gameResult.board,
      walls: gameResult.walls,
      overtime: gameResult.overtime || null,
      rosterColors: gameResult.rosterColors,
      durationSec: gameResult.durationSec,
      timedOut: gameResult.timedOut,
      maxGameSec: room.config.maxGameSec,
      powerupsOn: room.config.powerupsOn !== false,
      magazineOn: Boolean(room.config.magazineOn),
      dynamicZoneOn: room.config.dynamicZoneOn !== false,
      roundWeight,
      priorScores,
      players: playersPayload.map(p => ({
        seatId: p.seatId,
        tankName: p.tankName,
        baseModel: p.baseModel,
        aiBrand: p.aiBrand || '',
        aiModel: p.aiModel || '',
        skinUrl: p.skinUrl || null,
        version: p.version,
      })),
    });

    const tryBroadcastNextPrefetch = () => {
      if (!activeNextPrefetch) return;
      if (!room.activeRound || room.activeRound.roundNo !== roundNo) return;
      if (room.liveState?.header?.gameNo !== activeNextPrefetch.forGameNo) return;
      const nextGNo = activeNextPrefetch.nextGameNo;
      const nj = jobs.get(nextGNo);
      if (!nj || !nj.done || !nj.result) return;
      const pKey = `${roundNo}:${nextGNo}`;
      if (room.prefetchedPacks.has(pKey)) return;
      const nHeader = buildHeaderForGame(nj.result, activeNextPrefetch.priorScores);
      const nPacked = packGameForClient(nHeader, nj.result);
      const nWireCache = buildPackedWireCache(nPacked);
      room.prefetchedPacks.set(pKey, { header: nHeader, gameResult: nj.result, packed: nPacked, wireCache: nWireCache });
      this.broadcastEvent(room, {
        type: 'game_prefetched',
        roundNo,
        gameNo: nextGNo,
        liveUrl: `/api/rooms/${room.code}/live-game?round=${roundNo}&game=${nextGNo}`,
      });
    };

    const startGameJob = gNo => {
      if (gNo > room.gamesPerRound || jobs.has(gNo)) return jobs.get(gNo);
      const seed = room.baseSeed + roundNo * 97 + gNo * 13;
      const job = { done: false, result: null, promise: null };
      job.promise = simPool.run(
        'runGame',
        {
          seed,
          roundNo,
          gameNo: gNo,
          powerupsOn: room.config.powerupsOn,
          magazineOn: Boolean(room.config.magazineOn),
          dynamicZoneOn: room.config.dynamicZoneOn !== false,
          roundWeight,
          maxGameSec: room.config.maxGameSec,
          mapSize: room.config.mapSize || 'auto',
          overtimeOn: room.config.overtimeOn !== false,
          overtimeMaxSec: room.config.overtimeMaxSec || 45,
          players: playersPayload,
        },
        p => {
          if (room._waitingGameNo === gNo) {
            this.broadcastEvent(room, {
              type: 'game_progress',
              roundNo,
              gameNo: gNo,
              totalGames: room.gamesPerRound,
              simSec: p.simSec,
              maxGameSec: p.maxGameSec,
              isOvertime: !!p.isOvertime,
            });
          }
        }
      ).then(res => {
        job.done = true;
        job.result = res;
        tryBroadcastNextPrefetch();
        pumpQueue();
        return res;
      }, err => {
        job.done = true;
        pumpQueue();
        throw err;
      });
      // Prevent unhandled rejection before this job is awaited in order
      job.promise.catch(() => {});
      jobs.set(gNo, job);
      return job;
    };

    const pumpQueue = () => {
      if (!room.activeRound || room.activeRound.roundNo !== roundNo) return;
      const startIdx = Math.max(1, currentPlayGameNo);
      while (true) {
        let nextUnstarted = 0;
        let readyAhead = 0;
        let bufferedAhead = 0;
        for (let g = startIdx; g <= room.gamesPerRound; g++) {
          const j = jobs.get(g);
          if (!j) {
            if (!nextUnstarted) nextUnstarted = g;
          } else if (g > currentPlayGameNo) {
            bufferedAhead += 1;
            if (j.done) readyAhead += 1;
          }
        }
        if (!nextUnstarted) break;
        const targetConcurrency = (currentPlayGameNo === 0 || room._waitingGameNo > 0 || readyAhead < 2)
          ? maxWorkers
          : 1;
        if (simPool.busyCount() >= targetConcurrency) break;
        if (nextUnstarted > currentPlayGameNo && bufferedAhead >= maxBufferedAhead) break;
        startGameJob(nextUnstarted);
      }
    };

    const roundGames = [];
    room.activeRound = { roundNo, weight: roundWeight, games: roundGames };
    room.prefetchedPacks.clear();

    // Kick off rolling precompute immediately (bursts to 2 workers on 2-vCPU hosts until >=2 games buffered)
    pumpQueue();

    try {
      for (let gameNo = 1; gameNo <= room.gamesPerRound; gameNo++) {
        room.skipGameFlag = false;
        currentPlayGameNo = gameNo;
        activeNextPrefetch = null;
        if (!jobs.has(gameNo)) startGameJob(gameNo);
        const curJob = jobs.get(gameNo);
        if (!curJob.done) {
          room._waitingGameNo = gameNo;
          pumpQueue();
          this.broadcastEvent(room, {
            type: 'game_preparing',
            roundNo,
            gameNo,
            totalGames: room.gamesPerRound,
          });
        }
        const gameResult = await curJob.promise;
        room._waitingGameNo = 0;
        jobs.delete(gameNo);

        const prefKey = `${roundNo}:${gameNo}`;
        const pref = room.prefetchedPacks.get(prefKey);
        let gameHeader;
        let packed;
        let wireCache;
        let priorScores;
        if (pref) {
          gameHeader = pref.header;
          packed = pref.packed;
          wireCache = pref.wireCache;
          priorScores = pref.header.priorScores;
          room.prefetchedPacks.delete(prefKey);
        } else {
          const priorStandings = aggregateStandings(occupied, [...room.rounds, room.activeRound]);
          priorScores = Object.fromEntries(priorStandings.map(s => [s.seatId, s.totalScore]));
          gameHeader = buildHeaderForGame(gameResult, priorScores);
          packed = packGameForClient(gameHeader, gameResult);
          wireCache = buildPackedWireCache(packed);
        }

        const leadInMs = Number.isFinite(Number(room.config.playbackLeadInMs))
          ? Math.max(0, Number(room.config.playbackLeadInMs))
          : (room.config.interGameDelayMs >= 500 ? 120 : 0);

        const now = Date.now();
        room.liveState = {
          header: gameHeader,
          gameResult,
          packedCache: packed,
          wireCache,
          introPack: buildIntroPack(packed, 150),
          fps: 30,
          totalFrames: gameResult.frames.length,
          anchorFrame: 0,
          anchorServerMs: now + leadInMs,
          speed: Math.max(1, Number(room.playbackSpeed) || 1),
          frame: gameResult.frames[0] || null,
        };
        this.broadcastEvent(room, {
          type: 'game_init',
          data: gameHeader,
          sync: this._buildLiveSync(room),
          introPack: room.liveState.introPack,
        });

        if (gameResult.frames.length) {
          this.broadcastEvent(room, {
            type: 'game_frame',
            roundNo: gameResult.roundNo,
            gameNo: gameResult.gameNo,
            frameIdx: 0,
            totalFrames: gameResult.frames.length,
            frame: gameResult.frames[0],
          });
        }

        // Precompute & prefetch next game cleanly via rolling worker pool while current game plays back
        if (gameNo + 1 <= room.gamesPerRound) {
          if (nextJobTimer) {
            clearTimeout(nextJobTimer);
            nextJobTimer = null;
          }
          const nextGNo = gameNo + 1;
          const nextRoundSnapshot = { roundNo, weight: roundWeight, games: [...roundGames, gameResult] };
          const nextPriorStandings = aggregateStandings(occupied, [...room.rounds, nextRoundSnapshot]);
          const nextPriorScores = Object.fromEntries(nextPriorStandings.map(s => [s.seatId, s.totalScore]));
          activeNextPrefetch = { forGameNo: gameNo, nextGameNo: nextGNo, priorScores: nextPriorScores };
          if (leadInMs > 0) {
            nextJobTimer = setTimeout(() => {
              nextJobTimer = null;
              tryBroadcastNextPrefetch();
              pumpQueue();
            }, leadInMs);
            if (nextJobTimer.unref) nextJobTimer.unref();
          } else {
            tryBroadcastNextPrefetch();
            pumpQueue();
          }
        } else {
          pumpQueue();
        }

        await this._waitPlaybackSynced(room, gameResult);

        gameResult.players = gameHeader.players;
        gameResult.priorScores = priorScores;
        gameResult._packedCache = packed;
        gameResult._wireCache = wireCache;
        roundGames.push(gameResult);

        const liveStandings = aggregateStandings(occupied, [...room.rounds, room.activeRound]).map(s => ({
          seatId: s.seatId,
          overallRank: s.overallRank,
          totalScore: s.totalScore,
          kills: s.kills,
          deaths: s.deaths,
          wins: s.wins,
        }));

        const gameSummary = {
          roundNo,
          gameNo,
          seed: gameResult.seed,
          durationSec: gameResult.durationSec,
          timedOut: gameResult.timedOut,
          overtime: Boolean(gameResult.overtime),
          winnerId: gameResult.winnerId,
          standings: gameResult.standings,
          liveStandings,
          killFeed: gameResult.killFeed,
          events: gameResult.matchEvents || [],
          playerStats: gameResult.playerStats,
        };
        this.broadcastEvent(room, { type: 'game_end', data: gameSummary });

        if (room.config.interGameDelayMs > 0) {
          await new Promise(r => setTimeout(r, room.config.interGameDelayMs));
        }
      }
    } finally {
      if (nextJobTimer) {
        clearTimeout(nextJobTimer);
        nextJobTimer = null;
      }
      simPool.close();
      room.prefetchedPacks.clear();
      room.activeRound = null;
    }

    room.liveState = null;
    for (const prevR of room.rounds) {
      for (const g of prevR.games || []) {
        g._wireCache = null;
        g._packedCache = null;
      }
    }
    room.rounds.push({ roundNo, weight: roundWeight, games: roundGames });
    this._touchRoom(room);

    if (roundNo < room.maxRounds) {
      room.currentRound = roundNo + 1;
      room.phase = 'ITERATING';
      for (const s of occupied) {
        s.ready = false;
      }
      const ms = Math.round(room.config.iterationMinutes * 60 * 1000);
      room.iterationDeadline = Date.now() + ms;
      room.iterationTimer = setTimeout(() => {
        if (room.phase === 'ITERATING' && room.currentRound === roundNo + 1) {
          this.startRound(room.code, room.hostToken, { fromTimer: true }).catch(() => {});
        }
      }, ms);

      this.broadcastEvent(room, {
        type: 'round_complete',
        completedRound: roundNo,
        nextRound: room.currentRound,
        iterationDeadline: room.iterationDeadline,
      });
      this.broadcastRoomState(room);
    } else {
      room.phase = 'FINISHED';
      room.finishedAt = Date.now();
      this._touchRoom(room);
      const standings = aggregateStandings(occupied, room.rounds);
      room.honors = computeHonors(standings, room.rounds);
      this._saveMatchArchive(room, standings);
      this.broadcastEvent(room, {
        type: 'match_complete',
        standings,
        honors: room.honors,
      });
      this.broadcastRoomState(room);
    }
  }

  _buildLiveSync(room) {
    const ls = room.liveState;
    if (!ls || !ls.header) return null;
    return {
      roundNo: ls.header.roundNo,
      gameNo: ls.header.gameNo,
      totalFrames: ls.totalFrames,
      fps: ls.fps || 30,
      speed: ls.speed || 1,
      anchorFrame: ls.anchorFrame || 0,
      anchorServerMs: ls.anchorServerMs || Date.now(),
      serverNow: Date.now(),
      liveUrl: `/api/rooms/${room.code}/live-game?round=${ls.header.roundNo}&game=${ls.header.gameNo}`,
    };
  }

  _currentPlaybackFrame(ls, now = Date.now()) {
    if (!ls) return 0;
    const elapsedSec = Math.max(0, (now - ls.anchorServerMs) / 1000);
    return ls.anchorFrame + elapsedSec * (ls.fps || 30) * (ls.speed || 1);
  }

  async _waitPlaybackSynced(room, gameResult) {
    const frames = gameResult.frames || [];
    const lastIdx = Math.max(0, frames.length - 1);

    while (!room.skipGameFlag && room.liveState) {
      const curIdx = this._currentPlaybackFrame(room.liveState);
      if (curIdx >= lastIdx) break;
      room.liveState.frame = frames[Math.min(lastIdx, Math.floor(curIdx))];
      await new Promise(r => setTimeout(r, 25));
    }

    if (frames.length) {
      const last = frames[lastIdx];
      if (room.liveState) room.liveState.frame = last;
      this.broadcastEvent(room, {
        type: 'game_frame',
        roundNo: gameResult.roundNo,
        gameNo: gameResult.gameNo,
        frameIdx: lastIdx,
        totalFrames: frames.length,
        frame: last,
      });
    }
  }

  _saveMatchArchive(room, standings) {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      const file = path.join(DATA_DIR, `match_${room.code}_${ts}.json`);
      const payload = {
        roomCode: room.code,
        createdAt: new Date(room.createdAt).toISOString(),
        finishedAt: new Date().toISOString(),
        config: room.config,
        standings,
        honors: room.honors,
        roundsSummary: room.rounds.map(r => ({
          roundNo: r.roundNo,
          weight: r.weight,
          games: r.games.map(g => ({
            gameNo: g.gameNo,
            seed: g.seed,
            cols: g.cols,
            rows: g.rows,
            durationSec: g.durationSec,
            timedOut: g.timedOut,
            winnerId: g.winnerId,
            standings: g.standings,
            killFeed: g.killFeed,
          })),
        })),
      };
      fs.writeFileSync(file, JSON.stringify(payload, null, 2), 'utf8');
      room.archivePath = file;
    } catch (e) {
      console.warn('Failed to write match archive:', e.message);
    }
  }

  setPlaybackControl(code, token, { speed, skipGame }) {
    const room = this.getRoom(code);
    if (!room) throw new Error('房间不存在。');
    if (token !== room.hostToken) throw new Error('仅房主可以调整播放倍速或跳过动画。');
    if (speed != null && [1, 2, 4, 8].includes(Number(speed))) {
      const nextSpeed = Number(speed);
      room.playbackSpeed = nextSpeed;
      if (room.liveState) {
        const now = Date.now();
        const cur = this._currentPlaybackFrame(room.liveState, now);
        room.liveState.anchorFrame = Math.min(Math.max(0, (room.liveState.totalFrames || 1) - 1), cur);
        room.liveState.anchorServerMs = now;
        room.liveState.speed = nextSpeed;
        this.broadcastEvent(room, { type: 'playback_sync', ...this._buildLiveSync(room) });
      }
      this.broadcastRoomState(room);
    }
    if (skipGame) {
      room.skipGameFlag = true;
    }
  }

  _buildReplayHeader(room, g) {
    return {
      roundNo: g.roundNo,
      gameNo: g.gameNo,
      totalGames: room.gamesPerRound,
      seed: g.seed,
      cols: g.cols,
      rows: g.rows,
      board: g.board,
      walls: g.walls,
      overtime: g.overtime || null,
      rosterColors: g.rosterColors,
      durationSec: g.durationSec,
      timedOut: g.timedOut,
      maxGameSec: room.config.maxGameSec,
      powerupsOn: room.config.powerupsOn !== false,
      roundWeight: getRoundWeight(g.roundNo, room.config.progressiveScoring),
      priorScores: g.priorScores || {},
      players: Array.isArray(g.players) && g.players.length
        ? g.players
        : room.seats
            .filter(s => !!s.playerToken)
            .map(s => ({
              seatId: s.seatId,
              tankName: s.tankName,
              baseModel: s.baseModel,
              version: Math.min(s.currentVersion, g.roundNo - 1),
            })),
    };
  }

  getLiveOrReplayPackWire(code, roundNo, gameNo) {
    const room = this.getRoom(code);
    if (!room) throw new Error('房间不存在。');
    const rNo = Number(roundNo);
    const gNo = Number(gameNo);

    if (room.liveState?.header && room.liveState.header.roundNo === rNo && room.liveState.header.gameNo === gNo) {
      if (!room.liveState.packedCache) {
        room.liveState.packedCache = packGameForClient(room.liveState.header, room.liveState.gameResult);
      }
      if (!room.liveState.wireCache) {
        room.liveState.wireCache = buildPackedWireCache(room.liveState.packedCache);
      }
      return room.liveState.wireCache;
    }

    const pref = room.prefetchedPacks?.get(`${rNo}:${gNo}`);
    if (pref?.wireCache) {
      return pref.wireCache;
    }

    const r = room.rounds.find(x => x.roundNo === rNo);
    if (!r) throw new Error(`第 ${rNo} 轮第 ${gNo} 局暂不可用。`);
    const g = r.games.find(x => x.gameNo === gNo);
    if (!g) throw new Error(`未找到第 ${gNo} 局录像。`);
    if (!g._packedCache) {
      g._packedCache = packGameForClient(this._buildReplayHeader(room, g), g);
    }
    if (!g._wireCache) {
      g._wireCache = buildPackedWireCache(g._packedCache);
    }
    return g._wireCache;
  }

  getLiveOrReplayPack(code, roundNo, gameNo) {
    return this.getLiveOrReplayPackWire(code, roundNo, gameNo).pack;
  }

  getGameReplay(code, roundNo, gameNo) {
    const room = this.getRoom(code);
    if (!room) throw new Error('房间不存在。');
    const r = room.rounds.find(x => x.roundNo === Number(roundNo));
    if (!r) throw new Error(`第 ${roundNo} 轮尚未结束。`);
    const g = r.games.find(x => x.gameNo === Number(gameNo));
    if (!g) throw new Error(`未找到第 ${gameNo} 局录像。`);
    return {
      header: this._buildReplayHeader(room, g),
      frames: g.frames,
      sfx: g.sfxEvents || [],
      standings: g.standings,
      killFeed: g.killFeed,
    };
  }

  getDiagnostic(code, token, roundNo) {
    const room = this.getRoom(code);
    if (!room) throw new Error('房间不存在。');
    const seat = room.seats.find(s => s.playerToken === token);
    if (!seat) throw new Error('仅本场参战选手可获取专属战报诊断包。');
    return buildPlayerDiagnostic(room, Number(roundNo), seat.seatId);
  }

  getPostMatchAudit(code, token) {
    const room = this.getRoom(code);
    if (!room) throw new Error('房间不存在。');
    if (room.phase !== 'FINISHED') {
      throw new Error('为严格保证比赛公平性，源码对照审计仅在全 4 轮比赛彻底结束后才解锁！');
    }
    const isMember = room.seats.some(s => s.playerToken === token) || room.spectators.has(token);
    if (!isMember) throw new Error('仅本场成员可查看赛后源码。');

    return room.seats
      .filter(s => !!s.playerToken)
      .map(s => {
        const consented = s.shareSourceAfterMatch === true;
        return {
          seatId: s.seatId,
          nickname: s.nickname,
          tankName: s.tankName,
          baseModel: s.baseModel,
          shareSourceAfterMatch: consented,
          versions: Object.values(s.versions)
            .sort((a, b) => a.version - b.version)
            .map(v => {
              const entry = {
                version: v.version,
                uploadedAt: v.uploadedAt,
                iterationNote: v.iterationNote,
                diffStats: v.diffStats,
                avgMs: v.preflight?.avgMs,
              };
              if (consented) entry.code = v.code;
              return entry;
            }),
        };
      });
  }

  serializeRoomState(room, viewerToken = null) {
    const occupied = room.seats.filter(s => !!s.playerToken);
    const allRounds = room.activeRound ? [...room.rounds, room.activeRound] : room.rounds;
    const standings = aggregateStandings(occupied, allRounds);
    const mySeat = viewerToken ? room.seats.find(s => s.playerToken === viewerToken) : null;

    return {
      code: room.code,
      phase: room.phase,
      currentRound: room.currentRound,
      maxRounds: room.maxRounds,
      gamesPerRound: room.gamesPerRound,
      seatCapacity: room.seats.length,
      occupiedCount: occupied.length,
      spectatorCount: room.spectators.size,
      config: room.config,
      effectiveBoard: resolveBoardSize(Math.max(2, occupied.length), room.config.mapSize),
      playbackSpeed: room.playbackSpeed,
      iterationDeadline: room.iterationDeadline,
      serverNow: Date.now(),
      isHost: !!viewerToken && viewerToken === room.hostToken,
      mySeatId: mySeat ? mySeat.seatId : null,
      seats: room.seats.map(s => ({
        seatId: s.seatId,
        occupied: !!s.playerToken,
        isHost: s.isHost,
        nickname: s.nickname,
        tankName: s.tankName,
        baseModel: s.baseModel,
        aiBrand: s.aiBrand || '',
        aiModel: s.aiModel || '',
        skinUrl: s.skinUrl || null,
        iterationNote: s.iterationNote,
        currentVersion: s.currentVersion,
        hasCurrentRoundCode: !!s.versions[room.currentRound - 1],
        diffLabel: s.versions[room.currentRound - 1]?.diffStats?.label || (s.versions[s.currentVersion]?.diffStats?.label || ''),
        preflight: s.preflight
          ? {
              ok: s.preflight.ok,
              avgMs: s.preflight.avgMs,
              maxMs: s.preflight.maxMs,
              adapterType: s.preflight.adapterType,
              codeLines: s.preflight.codeLines,
              error: s.preflight.error,
              warnings: s.preflight.warnings,
            }
          : null,
        ready: s.ready,
        connected: s.connected,
        shareSourceAfterMatch: !!s.shareSourceAfterMatch,
      })),
      completedRounds: room.rounds.map(r => ({
        roundNo: r.roundNo,
        weight: r.weight,
        games: r.games.map(g => ({
          gameNo: g.gameNo,
          seed: g.seed,
          cols: g.cols,
          rows: g.rows,
          durationSec: g.durationSec,
          timedOut: g.timedOut,
          overtime: Boolean(g.overtime),
          winnerId: g.winnerId,
          standings: g.standings,
        })),
      })),
      standings,
      honors: room.honors,
      liveHeader: room.liveState?.header || null,
    };
  }

  attachSocket(code, token, ws) {
    const room = this.getRoom(code);
    if (!room) {
      ws.close(4004, 'Room not found');
      return;
    }
    const seat = room.seats.find(s => s.playerToken === token);
    const isSpectator = room.spectators.has(token);
    if (!seat && !isSpectator) {
      ws.close(4001, 'Session ended');
      return;
    }

    this._touchRoom(room);
    this._clearDisconnectTimer(room.code, token);
    const set = this.sockets.get(room.code);
    const client = { ws, token };
    set.add(client);

    if (seat) {
      seat.connected = true;
      this.broadcastRoomState(room);
    } else {
      ws.send(JSON.stringify({ type: 'room_state', data: this.serializeRoomState(room, token) }));
    }

    if (room.liveState?.header) {
      ws.send(JSON.stringify({
        type: 'game_init',
        data: room.liveState.header,
        sync: this._buildLiveSync(room),
        introPack: room.liveState.introPack || null,
      }));
      if (room.liveState.frame) {
        ws.send(JSON.stringify({
          type: 'game_frame',
          roundNo: room.liveState.header.roundNo,
          gameNo: room.liveState.header.gameNo,
          frameIdx: 0,
          totalFrames: room.liveState.totalFrames || 1,
          frame: room.liveState.frame,
        }));
      }
    }

    ws.on('close', () => {
      set.delete(client);
      if ([...set].some(c => c.token === token)) return;

      const curSeat = room.seats.find(s => s.playerToken === token);
      const curSpec = room.spectators.has(token);
      if (!curSeat && !curSpec) return;

      if (curSeat) {
        curSeat.connected = false;
        this.broadcastRoomState(room);
      }

      const key = `${room.code}:${token}`;
      this._touchRoom(room);
    this._clearDisconnectTimer(room.code, token);
      const timer = setTimeout(() => {
        this.disconnectTimers.delete(key);
        const activeSet = this.sockets.get(room.code);
        if (activeSet && [...activeSet].some(c => c.token === token)) return;
        this.leaveRoom(room.code, token);
      }, this.disconnectGraceMs);
      if (timer.unref) timer.unref();
      this.disconnectTimers.set(key, timer);
    });
  }

  broadcastRoomState(room) {
    const set = this.sockets.get(room.code);
    if (!set) return;
    for (const c of set) {
      if (c.ws.readyState === 1) {
        c.ws.send(JSON.stringify({ type: 'room_state', data: this.serializeRoomState(room, c.token) }));
      }
    }
  }

  hasActiveRunningRoom() {
    for (const room of this.rooms.values()) {
      if (room && room.phase === 'ROUND_RUNNING') return true;
    }
    return false;
  }

  broadcastEvent(room, msg) {
    this._touchRoom(room);
    const set = this.sockets.get(room.code);
    if (!set) return;
    const raw = JSON.stringify(msg);
    for (const c of set) {
      if (c.ws.readyState === 1) {
        c.ws.send(raw);
      }
    }
  }
}

module.exports = { RoomManager, MAX_ROOM_SEATS, packGameForClient };
