(function () {
  'use strict';

  const FALLBACK_WEAPON_META = {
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

  function getWeaponMeta() {
    return (typeof window !== 'undefined' && window.ArenaRenderer?.WEAPON_META) || FALLBACK_WEAPON_META;
  }

  function seatColorCss(header, seatId) {
    if (typeof window !== 'undefined' && window.ArenaRenderer?.seatColorCss) {
      return window.ArenaRenderer.seatColorCss(header, seatId, 1.0);
    }
    const col = header?.rosterColors?.[seatId] || [60, 75, 95];
    return `rgb(${Math.round(col[0] * 2.55)},${Math.round(col[1] * 2.55)},${Math.round(col[2] * 2.55)})`;
  }

  function decodeManeuver(keys) {
    if (typeof window !== 'undefined' && window.ArenaRenderer?.decodeManeuver) {
      return window.ArenaRenderer.decodeManeuver(keys);
    }
    const k = keys | 0;
    const p = [];
    if (k & 1) p.push('前进');
    if (k & 2) p.push('后退');
    if (k & 4) p.push('左转');
    if (k & 8) p.push('右转');
    if (k & 16) p.push('开火');
    return p.length ? p.join('+') : '原地停顿';
  }

  function unpackPackFrame(pack, idx, cacheArr = null) {
    if (!pack || !pack.frames) return null;
    if (idx < 0 || idx >= pack.frames.length) return null;
    if (cacheArr && cacheArr[idx]) return cacheArr[idx];
    const raw = pack.frames[idx];
    if (!Array.isArray(raw)) {
      if (cacheArr) cacheArr[idx] = raw;
      return raw;
    }
    const weapons = pack.weapons || [];
    const seats = pack.seats || [];
    const tanks = (raw[1] || []).map((t, i) => ({
      seatId: seats[i],
      x: t[0],
      y: t[1],
      a: t[2],
      alive: t[3],
      weapon: weapons[t[4]] || 'Default',
      danger: t[5] || 0,
      kills: t[6] || 0,
      frame: t[7] || 0,
      keys: t[8] || 0,
      speed: t[9] || 0,
      minPx: t[10] ?? 99,
      ammo: t[11] ?? 6,
      capacity: t[12] ?? 6,
      reloadPct: t[13] ?? 100,
      shield: t[14] || 0,
    }));
    const powerups = (raw[5] || []).map(p => [p[0], p[1], weapons[p[2]] || 'Default', p[3] || 0]);
    const obj = {
      t: raw[0],
      tanks,
      bullets: raw[2] || [],
      missiles: raw[3] || [],
      mines: raw[4] || [],
      powerups,
      frags: raw[6] || [],
      rays: raw[7] || [],
      debris: raw[8] || [],
      wbLines: raw[9] || [],
      powerupPreview: Array.isArray(raw[10]) && raw[10].length === 3 ? raw[10] : (Array.isArray(raw[11]) && raw[11].length === 3 ? raw[11] : null),
    };
    if (cacheArr) cacheArr[idx] = obj;
    return obj;
  }

  function lerpAngleDeg(a, b, t) {
    const d = (((b - a) % 360) + 540) % 360 - 180;
    return a + d * t;
  }

  function interpolatePackFrame(f0, f1, alpha, fallbackFps = 30, includeVels = false) {
    if (!f1 || alpha <= 0.001) return f0;
    if (!f0 || alpha >= 0.999) return f1;
    const tanks = f0.tanks.map((t0, i) => {
      const t1 = f1.tanks[i];
      if (!t1 || !t0.alive || !t1.alive) return alpha < 0.5 ? t0 : (t1 || t0);
      return {
        seatId: t0.seatId,
        x: t0.x + (t1.x - t0.x) * alpha,
        y: t0.y + (t1.y - t0.y) * alpha,
        a: lerpAngleDeg(t0.a, t1.a, alpha),
        alive: t1.alive,
        weapon: t1.weapon,
        danger: Math.round(t0.danger + (t1.danger - t0.danger) * alpha),
        kills: t1.kills,
        frame: t1.frame,
        keys: t1.keys,
        speed: t1.speed,
        minPx: Number(((t0.minPx ?? 99) + ((t1.minPx ?? 99) - (t0.minPx ?? 99)) * alpha).toFixed(1)),
        ammo: t1.ammo ?? 6,
        capacity: t1.capacity ?? 6,
        reloadPct: t1.reloadPct ?? 100,
        shield: t1.shield || 0,
      };
    });

    const b0 = f0.bullets || [];
    const b1 = f1.bullets || [];
    const bullets = b0.length === b1.length
      ? b0.map((a, i) => {
          const b = b1[i];
          if (!b || a[3] !== b[3] || a[4] !== b[4] || Math.hypot(b[0] - a[0], b[1] - a[1]) > 24) return b || a;
          return [a[0] + (b[0] - a[0]) * alpha, a[1] + (b[1] - a[1]) * alpha, b[2], b[3], b[4], b[5] || 0];
        })
      : (alpha < 0.5 ? b0 : b1);

    const m0 = f0.missiles || [];
    const m1 = f1.missiles || [];
    const missiles = m0.length === m1.length
      ? m0.map((a, i) => {
          const b = m1[i];
          if (!b || a[3] !== b[3] || Math.hypot(b[0] - a[0], b[1] - a[1]) > 24) return b || a;
          return [a[0] + (b[0] - a[0]) * alpha, a[1] + (b[1] - a[1]) * alpha, lerpAngleDeg(a[2], b[2], alpha), b[3], b[4]];
        })
      : (alpha < 0.5 ? m0 : m1);

    const src = alpha < 0.5 ? f0 : f1;
    const out = {
      t: f0.t + (f1.t - f0.t) * alpha,
      tanks,
      bullets,
      missiles,
      mines: src.mines,
      powerups: src.powerups,
      frags: src.frags,
      rays: src.rays,
      debris: src.debris,
      wbLines: src.wbLines || [],
      powerupPreview: src.powerupPreview || null,
    };
    if (includeVels && b0.length && b0.length === b1.length) {
      const dt = Math.max(1 / 120, (f1.t - f0.t) || (1 / (fallbackFps || 30)));
      out.bulletVels = b0.map((a, i) => {
        const b = b1[i];
        if (!b || a[3] !== b[3] || a[4] !== b[4]) return null;
        return [(b[0] - a[0]) / dt, (b[1] - a[1]) / dt];
      });
    }
    return out;
  }

  function formatFeedEvent(ev, header) {
    const pMap = Object.fromEntries((header?.players || []).map(p => [p.seatId, p.tankName]));
    const wMeta = getWeaponMeta();
    const nameOf = sid => pMap[sid] || `#${sid}`;
    const tStr = Number(ev.t || 0).toFixed(1);

    if (ev.type === 'pickup') {
      const wInfo = wMeta[ev.weapon] || { label: ev.weapon, color: '#4aa8d8' };
      const text = `${nameOf(ev.seatId)} 拾取【${wInfo.label}】`;
      return { t: ev.t, tStr, kind: 'pickup', css: 'feed-pickup', color: wInfo.color, text, highlight: `${nameOf(ev.seatId)} 夺得【${wInfo.label}】` };
    }
    if (ev.type === 'graze') {
      const text = `${nameOf(ev.seatId)} 极限擦弹 ${ev.minPx}px`;
      return { t: ev.t, tStr, kind: 'graze', css: 'feed-graze', color: '#f0a43a', text, highlight: text };
    }
    if (ev.type === 'clutch') {
      const s1 = nameOf(ev.survivors?.[0]);
      const s2 = nameOf(ev.survivors?.[1]);
      const text = `决胜残局 1v1：${s1} vs ${s2}`;
      return { t: ev.t, tStr, kind: 'clutch', css: 'feed-clutch', color: '#f08a3a', text, highlight: text };
    }
    if (ev.type === 'wallbreak') {
      const text = `${nameOf(ev.seatId)} 破墙开通新通道`;
      return { t: ev.t, tStr, kind: 'wallbreak', css: 'feed-wallbreak', color: '#4aa8d8', text, highlight: '' };
    }
    if (ev.type === 'overtime') {
      const text = `拖入平局，剩余 ${ev.survivors?.length || 2} 辆坦克进入 ${ev.cols}×${ev.rows} 高爆缩圈加时赛`;
      return { t: ev.t, tStr, kind: 'overtime', css: 'feed-overtime', color: '#e5534b', text, highlight: text };
    }

    const vName = nameOf(ev.victim);
    const kName = ev.killer ? nameOf(ev.killer) : '';
    const text = ev.self
      ? `${vName} ${ev.how || '意外自毁'}`
      : `${kName} 击败 ${vName}（${ev.how}）`;
    return {
      t: ev.t,
      tStr,
      kind: ev.self ? 'suicide' : 'kill',
      css: ev.self ? 'feed-suicide' : 'feed-kill',
      color: ev.self ? '#e5534b' : '#e0679a',
      text,
      highlight: text,
    };
  }

  function computeLiveStandings(header, frame, killFeedSoFar, baseScoreMap = {}, sortMode = 'total') {
    const players = header?.players || [];
    const n = players.length;
    if (!n) return [];
    const roundWeight = Number(header.roundWeight) || 1.0;
    const tanksBySeat = new Map((frame?.tanks || []).map(x => [x.seatId, x]));
    const aliveCount = (frame?.tanks || []).filter(x => x.alive).length;
    const baseMaxSec = Number(header.maxGameSec) || 120;
    const effectiveMaxSec = header.overtime
      ? (Number(header.overtime.startSec || baseMaxSec) + Number(header.overtime.maxSec || 45))
      : baseMaxSec;
    const timedOut = Boolean((frame?.t || 0) >= effectiveMaxSec - 0.05 && aliveCount > 1);
    const endedDur = aliveCount <= 1 && header.durationSec && (frame?.t || 0) >= header.durationSec
      ? header.durationSec
      : (frame?.t || 0);
    const dur = Math.max(0.1, endedDur);

    const deathMap = new Map();
    const suicideMap = new Map();
    const killMap = new Map();
    for (const ev of killFeedSoFar || []) {
      if (!deathMap.has(ev.victim)) deathMap.set(ev.victim, ev);
      if (ev.self) suicideMap.set(ev.victim, (suicideMap.get(ev.victim) || 0) + 1);
      else if (ev.killer) killMap.set(ev.killer, (killMap.get(ev.killer) || 0) + 1);
    }

    const rawList = players.map(p => {
      const t = tanksBySeat.get(p.seatId);
      const alive = t ? !!t.alive : false;
      const deathEv = deathMap.get(p.seatId) || null;
      const kills = Math.max(t ? (t.kills || 0) : 0, killMap.get(p.seatId) || 0);
      const suicides = suicideMap.get(p.seatId) || 0;
      const survivalSec = alive ? dur : (deathEv ? Math.min(dur, deathEv.t) : dur);
      return {
        seatId: p.seatId,
        tankName: p.tankName,
        alive,
        kills,
        suicides,
        survivalSec,
        deathEv,
        tank: t,
      };
    });

    const ordered = [...rawList].sort((a, b) => {
      if (a.alive !== b.alive) return a.alive ? -1 : 1;
      if (Math.abs(b.survivalSec - a.survivalSec) > 0.02) return b.survivalSec - a.survivalSec;
      return b.kills - a.kills;
    });

    const rankMap = new Map();
    let idx = 0;
    while (idx < ordered.length) {
      let end = idx + 1;
      while (
        end < ordered.length &&
        ordered[end].alive === ordered[idx].alive &&
        (ordered[idx].alive || Math.abs(ordered[end].survivalSec - ordered[idx].survivalSec) <= 0.02)
      ) {
        end++;
      }
      const avgRank = (idx + 1 + end) / 2;
      for (let k = idx; k < end; k++) rankMap.set(ordered[k].seatId, avgRank);
      idx = end;
    }

    const out = rawList.map(r => {
      const rank = rankMap.get(r.seatId) || n;
      const killPts = r.kills * 3.0;
      const rawRankPts = n > 1 ? 4.0 * Math.pow((n - rank) / (n - 1), 1.5) : 4.0;
      const rankPts = timedOut && r.alive ? rawRankPts * 0.5 : rawRankPts;
      const survPts = 2.0 * Math.max(0, Math.min(1, r.survivalSec / dur));
      const deathPen = r.alive ? 0.0 : -1.0;
      const suicidePen = r.suicides * -1.5;
      const gameScore = Number(((killPts + rankPts + survPts + deathPen + suicidePen) * roundWeight).toFixed(2));
      const hasPrior = header.priorScores && Object.prototype.hasOwnProperty.call(header.priorScores, r.seatId);
      const priorScore = hasPrior ? Number(header.priorScores[r.seatId]) : Number(baseScoreMap[r.seatId] || 0);
      const totalScore = Number((priorScore + gameScore).toFixed(2));
      return {
        ...r,
        liveRank: rank,
        gameScore,
        totalScore,
      };
    });

    out.sort((a, b) => {
      if (sortMode === 'game') {
        if (Math.abs(b.gameScore - a.gameScore) > 0.001) return b.gameScore - a.gameScore;
      } else {
        if (Math.abs(b.totalScore - a.totalScore) > 0.001) return b.totalScore - a.totalScore;
        if (Math.abs(b.gameScore - a.gameScore) > 0.001) return b.gameScore - a.gameScore;
      }
      if (a.alive !== b.alive) return a.alive ? -1 : 1;
      if (b.kills !== a.kills) return b.kills - a.kills;
      return a.seatId - b.seatId;
    });
    return out;
  }

  function pickSupportedVideoMime() {
    if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
      return null;
    }
    const candidates = [
      { mimeType: 'video/mp4;codecs=avc1.42E01E,mp4a.40.2', ext: 'mp4' },
      { mimeType: 'video/mp4;codecs=avc1,mp4a.40.2', ext: 'mp4' },
      { mimeType: 'video/mp4', ext: 'mp4' },
      { mimeType: 'video/webm;codecs=vp9,opus', ext: 'webm' },
      { mimeType: 'video/webm;codecs=vp8,opus', ext: 'webm' },
      { mimeType: 'video/webm;codecs=vp9', ext: 'webm' },
      { mimeType: 'video/webm', ext: 'webm' },
    ];
    for (const c of candidates) {
      try {
        if (MediaRecorder.isTypeSupported(c.mimeType)) return c;
      } catch (_) {}
    }
    return null;
  }

  function roundBox(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function clipText(ctx, text, maxW) {
    const str = String(text ?? '');
    if (ctx.measureText(str).width <= maxW) return str;
    let out = str;
    while (out.length > 1 && ctx.measureText(out + '…').width > maxW) {
      out = out.slice(0, -1);
    }
    return out + '…';
  }

  // Video palette — mirrors the site's graphite / lime tokens (styles.css :root)
  const VC = {
    page: '#0e0e0f', rail: '#161617', panel: '#1b1b1d', card: '#232325', chip: '#2a2a2d', inset: '#141415',
    line: 'rgba(255, 255, 255, 0.07)', text1: '#f2f2f2', text2: '#a1a1a6', text3: '#85858b',
    accent: '#e8f5a3', accentInk: '#141410', orange: '#f0a43a', red: '#e5534b', blue: '#4aa8d8',
    font: '"Inter", -apple-system, "SF Pro Text", "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
  };

  function drawCompositeVideoFrame(outCtx, gameCanvas, snap) {
    const W = 1280;
    const H = 720;
    const header = snap.header || {};
    const frame = snap.frame || { t: 0, tanks: [] };
    const ranked = snap.ranked || [];
    const feed = snap.feed || [];
    const dur = Number(header.durationSec || snap.durationSec || 0).toFixed(1);
    const curT = Number(frame.t || 0).toFixed(1);

    outCtx.fillStyle = VC.page;
    outCtx.fillRect(0, 0, W, H);

    // Top Header Bar (1280 x 50)
    outCtx.fillStyle = VC.rail;
    outCtx.fillRect(0, 0, W, 50);
    outCtx.fillStyle = VC.line;
    outCtx.fillRect(0, 50, W, 1);

    outCtx.fillStyle = VC.accent;
    outCtx.beginPath(); outCtx.arc(26, 25, 5, 0, Math.PI * 2); outCtx.fill();
    outCtx.fillStyle = VC.text1;
    outCtx.font = `650 17px ${VC.font}`;
    outCtx.textAlign = 'left';
    outCtx.textBaseline = 'middle';
    const roomPart = snap.roomCode ? ` · 房间 ${snap.roomCode}` : '';
    outCtx.fillText(`AI 对抗竞技场${roomPart} · 第 ${header.roundNo || 1} 轮 第 ${header.gameNo || 1} 局`, 40, 25);

    outCtx.fillStyle = VC.text2;
    outCtx.font = `600 14px ${VC.font}`;
    outCtx.textAlign = 'right';
    const otFlag = frame?.isOvertime ? '加时 ' : '';
    const dCols = frame?.activeCols || header.cols || 9;
    const dRows = frame?.activeRows || header.rows || 9;
    outCtx.fillText(`${otFlag}Seed #${header.seed || 0} · ${dCols}×${dRows} · ${curT}s / ${dur}s`, W - 18, 25);

    // Left Arena Canvas (740 x 656)
    outCtx.save();
    outCtx.fillStyle = VC.inset;
    outCtx.strokeStyle = VC.line;
    outCtx.lineWidth = 1;
    roundBox(outCtx, 12, 58, 740, 656, 16);
    outCtx.fill();
    outCtx.stroke();
    outCtx.clip();
    if (gameCanvas) {
      outCtx.drawImage(gameCanvas, 12, 58, 740, 656);
    }

    // Highlight Toast / Winner Banner inside arena area
    if (snap.winnerBanner) {
      outCtx.fillStyle = 'rgba(62, 45, 22, 0.95)';
      roundBox(outCtx, 102, 636, 560, 48, 14);
      outCtx.fill();
      outCtx.fillStyle = '#f6d7a6';
      outCtx.font = `650 16px ${VC.font}`;
      outCtx.textAlign = 'center';
      outCtx.fillText(clipText(outCtx, snap.winnerBanner, 530), 382, 660);
    } else if (snap.highlightText) {
      outCtx.fillStyle = 'rgba(27, 27, 29, 0.94)';
      outCtx.strokeStyle = snap.highlightColor || VC.orange;
      outCtx.lineWidth = 1.2;
      roundBox(outCtx, 142, 650, 480, 38, 12);
      outCtx.fill();
      outCtx.stroke();
      outCtx.fillStyle = VC.text1;
      outCtx.font = `600 14px ${VC.font}`;
      outCtx.textAlign = 'center';
      outCtx.fillText(clipText(outCtx, snap.highlightText, 452), 382, 669);
    }
    outCtx.restore();

    // Right Top Card: Ranked Leaderboard + Telemetry (504 x 388)
    const rx = 764;
    const rw = 504;
    outCtx.fillStyle = VC.panel;
    outCtx.strokeStyle = VC.line;
    outCtx.lineWidth = 1;
    roundBox(outCtx, rx, 58, rw, 388, 16);
    outCtx.fill();
    outCtx.stroke();

    outCtx.fillStyle = VC.text1;
    outCtx.font = `600 14px ${VC.font}`;
    outCtx.textAlign = 'left';
    outCtx.fillText('实时排行与动作遥测', rx + 14, 78);
    outCtx.fillStyle = VC.text2;
    outCtx.font = `500 11.5px ${VC.font}`;
    outCtx.textAlign = 'right';
    outCtx.fillText(snap.sortMode === 'game' ? '按本局分排序' : '按总积分排序', rx + rw - 14, 78);

    const wMeta = getWeaponMeta();
    const maxRows = Math.min(10, ranked.length);
    const rowH = maxRows > 8 ? 33 : 38;
    for (let i = 0; i < maxRows; i++) {
      const r = ranked[i];
      const ry = 94 + i * rowH;
      const alive = r.alive;
      outCtx.fillStyle = alive ? VC.card : 'rgba(35, 35, 37, 0.55)';
      roundBox(outCtx, rx + 10, ry, rw - 20, rowH - 4, 10);
      outCtx.fill();

      // Rank badge
      outCtx.fillStyle = i === 0 ? VC.accent : (i === 1 ? '#d9d9db' : (i === 2 ? 'rgba(240,164,58,0.22)' : VC.chip));
      roundBox(outCtx, rx + 16, ry + 5, 28, 17, 5);
      outCtx.fill();
      outCtx.fillStyle = i === 0 ? VC.accentInk : (i === 1 ? '#111111' : (i === 2 ? VC.orange : VC.text2));
      outCtx.font = `700 11px ${VC.font}`;
      outCtx.textAlign = 'center';
      outCtx.fillText(`#${i + 1}`, rx + 30, ry + 13.5);

      // Color swatch
      outCtx.fillStyle = seatColorCss(header, r.seatId);
      roundBox(outCtx, rx + 49, ry + 8, 10, 10, 2);
      outCtx.fill();

      // Tank name
      outCtx.fillStyle = alive ? VC.text1 : VC.text3;
      outCtx.font = `600 12px ${VC.font}`;
      outCtx.textAlign = 'left';
      outCtx.fillText(clipText(outCtx, r.tankName || `#${r.seatId}`, 115), rx + 65, ry + 13.5);

      // Weapon badge
      const t = r.tank;
      const wKey = alive && t ? (t.weapon || 'Default') : 'DEAD';
      const wInfo = wKey === 'DEAD' ? { short: '阵亡', color: '#ee7a73' } : (wMeta[wKey] || { short: wKey, color: VC.text2 });
      outCtx.fillStyle = wInfo.color;
      outCtx.font = `600 10.5px ${VC.font}`;
      outCtx.fillText(`[${wInfo.short}]`, rx + 186, ry + 13.5);

      // Score + kills/action on right
      const gSign = r.gameScore >= 0 ? '+' : '';
      outCtx.fillStyle = VC.text1;
      outCtx.font = `650 11.5px ${VC.font}`;
      outCtx.textAlign = 'right';
      outCtx.fillText(`总${r.totalScore} · 局${gSign}${r.gameScore}`, rx + rw - 18, ry + 12.5);

      if (alive) {
        const danger = t ? Math.round(t.danger || 0) : 0;
        const keys = t ? (t.keys | 0) : 0;
        const glyphs = ['↑', '↓', '←', '→', '●'];
        const bits = [1, 2, 4, 8, 16];
        let gx = rx + 245;
        outCtx.font = `700 10px ${VC.font}`;
        outCtx.textAlign = 'left';
        for (let b = 0; b < 5; b++) {
          const on = (keys & bits[b]) !== 0;
          outCtx.fillStyle = on ? (b === 4 ? VC.red : VC.blue) : '#3a3a3d';
          outCtx.fillText(glyphs[b], gx, ry + 26);
          gx += 12;
        }
        outCtx.fillStyle = VC.text2;
        outCtx.font = `500 10.5px ${VC.font}`;
        outCtx.fillText(`${r.kills}杀 危${danger}% ${clipText(outCtx, decodeManeuver(keys), 90)}`, rx + 312, ry + 26);
      } else {
        const deathTime = r.deathEv ? `@${Number(r.deathEv.t).toFixed(1)}s` : '';
        const deathHow = r.deathEv ? (r.deathEv.how || '阵亡') : '阵亡';
        outCtx.fillStyle = '#ee7a73';
        outCtx.font = `500 10.5px ${VC.font}`;
        outCtx.textAlign = 'right';
        outCtx.fillText(clipText(outCtx, ['阵亡', deathTime, deathHow !== '阵亡' ? deathHow : ''].filter(Boolean).join(' '), 210), rx + rw - 18, ry + 26);
      }
    }

    // Right Bottom Card: Kill & Pickup Event Feed (504 x 238)
    const fy = 454;
    const fh = 236;
    outCtx.fillStyle = VC.panel;
    outCtx.strokeStyle = VC.line;
    outCtx.lineWidth = 1;
    roundBox(outCtx, rx, fy, rw, fh, 16);
    outCtx.fill();
    outCtx.stroke();

    outCtx.fillStyle = VC.text1;
    outCtx.font = `600 14px ${VC.font}`;
    outCtx.textAlign = 'left';
    outCtx.fillText('实时战况播报', rx + 14, fy + 20);

    const recent = feed.slice(-7).reverse();
    for (let i = 0; i < recent.length; i++) {
      const ev = recent[i];
      const ey = fy + 38 + i * 27;
      outCtx.fillStyle = VC.card;
      roundBox(outCtx, rx + 12, ey, rw - 24, 23, 8);
      outCtx.fill();
      outCtx.fillStyle = ev.color || '#e0679a';
      roundBox(outCtx, rx + 17, ey + 5, 3, 13, 1.5);
      outCtx.fill();
      outCtx.fillStyle = VC.text1;
      outCtx.font = `500 11.5px ${VC.font}`;
      outCtx.textAlign = 'left';
      outCtx.fillText(clipText(outCtx, `[${ev.tStr}s] ${ev.text}`, rw - 50), rx + 27, ey + 11.5);
    }

    // Section 7(b) attribution bar under right panel
    outCtx.fillStyle = VC.text3;
    outCtx.font = `500 10.5px ${VC.font}`;
    outCtx.textAlign = 'center';
    outCtx.fillText('Original Project: LLM Tank Arena · Original Author: ch126 · Douyin: 20989472016 · GPL-3.0', rx + rw / 2, 704);
  }

  function exportGameVideo(pack, opts = {}) {
    let cancelled = false;
    let rafId = null;
    let recorder = null;
    let outStream = null;
    let audioCap = null;

    const cancel = () => {
      cancelled = true;
      if (rafId != null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (recorder && recorder.state !== 'inactive') {
        try { recorder.stop(); } catch (_) {}
      }
      if (outStream) {
        outStream.getTracks().forEach(t => { try { t.stop(); } catch (_) {} });
      }
      window.ArenaAudio?.stopCapture?.();
    };

    const promise = (async () => {
      if (!pack || !pack.header || !pack.frames?.length) {
        throw new Error('缺少可录制的回放帧数据');
      }
      const picked = pickSupportedVideoMime();
      if (!picked) {
        throw new Error('当前浏览器不支持原生 MediaRecorder 视频录制，建议改用 Chrome/Edge 或下载 .html 离线回放页');
      }

      const outCanvas = document.createElement('canvas');
      outCanvas.width = 1280;
      outCanvas.height = 720;
      const outCtx = outCanvas.getContext('2d');

      const gameCanvas = document.createElement('canvas');
      gameCanvas.width = 740;
      gameCanvas.height = 656;
      gameCanvas._fixedSize = true;

      if (typeof outCanvas.captureStream !== 'function') {
        throw new Error('当前浏览器不支持 canvas.captureStream() 视频录制');
      }

      const canvasStream = outCanvas.captureStream(60);
      audioCap = window.ArenaAudio?.startCapture ? window.ArenaAudio.startCapture() : null;
      const tracks = [...canvasStream.getVideoTracks()];
      if (audioCap?.stream) {
        tracks.push(...audioCap.stream.getAudioTracks());
      }
      outStream = new MediaStream(tracks);

      try {
        recorder = new MediaRecorder(outStream, {
          mimeType: picked.mimeType,
          videoBitsPerSecond: 3200000,
        });
      } catch (_) {
        // Fallback to video-only MediaRecorder if browser rejects audio+video mime combination
        outStream = new MediaStream(canvasStream.getVideoTracks());
        recorder = new MediaRecorder(outStream, {
          mimeType: picked.mimeType,
          videoBitsPerSecond: 3200000,
        });
      }

      const chunks = [];
      recorder.ondataavailable = ev => {
        if (ev.data && ev.data.size > 0) chunks.push(ev.data);
      };

      const stopPromise = new Promise(resolve => {
        recorder.onstop = () => resolve();
      });

      const header = pack.header;
      const fps = pack.fps || 30;
      const maxIdx = Math.max(0, pack.frames.length - 1);
      const unpackedCache = new Array(pack.frames.length);
      const lastFrameObj = unpackPackFrame(pack, maxIdx, unpackedCache);
      const simDurationSec = Math.max(0.5, Number(header.durationSec || lastFrameObj?.t || (maxIdx / fps)));
      const tailHoldSec = 1.5;
      const totalExportSec = simDurationSec + tailHoldSec;

      const sfxList = pack.sfx || [];
      const eventsAll = Array.isArray(pack.events) && pack.events.length
        ? pack.events
        : (pack.killFeed || []).map(k => ({ type: 'kill', ...k }));
      const wallSnapshots = pack.wallSnapshots || [];

      let sfxCursor = 0;
      let eventCursor = 0;
      let wallSnapCursor = 0;
      let activeWalls = header.walls || null;
      let activeBoard = header.board || null;
      let activeCols = header.cols || 9;
      let activeRows = header.rows || 9;
      let isOvertime = false;
      let wallVer = 0;
      const killFeedSoFar = [];
      const feedFormatted = [];
      let highlightText = '';
      let highlightColor = '#f0a43a';
      let highlightUntilSec = -1;

      const winRow = (pack.standings || []).find(s => s.won);
      const winPlayer = (header.players || []).find(p => p.seatId === winRow?.seatId);
      const endBannerText = header.inProgress ? '' : header.timedOut
        ? `第 ${header.gameNo} 局到达时限（平局）`
        : winPlayer
          ? `${header.overtime ? '加时决胜者' : `第 ${header.gameNo} 局胜者`}：${winPlayer.tankName}${winRow.score != null ? `（+${winRow.score} 分）` : ''}`
          : `第 ${header.gameNo} 局同归于尽平局`;

      const prevXRay = window.ArenaRenderer?.getXRay?.() || false;
      window.ArenaRenderer?.setXRay?.(!!opts.xray);
      window.ArenaRenderer?.resetEffects?.(header);

      const renderAtElapsed = (elapsedSec, dtReal) => {
        const simT = Math.min(simDurationSec, elapsedSec);
        const floatIdx = Math.min(maxIdx, Math.max(0, simT * fps));
        const i0 = Math.floor(floatIdx);
        const i1 = Math.min(maxIdx, i0 + 1);
        const frac = floatIdx - i0;
        const f0 = unpackPackFrame(pack, i0, unpackedCache);
        const f1 = i1 === i0 ? f0 : unpackPackFrame(pack, i1, unpackedCache);
        const interp = interpolatePackFrame(f0, f1, frac, fps, !!opts.xray);
        if (!interp) return;

        while (wallSnapCursor < wallSnapshots.length && wallSnapshots[wallSnapCursor].t <= interp.t) {
          const snap = wallSnapshots[wallSnapCursor++];
          activeWalls = snap.walls;
          if (snap.board) activeBoard = snap.board;
          if (snap.cols) activeCols = snap.cols;
          if (snap.rows) activeRows = snap.rows;
          if (snap.isOvertime) isOvertime = true;
          wallVer += 1;
        }
        while (sfxCursor < sfxList.length && sfxList[sfxCursor][0] <= interp.t) {
          const ev = sfxList[sfxCursor++];
          window.ArenaAudio?.play(ev[1], { captureOnly: true });
          if (ev[1] === 'boom' && Number.isFinite(ev[2])) {
            window.ArenaRenderer?.spawnBurst(ev[2], ev[3], seatColorCss(header, ev[4]), true);
          } else if (ev[1] === 'pickup' && Number.isFinite(ev[2])) {
            window.ArenaRenderer?.spawnBurst(ev[2], ev[3], '#4aa8d8', false);
          }
        }
        while (eventCursor < eventsAll.length && eventsAll[eventCursor].t <= interp.t) {
          const ev = eventsAll[eventCursor++];
          if (ev.type === 'kill') killFeedSoFar.push(ev);
          const fmt = formatFeedEvent(ev, header);
          feedFormatted.push(fmt);
          if (fmt.highlight) {
            highlightText = fmt.highlight;
            highlightColor = fmt.color || '#f0a43a';
            highlightUntilSec = elapsedSec + 1.8;
          }
        }

        const decorated = { ...interp, activeWalls, activeBoard, activeCols, activeRows, isOvertime, wallVer };
        window.ArenaRenderer?.render(gameCanvas, header, decorated, dtReal);
        const ranked = computeLiveStandings(header, decorated, killFeedSoFar, opts.baseScoreMap || {}, opts.sortMode || 'total');
        drawCompositeVideoFrame(outCtx, gameCanvas, {
          roomCode: opts.roomCode || '',
          header,
          durationSec: simDurationSec,
          frame: decorated,
          ranked,
          feed: feedFormatted,
          sortMode: opts.sortMode || 'total',
          highlightText: elapsedSec <= highlightUntilSec ? highlightText : '',
          highlightColor,
          winnerBanner: elapsedSec >= simDurationSec ? endBannerText : '',
        });
      };

      // Draw frame 0 before starting MediaRecorder
      renderAtElapsed(0, 1 / 60);
      recorder.start(250);

      const startPerf = performance.now();
      let lastPerf = startPerf;

      await new Promise(resolve => {
        const tick = now => {
          if (cancelled) return resolve();
          const elapsedSec = (now - startPerf) / 1000;
          const dtReal = Math.min(0.05, Math.max(0.004, (now - lastPerf) / 1000));
          lastPerf = now;

          renderAtElapsed(elapsedSec, dtReal);
          opts.onProgress?.({
            pct: Math.min(99, Math.round((elapsedSec / totalExportSec) * 100)),
            curSec: Math.min(totalExportSec, elapsedSec),
            totalSec: totalExportSec,
            ext: picked.ext,
          });

          if (elapsedSec >= totalExportSec) {
            resolve();
            return;
          }
          rafId = requestAnimationFrame(tick);
        };
        rafId = requestAnimationFrame(tick);
      });

      window.ArenaRenderer?.setXRay?.(prevXRay);
      window.ArenaRenderer?.resetEffects?.(header);
      window.ArenaAudio?.stopCapture?.();

      if (recorder.state !== 'inactive') {
        recorder.stop();
      }
      await stopPromise;
      if (outStream) {
        outStream.getTracks().forEach(t => { try { t.stop(); } catch (_) {} });
      }

      if (cancelled) {
        throw new Error('已取消视频录制');
      }

      const blob = new Blob(chunks, { type: picked.mimeType });
      const roomTag = opts.roomCode ? `${opts.roomCode}_` : '';
      const filename = `arena_${roomTag}R${header.roundNo || 1}_G${header.gameNo || 1}.${picked.ext}`;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = filename;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2500);
      opts.onProgress?.({ pct: 100, curSec: totalExportSec, totalSec: totalExportSec, ext: picked.ext });
      return { filename, bytes: blob.size, mimeType: picked.mimeType, ext: picked.ext };
    })();

    return { promise, cancel };
  }

  function escHtml(s) {
    return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function safeInlineJs(src) {
    return String(src || '')
      .replace(/<\/script/gi, '<\\/script')
      .replace(/<!--/g, '<\\!--');
  }

  function safeInlineJson(obj) {
    return JSON.stringify(obj)
      .replace(/</g, '\\u003c')
      .replace(/>/g, '\\u003e')
      .replace(/&/g, '\\u0026')
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029');
  }

  function buildStandaloneReplayHtml({
    roomMeta = {},
    standings = [],
    completedRounds = [],
    honors = [],
    replays = [],
    title = 'AI 对抗竞技场 · 离线回放档案',
    rendererSource = '',
    exporterSource = '',
  }) {
    const bundle = {
      format: 'arena_standalone_replay_v1',
      exportedAt: new Date().toISOString(),
      roomMeta,
      standings,
      completedRounds,
      honors,
      replays,
    };
    const jsonPayload = safeInlineJson(bundle);
    const safeRenderer = safeInlineJs(rendererSource);
    const safeExporter = safeInlineJs(exporterSource);

    const controllerScript = `
(function () {
  'use strict';
  const BUNDLE = JSON.parse(document.getElementById('replayBundleJson').textContent);
  const REPLAY_MAP = new Map((BUNDLE.replays || []).map(r => [r.roundNo + ':' + r.gameNo, r.pack]));
  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const EX = window.ArenaReplayExporter;

  const st = {
    pack: null,
    header: null,
    unpacked: [],
    sfxCursor: 0,
    eventCursor: 0,
    wallSnapCursor: 0,
    activeWalls: null,
    activeBoard: null,
    activeCols: 9,
    activeRows: 9,
    isOvertime: false,
    wallVer: 0,
    killFeed: [],
    feedEvents: [],
    paused: false,
    speed: 1,
    sortMode: 'total',
    anchorFrame: 0,
    anchorMs: 0,
    rafId: null,
    lastRafMs: 0,
    standingsTab: 'total',
    activeVideo: null,
  };

  function toast(msg, isErr) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.toggle('is-err', !!isErr);
    el.classList.remove('hidden');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.add('hidden'), 3600);
  }

  function stopLoop() {
    if (st.rafId != null) {
      cancelAnimationFrame(st.rafId);
      st.rafId = null;
    }
  }

  function renderGameSelector() {
    const sel = $('gameSelect');
    sel.innerHTML = '';
    const list = (BUNDLE.replays || []).slice().sort((a, b) => (a.roundNo - b.roundNo) || (a.gameNo - b.gameNo));
    for (const item of list) {
      const opt = document.createElement('option');
      opt.value = item.roundNo + ':' + item.gameNo;
      const d = item.pack?.header?.durationSec ?? 0;
      opt.textContent = '第 ' + item.roundNo + ' 轮 · 第 ' + item.gameNo + ' 局 (' + d + 's · Seed #' + (item.pack?.header?.seed || 0) + ')';
      sel.appendChild(opt);
    }
    if (!list.length) {
      const opt = document.createElement('option');
      opt.textContent = '暂无本地缓存局录像';
      sel.appendChild(opt);
    }
  }

  function computeSingleRoundRows(roundObj) {
    const seatBase = new Map((BUNDLE.standings || []).map(s => [s.seatId, s]));
    const agg = new Map();
    const ensure = sid => {
      if (!agg.has(sid)) {
        const b = seatBase.get(sid) || {};
        agg.set(sid, { seatId: sid, nickname: b.nickname || ('#' + sid), tankName: b.tankName || ('#' + sid), baseModel: b.baseModel || '-', score: 0, kills: 0, deaths: 0, suicides: 0, wins: 0, surv: 0, dur: 0, games: 0 });
      }
      return agg.get(sid);
    };
    for (const g of roundObj.games || []) {
      for (const p of g.standings || []) {
        const r = ensure(p.seatId);
        r.score += p.score || 0;
        r.kills += p.kills || 0;
        r.deaths += p.deaths || 0;
        r.suicides += p.suicides || 0;
        if (p.won) r.wins += 1;
        r.surv += p.survivalSec || 0;
        r.dur += g.durationSec || 0;
        r.games += 1;
      }
    }
    const rows = [...agg.values()].map(r => ({
      ...r,
      score: Number(r.score.toFixed(2)),
      avgSurv: r.games ? Number((r.surv / r.games).toFixed(2)) : 0,
      survPct: r.dur ? Math.round((r.surv / r.dur) * 100) : 0,
    }));
    rows.sort((a, b) => (b.score - a.score) || (b.kills - a.kills) || (a.deaths - b.deaths));
    rows.forEach((r, i) => { r.rank = i + 1; });
    return rows;
  }

  function renderStandings() {
    const rounds = BUNDLE.completedRounds || [];
    const tabs = $('standingsTabs');
    tabs.innerHTML = '';
    const mkBtn = (id, label) => {
      const b = document.createElement('button');
      b.className = 'btn-xs round-tab-btn' + (st.standingsTab === id ? ' active' : '');
      b.textContent = label;
      b.onclick = () => { st.standingsTab = id; renderStandings(); };
      tabs.appendChild(b);
    };
    mkBtn('total', '截至当前累计总榜 (' + rounds.length + ' 轮)');
    for (let i = rounds.length - 1; i >= 0; i--) {
      mkBtn(rounds[i].roundNo, '第 ' + rounds[i].roundNo + ' 轮战绩');
    }

    const body = $('standingsBody');
    if (st.standingsTab === 'total') {
      const rCols = rounds.map(r => '<th>R' + r.roundNo + '</th>').join('');
      const rows = (BUNDLE.standings || []).map(row => {
        const rs = rounds.map(r => '<td>' + (row.roundScores?.[r.roundNo] ?? 0) + '</td>').join('');
        return '<tr><td><strong>#' + row.overallRank + '</strong></td><td>' + esc(row.nickname) + '</td><td><strong>' + esc(row.tankName) + '</strong></td><td>' + esc(row.baseModel) + '</td><td>v' + row.version + '</td><td><strong style="color:#f0a43a">' + row.totalScore + '</strong></td>' + rs + '<td>' + row.kills + ' / ' + row.deaths + ' / ' + row.suicides + '</td><td>' + row.wins + '</td><td>' + row.avgMs + ' ms</td></tr>';
      }).join('');
      body.innerHTML = '<div class="table-wrap"><table class="score-table"><thead><tr><th>排名</th><th>共创者</th><th>坦克名</th><th>基座</th><th>版本</th><th>总积分</th>' + rCols + '<th>杀/死/自杀</th><th>吃鸡</th><th>均帧耗时</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
    } else {
      const rObj = rounds.find(r => r.roundNo === st.standingsTab);
      if (!rObj) { body.innerHTML = '<p class="muted">暂无该轮数据</p>'; return; }
      const rRows = computeSingleRoundRows(rObj);
      const tRows = rRows.map(r => '<tr><td><strong>#' + r.rank + '</strong></td><td>' + esc(r.nickname) + '</td><td><strong>' + esc(r.tankName) + '</strong></td><td>' + esc(r.baseModel) + '</td><td><strong style="color:#f0a43a">' + r.score + '</strong></td><td>' + r.kills + ' / ' + r.deaths + ' / ' + r.suicides + '</td><td>' + r.avgSurv + 's (' + r.survPct + '%)</td><td>' + r.wins + '</td></tr>').join('');
      const pName = sid => {
        const found = (BUNDLE.standings || []).find(s => s.seatId === sid);
        return found ? found.tankName : '#' + sid;
      };
      const gRows = (rObj.games || []).map(g => {
        const key = rObj.roundNo + ':' + g.gameNo;
        const hasPack = REPLAY_MAP.has(key);
        const winTxt = g.timedOut ? '超时平局' : g.winnerId ? esc(pName(g.winnerId)) : '平局';
        const top3 = (g.standings || []).slice().sort((a, b) => b.score - a.score).slice(0, 4).map(s => esc(pName(s.seatId)) + ':' + s.score).join(' · ');
        const ops = hasPack ? '<button class="btn-xs play-inline" data-r="' + rObj.roundNo + '" data-g="' + g.gameNo + '">播放</button> <button class="btn-xs vid-inline" data-r="' + rObj.roundNo + '" data-g="' + g.gameNo + '">录屏</button>' : '<span class="muted small">未缓存</span>';
        return '<tr><td>R' + rObj.roundNo + '-G' + g.gameNo + '</td><td>#' + g.seed + '</td><td>' + g.cols + '×' + g.rows + '</td><td>' + g.durationSec + 's</td><td>' + winTxt + '</td><td class="muted small">' + top3 + '</td><td>' + ops + '</td></tr>';
      }).join('');
      body.innerHTML = '<div class="table-wrap"><table class="score-table"><thead><tr><th>本轮名次</th><th>共创者</th><th>坦克名</th><th>基座</th><th>本轮得分</th><th>杀/死/自杀</th><th>均存活</th><th>吃鸡</th></tr></thead><tbody>' + tRows + '</tbody></table></div><h4 style="margin:14px 0 8px;color:#c9c9cd">第 ' + rObj.roundNo + ' 轮逐局明细（倍率 ' + rObj.weight + '×）</h4><div class="table-wrap"><table class="score-table"><thead><tr><th>局号</th><th>Seed</th><th>地图</th><th>时长</th><th>胜者</th><th>高分前四</th><th>离线操作</th></tr></thead><tbody>' + gRows + '</tbody></table></div>';
      body.querySelectorAll('.play-inline').forEach(b => {
        b.onclick = () => { $('gameSelect').value = b.dataset.r + ':' + b.dataset.g; loadGame(Number(b.dataset.r), Number(b.dataset.g)); window.scrollTo({ top: 0, behavior: 'smooth' }); };
      });
      body.querySelectorAll('.vid-inline').forEach(b => {
        b.onclick = () => startVideoExport(REPLAY_MAP.get(b.dataset.r + ':' + b.dataset.g));
      });
    }
  }

  function processAtTime(tSec, silent) {
    const h = st.header;
    while (st.wallSnapCursor < (st.pack.wallSnapshots || []).length && st.pack.wallSnapshots[st.wallSnapCursor].t <= tSec) {
      const snap = st.pack.wallSnapshots[st.wallSnapCursor++];
      st.activeWalls = snap.walls;
      if (snap.board) st.activeBoard = snap.board;
      if (snap.cols) st.activeCols = snap.cols;
      if (snap.rows) st.activeRows = snap.rows;
      if (snap.isOvertime) st.isOvertime = true;
      st.wallVer += 1;
    }
    while (st.sfxCursor < (st.pack.sfx || []).length && st.pack.sfx[st.sfxCursor][0] <= tSec) {
      const ev = st.pack.sfx[st.sfxCursor++];
      if (silent) continue;
      window.ArenaAudio?.play(ev[1]);
      if (ev[1] === 'boom') window.ArenaRenderer?.spawnBurst(ev[2], ev[3], EX.seatColorCss(h, ev[4]), true);
      else if (ev[1] === 'pickup') window.ArenaRenderer?.spawnBurst(ev[2], ev[3], '#4aa8d8', false);
    }
    const evList = Array.isArray(st.pack.events) && st.pack.events.length ? st.pack.events : (st.pack.killFeed || []).map(k => ({ type: 'kill', ...k }));
    let changed = false;
    while (st.eventCursor < evList.length && evList[st.eventCursor].t <= tSec) {
      const ev = evList[st.eventCursor++];
      if (ev.type === 'kill') st.killFeed.push(ev);
      st.feedEvents.push(EX.formatFeedEvent(ev, h));
      changed = true;
    }
    if (changed) {
      $('feedList').innerHTML = st.feedEvents.slice().reverse().map(it => '<div class="kill-row ' + it.css + '" style="border-left-color:' + it.color + '">[' + it.tStr + 's] ' + esc(it.text) + '</div>').join('') || '<div class="muted small">暂无战况</div>';
    }
  }

  function renderTelemetry(frame) {
    const h = st.header;
    if (!frame || !h) return;
    $('clockLabel').textContent = (st.isOvertime ? '加时 ' : '') + frame.t.toFixed(1) + 's / ' + (h.durationSec || 0).toFixed(1) + 's';
    $('metaSeed').textContent = 'Seed #' + (h.seed || 0) + ' · ' + (st.isOvertime ? '加时 ' : '') + (st.activeCols || h.cols || 9) + '×' + (st.activeRows || h.rows || 9);
    const baseMap = Object.fromEntries((BUNDLE.standings || []).map(s => [s.seatId, s.totalScore]));
    const ranked = EX.computeLiveStandings(h, frame, st.killFeed, baseMap, st.sortMode);
    const wMeta = window.ArenaRenderer?.WEAPON_META || {};
    $('telList').innerHTML = ranked.map((r, i) => {
      const t = r.tank;
      const alive = r.alive;
      const wKey = alive && t ? (t.weapon || 'Default') : 'DEAD';
      const wInfo = wKey === 'DEAD' ? { label: '已阵亡', color: '#f2938d' } : (wMeta[wKey] || { label: wKey, color: '#c9c9cd' });
      const danger = alive && t ? Math.round(t.danger || 0) : 0;
      const dCol = danger >= 75 ? '#e5534b' : danger >= 40 ? '#f0a43a' : '#5ed16a';
      const sub = alive
        ? (r.kills + ' 杀 · 危' + danger + '% · ' + esc(EX.decodeManeuver(t ? t.keys : 0)))
        : ('阵亡 @ ' + (r.deathEv ? r.deathEv.t.toFixed(1) + 's ' + esc(r.deathEv.how || '') : ''));
      return '<div class="tel-item ' + (alive ? '' : 'dead') + '"><div class="tel-row"><span class="tel-name"><span class="rank-badge">#' + (i + 1) + '</span><i class="swatch" style="background:' + EX.seatColorCss(h, r.seatId) + '"></i><span>' + esc(r.tankName) + '</span><span class="wpn-pill" style="color:' + wInfo.color + ';border-color:' + wInfo.color + '">' + esc(wInfo.label) + '</span></span><span class="tel-score">总 ' + r.totalScore + ' · 局 ' + (r.gameScore >= 0 ? '+' : '') + r.gameScore + '</span></div><div class="muted small">' + sub + '</div><div class="danger-track"><div class="danger-fill" style="width:' + danger + '%;background:' + dCol + '"></div></div></div>';
    }).join('');
  }

  function seekTo(idx) {
    if (!st.pack) return;
    const maxIdx = Math.max(0, st.pack.frames.length - 1);
    const clamped = Math.max(0, Math.min(maxIdx, Math.round(idx)));
    const f = EX.unpackPackFrame(st.pack, clamped, st.unpacked);
    if (!f) return;
    st.sfxCursor = 0; st.eventCursor = 0; st.wallSnapCursor = 0;
    st.activeWalls = st.pack.header?.walls || null;
    st.activeBoard = st.pack.header?.board || null;
    st.activeCols = st.pack.header?.cols || 9;
    st.activeRows = st.pack.header?.rows || 9;
    st.isOvertime = false;
    st.wallVer = 0;
    st.killFeed = []; st.feedEvents = [];
    window.ArenaRenderer?.resetEffects(st.header);
    processAtTime(f.t, true);
    st.anchorFrame = clamped;
    st.anchorMs = performance.now();
    const dec = { ...f, activeWalls: st.activeWalls, activeBoard: st.activeBoard, activeCols: st.activeCols, activeRows: st.activeRows, isOvertime: st.isOvertime, wallVer: st.wallVer };
    window.renderArenaCanvas($('arenaCanvas'), st.header, dec, 1 / 60);
    renderTelemetry(dec);
    $('scrubber').max = String(maxIdx);
    $('scrubber').value = String(clamped);
  }

  function startRaf() {
    stopLoop();
    st.paused = false;
    $('btnPlayPause').textContent = '暂停';
    st.lastRafMs = performance.now();
    const step = now => {
      if (st.paused || !st.pack) return;
      const dt = Math.min(0.05, Math.max(0.001, (now - st.lastRafMs) / 1000));
      st.lastRafMs = now;
      const fps = st.pack.fps || 30;
      const maxIdx = Math.max(0, st.pack.frames.length - 1);
      const floatIdx = st.anchorFrame + ((now - st.anchorMs) / 1000) * fps * st.speed;
      const clamped = Math.min(maxIdx, Math.max(0, floatIdx));
      const i0 = Math.floor(clamped);
      const i1 = Math.min(maxIdx, i0 + 1);
      const f0 = EX.unpackPackFrame(st.pack, i0, st.unpacked);
      const f1 = i1 === i0 ? f0 : EX.unpackPackFrame(st.pack, i1, st.unpacked);
      const interp = EX.interpolatePackFrame(f0, f1, clamped - i0, fps, window.ArenaRenderer?.getXRay());
      if (interp) {
        processAtTime(interp.t, false);
        const dec = { ...interp, activeWalls: st.activeWalls, activeBoard: st.activeBoard, activeCols: st.activeCols, activeRows: st.activeRows, isOvertime: st.isOvertime, wallVer: st.wallVer };
        window.renderArenaCanvas($('arenaCanvas'), st.header, dec, dt);
        renderTelemetry(dec);
        $('scrubber').max = String(maxIdx);
        $('scrubber').value = String(i0);
      }
      if (floatIdx >= maxIdx) {
        st.rafId = null;
        $('btnPlayPause').textContent = '重播';
        return;
      }
      st.rafId = requestAnimationFrame(step);
    };
    st.rafId = requestAnimationFrame(step);
  }

  function loadGame(rNo, gNo) {
    const pack = REPLAY_MAP.get(rNo + ':' + gNo);
    if (!pack) return toast('未找到该局录像', true);
    stopLoop();
    st.pack = pack;
    st.header = pack.header;
    st.unpacked = new Array(pack.frames.length);
    st.sfxCursor = 0; st.eventCursor = 0; st.wallSnapCursor = 0;
    st.activeWalls = pack.header?.walls || null;
    st.activeBoard = pack.header?.board || null;
    st.activeCols = pack.header?.cols || 9;
    st.activeRows = pack.header?.rows || 9;
    st.isOvertime = false;
    st.wallVer = 0;
    st.killFeed = []; st.feedEvents = [];
    $('feedList').innerHTML = '<div class="muted small">战况初始化...</div>';
    $('metaSeed').textContent = 'Seed #' + (pack.header?.seed || 0) + ' · ' + (pack.header?.cols || 9) + '×' + (pack.header?.rows || 9);
    window.ArenaRenderer?.resetEffects(pack.header);
    st.anchorFrame = 0;
    st.anchorMs = performance.now();
    startRaf();
  }

  function startVideoExport(pack) {
    if (!pack) return toast('请先选择一局有效录像', true);
    st.paused = true; stopLoop();
    $('btnPlayPause').textContent = '继续';
    $('videoModal').classList.remove('hidden');
    $('videoBarFill').style.width = '0%';
    $('videoStatus').textContent = '正在初始化编码器...';
    const job = EX.exportGameVideo(pack, {
      roomCode: BUNDLE.roomMeta?.code || '',
      baseScoreMap: Object.fromEntries((BUNDLE.standings || []).map(s => [s.seatId, s.totalScore])),
      sortMode: st.sortMode,
      xray: window.ArenaRenderer?.getXRay() || false,
      onProgress: p => {
        $('videoBarFill').style.width = p.pct + '%';
        $('videoStatus').textContent = '正在录制 ' + p.ext.toUpperCase() + ' · ' + p.curSec.toFixed(1) + 's / ' + p.totalSec.toFixed(1) + 's (' + p.pct + '%)';
      },
    });
    st.activeVideo = job;
    job.promise.then(res => {
      $('videoModal').classList.add('hidden');
      st.activeVideo = null;
      toast('已导出视频：' + res.filename);
    }).catch(err => {
      $('videoModal').classList.add('hidden');
      st.activeVideo = null;
      toast(err.message, true);
    });
  }

  $('btnCancelVideo').onclick = () => { if (st.activeVideo) st.activeVideo.cancel(); };
  $('gameSelect').onchange = e => { const [r, g] = e.target.value.split(':').map(Number); loadGame(r, g); };
  $('btnPlayPause').onclick = () => {
    if (!st.pack) return;
    const maxIdx = Math.max(0, st.pack.frames.length - 1);
    if (st.paused || st.rafId == null) {
      if (st.anchorFrame >= maxIdx) seekTo(0); else st.anchorMs = performance.now();
      startRaf();
    } else {
      st.anchorFrame = Math.min(maxIdx, Math.floor(st.anchorFrame + ((performance.now() - st.anchorMs) / 1000) * (st.pack.fps || 30) * st.speed));
      st.paused = true; stopLoop(); $('btnPlayPause').textContent = '继续';
    }
  };
  $('scrubber').oninput = e => { st.paused = true; stopLoop(); $('btnPlayPause').textContent = '继续'; seekTo(Number(e.target.value)); };
  window.addEventListener('resize', () => { if (st.paused && st.pack) seekTo(Number($('scrubber').value)); });
  $('btnXRay').onclick = () => { const n = !(window.ArenaRenderer?.getXRay()); window.ArenaRenderer?.setXRay(n); $('btnXRay').classList.toggle('active', n); };
  $('btnSound').onclick = () => { const m = !(window.ArenaAudio?.isMuted()); window.ArenaAudio?.setMuted(m); $('btnSound').classList.toggle('on', !m); };
  $('btnVideo').onclick = () => startVideoExport(st.pack);
  document.querySelectorAll('.spd-btn').forEach(b => {
    b.onclick = () => {
      const spd = Number(b.dataset.spd) || 1;
      if (st.pack && !st.paused && st.rafId != null) {
        const now = performance.now();
        st.anchorFrame = Math.min(st.pack.frames.length - 1, Math.max(0, st.anchorFrame + ((now - st.anchorMs) / 1000) * (st.pack.fps || 30) * st.speed));
        st.anchorMs = now;
      }
      st.speed = spd;
      document.querySelectorAll('.spd-btn').forEach(x => x.classList.toggle('active', Number(x.dataset.spd) === spd));
    };
  });
  document.querySelectorAll('.srt-btn').forEach(b => {
    b.onclick = () => { st.sortMode = b.dataset.srt; document.querySelectorAll('.srt-btn').forEach(x => x.classList.toggle('active', x.dataset.srt === st.sortMode)); };
  });

  renderGameSelector();
  renderStandings();
  if ((BUNDLE.replays || []).length) {
    const first = BUNDLE.replays[0];
    $('gameSelect').value = first.roundNo + ':' + first.gameNo;
    loadGame(first.roundNo, first.gameNo);
  }
})();
`;

    return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escHtml(title)}</title>
  <style>
    :root{color-scheme:dark;--bg:#0e0e0f;--rail:#161617;--panel:#1b1b1d;--card:#232325;--chip:#2a2a2d;--chip-h:#323236;--inset:#141415;--border:rgba(255,255,255,.06);--text:#f2f2f2;--muted:#a1a1a6;--dim:#85858b;--accent:#e8f5a3;--ink:#141410;--green:#5ed16a;--orange:#f0a43a;--red:#e5534b;--blue:#4aa8d8;--ease:cubic-bezier(.23,1,.32,1)}
    *{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.5 Inter,-apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;-webkit-font-smoothing:antialiased}
    :focus-visible{outline:2px solid var(--accent);outline-offset:2px}
    .topbar{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;margin:12px 16px 0;padding:8px 10px 8px 16px;background:var(--rail);border:1px solid var(--border);border-radius:999px;position:sticky;top:12px;z-index:20}
    .tb-group{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
    .brand{display:inline-flex;align-items:center;gap:8px;font-weight:650;font-size:14px}.brand::before{content:"";width:9px;height:9px;border-radius:50%;background:var(--accent)}
    .wrap{max-width:1440px;margin:0 auto;padding:16px}
    .card,.grid>div{min-width:0}
    .card{background:var(--panel);border:1px solid var(--border);border-radius:20px;padding:18px}
    .card h3{margin:0 0 12px;font-size:16px;font-weight:600}
    .head-row{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:12px}.head-row h3{margin:0}
    button{font:inherit}
    .btn-xs,.round-tab-btn{display:inline-flex;align-items:center;gap:6px;height:30px;background:var(--chip);color:var(--text);border:0;border-radius:999px;padding:0 12px;font-size:12px;font-weight:500;cursor:pointer;transition:background-color .15s ease,transform .16s var(--ease)}
    .btn-xs:active,.round-tab-btn:active,.btn-accent:active{transform:scale(.97)}
    @media(hover:hover) and (pointer:fine){.btn-xs:not(.active):hover,.round-tab-btn:not(.active):hover{background:var(--chip-h)}}
    .btn-xs.active,.round-tab-btn.active{background:var(--text);color:#111;font-weight:600}
    .btn-accent{display:inline-flex;align-items:center;height:34px;background:var(--accent);color:var(--ink);border:0;border-radius:999px;padding:0 16px;font-size:12.5px;font-weight:600;cursor:pointer;transition:transform .16s var(--ease)}
    .btn-danger{background:rgba(229,83,75,.14)!important;color:#f2938d!important}
    .seg{display:inline-flex;gap:2px;padding:3px;background:var(--card);border:1px solid var(--border);border-radius:999px}.seg .btn-xs{height:26px;background:transparent;color:var(--muted)}.seg .btn-xs.active{background:var(--text);color:#111}
    .tgl{position:relative;background:transparent!important;color:var(--muted);padding-right:48px}
    .tgl::before{content:"";position:absolute;right:6px;top:50%;width:34px;height:20px;margin-top:-10px;border-radius:999px;background:var(--chip);transition:background-color .2s}
    .tgl::after{content:"";position:absolute;right:24px;top:50%;width:14px;height:14px;margin-top:-7px;border-radius:50%;background:var(--dim);transition:transform .22s var(--ease),background-color .2s}
    .tgl.active,.tgl.on{color:var(--text)}.tgl.active::before,.tgl.on::before{background:rgba(94,209,106,.22)}.tgl.active::after,.tgl.on::after{background:var(--green);transform:translateX(14px)}
    select{max-width:100%;appearance:none;height:32px;background:var(--card) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%239a9a9e' stroke-width='2' stroke-linecap='round'%3E%3Cpath d='M6 9l6 6 6-6'/%3E%3C/svg%3E") no-repeat right 10px center/13px;color:var(--text);border:1px solid var(--border);border-radius:999px;padding:0 30px 0 12px;font:inherit;font-size:12.5px}
    .grid{display:grid;grid-template-columns:minmax(0,1.8fr) minmax(0,380px);gap:16px;align-items:start}
    .side{display:flex;flex-direction:column;gap:16px;min-width:0}
    @media(max-width:1050px){.grid{grid-template-columns:minmax(0,1fr)}}
    .stage{background:var(--inset);padding:10px}
    canvas{width:100%;max-width:100%;display:block;margin:0 auto;background:var(--inset);border-radius:14px}
    .scrub{display:flex;align-items:center;gap:12px;margin-top:10px;padding:5px 14px 5px 5px;background:var(--card);border-radius:999px}
    .scrub input{flex:1;min-width:0;accent-color:var(--accent)}
    .num{font-variant-numeric:tabular-nums}
    .tel-list{display:flex;flex-direction:column;gap:8px;max-height:44vh;overflow-y:auto;scrollbar-width:thin}
    .tel-item{background:var(--card);border-radius:12px;padding:10px 12px;font-size:12px;display:flex;flex-direction:column;gap:5px}
    .tel-item.dead{opacity:.6}
    .tel-row{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:6px}
    .tel-name{display:flex;flex-wrap:wrap;min-width:0;max-width:100%;align-items:center;gap:7px;font-weight:600;overflow-wrap:anywhere}
    .rank-badge{display:inline-grid;place-items:center;min-width:24px;height:20px;padding:0 5px;font-size:11px;font-weight:700;font-variant-numeric:tabular-nums;background:var(--chip);color:var(--muted);border-radius:6px}
    .tel-item:first-child .rank-badge{background:var(--accent);color:var(--ink)}
    .swatch{width:10px;height:10px;border-radius:3px;display:inline-block}
    .wpn-pill{font-size:10.5px;font-weight:600;padding:2px 8px;border-radius:999px;background:var(--chip);border:1px solid transparent}
    .tel-score{font-size:12px;color:var(--text);font-weight:650;font-variant-numeric:tabular-nums}
    .danger-track{height:4px;background:var(--chip);border-radius:99px;overflow:hidden}.danger-fill{height:100%;border-radius:99px}
    .feed{display:flex;flex-direction:column;gap:6px;max-height:24vh;overflow-y:auto;font-size:12px;scrollbar-width:thin}
    .kill-row{background:var(--card);padding:7px 10px;border-radius:10px;border-left:3px solid #e0679a}
    .round-tabs{display:inline-flex;flex-wrap:wrap;gap:2px;padding:3px;margin-bottom:14px;background:var(--card);border:1px solid var(--border);border-radius:999px}
    .round-tabs .round-tab-btn{height:28px;background:transparent;color:var(--muted)}.round-tabs .round-tab-btn.active{background:var(--text);color:#111}
    .table-wrap{width:100%;max-width:100%;overflow-x:auto;-webkit-overflow-scrolling:touch}.score-table{width:100%;border-collapse:collapse;font-size:13px;font-variant-numeric:tabular-nums}
    .score-table th,.score-table td{padding:10px 12px;border-bottom:1px solid var(--border);text-align:left;white-space:nowrap}
    .score-table th{color:var(--dim);font-size:12px;font-weight:500}
    .muted{color:var(--muted)}.small{font-size:12px}
    .hidden{display:none!important}
    .modal{position:fixed;inset:0;z-index:50;display:flex;align-items:center;justify-content:center;background:rgba(8,8,9,.66);backdrop-filter:blur(4px)}
    .modal .card{box-shadow:0 30px 80px rgba(0,0,0,.55)}
    .track{height:8px;background:var(--chip);border-radius:99px;overflow:hidden;margin:14px 0}.fill{height:100%;border-radius:99px;background:repeating-linear-gradient(-55deg,#f5b452 0 5px,#e0952c 5px 10px);width:0%;transition:width .28s var(--ease)}
    .modal-foot{display:flex;justify-content:space-between;align-items:center;gap:10px}
    .toast{position:fixed;bottom:20px;right:22px;z-index:60;display:flex;align-items:center;gap:10px;background:var(--card);border:1px solid rgba(255,255,255,.1);padding:11px 16px;border-radius:14px;font-size:13px;box-shadow:0 16px 40px rgba(0,0,0,.5)}
    .toast::before{content:"";width:8px;height:8px;border-radius:50%;background:var(--green)}.toast.is-err::before{background:var(--red)}
    .footer{margin-top:20px;padding:14px 0;border-top:1px solid var(--border);font-size:11.5px;color:var(--dim)}
    .footer a{color:var(--muted);text-decoration:none}
    @media(prefers-reduced-motion:reduce){*,*::before,*::after{transition-duration:.01ms!important}}
  </style>
</head>
<body>
  <header class="topbar">
    <div class="tb-group">
      <span class="brand">${escHtml(title)}</span>
      <select id="gameSelect" aria-label="选择对局"></select>
      <span id="metaSeed" class="muted small num"></span>
    </div>
    <div class="tb-group">
      <button id="btnXRay" class="btn-xs tgl" type="button">弹道透视</button>
      <button id="btnSound" class="btn-xs tgl on" type="button">音效</button>
      <div class="seg" role="group" aria-label="播放速度">
        <button class="btn-xs spd-btn active" data-spd="1" type="button">1×</button>
        <button class="btn-xs spd-btn" data-spd="2" type="button">2×</button>
        <button class="btn-xs spd-btn" data-spd="4" type="button">4×</button>
      </div>
      <button id="btnVideo" class="btn-accent" type="button">导出本局视频 (.mp4/.webm)</button>
    </div>
  </header>
  <main class="wrap">
    <div class="grid">
      <div class="card stage">
        <canvas id="arenaCanvas" width="900" height="760"></canvas>
        <div class="scrub">
          <button id="btnPlayPause" class="btn-xs" type="button">暂停</button>
          <input id="scrubber" type="range" min="0" max="100" value="0" aria-label="回放进度" />
          <span id="clockLabel" class="muted small num">0.0s / 0.0s</span>
        </div>
      </div>
      <div class="side">
        <div class="card">
          <div class="head-row">
            <h3>实时排行与动作遥测</h3>
            <div class="seg" role="group" aria-label="排行方式"><button class="btn-xs srt-btn active" data-srt="total" type="button">总分榜</button><button class="btn-xs srt-btn" data-srt="game" type="button">本局榜</button></div>
          </div>
          <div id="telList" class="tel-list"></div>
        </div>
        <div class="card">
          <h3>实时战况播报</h3>
          <div id="feedList" class="feed"></div>
        </div>
      </div>
    </div>
    <div class="card" style="margin-top:16px">
      <h3>各轮战绩与逐局明细（100% 离线可读）</h3>
      <div id="standingsTabs" class="round-tabs"></div>
      <div id="standingsBody"></div>
    </div>
    <footer class="footer">
      Original Project: LLM Tank Arena · Original Author: ch126 · Douyin: 20989472016 ·
      <a href="https://github.com/ch126/llm-tank-arena" target="_blank" rel="noopener noreferrer">Source: https://github.com/ch126/llm-tank-arena</a> · GPL-3.0 (Section 7(b))
    </footer>
  </main>
  <div id="videoModal" class="modal hidden">
    <div class="card" style="width:min(440px,92vw)">
      <h3>正在本地录制高清视频</h3>
      <div id="videoStatus" class="muted small">准备中...</div>
      <div class="track"><div id="videoBarFill" class="fill"></div></div>
      <div class="modal-foot">
        <span class="muted small">请保持本标签页在前台</span>
        <button id="btnCancelVideo" class="btn-xs btn-danger" type="button">取消录制</button>
      </div>
    </div>
  </div>
  <div id="toast" class="toast hidden" role="status" aria-live="polite"></div>
  <script id="replayBundleJson" type="application/json">${jsonPayload}</script>
  <script>${safeRenderer}</script>
  <script>${safeExporter}</script>
  <script>${safeInlineJs(controllerScript)}</script>
</body>
</html>`;
  }

  window.ArenaReplayExporter = {
    unpackPackFrame,
    interpolatePackFrame,
    formatFeedEvent,
    computeLiveStandings,
    seatColorCss,
    decodeManeuver,
    pickSupportedVideoMime,
    drawCompositeVideoFrame,
    exportGameVideo,
    buildStandaloneReplayHtml,
  };
})();
