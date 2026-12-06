(function () {
  'use strict';

  const FALLBACK_WEAPON_META = {
    Default:       { label: '标准炮',   short: '标准',   color: '#94a3b8' },
    GatlingGun:    { label: '加特林',   short: '加特林', color: '#fbbf24' },
    Tribullet:     { label: '三联散射', short: '三散',   color: '#38bdf8' },
    FragBomb:      { label: '高爆破片', short: '破片',   color: '#fb7185' },
    HomingMissile: { label: '追踪导弹', short: '追踪',   color: '#f97316' },
    RCMissile:     { label: '遥控导弹', short: '遥控',   color: '#22d3ee' },
    Mines:         { label: '战术地雷', short: '地雷',   color: '#a3e635' },
    WallBreaker:   { label: '破墙钻头', short: '拆墙',   color: '#cbd5e1' },
    DeathRay:      { label: '死亡射线', short: '死光',   color: '#e879f9' },
    Laser:         { label: '激光瞄准', short: '激光',   color: '#f43f5e' },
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
      const wInfo = wMeta[ev.weapon] || { label: ev.weapon, color: '#38bdf8' };
      const text = `🎁 ${nameOf(ev.seatId)} 拾取【${wInfo.label}】`;
      return { t: ev.t, tStr, kind: 'pickup', css: 'feed-pickup', color: wInfo.color, text, highlight: `${nameOf(ev.seatId)} 夺得【${wInfo.label}】` };
    }
    if (ev.type === 'graze') {
      const text = `⚡ ${nameOf(ev.seatId)} 极限擦弹 ${ev.minPx}px`;
      return { t: ev.t, tStr, kind: 'graze', css: 'feed-graze', color: '#fbbf24', text, highlight: text };
    }
    if (ev.type === 'clutch') {
      const s1 = nameOf(ev.survivors?.[0]);
      const s2 = nameOf(ev.survivors?.[1]);
      const text = `🔥 决胜残局 1v1：${s1} vs ${s2}`;
      return { t: ev.t, tStr, kind: 'clutch', css: 'feed-clutch', color: '#f97316', text, highlight: text };
    }
    if (ev.type === 'wallbreak') {
      const text = `🧱 ${nameOf(ev.seatId)} 破墙开通新通道`;
      return { t: ev.t, tStr, kind: 'wallbreak', css: 'feed-wallbreak', color: '#38bdf8', text, highlight: '' };
    }
    if (ev.type === 'overtime') {
      const text = `⚡ 拖入平局！剩余 ${ev.survivors?.length || 2} 辆坦克进入 ${ev.cols}×${ev.rows} 高爆缩圈加时赛！`;
      return { t: ev.t, tStr, kind: 'overtime', css: 'feed-overtime', color: '#f43f5e', text, highlight: text };
    }

    const vName = nameOf(ev.victim);
    const kName = ev.killer ? nameOf(ev.killer) : '';
    const text = ev.self
      ? `💀 ${vName} ${ev.how || '意外自毁'}`
      : `🎯 ${kName} 击败 ${vName}（${ev.how}）`;
    return {
      t: ev.t,
      tStr,
      kind: ev.self ? 'suicide' : 'kill',
      css: ev.self ? 'feed-suicide' : 'feed-kill',
      color: ev.self ? '#f43f5e' : '#ec4899',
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

  function drawCompositeVideoFrame(outCtx, gameCanvas, snap) {
    const W = 1280;
    const H = 720;
    const header = snap.header || {};
    const frame = snap.frame || { t: 0, tanks: [] };
    const ranked = snap.ranked || [];
    const feed = snap.feed || [];
    const dur = Number(header.durationSec || snap.durationSec || 0).toFixed(1);
    const curT = Number(frame.t || 0).toFixed(1);

    outCtx.fillStyle = '#050811';
    outCtx.fillRect(0, 0, W, H);

    // Top Header Bar (1280 x 52)
    outCtx.fillStyle = '#090e1c';
    outCtx.fillRect(0, 0, W, 50);
    outCtx.strokeStyle = 'rgba(251, 191, 36, 0.45)';
    outCtx.lineWidth = 1.5;
    outCtx.beginPath();
    outCtx.moveTo(0, 50);
    outCtx.lineTo(W, 50);
    outCtx.stroke();

    outCtx.fillStyle = '#fbbf24';
    outCtx.font = '800 17px "Segoe UI", "PingFang SC", sans-serif';
    outCtx.textAlign = 'left';
    outCtx.textBaseline = 'middle';
    const roomPart = snap.roomCode ? ` · 房间 ${snap.roomCode}` : '';
    outCtx.fillText(`AI 对抗竞技场${roomPart} · 第 ${header.roundNo || 1} 轮 第 ${header.gameNo || 1} 局`, 18, 25);

    outCtx.fillStyle = '#cbd5e1';
    outCtx.font = '700 14px monospace';
    outCtx.textAlign = 'right';
    const otFlag = frame?.isOvertime ? '⚡加时 ' : '';
    const dCols = frame?.activeCols || header.cols || 9;
    const dRows = frame?.activeRows || header.rows || 9;
    outCtx.fillText(`${otFlag}Seed #${header.seed || 0} · ${dCols}×${dRows} · ${curT}s / ${dur}s`, W - 18, 25);

    // Left Arena Canvas (740 x 656)
    outCtx.save();
    outCtx.fillStyle = '#04070f';
    outCtx.strokeStyle = '#1e293b';
    outCtx.lineWidth = 1.5;
    roundBox(outCtx, 12, 58, 740, 656, 10);
    outCtx.fill();
    outCtx.stroke();
    outCtx.clip();
    if (gameCanvas) {
      outCtx.drawImage(gameCanvas, 12, 58, 740, 656);
    }

    // Highlight Toast / Winner Banner inside arena area
    if (snap.winnerBanner) {
      outCtx.fillStyle = 'rgba(5, 8, 17, 0.94)';
      outCtx.strokeStyle = '#fbbf24';
      outCtx.lineWidth = 2;
      roundBox(outCtx, 102, 636, 560, 48, 10);
      outCtx.fill();
      outCtx.stroke();
      outCtx.fillStyle = '#fef3c7';
      outCtx.font = '800 16px "Segoe UI", "PingFang SC", sans-serif';
      outCtx.textAlign = 'center';
      outCtx.fillText(clipText(outCtx, snap.winnerBanner, 530), 382, 660);
    } else if (snap.highlightText) {
      outCtx.fillStyle = 'rgba(6, 10, 20, 0.92)';
      outCtx.strokeStyle = snap.highlightColor || '#fbbf24';
      outCtx.lineWidth = 1.6;
      roundBox(outCtx, 142, 650, 480, 38, 8);
      outCtx.fill();
      outCtx.stroke();
      outCtx.fillStyle = '#f8fafc';
      outCtx.font = '700 14px "Segoe UI", "PingFang SC", sans-serif';
      outCtx.textAlign = 'center';
      outCtx.fillText(clipText(outCtx, snap.highlightText, 452), 382, 669);
    }
    outCtx.restore();

    // Right Top Card: Ranked Leaderboard + Telemetry (504 x 388)
    const rx = 764;
    const rw = 504;
    outCtx.fillStyle = '#090e1c';
    outCtx.strokeStyle = '#1e293b';
    outCtx.lineWidth = 1.5;
    roundBox(outCtx, rx, 58, rw, 388, 10);
    outCtx.fill();
    outCtx.stroke();

    outCtx.fillStyle = '#f8fafc';
    outCtx.font = '800 14px "Segoe UI", "PingFang SC", sans-serif';
    outCtx.textAlign = 'left';
    outCtx.fillText('实时排行与动作遥测', rx + 14, 78);
    outCtx.fillStyle = '#94a3b8';
    outCtx.font = '600 11.5px "Segoe UI", "PingFang SC", sans-serif';
    outCtx.textAlign = 'right';
    outCtx.fillText(snap.sortMode === 'game' ? '按本局分排序' : '按总积分排序', rx + rw - 14, 78);

    const wMeta = getWeaponMeta();
    const maxRows = Math.min(10, ranked.length);
    const rowH = maxRows > 8 ? 33 : 38;
    for (let i = 0; i < maxRows; i++) {
      const r = ranked[i];
      const ry = 94 + i * rowH;
      const alive = r.alive;
      outCtx.fillStyle = alive ? '#060a14' : 'rgba(15, 10, 18, 0.72)';
      outCtx.strokeStyle = alive ? '#1e293b' : 'rgba(244, 63, 94, 0.35)';
      outCtx.lineWidth = 1;
      roundBox(outCtx, rx + 10, ry, rw - 20, rowH - 4, 6);
      outCtx.fill();
      outCtx.stroke();

      // Rank badge
      outCtx.fillStyle = i === 0 ? 'rgba(251,191,36,0.22)' : '#1e293b';
      roundBox(outCtx, rx + 16, ry + 5, 28, 17, 4);
      outCtx.fill();
      outCtx.fillStyle = i === 0 ? '#fbbf24' : '#e2e8f0';
      outCtx.font = '800 11px monospace';
      outCtx.textAlign = 'center';
      outCtx.fillText(`#${i + 1}`, rx + 30, ry + 13.5);

      // Color swatch
      outCtx.fillStyle = seatColorCss(header, r.seatId);
      roundBox(outCtx, rx + 49, ry + 8, 10, 10, 2);
      outCtx.fill();

      // Tank name
      outCtx.fillStyle = alive ? '#f8fafc' : '#94a3b8';
      outCtx.font = '700 12px "Segoe UI", "PingFang SC", sans-serif';
      outCtx.textAlign = 'left';
      outCtx.fillText(clipText(outCtx, r.tankName || `#${r.seatId}`, 115), rx + 65, ry + 13.5);

      // Weapon badge
      const t = r.tank;
      const wKey = alive && t ? (t.weapon || 'Default') : 'DEAD';
      const wInfo = wKey === 'DEAD' ? { short: '阵亡', color: '#fda4af' } : (wMeta[wKey] || { short: wKey, color: '#cbd5e1' });
      outCtx.fillStyle = wInfo.color;
      outCtx.font = '700 10.5px "Segoe UI", "PingFang SC", sans-serif';
      outCtx.fillText(`[${wInfo.short}]`, rx + 186, ry + 13.5);

      // Score + kills/action on right
      const gSign = r.gameScore >= 0 ? '+' : '';
      outCtx.fillStyle = '#fbbf24';
      outCtx.font = '700 11.5px monospace';
      outCtx.textAlign = 'right';
      outCtx.fillText(`总${r.totalScore} · 局${gSign}${r.gameScore}`, rx + rw - 18, ry + 12.5);

      if (alive) {
        const danger = t ? Math.round(t.danger || 0) : 0;
        const keys = t ? (t.keys | 0) : 0;
        const glyphs = ['▲', '▼', '◄', '►', '●'];
        const bits = [1, 2, 4, 8, 16];
        let gx = rx + 245;
        outCtx.font = '700 10px monospace';
        outCtx.textAlign = 'left';
        for (let b = 0; b < 5; b++) {
          const on = (keys & bits[b]) !== 0;
          outCtx.fillStyle = on ? (b === 4 ? '#fb7185' : '#38bdf8') : '#334155';
          outCtx.fillText(glyphs[b], gx, ry + 26);
          gx += 12;
        }
        outCtx.fillStyle = '#94a3b8';
        outCtx.font = '600 10.5px "Segoe UI", "PingFang SC", sans-serif';
        outCtx.fillText(`${r.kills}杀 危${danger}% ${clipText(outCtx, decodeManeuver(keys), 90)}`, rx + 312, ry + 26);
      } else {
        const deathTime = r.deathEv ? `@${Number(r.deathEv.t).toFixed(1)}s` : '';
        const deathHow = r.deathEv ? (r.deathEv.how || '阵亡') : '阵亡';
        outCtx.fillStyle = '#fda4af';
        outCtx.font = '600 10.5px "Segoe UI", "PingFang SC", sans-serif';
        outCtx.textAlign = 'right';
        outCtx.fillText(clipText(outCtx, `💀 ${deathTime} ${deathHow}`, 210), rx + rw - 18, ry + 26);
      }
    }

    // Right Bottom Card: Kill & Pickup Event Feed (504 x 238)
    const fy = 454;
    const fh = 236;
    outCtx.fillStyle = '#090e1c';
    outCtx.strokeStyle = '#1e293b';
    outCtx.lineWidth = 1.5;
    roundBox(outCtx, rx, fy, rw, fh, 10);
    outCtx.fill();
    outCtx.stroke();

    outCtx.fillStyle = '#f8fafc';
    outCtx.font = '800 14px "Segoe UI", "PingFang SC", sans-serif';
    outCtx.textAlign = 'left';
    outCtx.fillText('实时战况播报', rx + 14, fy + 20);

    const recent = feed.slice(-7).reverse();
    for (let i = 0; i < recent.length; i++) {
      const ev = recent[i];
      const ey = fy + 38 + i * 27;
      outCtx.fillStyle = '#060a14';
      roundBox(outCtx, rx + 12, ey, rw - 24, 23, 5);
      outCtx.fill();
      outCtx.fillStyle = ev.color || '#ec4899';
      outCtx.fillRect(rx + 12, ey + 2, 3, 19);
      outCtx.fillStyle = '#e2e8f0';
      outCtx.font = '600 11.5px "Segoe UI", "PingFang SC", sans-serif';
      outCtx.textAlign = 'left';
      outCtx.fillText(clipText(outCtx, `[${ev.tStr}s] ${ev.text}`, rw - 44), rx + 21, ey + 11.5);
    }

    // Section 7(b) attribution bar under right panel
    outCtx.fillStyle = '#64748b';
    outCtx.font = '600 10.5px "Segoe UI", sans-serif';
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
      let highlightColor = '#fbbf24';
      let highlightUntilSec = -1;

      const winRow = (pack.standings || []).find(s => s.won);
      const winPlayer = (header.players || []).find(p => p.seatId === winRow?.seatId);
      const endBannerText = header.timedOut
        ? `第 ${header.gameNo} 局到达时限（平局）`
        : winPlayer
          ? `${header.overtime ? '⚡ 加时决胜者' : `第 ${header.gameNo} 局胜者`}：${winPlayer.tankName}（+${winRow.score} 分）`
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
          if (ev[1] === 'boom') {
            window.ArenaRenderer?.spawnBurst(ev[2], ev[3], seatColorCss(header, ev[4]), true);
          } else if (ev[1] === 'pickup') {
            window.ArenaRenderer?.spawnBurst(ev[2], ev[3], '#38bdf8', false);
          }
        }
        while (eventCursor < eventsAll.length && eventsAll[eventCursor].t <= interp.t) {
          const ev = eventsAll[eventCursor++];
          if (ev.type === 'kill') killFeedSoFar.push(ev);
          const fmt = formatFeedEvent(ev, header);
          feedFormatted.push(fmt);
          if (fmt.highlight) {
            highlightText = fmt.highlight;
            highlightColor = fmt.color || '#fbbf24';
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
    frame: null,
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

  let resizeRaf = null;
  window.addEventListener('resize', () => {
    if (resizeRaf != null) return;
    resizeRaf = requestAnimationFrame(() => {
      resizeRaf = null;
      if (st.header && st.frame) window.renderArenaCanvas($('arenaCanvas'), st.header, st.frame, 0);
    });
  });

  function toast(msg, isErr) {
    const el = $('toast');
    el.textContent = msg;
    el.style.borderColor = isErr ? '#f43f5e' : '#38bdf8';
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
        return '<tr><td><strong>#' + row.overallRank + '</strong></td><td>' + esc(row.nickname) + '</td><td><strong>' + esc(row.tankName) + '</strong></td><td>' + esc(row.baseModel) + '</td><td>v' + row.version + '</td><td><strong style="color:#fbbf24">' + row.totalScore + '</strong></td>' + rs + '<td>' + row.kills + ' / ' + row.deaths + ' / ' + row.suicides + '</td><td>' + row.wins + '</td><td>' + row.avgMs + ' ms</td></tr>';
      }).join('');
      body.innerHTML = '<div class="table-wrap"><table class="score-table"><thead><tr><th>排名</th><th>共创者</th><th>坦克名</th><th>基座</th><th>版本</th><th>总积分</th>' + rCols + '<th>杀/死/自杀</th><th>吃鸡</th><th>均帧耗时</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
    } else {
      const rObj = rounds.find(r => r.roundNo === st.standingsTab);
      if (!rObj) { body.innerHTML = '<p class="muted">暂无该轮数据</p>'; return; }
      const rRows = computeSingleRoundRows(rObj);
      const tRows = rRows.map(r => '<tr><td><strong>#' + r.rank + '</strong></td><td>' + esc(r.nickname) + '</td><td><strong>' + esc(r.tankName) + '</strong></td><td>' + esc(r.baseModel) + '</td><td><strong style="color:#fbbf24">' + r.score + '</strong></td><td>' + r.kills + ' / ' + r.deaths + ' / ' + r.suicides + '</td><td>' + r.avgSurv + 's (' + r.survPct + '%)</td><td>' + r.wins + '</td></tr>').join('');
      const pName = sid => {
        const found = (BUNDLE.standings || []).find(s => s.seatId === sid);
        return found ? found.tankName : '#' + sid;
      };
      const gRows = (rObj.games || []).map(g => {
        const key = rObj.roundNo + ':' + g.gameNo;
        const hasPack = REPLAY_MAP.has(key);
        const winTxt = g.timedOut ? '超时平局' : g.winnerId ? esc(pName(g.winnerId)) : '平局';
        const top3 = (g.standings || []).slice().sort((a, b) => b.score - a.score).slice(0, 4).map(s => esc(pName(s.seatId)) + ':' + s.score).join(' · ');
        const ops = hasPack ? '<button class="btn-xs play-inline" data-r="' + rObj.roundNo + '" data-g="' + g.gameNo + '">▶ 播放</button> <button class="btn-xs vid-inline" data-r="' + rObj.roundNo + '" data-g="' + g.gameNo + '">🎥 视频</button>' : '<span class="muted small">未缓存</span>';
        return '<tr><td>R' + rObj.roundNo + '-G' + g.gameNo + '</td><td>#' + g.seed + '</td><td>' + g.cols + '×' + g.rows + '</td><td>' + g.durationSec + 's</td><td>' + winTxt + '</td><td class="muted small">' + top3 + '</td><td>' + ops + '</td></tr>';
      }).join('');
      body.innerHTML = '<div class="table-wrap"><table class="score-table"><thead><tr><th>本轮名次</th><th>共创者</th><th>坦克名</th><th>基座</th><th>本轮得分</th><th>杀/死/自杀</th><th>均存活</th><th>吃鸡</th></tr></thead><tbody>' + tRows + '</tbody></table></div><h4 style="margin:14px 0 8px;color:#cbd5e1">第 ' + rObj.roundNo + ' 轮逐局明细（倍率 ' + rObj.weight + '×）</h4><div class="table-wrap"><table class="score-table"><thead><tr><th>局号</th><th>Seed</th><th>地图</th><th>时长</th><th>胜者</th><th>高分前四</th><th>离线操作</th></tr></thead><tbody>' + gRows + '</tbody></table></div>';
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
      else if (ev[1] === 'pickup') window.ArenaRenderer?.spawnBurst(ev[2], ev[3], '#38bdf8', false);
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
    $('clockLabel').textContent = (st.isOvertime ? '⚡加时 ' : '') + frame.t.toFixed(1) + 's / ' + (h.durationSec || 0).toFixed(1) + 's';
    $('metaSeed').textContent = 'Seed #' + (h.seed || 0) + ' · ' + (st.isOvertime ? '⚡加时 ' : '') + (st.activeCols || h.cols || 9) + '×' + (st.activeRows || h.rows || 9);
    const baseMap = Object.fromEntries((BUNDLE.standings || []).map(s => [s.seatId, s.totalScore]));
    const ranked = EX.computeLiveStandings(h, frame, st.killFeed, baseMap, st.sortMode);
    const wMeta = window.ArenaRenderer?.WEAPON_META || {};
    $('telList').innerHTML = ranked.map((r, i) => {
      const t = r.tank;
      const alive = r.alive;
      const wKey = alive && t ? (t.weapon || 'Default') : 'DEAD';
      const wInfo = wKey === 'DEAD' ? { label: '已阵亡', color: '#fda4af' } : (wMeta[wKey] || { label: wKey, color: '#cbd5e1' });
      const danger = alive && t ? Math.round(t.danger || 0) : 0;
      const dCol = danger >= 75 ? '#f43f5e' : danger >= 40 ? '#fbbf24' : '#34d399';
      const sub = alive
        ? (r.kills + ' 杀 · 危' + danger + '% · ' + esc(EX.decodeManeuver(t ? t.keys : 0)))
        : ('💀 阵亡 @ ' + (r.deathEv ? r.deathEv.t.toFixed(1) + 's ' + esc(r.deathEv.how || '') : ''));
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
    st.frame = dec;
    window.renderArenaCanvas($('arenaCanvas'), st.header, dec, 1 / 60);
    renderTelemetry(dec);
    $('scrubber').max = String(maxIdx);
    $('scrubber').value = String(clamped);
  }

  function startRaf() {
    stopLoop();
    st.paused = false;
    $('btnPlayPause').textContent = '⏸ 暂停';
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
        st.frame = dec;
        window.renderArenaCanvas($('arenaCanvas'), st.header, dec, dt);
        renderTelemetry(dec);
        $('scrubber').max = String(maxIdx);
        $('scrubber').value = String(i0);
      }
      if (floatIdx >= maxIdx) {
        st.rafId = null;
        $('btnPlayPause').textContent = '▶ 重播';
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
    st.frame = null;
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
    $('btnPlayPause').textContent = '▶ 继续';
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
      st.paused = true; stopLoop(); $('btnPlayPause').textContent = '▶ 继续';
    }
  };
  $('scrubber').oninput = e => { st.paused = true; stopLoop(); $('btnPlayPause').textContent = '▶ 继续'; seekTo(Number(e.target.value)); };
  $('btnXRay').onclick = () => { const n = !(window.ArenaRenderer?.getXRay()); window.ArenaRenderer?.setXRay(n); $('btnXRay').classList.toggle('active', n); };
  $('btnSound').onclick = () => { const m = !(window.ArenaAudio?.isMuted()); window.ArenaAudio?.setMuted(m); $('btnSound').textContent = m ? '🔇 静音' : '🔊 音效'; };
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
    :root{--bg:#050811;--panel:#0d1323;--border:#1e293b;--text:#e2e8f0;--muted:#94a3b8;--gold:#fbbf24;--cyan:#38bdf8;--red:#f43f5e}
    *{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif}
    .topbar{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;padding:10px 18px;background:rgba(9,14,28,.95);border-bottom:1px solid var(--border);position:sticky;top:0;z-index:20}
    .wrap{max-width:1380px;margin:0 auto;padding:16px}
    .card,.grid>div{min-width:0}
    .card{background:var(--panel);border:1px solid var(--border);border-radius:12px;padding:14px}
    .btn-xs,.round-tab-btn{background:#111827;color:var(--text);border:1px solid #334155;border-radius:7px;padding:5px 10px;font-size:12px;font-weight:700;cursor:pointer}
    .btn-xs.active,.round-tab-btn.active{background:var(--gold);color:#050811;border-color:var(--gold)}
    .btn-accent{background:var(--cyan);color:#050811;border:0;border-radius:7px;padding:6px 11px;font-size:12px;font-weight:800;cursor:pointer}
    select{max-width:100%;background:#060a14;color:#f8fafc;border:1px solid #334155;border-radius:7px;padding:5px 10px;font-size:12.5px}
    .grid{display:grid;grid-template-columns:minmax(0,1.8fr) minmax(0,390px);gap:14px;align-items:start}
    @media(max-width:1050px){.grid{grid-template-columns:minmax(0,1fr)}}
    canvas{width:100%;max-width:100%;display:block;background:#04070f;border-radius:8px}
    .scrub{display:flex;align-items:center;gap:10px;margin-top:8px;padding:6px 10px;background:#060a14;border:1px solid var(--border);border-radius:8px}
    .scrub input{flex:1;min-width:0;accent-color:var(--gold)}
    .tel-list{display:flex;flex-direction:column;gap:7px;max-height:44vh;overflow-y:auto}
    .tel-item{background:#060a14;border:1px solid var(--border);border-radius:8px;padding:8px 10px;font-size:12px;display:flex;flex-direction:column;gap:4px}
    .tel-item.dead{opacity:.72;border-color:rgba(244,63,94,.35)}
    .tel-row{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:6px}
    .tel-name{display:flex;flex-wrap:wrap;min-width:0;max-width:100%;align-items:center;gap:6px;font-weight:700;overflow-wrap:anywhere}
    .rank-badge{font-family:monospace;font-size:11px;background:#1e293b;padding:1px 5px;border-radius:4px}
    .swatch{width:10px;height:10px;border-radius:3px;display:inline-block}
    .wpn-pill{font-size:10.5px;padding:1px 6px;border-radius:99px;border:1px solid #334155}
    .tel-score{font-family:monospace;font-size:11.5px;color:var(--gold);font-weight:700}
    .danger-track{height:4px;background:#1e293b;border-radius:99px;overflow:hidden}.danger-fill{height:100%}
    .feed{display:flex;flex-direction:column;gap:5px;max-height:24vh;overflow-y:auto;font-size:12px}
    .kill-row{background:#060a14;padding:5px 8px;border-radius:6px;border-left:3px solid #ec4899}
    .round-tabs{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:12px}
    .table-wrap{width:100%;max-width:100%;overflow-x:auto;-webkit-overflow-scrolling:touch}.score-table{width:100%;border-collapse:collapse;font-size:13px}
    .score-table th,.score-table td{padding:8px 10px;border-bottom:1px solid var(--border);text-align:left;white-space:nowrap}
    .score-table th{color:var(--muted);font-size:12px}
    .muted{color:var(--muted)}.small{font-size:12px}
    .hidden{display:none!important}
    .modal{position:fixed;inset:0;z-index:50;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.72)}
    .track{height:10px;background:#1e293b;border-radius:99px;overflow:hidden;margin:10px 0}.fill{height:100%;background:linear-gradient(90deg,#fbbf24,#38bdf8);width:0%}
    .toast{position:fixed;bottom:18px;right:20px;z-index:60;background:#0f172a;border:1px solid var(--cyan);padding:9px 14px;border-radius:8px;font-size:13px}
    .footer{margin-top:16px;padding:10px;border-top:1px solid var(--border);text-align:center;font-size:11.5px;color:var(--muted)}
    .footer a{color:#94a3b8;text-decoration:none}
  </style>
</head>
<body>
  <header class="topbar">
    <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
      <strong style="color:#fbbf24">${escHtml(title)}</strong>
      <select id="gameSelect"></select>
      <span id="metaSeed" class="muted small" style="font-family:monospace"></span>
    </div>
    <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
      <button id="btnXRay" class="btn-xs">🔬 弹道透视</button>
      <button id="btnSound" class="btn-xs">🔊 音效</button>
      <button class="btn-xs spd-btn active" data-spd="1">1×</button>
      <button class="btn-xs spd-btn" data-spd="2">2×</button>
      <button class="btn-xs spd-btn" data-spd="4">4×</button>
      <button id="btnVideo" class="btn-accent">🎥 导出本局视频 (.mp4/.webm)</button>
    </div>
  </header>
  <main class="wrap">
    <div class="grid">
      <div class="card">
        <canvas id="arenaCanvas" width="900" height="760"></canvas>
        <div class="scrub">
          <button id="btnPlayPause" class="btn-xs">⏸ 暂停</button>
          <input id="scrubber" type="range" min="0" max="100" value="0" />
          <span id="clockLabel" class="muted small" style="font-family:monospace">0.0s / 0.0s</span>
        </div>
      </div>
      <div>
        <div class="card">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
            <h3 style="margin:0;font-size:15px">实时排行与动作遥测</h3>
            <div><button class="btn-xs srt-btn active" data-srt="total">总分榜</button> <button class="btn-xs srt-btn" data-srt="game">本局榜</button></div>
          </div>
          <div id="telList" class="tel-list"></div>
        </div>
        <div class="card" style="margin-top:12px">
          <h3 style="margin:0 0 8px;font-size:15px">实时战况播报</h3>
          <div id="feedList" class="feed"></div>
        </div>
      </div>
    </div>
    <div class="card" style="margin-top:16px">
      <h3 style="margin:0 0 10px">各轮战绩与逐局明细（100% 离线可读）</h3>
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
      <h3 style="margin:0 0 6px">🎥 正在本地录制高清视频</h3>
      <div id="videoStatus" class="muted small">准备中...</div>
      <div class="track"><div id="videoBarFill" class="fill"></div></div>
      <div style="display:flex;justify-content:space-between;align-items:center">
        <span class="muted small">请保持本标签页在前台</span>
        <button id="btnCancelVideo" class="btn-xs" style="border-color:#f43f5e;color:#fda4af">取消录制</button>
      </div>
    </div>
  </div>
  <div id="toast" class="toast hidden"></div>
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
