(function () {
  'use strict';

  const DEG = Math.PI / 180;

  // High-contrast cyber palette matching server sim_engine.js
  const FALLBACK_PALETTE = [
    [98, 24, 34],   // #1 Crimson
    [20, 62, 100],  // #2 Electric Blue
    [12, 92, 52],   // #3 Emerald
    [100, 76, 12],  // #4 Gold
    [72, 34, 100],  // #5 Violet
    [8, 90, 96],    // #6 Cyan
    [100, 48, 14],  // #7 Orange
    [100, 32, 78],  // #8 Magenta
    [92, 94, 98],   // #9 Titanium
    [78, 96, 18],   // #10 Lime
  ];

  const WEAPON_META = {
    Default:       { label: '标准炮',   short: '标准',   color: '#9a9a9e' },
    GatlingGun:    { label: '加特林',   short: '加特林', color: '#f0a43a' },
    Tribullet:     { label: '三联散射', short: '三散',   color: '#4aa8d8' },
    FragBomb:      { label: '高爆破片', short: '破片',   color: '#ee7a73' },
    HomingMissile: { label: '追踪导弹', short: '追踪',   color: '#f08a3a' },
    RCMissile:     { label: '遥控导弹', short: '遥控',   color: '#6fd3e0' },
    Mines:         { label: '战术地雷', short: '地雷',   color: '#8fd16a' },
    WallBreaker:   { label: '破墙钻头', short: '拆墙',   color: '#c9c9cd' },
    DeathRay:      { label: '死亡射线', short: '死光',   color: '#d07be8' },
    Laser:         { label: '激光瞄准', short: '激光',   color: '#e5534b' },
    ExtendedMag:   { label: '扩容弹夹', short: '扩容',   color: '#a3e635' },
  };

  const skinImageCache = new Map(); // skinUrl -> { img, loaded, error }
  function getSkinImage(skinUrl) {
    if (!skinUrl || typeof Image === 'undefined') return null;
    let entry = skinImageCache.get(skinUrl);
    if (!entry) {
      const img = new Image();
      entry = { img, loaded: false, error: false };
      img.onload = () => { entry.loaded = true; };
      img.onerror = () => { entry.error = true; };
      img.src = skinUrl;
      skinImageCache.set(skinUrl, entry);
    }
    return entry.loaded && !entry.error ? entry.img : null;
  }

  const TANK_ANIMS = {
    Default: [18.3, 14.2, 15.6, 18.3],
    Mines: [0],
    DeathRay: [18.6, 18.6, 18.6, 18.6],
    FragBomb: [18.9, 19.2, 19.2, 19.2, 18.9],
    GatlingGun: [16.8, 16.8, 16.8],
    HomingMissile: [19.2, 22.1],
    Laser: [22.1],
    RCMissile: [22.7, 22.4],
    WallBreaker: [18.3],
    Tribullet: [18.3, 14.2, 15.6, 18.3],
  };

  function decodeManeuver(keys) {
    const k = keys | 0;
    const p = [];
    if (k & 1) p.push('前进');
    if (k & 2) p.push('后退');
    if (k & 4) p.push('左转');
    if (k & 8) p.push('右转');
    if (k & 16) p.push('开火');
    return p.length ? p.join('+') : '原地停顿';
  }

  // ────────────────────────── WebAudio Synthesizer (0 KB) ──────────────────────────
  const ArenaAudio = (function () {
    const SFX = {
      shot:   [['square', 760, 190, 0.06, 0.045]],
      heavy:  [['square', 300, 70, 0.16, 0.06]],
      homing: [['sawtooth', 220, 640, 0.35, 0.035]],
      rc:     [['sawtooth', 160, 330, 0.45, 0.035]],
      ray:    [['sine', 1400, 120, 1.0, 0.06], ['square', 700, 60, 1.0, 0.018]],
      boom:   [['noise', 900, 120, 0.48, 0.24], ['sine', 120, 40, 0.35, 0.14]],
      pickup: [['triangle', 520, 780, 0.08, 0.055], ['triangle', 780, 1040, 0.11, 0.055, 0.06]],
      point:  [['triangle', 660, 660, 0.08, 0.06], ['triangle', 990, 990, 0.12, 0.06, 0.08]],
    };
    const COOLDOWN_MS = { shot: 40, heavy: 70, homing: 120, rc: 120, ray: 200, boom: 70, pickup: 60, point: 250 };

    let ctx = null;
    let noiseBuf = null;
    let muted = false;
    let captureDest = null;
    let muteSpeakers = false;
    const lastPlayedAt = new Map();
    const captureLastPlayedAt = new Map();

    try {
      muted = localStorage.getItem('arena_muted') === '1';
    } catch (_) {}

    function ensureCtx() {
      if (ctx || typeof window === 'undefined') return ctx;
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      try {
        ctx = new AC();
        noiseBuf = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
        const d = noiseBuf.getChannelData(0);
        for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
      } catch (_) {
        ctx = null;
      }
      return ctx;
    }

    function unlock() {
      const c = ensureCtx();
      if (c && c.state === 'suspended') {
        c.resume().catch(() => {});
      }
    }

    if (typeof window !== 'undefined' && window.addEventListener) {
      window.addEventListener('pointerdown', unlock, { passive: true });
      window.addEventListener('keydown', unlock, { passive: true });
    }

    function startCapture() {
      const c = ensureCtx();
      if (!c || typeof c.createMediaStreamDestination !== 'function') return null;
      if (c.state === 'suspended') {
        c.resume().catch(() => {});
      }
      try {
        captureDest = c.createMediaStreamDestination();
        muteSpeakers = true;
        captureLastPlayedAt.clear();
        return { stream: captureDest.stream };
      } catch (_) {
        captureDest = null;
        muteSpeakers = false;
        return null;
      }
    }

    function stopCapture() {
      captureDest = null;
      muteSpeakers = false;
      captureLastPlayedAt.clear();
    }

    function play(kind, opts = {}) {
      if (!SFX[kind]) return;
      const captureOnly = !!(opts && opts.captureOnly);
      if (captureOnly) {
        if (!captureDest) return;
      } else if (muted || muteSpeakers) {
        return;
      }

      const nowPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const cool = COOLDOWN_MS[kind] || 40;
      const cooldownMap = captureOnly ? captureLastPlayedAt : lastPlayedAt;
      if (nowPerf - (cooldownMap.get(kind) || 0) < cool) return;
      cooldownMap.set(kind, nowPerf);

      const c = ensureCtx();
      if (!c) return;
      if (c.state === 'suspended') {
        c.resume().catch(() => {});
        if (!captureOnly) return;
      }

      const destNode = captureOnly ? captureDest : c.destination;
      if (!destNode) return;

      const now = c.currentTime;
      for (const [wave, f0, f1, dur, vol, delay = 0] of SFX[kind]) {
        const t0 = now + delay;
        const gain = c.createGain();
        gain.gain.setValueAtTime(vol, t0);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
        gain.connect(destNode);
        let src;
        if (wave === 'noise') {
          src = c.createBufferSource();
          src.buffer = noiseBuf;
          const lp = c.createBiquadFilter();
          lp.type = 'lowpass';
          lp.frequency.setValueAtTime(f0, t0);
          lp.frequency.exponentialRampToValueAtTime(f1, t0 + dur);
          src.connect(lp);
          lp.connect(gain);
        } else {
          src = c.createOscillator();
          src.type = wave;
          src.frequency.setValueAtTime(f0, t0);
          src.frequency.exponentialRampToValueAtTime(f1, t0 + dur);
          src.connect(gain);
        }
        src.start(t0);
        src.stop(t0 + dur + 0.02);
      }
    }

    function setMuted(flag) {
      muted = !!flag;
      try { localStorage.setItem('arena_muted', muted ? '1' : '0'); } catch (_) {}
      if (!muted) unlock();
    }

    function isMuted() { return muted; }

    return { unlock, play, setMuted, isMuted, startCapture, stopCapture };
  })();

  // ────────────────────────── Visual Effects & X-Ray State ──────────────────────────
  const xrayState = {
    enabled: false,
    pinnedSeatId: 0,
    highlightSeatId: 0,
  };
  let lastXRaySummary = { enabled: false };
  const lastTransform = { ox: 0, oy: 0, scale: 1 };

  const vfx = {
    gameKey: '',
    trails: new Map(),      // bulletKey -> [{ x, y }]
    prevBullets: new Map(), // bulletKey -> { x, y, bounces }
    sparks: [],             // { x, y, vx, vy, t, life, color }
    rings: [],              // { x, y, r, maxR, t, life, color }
    scars: [],              // { x, y }
    shake: 0,
  };

  function resetEffects(header) {
    vfx.gameKey = header ? `${header.roundNo}:${header.gameNo}:${header.seed}` : '';
    vfx.trails.clear();
    vfx.prevBullets.clear();
    vfx.sparks = [];
    vfx.rings = [];
    vfx.scars = [];
    vfx.shake = 0;
  }

  function resolveSeatTuple(header, seatId) {
    const sid = Number(seatId) || 0;
    const raw = header?.rosterColors?.[sid] ?? header?.rosterColors?.[String(sid)];
    if (Array.isArray(raw) && raw.length >= 3) return raw;
    if (sid >= 1) return FALLBACK_PALETTE[(sid - 1) % FALLBACK_PALETTE.length];
    return [60, 75, 95];
  }

  function pctToTuple(arr) {
    const [r, g, b] = arr || [60, 75, 95];
    return [
      Math.min(255, Math.max(0, Math.round(r * 2.55))),
      Math.min(255, Math.max(0, Math.round(g * 2.55))),
      Math.min(255, Math.max(0, Math.round(b * 2.55))),
    ];
  }

  function seatColorCss(header, seatId, factor = 1) {
    const [r, g, b] = pctToTuple(resolveSeatTuple(header, seatId));
    return `rgb(${Math.min(255, Math.round(r * factor))},${Math.min(255, Math.round(g * factor))},${Math.min(255, Math.round(b * factor))})`;
  }

  function spawnBurst(x, y, color = '#f0a43a', heavy = true) {
    if (!Number.isFinite(x) || !Number.isFinite(y) || (x === 0 && y === 0)) return;
    if (vfx.scars.length < 30) vfx.scars.push({ x, y });
    vfx.rings.push({ x, y, r: 6, maxR: heavy ? 74 : 40, t: 0, life: heavy ? 0.6 : 0.35, color });
    const n = heavy ? 26 : 10;
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      const sp = (heavy ? 55 : 35) + Math.random() * (heavy ? 195 : 85);
      vfx.sparks.push({
        x, y,
        vx: Math.cos(a) * sp,
        vy: Math.sin(a) * sp,
        t: 0,
        life: (heavy ? 0.38 : 0.22) + Math.random() * 0.3,
        color,
      });
    }
    if (heavy) vfx.shake = Math.min(12, Math.max(vfx.shake, 9));
  }

  function stepEffects(header, frame, dtReal = 1 / 60) {
    const key = header ? `${header.roundNo}:${header.gameNo}:${header.seed}` : '';
    if (key && key !== vfx.gameKey) resetEffects(header);
    if (!frame) return;

    const dt = Math.min(0.05, Math.max(0.001, dtReal));
    const seen = new Set();
    const bullets = frame.bullets || [];
    for (let i = 0; i < bullets.length; i++) {
      const bl = bullets[i];
      const bx = bl[0], by = bl[1], kind = bl[3] || 0, owner = bl[4] || 0, bounces = bl[5] || 0;
      const bKey = `${owner}:${kind}:${i}`;
      seen.add(bKey);
      const prev = vfx.prevBullets.get(bKey);
      const col = owner ? seatColorCss(header, owner, 1.1) : '#f0a43a';
      if (prev && bounces > prev.bounces && Math.hypot(bx - prev.x, by - prev.y) < 35) {
        for (let k = 0; k < 6; k++) {
          const a = Math.random() * Math.PI * 2;
          const sp = 35 + Math.random() * 85;
          vfx.sparks.push({ x: bx, y: by, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, t: 0, life: 0.24, color: col });
        }
      }
      vfx.prevBullets.set(bKey, { x: bx, y: by, bounces });

      let tr = vfx.trails.get(bKey);
      if (!tr) { tr = []; vfx.trails.set(bKey, tr); }
      const last = tr[tr.length - 1];
      if (!last || Math.hypot(bx - last.x, by - last.y) < 42) {
        if (!last || Math.hypot(bx - last.x, by - last.y) > 2) tr.push({ x: bx, y: by });
        if (tr.length > 6) tr.shift();
      } else {
        vfx.trails.set(bKey, [{ x: bx, y: by }]);
      }
    }
    for (const k of [...vfx.trails.keys()]) if (!seen.has(k)) vfx.trails.delete(k);
    for (const k of [...vfx.prevBullets.keys()]) if (!seen.has(k)) vfx.prevBullets.delete(k);

    for (const sp of vfx.sparks) {
      sp.t += dt;
      sp.x += sp.vx * dt;
      sp.y += sp.vy * dt;
      sp.vx *= 0.92;
      sp.vy *= 0.92;
    }
    vfx.sparks = vfx.sparks.filter(sp => sp.t < sp.life);

    for (const rg of vfx.rings) {
      rg.t += dt;
      const p = Math.min(1, rg.t / rg.life);
      rg.r = 6 + (rg.maxR - 6) * (1 - Math.pow(1 - p, 2));
    }
    vfx.rings = vfx.rings.filter(rg => rg.t < rg.life);
    vfx.shake = Math.max(0, vfx.shake - dt * 26);
  }

  // ────────────────────────── Helpers & Caches ──────────────────────────
  function roundRect(c, x, y, w, h, r) {
    c.beginPath();
    c.moveTo(x + r, y);
    c.arcTo(x + w, y, x + w, y + h, r);
    c.arcTo(x + w, y + h, x, y + h, r);
    c.arcTo(x, y + h, x, y, r);
    c.arcTo(x, y, x + w, y, r);
    c.closePath();
  }

  // Size the canvas so the arena keeps its aspect ratio at any window size:
  // fit the container width, cap the height to a share of the viewport, and set the CSS box
  // explicitly (never width:100% + max-height, which squashes the picture non-uniformly).
  function ensureHiDpiCanvas(canvas, bw, bh) {
    if (canvas && (canvas._fixedSize || canvas.dataset?.fixedSize === '1')) return;
    const aspect = bw / Math.max(1, bh);
    const padX = 56, padY = 56;
    const hasWin = typeof window !== 'undefined';
    const parent = canvas.parentElement;
    let availW = canvas.clientWidth > 40 ? canvas.clientWidth : 900;
    let parentH = 0;
    if (parent && hasWin && typeof window.getComputedStyle === 'function') {
      const cs = window.getComputedStyle(parent);
      const inner = parent.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
      if (inner > 40) availW = inner;
      parentH = parent.clientHeight - (parseFloat(cs.paddingTop) || 0) - (parseFloat(cs.paddingBottom) || 0);
    }
    const maxVh = Number(canvas.dataset?.maxVh) || 78;
    // data-fit="parent": fill a fixed-height stage (practice page) instead of a share of the viewport
    const maxH = canvas.dataset?.fit === 'parent' && parentH > 100
      ? parentH
      : (hasWin && window.innerHeight ? Math.max(200, window.innerHeight * maxVh / 100) : Infinity);
    let cssW = Math.max(120, availW);
    let cssH = (cssW - padX) / aspect + padY;
    if (cssH > maxH) {
      cssH = maxH;
      cssW = Math.min(cssW, (cssH - padY) * aspect + padX);
    }
    cssW = Math.round(cssW);
    cssH = Math.round(cssH);
    if (canvas.style) {
      const wPx = cssW + 'px', hPx = cssH + 'px';
      if (canvas.style.width !== wPx) canvas.style.width = wPx;
      if (canvas.style.height !== hPx) canvas.style.height = hPx;
    }
    const dpr = Math.min(2, (hasWin && window.devicePixelRatio) || 1);
    // keep a sharp minimum backing size, scaled uniformly so the ratio never changes
    const k = Math.max(dpr, 640 / cssW, 440 / cssH);
    const targetW = Math.round(cssW * k);
    const targetH = Math.round(cssH * k);
    if (Math.abs(canvas.width - targetW) > 4 || Math.abs(canvas.height - targetH) > 4) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
  }

  // Offscreen bullet glow sprite cache (zero per-frame shadowBlur, vivid owner hue)
  const bulletSpriteCache = new Map();

  function getBulletSprite(rgbTuple, radius, isFrag) {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') return null;
    const rKey = Math.round(radius * 2) / 2;
    const key = `${rgbTuple[0]},${rgbTuple[1]},${rgbTuple[2]}:${rKey}:${isFrag ? 1 : 0}`;
    if (bulletSpriteCache.has(key)) return bulletSpriteCache.get(key);
    if (bulletSpriteCache.size > 120) bulletSpriteCache.clear();

    const coreR = Math.max(2.8, rKey);
    const pad = 7;
    const half = Math.ceil(coreR + pad);
    const size = half * 2;
    const off = document.createElement('canvas');
    off.width = size * 2;
    off.height = size * 2;
    const oc = off.getContext('2d');
    if (!oc) return null;
    oc.scale(2, 2);

    const [r, g, b] = rgbTuple;
    const halo = oc.createRadialGradient(half, half, coreR * 0.4, half, half, coreR + pad - 0.5);
    halo.addColorStop(0, `rgba(${r},${g},${b},0.65)`);
    halo.addColorStop(0.55, `rgba(${r},${g},${b},0.22)`);
    halo.addColorStop(1, 'rgba(0,0,0,0)');
    oc.fillStyle = halo;
    oc.beginPath();
    oc.arc(half, half, coreR + pad - 0.5, 0, Math.PI * 2);
    oc.fill();

    // Saturated owner-colored projectile shell
    oc.fillStyle = `rgb(${r},${g},${b})`;
    oc.beginPath();
    oc.arc(half, half, coreR, 0, Math.PI * 2);
    oc.fill();

    // Crisp bright center pinpoint (leaves saturated owner ring unmistakable)
    oc.fillStyle = isFrag ? '#f6dcb3' : '#ffffff';
    oc.beginPath();
    oc.arc(half, half, coreR * 0.48, 0, Math.PI * 2);
    oc.fill();

    const entry = { canvas: off, drawSize: size, half };
    bulletSpriteCache.set(key, entry);
    return entry;
  }

  const staticLayerCache = { key: '', canvas: null };

  function drawCyberStaticLayer(ctx, cw, ch, ox, oy, scale, header, walls, xrayOn, boardRect = null, colsOverride = null, rowsOverride = null, isOvertime = false) {
    const b = boardRect || header.board;
    const bw = b.x1 - b.x0;
    const bh = b.y1 - b.y0;
    const cols = colsOverride || header.cols || 9;
    const rows = rowsOverride || header.rows || 9;
    const cell = 72;
    const xStart = b.x0 + 1;
    const yStart = b.y0 + 1;

    const bgGrad = ctx.createLinearGradient(0, 0, cw, ch);
    bgGrad.addColorStop(0, isOvertime ? '#0d060e' : (xrayOn ? '#030305' : '#111112'));
    bgGrad.addColorStop(1, isOvertime ? '#180a16' : (xrayOn ? '#090806' : '#19191b'));
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, cw, ch);

    ctx.fillStyle = isOvertime ? 'rgba(229, 83, 75, 0.08)' : (xrayOn ? 'rgba(232, 245, 163, 0.06)' : 'rgba(255, 255, 255, 0.035)');
    for (let x = 24; x < cw; x += 48) {
      for (let y = 24; y < ch; y += 48) ctx.fillRect(x, y, 2, 2);
    }

    ctx.save();
    ctx.translate(ox, oy);
    ctx.scale(scale, scale);

    ctx.fillStyle = isOvertime ? '#130914' : (xrayOn ? '#050507' : '#1b1b1d');
    ctx.fillRect(b.x0, b.y0, bw, bh);
    ctx.strokeStyle = isOvertime ? 'rgba(229, 83, 75, 0.80)' : (xrayOn ? 'rgba(232, 245, 163, 0.68)' : 'rgba(255, 255, 255, 0.12)');
    ctx.lineWidth = isOvertime ? 2.6 : 2;
    ctx.strokeRect(b.x0 - 1, b.y0 - 1, bw + 2, bh + 2);

    ctx.strokeStyle = isOvertime ? 'rgba(229, 83, 75, 0.14)' : (xrayOn ? 'rgba(232, 245, 163, 0.08)' : 'rgba(255, 255, 255, 0.05)');
    ctx.lineWidth = 1;
    for (let i = 0; i <= cols; i++) {
      const gx = xStart + cell * i;
      ctx.beginPath(); ctx.moveTo(gx, b.y0); ctx.lineTo(gx, b.y1); ctx.stroke();
    }
    for (let j = 0; j <= rows; j++) {
      const gy = yStart + cell * j;
      ctx.beginPath(); ctx.moveTo(b.x0, gy); ctx.lineTo(b.x1, gy); ctx.stroke();
    }
    ctx.font = '600 8px "Inter", -apple-system, "SF Pro Text", "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
    ctx.fillStyle = 'rgba(255, 255, 255, 0.13)';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    for (let i = 0; i < cols; i++) {
      for (let j = 0; j < rows; j++) {
        ctx.fillText(`${String.fromCharCode(65 + i)}${j + 1}`, xStart + cell * i + 4, yStart + cell * j + 4);
      }
    }

    // Walls (baked once per maze/wallbreak into offscreen static cache)
    if (xrayOn) {
      ctx.fillStyle = isOvertime ? '#ee7a73' : '#e8f5a3';
      for (const w of walls) ctx.fillRect(w.x0, w.y0, w.x1 - w.x0, w.y1 - w.y0);
    } else {
      ctx.fillStyle = 'rgba(0, 0, 0, 0.48)';
      for (const w of walls) {
        ctx.fillRect(w.x0 + 1, w.y0 + 2, w.x1 - w.x0, w.y1 - w.y0);
      }
      ctx.fillStyle = isOvertime ? '#2a1626' : '#3a3a3e';
      for (const w of walls) {
        ctx.fillRect(w.x0, w.y0, w.x1 - w.x0, w.y1 - w.y0);
      }
      ctx.fillStyle = isOvertime ? '#ee7a73' : '#5e5e64';
      for (const w of walls) {
        ctx.fillRect(w.x0, w.y0, w.x1 - w.x0, Math.min(1.2, w.y1 - w.y0));
      }
    }

    ctx.strokeStyle = isOvertime ? '#f0a43a' : (xrayOn ? 'rgba(232, 245, 163, 0.75)' : 'rgba(232, 245, 163, 0.7)');
    ctx.lineWidth = 2.4;
    const bLen = 16;
    for (const [cx, cy, dx, dy] of [
      [b.x0 + 6, b.y0 + 6, 1, 1],
      [b.x1 - 6, b.y0 + 6, -1, 1],
      [b.x0 + 6, b.y1 - 6, 1, -1],
      [b.x1 - 6, b.y1 - 6, -1, -1],
    ]) {
      ctx.beginPath();
      ctx.moveTo(cx + dx * bLen, cy); ctx.lineTo(cx, cy); ctx.lineTo(cx, cy + dy * bLen);
      ctx.stroke();
    }
    ctx.restore();
  }

  function getStaticLayerCanvas(cw, ch, ox, oy, scale, header, walls, wallVer, xrayOn, boardRect, curCols, curRows, isOvertime) {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') return null;
    const dimTag = `${Math.round(boardRect.x1 - boardRect.x0)}x${Math.round(boardRect.y1 - boardRect.y0)}`;
    const key = `cyber:${xrayOn ? 1 : 0}:${isOvertime ? 1 : 0}:${dimTag}:${cw}x${ch}:${header.roundNo}:${header.gameNo}:${header.seed}:${wallVer}`;
    if (staticLayerCache.key === key && staticLayerCache.canvas) return staticLayerCache.canvas;
    const off = document.createElement('canvas');
    off.width = cw;
    off.height = ch;
    const octx = off.getContext('2d');
    if (!octx) return null;
    drawCyberStaticLayer(octx, cw, ch, ox, oy, scale, header, walls, xrayOn, boardRect, curCols, curRows, isOvertime);
    staticLayerCache.key = key;
    staticLayerCache.canvas = off;
    return off;
  }

  function weaponFx(weapon, frame) {
    const arr = TANK_ANIMS[weapon] || TANK_ANIMS.Default;
    return arr[Math.min(frame || 0, arr.length - 1)] || 18.3;
  }

  // ────────────────────────── X-Ray Trajectory Projection ──────────────────────────
  function pointToTankDist(px, py, tank) {
    const rad = tank.a * DEG, c = Math.cos(rad), s = Math.sin(rad);
    const dx = px - tank.x, dy = py - tank.y;
    const lx = dx * c + dy * s, ly = -dx * s + dy * c;
    return Math.hypot(Math.max(0, Math.abs(lx) - 12), Math.max(0, Math.abs(ly) - 9.7));
  }

  function projectBulletPath(bx, by, vx, vy, r, walls, focusTank, maxSec = 1.0) {
    const pts = [[bx, by]];
    let x = bx, y = by, cvx = vx, cvy = vy;
    let minTankDist = focusTank ? pointToTankDist(x, y, focusTank) - r : 999;
    const steps = Math.round(maxSec * 60);
    for (let st = 0; st < steps; st++) {
      const sp = Math.hypot(cvx, cvy) / 60;
      const n = Math.max(1, Math.ceil(sp / 2.2));
      const dt = (1 / 60) / n;
      for (let i = 0; i < n; i++) {
        x += cvx * dt;
        y += cvy * dt;
        for (const w of walls) {
          const x0 = w.x0 - r, x1 = w.x1 + r, y0 = w.y0 - r, y1 = w.y1 + r;
          if (x < x0 || x > x1 || y < y0 || y > y1) continue;
          const dl = x - x0, dr = x1 - x, dt2 = y - y0, db = y1 - y;
          const m = Math.min(dl, dr, dt2, db);
          let nx = 0, ny = 0;
          if (m === dl) nx = -1; else if (m === dr) nx = 1; else if (m === dt2) ny = -1; else ny = 1;
          x += nx * m; y += ny * m;
          const d = cvx * nx + cvy * ny;
          if (d < 0) { cvx -= 2 * d * nx; cvy -= 2 * d * ny; pts.push([x, y]); }
        }
        if (focusTank) {
          const d = pointToTankDist(x, y, focusTank) - r;
          if (d < minTankDist) minTankDist = d;
        }
      }
    }
    pts.push([x, y]);
    return { pts, minTankDist };
  }

  function pickXRayFocusTank(frame) {
    const alive = (frame?.tanks || []).filter(t => t.alive);
    if (!alive.length) return null;
    if (xrayState.pinnedSeatId) {
      const pinned = alive.find(t => t.seatId === xrayState.pinnedSeatId);
      if (pinned) return pinned;
    }
    let best = alive[0];
    let bestPx = best.minPx ?? 99;
    for (const t of alive) {
      const m = t.minPx ?? 99;
      if (m < bestPx) {
        bestPx = m;
        best = t;
      }
    }
    return best;
  }

  // ────────────────────────── Cyber Theme Tank & Scene ──────────────────────────
  function drawCyberTank(ctx, t, colArr, name, timeSec, isFocused, extraOpt = {}) {
    const [r, g, b] = pctToTuple(colArr);
    const accent = `rgb(${r},${g},${b})`;
    const hull = `rgb(${Math.min(255, Math.round(r * 0.72 + 12))},${Math.min(255, Math.round(g * 0.72 + 12))},${Math.min(255, Math.round(b * 0.72 + 12))})`;
    const dark = `rgb(${Math.round(r * 0.28)},${Math.round(g * 0.28)},${Math.round(b * 0.28)})`;
    const isHighlighted = Boolean(extraOpt.isHighlighted);
    const skinImg = extraOpt.skinUrl ? getSkinImage(extraOpt.skinUrl) : null;

    if (isFocused || isHighlighted) {
      ctx.save();
      ctx.strokeStyle = isHighlighted ? 'rgba(163, 230, 53, 0.95)' : 'rgba(232, 245, 163, 0.92)';
      ctx.lineWidth = isHighlighted ? 2.4 : 1.8;
      ctx.beginPath();
      ctx.arc(t.x, t.y, isHighlighted ? 25 : 23, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    if (t.shield) {
      ctx.save();
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.92)';
      ctx.fillStyle = 'rgba(56, 189, 248, 0.14)';
      ctx.lineWidth = 1.9;
      ctx.beginPath();
      ctx.arc(t.x, t.y, 19.5 + Math.sin(timeSec * 16) * 0.8, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    if (t.danger >= 75) {
      ctx.save();
      ctx.strokeStyle = 'rgba(229, 83, 75, 0.92)';
      ctx.lineWidth = 2;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.arc(t.x, t.y, 20.5 + Math.sin(timeSec * 12) * 1.4, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    ctx.save();
    ctx.translate(t.x, t.y);

    // Ground aura in tank's distinct team hue
    const grad = ctx.createRadialGradient(0, 0, 3, 0, 0, 23);
    grad.addColorStop(0, `rgba(${r},${g},${b},0.36)`);
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(0, 0, 23, 0, Math.PI * 2);
    ctx.fill();

    ctx.rotate(t.a * DEG);

    // Tracks
    ctx.fillStyle = '#141415';
    ctx.strokeStyle = `rgba(${r},${g},${b},0.55)`;
    ctx.lineWidth = 0.95;
    roundRect(ctx, -12.4, -9.8, 23.9, 4.3, 1.6); ctx.fill(); ctx.stroke();
    roundRect(ctx, -12.4, 5.2, 23.9, 4.3, 1.6); ctx.fill(); ctx.stroke();
    ctx.strokeStyle = 'rgba(255,255,255,0.20)';
    ctx.lineWidth = 0.7;
    for (let x = -10.2; x < 11; x += 3.4) {
      ctx.beginPath(); ctx.moveTo(x, -9.3); ctx.lineTo(x, -6.0); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(x, 5.7); ctx.lineTo(x, 9.0); ctx.stroke();
    }

    // Armor hull (underlay shines through seat-color cutout windows when DIY skin is equipped)
    ctx.fillStyle = skinImg ? accent : hull;
    ctx.strokeStyle = accent;
    ctx.lineWidth = 1.6;
    roundRect(ctx, -11.2, -6.4, 21.4, 12.6, 2.6);
    ctx.fill();
    ctx.stroke();

    if (skinImg) {
      ctx.save();
      ctx.imageSmoothingEnabled = false;
      // 64x64 template @ 0.6 world px/pixel => 38.4x38.4 centered at (0,0); 40x32 chassis maps 1:1 to 24x19.2 hitbox
      ctx.drawImage(skinImg, -19.2, -19.2, 38.4, 38.4);
      ctx.restore();
    }

    // Weapon barrel
    const fx = weaponFx(t.weapon, t.frame);
    ctx.fillStyle = '#e6e6e8';
    ctx.strokeStyle = dark;
    if (t.weapon === 'GatlingGun') {
      for (const y of [-2.2, 0, 2.2]) ctx.fillRect(2, y - 0.7, fx - 2, 1.4);
      ctx.fillStyle = '#f0a43a';
      ctx.fillRect(fx - 3.5, -3.2, 2, 6.4);
    } else if (t.weapon === 'Tribullet') {
      for (const a of [-10, 0, 10]) {
        ctx.save(); ctx.rotate(a * DEG); ctx.fillRect(2, -1, fx - 2, 2); ctx.restore();
      }
    } else if (t.weapon === 'FragBomb') {
      ctx.fillRect(2, -2.6, fx - 5, 5.2);
      ctx.fillStyle = '#ee7a73';
      ctx.beginPath(); ctx.arc(fx - 2.5, 0, 3.5, 0, Math.PI * 2); ctx.fill();
    } else if (t.weapon === 'HomingMissile' || t.weapon === 'RCMissile') {
      ctx.fillStyle = '#2a2a2d';
      ctx.fillRect(1, -3.5, 12, 7);
      if (!t.frame) {
        ctx.fillStyle = t.weapon === 'RCMissile' ? '#6fd3e0' : '#f08a3a';
        ctx.beginPath(); ctx.moveTo(12, -2.5); ctx.lineTo(fx, 0); ctx.lineTo(12, 2.5); ctx.closePath(); ctx.fill();
      }
    } else if (t.weapon === 'DeathRay') {
      ctx.fillRect(2, -1.4, fx - 5, 2.8);
      ctx.strokeStyle = '#d07be8';
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(fx + 2.5, 0, 5.5, Math.PI * 0.68, Math.PI * 1.32); ctx.stroke();
    } else if (t.weapon === 'WallBreaker') {
      ctx.fillRect(2, -1.6, fx - 7, 3.2);
      ctx.fillStyle = '#e6e6e8';
      ctx.beginPath(); ctx.moveTo(fx - 7, -3.8); ctx.lineTo(fx + 1, 0); ctx.lineTo(fx - 7, 3.8); ctx.closePath(); ctx.fill();
    } else if (t.weapon === 'Mines') {
      ctx.fillStyle = '#3a3a3d';
      ctx.beginPath(); ctx.arc(-7.2, 0, 3.2, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = '#e5534b';
      ctx.beginPath(); ctx.arc(-7.2, 0, 1.2, 0, Math.PI * 2); ctx.fill();
    } else {
      ctx.fillRect(2, -1.6, fx - 2, 3.2);
    }

    // Turret cap (skip opaque cap center if custom skin paints central emblem, keep subtle ring)
    if (!skinImg) {
      ctx.fillStyle = '#111112';
      ctx.strokeStyle = accent;
      ctx.lineWidth = 1.6;
      ctx.beginPath(); ctx.arc(-1, 0, 5.2, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.fillStyle = accent;
      ctx.beginPath(); ctx.arc(-1, 0, 2.4, 0, Math.PI * 2); ctx.fill();
    }
    ctx.restore();

    // Overhead dark tactical nametag pill + optional multi-segment magazine bar
    const magOn = Boolean(extraOpt.magazineOn);
    ctx.save();
    ctx.translate(t.x, t.y - (magOn ? 25 : 20));
    const tag = t.danger >= 75 ? `${name} · 危${t.danger}%` : name;
    ctx.font = '650 9.5px "Inter", -apple-system, "SF Pro Text", "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
    const tw = ctx.measureText(tag).width;
    const pw = Math.max(magOn ? 46 : 0, tw + 20), ph = 14;
    ctx.fillStyle = 'rgba(20, 20, 21, 0.88)';
    ctx.strokeStyle = t.danger >= 75 ? 'rgba(229, 83, 75, 0.9)' : `rgba(${r},${g},${b},0.85)`;
    ctx.lineWidth = 1.1;
    roundRect(ctx, -pw / 2, -ph / 2, pw, ph, 4);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = accent;
    roundRect(ctx, -pw / 2 + 3.5, -3.2, 6, 6.4, 1.5);
    ctx.fill();
    ctx.fillStyle = '#f2f2f2';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(tag, -pw / 2 + 12.5, 0.5);

    if (magOn) {
      const cap = Math.max(1, Math.min(8, Number(t.capacity) || 6));
      const ammo = Math.max(0, Math.min(cap, Number(t.ammo ?? cap)));
      const reloadPct = Math.max(0, Math.min(100, Number(t.reloadPct ?? 100)));
      const barW = Math.min(54, Math.max(38, pw - 4));
      const barY = ph / 2 + 2.2;
      ctx.fillStyle = 'rgba(12, 14, 18, 0.92)';
      roundRect(ctx, -barW / 2 - 1, barY - 1, barW + 2, 5.8, 2);
      ctx.fill();
      const gap = 1.2;
      const segW = (barW - gap * (cap - 1)) / cap;
      for (let si = 0; si < cap; si++) {
        const sx0 = -barW / 2 + si * (segW + gap);
        if (si < ammo) {
          ctx.fillStyle = cap > 6 ? '#a3e635' : '#34d399';
        } else if (si === ammo && reloadPct < 100) {
          ctx.fillStyle = 'rgba(245, 158, 11, 0.25)';
          ctx.fillRect(sx0, barY, segW, 3.8);
          ctx.fillStyle = '#f59e0b';
          ctx.fillRect(sx0, barY, segW * (reloadPct / 100), 3.8);
          continue;
        } else {
          ctx.fillStyle = 'rgba(255, 255, 255, 0.14)';
        }
        ctx.fillRect(sx0, barY, segW, 3.8);
      }
      if (ammo === 0 && reloadPct < 100) {
        ctx.fillStyle = '#f59e0b';
        ctx.fillRect(-barW / 2, barY + 3.2, barW * (reloadPct / 100), 1.3);
      }
    }
    ctx.restore();
  }

  function renderCyberScene(ctx, canvas, header, frame) {
    const b = frame?.activeBoard || header.board;
    const curCols = frame?.activeCols || header.cols || 9;
    const curRows = frame?.activeRows || header.rows || 9;
    const isOvertime = !!frame?.isOvertime;
    const bw = b.x1 - b.x0;
    const bh = b.y1 - b.y0;
    const cw = canvas.width;
    const ch = canvas.height;
    const pad = 28;
    const scale = Math.min((cw - pad * 2) / bw, (ch - pad * 2) / bh);
    const sx = vfx.shake ? (Math.random() - 0.5) * vfx.shake : 0;
    const sy = vfx.shake ? (Math.random() - 0.5) * vfx.shake : 0;
    const baseOx = (cw - bw * scale) / 2 - b.x0 * scale;
    const baseOy = (ch - bh * scale) / 2 - b.y0 * scale;
    const ox = baseOx + sx;
    const oy = baseOy + sy;

    lastTransform.ox = baseOx;
    lastTransform.oy = baseOy;
    lastTransform.scale = scale;

    const walls = frame?.activeWalls || header.walls || [];
    const wallVer = frame?.wallVer != null ? frame.wallVer : walls.length;
    const xrayOn = xrayState.enabled;

    const cachedStatic = getStaticLayerCanvas(cw, ch, baseOx, baseOy, scale, header, walls, wallVer, xrayOn, b, curCols, curRows, isOvertime);
    if (cachedStatic) {
      if (sx || sy) {
        ctx.fillStyle = isOvertime ? '#0d060e' : (xrayOn ? '#030305' : '#111112');
        ctx.fillRect(0, 0, cw, ch);
      }
      ctx.drawImage(cachedStatic, sx, sy);
    } else {
      drawCyberStaticLayer(ctx, cw, ch, ox, oy, scale, header, walls, xrayOn, b, curCols, curRows, isOvertime);
    }

    ctx.save();
    ctx.translate(ox, oy);
    ctx.scale(scale, scale);

    // Scorch scars
    for (const sc of vfx.scars) {
      ctx.fillStyle = 'rgba(2, 6, 23, 0.72)';
      ctx.beginPath(); ctx.arc(sc.x, sc.y, 12, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = 'rgba(27, 27, 29, 0.35)';
      ctx.beginPath(); ctx.arc(sc.x, sc.y, 18, 0, Math.PI * 2); ctx.fill();
    }

    // WallBreaker aiming beams
    for (const seg of frame?.wbLines || []) {
      if (!seg || seg.length < 4) continue;
      ctx.strokeStyle = 'rgba(74, 168, 216, 0.88)';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(seg[0], seg[1]);
      ctx.lineTo(seg[2], seg[3]);
      ctx.stroke();
    }

    const tSec = frame?.t || 0;

    // Dynamic Shrinking Zone (waiting=0, warning=1, shrinking=2, final=3)
    if (Array.isArray(frame?.zone) && frame.zone[3] >= 1) {
      const [zx, zy, zr, zPhase, tx, ty, tr] = frame.zone;
      ctx.save();
      ctx.beginPath();
      ctx.rect(b.x0, b.y0, bw, bh);
      ctx.arc(zx, zy, Math.max(8, zr), 0, Math.PI * 2, true);
      ctx.fillStyle = zPhase === 3 ? 'rgba(229, 83, 75, 0.13)' : 'rgba(240, 164, 58, 0.09)';
      ctx.fill('evenodd');

      if ((zPhase === 1 || zPhase === 2) && tr > 0) {
        ctx.strokeStyle = 'rgba(251, 191, 36, 0.65)';
        ctx.lineWidth = 1.6;
        ctx.setLineDash([6, 5]);
        ctx.beginPath();
        ctx.arc(tx, ty, tr, 0, Math.PI * 2);
        ctx.stroke();
      }
      if (zPhase >= 2) {
        ctx.setLineDash([]);
        ctx.strokeStyle = zPhase === 3 ? 'rgba(239, 68, 68, 0.82)' : 'rgba(245, 158, 11, 0.82)';
        ctx.lineWidth = 2.1;
        ctx.beginPath();
        ctx.arc(zx, zy, Math.max(8, zr), 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.restore();
    }

    // 3-Second Powerup Drop Preview Ring
    if (Array.isArray(frame?.powerupPreview) && frame.powerupPreview.length >= 3) {
      const [px, py, remSec] = frame.powerupPreview;
      const frac = Math.max(0.05, Math.min(1, 1 - remSec / 3));
      ctx.save();
      ctx.translate(px, py);
      ctx.strokeStyle = 'rgba(245, 158, 11, 0.45)';
      ctx.lineWidth = 1.4;
      ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.arc(0, 0, 16, 0, Math.PI * 2); ctx.stroke();
      ctx.setLineDash([]);
      ctx.strokeStyle = '#fbbf24';
      ctx.lineWidth = 2.2;
      ctx.beginPath(); ctx.arc(0, 0, 16, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * frac); ctx.stroke();
      ctx.fillStyle = '#fde68a';
      ctx.font = '700 8px "Inter", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(`${Number(remSec).toFixed(1)}s`, 0, 0.5);
      ctx.restore();
    }

    // Powerups
    for (const p of frame?.powerups || []) {
      const [px, py, wpn] = p;
      const wm = WEAPON_META[wpn] || { short: wpn, color: '#4aa8d8' };
      const pulse = 1 + 0.07 * Math.sin(tSec * 6);
      ctx.save();
      ctx.translate(px, py);
      ctx.scale(pulse, pulse);
      ctx.globalAlpha = 0.24;
      ctx.fillStyle = wm.color;
      roundRect(ctx, -14, -14, 28, 28, 7); ctx.fill();
      ctx.globalAlpha = 1;
      ctx.fillStyle = '#1b1b1d';
      ctx.strokeStyle = wm.color;
      ctx.lineWidth = 1.6;
      roundRect(ctx, -11, -11, 22, 22, 5); ctx.fill(); ctx.stroke();
      ctx.fillStyle = wm.color;
      ctx.font = '650 7.5px "Inter", -apple-system, "SF Pro Text", "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText((wm.short || wm.label || wpn).slice(0, 2), 0, 0.5);
      ctx.restore();
    }

    // Mines
    for (const m of frame?.mines || []) {
      const [mx, my, armed, , owner] = m;
      const col = owner ? seatColorCss(header, owner) : '#e5534b';
      ctx.save();
      ctx.globalAlpha = armed ? 0.95 : 0.45;
      ctx.fillStyle = '#2a2a2d';
      ctx.strokeStyle = armed ? '#e5534b' : col;
      ctx.lineWidth = 1.4;
      ctx.beginPath(); ctx.arc(mx, my, 7.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.fillStyle = armed && Math.sin(tSec * 8) > 0 ? '#e5534b' : col;
      ctx.beginPath(); ctx.arc(mx, my, 2.4, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    }

    // X-Ray 1.0s bullet trajectory projection
    const rawBullets = frame?.bullets || [];
    const focusTank = xrayOn ? pickXRayFocusTank(frame) : null;
    let xrayThreatCount = 0;
    let xrayMinPx = focusTank ? (focusTank.minPx ?? 99) : 99;
    let xrayClosestBullet = null;

    if (xrayOn && frame?.bulletVels) {
      for (let i = 0; i < rawBullets.length; i++) {
        const bl = rawBullets[i];
        const vel = frame.bulletVels[i];
        if (!vel) continue;
        const [bx, by, br] = bl;
        const [vx, vy] = vel;
        if (Math.hypot(vx, vy) < 10) continue;
        const proj = projectBulletPath(bx, by, vx, vy, Math.max(2.5, br), walls, focusTank, 1.0);
        const curD = focusTank ? pointToTankDist(bx, by, focusTank) - br : 99;
        if (curD < xrayMinPx) {
          xrayMinPx = Math.max(0, curD);
          xrayClosestBullet = [bx, by];
        }
        const isDanger = proj.minTankDist < 18;
        const isMedium = proj.minTankDist < 72;
        if (isMedium) xrayThreatCount++;
        ctx.save();
        ctx.strokeStyle = isDanger
          ? 'rgba(229, 83, 75, 0.86)'
          : isMedium
            ? 'rgba(248, 250, 252, 0.65)'
            : 'rgba(232, 245, 163, 0.32)';
        ctx.lineWidth = isDanger ? 1.5 : 1.0;
        ctx.setLineDash(isDanger ? [] : [4, 3]);
        ctx.beginPath();
        for (let pi = 0; pi < proj.pts.length; pi++) {
          if (pi === 0) ctx.moveTo(proj.pts[pi][0], proj.pts[pi][1]);
          else ctx.lineTo(proj.pts[pi][0], proj.pts[pi][1]);
        }
        ctx.stroke();
        if (isMedium) {
          ctx.setLineDash([]);
          ctx.strokeStyle = isDanger ? 'rgba(229, 83, 75, 0.65)' : 'rgba(248, 250, 252, 0.45)';
          ctx.beginPath();
          ctx.arc(bx, by, 9.5, 0, Math.PI * 2);
          ctx.stroke();
        }
        ctx.restore();
      }
      if (xrayClosestBullet && focusTank) {
        ctx.save();
        ctx.strokeStyle = '#f0a43a';
        ctx.lineWidth = 1;
        ctx.setLineDash([2.5, 2.5]);
        ctx.beginPath();
        ctx.moveTo(focusTank.x, focusTank.y);
        ctx.lineTo(xrayClosestBullet[0], xrayClosestBullet[1]);
        ctx.stroke();
        ctx.restore();
      }
    }

    // Bullet comet trails (skip under extreme bullet storms to keep locked 60fps)
    if (rawBullets.length <= 90) {
      for (const [bKey, pts] of vfx.trails.entries()) {
        if (pts.length < 2) continue;
        const owner = Number(bKey.split(':')[0]);
        const [r, g, bl] = pctToTuple(resolveSeatTuple(header, owner));
        for (let i = 1; i < pts.length; i++) {
          ctx.strokeStyle = `rgba(${r},${g},${bl},${(i / pts.length) * 0.55})`;
          ctx.lineWidth = 2.2 * (i / pts.length);
          ctx.beginPath();
          ctx.moveTo(pts[i - 1].x, pts[i - 1].y);
          ctx.lineTo(pts[i].x, pts[i].y);
          ctx.stroke();
        }
      }
    }

    // Bullets (offscreen glow sprites with saturated distinct owner color)
    for (const bl of rawBullets) {
      const [bx, by, br, kindCode, owner] = bl;
      const rgb = pctToTuple(resolveSeatTuple(header, owner));
      const isFrag = kindCode === 2;
      const sprite = getBulletSprite(rgb, br, isFrag);
      if (sprite) {
        ctx.drawImage(sprite.canvas, bx - sprite.half, by - sprite.half, sprite.drawSize, sprite.drawSize);
      } else {
        const col = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
        const coreR = Math.max(2.6, br);
        ctx.fillStyle = col;
        ctx.globalAlpha = 0.28;
        ctx.beginPath(); ctx.arc(bx, by, coreR + 2.8, 0, Math.PI * 2); ctx.fill();
        ctx.globalAlpha = 1;
        ctx.fillStyle = col;
        ctx.beginPath(); ctx.arc(bx, by, coreR, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.beginPath(); ctx.arc(bx, by, coreR * 0.45, 0, Math.PI * 2); ctx.fill();
      }
    }

    // Frags
    for (const fg of frame?.frags || []) {
      const [fx, fy, fa] = fg;
      ctx.fillStyle = `rgba(251, 146, 60, ${Math.max(0.15, fa)})`;
      ctx.beginPath(); ctx.arc(fx, fy, 2.3, 0, Math.PI * 2); ctx.fill();
    }

    // Missiles
    for (const ms of frame?.missiles || []) {
      const [mx, my, ma, mk, owner] = ms;
      const col = mk === 2 && owner ? seatColorCss(header, owner, 1.1) : '#f08a3a';
      ctx.save();
      ctx.translate(mx, my);
      ctx.rotate(ma * DEG);
      ctx.fillStyle = col;
      ctx.globalAlpha = 0.32;
      ctx.beginPath(); ctx.moveTo(10.5, 0); ctx.lineTo(-8, -5.2); ctx.lineTo(-5, 0); ctx.lineTo(-8, 5.2); ctx.closePath(); ctx.fill();
      ctx.globalAlpha = 1;
      ctx.beginPath(); ctx.moveTo(8, 0); ctx.lineTo(-6, -3.5); ctx.lineTo(-4, 0); ctx.lineTo(-6, 3.5); ctx.closePath(); ctx.fill();
      ctx.restore();
    }

    // Death rays
    for (const ry of frame?.rays || []) {
      const [rx, ry0, ra, rw] = ry;
      ctx.save();
      ctx.translate(rx, ry0);
      ctx.rotate(ra * DEG);
      ctx.fillStyle = 'rgba(232, 121, 249, 0.25)';
      ctx.fillRect(0, -7, rw, 14);
      ctx.fillStyle = 'rgba(232, 121, 249, 0.85)';
      ctx.fillRect(0, -3.6, rw, 7.2);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, -1.4, rw, 2.8);
      ctx.restore();
    }

    // Tanks
    const nameMap = Object.fromEntries((header.players || []).map(p => [p.seatId, p.tankName]));
    const skinMap = Object.fromEntries((header.players || []).map(p => [p.seatId, p.skinUrl || null]));
    const magMode = Boolean(header.magazineOn);
    for (const t of frame?.tanks || []) {
      if (!t.alive) continue;
      const colArr = resolveSeatTuple(header, t.seatId);
      const isFocused = Boolean(xrayOn && focusTank && focusTank.seatId === t.seatId);
      const isHighlighted = Boolean(xrayState.highlightSeatId && xrayState.highlightSeatId === t.seatId);
      drawCyberTank(ctx, t, colArr, nameMap[t.seatId] || `#${t.seatId}`, tSec, isFocused, {
        skinUrl: skinMap[t.seatId],
        magazineOn: magMode,
        isHighlighted,
      });
    }

    // Sparks & shockwave rings
    for (const sp of vfx.sparks) {
      ctx.save();
      ctx.fillStyle = sp.color;
      ctx.globalAlpha = Math.max(0, 1 - sp.t / sp.life);
      ctx.fillRect(sp.x - 1.5, sp.y - 1.5, 3, 3);
      ctx.restore();
    }
    for (const rg of vfx.rings) {
      const a = Math.max(0, 1 - rg.t / rg.life);
      ctx.save();
      ctx.strokeStyle = rg.color;
      ctx.globalAlpha = a * 0.85;
      ctx.lineWidth = 2.4 * a;
      ctx.beginPath(); ctx.arc(rg.x, rg.y, rg.r, 0, Math.PI * 2); ctx.stroke();
      ctx.restore();
    }
    for (const db of frame?.debris || []) {
      const [dx, dy, prog] = db;
      ctx.save();
      ctx.strokeStyle = `rgba(240, 164, 58, ${Math.max(0, 1 - prog)})`;
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(dx, dy, 8 + prog * 34, 0, Math.PI * 2); ctx.stroke();
      ctx.restore();
    }

    ctx.restore();

    // Update off-canvas X-Ray HUD telemetry summary (rendered outside canvas so zero battlefield is covered)
    if (xrayOn && focusTank) {
      lastXRaySummary = {
        enabled: true,
        seatId: focusTank.seatId,
        tankName: nameMap[focusTank.seatId] || `#${focusTank.seatId}`,
        colorCss: seatColorCss(header, focusTank.seatId, 1.0),
        pinned: xrayState.pinnedSeatId === focusTank.seatId,
        threatCount: xrayThreatCount,
        minPx: xrayMinPx,
        maneuver: decodeManeuver(focusTank.keys || 0),
      };
    } else {
      lastXRaySummary = { enabled: !!xrayOn };
    }
  }

  function renderArenaCanvas(canvas, header, frame, dtReal = 1 / 60) {
    if (!canvas || !header || !header.board) return;
    const b = frame?.activeBoard || header.board;
    ensureHiDpiCanvas(canvas, b.x1 - b.x0, b.y1 - b.y0);
    if (dtReal !== 0) stepEffects(header, frame, dtReal);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    renderCyberScene(ctx, canvas, header, frame);
  }

  // Map a pointer position on the canvas to arena (world) coordinates, using the last render transform.
  function clientToWorld(canvas, clientX, clientY) {
    if (!canvas || typeof canvas.getBoundingClientRect !== 'function') return null;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const cx = ((clientX - rect.left) / rect.width) * canvas.width;
    const cy = ((clientY - rect.top) / rect.height) * canvas.height;
    const sc = Math.max(0.01, lastTransform.scale);
    return { x: (cx - lastTransform.ox) / sc, y: (cy - lastTransform.oy) / sc };
  }

  function setXRay(flag) {
    xrayState.enabled = !!flag;
    if (!xrayState.enabled) {
      xrayState.pinnedSeatId = 0;
      lastXRaySummary = { enabled: false };
    } else {
      lastXRaySummary = { enabled: true };
    }
  }

  function getXRay() {
    return xrayState.enabled;
  }

  function getXRaySummary() {
    return lastXRaySummary;
  }

  function pinXRayAtCanvas(canvas, header, frame, clientX, clientY) {
    if (!canvas || !frame || !xrayState.enabled || typeof canvas.getBoundingClientRect !== 'function') return 0;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return 0;
    const cx = ((clientX - rect.left) / rect.width) * canvas.width;
    const cy = ((clientY - rect.top) / rect.height) * canvas.height;
    const wx = (cx - lastTransform.ox) / Math.max(0.01, lastTransform.scale);
    const wy = (cy - lastTransform.oy) / Math.max(0.01, lastTransform.scale);

    let bestSeat = 0;
    let bestD = 36;
    for (const t of frame.tanks || []) {
      if (!t.alive) continue;
      const d = Math.hypot(t.x - wx, t.y - wy);
      if (d < bestD) {
        bestD = d;
        bestSeat = t.seatId;
      }
    }
    if (bestSeat) {
      xrayState.pinnedSeatId = xrayState.pinnedSeatId === bestSeat ? 0 : bestSeat;
    } else {
      xrayState.pinnedSeatId = 0;
    }
    return xrayState.pinnedSeatId;
  }

  function setHighlightSeat(seatId) {
    const id = Number(seatId) || 0;
    xrayState.highlightSeatId = xrayState.highlightSeatId === id ? 0 : id;
    return xrayState.highlightSeatId;
  }

  function getHighlightSeat() {
    return xrayState.highlightSeatId;
  }

  window.ArenaAudio = ArenaAudio;
  window.ArenaRenderer = {
    render: renderArenaCanvas,
    resetEffects,
    spawnBurst,
    seatColorCss,
    setXRay,
    getXRay,
    getXRaySummary,
    pinXRayAtCanvas,
    setHighlightSeat,
    getHighlightSeat,
    clientToWorld,
    decodeManeuver,
    WEAPON_META,
  };
  window.renderArenaCanvas = renderArenaCanvas;
})();
