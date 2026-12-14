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
const LADDER_MODES = ['standard', 'pure', 'magazine'];
const LIVE_WIRE_TTL_MS = 10 * 60 * 1000;
const MAX_LIVE_WIRE_JOBS = 6;
const WORKER_LIMITS = { maxOldGenerationSizeMb: 384, stackSizeMb: 4 };

function normalizeLadderMode(raw) {
  if (raw === 'pure' || raw === 'no_powerups') return 'pure';
  if (raw === 'magazine' || raw === 'mag' || raw === 'tactical_mag') return 'magazine';
  return 'standard';
}

function isModePowerupsOn(mode) {
  return normalizeLadderMode(mode) !== 'pure';
}

function isModeMagazineOn(mode) {
  return normalizeLadderMode(mode) === 'magazine';
}

function formatBrandModel(aiBrand, aiModel, fallbackBase = 'Claude') {
  const b = String(aiBrand || '').replace(/[\u0000-\u001F\u007F<>]/g, '').trim().slice(0, 28);
  const m = String(aiModel || '').replace(/[\u0000-\u001F\u007F<>]/g, '').trim().slice(0, 36);
  if (b) {
    if (b === '纯手写' || !m || m.toLowerCase() === b.toLowerCase()) return { aiBrand: b, aiModel: b === '纯手写' ? '' : m, baseModel: b };
    return { aiBrand: b, aiModel: m, baseModel: `${b} · ${m}`.slice(0, 48) };
  }
  const clean = sanitizeBaseModel(fallbackBase);
  return { aiBrand: '', aiModel: '', baseModel: clean };
}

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
    this.codesPureDir = path.join(this.dataDir, 'codes_pure');
    this.recordsPureDir = path.join(this.dataDir, 'records_pure');
    this.codesMagDir = path.join(this.dataDir, 'codes_mag');
    this.recordsMagDir = path.join(this.dataDir, 'records_mag');
    this.tapesDir = path.join(this.dataDir, 'tapes');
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
    fs.mkdirSync(this.codesPureDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.recordsPureDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.codesMagDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.recordsMagDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.tapesDir, { recursive: true, mode: 0o700 });

    this.state = this._loadState();
    this.replayWireCache = new Map(); // `${challengeId}:${fps}` -> { gzBuf, etag }
    this._pruneTapeArchives();
    this.jobs = new Map(); // jobId -> job state (evicted after 30 min)
    this.queue = [];
    this.processing = false;
    this.destroyed = false;
    this.activeWorker = null;
  }

  _emptyGatekeeper() {
    return {
      id: GATEKEEPER_ID,
      nickname: 'Fable v2',
      baseModel: '官方基准',
      wins: 0,
      totalMatches: 0,
      defenseWins: 0,
      defenseLosses: 0,
      defenseHistory: [],
    };
  }

  _emptyTrack(mode) {
    const norm = normalizeLadderMode(mode);
    return {
      mode: norm,
      powerupsOn: isModePowerupsOn(norm),
      magazineOn: isModeMagazineOn(norm),
      ladderOrder: [],
      gatekeeper: this._emptyGatekeeper(),
      stats: {},
    };
  }

  _emptyPlayerTrackStats(baseModel = 'Claude', aiBrand = '', aiModel = '') {
    return {
      baseModel: sanitizeBaseModel(baseModel),
      aiBrand: String(aiBrand || '').slice(0, 28),
      aiModel: String(aiModel || '').slice(0, 36),
      wins: 0,
      totalMatches: 0,
      defenseWins: 0,
      defenseLosses: 0,
      defenseHistory: [],
      ranked: false,
      lastFailedKey: '',
      latestChallengeMeta: null,
      lastDefenseMeta: null,
    };
  }

  _normalizeTrackStatsEntry(raw, fallbackModel = 'Claude') {
    const src = raw && typeof raw === 'object' ? raw : {};
    const history = restoreDefenseHistory(
      Array.isArray(src.defenseHistory) ? src.defenseHistory : (src.lastDefenseMeta ? [src.lastDefenseMeta] : [])
    );
    const winsFromHist = history.filter(entry => entry.defended).length;
    return {
      baseModel: sanitizeBaseModel(src.baseModel || fallbackModel),
      aiBrand: typeof src.aiBrand === 'string' ? src.aiBrand.slice(0, 28) : '',
      aiModel: typeof src.aiModel === 'string' ? src.aiModel.slice(0, 36) : '',
      wins: Number(src.wins) || 0,
      totalMatches: Number(src.totalMatches) || 0,
      defenseWins: Number(src.defenseWins ?? winsFromHist) || 0,
      defenseLosses: Number(src.defenseLosses ?? (history.length - winsFromHist)) || 0,
      defenseHistory: history.slice(0, MAX_DEFENSE_HISTORY),
      ranked: Boolean(src.ranked),
      lastFailedKey: typeof src.lastFailedKey === 'string' ? src.lastFailedKey : '',
      latestChallengeMeta: src.latestChallengeMeta || null,
      lastDefenseMeta: history[0] || src.lastDefenseMeta || null,
    };
  }

  _normalizeGatekeeper(savedGatekeeper) {
    const base = this._emptyGatekeeper();
    const gk = savedGatekeeper && typeof savedGatekeeper === 'object' ? savedGatekeeper : {};
    const history = restoreDefenseHistory(gk.defenseHistory);
    const wins = Number(gk.wins) || 0;
    const totalMatches = Number(gk.totalMatches) || 0;
    const defWins = totalMatches ? wins : history.filter(entry => entry.defended).length;
    const defLosses = totalMatches ? Math.max(0, totalMatches - wins) : history.length - defWins;
    return {
      ...base,
      wins,
      totalMatches,
      defenseWins: Number(gk.defenseWins ?? defWins) || 0,
      defenseLosses: Number(gk.defenseLosses ?? defLosses) || 0,
      defenseHistory: history.slice(0, MAX_DEFENSE_HISTORY),
    };
  }

  _emptyState() {
    const standard = this._emptyTrack('standard');
    const pure = this._emptyTrack('pure');
    const magazine = this._emptyTrack('magazine');
    return {
      version: 3,
      updatedAt: new Date().toISOString(),
      ladderOrder: standard.ladderOrder,
      gatekeeper: standard.gatekeeper,
      tracks: {
        standard,
        pure,
        magazine,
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

      const buildTrackFromSaved = (mode, savedTrack) => {
        const track = this._emptyTrack(mode);
        track.gatekeeper = this._normalizeGatekeeper(savedTrack?.gatekeeper);
        const rawStats = savedTrack && typeof savedTrack.stats === 'object' && savedTrack.stats ? savedTrack.stats : {};
        for (const [pid, p] of Object.entries(players)) {
          if (!p || typeof p !== 'object') continue;
          if (rawStats[pid]) {
            track.stats[pid] = this._normalizeTrackStatsEntry(rawStats[pid], p.baseModel);
          }
        }
        track.ladderOrder = Array.isArray(savedTrack?.ladderOrder)
          ? savedTrack.ladderOrder.filter(id => players[id] && !players[id].banned && track.stats[id]?.ranked)
          : [];
        return track;
      };

      let standardTrack;
      let pureTrack;
      let magazineTrack;
      if (parsed && parsed.tracks && typeof parsed.tracks === 'object' && parsed.tracks.standard) {
        standardTrack = buildTrackFromSaved('standard', parsed.tracks.standard);
        pureTrack = buildTrackFromSaved('pure', parsed.tracks.pure || {});
        magazineTrack = buildTrackFromSaved('magazine', parsed.tracks.magazine || {});
      } else {
        // Lossless upgrade from online v1 state.json -> tracks.standard + fresh tracks.pure & tracks.magazine
        standardTrack = this._emptyTrack('standard');
        standardTrack.gatekeeper = this._normalizeGatekeeper(parsed?.gatekeeper);
        for (const [pid, p] of Object.entries(players)) {
          if (!p || typeof p !== 'object') continue;
          standardTrack.stats[pid] = this._normalizeTrackStatsEntry(p, p.baseModel);
        }
        standardTrack.ladderOrder = Array.isArray(parsed?.ladderOrder)
          ? parsed.ladderOrder.filter(id => players[id] && !players[id].banned && standardTrack.stats[id]?.ranked)
          : [];
        pureTrack = this._emptyTrack('pure');
        magazineTrack = this._emptyTrack('magazine');
      }

      const state = {
        version: 3,
        updatedAt: parsed.updatedAt || base.updatedAt,
        ladderOrder: standardTrack.ladderOrder,
        gatekeeper: standardTrack.gatekeeper,
        tracks: {
          standard: standardTrack,
          pure: pureTrack,
          magazine: magazineTrack,
        },
        players,
      };
      this._syncLegacyStandardMirror(state);
      return state;
    } catch (_) {
      return this._emptyState();
    }
  }

  _syncLegacyStandardMirror(stateObj = this.state) {
    if (!stateObj || !stateObj.tracks?.standard) return;
    const std = stateObj.tracks.standard;
    stateObj.ladderOrder = std.ladderOrder;
    stateObj.gatekeeper = std.gatekeeper;
    for (const [pid, p] of Object.entries(stateObj.players || {})) {
      if (!p || typeof p !== 'object') continue;
      const st = std.stats[pid];
      if (!st) continue;
      p.wins = st.wins || 0;
      p.totalMatches = st.totalMatches || 0;
      p.defenseWins = st.defenseWins || 0;
      p.defenseLosses = st.defenseLosses || 0;
      p.defenseHistory = st.defenseHistory || [];
      p.ranked = Boolean(st.ranked);
      p.lastFailedKey = st.lastFailedKey || '';
      p.latestChallengeMeta = st.latestChallengeMeta || null;
      p.lastDefenseMeta = st.lastDefenseMeta || null;
      if (st.baseModel) p.baseModel = st.baseModel;
    }
  }

  _saveState() {
    this._syncLegacyStandardMirror(this.state);
    this.state.updatedAt = new Date().toISOString();
    writeAtomic(this.stateFile, JSON.stringify(this.state, null, 2) + '\n');
  }

  _getTrack(mode = 'standard') {
    const norm = normalizeLadderMode(mode);
    if (!this.state.tracks[norm]) {
      this.state.tracks[norm] = this._emptyTrack(norm);
    }
    return this.state.tracks[norm];
  }

  _ensureTrackPlayerStats(mode, player) {
    const track = this._getTrack(mode);
    if (!track.stats[player.id]) {
      track.stats[player.id] = this._emptyPlayerTrackStats(player.baseModel || 'Claude');
    }
    return track.stats[player.id];
  }

  _codePath(playerId, mode = 'standard') {
    const norm = normalizeLadderMode(mode);
    const dir = norm === 'pure' ? this.codesPureDir : norm === 'magazine' ? this.codesMagDir : this.codesDir;
    return path.join(dir, `${playerId}.js`);
  }

  _recordPath(playerId, mode = 'standard') {
    const norm = normalizeLadderMode(mode);
    const dir = norm === 'pure' ? this.recordsPureDir : norm === 'magazine' ? this.recordsMagDir : this.recordsDir;
    return path.join(dir, `${playerId}.json.gz`);
  }

  _tapeArchivePath(challengeId) {
    const clean = String(challengeId || '').replace(/[^A-Za-z0-9_-]/g, '');
    return path.join(this.tapesDir, `${clean}.tape.json.gz`);
  }

  _collectRetainedTapeIds() {
    const keep = new Set();
    const tracks = this.state?.tracks || {};
    for (const mode of LADDER_MODES) {
      const track = tracks[mode];
      if (!track) continue;
      const gkLatest = track.gatekeeper?.defenseHistory?.[0]?.challengeId;
      if (gkLatest) keep.add(gkLatest);
      for (const st of Object.values(track.stats || {})) {
        if (!st) continue;
        if (st.latestChallengeMeta?.challengeId) {
          keep.add(st.latestChallengeMeta.challengeId);
        }
        if (st.defenseHistory?.[0]?.challengeId) {
          keep.add(st.defenseHistory[0].challengeId);
        }
      }
    }
    return keep;
  }

  _pruneTapeArchives() {
    try {
      const keep = this._collectRetainedTapeIds();
      const files = fs.readdirSync(this.tapesDir).filter(f => f.endsWith('.tape.json.gz'));
      for (const f of files) {
        const cid = f.slice(0, -'.tape.json.gz'.length);
        if (!keep.has(cid)) {
          try { fs.unlinkSync(path.join(this.tapesDir, f)); } catch (_) {}
          if (this.replayWireCache) {
            this.replayWireCache.delete(`${cid}:60`);
            this.replayWireCache.delete(`${cid}:15`);
          }
        }
      }
    } catch (_) {}
  }

  verifyPlayerToken(authToken) {
    const p = this._findPlayerByAuthToken(authToken);
    if (!p) return null;
    return {
      playerId: p.id,
      nickname: p.nickname,
      baseModel: p.baseModel,
      aiBrand: p.aiBrand || '',
      aiModel: p.aiModel || '',
      skinUrl: p.skinUrl || null,
    };
  }

  verifyPlayerPasscode(passcode) {
    const p = this._findPlayerByPasscode(passcode);
    if (!p || p.banned) return null;
    return {
      playerId: p.id,
      nickname: p.nickname,
      baseModel: p.baseModel,
      aiBrand: p.aiBrand || '',
      aiModel: p.aiModel || '',
      skinUrl: p.skinUrl || null,
    };
  }

  setPlayerSkin(authToken, skinUrl) {
    const p = this._findPlayerByAuthToken(authToken);
    if (!p) throw new Error('请先验证天梯身份口令后再保存战车涂装。');
    p.skinUrl = skinUrl ? String(skinUrl).slice(0, 120) : null;
    p.updatedAt = new Date().toISOString();
    this._saveState();
    return { playerId: p.id, nickname: p.nickname, skinUrl: p.skinUrl };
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

  authenticateOrRegister({ passcode, nickname, baseModel, aiBrand, aiModel, mode = 'auto', ladderMode = 'standard' } = {}) {
    const normTrackMode = normalizeLadderMode(ladderMode);
    const normPass = normalizeCode(passcode);
    const existingByPass = normPass ? this._findPlayerByPasscode(normPass) : null;
    const decl = formatBrandModel(aiBrand, aiModel, baseModel || 'Claude');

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
      const st = this._ensureTrackPlayerStats(normTrackMode, existingByPass);
      if ((baseModel || aiBrand) && !st.ranked) {
        st.baseModel = decl.baseModel;
        st.aiBrand = decl.aiBrand;
        st.aiModel = decl.aiModel;
        if (!existingByPass.ranked) {
          existingByPass.baseModel = decl.baseModel;
          existingByPass.aiBrand = decl.aiBrand;
          existingByPass.aiModel = decl.aiModel;
        }
      }
      const authToken = this._issueSessionToken(existingByPass);
      return {
        recovered: true,
        authToken,
        issuedPasscode: null,
        me: this._serializeMe(existingByPass, normTrackMode),
        ladder: this.getPublicState(authToken, normTrackMode),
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
      baseModel: decl.baseModel,
      aiBrand: decl.aiBrand,
      aiModel: decl.aiModel,
      skinUrl: null,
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
    this._ensureTrackPlayerStats('standard', player);
    this._ensureTrackPlayerStats('pure', player);
    this._ensureTrackPlayerStats('magazine', player);
    this._saveState();

    return {
      recovered: false,
      authToken,
      issuedPasscode,
      me: this._serializeMe(player, normTrackMode),
      ladder: this.getPublicState(authToken, normTrackMode),
    };
  }

  _getRankOf(playerId, mode = 'standard') {
    const track = this._getTrack(mode);
    const idx = track.ladderOrder.indexOf(playerId);
    return idx === -1 ? null : idx + 1;
  }

  _findActiveJobObjForPlayer(playerId) {
    for (const job of this.jobs.values()) {
      if (job.playerId === playerId && (job.status === 'queued' || job.status === 'running')) {
        return job;
      }
    }
    return null;
  }

  _findActiveJobForPlayer(playerId) {
    const j = this._findActiveJobObjForPlayer(playerId);
    return j ? j.id : null;
  }

  _serializeDefense(entity) {
    const defenseWins = Number(entity?.defenseWins) || 0;
    const defenseLosses = Number(entity?.defenseLosses) || 0;
    const history = Array.isArray(entity?.defenseHistory) ? entity.defenseHistory : [];
    return {
      defenseWins,
      defenseLosses,
      defenseCount: defenseWins + defenseLosses || history.length,
      defenseHistory: history.slice(0, 30).map((item, idx) => {
        const row = serializeDefenseEntry(item);
        row.hasReplay = idx === 0 && Boolean(row.challengeId && fs.existsSync(this._tapeArchivePath(row.challengeId)));
        return row;
      }),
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

  _serializeMe(player, modeRaw = 'standard') {
    if (!player) return null;
    const mode = normalizeLadderMode(modeRaw);
    const st = this._getTrack(mode).stats[player.id] || this._emptyPlayerTrackStats(player.baseModel);
    const rank = this._getRankOf(player.id, mode);
    const activeJob = this._findActiveJobObjForPlayer(player.id);
    return {
      playerId: player.id,
      nickname: player.nickname,
      mode,
      powerupsOn: isModePowerupsOn(mode),
      magazineOn: isModeMagazineOn(mode),
      baseModel: st.baseModel || player.baseModel,
      aiBrand: st.aiBrand || player.aiBrand || '',
      aiModel: st.aiModel || player.aiModel || '',
      skinUrl: player.skinUrl || null,
      ranked: Boolean(st.ranked && rank != null),
      rank,
      wins: st.wins || 0,
      totalMatches: st.totalMatches || 0,
      ...this._serializeDefense(st),
      latestChallengeMeta: st.latestChallengeMeta || null,
      lastDefenseMeta: st.lastDefenseMeta || null,
      activeJobId: activeJob ? activeJob.id : null,
      activeJobMode: activeJob ? (activeJob.ladderMode || 'standard') : null,
    };
  }

  _buildTrackStandings(modeRaw = 'standard') {
    const track = this._getTrack(modeRaw);
    const standings = [];
    for (let i = 0; i < track.ladderOrder.length; i++) {
      const pid = track.ladderOrder[i];
      const p = this.state.players[pid];
      const st = track.stats[pid];
      if (!p || p.banned || !st || !st.ranked) continue;
      standings.push({
        rank: standings.length + 1,
        playerId: p.id,
        nickname: p.nickname,
        baseModel: st.baseModel || p.baseModel,
        aiBrand: st.aiBrand || p.aiBrand || '',
        aiModel: st.aiModel || p.aiModel || '',
        skinUrl: p.skinUrl || null,
        wins: st.wins || 0,
        totalMatches: st.totalMatches || 0,
        ...this._serializeDefense(st),
      });
    }
    return standings;
  }

  getPublicState(authToken = null, modeRaw = 'standard') {
    const mode = normalizeLadderMode(modeRaw);
    const track = this._getTrack(mode);
    const mePlayer = authToken ? this._findPlayerByAuthToken(authToken) : null;
    const standings = this._buildTrackStandings(mode);
    const stdList = mode === 'standard' ? standings : this._buildTrackStandings('standard');
    const pureList = mode === 'pure' ? standings : this._buildTrackStandings('pure');
    const magList = mode === 'magazine' ? standings : this._buildTrackStandings('magazine');
    const toTop3 = arr => arr.slice(0, 3).map(s => ({
      rank: s.rank,
      playerId: s.playerId,
      nickname: s.nickname,
      baseModel: s.baseModel,
      skinUrl: s.skinUrl || null,
      wins: s.wins,
      totalMatches: s.totalMatches,
    }));

    return {
      mode,
      powerupsOn: track.powerupsOn,
      magazineOn: Boolean(track.magazineOn),
      refereeOnline: !this.destroyed,
      queueSize: this.queue.length + (this.processing ? 1 : 0),
      updatedAt: this.state.updatedAt,
      standings,
      tracksSummary: {
        standard: { rankedCount: stdList.length, top3: toTop3(stdList) },
        pure: { rankedCount: pureList.length, top3: toTop3(pureList) },
        magazine: { rankedCount: magList.length, top3: toTop3(magList) },
      },
      gatekeeper: {
        id: GATEKEEPER_ID,
        rankLabel: '守门员',
        nickname: track.gatekeeper.nickname,
        baseModel: track.gatekeeper.baseModel,
        wins: track.gatekeeper.wins || 0,
        totalMatches: track.gatekeeper.totalMatches || 0,
        ...this._serializeDefense(track.gatekeeper),
      },
      liveBroadcast: this._getPublicLiveBroadcast(mode),
      me: this._serializeMe(mePlayer, mode),
      rules: {
        mode,
        powerupsOn: track.powerupsOn,
        magazineOn: Boolean(track.magazineOn),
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
      const worker = new Worker(WORKER_PATH, { resourceLimits: WORKER_LIMITS });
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
    const ladderMode = normalizeLadderMode(body.ladderMode || body.mode);
    const powerupsOn = isModePowerupsOn(ladderMode);
    const magazineOn = isModeMagazineOn(ladderMode);

    const code = typeof body.code === 'string' ? body.code : '';
    if (code.trim().length < 10) {
      throw new Error('请先选择并上传有效的单文件 .js 坦克代码。');
    }
    if (Buffer.byteLength(code, 'utf8') > 256 * 1024) {
      throw new Error('上传的 .js 代码文件不能超过 256 KB。');
    }

    const existingStats = player ? this._getTrack(ladderMode).stats[player.id] : null;
    const decl = formatBrandModel(
      body.aiBrand,
      body.aiModel,
      body.baseModel || existingStats?.baseModel || player?.baseModel || 'Claude'
    );
    const baseModel = decl.baseModel;
    const targetId = String(body.targetId || '').trim();
    if (!targetId) {
      throw new Error('未指定挑战目标。');
    }

    // Run 3-second maze preflight BEFORE registering/consuming any one-time passcode!
    const preflight = await this._runWorkerOnce('preflight', { code, powerupsOn, magazineOn }, null, 25_000);
    if (!preflight || !preflight.ok) {
      throw new Error(`代码未通过 3 秒迷宫沙盒体检：${preflight?.error || '未知错误'}`);
    }

    // Allow seamless first-time registration + challenge in one click
    if (!player) {
      const reg = this.authenticateOrRegister({
        passcode: body.passcode,
        nickname: body.nickname,
        baseModel,
        aiBrand: decl.aiBrand,
        aiModel: decl.aiModel,
        mode: 'auto',
        ladderMode,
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

    const track = this._getTrack(ladderMode);
    const myStats = this._ensureTrackPlayerStats(ladderMode, player);
    const myRank = this._getRankOf(player.id, ladderMode);
    const trackLabel = ladderMode === 'pure' ? '无道具纯主炮榜' : ladderMode === 'magazine' ? '战术有限弹仓榜' : '标准道具榜';
    let challengeType = '';
    let defenderId = '';
    let defenderNickname = '';
    let defenderDisplayTank = '';
    let defenderBaseModel = '';
    let defenderSkinUrl = null;
    let defenderCode = '';

    if (myRank == null) {
      // Unranked player on this track: MUST beat Gatekeeper Fable v2 first
      if (targetId !== GATEKEEPER_ID) {
        throw new Error(`你尚未进入「${trackLabel}」，请先点击「守门员 · Fable v2」完成闯关入榜挑战。`);
      }
      challengeType = 'gatekeeper';
      defenderId = GATEKEEPER_ID;
      defenderNickname = track.gatekeeper.nickname;
      defenderDisplayTank = track.gatekeeper.nickname;
      defenderBaseModel = track.gatekeeper.baseModel;
      defenderCode = GATEKEEPER_CODE;
    } else if (targetId === player.id) {
      if (myRank !== 1) {
        throw new Error('仅当前榜单第 1 名可主动挑战自身旧代码来更新守擂代码；其他名次需向上挑战对手并获胜才能更新守擂代码。');
      }
      const savedPath = this._codePath(player.id, ladderMode);
      if (!fs.existsSync(savedPath)) {
        throw new Error('未找到当前榜单的守擂代码文件。');
      }
      challengeType = 'self_upgrade';
      defenderId = player.id;
      defenderNickname = player.nickname;
      defenderDisplayTank = `${player.nickname} (原守擂)`;
      defenderBaseModel = myStats.baseModel || player.baseModel;
      defenderSkinUrl = player.skinUrl || null;
      defenderCode = fs.readFileSync(savedPath, 'utf8');
    } else {
      if (targetId === GATEKEEPER_ID) {
        throw new Error(`你已在「${trackLabel}」入榜，无需重复挑战守门员，请向上挑战排在你前面的选手。`);
      }
      const targetPlayer = this.state.players[targetId];
      const targetStats = track.stats[targetId];
      const targetRank = this._getRankOf(targetId, ladderMode);
      if (!targetPlayer || targetPlayer.banned || !targetStats || targetRank == null) {
        throw new Error('挑战目标不存在或当前不在该榜单上。');
      }
      if (targetRank >= myRank) {
        throw new Error('天梯赛仅允许向上攻擂挑战名次高于你的选手。');
      }
      const savedPath = this._codePath(targetPlayer.id, ladderMode);
      if (!fs.existsSync(savedPath)) {
        throw new Error('目标选手守擂代码缺失，暂时无法挑战。');
      }
      challengeType = 'rank_up';
      defenderId = targetPlayer.id;
      defenderNickname = targetPlayer.nickname;
      defenderDisplayTank = targetPlayer.nickname;
      defenderBaseModel = targetStats.baseModel || targetPlayer.baseModel;
      defenderSkinUrl = targetPlayer.skinUrl || null;
      defenderCode = fs.readFileSync(savedPath, 'utf8');
    }

    const codeHash = sha256Hex(code);
    const failSignature = `${defenderId}:${codeHash}`;
    if (myStats.lastFailedKey && myStats.lastFailedKey === failSignature) {
      throw new Error('本次上传的代码与上次在该榜挑战此对手失败时完全相同，请先优化代码后再试。');
    }
    if (challengeType === 'self_upgrade' && sha256Hex(defenderCode) === codeHash) {
      throw new Error('上传的新代码与你当前的守擂代码完全一致，无需重复更新。');
    }

    const jobId = `lc_${crypto.randomBytes(10).toString('hex')}`;
    const job = {
      id: jobId,
      createdAt: new Date().toISOString(),
      startedAtMs: null,
      finishedAt: null,
      status: 'queued', // 'queued' | 'running' | 'done' | 'error'
      error: null,
      ladderMode,
      powerupsOn,
      magazineOn,
      playerId: player.id,
      challengerNickname: player.nickname,
      challengerBaseModel: baseModel,
      challengerAiBrand: decl.aiBrand,
      challengerAiModel: decl.aiModel,
      challengerSkinUrl: player.skinUrl || null,
      challengerCode: code,
      challengerCodeHash: codeHash,
      challengerPreflight: {
        avgMs: preflight.avgMs,
        maxMs: preflight.maxMs,
        qjsAvgMs: preflight.qjsAvgMs || 0,
        qjsPeakMemoryKb: preflight.qjsPeakMemoryKb || 0,
        codeLines: preflight.codeLines,
      },
      defenderId,
      defenderNickname,
      defenderDisplayTank,
      defenderBaseModel,
      defenderSkinUrl,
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
      gameWires: new Map(),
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

  _pruneLiveJobWires() {
    const now = Date.now();
    const withWires = [];
    for (const job of this.jobs.values()) {
      if (!job.gameWires || job.gameWires.size === 0) continue;
      if (job.status === 'done' || job.status === 'error') {
        const finTs = Date.parse(job.finishedAt || job.createdAt) || 0;
        if (now - finTs > LIVE_WIRE_TTL_MS) {
          job.gameWires.clear();
          continue;
        }
      }
      withWires.push(job);
    }
    if (withWires.length > MAX_LIVE_WIRE_JOBS) {
      const removable = withWires
        .filter(j => j.status === 'done' || j.status === 'error')
        .sort((a, b) => (a.startedAtMs || 0) - (b.startedAtMs || 0));
      while (withWires.length > MAX_LIVE_WIRE_JOBS && removable.length > 0) {
        const victim = removable.shift();
        victim.gameWires.clear();
        const idx = withWires.indexOf(victim);
        if (idx !== -1) withWires.splice(idx, 1);
      }
    }
  }

  _cleanupOldJobs() {
    const now = Date.now();
    for (const [id, job] of this.jobs.entries()) {
      if (job.status === 'done' || job.status === 'error') {
        const ts = Date.parse(job.finishedAt || job.createdAt) || 0;
        if (now - ts > 30 * 60 * 1000) {
          if (job.gameWires) job.gameWires.clear();
          this.jobs.delete(id);
        }
      }
    }
    this._pruneLiveJobWires();
  }

  getJobGameWire(jobId, gameNo) {
    const cleanId = String(jobId || '').replace(/[^A-Za-z0-9_-]/g, '');
    const gNo = Number(gameNo);
    if (!cleanId || !Number.isInteger(gNo) || gNo < 1) return null;
    const job = this.jobs.get(cleanId);
    if (!job || !job.gameWires) return null;
    return job.gameWires.get(gNo) || null;
  }

  _getPublicLiveBroadcast(preferredMode = 'standard') {
    this._pruneLiveJobWires();
    const now = Date.now();
    const candidates = [];
    for (const job of this.jobs.values()) {
      if (!job || job.status === 'error') continue;
      const startedAtMs = job.startedAtMs || Date.parse(job.createdAt) || now;
      let isAiring = job.status === 'queued' || job.status === 'running';
      if (!isAiring && job.status === 'done' && job.gameWires && job.gameWires.size > 0) {
        const rawSec = (job.gamesSummary || []).reduce((acc, g) => acc + (Number(g.durationSec) || 20) + 1.8, 0);
        const windowMs = Math.max(45_000, Math.min(210_000, Math.round(rawSec * 1000) + 6_000));
        if (now <= startedAtMs + windowMs) {
          isAiring = true;
        }
      }
      if (!isAiring) continue;

      const elapsedSec = Math.max(0, (now - startedAtMs) / 1000);
      let cumSec = 0;
      let airedChallengerWins = 0;
      let airedDefenderWins = 0;
      let airedDraws = 0;
      let airedGameNo = 1;
      const summaries = job.gamesSummary || [];
      if (summaries.length > 0) {
        airedGameNo = summaries[summaries.length - 1].gameNo;
        for (const g of summaries) {
          const gDur = (Number(g.durationSec) || 20) + 1.6;
          if (cumSec + gDur <= elapsedSec) {
            cumSec += gDur;
            if (g.winnerSide === 'challenger') airedChallengerWins += 1;
            else if (g.winnerSide === 'defender') airedDefenderWins += 1;
            else airedDraws += 1;
          } else {
            airedGameNo = g.gameNo;
            break;
          }
        }
      } else if (job.currentGameNo > 0) {
        airedGameNo = job.currentGameNo;
      }

      candidates.push({
        jobId: job.id,
        playerId: job.playerId,
        ladderMode: job.ladderMode || 'standard',
        powerupsOn: job.powerupsOn !== false,
        magazineOn: Boolean(job.magazineOn),
        challengeType: job.challengeType,
        challengerNickname: job.challengerNickname,
        challengerBaseModel: job.challengerBaseModel,
        challengerSkinUrl: job.challengerSkinUrl || null,
        defenderId: job.defenderId,
        defenderNickname: job.defenderNickname,
        defenderDisplayTank: job.defenderDisplayTank,
        defenderBaseModel: job.defenderBaseModel,
        defenderSkinUrl: job.defenderSkinUrl || null,
        airedGameNo,
        maxGames: job.maxGames,
        airedChallengerWins,
        airedDefenderWins,
        airedDraws,
        readyGamesCount: job.gameWires ? job.gameWires.size : 0,
        startedAtMs,
        serverNow: now,
      });
    }
    if (!candidates.length) return null;
    candidates.sort((a, b) => {
      const aMatch = a.ladderMode === preferredMode ? 1 : 0;
      const bMatch = b.ladderMode === preferredMode ? 1 : 0;
      if (aMatch !== bMatch) return bMatch - aMatch;
      return b.startedAtMs - a.startedAtMs;
    });
    return candidates[0];
  }

  serializeJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    const qIdx = job.status === 'queued' ? this.queue.findIndex(j => j.id === jobId) : -1;
    const ladderMode = job.ladderMode || 'standard';
    const now = Date.now();
    return {
      jobId: job.id,
      status: job.status,
      queuePosition: qIdx >= 0 ? qIdx + 1 : 0,
      error: job.error,
      startedAtMs: job.startedAtMs || Date.parse(job.createdAt) || now,
      serverNow: now,
      ladderMode,
      powerupsOn: job.powerupsOn !== false,
      magazineOn: Boolean(job.magazineOn),
      challengeType: job.challengeType,
      challengerNickname: job.challengerNickname,
      challengerBaseModel: job.challengerBaseModel,
      challengerSkinUrl: job.challengerSkinUrl || null,
      challengerPreflight: job.challengerPreflight || null,
      defenderId: job.defenderId,
      defenderNickname: job.defenderNickname,
      defenderDisplayTank: job.defenderDisplayTank,
      defenderBaseModel: job.defenderBaseModel,
      defenderSkinUrl: job.defenderSkinUrl || null,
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
      readyGamesCount: job.gameWires ? job.gameWires.size : 0,
      hasLiveWires: Boolean(job.gameWires && job.gameWires.size > 0),
      ladder: job.status === 'done' ? this.getPublicState(null, ladderMode) : undefined,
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
    job.startedAtMs = Date.now();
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
          aiBrand: job.challengerAiBrand || '',
          aiModel: job.challengerAiModel || '',
          skinUrl: job.challengerSkinUrl || null,
          version: 1,
          code: job.challengerCode,
        };
        const pDefender = {
          seatId: 2,
          tankName: job.defenderDisplayTank,
          baseModel: job.defenderBaseModel,
          skinUrl: job.defenderSkinUrl || null,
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
            powerupsOn: job.powerupsOn !== false,
            magazineOn: Boolean(job.magazineOn),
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
          powerupsOn: job.powerupsOn !== false,
          magazineOn: Boolean(job.magazineOn),
          ladderMode: job.ladderMode || 'standard',
          durationSec: gameResult.durationSec,
          timedOut: gameResult.timedOut,
          winnerId: gameResult.winnerId,
          roundWeight: 1.0,
          players: [
            { seatId: 1, nickname: job.challengerNickname, tankName: job.challengerNickname, baseModel: job.challengerBaseModel, skinUrl: job.challengerSkinUrl || null, version: 1 },
            { seatId: 2, nickname: job.defenderNickname, tankName: job.defenderDisplayTank, baseModel: job.defenderBaseModel, skinUrl: job.defenderSkinUrl || null, version: 1 },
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
        if (job.gameWires) {
          const livePayload = {
            ...summaryItem,
            pack: { ...pack, actionTape: undefined },
          };
          const liveGz = zlib.gzipSync(Buffer.from(JSON.stringify(livePayload), 'utf8'), { level: 6 });
          job.gameWires.set(gameNo, {
            gzBuf: liveGz,
            etag: `"ljob-${job.id}-g${gameNo}"`,
            gameNo,
          });
          this._pruneLiveJobWires();
        }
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

    // Settle rankings and stats atomically on the target track
    const ladderMode = normalizeLadderMode(job.ladderMode);
    const track = this._getTrack(ladderMode);
    const challenger = this.state.players[job.playerId];
    if (!challenger) throw new Error('挑战者账号不存在');
    const challengerStats = this._ensureTrackPlayerStats(ladderMode, challenger);

    const succeeded = job.challengerWins > job.defenderWins;
    job.succeeded = succeeded;
    const rankBefore = this._getRankOf(challenger.id, ladderMode);
    job.rankBefore = rankBefore;
    const finishedAt = new Date().toISOString();

    if (job.challengeType === 'gatekeeper') {
      track.gatekeeper.totalMatches = (track.gatekeeper.totalMatches || 0) + 1;
      challengerStats.totalMatches = (challengerStats.totalMatches || 0) + 1;
      if (succeeded) {
        challengerStats.wins = (challengerStats.wins || 0) + 1;
        challengerStats.baseModel = job.challengerBaseModel;
        challenger.baseModel = job.challengerBaseModel;
        if (job.challengerAiBrand) {
          challengerStats.aiBrand = job.challengerAiBrand;
          challengerStats.aiModel = job.challengerAiModel;
          challenger.aiBrand = job.challengerAiBrand;
          challenger.aiModel = job.challengerAiModel;
        }
        challengerStats.ranked = true;
        challengerStats.lastFailedKey = '';
        writeAtomic(this._codePath(challenger.id, ladderMode), job.challengerCode);
        if (!track.ladderOrder.includes(challenger.id)) {
          track.ladderOrder.push(challenger.id);
        }
      } else {
        track.gatekeeper.wins = (track.gatekeeper.wins || 0) + 1;
        challengerStats.lastFailedKey = `${GATEKEEPER_ID}:${job.challengerCodeHash}`;
      }
      this._recordDefense(track.gatekeeper, challenger, job, finishedAt);
    } else if (job.challengeType === 'rank_up') {
      const defender = this.state.players[job.defenderId];
      const defenderStats = defender ? this._ensureTrackPlayerStats(ladderMode, defender) : null;
      const defenderRankBefore = defender ? this._getRankOf(defender.id, ladderMode) : null;
      challengerStats.totalMatches = (challengerStats.totalMatches || 0) + 1;
      if (defenderStats) {
        defenderStats.totalMatches = (defenderStats.totalMatches || 0) + 1;
      }
      if (succeeded) {
        challengerStats.wins = (challengerStats.wins || 0) + 1;
        challengerStats.baseModel = job.challengerBaseModel;
        challenger.baseModel = job.challengerBaseModel;
        if (job.challengerAiBrand) {
          challengerStats.aiBrand = job.challengerAiBrand;
          challengerStats.aiModel = job.challengerAiModel;
          challenger.aiBrand = job.challengerAiBrand;
          challenger.aiModel = job.challengerAiModel;
        }
        challengerStats.lastFailedKey = '';
        writeAtomic(this._codePath(challenger.id, ladderMode), job.challengerCode);

        const cIdx = track.ladderOrder.indexOf(challenger.id);
        const dIdx = track.ladderOrder.indexOf(job.defenderId);
        if (dIdx !== -1 && (cIdx === -1 || dIdx < cIdx)) {
          if (cIdx !== -1) track.ladderOrder.splice(cIdx, 1);
          const insertIdx = track.ladderOrder.indexOf(job.defenderId);
          if (insertIdx !== -1) {
            track.ladderOrder.splice(insertIdx, 0, challenger.id);
          } else {
            track.ladderOrder.unshift(challenger.id);
          }
        }
      } else {
        if (defenderStats) defenderStats.wins = (defenderStats.wins || 0) + 1;
        challengerStats.lastFailedKey = `${job.defenderId}:${job.challengerCodeHash}`;
      }
      if (defender && defenderStats) {
        const defenderRankAfter = this._getRankOf(defender.id, ladderMode);
        defenderStats.lastDefenseMeta = this._recordDefense(defenderStats, challenger, job, finishedAt, defenderRankBefore, defenderRankAfter);
      }
    } else if (job.challengeType === 'self_upgrade') {
      if (succeeded) {
        challengerStats.baseModel = job.challengerBaseModel;
        challenger.baseModel = job.challengerBaseModel;
        if (job.challengerAiBrand) {
          challengerStats.aiBrand = job.challengerAiBrand;
          challengerStats.aiModel = job.challengerAiModel;
          challenger.aiBrand = job.challengerAiBrand;
          challenger.aiModel = job.challengerAiModel;
        }
        challengerStats.lastFailedKey = '';
        writeAtomic(this._codePath(challenger.id, ladderMode), job.challengerCode);
      } else {
        challengerStats.lastFailedKey = `${challenger.id}:${job.challengerCodeHash}`;
      }
    }

    const rankAfter = this._getRankOf(challenger.id, ladderMode);
    job.rankAfter = rankAfter;
    challenger.lastChallengeAt = Date.now();

    // Generate AI diagnostic report for Challenger (seatId 1) without exposing opponent source code
    let diagnosticMarkdown = '';
    let diagnosticJson = null;
    try {
      const diagRes = buildPlayerDiagnostic(
        {
          code: ladderMode === 'pure' ? 'LADDER_PURE' : ladderMode === 'magazine' ? 'LADDER_MAG' : 'LADDER',
          maxRounds: 1,
          config: {
            powerupsOn: job.powerupsOn !== false,
            magazineOn: Boolean(job.magazineOn),
            maxGameSec: this.maxGameSec,
          },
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
      ladderMode,
      powerupsOn: job.powerupsOn !== false,
      magazineOn: Boolean(job.magazineOn),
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

    challengerStats.latestChallengeMeta = challengeMeta;
    challenger.updatedAt = finishedAt;
    this._saveState();

    // Persist ONLY this single latest challenge bundle (up to 10 games + diagnostic) per player per track, pre-gzipped!
    const recordBundle = {
      format: 'ladder_challenge_record_v1',
      ...challengeMeta,
      diagnosticMarkdown,
      diagnosticJson,
      games: packedGames,
    };
    const gzBuf = zlib.gzipSync(Buffer.from(JSON.stringify(recordBundle), 'utf8'), { level: 6 });
    writeAtomic(this._recordPath(challenger.id, ladderMode), gzBuf);

    // Also persist ultra-compact Action Tape archive (~3-6 KB gzipped) so ANY historical defense/challenge entry can be replayed at 60 FPS!
    const tapeArchive = {
      format: 'ladder_tape_archive_v1',
      ...challengeMeta,
      tapes: rawDiagGames.map((g, idx) => ({
        ...packedGames[idx],
        pack: undefined,
        header: packedGames[idx].pack.header,
        actionTape: g.actionTape,
      })),
    };
    writeAtomic(
      this._tapeArchivePath(job.id),
      zlib.gzipSync(Buffer.from(JSON.stringify(tapeArchive), 'utf8'), { level: 6 })
    );
    this._pruneTapeArchives();

    job.finishedAt = finishedAt;
    job.status = 'done';
  }

  async getHistoricalReplayWire(challengeId, opts = {}) {
    const cleanId = String(challengeId || '').replace(/[^A-Za-z0-9_-]/g, '');
    if (!cleanId) return null;
    const targetFps = opts.fps === 15 ? 15 : 60;
    const stride = targetFps === 60 ? 1 : 4;
    const cacheKey = `${cleanId}:${targetFps}`;
    if (this.replayWireCache.has(cacheKey)) {
      return this.replayWireCache.get(cacheKey);
    }
    const tapePath = this._tapeArchivePath(cleanId);
    if (!fs.existsSync(tapePath)) return null;
    const archive = JSON.parse(zlib.gunzipSync(fs.readFileSync(tapePath)).toString('utf8'));
    const games = [];
    for (const item of archive.tapes || []) {
      const replayed = await this._runWorkerOnce(
        'replayTape',
        { tapeDoc: item.actionTape, opts: { frameStride: stride } },
        null,
        30_000
      );
      const pack = packGameForClient(item.header, replayed, targetFps);
      games.push({
        gameNo: item.gameNo,
        pairNo: item.pairNo,
        swapped: item.swapped,
        seed: item.seed,
        cols: item.cols,
        rows: item.rows,
        durationSec: item.durationSec,
        timedOut: item.timedOut,
        overtime: item.overtime,
        winnerId: item.winnerId,
        winnerSide: item.winnerSide,
        killFeed: item.killFeed,
        standings: item.standings,
        pack,
      });
    }
    const bundle = {
      format: 'ladder_challenge_record_v1',
      replayFps: targetFps,
      reconstructedFromTape: true,
      challengeId: archive.challengeId,
      ladderMode: archive.ladderMode,
      powerupsOn: archive.powerupsOn,
      magazineOn: Boolean(archive.magazineOn),
      finishedAt: archive.finishedAt,
      challengeType: archive.challengeType,
      challengerNickname: archive.challengerNickname,
      challengerBaseModel: archive.challengerBaseModel,
      defenderId: archive.defenderId,
      defenderNickname: archive.defenderNickname,
      defenderDisplayTank: archive.defenderDisplayTank,
      defenderBaseModel: archive.defenderBaseModel,
      succeeded: archive.succeeded,
      challengerWins: archive.challengerWins,
      defenderWins: archive.defenderWins,
      draws: archive.draws,
      totalPlayed: games.length,
      maxGames: archive.maxGames,
      earlyStopped: archive.earlyStopped,
      rankBefore: archive.rankBefore,
      rankAfter: archive.rankAfter,
      games,
    };
    const gzBuf = zlib.gzipSync(Buffer.from(JSON.stringify(bundle), 'utf8'), { level: 6 });
    const wire = { gzBuf, etag: `"ltape-${cleanId}-${targetFps}"`, challengeId: cleanId };
    if (this.replayWireCache.size >= 16) {
      const oldest = this.replayWireCache.keys().next().value;
      this.replayWireCache.delete(oldest);
    }
    this.replayWireCache.set(cacheKey, wire);
    return wire;
  }

  getLatestRecordWire(authToken, modeRaw = 'standard') {
    const mode = normalizeLadderMode(modeRaw);
    const player = this._findPlayerByAuthToken(authToken);
    if (!player) {
      throw new Error('请先验证口令绑定你的天梯身份。');
    }
    const recPath = this._recordPath(player.id, mode);
    if (!fs.existsSync(recPath)) {
      return null;
    }
    const gzBuf = fs.readFileSync(recPath);
    const stat = fs.statSync(recPath);
    const st = this._getTrack(mode).stats[player.id];
    const etag = `"lrec-${mode}-${player.id}-${stat.mtimeMs.toString(36)}-${stat.size.toString(36)}"`;
    return {
      gzBuf,
      etag,
      challengeId: st?.latestChallengeMeta?.challengeId || '',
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
  LADDER_MODES,
  normalizeLadderMode,
  isModePowerupsOn,
  isModeMagazineOn,
  formatBrandModel,
};
