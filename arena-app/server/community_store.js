'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const SkinSpec = require('../public/skin_spec');
const { staticSafetyScan } = require('./ai_sandbox');
const { formatBrandModel } = require('./ladder_manager');
const { normalizeCode } = require('./passcode_store');

const CRC_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    tbl[n] = c >>> 0;
  }
  return tbl;
})();

function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function pngChunk(typeStr, dataBuf) {
  const typeBuf = Buffer.from(typeStr, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(dataBuf.length, 0);
  const body = Buffer.concat([typeBuf, dataBuf]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([lenBuf, body, crcBuf]);
}

function encodeRgba64ToPngBuffer(rgba) {
  const w = SkinSpec.SKIN_SIZE;
  const h = SkinSpec.SKIN_SIZE;
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;  // 8-bit depth
  ihdr[9] = 6;  // RGBA color type
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = w * 4 + 1;
  const raw = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    const rowOff = y * stride;
    raw[rowOff] = 0; // Filter type 0 (None)
    const srcOff = y * w * 4;
    for (let i = 0; i < w * 4; i++) raw[rowOff + 1 + i] = rgba[srcOff + i];
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function writeAtomic(filePath, bufOrStr) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomInt(100000)}`;
  fs.writeFileSync(tmp, bufOrStr, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function cleanText(raw, maxLen) {
  return String(raw || '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
    .slice(0, maxLen);
}

class CommunityStore {
  constructor(opts = {}) {
    this.ladderManager = opts.ladderManager;
    this.passcodeStore = opts.passcodeStore || null;
    this.baseDir = opts.communityDir || path.join(this.ladderManager.dataDir, 'community');
    this.skinsDir = path.join(this.baseDir, 'skins');
    this.showcaseCodesDir = path.join(this.baseDir, 'showcase_codes');
    this.showcaseFile = path.join(this.baseDir, 'showcase.json');

    fs.mkdirSync(this.skinsDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.showcaseCodesDir, { recursive: true, mode: 0o700 });

    this.cards = this._loadCards();
    this.lastPostAtByOwner = new Map();
  }

  _loadCards() {
    if (!fs.existsSync(this.showcaseFile)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.showcaseFile, 'utf8'));
      return Array.isArray(parsed?.cards) ? parsed.cards : [];
    } catch (_) {
      return [];
    }
  }

  _saveCards() {
    writeAtomic(this.showcaseFile, JSON.stringify({ updatedAt: new Date().toISOString(), cards: this.cards }, null, 2) + '\n');
  }

  _resolveAuthenticatedIdentity({ authToken, passcode, nickname }) {
    if (authToken) {
      const p = this.ladderManager.verifyPlayerToken(authToken);
      if (p) return { ownerKey: `player:${p.playerId}`, playerId: p.playerId, nickname: p.nickname, skinUrl: p.skinUrl || null, isLadderPlayer: true };
    }
    if (passcode) {
      const byLadderPass = this.ladderManager.verifyPlayerPasscode(passcode);
      if (byLadderPass) {
        return { ownerKey: `player:${byLadderPass.playerId}`, playerId: byLadderPass.playerId, nickname: byLadderPass.nickname, skinUrl: byLadderPass.skinUrl || null, isLadderPlayer: true };
      }
      if (this.passcodeStore && this.passcodeStore.isEnabled()) {
        const norm = normalizeCode(passcode);
        if (norm && (this.passcodeStore.peekValid(norm, 'room') || this.passcodeStore.peekValid(norm, 'ladder'))) {
          const nick = cleanText(nickname, 16) || '认证共创者';
          const hash = crypto.createHash('sha256').update(`pass_ident:${norm}`).digest('hex').slice(0, 16);
          return { ownerKey: `pass:${hash}`, playerId: null, nickname: nick, skinUrl: null, isLadderPlayer: false };
        }
      } else {
        const nick = cleanText(nickname, 16) || '本地共创者';
        return { ownerKey: `local:${nick.toLowerCase()}`, playerId: null, nickname: nick, skinUrl: null, isLadderPlayer: false };
      }
    } else if (!this.passcodeStore || !this.passcodeStore.isEnabled()) {
      const nick = cleanText(nickname, 16) || '本地共创者';
      return { ownerKey: `local:${nick.toLowerCase()}`, playerId: null, nickname: nick, skinUrl: null, isLadderPlayer: false };
    }
    throw new Error('仅限持有效参赛口令（RANK-* / TANK-*）或已登录天梯身份的认证共创者操作。');
  }

  saveSkin({ authToken, rgbaBase64 } = {}) {
    if (!rgbaBase64 || typeof rgbaBase64 !== 'string') {
      throw new Error('缺少 64×64 涂装像素数据。');
    }
    const rawBuf = Buffer.from(rgbaBase64, 'base64');
    if (rawBuf.length !== SkinSpec.SKIN_SIZE * SkinSpec.SKIN_SIZE * 4) {
      throw new Error('涂装像素长度无效，须为 64×64 RGBA（16,384 字节）。');
    }
    const checked = SkinSpec.applyAndValidateSkinRgba(rawBuf);
    if (!checked.ok) {
      throw new Error(checked.error);
    }
    const pngBuf = encodeRgba64ToPngBuffer(checked.rgba);
    const hash = crypto.createHash('sha256').update(pngBuf).digest('hex').slice(0, 20);
    const skinId = `sk_${hash}`;
    const pngPath = path.join(this.skinsDir, `${skinId}.png`);
    if (!fs.existsSync(pngPath)) {
      writeAtomic(pngPath, pngBuf);
    }
    const skinUrl = `/api/skins/${skinId}.png`;
    let boundPlayer = null;
    if (authToken) {
      const p = this.ladderManager.verifyPlayerToken(authToken);
      if (p) {
        boundPlayer = this.ladderManager.setPlayerSkin(authToken, skinUrl);
      }
    }
    return {
      ok: true,
      skinId,
      skinUrl,
      opaquePixels: checked.opaquePixels,
      boundPlayer,
    };
  }

  bindExistingSkin({ authToken, skinUrl } = {}) {
    if (!authToken) throw new Error('缺少天梯身份凭证');
    const m = /^\/api\/skins\/(sk_[a-f0-9]{20})\.png$/.exec(String(skinUrl || '').trim());
    if (!m) throw new Error('涂装地址格式无效');
    const item = this.getSkinPng(`${m[1]}.png`);
    if (!item) throw new Error('该涂装文件不存在或已失效');
    const canonicalUrl = `/api/skins/${m[1]}.png`;
    const boundPlayer = this.ladderManager.setPlayerSkin(authToken, canonicalUrl);
    return { ok: true, skinUrl: canonicalUrl, boundPlayer };
  }

  resetSkin({ authToken } = {}) {
    const res = this.ladderManager.setPlayerSkin(authToken, null);
    return { ok: true, boundPlayer: res };
  }

  getSkinPng(skinIdRaw) {
    const clean = String(skinIdRaw || '').replace(/\.png$/i, '').replace(/[^A-Za-z0-9_-]/g, '');
    if (!clean.startsWith('sk_')) return null;
    const full = path.join(this.skinsDir, `${clean}.png`);
    if (!fs.existsSync(full)) return null;
    return {
      buf: fs.readFileSync(full),
      etag: `"${clean}"`,
    };
  }

  listShowcase({ mode = '', query = '', withCodeOnly = false, authToken = '' } = {}) {
    let viewerOwnerKey = '';
    if (authToken) {
      const p = this.ladderManager.verifyPlayerToken(authToken);
      if (p) viewerOwnerKey = `player:${p.playerId}`;
    }
    const q = String(query || '').trim().toLowerCase();
    const list = this.cards
      .filter(c => {
        if (mode && mode !== 'all' && c.targetMode !== mode) return false;
        if (withCodeOnly && !c.hasCode) return false;
        if (q) {
          const hay = `${c.title} ${c.nickname} ${c.baseModel} ${c.summary}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .slice(0, 80)
      .map(c => ({
        id: c.id,
        title: c.title,
        nickname: c.nickname,
        skinUrl: c.skinUrl || null,
        targetMode: c.targetMode,
        baseModel: c.baseModel,
        aiBrand: c.aiBrand || '',
        aiModel: c.aiModel || '',
        summary: c.summary,
        hasCode: Boolean(c.hasCode),
        codeBytes: c.codeBytes || 0,
        createdAt: c.createdAt,
        mine: Boolean(viewerOwnerKey && c.ownerKey === viewerOwnerKey),
      }));
    return { cards: list, total: this.cards.length };
  }

  publishShowcase(body = {}) {
    const ident = this._resolveAuthenticatedIdentity({
      authToken: body.authToken,
      passcode: body.passcode,
      nickname: body.nickname,
    });
    const lastAt = this.lastPostAtByOwner.get(ident.ownerKey) || 0;
    if (Date.now() - lastAt < 10_000) {
      throw new Error('发布过于频繁，请间隔 10 秒后再发布。');
    }

    const title = cleanText(body.title, 72);
    if (title.length < 2) throw new Error('战车展卡标题至少需要 2 个字符。');
    const summary = cleanText(body.summary, 2400);
    if (summary.length < 6) throw new Error('请填写至少 6 个字符的战术设计思路或版本复盘说明。');

    const allowedModes = new Set(['standard', 'pure', 'magazine', 'ffa-plus', 'ffa-pure', 'ffa-mag']);
    const targetMode = allowedModes.has(body.targetMode) ? body.targetMode : 'standard';
    const decl = formatBrandModel(body.aiBrand, body.aiModel, body.baseModel || 'Claude');

    const rawCode = typeof body.code === 'string' ? body.code.trim() : '';
    let hasCode = false;
    let codeBytes = 0;
    if (rawCode.length > 0) {
      if (Buffer.byteLength(rawCode, 'utf8') > 256 * 1024) {
        throw new Error('公开附带的 .js 源码不能超过 256 KB。');
      }
      const scan = staticSafetyScan(rawCode);
      if (!scan.ok) throw new Error(`公开源码安全检查未通过：${scan.error}`);
      hasCode = true;
      codeBytes = scan.bytes;
    }

    const id = `sc_${crypto.randomBytes(8).toString('hex')}`;
    if (hasCode) {
      writeAtomic(path.join(this.showcaseCodesDir, `${id}.js`), rawCode);
    }

    const card = {
      id,
      ownerKey: ident.ownerKey,
      nickname: ident.nickname,
      skinUrl: cleanText(body.skinUrl || ident.skinUrl || '', 120) || null,
      title,
      targetMode,
      baseModel: decl.baseModel,
      aiBrand: decl.aiBrand,
      aiModel: decl.aiModel,
      summary,
      hasCode,
      codeBytes,
      createdAt: new Date().toISOString(),
    };
    this.cards.unshift(card);
    if (this.cards.length > 200) {
      const removed = this.cards.splice(200);
      for (const old of removed) {
        if (old.hasCode) {
          try { fs.unlinkSync(path.join(this.showcaseCodesDir, `${old.id}.js`)); } catch (_) {}
        }
      }
    }
    this.lastPostAtByOwner.set(ident.ownerKey, Date.now());
    this._saveCards();
    return { ok: true, card: { ...card, ownerKey: undefined, mine: true } };
  }

  getShowcaseCode(cardId) {
    const clean = String(cardId || '').replace(/[^A-Za-z0-9_-]/g, '');
    const card = this.cards.find(c => c.id === clean);
    if (!card || !card.hasCode) return null;
    const fp = path.join(this.showcaseCodesDir, `${clean}.js`);
    if (!fs.existsSync(fp)) return null;
    return { card, code: fs.readFileSync(fp, 'utf8') };
  }

  deleteShowcase(cardId, { authToken, passcode } = {}) {
    const ident = this._resolveAuthenticatedIdentity({ authToken, passcode });
    const idx = this.cards.findIndex(c => c.id === cardId);
    if (idx === -1) throw new Error('展卡不存在或已被删除。');
    if (this.cards[idx].ownerKey !== ident.ownerKey) {
      throw new Error('仅战车展卡发布者本人可以撤回删除。');
    }
    const [removed] = this.cards.splice(idx, 1);
    if (removed.hasCode) {
      try { fs.unlinkSync(path.join(this.showcaseCodesDir, `${removed.id}.js`)); } catch (_) {}
    }
    this._saveCards();
    return { ok: true };
  }
}

module.exports = {
  encodeRgba64ToPngBuffer,
  CommunityStore,
};
