'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { Worker } = require('worker_threads');
const { normalizeCode, generatePasscode } = require('./passcode_store');
const { packGameForClient } = require('./room_manager');
const { buildPlayerDiagnostic } = require('./scoring');

const WORKER_PATH = path.join(__dirname, 'sim_worker.js');
const DEFAULT_LADDER_DIR = path.join(__dirname, '..', 'data', 'ladder');
const GATEKEEPER_ID = 'gatekeeper_fablev2';
const MAX_DEFENSE_HISTORY = 50;

const FABLE_V2_PATH = [
  path.join(__dirname, '..', '..', 'ai', 'fablev2.js'),
  path.join(__dirname, '..', 'ai', 'fablev2.js'),
].find(p => fs.existsSync(p));

if (!FABLE_V2_PATH) {
  throw new Error('Cannot locate ai/fablev2.js for Ladder gatekeeper');
}
const GATEKEEPER_CODE = fs.readFileSync(FABLE_V2_PATH, 'utf8');

const RESERVED_NICKNAMES = new Set([
  'fablev2',
  'fable v2',
  'fable_v2',
  '守门员',
  '官方守门员',
  '官方基准',
  '管理员',
  '官方',
  'admin',
  'administrator',
  'system',
]);

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function sanitizeNickname(raw) {
  const cleaned = String(raw || '')
    .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length < 2 || cleaned.length > 18) {
    throw new Error('专属昵称长度须在 2 至 18 个字符之间。');
  }
  if (/[<>"'`/\\]/.test(cleaned)) {
    throw new Error('专属昵称不能包含特殊符号（< > " \' ` / \\）。');
  }
  const norm = cleaned.toLowerCase();
  if (RESERVED_NICKNAMES.has(norm) || norm.includes('守门员') || norm.includes('管理员')) {
    throw new Error('该昵称为系统保留名称，请换一个专属昵称。');
  }
  return { nickname: cleaned, nicknameNorm: norm };
}

function sanitizeBaseModel(raw) {
  const cleaned = String(raw || 'Claude')
    .replace(/[\u0000-\u001F\u007F<>]/g, '')
    .trim()
    .slice(0, 48);
  return cleaned || 'Claude';
}

function serializeDefenseEntry(entry) {
  return {
    challengeId: typeof entry.challengeId === 'string' ? entry.challengeId : null,
    at: typeof entry.at === 'string' ? entry.at : null,
    challengerNickname: typeof entry.challengerNickname === 'string' ? entry.challengerNickname : '',
    challengerBaseModel: typeof entry.challengerBaseModel === 'string' ? entry.challengerBaseModel : '',
    defended: entry.defended === true,
    defenderWins: Number(entry.defenderWins) || 0,
    challengerWins: Number(entry.challengerWins) || 0,
    draws: Number(entry.draws) || 0,
    rankBefore: Number(entry.rankBefore) || null,
    rankAfter: Number(entry.rankAfter) || null,
  };
}

function restoreDefenseHistory(history) {
  return Array.isArray(history)
    ? history.filter(entry => typeof entry?.defended === 'boolean').map(serializeDefenseEntry)
    : [];
}

