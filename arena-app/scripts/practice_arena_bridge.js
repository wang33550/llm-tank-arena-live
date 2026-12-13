// Practice page: draw the offline game.js match with the live arena renderer (arena_canvas.js).
// game.js keeps running the simulation, AIs, input and match flow; this bridge converts its runtime
// state (TT.R / TT.G) into the same header/frame format the server streams, and renders the side
// panels (standings, AI decisions, feed), the round banner, pause veil and results card in the DOM.
// Embedded into the offline HTML by scripts/build_offline_practice.js (no network, no modules).
(function () {
  'use strict';
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (typeof TT === 'undefined' || !window.ArenaRenderer) return;

  const G = TT.G;
  const $ = id => document.getElementById(id);
  const RENDERER = window.ArenaRenderer;
  const WMETA = RENDERER.WEAPON_META || {};
  const DEG = Math.PI / 180;
  const TANK_HW = 12.0, TANK_HH = 9.7;
  const r1 = v => Math.round(v * 10) / 10;
  const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  window.__PRACTICE_EXTERNAL_RENDER__ = true;

  const view = {
    roundRef: null,       // TT.R identity of the round the header was built for
    header: null,
    layoutSig: '',
    wallsLen: -1,
    wallVer: 0,
    activeWalls: null,
    feedSeen: 0,
    lastFrame: null,
    lastPanelAt: 0,
    lastStripSig: '',
    // replay recording (one rec per round of the current match; exported as video from the results card)
    histRef: null,
    recs: [],
    rec: null,
    exporting: false,
    panelOpen: false,
  };
  const REC_FPS = 30;
  window.__practiceView = view;   // read-only handle for debugging / tests

  // ── same danger metric as server/sim_engine.js computeDangerIndex ──
  function pointToTankDist(px, py, tank) {
    const rad = tank.a * DEG;
    const c = Math.cos(rad), s = Math.sin(rad);
    const dx = px - tank.x, dy = py - tank.y;
    const lx = dx * c + dy * s;
    const ly = -dx * s + dy * c;
    const ox = Math.max(0, Math.abs(lx) - TANK_HW);
    const oy = Math.max(0, Math.abs(ly) - TANK_HH);
    return Math.hypot(ox, oy);
  }
  function dangerOf(tank, bullets, time) {
    let minPx = 999, threats = 0, closing = false;
    for (const b of bullets) {
      if (b.dead) continue;
      const age = time - (b.born || 0);
      if (!(b.owner !== tank.id || ((b.bounces || 0) >= 1 && age > 0.35))) continue;
      const dx = tank.x - b.x, dy = tank.y - b.y;
      if (Math.hypot(dx, dy) <= 130) {
        threats++;
        if (dx * (b.vx || 0) + dy * (b.vy || 0) > 0) closing = true;
      }
      const clr = pointToTankDist(b.x, b.y, tank) - (b.r || 0);
      if (clr < minPx) minPx = clr;
    }
    let score = 0;
    if (minPx < 2.5) score += 55;
    else if (minPx < 6) score += 40;
    else if (minPx < 14) score += 24;
    else if (minPx < 28) score += 12;
    score += Math.min(45, threats * 5);
    if (closing) score += 15;
    return { danger: Math.min(100, score), minPx: minPx < 900 ? r1(Math.max(0, minPx)) : 99 };
  }

  const KEY_BITS = { up: 1, down: 2, left: 4, right: 8, fire: 16 };
  function keysOf(t) {
    let cur = null;
    if (t.ctrl) cur = t.ctrl.cur;
    else if (G.inputs && G.inputs[t.id] === 'mouse') cur = t.mousePrev || null;
    else if (typeof TT.tankInput === 'function') {
      const inp = TT.tankInput(t);
      cur = { up: inp.held('up'), down: inp.held('down'), left: inp.held('left'), right: inp.held('right'), fire: inp.held('fire') };
    }
    if (!cur) return 0;
    let k = 0;
    for (const name in KEY_BITS) if (cur[name]) k |= KEY_BITS[name];
    return k;
  }

  const mapWall = w => ({ x0: r1(w.x0), y0: r1(w.y0), x1: r1(w.x1), y1: r1(w.y1) });
  const postX = i => TT.BX + TT.TILE / 2 + TT.TILE * i;
  const postY = j => TT.BY + TT.TILE / 2 + TT.TILE * j;

  function buildHeader(R) {
    const ids = R.tanks.map(t => t.id);
    const rosterColors = {};
    for (const t of R.tanks) rosterColors[t.id] = (t.color || G.colors[t.id] || [60, 60, 60]).slice(0, 3);
    return {
      roundNo: 1,
      gameNo: G.roundNo || 1,
      seed: R.mazeN || 0,
      cols: TT.COLS,
      rows: TT.ROWS,
      board: { ...TT.INNER },
      walls: R.walls.rects.map(mapWall),
      rosterColors,
      players: ids.map(id => ({ seatId: id, tankName: String(G.names[id] || `#${id}`) })),
      durationSec: 0,
    };
  }

  function buildFrame(R) {
    if (R.walls.rects.length !== view.wallsLen) {
      view.wallsLen = R.walls.rects.length;
      view.wallVer++;
      view.activeWalls = R.walls.rects.map(mapWall);
    }
    const kills = (G.stats && G.stats.kills) || {};
    const tanks = R.tanks.map(t => {
      const d = t.alive ? dangerOf(t, R.bullets, R.time) : { danger: 0, minPx: 99 };
      return {
        seatId: t.id, slotId: t.id,
        x: r1(t.x), y: r1(t.y), a: r1(t.a),
        alive: t.alive ? 1 : 0,
        weapon: t.anim || 'Default',
        frame: t.frame || 0,
        danger: d.danger, minPx: d.minPx,
        kills: kills[t.id] || 0,
        keys: t.alive ? keysOf(t) : 0,
        speed: Math.round(t.s || 0),
      };
    });
    const wbLines = Object.values(R.wbLines || {}).filter(Boolean).map(sg => {
      const px = postX(sg[0]), py = postY(sg[1]);
      return sg[2] === 'R' ? [r1(px), r1(py), r1(px + TT.TILE), r1(py)] : [r1(px), r1(py), r1(px), r1(py + TT.TILE)];
    });
    return {
      t: R.ending && R.endTime != null ? R.endTime : R.time,
      tanks,
      bullets: R.bullets.filter(b => !b.dead).map(b => [r1(b.x), r1(b.y), r1(b.r), b.kind === 'large' ? 2 : b.kind === 'small' ? 1 : 0, b.owner || 0, b.bounces || 0]),
      bulletVels: R.bullets.filter(b => !b.dead).map(b => [r1(b.vx || 0), r1(b.vy || 0)]),
      missiles: R.missiles.map(m => [r1(m.x), r1(m.y), r1(m.a), m.kind === 'homing' ? 1 : 2, m.owner || 0]),
      mines: R.mines.map(m => [r1(m.x), r1(m.y || 0), m.armed ? 1 : 0, r1(m.alpha ?? 1), m.owner || 0]),
      powerups: R.powerups.map(p => [r1(p.x), r1(p.y), TT.POWERUP_WEAPON[p.frame] || 'Default', r1(p.angle || 0)]),
      frags: R.frags.map(f => [r1(f.x), r1(f.y), r1(f.alpha ?? 1)]),
      rays: R.rays.map(s => [r1(s.x), r1(s.y), r1(s.a), r1(s.w)]),
      debris: R.debris.filter(d => d.ring).map(d => [r1(d.x), r1(d.y), r1(d.t / d.life)]),
      wbLines,
      activeWalls: view.activeWalls,
      wallVer: view.wallVer,
    };
  }

  // ── replay recording: uniform 30 fps frames in the same pack format replay_exporter.js consumes ──
  function finishRec(rec, R) {
    if (!rec || rec.done) return;
    rec.done = true;
    rec.winner = (R && R.winner) || 0;
    rec.header.durationSec = Math.max(0.5, (rec.frames.length - 1) / REC_FPS);
  }
  function startRec(prevR) {
    if (G.history !== view.histRef) { view.histRef = G.history; view.recs = []; }   // new match → drop old recordings
    finishRec(view.rec, prevR);
    const rec = { roundNo: G.roundNo || 1, header: { ...view.header }, frames: [], events: [], sfx: [], wallSnapshots: [], nextT: 0, wallVer: -1, done: false, winner: 0 };
    view.rec = rec;
    view.recs.push(rec);
  }
  function recordFrame(R, frame) {
    const rec = view.rec;
    if (!rec || rec.done) return;
    if (frame.wallVer !== rec.wallVer) {
      rec.wallVer = frame.wallVer;
      rec.wallSnapshots.push({ t: R.time, walls: frame.activeWalls });
    }
    if (G.paused) return;
    const { activeWalls, wallVer, ...slim } = frame;
    for (let guard = 0; R.time >= rec.nextT && guard < 8; guard++) {
      rec.frames.push({ ...slim, t: rec.nextT });
      rec.nextT = rec.frames.length / REC_FPS;
    }
  }
  // sound effects come from game.js play() (hooked at build time); boom bursts get their position from the matching kill
  window.__practiceSfx = name => {
    const rec = view.rec, R = TT.R;
    if (!rec || rec.done || !R || G.paused || G.screen !== 'play') return;
    rec.sfx.push([R.time, name === 'point' ? 'point' : name]);
  };
  function resolveSfx(rec) {
    return rec.sfx.map(([t, name]) => {
      if (name !== 'boom') return [t, name, 0, 0, 0];
      const k = rec.events.find(e => Math.abs(e.t - t) < 0.12);
      const fr = rec.frames[Math.min(rec.frames.length - 1, Math.max(0, Math.round(t * REC_FPS)))];
      const tk = k && fr && fr.tanks.find(x => x.seatId === k.victim);
      return tk ? [t, name, tk.x, tk.y, k.victim] : [t, name, null, null, 0];
    });
  }
  function recPack(rec) {
    const header = { ...rec.header, durationSec: Math.max(0.5, (rec.frames.length - 1) / REC_FPS) };
    if (!rec.done) header.inProgress = true;
    return {
      header,
      fps: REC_FPS,
      frames: rec.frames,
      events: rec.events,
      sfx: resolveSfx(rec),
      wallSnapshots: rec.wallSnapshots,
      standings: rec.done && rec.winner ? [{ seatId: rec.winner, won: true }] : [],
    };
  }

  // ── DOM panels ──
  const seatCss = id => (view.header ? RENDERER.seatColorCss(view.header, id) : '#9a9a9e');
  const fmtTime = t => {
    const s = Math.max(0, t || 0);
    return `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`;
  };
  const SPEEDS = [1, 1, 1, 1, 1, 0.5, 0.25, 0.1];

  function actionText(t) {
    if (!t.alive) return t.respawning ? '等待复活' : '阵亡';
    const k = keysOf(t);
    if (t.rcm) return '操控遥控导弹';
    return RENDERER.decodeManeuver ? RENDERER.decodeManeuver(k) : '';
  }
  function aiNote(t) {
    const c = t.ctrl;
    if (!c || !c.spec) return '';
    try {
      const dbg = c.state && c.state.debug;
      if (dbg && typeof dbg.note === 'string' && dbg.note) return dbg.note;
      if (typeof c.spec.status === 'function') return String(c.spec.status(t.id) || '');
    } catch (_) {}
    return '';
  }

  function renderStrip(R) {
    const mode = G.teams ? '1 打多' : `${G.mode} 人混战`;
    const total = G.matchRounds ? `${G.roundNo}/${G.matchRounds}` : `${G.roundNo}`;
    const speed = SPEEDS[G.speedIdx || 0] || 1;
    const sig = [mode, total, Math.floor((R.ending ? R.endTime : R.time) * 10), R.mazeN, speed].join('|');
    if (sig === view.lastStripSig) return;
    view.lastStripSig = sig;
    $('psStage').textContent = `${mode} · 第 ${total} 局`;
    $('psClock').textContent = fmtTime(R.ending && R.endTime != null ? R.endTime : R.time);
    $('psMeta').textContent = `迷宫 #${R.mazeN} · ${TT.COLS}×${TT.ROWS}${G.powerupsOn ? '' : ' · 无道具'}`;
    const slow = $('psSlow');
    slow.classList.toggle('hidden', speed >= 1);
    slow.textContent = `慢放 ${speed}×`;
  }

  function renderPanels(R) {
    const ids = R.tanks.map(t => t.id);
    const scores = G.scores || {}, kills = (G.stats && G.stats.kills) || {}, deaths = (G.stats && G.stats.deaths) || {};
    const order = ids.slice().sort((a, b) => (scores[b] || 0) - (scores[a] || 0) || (kills[b] || 0) - (kills[a] || 0) || a - b);
    const showDec = !!G.showDecisions;
    $('psTelList').innerHTML = order.map((id, i) => {
      const t = R.tanks[id - 1];
      const alive = t && t.alive;
      const wKey = alive ? (t.anim || 'Default') : null;
      const wm = wKey ? (WMETA[wKey] || { label: wKey, color: '#9a9a9e' }) : null;
      const k = alive ? keysOf(t) : 0;
      const pill = (lbl, bit, cls = 'kp') => `<span class="${cls}${k & bit ? ' on' : ''}">${lbl}</span>`;
      const d = alive ? dangerOf(t, R.bullets, R.time).danger : 0;
      const dCol = d >= 75 ? '#e5534b' : d >= 40 ? '#f0a43a' : '#5ed16a';
      const c = t && t.ctrl;
      const decLine = showDec && c
        ? `<div class="tel-action-row"><span>${esc(actionText(t))}</span><span>开火 ${c.firePresses || 0} 次 · ${c.ms != null ? c.ms.toFixed(2) + 'ms' : '—'}${c.errors ? ` · 错误 ${c.errors}` : ''}</span></div>`
          + (aiNote(t) ? `<div class="tel-note">${esc(aiNote(t).slice(0, 60))}</div>` : '')
        : '';
      return `<div class="tel-item${alive ? '' : ' dead'}">
        <div class="tel-row">
          <span class="tel-name"><span class="rank-badge${i < 3 ? ` r${i + 1}` : ''}">${i + 1}</span><i class="swatch" style="background:${seatCss(id)}"></i><span class="tel-name-txt">${esc(G.names[id])}</span></span>
          <span class="tel-score-line">${scores[id] || 0} 胜 · ${kills[id] || 0} 杀</span>
        </div>
        <div class="tel-action-row">
          <span class="key-pills">${pill('↑', 1)}${pill('↓', 2)}${pill('←', 4)}${pill('→', 8)}${pill('F', 16, 'kp fire')}</span>
          ${alive ? `<span class="wpn-pill" style="color:${wm.color}">${esc(wm.short || wm.label)}</span>` : `<span class="kia">${t && t.respawning ? '复活中' : '阵亡'} · ${deaths[id] || 0} 死</span>`}
        </div>
        ${decLine}
        <div class="danger-track"><div class="danger-fill" style="width:${d}%;background:${dCol}"></div></div>
      </div>`;
    }).join('');

    const feed = (G.feedLog || []).slice(-8).reverse();
    $('psFeed').innerHTML = feed.length ? feed.map(e => {
      const v = esc(G.names[e.victim]);
      const text = e.self || !e.killer ? `${v} ${esc(e.how)}` : `${esc(G.names[e.killer])} 击败 ${v}（${esc(e.how)}）`;
      return `<div class="kill-row" style="--bar:${seatCss(e.killer || e.victim)}">${text}</div>`;
    }).join('') : '<div class="muted small">开局后在这里显示击杀与自毁。</div>';
  }

  function renderBanner(R) {
    const el = $('psBanner');
    if (!R.ending) { el.classList.add('hidden'); return; }
    const w = R.winner;
    el.textContent = w ? `${G.teams && G.teamLabel ? (G.teamLabel[G.teams[w]] || G.names[w]) : G.names[w]} 赢下本局` : '本局平局，无人幸存';
    el.classList.remove('hidden');
  }

  function renderResults() {
    const box = $('psResults');
    if (G.screen !== 'results') { box.classList.add('hidden'); return; }
    if (!box.classList.contains('hidden')) return;
    const R = TT.R;
    const ids = R ? R.tanks.map(t => t.id) : [];
    const scores = G.scores || {}, kills = G.stats.kills || {}, deaths = G.stats.deaths || {};
    ids.sort((a, b) => (scores[b] || 0) - (scores[a] || 0) || (kills[b] || 0) - (kills[a] || 0));
    const top = scores[ids[0]] || 0;
    const tied = ids.filter(id => (scores[id] || 0) === top).length > 1;
    $('psResultsTitle').textContent = tied ? '比赛结束 · 胜局数并列' : `比赛结束 · ${G.names[ids[0]]} 获胜`;
    $('psResultsBody').innerHTML = ids.map((id, i) => `<tr>
        <td><span class="rank-medal${i < 3 ? ` r${i + 1}` : ''}">${i + 1}</span></td>
        <td><i class="swatch" style="background:${seatCss(id)}"></i> ${esc(G.names[id])}</td>
        <td class="num">${scores[id] || 0}</td><td class="num">${kills[id] || 0}</td><td class="num">${deaths[id] || 0}</td>
      </tr>`).join('');
    const hist = G.history || [];
    $('psResultsSub').textContent = `共 ${hist.length} 局 · 平局 ${hist.filter(g => !g.winner).length} 局`;
    const sel = $('psReplaySel');
    const recs = view.recs.filter(r => r.frames.length > 5);
    sel.innerHTML = recs.map(r => {
      const w = r.winner ? G.names[r.winner] : '平局';
      return `<option value="${view.recs.indexOf(r)}">第 ${r.roundNo} 局 · 迷宫 #${r.header.seed} · ${esc(w)} · ${r.header.durationSec.toFixed(0)}s</option>`;
    }).join('');
    if (recs.length) sel.value = String(view.recs.indexOf(recs[recs.length - 1]));
    $('psReplayRow').classList.toggle('hidden', !recs.length);
    $('psReplayMsg').textContent = '';
    box.classList.remove('hidden');
  }

  // ── save replay as video (re-renders the recorded frames through replay_exporter.js, with sound) ──
  let exportJob = null;
  const setMsg = t => { $('psReplayMsg').textContent = t; $('psReplayPanelMsg').textContent = t; };
  function setBusy(b) {
    for (const el of document.querySelectorAll('.ps-rec-btn, #btnRematch, #btnBackSetup, #psReplaySel, #btnCloseReplayPanel')) el.disabled = b;
    $('btnSaveReplay').textContent = b ? '取消导出' : '保存回放视频';
    $('btnCancelExport').classList.toggle('hidden', !b);
  }
  function exportRec(rec) {
    if (exportJob || !rec) return;
    const EX = window.ArenaReplayExporter;
    if (!EX || !EX.exportGameVideo) { setMsg('没有可导出的回放'); return; }
    const savedResultsAt = G.resultsAt;
    view.exporting = true;
    G.resultsAt = G.time + 1e9;   // block the Enter-to-rematch shortcut while exporting
    setBusy(true);
    let job;
    try {
      job = EX.exportGameVideo(recPack(rec), {
        onProgress: p => setMsg(`导出中 ${p.pct}%（需实时播放 ${Math.ceil(p.totalSec)} 秒，请勿切换标签页）`),
      });
    } catch (err) { job = { promise: Promise.reject(err), cancel() {} }; }
    exportJob = job;
    job.promise.then(r => setMsg(`已保存 ${r.filename}（${(r.bytes / 1048576).toFixed(1)} MB）`))
      .catch(err => setMsg(String((err && err.message) || err)))
      .finally(() => {
        exportJob = null;
        view.exporting = false;
        G.resultsAt = savedResultsAt;
        setBusy(false);
        if (view.header) RENDERER.resetEffects(view.header);
      });
  }
  $('btnSaveReplay').addEventListener('click', () => {
    if (exportJob) { exportJob.cancel(); return; }
    exportRec(view.recs[+$('psReplaySel').value]);
  });
  $('btnCancelExport').addEventListener('click', () => { if (exportJob) exportJob.cancel(); });

  // top-bar panel: export any recorded round (including the one in progress) while the match is on
  function openReplayPanel() {
    const recs = view.recs.filter(r => r.frames.length > 5);
    view.panelOpen = true;
    view.prevPaused = G.paused;
    if (G.screen === 'play') G.paused = true;   // keep the match still while the panel is open
    $('psReplayList').innerHTML = recs.length ? recs.slice().reverse().map(r => {
      const w = r.done ? (r.winner ? G.names[r.winner] : '平局') : '进行中';
      const dur = ((r.frames.length - 1) / REC_FPS).toFixed(0);
      return `<div class="ps-rec-row"><span>第 ${r.roundNo} 局 · 迷宫 #${r.header.seed} · ${esc(w)} · ${dur}s</span><button type="button" class="btn-xs ps-rec-btn" data-rec="${view.recs.indexOf(r)}">导出视频</button></div>`;
    }).join('') : '<div class="muted small">还没有可导出的回放，先开一场比赛。</div>';
    setMsg('');
    $('psReplayPanel').classList.remove('hidden');
  }
  function closeReplayPanel() {
    if (exportJob) return;
    view.panelOpen = false;
    if (G.screen === 'play') G.paused = !!view.prevPaused;
    $('psReplayPanel').classList.add('hidden');
  }
  $('btnReplayMenu').addEventListener('click', openReplayPanel);
  $('btnCloseReplayPanel').addEventListener('click', closeReplayPanel);
  $('psReplayList').addEventListener('click', e => {
    const b = e.target.closest('[data-rec]');
    if (b) exportRec(view.recs[+b.dataset.rec]);
  });

  // ── main loop ──
  function tick(now) {
    const R = TT.R;
    const canvas = $('arenaCanvas');
    const playing = (G.screen === 'play' || G.screen === 'results') && R;
    $('practiceStage').classList.toggle('is-idle', !playing);
    if (playing) {
      const sig = `${TT.COLS}x${TT.ROWS}:${R.tanks.length}`;
      if (view.roundRef !== R || view.layoutSig !== sig) {
        const prevR = view.roundRef;
        view.roundRef = R;
        view.layoutSig = sig;
        view.wallsLen = -1;
        view.feedSeen = (R.feed || []).length;
        view.header = buildHeader(R);
        RENDERER.resetEffects(view.header);
        startRec(prevR);
      }
      const frame = buildFrame(R);
      recordFrame(R, frame);
      // kill bursts, same effect as the live match
      const feed = R.feed || [];
      while (view.feedSeen < feed.length) {
        const e = feed[view.feedSeen++];
        const v = R.tanks[e.victim - 1];
        if (v) RENDERER.spawnBurst(v.x, v.y, seatCss(e.victim), true);
        if (view.rec && !view.rec.done) view.rec.events.push({ ...e, type: 'kill' });
      }
      if (G.screen === 'results') finishRec(view.rec, R);
      const dt = view.lastT ? Math.min(0.05, (now - view.lastT) / 1000) : 1 / 60;
      if (!view.exporting) RENDERER.render(canvas, view.header, frame, G.paused ? 0.001 : dt);   // export shares the renderer's effect state
      view.lastFrame = frame;
      renderStrip(R);
      if (now - view.lastPanelAt > 90) { view.lastPanelAt = now; renderPanels(R); }
      renderBanner(R);
      $('psPause').classList.toggle('hidden', !(G.paused && G.screen === 'play' && !window.__OFFLINE_MODAL_OPEN__ && !view.panelOpen));
    }
    renderResults();
    $('btnXRayToggle').classList.toggle('active', RENDERER.getXRay());
    view.lastT = now;
    requestAnimationFrame(tick);
  }

  // ── pointer input on the arena canvas (mouse aiming / firing, X-Ray pinning) ──
  const canvas = $('arenaCanvas');
  const toWorld = e => RENDERER.clientToWorld(canvas, e.clientX, e.clientY);
  canvas.addEventListener('mousemove', e => {
    if (window.__OFFLINE_MODAL_OPEN__) return;
    const p = toWorld(e);
    if (p) { G.mouse.x = p.x; G.mouse.y = p.y; G.mouse.seen = true; }
  });
  canvas.addEventListener('mousedown', e => {
    if (window.__OFFLINE_MODAL_OPEN__ || e.button !== 0 || G.screen !== 'play') return;
    const p = toWorld(e);
    if (p) { G.mouse.x = p.x; G.mouse.y = p.y; G.mouse.seen = true; }
    if (G.inputs && G.inputs[1] === 'mouse') { G.mouse.down = true; G.mouse.click = true; }
    else if (RENDERER.getXRay() && view.header && view.lastFrame) {
      RENDERER.pinXRayAtCanvas(canvas, view.header, view.lastFrame, e.clientX, e.clientY);
    }
  });
  canvas.addEventListener('contextmenu', e => { if (G.screen === 'play') e.preventDefault(); });

  $('btnXRayToggle').addEventListener('click', () => RENDERER.setXRay(!RENDERER.getXRay()));
  $('btnRematch').addEventListener('click', () => { $('psResults').classList.add('hidden'); TT.startGame(); });
  $('btnBackSetup').addEventListener('click', () => { $('psResults').classList.add('hidden'); TT.goMenu(); });
  window.addEventListener('resize', () => {
    if (view.header && view.lastFrame) RENDERER.render(canvas, view.header, view.lastFrame, 0.001);
  });

  requestAnimationFrame(tick);
})();
