'use strict';

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { URL } = require('url');
const { WebSocketServer } = require('ws');
const { RoomManager, MAX_ROOM_SEATS } = require('./room_manager');
const { createPasscodeStore } = require('./passcode_store');
const { LadderManager } = require('./ladder_manager');
const { FfaLadderManager } = require('./ffa_ladder_manager');
const { CommunityStore } = require('./community_store');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const DOCS_DIR = path.join(__dirname, '..', 'docs');
const OFFLINE_PRACTICE_PATH = path.join(__dirname, '..', 'offline', 'tank_practice_offline.html');
const ANNOUNCEMENTS_PATH = path.join(__dirname, 'announcements.json');

let cachedAnnouncements = { mtimeMs: 0, list: [] };
function loadAnnouncements() {
  try {
    if (!fs.existsSync(ANNOUNCEMENTS_PATH)) return [];
    const stat = fs.statSync(ANNOUNCEMENTS_PATH);
    if (cachedAnnouncements.mtimeMs === stat.mtimeMs) return cachedAnnouncements.list;
    const parsed = JSON.parse(fs.readFileSync(ANNOUNCEMENTS_PATH, 'utf8'));
    const list = Array.isArray(parsed) ? parsed : [];
    cachedAnnouncements = { mtimeMs: stat.mtimeMs, list };
    return list;
  } catch (_) {
    return cachedAnnouncements.list || [];
  }
}

let cachedPracticeAsset = null;
function getPracticeAsset() {
  if (!fs.existsSync(OFFLINE_PRACTICE_PATH)) return null;
  const stat = fs.statSync(OFFLINE_PRACTICE_PATH);
  if (cachedPracticeAsset && cachedPracticeAsset.mtimeMs === stat.mtimeMs && cachedPracticeAsset.size === stat.size) {
    return cachedPracticeAsset;
  }
  const rawBuf = fs.readFileSync(OFFLINE_PRACTICE_PATH);
  const gzBuf = zlib.gzipSync(rawBuf, { level: 6 });
  const etag = `"prac-${stat.mtimeMs.toString(36)}-${stat.size.toString(36)}"`;
  cachedPracticeAsset = { mtimeMs: stat.mtimeMs, size: stat.size, rawBuf, gzBuf, etag };
  return cachedPracticeAsset;
}

const DOC_MAP = {
  rules: '赛程与比赛规则.md',
  'code-spec': 'AI代码规范.md',
  guide: '参赛指导手册.md',
  'starter-prompt': '官方初始提示词.md',
};

const STARTED_AT = Date.now();
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'no-referrer',
};

function sanitizeErrorMessage(err) {
  const raw = err && err.message ? err.message : String(err || '请求处理失败');
  return raw.replace(/[A-Za-z]:\\[^\s'"]+|\/(?:opt|etc|home|root|var|usr|tmp)\/[^\s'"]+/g, '[internal]');
}

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) return fwd.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

function isLoopbackIp(ip) {
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function createRateLimiter(limitPerMin) {
  const hits = new Map();
  return ip => {
    if (isLoopbackIp(ip)) return true;
    const now = Date.now();
    const arr = (hits.get(ip) || []).filter(t => now - t < 60_000);
    if (arr.length >= limitPerMin) {
      hits.set(ip, arr);
      return false;
    }
    arr.push(now);
    hits.set(ip, arr);
    return true;
  };
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
};

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('请求体过大（超过 1 MB 上限）。'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch (_) {
        reject(new Error('无效的 JSON 请求格式。'));
      }
    });
    req.on('error', reject);
  });
}

function canGzip(req) {
  return Boolean(req && /\bgzip\b/i.test(req.headers['accept-encoding'] || ''));
}

function sendJson(res, status, obj, req = null) {
  const buf = Buffer.from(JSON.stringify(obj), 'utf8');
  if (buf.length >= 1024 && canGzip(req)) {
    const gz = zlib.gzipSync(buf, { level: 6 });
    res.writeHead(status, {
      ...SECURITY_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Encoding': 'gzip',
      'Vary': 'Accept-Encoding',
      'Cache-Control': 'no-store',
    });
    res.end(gz);
    return;
  }
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(buf);
}

