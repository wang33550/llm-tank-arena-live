'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { Worker } = require('worker_threads');
const { packGameForClient } = require('./room_manager');
const { formatBrandModel } = require('./ladder_manager');

const WORKER_PATH = path.join(__dirname, 'sim_worker.js');
const WORKER_LIMITS = { maxOldGenerationSizeMb: 384, stackSizeMb: 4 };
const FFA_MODES = ['ffa-plus', 'ffa-pure', 'ffa-mag'];
const FFA_SIZE = 9;
const MAX_FFA_HISTORY = 40;

function normalizeFfaMode(raw) {
  if (raw === 'ffa-pure' || raw === 'ffa' || raw === 'pure') return 'ffa-pure';
  if (raw === 'ffa-mag' || raw === 'magazine' || raw === 'mag') return 'ffa-mag';
  return 'ffa-plus';
}

function ffaModeFlags(modeRaw) {
  const mode = normalizeFfaMode(modeRaw);
  return {
    mode,
    powerupsOn: mode !== 'ffa-pure',
    magazineOn: mode === 'ffa-mag',
  };
}

function resolveAiDir() {
  const candidates = [
    path.join(__dirname, '..', '..', 'ai'),
    path.join(__dirname, '..', 'ai'),
  ];
  const found = candidates.find(d => fs.existsSync(d));
  if (!found) throw new Error('Cannot locate ai/ directory for FFA built-in bots');
  return found;
}

const AI_DIR = resolveAiDir();
const BUILTIN_BOTS = [
  { id: 'bot_fablev2', nickname: 'Fable v2', strategyName: '全弹道守关者', style: '80帧推演压制', baseModel: '官方AI · Fable 5.2', aiBrand: '官方内置AI', aiModel: 'Fable 5.2', rating: 1320, file: 'fablev2.js' },
  { id: 'bot_gemini', nickname: 'Gemini Hyd', strategyName: '极速圆角反射', style: '连续线段避弹', baseModel: '官方AI · Gemini v4', aiBrand: '官方内置AI', aiModel: 'Gemini v4', rating: 1260, file: 'gemini.js' },
  { id: 'bot_deepseek', nickname: 'DeepSeek', strategyName: '动态OBB铁壁', style: '6跳防自伤校验', baseModel: '官方AI · DeepSeek v4.1f', aiBrand: '官方内置AI', aiModel: 'DeepSeek v4.1f', rating: 1200, file: 'deepseek.js' },
  { id: 'bot_qwen', nickname: 'Qwen Max', strategyName: '四闸前瞻游侠', style: '12动作全前瞻', baseModel: '官方AI · Qwen Max', aiBrand: '官方内置AI', aiModel: 'Qwen Max', rating: 1140, file: 'qwen.js' },
  { id: 'bot_chatgpt', nickname: 'Astra 6.2', strategyName: '弃掩体追猎者', style: '残局主动强攻', baseModel: '官方AI · GPT 6.2', aiBrand: '官方内置AI', aiModel: '6.2 Astra', rating: 1080, file: 'chatgpt.js' },
  { id: 'bot_doubao', nickname: 'Doubao 2.1', strategyName: '全周扇射猎手', style: '4跳反弹预判', baseModel: '官方AI · Doubao 2.1', aiBrand: '官方内置AI', aiModel: 'Doubao 2.1', rating: 1020, file: 'doubao.js' },
  { id: 'bot_sonnet', nickname: 'Sonnet 5.5', strategyName: '贴墙稳健射手', style: '2跳预判防守', baseModel: '官方AI · Sonnet 5.5', aiBrand: '官方内置AI', aiModel: 'Sonnet 5.5', rating: 960, file: 'sonnet.js' },
  { id: 'bot_grok', nickname: 'Grok 4.7', strategyName: '狂飙突进号', style: '贴脸高频对枪', baseModel: '官方AI · Grok 4.7', aiBrand: '官方内置AI', aiModel: 'Grok 4.7', rating: 900, file: 'grok.js' },
  { id: 'bot_chaser', nickname: 'Chaser 1.0', strategyName: '基准巡游靶机', style: '直线追击最近敌', baseModel: '官方AI · Baseline', aiBrand: '官方内置AI', aiModel: 'Baseline 1.0', rating: 840, file: 'chaser.js' },
].map(b => ({
  ...b,
  isBuiltin: true,
  code: fs.readFileSync(path.join(AI_DIR, b.file), 'utf8'),
}));