function writeAtomic(filePath, bufOrStr) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomInt(100000)}`;
  fs.writeFileSync(tmp, bufOrStr, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch (_) {}
}

class LadderManager {
  constructor(opts = {}) {
    this.dataDir = opts.ladderDir || DEFAULT_LADDER_DIR;
    this.codesDir = path.join(this.dataDir, 'codes');
    this.recordsDir = path.join(this.dataDir, 'records');
    this.stateFile = path.join(this.dataDir, 'state.json');

    this.passcodeStore = opts.passcodeStore || null;
    this.passcodeErrMsg = opts.passcodeErrMsg || '天梯专用口令无效或已被使用，请联系管理员获取。';
    this.shouldYieldToRooms = typeof opts.shouldYieldToRooms === 'function' ? opts.shouldYieldToRooms : () => false;

    this.pairsCount = Number(opts.ladderPairsCount) || 5;
    this.maxGames = this.pairsCount * 2; // 5 pairs × 2 swapped spawns = 10 games
    this.earlyStopThreshold = Math.floor(this.maxGames / 2) + 1; // > 5 wins/losses => 6
    this.mapSize = opts.ladderMapSize || '7x7';
    this.maxGameSec = Number(opts.ladderMaxGameSec) || 45;
    this.overtimeMaxSec = Number(opts.ladderOvertimeMaxSec) || 20;
    this.frameStride = Number(opts.ladderFrameStride) || 4; // 60 / 4 = 15 fps compact storage
    this.cooldownMs = opts.ladderCooldownMs != null ? Number(opts.ladderCooldownMs) : 10_000;
    this.maxQueueSize = Number(opts.ladderMaxQueueSize) || 8;

    fs.mkdirSync(this.codesDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.recordsDir, { recursive: true, mode: 0o700 });

    this.state = this._loadState();
    this.jobs = new Map(); // jobId -> job state (evicted after 30 min)
    this.queue = [];
    this.processing = false;
    this.destroyed = false;
    this.activeWorker = null;
  }

  _emptyState() {
    return {
      version: 1,
      updatedAt: new Date().toISOString(),
      ladderOrder: [],
      gatekeeper: {
        id: GATEKEEPER_ID,
        nickname: 'Fable v2',
        baseModel: '官方基准',
        wins: 0,
        totalMatches: 0,
        defenseWins: 0,
        defenseLosses: 0,
        defenseHistory: [],
      },
      players: {},
    };
  }

  _loadState() {
    if (!fs.existsSync(this.stateFile)) {
      return this._emptyState();
    }
    try {
      const raw = fs.readFileSync(this.stateFile, 'utf8');
      if (!raw.trim()) return this._emptyState();
      const parsed = JSON.parse(raw);
      const base = this._emptyState();
      const players = parsed && typeof parsed.players === 'object' && parsed.players ? parsed.players : {};
      for (const p of Object.values(players)) {
        if (!p || typeof p !== 'object') continue;
        const history = restoreDefenseHistory(Array.isArray(p.defenseHistory) ? p.defenseHistory : [p.lastDefenseMeta]);
        const wins = history.filter(entry => entry.defended).length;
        p.defenseWins = Number(p.defenseWins ?? wins) || 0;
        p.defenseLosses = Number(p.defenseLosses ?? (history.length - wins)) || 0;
        p.defenseHistory = history.slice(0, MAX_DEFENSE_HISTORY);
        p.lastDefenseMeta = history[0] || null;
      }
      const savedGatekeeper = parsed?.gatekeeper || {};
      const gatekeeperHistory = restoreDefenseHistory(savedGatekeeper.defenseHistory);
      const gatekeeperWins = Number(savedGatekeeper.wins) || 0;
      const gatekeeperMatches = Number(savedGatekeeper.totalMatches) || 0;
      const gatekeeperDefenseWins = gatekeeperMatches ? gatekeeperWins : gatekeeperHistory.filter(entry => entry.defended).length;
      const gatekeeperDefenseLosses = gatekeeperMatches ? Math.max(0, gatekeeperMatches - gatekeeperWins) : gatekeeperHistory.length - gatekeeperDefenseWins;
      const ladderOrder = Array.isArray(parsed?.ladderOrder)
        ? parsed.ladderOrder.filter(id => players[id] && players[id].ranked)
        : [];
      return {
        version: 1,
        updatedAt: parsed.updatedAt || base.updatedAt,
        ladderOrder,
        gatekeeper: {
          ...base.gatekeeper,
          wins: gatekeeperWins,
          totalMatches: gatekeeperMatches,
          defenseWins: Number(savedGatekeeper.defenseWins ?? gatekeeperDefenseWins) || 0,
          defenseLosses: Number(savedGatekeeper.defenseLosses ?? gatekeeperDefenseLosses) || 0,
          defenseHistory: gatekeeperHistory.slice(0, MAX_DEFENSE_HISTORY),
        },
        players,
      };
    } catch (_) {
      return this._emptyState();
    }
  }

  _saveState() {
    this.state.updatedAt = new Date().toISOString();
    writeAtomic(this.stateFile, JSON.stringify(this.state, null, 2) + '\n');
  }

  _codePath(playerId) {
    return path.join(this.codesDir, `${playerId}.js`);
  }

  _recordPath(playerId) {
    return path.join(this.recordsDir, `${playerId}.json.gz`);
  }

  _findPlayerByAuthToken(authToken) {
    if (!authToken || typeof authToken !== 'string') return null;
    const tokHash = sha256Hex(`ladder_tok:${authToken.trim()}`);
    for (const p of Object.values(this.state.players)) {
      if (p && !p.banned && p.authTokenHash === tokHash) return p;
    }
    return null;
  }

  _findPlayerByPasscode(passcode) {
    const norm = normalizeCode(passcode);
    if (!norm) return null;
    const passHash = sha256Hex(`ladder_pass:${norm}`);
    for (const p of Object.values(this.state.players)) {
      if (p && p.passcodeHash === passHash) return p;
    }
    return null;
  }

  _findPlayerByNicknameNorm(norm) {
    for (const p of Object.values(this.state.players)) {
      if (p && !p.banned && p.nicknameNorm === norm) return p;
    }
    return null;
  }

  _issueSessionToken(player) {
    const authToken = crypto.randomBytes(24).toString('hex');
    player.authTokenHash = sha256Hex(`ladder_tok:${authToken}`);
    player.updatedAt = new Date().toISOString();
    this._saveState();
    return authToken;
  }

  authenticateOrRegister({ passcode, nickname, baseModel, mode = 'auto' } = {}) {
    const normPass = normalizeCode(passcode);
    const existingByPass = normPass ? this._findPlayerByPasscode(normPass) : null;

    if (existingByPass) {
      if (existingByPass.banned) {
        throw new Error('该账号已被管理员封禁移出天梯。');
      }
      if (mode !== 'recover' && nickname && String(nickname).trim()) {
        const wantNorm = String(nickname).trim().replace(/\s+/g, ' ').toLowerCase();
        if (wantNorm !== existingByPass.nicknameNorm) {
          throw new Error(`该口令已永久绑定专属昵称「${existingByPass.nickname}」，一码一号不可更改昵称（如需找回请直接用该口令登录）。`);
        }
      }
      if (baseModel && !existingByPass.ranked) {
        existingByPass.baseModel = sanitizeBaseModel(baseModel);
      }
      const authToken = this._issueSessionToken(existingByPass);
      return {
        recovered: true,
        authToken,
        issuedPasscode: null,
        me: this._serializeMe(existingByPass),
        ladder: this.getPublicState(authToken),
      };
    }

    if (mode === 'recover') {
      throw new Error('未找到与该口令绑定的天梯专属昵称，请核对口令是否正确。');
    }

    const { nickname: cleanNick, nicknameNorm } = sanitizeNickname(nickname);
    if (this._findPlayerByNicknameNorm(nicknameNorm)) {
      throw new Error(`专属昵称「${cleanNick}」已被占用，请更换昵称（若这是你的身份，请用原口令找回）。`);
    }

    const requirePasscode = Boolean(this.passcodeStore && this.passcodeStore.isEnabled());
    let finalPassNorm = normPass;
    let issuedPasscode = null;

    if (requirePasscode) {
      const chk = this.passcodeStore.inspect
        ? this.passcodeStore.inspect(finalPassNorm, 'ladder')
        : { ok: this.passcodeStore.peekValid(finalPassNorm, 'ladder') };
      if (!chk.ok) {
        if (chk.reason === 'wrong_scope') {
          throw new Error('该口令为「多人混战建房口令」，不可用于天梯赛注册；请向管理员获取天梯专用口令（RANK- 开头）。');
        }
        throw new Error(this.passcodeErrMsg);
      }
      const consumed = this.passcodeStore.consume(finalPassNorm, {
        scope: 'ladder',
        roomCode: 'LADDER',
        host: cleanNick,
      });
      if (!consumed) {
        throw new Error(this.passcodeErrMsg);
      }
    } else if (!finalPassNorm) {
      finalPassNorm = generatePasscode('RANK');
      issuedPasscode = finalPassNorm;
    }

    const playerId = `lp_${crypto.randomBytes(8).toString('hex')}`;
    const authToken = crypto.randomBytes(24).toString('hex');
    const nowIso = new Date().toISOString();

    const player = {
      id: playerId,
      nickname: cleanNick,
      nicknameNorm,
      baseModel: sanitizeBaseModel(baseModel),
      passcodeHash: sha256Hex(`ladder_pass:${finalPassNorm}`),
      authTokenHash: sha256Hex(`ladder_tok:${authToken}`),
      wins: 0,
      totalMatches: 0,
      defenseWins: 0,
      defenseLosses: 0,
      defenseHistory: [],
      ranked: false,
      banned: false,
      createdAt: nowIso,
      updatedAt: nowIso,
      lastChallengeAt: 0,
      lastFailedKey: '',
      latestChallengeMeta: null,
      lastDefenseMeta: null,
    };

    this.state.players[playerId] = player;
    this._saveState();

    return {
      recovered: false,
      authToken,
      issuedPasscode,
      me: this._serializeMe(player),
      ladder: this.getPublicState(authToken),
    };
  }

  _getRankOf(playerId) {
    const idx = this.state.ladderOrder.indexOf(playerId);
    return idx === -1 ? null : idx + 1;
  }

  _findActiveJobForPlayer(playerId) {
    for (const job of this.jobs.values()) {
      if (job.playerId === playerId && (job.status === 'queued' || job.status === 'running')) {
        return job.id;
      }
    }
    return null;
  }

  _serializeDefense(entity) {
    const defenseWins = Number(entity?.defenseWins) || 0;
    const defenseLosses = Number(entity?.defenseLosses) || 0;
    const history = Array.isArray(entity?.defenseHistory) ? entity.defenseHistory : [];
    return {
      defenseWins,
      defenseLosses,
      defenseCount: defenseWins + defenseLosses || history.length,
      defenseHistory: history.slice(0, 30).map(serializeDefenseEntry),
    };
  }

  _recordDefense(defender, challenger, job, finishedAt, rankBefore = null, rankAfter = null) {
    const entry = {
      challengeId: job.id,
      at: finishedAt,
      challengerNickname: challenger.nickname,
      challengerBaseModel: job.challengerBaseModel,
      defended: !job.succeeded,
      defenderWins: job.defenderWins,
      challengerWins: job.challengerWins,
      draws: job.draws,
      rankBefore,
      rankAfter,
    };
    defender.defenseWins = (defender.defenseWins || 0) + (entry.defended ? 1 : 0);
    defender.defenseLosses = (defender.defenseLosses || 0) + (entry.defended ? 0 : 1);
    defender.defenseHistory.unshift(entry);
    if (defender.defenseHistory.length > MAX_DEFENSE_HISTORY) defender.defenseHistory.length = MAX_DEFENSE_HISTORY;
    return entry;
  }

  _serializeMe(player) {
    if (!player) return null;
    const rank = this._getRankOf(player.id);
    return {
      playerId: player.id,
      nickname: player.nickname,
      baseModel: player.baseModel,
      ranked: Boolean(player.ranked && rank != null),
      rank,
      wins: player.wins || 0,
      totalMatches: player.totalMatches || 0,
      ...this._serializeDefense(player),
      latestChallengeMeta: player.latestChallengeMeta || null,
      lastDefenseMeta: player.lastDefenseMeta || null,
      activeJobId: this._findActiveJobForPlayer(player.id),
    };
  }

  getPublicState(authToken = null) {
    const mePlayer = authToken ? this._findPlayerByAuthToken(authToken) : null;
    const standings = [];
    for (let i = 0; i < this.state.ladderOrder.length; i++) {
      const pid = this.state.ladderOrder[i];
      const p = this.state.players[pid];
      if (!p || p.banned || !p.ranked) continue;
      standings.push({
        rank: standings.length + 1,
        playerId: p.id,
        nickname: p.nickname,
        baseModel: p.baseModel,
        wins: p.wins || 0,
        totalMatches: p.totalMatches || 0,
        ...this._serializeDefense(p),
      });
    }
    return {
      updatedAt: this.state.updatedAt,
      standings,
      gatekeeper: {
        id: GATEKEEPER_ID,
        rankLabel: '守门员',
        nickname: this.state.gatekeeper.nickname,
        baseModel: this.state.gatekeeper.baseModel,
        wins: this.state.gatekeeper.wins || 0,
        totalMatches: this.state.gatekeeper.totalMatches || 0,
        ...this._serializeDefense(this.state.gatekeeper),
      },
      me: this._serializeMe(mePlayer),
      rules: {
        pairsCount: this.pairsCount,
        maxGames: this.maxGames,
        earlyStopWins: this.earlyStopThreshold,
        mapSize: this.mapSize,
        maxGameSec: this.maxGameSec,
        overtimeMaxSec: this.overtimeMaxSec,
      },
    };
  }

  _runWorkerOnce(type, payload, onProgress = null, hardTimeoutMs = 95_000) {
    return new Promise((resolve, reject) => {
      if (this.destroyed) return reject(new Error('服务正在关闭'));
      const worker = new Worker(WORKER_PATH);
      this.activeWorker = worker;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.activeWorker = null;
        worker.terminate().catch(() => {});
        reject(new Error('沙盒对局计算超时中止'));
      }, hardTimeoutMs);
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
        if (msg && msg.progress) {
          if (typeof onProgress === 'function') onProgress(msg);
          return;
        }
        if (msg && msg.ok) finish(null, msg.result);
        else finish(new Error(msg?.error || '沙盒执行失败'));
      });
      worker.on('error', err => finish(err));
      worker.on('exit', code => {
        if (!settled && code !== 0) finish(new Error(`沙盒线程异常退出 (${code})`));
      });
      worker.postMessage({ id: 1, type, payload });
    });
  }

  async startChallenge(body = {}) {
    let player = body.authToken ? this._findPlayerByAuthToken(body.authToken) : null;
    let freshAuthToken = null;
    let issuedPasscode = null;

    const code = typeof body.code === 'string' ? body.code : '';
    if (code.trim().length < 10) {
      throw new Error('请先选择并上传有效的单文件 .js 坦克代码。');
    }
    if (Buffer.byteLength(code, 'utf8') > 256 * 1024) {
      throw new Error('上传的 .js 代码文件不能超过 256 KB。');
    }

    const baseModel = sanitizeBaseModel(body.baseModel || player?.baseModel || 'Claude');
    const targetId = String(body.targetId || '').trim();
    if (!targetId) {
      throw new Error('未指定挑战目标。');
    }

    // Run 3-second maze preflight BEFORE registering/consuming any one-time passcode!
    const preflight = await this._runWorkerOnce('preflight', { code }, null, 20_000);
    if (!preflight || !preflight.ok) {
      throw new Error(`代码未通过 3 秒迷宫沙盒体检：${preflight?.error || '未知错误'}`);
    }

    // Allow seamless first-time registration + challenge in one click
    if (!player) {
      const reg = this.authenticateOrRegister({
        passcode: body.passcode,
        nickname: body.nickname,
        baseModel,
        mode: 'auto',
      });
      player = this._findPlayerByAuthToken(reg.authToken);
      freshAuthToken = reg.authToken;
      issuedPasscode = reg.issuedPasscode;
    }

    if (!player || player.banned) {
      throw new Error('天梯身份无效或已被封禁，请重新用口令验证身份。');
    }

    const existingJobId = this._findActiveJobForPlayer(player.id);
    if (existingJobId) {
      throw new Error('你已有一场正在进行中的挑战，请等待当前挑战结算完成。');
    }

    if (this.queue.length >= this.maxQueueSize) {
      throw new Error('当前天梯挑战队列繁忙，请稍候片刻再发起挑战。');
    }

    const now = Date.now();
    if (this.cooldownMs > 0 && player.lastChallengeAt && now - player.lastChallengeAt < this.cooldownMs) {
      const waitSec = Math.ceil((this.cooldownMs - (now - player.lastChallengeAt)) / 1000);
      throw new Error(`挑战操作过快，请等待 ${waitSec} 秒后再发起下一场挑战。`);
    }

    const myRank = this._getRankOf(player.id);
    let challengeType = '';
    let defenderId = '';
    let defenderNickname = '';
    let defenderDisplayTank = '';
    let defenderBaseModel = '';
    let defenderCode = '';

    if (myRank == null) {
      // Unranked player: MUST beat Gatekeeper Fable v2 first
      if (targetId !== GATEKEEPER_ID) {
        throw new Error('你尚未入榜，请先点击「守门员 · Fable v2」完成闯关入榜挑战。');
      }
      challengeType = 'gatekeeper';
      defenderId = GATEKEEPER_ID;
      defenderNickname = this.state.gatekeeper.nickname;
      defenderDisplayTank = this.state.gatekeeper.nickname;
      defenderBaseModel = this.state.gatekeeper.baseModel;
      defenderCode = GATEKEEPER_CODE;
    } else if (targetId === player.id) {
      if (myRank !== 1) {
        throw new Error('仅天梯第 1 名可主动挑战自身旧代码来更新守擂代码；其他名次需向上挑战对手并获胜才能更新守擂代码。');
      }
      const savedPath = this._codePath(player.id);
      if (!fs.existsSync(savedPath)) {
        throw new Error('未找到当前守擂代码文件。');
      }
      challengeType = 'self_upgrade';
      defenderId = player.id;
      defenderNickname = player.nickname;
      defenderDisplayTank = `${player.nickname} (原守擂)`;
      defenderBaseModel = player.baseModel;
      defenderCode = fs.readFileSync(savedPath, 'utf8');
    } else {
      if (targetId === GATEKEEPER_ID) {
        throw new Error('你已成功入榜，无需重复挑战守门员，请向上挑战排在你前面的选手。');
      }
      const targetPlayer = this.state.players[targetId];
      const targetRank = this._getRankOf(targetId);
      if (!targetPlayer || targetPlayer.banned || targetRank == null) {
        throw new Error('挑战目标不存在或当前不在榜单上。');
      }
      if (targetRank >= myRank) {
        throw new Error('天梯赛仅允许向上攻擂挑战名次高于你的选手。');
      }
      const savedPath = this._codePath(targetPlayer.id);
      if (!fs.existsSync(savedPath)) {
        throw new Error('目标选手守擂代码缺失，暂时无法挑战。');
      }
      challengeType = 'rank_up';
      defenderId = targetPlayer.id;
      defenderNickname = targetPlayer.nickname;
      defenderDisplayTank = targetPlayer.nickname;
      defenderBaseModel = targetPlayer.baseModel;
      defenderCode = fs.readFileSync(savedPath, 'utf8');
    }

    const codeHash = sha256Hex(code);
    const failSignature = `${defenderId}:${codeHash}`;
    if (player.lastFailedKey && player.lastFailedKey === failSignature) {
      throw new Error('本次上传的代码与上次挑战该对手失败时完全相同，请先优化代码后再试。');
    }
    if (challengeType === 'self_upgrade' && sha256Hex(defenderCode) === codeHash) {
      throw new Error('上传的新代码与你当前的守擂代码完全一致，无需重复更新。');
    }

    const jobId = `lc_${crypto.randomBytes(10).toString('hex')}`;
    const job = {
      id: jobId,
      createdAt: new Date().toISOString(),
      finishedAt: null,
      status: 'queued', // 'queued' | 'running' | 'done' | 'error'
      error: null,
      playerId: player.id,
      challengerNickname: player.nickname,
      challengerBaseModel: baseModel,
      challengerCode: code,
      challengerCodeHash: codeHash,
      challengerPreflight: {
        avgMs: preflight.avgMs,
        maxMs: preflight.maxMs,
        codeLines: preflight.codeLines,
      },
      defenderId,
      defenderNickname,
      defenderDisplayTank,
      defenderBaseModel,
      defenderCode,
      challengeType,
      rankBefore: myRank,
      rankAfter: myRank,
      currentGameNo: 0,
      currentPairNo: 0,
      currentSwapped: false,
      currentSimSec: 0,
      maxGames: this.maxGames,
      pairsCount: this.pairsCount,
      challengerWins: 0,
      defenderWins: 0,
      draws: 0,
      earlyStopped: false,
      succeeded: false,
      gamesSummary: [],
    };

    this._cleanupOldJobs();
    this.jobs.set(jobId, job);
    this.queue.push(job);
    this._kickQueue();

    return {
      jobId,
      authToken: freshAuthToken || body.authToken,
      issuedPasscode,
      preflight: job.challengerPreflight,
      job: this.serializeJob(jobId),
    };
  }

  _cleanupOldJobs() {
    const now = Date.now();
    for (const [id, job] of this.jobs.entries()) {
      if (job.status === 'done' || job.status === 'error') {
        const ts = Date.parse(job.finishedAt || job.createdAt) || 0;
        if (now - ts > 30 * 60 * 1000) {
          this.jobs.delete(id);
        }
      }
    }
  }

  serializeJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    const qIdx = job.status === 'queued' ? this.queue.findIndex(j => j.id === jobId) : -1;
    return {
      jobId: job.id,
      status: job.status,
      queuePosition: qIdx >= 0 ? qIdx + 1 : 0,
      error: job.error,
      challengeType: job.challengeType,
      challengerNickname: job.challengerNickname,
      challengerBaseModel: job.challengerBaseModel,
      defenderId: job.defenderId,
      defenderNickname: job.defenderNickname,
      defenderDisplayTank: job.defenderDisplayTank,
      defenderBaseModel: job.defenderBaseModel,
      currentGameNo: job.currentGameNo,
      currentPairNo: job.currentPairNo,
      currentSwapped: job.currentSwapped,
      currentSimSec: job.currentSimSec,
      maxGames: job.maxGames,
      pairsCount: job.pairsCount,
      challengerWins: job.challengerWins,
      defenderWins: job.defenderWins,
      draws: job.draws,
      earlyStopped: job.earlyStopped,
      succeeded: job.succeeded,
      rankBefore: job.rankBefore,
      rankAfter: job.rankAfter,
      gamesSummary: job.gamesSummary,
      ladder: job.status === 'done' ? this.getPublicState() : undefined,
    };
  }

  _kickQueue() {
    if (this.processing || this.destroyed) return;
    const next = this.queue.shift();
    if (!next) return;
    this.processing = true;
    this._executeJob(next)
      .catch(err => {
        next.status = 'error';
        next.error = err && err.message ? err.message : String(err);
        next.finishedAt = new Date().toISOString();
      })
      .finally(() => {
        next.challengerCode = '';
        next.defenderCode = '';
        this.processing = false;
        if (!this.destroyed && this.queue.length > 0) {
          setImmediate(() => this._kickQueue());
        }
      });
  }

  async _yieldIfRoomBusy() {
    if (!this.shouldYieldToRooms()) return;
    let waited = 0;
    while (!this.destroyed && this.shouldYieldToRooms() && waited < 2000) {
      await sleep(250);
      waited += 250;
    }
  }

  async _executeJob(job) {
    job.status = 'running';
    const fixedSeatColors = {
      1: [98, 24, 34],  // Challenger: Crimson #fa3d57
      2: [20, 62, 100], // Defender: Electric Blue #339eff
    };
    const fps = Math.max(5, Math.round(60 / this.frameStride));

    // Generate 5 distinct random map seeds; each seed is played TWICE back-to-back with swapped spawns!
    const pairSeeds = [];
    for (let i = 0; i < this.pairsCount; i++) {
      let s = 10000 + crypto.randomInt(890000);
      while (pairSeeds.includes(s)) s = 10000 + crypto.randomInt(890000);
      pairSeeds.push(s);
    }

    const rawDiagGames = [];
    const packedGames = [];

    outer: for (let pairIdx = 0; pairIdx < this.pairsCount; pairIdx++) {
      const pairNo = pairIdx + 1;
      const seed = pairSeeds[pairIdx];

      for (let swap = 0; swap < 2; swap++) {
        if (this.destroyed) throw new Error('服务正在关闭');
        await this._yieldIfRoomBusy();

        const gameNo = pairIdx * 2 + swap + 1;
        job.currentGameNo = gameNo;
        job.currentPairNo = pairNo;
        job.currentSwapped = swap === 1;
        job.currentSimSec = 0;

        const pChallenger = {
          seatId: 1,
          tankName: job.challengerNickname,
          baseModel: job.challengerBaseModel,
          version: 1,
          code: job.challengerCode,
        };
        const pDefender = {
          seatId: 2,
          tankName: job.defenderDisplayTank,
          baseModel: job.defenderBaseModel,
          version: 1,
          code: job.defenderCode,
        };
        // Pair order: Game 1 normal [Challenger, Defender], Game 2 swapped spawns [Defender, Challenger] on the EXACT same seed!
        const players = swap === 0 ? [pChallenger, pDefender] : [pDefender, pChallenger];

        const gameResult = await this._runWorkerOnce(
          'runGame',
          {
            seed,
            roundNo: 1,
            gameNo,
            powerupsOn: true,
            roundWeight: 1.0,
            maxGameSec: this.maxGameSec,
            mapSize: this.mapSize,
            overtimeOn: true,
            overtimeMaxSec: this.overtimeMaxSec,
            frameStride: this.frameStride,
            fixedSeatColors,
            players,
          },
          prog => {
            job.currentSimSec = Number(prog.simSec) || 0;
          },
          95_000
        );

        let winnerSide = 'draw';
        if (gameResult.winnerId === 1) {
          job.challengerWins += 1;
          winnerSide = 'challenger';
        } else if (gameResult.winnerId === 2) {
          job.defenderWins += 1;
          winnerSide = 'defender';
        } else {
          job.draws += 1;
        }

        const header = {
          roundNo: 1,
          gameNo,
          totalGames: this.maxGames,
          pairNo,
          swapped: swap === 1,
          seed: gameResult.seed,
          cols: gameResult.cols,
          rows: gameResult.rows,
          board: gameResult.board,
          walls: gameResult.walls,
          overtime: gameResult.overtime || null,
          rosterColors: fixedSeatColors,
          maxGameSec: this.maxGameSec,
          durationSec: gameResult.durationSec,
          timedOut: gameResult.timedOut,
          winnerId: gameResult.winnerId,
          roundWeight: 1.0,
          players: [
            { seatId: 1, nickname: job.challengerNickname, tankName: job.challengerNickname, baseModel: job.challengerBaseModel, version: 1 },
            { seatId: 2, nickname: job.defenderNickname, tankName: job.defenderDisplayTank, baseModel: job.defenderBaseModel, version: 1 },
          ],
        };

        const pack = packGameForClient(header, gameResult, fps);
        const summaryItem = {
          gameNo,
          pairNo,
          swapped: swap === 1,
          seed: gameResult.seed,
          cols: gameResult.cols,
          rows: gameResult.rows,
          durationSec: gameResult.durationSec,
          timedOut: gameResult.timedOut,
          overtime: Boolean(gameResult.overtime),
          winnerId: gameResult.winnerId,
          winnerSide,
          killFeed: gameResult.killFeed || [],
          standings: gameResult.standings || [],
        };

        job.gamesSummary.push(summaryItem);
        packedGames.push({ ...summaryItem, pack });
        rawDiagGames.push(gameResult);

        // Early stop when either side exceeds 5 wins (> 5), or Challenger has > 5 non-wins and cannot mathematically overtake Defender
        const challengerFailures = gameNo - job.challengerWins;
        if (
          job.defenderWins >= this.earlyStopThreshold ||
          job.challengerWins >= this.earlyStopThreshold ||
          (challengerFailures >= this.earlyStopThreshold && job.challengerWins + (this.maxGames - gameNo) <= job.defenderWins)
        ) {
          job.earlyStopped = gameNo < this.maxGames;
          break outer;
        }
      }
    }

    // Settle rankings and stats atomically
    const challenger = this.state.players[job.playerId];
    if (!challenger) throw new Error('挑战者账号不存在');

    const succeeded = job.challengerWins > job.defenderWins;
    job.succeeded = succeeded;
    const rankBefore = this._getRankOf(challenger.id);
    job.rankBefore = rankBefore;
    const finishedAt = new Date().toISOString();

    if (job.challengeType === 'gatekeeper') {
      this.state.gatekeeper.totalMatches = (this.state.gatekeeper.totalMatches || 0) + 1;
      challenger.totalMatches = (challenger.totalMatches || 0) + 1;
      if (succeeded) {
        challenger.wins = (challenger.wins || 0) + 1;
        challenger.baseModel = job.challengerBaseModel;
        challenger.ranked = true;
        challenger.lastFailedKey = '';
        writeAtomic(this._codePath(challenger.id), job.challengerCode);
        if (!this.state.ladderOrder.includes(challenger.id)) {
          this.state.ladderOrder.push(challenger.id);
        }
      } else {
        this.state.gatekeeper.wins = (this.state.gatekeeper.wins || 0) + 1;
        challenger.lastFailedKey = `${GATEKEEPER_ID}:${job.challengerCodeHash}`;
      }
      this._recordDefense(this.state.gatekeeper, challenger, job, finishedAt);
    } else if (job.challengeType === 'rank_up') {
      const defender = this.state.players[job.defenderId];
      const defenderRankBefore = defender ? this._getRankOf(defender.id) : null;
      challenger.totalMatches = (challenger.totalMatches || 0) + 1;
      if (defender) {
        defender.totalMatches = (defender.totalMatches || 0) + 1;
      }
      if (succeeded) {
        challenger.wins = (challenger.wins || 0) + 1;
        challenger.baseModel = job.challengerBaseModel;
        challenger.lastFailedKey = '';
        writeAtomic(this._codePath(challenger.id), job.challengerCode);

        const cIdx = this.state.ladderOrder.indexOf(challenger.id);
        const dIdx = this.state.ladderOrder.indexOf(job.defenderId);
        if (dIdx !== -1 && (cIdx === -1 || dIdx < cIdx)) {
          if (cIdx !== -1) this.state.ladderOrder.splice(cIdx, 1);
          const insertIdx = this.state.ladderOrder.indexOf(job.defenderId);
          if (insertIdx !== -1) {
            this.state.ladderOrder.splice(insertIdx, 0, challenger.id);
          } else {
            this.state.ladderOrder.unshift(challenger.id);
          }
        }
      } else {
        if (defender) defender.wins = (defender.wins || 0) + 1;
        challenger.lastFailedKey = `${job.defenderId}:${job.challengerCodeHash}`;
      }
      if (defender) {
        const defenderRankAfter = this._getRankOf(defender.id);
        defender.lastDefenseMeta = this._recordDefense(defender, challenger, job, finishedAt, defenderRankBefore, defenderRankAfter);
      }
    } else if (job.challengeType === 'self_upgrade') {
      if (succeeded) {
        challenger.baseModel = job.challengerBaseModel;
        challenger.lastFailedKey = '';
        writeAtomic(this._codePath(challenger.id), job.challengerCode);
      } else {
        challenger.lastFailedKey = `${challenger.id}:${job.challengerCodeHash}`;
      }
    }

    const rankAfter = this._getRankOf(challenger.id);
    job.rankAfter = rankAfter;
    challenger.lastChallengeAt = Date.now();

    // Generate AI diagnostic report for Challenger (seatId 1) without exposing opponent source code
    let diagnosticMarkdown = '';
    let diagnosticJson = null;
    try {
      const diagRes = buildPlayerDiagnostic(
        {
          code: 'LADDER',
          maxRounds: 1,
          seats: [
            {
              seatId: 1,
              occupied: true,
              nickname: job.challengerNickname,
              tankName: job.challengerNickname,
              baseModel: job.challengerBaseModel,
              currentVersion: 1,
              preflight: job.challengerPreflight,
            },
            {
              seatId: 2,
              occupied: true,
              nickname: job.defenderNickname,
              tankName: job.defenderDisplayTank,
              baseModel: job.defenderBaseModel,
              currentVersion: 1,
              preflight: null,
            },
          ],
          rounds: [{ roundNo: 1, weight: 1.0, games: rawDiagGames }],
        },
        1,
        1
      );
      diagnosticMarkdown = diagRes.markdown || '';
      diagnosticJson = diagRes.json || null;
    } catch (_) {}

    const challengeMeta = {
      challengeId: job.id,
      finishedAt,
      challengeType: job.challengeType,
      challengerNickname: job.challengerNickname,
      challengerBaseModel: job.challengerBaseModel,
      defenderId: job.defenderId,
      defenderNickname: job.defenderNickname,
      defenderDisplayTank: job.defenderDisplayTank,
      defenderBaseModel: job.defenderBaseModel,
      succeeded,
      challengerWins: job.challengerWins,
      defenderWins: job.defenderWins,
      draws: job.draws,
      totalPlayed: packedGames.length,
      maxGames: this.maxGames,
      earlyStopped: job.earlyStopped,
      rankBefore,
      rankAfter,
    };

    challenger.latestChallengeMeta = challengeMeta;
    challenger.updatedAt = finishedAt;
    this._saveState();

    // Persist ONLY this single latest challenge bundle (up to 10 games + diagnostic) per player, pre-gzipped!
    const recordBundle = {
      format: 'ladder_challenge_record_v1',
      ...challengeMeta,
      diagnosticMarkdown,
      diagnosticJson,
      games: packedGames,
    };
    const gzBuf = zlib.gzipSync(Buffer.from(JSON.stringify(recordBundle), 'utf8'), { level: 6 });
    writeAtomic(this._recordPath(challenger.id), gzBuf);

    job.finishedAt = finishedAt;
    job.status = 'done';
  }

  getLatestRecordWire(authToken) {
    const player = this._findPlayerByAuthToken(authToken);
    if (!player) {
      throw new Error('请先验证口令绑定你的天梯身份。');
    }
    const recPath = this._recordPath(player.id);
    if (!fs.existsSync(recPath)) {
      return null;
    }
    const gzBuf = fs.readFileSync(recPath);
    const stat = fs.statSync(recPath);
    const etag = `"lrec-${player.id}-${stat.mtimeMs.toString(36)}-${stat.size.toString(36)}"`;
    return {
      gzBuf,
      etag,
      challengeId: player.latestChallengeMeta?.challengeId || '',
    };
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
  LadderManager,
  GATEKEEPER_ID,
};