function sendPrecompressedJson(res, status, wire, req = null) {
  if (wire.gzBuf && canGzip(req)) {
    res.writeHead(status, {
      ...SECURITY_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Encoding': 'gzip',
      'Vary': 'Accept-Encoding',
      'Cache-Control': 'no-store',
    });
    res.end(wire.gzBuf);
    return;
  }
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(wire.jsonBuf);
}

function createArenaServer(opts = {}) {
  const manager = new RoomManager(opts);
  const passcodeStore = createPasscodeStore(opts);
  const limitRoomCreate = createRateLimiter(15);
  const limitPreflight = createRateLimiter(40);
  const passcodeHint = String(opts.passcodeHint ?? process.env.ARENA_PASSCODE_HINT ?? '').trim();
  const contactId = String(opts.contactId ?? process.env.ARENA_CONTACT_ID ?? '').trim();
  const passcodeErrMsg = passcodeHint
    ? `建房口令无效或已被使用销毁（${passcodeHint}）。`
    : '建房口令无效或已被使用销毁，请向管理员领取新的一次性口令。';
  const ladderPassErrMsg = passcodeHint
    ? `天梯专用口令无效或已被使用（${passcodeHint}）。`
    : '天梯专用口令无效或已被使用，请向管理员获取天梯口令。';
  const ladder = new LadderManager({
    ...opts,
    passcodeStore,
    passcodeErrMsg: ladderPassErrMsg,
    shouldYieldToRooms: () => manager.hasActiveRunningRoom(),
  });
  const ffaLadder = new FfaLadderManager({
    ...opts,
    ladderManager: ladder,
    shouldYieldToRooms: () => manager.hasActiveRunningRoom(),
  });
  const community = new CommunityStore({
    ...opts,
    ladderManager: ladder,
    passcodeStore,
  });
  const limitLadderAuth = createRateLimiter(12);
  const limitLadderChallenge = createRateLimiter(6);
  const limitSkinUpload = createRateLimiter(24);
  const limitShowcaseWrite = createRateLimiter(12);

  function sendGzipWire(res, req, wire, cacheControl = 'private, no-cache') {
    const headers = {
      ...SECURITY_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': cacheControl,
      'ETag': wire.etag,
      'Vary': 'Accept-Encoding',
    };
    if (req.headers['if-none-match'] === wire.etag) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    if (canGzip(req)) {
      res.writeHead(200, { ...headers, 'Content-Encoding': 'gzip' });
      res.end(wire.gzBuf);
    } else {
      res.writeHead(200, headers);
      res.end(zlib.gunzipSync(wire.gzBuf));
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const p = url.pathname;
      const clientIp = getClientIp(req);

      if (req.method === 'GET' && p === '/healthz') {
        return sendJson(res, 200, {
          ok: true,
          uptimeSec: Math.round((Date.now() - STARTED_AT) / 1000),
        });
      }

      if (req.method === 'GET' && p === '/api/config') {
        return sendJson(res, 200, {
          requirePasscode: passcodeStore.isEnabled(),
          oneTimePasscode: true,
          defaultGamesPerRound: 10,
          defaultMaxGameSec: 120,
          maxIterationMinutes: 60,
          maxRoomSeats: MAX_ROOM_SEATS,
          passcodeHint,
          contactId,
          ladder: ladder.getPublicState().rules,
          announcements: loadAnnouncements(),
        }, req);
      }

      if (req.method === 'GET' && p === '/api/announcements') {
        return sendJson(res, 200, { announcements: loadAnnouncements() }, req);
      }

      // 0) Ladder (天梯赛) API
      if (p === '/api/ladder' && req.method === 'GET') {
        return sendJson(
          res,
          200,
          ladder.getPublicState(url.searchParams.get('token'), url.searchParams.get('mode')),
          req
        );
      }

      if (p === '/api/ladder/auth' && req.method === 'POST') {
        if (!limitLadderAuth(clientIp)) {
          return sendJson(res, 429, { error: '口令验证过于频繁，请 1 分钟后再试。' });
        }
        const body = await readJsonBody(req);
        const result = ladder.authenticateOrRegister({
          passcode: body.passcode,
          nickname: body.nickname,
          baseModel: body.baseModel,
          aiBrand: body.aiBrand,
          aiModel: body.aiModel,
          mode: body.mode === 'recover' ? 'recover' : 'auto',
          ladderMode: body.ladderMode,
        });
        return sendJson(res, 200, result, req);
      }

      if (p === '/api/ladder/challenge' && req.method === 'POST') {
        if (!limitLadderChallenge(clientIp)) {
          return sendJson(res, 429, { error: '挑战提交过于频繁，请稍后再试。' });
        }
        const body = await readJsonBody(req, 512 * 1024);
        const result = await ladder.startChallenge(body);
        return sendJson(res, 200, result, req);
      }

      const mLadderJob = /^\/api\/ladder\/jobs\/([A-Za-z0-9_]+)$/.exec(p);
      if (mLadderJob && req.method === 'GET') {
        const job = ladder.serializeJob(mLadderJob[1]);
        if (!job) return sendJson(res, 404, { error: '挑战任务不存在或已过期' });
        return sendJson(res, 200, job, req);
      }

      const mLadderJobGame = /^\/api\/ladder\/jobs\/([A-Za-z0-9_]+)\/games\/(\d+)$/.exec(p);
      if (mLadderJobGame && req.method === 'GET') {
        const wire = ladder.getJobGameWire(mLadderJobGame[1], Number(mLadderJobGame[2]));
        if (!wire) return sendJson(res, 404, { error: '该局实况帧尚未生成或实况缓存已结束' });
        return sendGzipWire(res, req, wire, 'public, max-age=600');
      }

      if (p === '/api/ladder/record' && req.method === 'GET') {
        const wire = ladder.getLatestRecordWire(url.searchParams.get('token'), url.searchParams.get('mode'));
        if (!wire) return sendJson(res, 404, { error: '你还没有挑战记录' });
        const headers = {
          ...SECURITY_HEADERS,
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'private, no-cache',
          'ETag': wire.etag,
          'Vary': 'Accept-Encoding',
        };
        if (req.headers['if-none-match'] === wire.etag) {
          res.writeHead(304, headers);
          res.end();
          return;
        }
        if (canGzip(req)) {
          res.writeHead(200, { ...headers, 'Content-Encoding': 'gzip' });
          res.end(wire.gzBuf);
        } else {
          res.writeHead(200, headers);
          res.end(zlib.gunzipSync(wire.gzBuf));
        }
        return;
      }

      const mLadderHistReplay = /^\/api\/ladder\/replay\/([A-Za-z0-9_-]+)$/.exec(p);
      if (mLadderHistReplay && req.method === 'GET') {
        const fps = Number(url.searchParams.get('fps')) === 15 ? 15 : 60;
        const wire = await ladder.getHistoricalReplayWire(mLadderHistReplay[1], { fps });
        if (!wire) return sendJson(res, 404, { error: '该场对局回放已被本赛道更新的对局覆盖或不存在（各赛道分别仅保留最近一次对局回放）' });
        return sendGzipWire(res, req, wire, 'public, max-age=3600');
      }

      // 0b) 9-Player Async FFA Elo Ladder API
      if (p === '/api/ffa-ladder' && req.method === 'GET') {
        return sendJson(
          res,
          200,
          ffaLadder.getPublicState(url.searchParams.get('token'), url.searchParams.get('mode')),
          req
        );
      }

      if (p === '/api/ffa-ladder/submit' && req.method === 'POST') {
        if (!limitLadderChallenge(clientIp)) {
          return sendJson(res, 429, { error: '系列赛提交过于频繁，请稍后再试。' });
        }
        const body = await readJsonBody(req, 512 * 1024);
        const result = await ffaLadder.submitSeries(body);
        return sendJson(res, 200, result, req);
      }

      const mFfaJob = /^\/api\/ffa-ladder\/jobs\/([A-Za-z0-9_-]+)$/.exec(p);
      if (mFfaJob && req.method === 'GET') {
        const job = ffaLadder.serializeJob(mFfaJob[1]);
        if (!job) return sendJson(res, 404, { error: '混战任务不存在或已过期' });
        return sendJson(res, 200, job, req);
      }

      const mFfaJobGame = /^\/api\/ffa-ladder\/jobs\/([A-Za-z0-9_-]+)\/games\/(\d+)$/.exec(p);
      if (mFfaJobGame && req.method === 'GET') {
        const wire = ffaLadder.getJobGameWire(mFfaJobGame[1], Number(mFfaJobGame[2]));
        if (!wire) return sendJson(res, 404, { error: '该局混战实况帧尚未生成或实况缓存已结束' });
        return sendGzipWire(res, req, wire, 'public, max-age=600');
      }

      const mFfaReplay = /^\/api\/ffa-ladder\/replay\/([A-Za-z0-9_-]+)$/.exec(p);
      if (mFfaReplay && req.method === 'GET') {
        const wire = await ffaLadder.getSeriesReplayWire(mFfaReplay[1]);
        if (!wire) return sendJson(res, 404, { error: '该组混战系列赛回放已被本赛道更新的对局覆盖或不存在（各赛道分别仅保留最近一次对局回放）' });
        return sendGzipWire(res, req, wire, 'public, max-age=3600');
      }

      if (p === '/api/ffa-ladder/exhibition' && req.method === 'GET') {
        const wire = await ffaLadder.runExhibitionWire(url.searchParams.get('mode'));
        return sendGzipWire(res, req, wire, 'public, max-age=1800');
      }

      // 0c) 64x64 DIY Tank Skins & Passcode-Authenticated Showcase Hub
      if (p === '/api/skins' && req.method === 'POST') {
        if (!limitSkinUpload(clientIp)) {
          return sendJson(res, 429, { error: '换肤请求过于频繁，请稍后再试。' });
        }
        const body = await readJsonBody(req, 256 * 1024);
        const result = community.saveSkin(body);
        return sendJson(res, 200, result, req);
      }

      if (p === '/api/skins/bind' && req.method === 'POST') {
        if (!limitSkinUpload(clientIp)) {
          return sendJson(res, 429, { error: '换肤请求过于频繁，请稍后再试。' });
        }
        const body = await readJsonBody(req);
        return sendJson(res, 200, community.bindExistingSkin(body), req);
      }

      if (p === '/api/skins/reset' && req.method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, community.resetSkin(body), req);
      }

      const mSkinPng = /^\/api\/skins\/([A-Za-z0-9_-]+\.png)$/.exec(p);
      if (mSkinPng && req.method === 'GET') {
        const item = community.getSkinPng(mSkinPng[1]);
        if (!item) return sendJson(res, 404, { error: '涂装图片不存在' });
        const headers = {
          ...SECURITY_HEADERS,
          'Content-Type': 'image/png',
          'Cache-Control': 'public, max-age=86400',
          'ETag': item.etag,
        };
        if (req.headers['if-none-match'] === item.etag) {
          res.writeHead(304, headers);
          res.end();
          return;
        }
        res.writeHead(200, headers);
        res.end(item.buf);
        return;
      }

      if (p === '/api/showcase' && req.method === 'GET') {
        const result = community.listShowcase({
          mode: url.searchParams.get('mode') || '',
          query: url.searchParams.get('q') || '',
          withCodeOnly: url.searchParams.get('code') === '1',
          authToken: url.searchParams.get('token') || '',
        });
        return sendJson(res, 200, result, req);
      }

      if (p === '/api/showcase' && req.method === 'POST') {
        if (!limitShowcaseWrite(clientIp)) {
          return sendJson(res, 429, { error: '发布过于频繁，请稍后再试。' });
        }
        const body = await readJsonBody(req, 512 * 1024);
        return sendJson(res, 201, community.publishShowcase(body), req);
      }

      const mShowCode = /^\/api\/showcase\/([A-Za-z0-9_-]+)\/code$/.exec(p);
      if (mShowCode && req.method === 'GET') {
        const found = community.getShowcaseCode(mShowCode[1]);
        if (!found) return sendJson(res, 404, { error: '该展卡未附带公开源码或不存在' });
        if (url.searchParams.get('download') === '1') {
          res.writeHead(200, {
            ...SECURITY_HEADERS,
            'Content-Type': 'application/javascript; charset=utf-8',
            'Content-Disposition': `attachment; filename="${found.card.id}.js"`,
          });
          res.end(found.code);
          return;
        }
        return sendJson(res, 200, { id: found.card.id, title: found.card.title, nickname: found.card.nickname, code: found.code }, req);
      }

      const mShowDel = /^\/api\/showcase\/([A-Za-z0-9_-]+)$/.exec(p);
      if (mShowDel && req.method === 'DELETE') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, community.deleteShowcase(mShowDel[1], body), req);
      }

      // 1) Docs API
      if (req.method === 'GET' && p.startsWith('/api/docs/')) {
        const slug = p.slice('/api/docs/'.length);
        const fileName = DOC_MAP[slug];
        if (!fileName) return sendJson(res, 404, { error: '文档不存在' });
        const full = path.join(DOCS_DIR, fileName);
        if (!fs.existsSync(full)) return sendJson(res, 404, { error: '文档尚未生成' });
        const content = fs.readFileSync(full, 'utf8');
        return sendJson(res, 200, { slug, title: fileName.replace(/\.md$/, ''), content }, req);
      }

      // 1b) Offline Practice Arena (/practice & /practice/download)
      if (req.method === 'GET' && (p === '/practice' || p === '/practice/' || p === '/practice/download')) {
        const asset = getPracticeAsset();
        if (!asset) {
          res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('单机练习场文件尚未部署');
          return;
        }
        const isDownload = p === '/practice/download';
        if (!isDownload && req.headers['if-none-match'] === asset.etag) {
          res.writeHead(304, {
            ...SECURITY_HEADERS,
            'ETag': asset.etag,
            'Cache-Control': 'public, max-age=3600',
            'Vary': 'Accept-Encoding',
          });
          res.end();
          return;
        }
        const headers = {
          ...SECURITY_HEADERS,
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'public, max-age=3600',
          'ETag': asset.etag,
          'Vary': 'Accept-Encoding',
        };
        if (isDownload) {
          headers['Content-Disposition'] = 'attachment; filename="tank_practice_offline.html"';
        }
        if (canGzip(req)) {
          headers['Content-Encoding'] = 'gzip';
          res.writeHead(200, headers);
          res.end(asset.gzBuf);
        } else {
          res.writeHead(200, headers);
          res.end(asset.rawBuf);
        }
        return;
      }

      // 2) Create Room
      if (req.method === 'POST' && p === '/api/rooms') {
        if (!limitRoomCreate(clientIp)) {
          return sendJson(res, 429, { error: '建房过于频繁，请 1 分钟后再试。' });
        }
        const body = await readJsonBody(req);
        if (passcodeStore.isEnabled()) {
          const chk = passcodeStore.inspect
            ? passcodeStore.inspect(body.passcode, 'room')
            : { ok: passcodeStore.peekValid(body.passcode, 'room') };
          if (!chk.ok) {
            const msg = chk.reason === 'wrong_scope'
              ? '该口令为「天梯赛专用口令」，不能用于多人混战建房；请使用建房口令（TANK- 开头）。'
              : passcodeErrMsg;
            return sendJson(res, 403, { error: msg });
          }
        }
        const { room, token, seatId } = manager.createRoom(body);
        if (passcodeStore.isEnabled()) {
          const burned = passcodeStore.consume(body.passcode, {
            scope: 'room',
            roomCode: room.code,
            host: String(body.nickname || '房主').slice(0, 24),
          });
          if (!burned) {
            manager.rooms.delete(room.code);
            return sendJson(res, 403, { error: passcodeErrMsg });
          }
        }
        return sendJson(res, 201, {
          code: room.code,
          token,
          seatId,
          state: manager.serializeRoomState(room, token),
        });
      }

      // Match /api/rooms/:code...
      const mRoom = /^\/api\/rooms\/([A-Za-z0-9]+)(?:\/(.*))?$/.exec(p);
      if (mRoom) {
        const code = mRoom[1].toUpperCase();
        const sub = mRoom[2] || '';

        if (req.method === 'GET' && sub === '') {
          const room = manager.getRoom(code);
          if (!room) return sendJson(res, 404, { error: '房间不存在' });
          const token = url.searchParams.get('token');
          return sendJson(res, 200, manager.serializeRoomState(room, token));
        }

        if (req.method === 'POST' && sub === 'join') {
          const body = await readJsonBody(req);
          const joined = manager.joinRoom(code, body);
          return sendJson(res, 200, {
            code: joined.room.code,
            token: joined.token,
            role: joined.role,
            seatId: joined.seatId,
            state: manager.serializeRoomState(joined.room, joined.token),
          });
        }

        if (req.method === 'POST' && sub === 'leave') {
          const body = await readJsonBody(req);
          const result = manager.leaveRoom(code, body.token);
          return sendJson(res, 200, result);
        }

        if (req.method === 'POST' && sub === 'capacity') {
          const body = await readJsonBody(req);
          const cap = manager.adjustCapacity(code, body.token, body.capacity);
          return sendJson(res, 200, { ok: true, seatCapacity: cap });
        }

        if (req.method === 'POST' && sub === 'map-size') {
          const body = await readJsonBody(req);
          const mapRes = manager.setMapSize(code, body.token, body.mapSize);
          return sendJson(res, 200, { ok: true, ...mapRes });
        }

        if (req.method === 'POST' && sub === 'powerups') {
          const body = await readJsonBody(req);
          const pwrRes = manager.setPowerupsMode(code, body.token, body.powerupsOn, {
            magazineOn: body.magazineOn,
          });
          return sendJson(res, 200, { ok: true, ...pwrRes });
        }

        if (req.method === 'POST' && sub === 'preflight') {
          if (!limitPreflight(clientIp)) {
            return sendJson(res, 429, { error: '上传预检过于频繁，请稍后再试。' });
          }
          const body = await readJsonBody(req);
          const report = await manager.uploadAndPreflight(code, body.token, body);
          return sendJson(res, 200, report);
        }

        if (req.method === 'POST' && sub === 'carryover') {
          const body = await readJsonBody(req);
          manager.usePreviousVersion(code, body.token, body);
          return sendJson(res, 200, { ok: true });
        }

        if (req.method === 'POST' && sub === 'ready') {
          const body = await readJsonBody(req);
          manager.setReady(code, body.token, body.ready, body);
          return sendJson(res, 200, { ok: true });
        }

        if (req.method === 'POST' && sub === 'start') {
          const body = await readJsonBody(req);
          await manager.startRound(code, body.token);
          return sendJson(res, 200, { ok: true });
        }

        if (req.method === 'POST' && sub === 'playback') {
          const body = await readJsonBody(req);
          manager.setPlaybackControl(code, body.token, body);
          return sendJson(res, 200, { ok: true });
        }

        if (req.method === 'GET' && sub === 'live-game') {
          const rNo = url.searchParams.get('round');
          const gNo = url.searchParams.get('game');
          return sendPrecompressedJson(res, 200, manager.getLiveOrReplayPackWire(code, rNo, gNo), req);
        }

        if (req.method === 'GET' && sub === 'replay') {
          const rNo = url.searchParams.get('round');
          const gNo = url.searchParams.get('game');
          if (url.searchParams.get('format') === 'packed') {
            return sendPrecompressedJson(res, 200, manager.getLiveOrReplayPackWire(code, rNo, gNo), req);
          }
          return sendJson(res, 200, manager.getGameReplay(code, rNo, gNo), req);
        }

        if (req.method === 'GET' && sub === 'diagnostic') {
          const token = url.searchParams.get('token');
          const roundNo = url.searchParams.get('round');
          const format = url.searchParams.get('format') || 'json';
          const diag = manager.getDiagnostic(code, token, roundNo);
          if (format === 'md') {
            res.writeHead(200, {
              ...SECURITY_HEADERS,
              'Content-Type': 'text/markdown; charset=utf-8',
              'Content-Disposition': `attachment; filename="diag_${code}_R${roundNo}.md"`,
              'Cache-Control': 'no-store',
            });
            res.end(diag.markdown);
            return;
          }
          return sendJson(res, 200, diag, req);
        }

        if (req.method === 'GET' && sub === 'audit') {
          const token = url.searchParams.get('token');
          return sendJson(res, 200, { players: manager.getPostMatchAudit(code, token) }, req);
        }

        return sendJson(res, 404, { error: '未知房间接口' });
      }

      // 3) Static files from public/
      let rel = p === '/' ? '/index.html' : p;
      rel = path.normalize(rel).replace(/^(\.\.[/\\])+/, '');
      const filePath = path.join(PUBLIC_DIR, rel);
      if (!filePath.startsWith(PUBLIC_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('404 Not Found');
        return;
      }

      const ext = path.extname(filePath).toLowerCase();
      const stat = fs.statSync(filePath);
      const isHtmlEntry = path.basename(filePath) === 'index.html';
      const etag = isHtmlEntry ? '' : `"${stat.mtimeMs.toString(36)}-${stat.size.toString(36)}"`;
      const cacheCtl = isHtmlEntry ? 'no-store' : 'no-cache, must-revalidate';
      if (etag && req.headers['if-none-match'] === etag) {
        res.writeHead(304, {
          ...SECURITY_HEADERS,
          'ETag': etag,
          'Cache-Control': cacheCtl,
          'Vary': 'Accept-Encoding',
        });
        res.end();
        return;
      }
      const rawBuf = fs.readFileSync(filePath);
      const isText = ext === '.html' || ext === '.css' || ext === '.js' || ext === '.json' || ext === '.md' || ext === '.svg';
      const baseHeaders = {
        ...SECURITY_HEADERS,
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': cacheCtl,
      };
      if (etag) baseHeaders['ETag'] = etag;
      if (isText && rawBuf.length >= 1024 && canGzip(req)) {
        const gz = zlib.gzipSync(rawBuf, { level: 6 });
        res.writeHead(200, {
          ...baseHeaders,
          'Content-Encoding': 'gzip',
          'Vary': 'Accept-Encoding',
        });
        res.end(gz);
        return;
      }
      res.writeHead(200, baseHeaders);
      res.end(rawBuf);
    } catch (err) {
      sendJson(res, 400, { error: sanitizeErrorMessage(err) });
    }
  });

  const wss = new WebSocketServer({ server, path: '/ws', perMessageDeflate: true });
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      try { ws.ping(); } catch (_) {}
    }
  }, 25_000);
  wss.on('close', () => {
    clearInterval(heartbeat);
    if (typeof manager.destroy === 'function') manager.destroy();
    ladder.destroy();
    ffaLadder.destroy();
  });

  wss.on('connection', (ws, req) => {
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    try {
      const url = new URL(req.url, 'http://localhost');
      const code = url.searchParams.get('code');
      const token = url.searchParams.get('token');
      manager.attachSocket(code, token, ws);
    } catch (_) {
      ws.close();
    }
  });

  return { server, wss, manager, ladder, ffaLadder, community };
}

if (require.main === module) {
  const PORT = Number(process.env.PORT) || 3100;
  const { server } = createArenaServer();
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`\n=== LLM Tank Co-Creator Arena Server Ready ===`);
    console.log(`Local : http://localhost:${PORT}`);
    const nets = os.networkInterfaces();
    for (const ifaces of Object.values(nets)) {
      for (const info of ifaces || []) {
        if (info.family === 'IPv4' && !info.internal) {
          console.log(`LAN   : http://${info.address}:${PORT}`);
        }
      }
    }
    console.log(`Docs  : 赛程规则 / 代码规范 / 参赛手册已内置于页面右上角\n`);
  });
}

module.exports = { createArenaServer };