function writeAtomic(filePath, bufOrStr) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomInt(100000)}`;
  fs.writeFileSync(tmp, bufOrStr, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function computeSeriesEloSettlement(participants, roundOutcomes) {
  const L = roundOutcomes.length;
  const N = participants.length;
  if (L === 0 || N < 2) return [];
  const pointsById = new Map(participants.map(p => [p.id, 0]));
  const soloWinsById = new Map(participants.map(p => [p.id, 0]));
  const killsById = new Map(participants.map(p => [p.id, 0]));
  const deathsById = new Map(participants.map(p => [p.id, 0]));
  const faultsById = new Map(participants.map(p => [p.id, 0]));
  const rankSumById = new Map(participants.map(p => [p.id, 0]));

  for (const out of roundOutcomes) {
    for (let i = 0; i < N; i++) {
      const a = out.entries[i];
      if (a.soloWin) soloWinsById.set(a.id, (soloWinsById.get(a.id) || 0) + 1);
      killsById.set(a.id, (killsById.get(a.id) || 0) + (a.kills || 0));
      deathsById.set(a.id, (deathsById.get(a.id) || 0) + (a.dead ? 1 : 0));
      if (a.faulted) faultsById.set(a.id, (faultsById.get(a.id) || 0) + 1);
      rankSumById.set(a.id, (rankSumById.get(a.id) || 0) + a.place);
      for (let j = i + 1; j < N; j++) {
        const b = out.entries[j];
        let sA = 0.5;
        if (a.faulted && !b.faulted) sA = 0;
        else if (!a.faulted && b.faulted) sA = 1;
        else if (!a.faulted && !b.faulted) {
          if (a.place < b.place) sA = 1;
          else if (a.place > b.place) sA = 0;
        }
        pointsById.set(a.id, (pointsById.get(a.id) || 0) + sA);
        pointsById.set(b.id, (pointsById.get(b.id) || 0) + (1 - sA));
      }
    }
  }

  const C = 2 * L;
  const rows = participants.map(p => {
    const pts = pointsById.get(p.id) || 0;
    const A = pts / (L * (N - 1));
    let eSum = 0;
    for (const q of participants) {
      if (q.id === p.id) continue;
      eSum += 1 / (1 + Math.pow(10, (q.startRating - p.startRating) / 400));
    }
    const E = eSum / (N - 1);
    const rawDelta = 2 * C * (A - E);
    const signedRounded = (rawDelta < 0 ? -1 : 1) * Math.round(Math.abs(rawDelta));
    const delta = p.isBuiltin ? 0 : Math.max(-C, Math.min(C, signedRounded));
    const nextRating = p.isBuiltin ? p.startRating : Math.max(0, p.startRating + delta);
    return {
      id: p.id,
      nickname: p.nickname,
      strategyName: p.strategyName,
      baseModel: p.baseModel,
      skinUrl: p.skinUrl || null,
      isBuiltin: Boolean(p.isBuiltin),
      startRating: p.startRating,
      delta,
      newRating: nextRating,
      points: Number(pts.toFixed(1)),
      soloWins: soloWinsById.get(p.id) || 0,
      winRate: Number(((soloWinsById.get(p.id) || 0) / L).toFixed(3)),
      meanPlace: Number(((rankSumById.get(p.id) || L * N) / L).toFixed(2)),
      kills: killsById.get(p.id) || 0,
      deaths: deathsById.get(p.id) || 0,
      faults: faultsById.get(p.id) || 0,
    };
  });

  rows.sort((a, b) => b.points - a.points || b.soloWins - a.soloWins || b.kills - a.kills);
  let curPlace = 1;
  for (let i = 0; i < rows.length; i++) {
    if (i > 0 && rows[i].points < rows[i - 1].points) curPlace = i + 1;
    rows[i].seriesPlace = curPlace;
  }
  return rows;
}

class FfaLadderManager {
  constructor(opts = {}) {
    this.ladderManager = opts.ladderManager;
    this.dataDir = opts.ffaDir || path.join(this.ladderManager.dataDir, 'ffa');
    this.codesDir = path.join(this.dataDir, 'codes');
    this.tapesDir = path.join(this.dataDir, 'tapes');
    this.stateFile = path.join(this.dataDir, 'ffa_state.json');
    this.maxGameSec = Number(opts.ffaMaxGameSec) || 75;
    this.cooldownMs = opts.ffaCooldownMs != null ? Number(opts.ffaCooldownMs) : 10_000;
    this.shouldYieldToRooms = typeof opts.shouldYieldToRooms === 'function' ? opts.shouldYieldToRooms : () => false;

    for (const m of FFA_MODES) {
      fs.mkdirSync(path.join(this.codesDir, m), { recursive: true, mode: 0o700 });
    }
    fs.mkdirSync(this.tapesDir, { recursive: true, mode: 0o700 });

    this.state = this._loadState();
    this.jobs = new Map();
    this.queue = [];
    this.processing = false;
    this.destroyed = false;
    this.activeWorker = null;
    this.replayCache = new Map();
    this._pruneTapes();
  }

  _emptyState() {
    const tracks = {};
    for (const m of FFA_MODES) {
      tracks[m] = { mode: m, entries: {}, history: [] };
    }
    return { version: 1, updatedAt: new Date().toISOString(), tracks };
  }

  _loadState() {
    if (!fs.existsSync(this.stateFile)) return this._emptyState();
    try {
      const parsed = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      const base = this._emptyState();
      for (const m of FFA_MODES) {
        if (parsed?.tracks?.[m]) {
          base.tracks[m].entries = parsed.tracks[m].entries || {};
          base.tracks[m].history = Array.isArray(parsed.tracks[m].history) ? parsed.tracks[m].history.slice(0, MAX_FFA_HISTORY) : [];
        }
      }
      return base;
    } catch (_) {
      return this._emptyState();
    }
  }

  _saveState() {
    this.state.updatedAt = new Date().toISOString();
    writeAtomic(this.stateFile, JSON.stringify(this.state, null, 2) + '\n');
  }

  _codePath(mode, playerId) {
    return path.join(this.codesDir, normalizeFfaMode(mode), `${playerId}.js`);
  }

  _tapePath(seriesId) {
    const clean = String(seriesId || '').replace(/[^A-Za-z0-9_-]/g, '');
    return path.join(this.tapesDir, `${clean}.tape.json.gz`);
  }

  _runWorkerOnce(type, payload, onProgress = null, timeoutMs = 180_000) {
    return new Promise((resolve, reject) => {
      if (this.destroyed) return reject(new Error('服务正在关闭'));
      const worker = new Worker(WORKER_PATH, { resourceLimits: WORKER_LIMITS });
      this.activeWorker = worker;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.activeWorker = null;
        worker.terminate().catch(() => {});
        reject(new Error('混战沙盒推演超时中止'));
      }, timeoutMs);
      if (timer.unref) timer.unref();
      const finish = (err, res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.activeWorker = null;
        worker.terminate().catch(() => {});
        if (err) reject(err);
        else resolve(res);
      };
      worker.on('message', msg => {
        if (msg && msg.progress) { if (onProgress) onProgress(msg); return; }
        if (msg && msg.ok) finish(null, msg.result);
        else finish(new Error(msg?.error || '混战沙盒执行失败'));
      });
      worker.on('error', finish);
      worker.on('exit', c => { if (!settled && c !== 0) finish(new Error(`Worker exited ${c}`)); });
      worker.postMessage({ id: 1, type, payload });
    });
  }

  getPublicState(authToken = null, modeRaw = 'ffa-plus') {
    const { mode, powerupsOn, magazineOn } = ffaModeFlags(modeRaw);
    const track = this.state.tracks[mode];
    const meInfo = authToken ? this.ladderManager.verifyPlayerToken(authToken) : null;
    const rows = [];

    for (const [pid, ent] of Object.entries(track.entries)) {
      const pRef = this.ladderManager.state.players[pid];
      if (!pRef || pRef.banned || !ent.active) continue;
      rows.push({
        id: pid,
        isBuiltin: false,
        nickname: pRef.nickname,
        strategyName: ent.strategyName || `${pRef.nickname}-AI`,
        baseModel: ent.baseModel || pRef.baseModel,
        aiBrand: ent.aiBrand || pRef.aiBrand || '',
        aiModel: ent.aiModel || pRef.aiModel || '',
        skinUrl: pRef.skinUrl || null,
        rating: Number(ent.rating) ?? 1000,
        games: Number(ent.games) || 0,
        seriesCount: Number(ent.seriesCount) || 0,
        soloWins: Number(ent.soloWins) || 0,
        kills: Number(ent.kills) || 0,
        deaths: Number(ent.deaths) || 0,
        recentDeltas: (ent.recentDeltas || []).slice(0, 10),
      });
    }
    for (const b of BUILTIN_BOTS) {
      rows.push({
        id: b.id,
        isBuiltin: true,
        nickname: b.nickname,
        strategyName: b.strategyName,
        style: b.style,
        baseModel: b.baseModel,
        aiBrand: b.aiBrand,
        aiModel: b.aiModel,
        skinUrl: null,
        rating: b.rating,
        games: 0,
        seriesCount: 0,
        soloWins: 0,
        kills: 0,
        deaths: 0,
        recentDeltas: [],
      });
    }
    rows.sort((a, b) => b.rating - a.rating || b.soloWins - a.soloWins || String(a.id).localeCompare(String(b.id)));
    rows.forEach((r, idx) => { r.rank = idx + 1; });

    let me = null;
    if (meInfo) {
      const myEntry = track.entries[meInfo.playerId] || null;
      const myRow = rows.find(r => r.id === meInfo.playerId);
      me = {
        ...meInfo,
        active: Boolean(myEntry && myEntry.active),
        hasCode: fs.existsSync(this._codePath(mode, meInfo.playerId)),
        strategyName: myEntry?.strategyName || `${meInfo.nickname}-FFA`,
        rating: myEntry ? myEntry.rating : 1000,
        rank: myRow ? myRow.rank : null,
        games: myEntry?.games || 0,
        soloWins: myEntry?.soloWins || 0,
        recentDeltas: myEntry?.recentDeltas || [],
      };
    }

    return {
      mode,
      size: FFA_SIZE,
      powerupsOn,
      magazineOn,
      refereeOnline: !this.destroyed,
      queueSize: this.queue.length + (this.processing ? 1 : 0),
      updatedAt: this.state.updatedAt,
      standings: rows,
      history: track.history.map((h, idx) => ({
        ...h,
        hasReplay: idx === 0 && Boolean(h.seriesId && fs.existsSync(this._tapePath(h.seriesId))),
      })),
      me,
    };
  }

  async submitSeries(body = {}) {
    const { mode, powerupsOn, magazineOn } = ffaModeFlags(body.mode);
    const roundsRaw = Number(body.rounds);
    const rounds = Number.isInteger(roundsRaw) ? Math.max(5, Math.min(20, roundsRaw)) : 9;
    let playerInfo = body.authToken ? this.ladderManager.verifyPlayerToken(body.authToken) : null;
    let freshAuthToken = null;
    let issuedPasscode = null;

    const decl = formatBrandModel(body.aiBrand, body.aiModel, body.baseModel || playerInfo?.baseModel || 'Claude');
    let code = typeof body.code === 'string' && body.code.trim() ? body.code : '';
    if (!code && playerInfo && body.reuseCurrent) {
      const saved = this._codePath(mode, playerInfo.playerId);
      if (fs.existsSync(saved)) code = fs.readFileSync(saved, 'utf8');
    }
    if (code.trim().length < 10) {
      throw new Error('请上传有效的单文件 .js 策略代码（或先上传一次后再点「再战一组」）。');
    }
    if (Buffer.byteLength(code, 'utf8') > 256 * 1024) {
      throw new Error('上传策略大小不能超过 256 KB。');
    }

    const preflight = await this._runWorkerOnce('preflight', { code, powerupsOn, magazineOn }, null, 25_000);
    if (!preflight || !preflight.ok) {
      throw new Error(`策略未通过 QuickJS 沙盒预检：${preflight?.error || '未知错误'}`);
    }

    if (!playerInfo) {
      const reg = this.ladderManager.authenticateOrRegister({
        passcode: body.passcode,
        nickname: body.nickname,
        baseModel: decl.baseModel,
        aiBrand: decl.aiBrand,
        aiModel: decl.aiModel,
        mode: 'auto',
        ladderMode: 'standard',
      });
      playerInfo = this.ladderManager.verifyPlayerToken(reg.authToken);
      freshAuthToken = reg.authToken;
      issuedPasscode = reg.issuedPasscode;
    }
    if (!playerInfo) throw new Error('天梯身份校验失败，请检查口令。');

    for (const j of this.jobs.values()) {
      if (j.playerId === playerInfo.playerId && (j.status === 'queued' || j.status === 'running')) {
        throw new Error('你已有一组排队或进行中的混战系列赛，请等待结算后再提交。');
      }
    }

    const track = this.state.tracks[mode];
    const prevEnt = track.entries[playerInfo.playerId];
    if (this.cooldownMs > 0 && prevEnt?.lastSubmitAt && Date.now() - prevEnt.lastSubmitAt < this.cooldownMs) {
      throw new Error('提交间隔至少 10 秒，请稍候再试。');
    }

    const strategyName = String(body.strategyName || prevEnt?.strategyName || `${playerInfo.nickname}-AI`).trim().slice(0, 32);
    writeAtomic(this._codePath(mode, playerInfo.playerId), code);
    track.entries[playerInfo.playerId] = {
      ...(prevEnt || { rating: 1000, games: 0, seriesCount: 0, soloWins: 0, kills: 0, deaths: 0, recentDeltas: [] }),
      active: true,
      strategyName,
      baseModel: decl.baseModel,
      aiBrand: decl.aiBrand,
      aiModel: decl.aiModel,
      lastSubmitAt: Date.now(),
    };
    this._saveState();

    const jobId = `ffa_${crypto.randomBytes(9).toString('hex')}`;
    const job = {
      id: jobId,
      mode,
      powerupsOn,
      magazineOn,
      rounds,
      status: 'queued',
      error: null,
      createdAt: new Date().toISOString(),
      finishedAt: null,
      playerId: playerInfo.playerId,
      challengerNickname: playerInfo.nickname,
      currentRound: 0,
      settlement: null,
    };
    this.jobs.set(jobId, job);
    this.queue.push(job);
    this._kickQueue();

    return {
      jobId,
      authToken: freshAuthToken || body.authToken,
      issuedPasscode,
      preflight,
      job: this.serializeJob(jobId),
    };
  }

  serializeJob(jobId) {
    const j = this.jobs.get(jobId);
    if (!j) return null;
    return {
      jobId: j.id,
      mode: j.mode,
      rounds: j.rounds,
      currentRound: j.currentRound,
      status: j.status,
      error: j.error,
      challengerNickname: j.challengerNickname,
      settlement: j.settlement,
      finishedAt: j.finishedAt,
    };
  }

  _selectParticipants(mode, challengerId) {
    const track = this.state.tracks[mode];
    const chEnt = track.entries[challengerId];
    const pRef = this.ladderManager.state.players[challengerId];
    const myRating = chEnt ? chEnt.rating : 1000;
    const challenger = {
      id: challengerId,
      isBuiltin: false,
      nickname: pRef.nickname,
      strategyName: chEnt.strategyName,
      baseModel: chEnt.baseModel || pRef.baseModel,
      skinUrl: pRef.skinUrl || null,
      startRating: myRating,
      code: fs.readFileSync(this._codePath(mode, challengerId), 'utf8'),
    };

    const humanCandidates = [];
    for (const [pid, ent] of Object.entries(track.entries)) {
      if (pid === challengerId || !ent.active) continue;
      const pr = this.ladderManager.state.players[pid];
      const cp = this._codePath(mode, pid);
      if (!pr || pr.banned || !fs.existsSync(cp)) continue;
      humanCandidates.push({
        id: pid,
        isBuiltin: false,
        nickname: pr.nickname,
        strategyName: ent.strategyName || pr.nickname,
        baseModel: ent.baseModel || pr.baseModel,
        skinUrl: pr.skinUrl || null,
        startRating: Number(ent.rating) ?? 1000,
        diff: Math.abs((Number(ent.rating) ?? 1000) - myRating) + Math.random() * 0.5,
        code: fs.readFileSync(cp, 'utf8'),
      });
    }
    humanCandidates.sort((a, b) => a.diff - b.diff);
    const chosenHumans = humanCandidates.slice(0, 6);
    const neededBots = FFA_SIZE - 1 - chosenHumans.length;
    const sortedBots = BUILTIN_BOTS
      .map(b => ({ ...b, startRating: b.rating, diff: Math.abs(b.rating - myRating) + Math.random() * 0.5 }))
      .sort((a, b) => a.diff - b.diff)
      .slice(0, neededBots);

    return [challenger, ...chosenHumans, ...sortedBots];
  }

  _kickQueue() {
    if (this.processing || this.destroyed) return;
    const next = this.queue.shift();
    if (!next) return;
    this.processing = true;
    this._executeSeries(next)
      .catch(err => {
        next.status = 'error';
        next.error = err?.message || String(err);
        next.finishedAt = new Date().toISOString();
      })
      .finally(() => {
        this.processing = false;
        if (!this.destroyed && this.queue.length > 0) setImmediate(() => this._kickQueue());
      });
  }

  async _executeSeries(job) {
    job.status = 'running';
    const participants = this._selectParticipants(job.mode, job.playerId);
    // Assign fixed roster seatIds 1..9, then rotate spawn order each round!
    const roster = participants.map((p, idx) => ({ ...p, seatId: idx + 1 }));
    let order = [...roster];
    for (let i = order.length - 1; i > 0; i--) {
      const k = crypto.randomInt(i + 1);
      [order[i], order[k]] = [order[k], order[i]];
    }
    const baseSeed = crypto.randomInt(10000, 2000000000);
    const roundOutcomes = [];
    const tapeItems = [];

    for (let r = 1; r <= job.rounds; r++) {
      if (this.destroyed) throw new Error('服务关闭');
      job.currentRound = r;
      if (r > 1) order.push(order.shift());
      const seed = (baseSeed + Math.imul(r - 1, 0x9e3779b9)) >>> 0;
      const gameRes = await this._runWorkerOnce('runGame', {
        seed,
        roundNo: 1,
        gameNo: r,
        powerupsOn: job.powerupsOn,
        magazineOn: job.magazineOn,
        dynamicZoneOn: true,
        overtimeOn: false,
        maxGameSec: this.maxGameSec,
        mapSize: '9x9',
        frameStride: 4,
        players: order.map(p => ({
          seatId: p.seatId,
          tankName: p.nickname,
          baseModel: p.baseModel,
          skinUrl: p.skinUrl || null,
          version: 1,
          code: p.code,
        })),
      });

      const stBySeat = new Map((gameRes.standings || []).map(s => [s.seatId, s]));
      const entries = roster.map(p => {
        const st = stBySeat.get(p.seatId);
        const ps = gameRes.playerStats?.[p.seatId];
        const faulted = Boolean(ps && (ps.timeouts >= 40 || ps.errors > 5));
        return {
          id: p.id,
          seatId: p.seatId,
          place: st ? st.rank : FFA_SIZE,
          kills: st ? st.kills : 0,
          dead: st ? !st.alive : true,
          soloWin: Boolean(!gameRes.timedOut && gameRes.winnerId === p.seatId),
          faulted,
        };
      });
      roundOutcomes.push({ round: r, seed, entries });
      tapeItems.push({
        gameNo: r,
        seed,
        durationSec: gameRes.durationSec,
        timedOut: gameRes.timedOut,
        winnerId: gameRes.winnerId,
        killFeed: gameRes.killFeed,
        standings: gameRes.standings,
        header: {
          roundNo: 1,
          gameNo: r,
          totalGames: job.rounds,
          seed,
          cols: gameRes.cols,
          rows: gameRes.rows,
          board: gameRes.board,
          walls: gameRes.walls,
          rosterColors: gameRes.rosterColors,
          maxGameSec: this.maxGameSec,
          powerupsOn: job.powerupsOn,
          magazineOn: job.magazineOn,
          dynamicZoneOn: true,
          durationSec: gameRes.durationSec,
          timedOut: gameRes.timedOut,
          winnerId: gameRes.winnerId,
          players: order.map(p => ({
            seatId: p.seatId,
            nickname: p.nickname,
            tankName: p.nickname,
            baseModel: p.baseModel,
            skinUrl: p.skinUrl || null,
            version: 1,
          })),
        },
        actionTape: gameRes.actionTape,
      });
    }

    const settlement = computeSeriesEloSettlement(roster, roundOutcomes);
    const finishedAt = new Date().toISOString();
    const track = this.state.tracks[job.mode];
    for (const row of settlement) {
      if (row.isBuiltin) continue;
      const ent = track.entries[row.id];
      if (!ent) continue;
      ent.rating = row.newRating;
      ent.games = (ent.games || 0) + job.rounds;
      ent.seriesCount = (ent.seriesCount || 0) + 1;
      ent.soloWins = (ent.soloWins || 0) + row.soloWins;
      ent.kills = (ent.kills || 0) + row.kills;
      ent.deaths = (ent.deaths || 0) + row.deaths;
      if (row.faults > 0) ent.active = false;
      ent.recentDeltas = [{ seriesId: job.id, at: finishedAt, place: row.seriesPlace, delta: row.delta, rounds: job.rounds }, ...(ent.recentDeltas || [])].slice(0, 12);
    }

    const historyRow = {
      seriesId: job.id,
      mode: job.mode,
      powerupsOn: job.powerupsOn,
      magazineOn: job.magazineOn,
      rounds: job.rounds,
      maxCap: 2 * job.rounds,
      challengerId: job.playerId,
      challengerNickname: job.challengerNickname,
      finishedAt,
      settlement,
    };
    track.history.unshift(historyRow);
    if (track.history.length > MAX_FFA_HISTORY) track.history.length = MAX_FFA_HISTORY;
    this._saveState();

    writeAtomic(
      this._tapePath(job.id),
      zlib.gzipSync(Buffer.from(JSON.stringify({ format: 'ffa_tape_archive_v1', ...historyRow, tapes: tapeItems }), 'utf8'), { level: 6 })
    );
    this._pruneTapes();

    job.settlement = settlement;
    job.finishedAt = finishedAt;
    job.status = 'done';
  }

  _collectRetainedTapeIds() {
    const keep = new Set();
    const tracks = this.state?.tracks || {};
    for (const m of FFA_MODES) {
      const latestId = tracks[m]?.history?.[0]?.seriesId;
      if (latestId) keep.add(latestId);
    }
    return keep;
  }

  _pruneTapes() {
    try {
      const keep = this._collectRetainedTapeIds();
      const files = fs.readdirSync(this.tapesDir).filter(f => f.endsWith('.tape.json.gz'));
      for (const f of files) {
        const sid = f.slice(0, -'.tape.json.gz'.length);
        if (!keep.has(sid)) {
          try { fs.unlinkSync(path.join(this.tapesDir, f)); } catch (_) {}
          if (this.replayCache) this.replayCache.delete(sid);
        }
      }
    } catch (_) {}
  }

  async getSeriesReplayWire(seriesId) {
    const clean = String(seriesId || '').replace(/[^A-Za-z0-9_-]/g, '');
    if (!clean) return null;
    if (this.replayCache.has(clean)) return this.replayCache.get(clean);
    const tp = this._tapePath(clean);
    if (!fs.existsSync(tp)) return null;
    const archive = JSON.parse(zlib.gunzipSync(fs.readFileSync(tp)).toString('utf8'));
    const games = [];
    for (const item of archive.tapes || []) {
      const replayed = await this._runWorkerOnce('replayTape', { tapeDoc: item.actionTape, opts: { frameStride: 1 } }, null, 35_000);
      games.push({
        gameNo: item.gameNo,
        seed: item.seed,
        durationSec: item.durationSec,
        timedOut: item.timedOut,
        winnerId: item.winnerId,
        killFeed: item.killFeed,
        standings: item.standings,
        pack: packGameForClient(item.header, replayed, 60),
      });
    }
    const payload = { ...archive, tapes: undefined, replayFps: 60, games };
    const gzBuf = zlib.gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'), { level: 6 });
    const wire = { gzBuf, etag: `"ffa-rep-${clean}"` };
    if (this.replayCache.size >= 8) this.replayCache.delete(this.replayCache.keys().next().value);
    this.replayCache.set(clean, wire);
    return wire;
  }

  async runExhibitionWire(modeRaw = 'ffa-plus') {
    const { mode, powerupsOn, magazineOn } = ffaModeFlags(modeRaw);
    const cacheKey = `demo:${mode}`;
    if (this.replayCache.has(cacheKey)) return this.replayCache.get(cacheKey);
    const roster = BUILTIN_BOTS.map((b, idx) => ({ ...b, seatId: idx + 1 }));
    const games = [];
    for (let r = 1; r <= 3; r++) {
      const seed = 202600 + r * 313;
      const order = [...roster.slice(r - 1), ...roster.slice(0, r - 1)];
      const gameRes = await this._runWorkerOnce('runGame', {
        seed,
        roundNo: 1,
        gameNo: r,
        powerupsOn,
        magazineOn,
        dynamicZoneOn: true,
        overtimeOn: false,
        maxGameSec: 50,
        mapSize: '9x9',
        frameStride: 1,
        players: order.map(p => ({ seatId: p.seatId, tankName: p.nickname, baseModel: p.baseModel, version: 1, code: p.code })),
      });
      const header = {
        roundNo: 1, gameNo: r, totalGames: 3, seed, cols: gameRes.cols, rows: gameRes.rows,
        board: gameRes.board, walls: gameRes.walls, rosterColors: gameRes.rosterColors,
        maxGameSec: 50, powerupsOn, magazineOn, dynamicZoneOn: true,
        durationSec: gameRes.durationSec, timedOut: gameRes.timedOut, winnerId: gameRes.winnerId,
        players: order.map(p => ({ seatId: p.seatId, nickname: p.nickname, tankName: p.nickname, baseModel: p.baseModel, version: 1 })),
      };
      games.push({ gameNo: r, seed, durationSec: gameRes.durationSec, winnerId: gameRes.winnerId, standings: gameRes.standings, pack: packGameForClient(header, gameRes, 60) });
    }
    const gzBuf = zlib.gzipSync(Buffer.from(JSON.stringify({ mode, exhibition: true, replayFps: 60, games }), 'utf8'), { level: 6 });
    const wire = { gzBuf, etag: `"ffa-demo-${mode}"` };
    this.replayCache.set(cacheKey, wire);
    return wire;
  }

  destroy() {
    this.destroyed = true;
    this.queue.length = 0;
    if (this.activeWorker) {
      this.activeWorker.terminate().catch(() => {});
      this.activeWorker = null;
    }
  }
}

module.exports = {
  FFA_MODES,
  BUILTIN_BOTS,
  normalizeFfaMode,
  computeSeriesEloSettlement,
  FfaLadderManager,
};
