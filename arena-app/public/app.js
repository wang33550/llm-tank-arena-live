(function () {
  'use strict';

  const $ = id => document.getElementById(id);

  const state = {
    code: null,
    token: null,
    role: 'player',
    room: null,
    ws: null,
    liveHeader: null,
    liveFrame: null,
    killFeed: [],
    feedEvents: [],
    replayMode: false,
    replayTimer: null,
    latestDiagnostic: null,
    timerInterval: null,
    currentDocMarkdown: '',
    sortMode: 'total',     // 'total' | 'game'
    bannerEnabled: true,
    lobbyLeftTab: 'standings',
    lobbyStandingsTab: 'total',
    resultsRoundTab: null,
    lastKnownCompletedRound: 0,
    assetSourceCache: null,
    activeVideoExport: null,
    prefetchingKeys: new Set(),
    lastXRaySig: '',
    loadingRosterSig: '',
    localPackCache: new Map(),    // `${roundNo}:${gameNo}` -> packed_v1 JSON cached from live playback
    localSummaryCache: new Map(), // `${roundNo}:${gameNo}` -> game_end summary
    replayReturnView: '',         // 'viewLadder' | 'viewFfaLadder' | ''
    activeSeriesGames: null,      // [{ gameNo, pack }] for multi-game replay switching
    liveSeries: null,             // active live broadcast controller for 1v1 Ladder / 9P FFA
    savedSkinUrl: (() => { try { return localStorage.getItem('arena_skin_url') || ''; } catch (_) { return ''; } })(),
  };

  const player = {
    active: false,
    paused: false,
    isReplay: false,
    gameKey: '',
    pack: null,
    unpacked: [],
    sfx: [],
    sfxCursor: 0,
    eventsAll: [],
    eventCursor: 0,
    wallSnapshots: [],
    wallSnapCursor: 0,
    activeWalls: null,
    activeBoard: null,
    activeCols: 9,
    activeRows: 9,
    isOvertime: false,
    wallVer: 0,
    anchorFrame: 0,
    anchorMs: 0,
    serverOffsetMs: 0,
    speed: 1,
    fps: 30,
    rafId: null,
    lastRafMs: 0,
    telHeaderKey: '',
    telNodes: new Map(),
    lastSortSig: '',
  };

  function stopPlayerLoop() {
    player.active = false;
    if (player.rafId != null) {
      cancelAnimationFrame(player.rafId);
      player.rafId = null;
    }
  }

  function toast(msg, isErr = false) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.toggle('is-err', Boolean(isErr)); el.style.borderColor = '';
    el.classList.remove('hidden');
    el.onclick = () => el.classList.add('hidden');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.add('hidden'), 3200);
  }

  async function copyText(text) {
    const value = String(text ?? '');
    if (!value) throw new Error('暂无可复制的内容');
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(value);
        return true;
      } catch (_) {}
    }
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.top = '0';
    document.body.appendChild(ta);
    ta.select();
    if (typeof ta.setSelectionRange === 'function') {
      ta.setSelectionRange(0, value.length);
    }
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch (_) {}
    document.body.removeChild(ta);
    if (!ok) {
      throw new Error('浏览器限制剪贴板权限，请手动全选复制');
    }
    return true;
  }

  function showHighlightBanner(text, borderColor = '#f0a43a') {
    const el = $('highlightToastBar');
    if (!el || !state.bannerEnabled) return;
    el.textContent = text;
    el.style.borderColor = borderColor;
    el.classList.remove('hidden');
    clearTimeout(showHighlightBanner._t);
    showHighlightBanner._t = setTimeout(() => el.classList.add('hidden'), 1800);
  }

  async function api(url, opts = {}) {
    const res = await fetch(url, {
      headers: { 'Content-Type': 'application/json' },
      ...opts,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `请求失败 (${res.status})`);
    return data;
  }

  let portalMotion = null;   // set up near the end of the file (portal map clock)
  const VIEW_IDS = ['viewPortal', 'viewEntry', 'viewLadder', 'viewFfaLadder', 'viewShowcase', 'viewLobby', 'viewMatch', 'viewResults'];
  const prefersReducedMotion = () => typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  function finishLeavingView(el) {
    if (!el) return;
    el.classList.remove('view-leaving');
    el.style.top = el.style.left = el.style.width = '';
    if (!el.dataset.keepVisible) el.classList.add('hidden');
  }

  // 8 · View switch: the new view is shown at once (so layout and canvas sizing see real sizes) and fades in,
  // while the old one is lifted out of the flow at its current spot and fades out on top.
  function showView(name) {
    const next = $(name);
    const cur = VIEW_IDS.map(id => $(id)).find(el => el && el !== next && !el.classList.contains('hidden') && !el.classList.contains('view-leaving'));
    document.querySelectorAll('.view.view-leaving').forEach(finishLeavingView);
    const animate = cur && !prefersReducedMotion();
    if (animate) {
      cur.style.top = cur.offsetTop + 'px';
      cur.style.left = cur.offsetLeft + 'px';
      cur.style.width = cur.offsetWidth + 'px';
      cur.classList.add('view-leaving');
      cur.addEventListener('animationend', () => finishLeavingView(cur), { once: true });
      setTimeout(() => { if (cur.classList.contains('view-leaving')) finishLeavingView(cur); }, 400);
    }
    VIEW_IDS.forEach(id => { const el = $(id); if (el && el !== next && el !== (animate ? cur : null)) el.classList.add('hidden'); });
    const wasHidden = next.classList.contains('hidden');
    next.classList.remove('hidden');
    if (wasHidden && animate) {
      next.classList.remove('view-entering');
      void next.offsetWidth;
      next.classList.add('view-entering');
      next.addEventListener('animationend', () => next.classList.remove('view-entering'), { once: true });
    }
    if (name === 'viewPortal') {
      if (typeof renderPortalLadderTop === 'function') renderPortalLadderTop();
      if (wasHidden) runPortalCountUp();
    }
    $('portalAttributionFooter')?.classList.toggle('hidden', name !== 'viewPortal');
    if (portalMotion) portalMotion.sync();
    const navKey = (name === 'viewLadder' || state.ladderReplay || state.liveSeries?.kind === 'ladder') ? 'viewLadder'
      : (name === 'viewFfaLadder' || state.replayReturnView === 'viewFfaLadder' || state.liveSeries?.kind === 'ffa') ? 'viewFfaLadder'
      : name === 'viewShowcase' ? 'viewShowcase'
      : (name === 'viewPortal' ? 'viewPortal' : 'viewEntry');
    document.querySelectorAll('.rail-btn[data-nav]').forEach(b => {
      const on = b.dataset.nav === navKey;
      b.classList.toggle('active', on);
      if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    });
  }

  function clearSavedSession(code) {
    try {
      if (code) localStorage.removeItem(`arena_${code}`);
      localStorage.removeItem('arena_last_code');
    } catch (_) {}
  }

  function resetToEntryView(message) {
    cancelActiveVideoExport();
    clearLiveSeriesTimers();
    state.liveSeries = null;
    stopPlayerLoop();
    clearInterval(state.replayTimer);
    clearInterval(state.timerInterval);
    clearTimeout(showHighlightBanner._t);
    $('highlightToastBar')?.classList.add('hidden');
    resetOverlayBanner();
    state.code = null;
    state.token = null;
    state.role = 'player';
    state.room = null;
    state.liveHeader = null;
    state.liveFrame = null;
    state.killFeed = [];
    state.feedEvents = [];
    state.replayMode = false;
    state.ladderReplay = false;
    state.latestDiagnostic = null;
    state.lobbyLeftTab = 'standings';
    state.lobbyStandingsTab = 'total';
    state.resultsRoundTab = null;
    state.lastKnownCompletedRound = 0;
    state.prefetchingKeys.clear();
    state.lastXRaySig = '';
    $('xrayHudBar')?.classList.add('hidden');
    hideMatchLoadingStage();
    state.localPackCache.clear();
    state.localSummaryCache.clear();
    state.ws = null;
    $('roomHeaderInfo').classList.add('hidden');
    $('btnLeaveRoom').classList.add('hidden');
    $('joinCode').value = '';
    try {
      if (location.search) history.replaceState(null, '', location.pathname);
    } catch (_) {}
    showView('viewEntry');
    if (message) toast(message);
  }

  function renderMarkdownBasic(md) {
    const esc = s => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const blocks = [];
    let raw = esc(md).replace(/```(\w*)\n([\s\S]*?)```/g, (_, lang, code) => {
      const idx = blocks.length;
      blocks.push(`<pre><code>${code}</code></pre>`);
      return `@@BLOCK_${idx}@@`;
    });

    const lines = raw.split(/\r?\n/);
    const html = [];
    let inTable = false;
    let listTag = '';

    const closeAll = () => {
      if (inTable) { html.push('</tbody></table>'); inTable = false; }
      if (listTag) { html.push(`</${listTag}>`); listTag = ''; }
    };

    const inline = s => s
      .replace(/\*\*`([^`\n]+)`\*\*/g, '<strong><code>$1</code></strong>')
      .replace(/`([^`\n]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*])\*([^\s*](?:[^*\n]*?[^\s*])?)\*(?!\*)/g, '$1<em>$2</em>');

    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      const trimmed = l.trim();
      if (/^@@BLOCK_\d+@@$/.test(trimmed)) {
        closeAll();
        html.push(blocks[Number(trimmed.slice(8, -2))]);
        continue;
      }
      if (/^\$\$.+\$\$$/.test(trimmed)) {
        closeAll();
        if (trimmed.includes('Kills') && trimmed.includes('Suicides')) {
          html.push('<div class="formula-box">单局原始分 = 3.0 × Kills + 4.0 × [(N − Rank) / (N − 1)]<sup>1.5</sup> × k<sub>timeout</sub> + 2.0 × (T<sub>alive</sub> / T<sub>game</sub>) − 1.0 × Dead − 1.5 × Suicides</div>');
        } else {
          html.push(`<div class="formula-box">${trimmed.slice(2, -2)}</div>`);
        }
        continue;
      }
      if (/^\|.*\|$/.test(trimmed)) {
        if (listTag) { html.push(`</${listTag}>`); listTag = ''; }
        const cells = trimmed.slice(1, -1).split('|').map(c => c.trim());
        if (cells.every(c => /^:?-{2,}:?$/.test(c))) continue;
        if (!inTable) {
          inTable = true;
          html.push(`<table><thead><tr>${cells.map(c => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>`);
        } else {
          html.push(`<tr>${cells.map(c => `<td>${inline(c)}</td>`).join('')}</tr>`);
        }
        continue;
      }
      if (inTable) { html.push('</tbody></table>'); inTable = false; }

      if (/^&gt;\s?/.test(trimmed)) {
        closeAll();
        html.push(`<blockquote>${inline(trimmed.replace(/^&gt;\s?/, ''))}</blockquote>`);
      } else if (/^###\s+/.test(trimmed)) {
        closeAll();
        html.push(`<h3>${inline(trimmed.replace(/^###\s+/, ''))}</h3>`);
      } else if (/^##\s+/.test(trimmed)) {
        closeAll();
        html.push(`<h2>${inline(trimmed.replace(/^##\s+/, ''))}</h2>`);
      } else if (/^#\s+/.test(trimmed)) {
        closeAll();
        html.push(`<h1>${inline(trimmed.replace(/^#\s+/, ''))}</h1>`);
      } else if (/^\s*\d+\.\s+/.test(l)) {
        if (listTag !== 'ol') { closeAll(); listTag = 'ol'; html.push('<ol>'); }
        html.push(`<li>${inline(l.replace(/^\s*\d+\.\s+/, ''))}</li>`);
      } else if (/^\s*[-*]\s+/.test(l)) {
        if (listTag !== 'ul') { closeAll(); listTag = 'ul'; html.push('<ul>'); }
        html.push(`<li>${inline(l.replace(/^\s*[-*]\s+/, ''))}</li>`);
      } else if (/^---+$/.test(trimmed)) {
        closeAll();
        html.push('<hr/>');
      } else if (!trimmed) {
        closeAll();
      } else {
        closeAll();
        html.push(`<p>${inline(trimmed)}</p>`);
      }
    }
    closeAll();
    return html.join('\n');
  }

  const LOADING_PALETTE = [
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

  function getSeatPaletteColor(idx) {
    let pct;
    if (idx < LOADING_PALETTE.length) {
      pct = LOADING_PALETTE[idx];
    } else {
      const hue = (18 + (idx - 10) * 137.508) % 360;
      const s = 0.85, l = 0.58;
      const c = (1 - Math.abs(2 * l - 1)) * s;
      const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
      const m = l - c / 2;
      let r = 0, g = 0, b = 0;
      if (hue < 60) [r, g, b] = [c, x, 0];
      else if (hue < 120) [r, g, b] = [x, c, 0];
      else if (hue < 180) [r, g, b] = [0, c, x];
      else if (hue < 240) [r, g, b] = [0, x, c];
      else if (hue < 300) [r, g, b] = [x, 0, c];
      else [r, g, b] = [c, 0, x];
      pct = [Math.round((r + m) * 100), Math.round((g + m) * 100), Math.round((b + m) * 100)];
    }
    const r = Math.round(pct[0] * 2.55);
    const g = Math.round(pct[1] * 2.55);
    const b = Math.round(pct[2] * 2.55);
    return {
      rgb: `rgb(${r}, ${g}, ${b})`,
      glow: `rgba(${r}, ${g}, ${b}, 0.34)`,
    };
  }

  function buildTankPreviewSvg(rgb, skinUrl = null) {
    if (skinUrl) {
      return `
        <svg class="load-tank-svg" viewBox="0 0 110 78" aria-hidden="true">
          <circle cx="48" cy="39" r="32" fill="none" stroke="rgba(240, 164, 58,0.16)" stroke-width="1" stroke-dasharray="4 4"/>
          <g transform="translate(16, 7)">
            <rect x="13" y="17" width="38" height="30" rx="2" fill="${rgb}"/>
            <image href="${escapeHtml(skinUrl)}" x="0" y="0" width="64" height="64" style="image-rendering:pixelated"/>
            <rect x="36" y="30" width="24" height="4" rx="1" fill="#e6e6e8"/>
          </g>
        </svg>
      `;
    }
    return `
      <svg class="load-tank-svg" viewBox="0 0 110 78" aria-hidden="true">
        <defs>
          <linearGradient id="hullGrad" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stop-color="#2a2a2d"/>
            <stop offset="100%" stop-color="#090d16"/>
          </linearGradient>
        </defs>
        <circle cx="48" cy="39" r="32" fill="none" stroke="rgba(240, 164, 58,0.16)" stroke-width="1" stroke-dasharray="4 4"/>
        <rect x="18" y="12" width="56" height="12" rx="3" fill="#1b1b1d" stroke="#5e5e64" stroke-width="1.4"/>
        <rect x="18" y="54" width="56" height="12" rx="3" fill="#1b1b1d" stroke="#5e5e64" stroke-width="1.4"/>
        <line x1="25" y1="13" x2="25" y2="23" stroke="#e8f5a3" stroke-opacity="0.45" stroke-width="1.4"/>
        <line x1="36" y1="13" x2="36" y2="23" stroke="#e8f5a3" stroke-opacity="0.45" stroke-width="1.4"/>
        <line x1="47" y1="13" x2="47" y2="23" stroke="#e8f5a3" stroke-opacity="0.45" stroke-width="1.4"/>
        <line x1="58" y1="13" x2="58" y2="23" stroke="#e8f5a3" stroke-opacity="0.45" stroke-width="1.4"/>
        <line x1="25" y1="55" x2="25" y2="65" stroke="#e8f5a3" stroke-opacity="0.45" stroke-width="1.4"/>
        <line x1="36" y1="55" x2="36" y2="65" stroke="#e8f5a3" stroke-opacity="0.45" stroke-width="1.4"/>
        <line x1="47" y1="55" x2="47" y2="65" stroke="#e8f5a3" stroke-opacity="0.45" stroke-width="1.4"/>
        <line x1="58" y1="55" x2="58" y2="65" stroke="#e8f5a3" stroke-opacity="0.45" stroke-width="1.4"/>
        <rect x="21" y="21" width="50" height="36" rx="5" fill="url(#hullGrad)" stroke="${rgb}" stroke-width="2.4"/>
        <rect x="27" y="26" width="38" height="26" rx="3" fill="${rgb}" fill-opacity="0.16" stroke="#f0a43a" stroke-opacity="0.55" stroke-width="1"/>
        <rect x="52" y="34" width="44" height="10" rx="3" fill="#2a2a2d" stroke="${rgb}" stroke-width="1.8"/>
        <rect x="90" y="32.5" width="7" height="13" rx="2" fill="#f0a43a"/>
        <circle cx="46" cy="39" r="13" fill="#1b1b1d" stroke="${rgb}" stroke-width="2.2"/>
        <circle cx="46" cy="39" r="5" fill="#f0a43a"/>
      </svg>
    `;
  }

  function resetOverlayBanner() {
    const banner = $('gameOverlayBanner');
    if (!banner) return;
    banner.classList.add('hidden');
    banner.classList.remove('is-finale', 'is-lose');
    banner.innerHTML = '';
  }

  function hideMatchLoadingStage() {
    $('matchLoadingStage')?.classList.add('hidden');
    $('loadingLiveActions')?.classList.add('hidden');
    $('matchLiveShell')?.classList.remove('hidden');
    state.loadingRosterSig = '';
  }

  function showMatchLoadingStage(info = {}) {
    const stage = $('matchLoadingStage');
    const liveShell = $('matchLiveShell');
    if (!stage || !liveShell) return;
    liveShell.classList.add('hidden');
    stage.classList.remove('hidden');

    const room = state.room;
    const rNo = info.roundNo || room?.currentRound || 1;
    const maxR = room?.maxRounds || 4;
    const gNo = info.gameNo || 1;
    const totG = info.totalGames || room?.gamesPerRound || 10;
    const isOt = Boolean(info.isOvertime);
    const effBoard = room?.effectiveBoard || { cols: 9, rows: 9 };
    const occupied = (room?.seats || []).filter(s => s.occupied);

    const eyebrow = $('loadingRoundEyebrow');
    if (eyebrow) {
      eyebrow.textContent = isOt ? '加时赛载入中' : '对局载入中';
    }
    const titleEl = $('loadingRoundTitle');
    if (titleEl) {
      titleEl.textContent = isOt
        ? `第 ${rNo} 轮 · 第 ${gNo}/${totG} 局 骤死加时推演`
        : `第 ${rNo} 轮 · 第 ${gNo}/${totG} 局`;
    }
    const metaEl = $('loadingMetaLine');
    if (metaEl) {
      const magOn = Boolean(room?.config?.magazineOn);
      const pwrTag = magOn ? ' · 战术有限弹仓赛(6发)' : (room?.config?.powerupsOn !== false ? ' · 标准道具赛' : ' · 无道具纯主炮');
      const otTag = room?.config?.overtimeOn !== false ? ` · 平局缩圈加时 ${room?.config?.overtimeMaxSec || 45}s` : '';
      metaEl.textContent = `地形 ${effBoard.cols}×${effBoard.rows} · ${occupied.length} 名选手同台推演${pwrTag}${otTag}`;
    }

    const rosterGrid = $('loadingRosterGrid');
    if (rosterGrid) {
      const standingMap = new Map((room?.standings || []).map(st => [st.seatId, st]));
      const sig = `${rNo}:${room?.mySeatId || 0}:` + occupied.map(s => `${s.seatId}:${s.tankName}:${s.baseModel}:${s.currentVersion}:${s.iterationNote}:${s.skinUrl || ''}`).join('|');
      if (sig !== state.loadingRosterSig) {
        state.loadingRosterSig = sig;
        rosterGrid.classList.toggle('compact-grid', occupied.length >= 9);
        rosterGrid.innerHTML = occupied.map((s, idx) => {
          const pal = getSeatPaletteColor(idx);
          const isMe = s.seatId === room?.mySeatId;
          const stRow = standingMap.get(s.seatId);
          const rankHtml = stRow ? `<span>总榜 #${stRow.overallRank} · ${stRow.totalScore}分</span>` : '';
          const bio = s.iterationNote || (s.currentVersion === 0 ? '初版出战代码已通过 3 秒迷宫体检' : `第 ${s.currentVersion} 轮进化版本就绪`);
          const speedTxt = s.preflight?.avgMs != null ? `${s.preflight.avgMs} ms/帧` : '已通过沙盒预检';
          return `
            <div class="load-hero-card ${isMe ? 'me' : ''}" style="--seat-color:${pal.rgb};--seat-glow:${pal.glow}">
              <div class="load-card-top">
                <span class="load-seat-tag">#${s.seatId} · v${s.currentVersion}${s.isHost ? ' · 房主' : ''}${isMe ? ' · 我' : ''}</span>
                <span class="load-model-pill" title="${escapeHtml(s.baseModel)}">${escapeHtml(s.baseModel)}</span>
              </div>
              <div class="load-tank-stage">${buildTankPreviewSvg(pal.rgb, s.skinUrl)}</div>
              <div class="load-tank-name" title="${escapeHtml(s.tankName)}">${escapeHtml(s.tankName)}</div>
              <div class="load-pilot-line">
                <span class="load-pilot-name">共创者：${escapeHtml(s.nickname)}</span>
                ${rankHtml}
              </div>
              <div class="load-bio" title="${escapeHtml(bio)}">${escapeHtml(bio)}</div>
              <div class="load-card-foot">
                <span>${speedTxt}</span>
                <span class="load-ready-dot">算法已装载</span>
              </div>
            </div>
          `;
        }).join('');
      }
    }

    let pct = 5;
    const otMax = room?.config?.overtimeMaxSec || 45;
    if (isOt) {
      pct = Math.min(99, 86 + Math.round(((Number(info.simSec) || 0) / Math.max(1, otMax)) * 13));
    } else if (info.simSec != null && info.maxGameSec) {
      pct = Math.min(98, Math.max(6, Math.round((Number(info.simSec) / Math.max(1, Number(info.maxGameSec))) * 100)));
    }

    const pctEl = $('loadingPercent');
    const fillEl = $('loadingProgressFill');
    if (pctEl) pctEl.textContent = `${pct}%`;
    if (fillEl) {
      fillEl.style.width = `${pct}%`;
      fillEl.classList.toggle('overtime', isOt);
    }
  }

  function connectWs(code, token) {
    if (state.ws) {
      try { state.ws.close(); } catch (_) {}
    }
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/ws?code=${encodeURIComponent(code)}&token=${encodeURIComponent(token)}`);
    state.ws = ws;

    ws.onmessage = ev => {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'room_state') {
        onRoomState(msg.data);
      } else if (msg.type === 'game_preparing') {
        if (state.replayMode) return;
        stopPlayerLoop();
        showView('viewMatch');
        $('matchStageBadge').textContent = `第 ${msg.roundNo}/${state.room?.maxRounds || 4} 轮 · 第 ${msg.gameNo}/${msg.totalGames} 局`;
        $('matchClock').textContent = '0.0s';
        showMatchLoadingStage({ roundNo: msg.roundNo, gameNo: msg.gameNo, totalGames: msg.totalGames });
      } else if (msg.type === 'game_progress') {
        if (state.replayMode) return;
        showMatchLoadingStage({
          roundNo: msg.roundNo,
          gameNo: msg.gameNo,
          totalGames: msg.totalGames,
          simSec: msg.simSec,
          maxGameSec: msg.maxGameSec,
          isOvertime: !!msg.isOvertime,
        });
      } else if (msg.type === 'game_prefetched') {
        const pkKey = `${msg.roundNo}:${msg.gameNo}`;
        if (!state.localPackCache.has(pkKey) && !state.prefetchingKeys.has(pkKey) && msg.liveUrl) {
          state.prefetchingKeys.add(pkKey);
          api(msg.liveUrl)
            .then(pack => {
              if (pack && !pack.isPartialIntro) state.localPackCache.set(pkKey, pack);
            })
            .catch(() => {})
            .finally(() => state.prefetchingKeys.delete(pkKey));
        }
      } else if (msg.type === 'game_init') {
        cancelActiveVideoExport();
        clearLiveSeriesTimers();
        state.liveSeries = null;
        state.replayMode = false;
        state.liveHeader = msg.data;
        state.liveFrame = null;
        state.killFeed = [];
        state.feedEvents = [];
        player.paused = false;
        resetOverlayBanner();
        $('highlightToastBar')?.classList.add('hidden');
        hideMatchLoadingStage();
        showView('viewMatch');
        renderMatchHeader();
        initTelemetryDom(state.liveHeader);
        renderKillFeed();
        window.ArenaRenderer?.resetEffects(state.liveHeader);
        renderXRayHudBar();
        if (msg.sync) {
          startSyncedGamePlayer(msg.data, msg.sync, msg.introPack || null);
        }
      } else if (msg.type === 'playback_sync') {
        if (!state.replayMode && player.gameKey && msg.roundNo === state.liveHeader?.roundNo && msg.gameNo === state.liveHeader?.gameNo) {
          applyPlaybackSync(msg);
        }
      } else if (msg.type === 'game_frame') {
        if (state.replayMode) return;
        // Fallback immediate draw before compressed pack finishes downloading
        if (!player.pack || !player.pack.frames?.length) {
          state.liveFrame = msg.frame;
          window.renderArenaCanvas($('arenaCanvas'), state.liveHeader, state.liveFrame);
          renderMatchTelemetry();
        }
      } else if (msg.type === 'game_end') {
        if (state.replayMode) return;
        const d = msg.data;
        state.localSummaryCache.set(`${d.roundNo}:${d.gameNo}`, d);
        if (state.room && Array.isArray(d.liveStandings)) {
          state.room.standings = d.liveStandings;
        }
        state.killFeed = d.killFeed || [];
        if (Array.isArray(d.events) && d.events.length) {
          state.feedEvents = d.events.map(ev => formatFeedEvent(ev, state.liveHeader));
        } else if (!state.feedEvents.length && state.killFeed.length) {
          state.feedEvents = state.killFeed.map(k => formatFeedEvent({ type: 'kill', ...k }, state.liveHeader));
        }
        renderKillFeed();
        if (player.pack && player.pack.frames.length) {
          flushRemainingSfx();
          const last = getUnpackedFrame(player.pack.frames.length - 1);
          stopPlayerLoop();
          if (last) {
            state.liveFrame = decorateFrameWithWalls(last);
            window.renderArenaCanvas($('arenaCanvas'), state.liveHeader, state.liveFrame);
            renderMatchTelemetry();
          }
        }
        const winRow = (d.standings || []).find(s => s.won);
        const winPlayer = state.liveHeader?.players?.find(p => p.seatId === winRow?.seatId);
        const banner = $('gameOverlayBanner');
        banner.classList.remove('is-finale', 'is-lose');
        banner.textContent = d.timedOut
          ? `第 ${d.gameNo} 局到达时限（判平局·存活顺位分减半）`
          : winPlayer
            ? `${d.overtime ? '加时决胜者' : `第 ${d.gameNo} 局胜者`}：${winPlayer.tankName}（+${winRow.score} 分）`
            : `第 ${d.gameNo} 局同归于尽平局`;
        banner.classList.remove('hidden');
      } else if (msg.type === 'round_complete') {
        toast(`第 ${msg.completedRound} 轮（${state.room?.gamesPerRound || 10} 局）结束，已解锁专属战报诊断包，进入第 ${msg.nextRound} 轮迭代期。`);
      } else if (msg.type === 'all_ready') {
        toast(`第 ${msg.roundNo} 轮全员已就绪，房主可随时开战`);
      } else if (msg.type === 'rules_updated') {
        const modeTxt = msg.powerupsOn ? '标准道具赛（随机刷新特殊武器）' : '无道具纯主炮赛（禁用全部道具）';
        const resetTxt = msg.resetReadyCount > 0 ? '，已重置准备状态请确认出战代码' : '';
        toast(`房主已将房间武器规则切换为【${modeTxt}】${resetTxt}`);
      } else if (msg.type === 'match_complete') {
        toast(`全 4 轮（${(state.room?.gamesPerRound || 10) * 4} 局）完赛，已生成最终战绩榜并解锁源码进化审计。`);
      } else if (msg.type === 'error') {
        toast(msg.message, true);
      }
    };

    ws.onclose = ev => {
      if (ev && (ev.code === 4001 || ev.code === 4004)) {
        if (state.code || state.token) {
          clearSavedSession(state.code);
          resetToEntryView('已离开房间，占位已清理，请重新输入房间号进入');
        }
        return;
      }
      if (state.code && state.token) {
        setTimeout(() => {
          if (state.code && state.token) connectWs(state.code, state.token);
        }, 2000);
      }
    };
  }

  function onRoomState(room) {
    state.ladderReplay = false;
    state.room = room;
    state.role = room.mySeatId ? 'player' : 'spectator';
    if (room.phase === 'ROUND_RUNNING' && room.liveHeader && !state.liveHeader) {
      state.liveHeader = room.liveHeader;
    }
    $('roomHeaderInfo').classList.remove('hidden');
    $('btnLeaveRoom').classList.remove('hidden');
    $('hdrRoomCode').textContent = room.code;

    const phaseText = {
      LOBBY: `第 1 轮备战 (v0)`,
      ROUND_RUNNING: `第 ${room.currentRound}/${room.maxRounds} 轮激战中`,
      ITERATING: `第 ${room.currentRound} 轮迭代期 (v${room.currentRound - 1})`,
      FINISHED: `已完赛 (4/4 轮)`,
    }[room.phase] || room.phase;
    $('hdrPhaseBadge').textContent = phaseText;

    if (room.phase === 'LOBBY' || room.phase === 'ITERATING') {
      if (!state.replayMode) showView('viewLobby');
      renderLobby(room);
    } else if (room.phase === 'ROUND_RUNNING') {
      if (!state.replayMode) {
        showView('viewMatch');
        if (!room.liveHeader && !state.liveHeader) {
          showMatchLoadingStage({ roundNo: room.currentRound, gameNo: 1, totalGames: room.gamesPerRound });
        } else {
          hideMatchLoadingStage();
        }
      }
      renderMatchHeader();
    } else if (room.phase === 'FINISHED') {
      if (!state.replayMode) showView('viewResults');
      renderResults(room);
    }
  }

  function applyLobbyTabVisibility(hasCompletedRounds) {
    const tabsBar = $('lobbyLeftTabs');
    const standingsBox = $('lobbyStandingsBox');
    const seatsPane = $('lobbySeatsPane');
    const replayBox = $('prevRoundReplayBox');
    if (!hasCompletedRounds) {
      tabsBar?.classList.add('hidden');
      standingsBox?.classList.add('hidden');
      replayBox?.classList.add('hidden');
      seatsPane?.classList.remove('hidden');
      return;
    }
    tabsBar?.classList.remove('hidden');
    const active = ['standings', 'seats', 'replay'].includes(state.lobbyLeftTab) ? state.lobbyLeftTab : 'standings';
    document.querySelectorAll('[data-lobby-tab]').forEach(b => {
      b.classList.toggle('active', b.dataset.lobbyTab === active);
    });
    standingsBox?.classList.toggle('hidden', active !== 'standings');
    seatsPane?.classList.toggle('hidden', active !== 'seats');
    replayBox?.classList.toggle('hidden', active !== 'replay');
  }

  document.querySelectorAll('[data-lobby-tab]').forEach(btn => {
    btn.onclick = () => {
      state.lobbyLeftTab = btn.dataset.lobbyTab || 'standings';
      applyLobbyTabVisibility(Boolean(state.room?.completedRounds?.length));
    };
  });

  function renderLobby(room) {
    const targetVer = room.currentRound - 1;
    const effBoard = room.effectiveBoard || { cols: 9, rows: 9 };
    const otMax = room.config.overtimeMaxSec || 45;
    const isLobby = room.phase === 'LOBBY';
    $('lobbyTitle').textContent = isLobby
      ? `第 1 轮备战室`
      : `第 ${room.currentRound} 轮迭代期`;

    const metaPills = $('lobbyMetaPills');
    if (metaPills) {
      const pwrOn = room.config.powerupsOn !== false;
      const magOn = Boolean(room.config.magazineOn);
      const pills = [
        `<span class="meta-pill accent">${room.gamesPerRound} 局/轮</span>`,
        magOn
          ? `<span class="meta-pill warn">战术有限弹仓（6发 + 2.6s空仓装填）</span>`
          : pwrOn
            ? `<span class="meta-pill">标准道具赛（含3s落点预告）</span>`
            : `<span class="meta-pill pure">无道具 · 纯主炮</span>`,
        `<span class="meta-pill">常规 ${room.config.maxGameSec}s</span>`,
        `<span class="meta-pill">地形 ${effBoard.cols}×${effBoard.rows}</span>`,
      ];
      if (room.config.overtimeOn !== false) {
        pills.push(`<span class="meta-pill">${pwrOn ? `平局加时 ${otMax}s` : `纯主炮缩圈加时 ${otMax}s`}</span>`);
      }
      if (!isLobby) {
        pills.push(`<span class="meta-pill">仅限使用官方战报</span>`);
      }
      metaPills.innerHTML = pills.join('');
    }

    $('lobbySubtitle').textContent = isLobby
      ? `上传通过 3 秒沙盒体检的单文件 JS 算法并点击「准备」即可开战。`
      : `倒计时结束前提交新版算法或沿用上一版代码，超时未传将自动沿用上版。`;

    // Timer
    if (room.phase === 'ITERATING' && room.iterationDeadline) {
      $('iterTimerBox').classList.remove('hidden');
      clearInterval(state.timerInterval);
      const updateTick = () => {
        const rem = Math.max(0, Math.floor((room.iterationDeadline - Date.now()) / 1000));
        const mm = String(Math.floor(rem / 60)).padStart(2, '0');
        const ss = String(rem % 60).padStart(2, '0');
        $('iterCountdown').textContent = `${mm}:${ss}`;
      };
      updateTick();
      state.timerInterval = setInterval(updateTick, 1000);
    } else {
      $('iterTimerBox').classList.add('hidden');
      clearInterval(state.timerInterval);
    }

    // Host controls
    if (room.isHost) {
      $('hostCapacityControls').classList.remove('hidden');
      $('hostPowerupControls')?.classList.toggle('hidden', !isLobby);
      if ($('selHostPowerups')) {
        $('selHostPowerups').value = room.config.magazineOn ? 'mag' : (room.config.powerupsOn !== false ? 'on' : 'off');
      }
      $('hostMapControls')?.classList.remove('hidden');
      if ($('selHostMapSize')) $('selHostMapSize').value = room.config.mapSize || 'auto';
      $('btnStartRound').classList.remove('hidden');
      $('capDisplay').textContent = `${room.seatCapacity} 席`;
      $('btnCapMinus').disabled = room.seatCapacity <= Math.max(2, room.occupiedCount);
      $('btnCapPlus').disabled = room.seatCapacity >= 32;
      $('btnStartRound').textContent = `开始第 ${room.currentRound} 轮战斗（${room.gamesPerRound} 局）`;
      const occupiedSeats = room.seats.filter(s => s.occupied);
      const allReadyLobby = occupiedSeats.length >= 2 && occupiedSeats.every(s => s.ready);
      $('btnStartRound').disabled = occupiedSeats.length < 2 || (isLobby && !allReadyLobby);
    } else {
      $('hostCapacityControls').classList.add('hidden');
      $('hostPowerupControls')?.classList.add('hidden');
      $('hostMapControls')?.classList.add('hidden');
      $('btnStartRound').classList.add('hidden');
    }

    const occupiedSeatsAll = room.seats.filter(s => s.occupied);
    const readyCount = occupiedSeatsAll.filter(s => s.ready).length;
    $('lobbyCounts').textContent = `已入座 ${room.occupiedCount}/${room.seatCapacity} · 已准备 ${readyCount}/${occupiedSeatsAll.length} · 观战 ${room.spectatorCount}`;
    if ($('btnLobbyTabSeats')) {
      $('btnLobbyTabSeats').textContent = `席位进度 (${readyCount}/${occupiedSeatsAll.length})`;
    }

    // Seats grid
    const standingMap = new Map((room.standings || []).map(st => [st.seatId, st]));
    const hasCompletedRounds = Boolean(room.completedRounds?.length);
    const grid = $('seatsGrid');
    grid.innerHTML = '';
    let occupiedColorIdx = 0;
    for (const s of room.seats) {
      const card = document.createElement('div');
      const isMe = s.seatId === room.mySeatId;
      card.className = `seat-card ${s.occupied ? 'occupied' : 'empty'} ${isMe ? 'me' : ''} ${s.ready ? 'ready' : ''}`;
      if (!s.occupied) {
        card.innerHTML = `<div class="seat-top"><span class="seat-num">席位 #${s.seatId}</span><span class="badge">空位</span></div><div class="muted small">等待共创者通过房间号加入...</div>`;
      } else {
        const pal = getSeatPaletteColor(occupiedColorIdx++);
        card.style.setProperty('--seat-color', pal.rgb);
        card.style.setProperty('--seat-glow', pal.glow);
        const pfBadge = s.preflight
          ? (s.preflight.ok
            ? `<span class="badge ok">体检通过 ${s.preflight.avgMs}ms</span>`
            : `<span class="badge err">体检未过</span>`)
          : `<span class="badge">未上传</span>`;
        const shareBadge = s.shareSourceAfterMatch
          ? `<span class="badge ok">赛后公开源码</span>`
          : `<span class="badge lock">赛后源码保密</span>`;
        const readyBadge = s.ready ? `<span class="badge ok">已准备</span>` : `<span class="badge">未准备</span>`;
        const stRow = hasCompletedRounds ? standingMap.get(s.seatId) : null;
        const rankPill = stRow
          ? `<span class="badge seat-rank-pill">#${stRow.overallRank} · ${stRow.totalScore}分</span>`
          : '';
        card.innerHTML = `
          <div class="seat-top">
            <span class="seat-num">#${s.seatId} ${s.nickname}${s.isHost ? ' (房主)' : ''}${isMe ? ' (我)' : ''}</span>
            <span style="display:inline-flex;gap:5px;align-items:center">${rankPill}${readyBadge}</span>
          </div>
          <div style="font-weight:800;font-size:15px">${escapeHtml(s.tankName)}</div>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <span class="badge model">${escapeHtml(s.baseModel)}</span>
            <span class="badge">v${s.currentVersion} ${escapeHtml(s.diffLabel || '')}</span>
            ${pfBadge}
            ${shareBadge}
          </div>
          <div class="muted small">${escapeHtml(s.iterationNote || (s.currentVersion === 0 ? '暂无简介' : '待补充本轮优化说明'))}</div>
        `;
      }
      grid.appendChild(card);
    }

    // Personal bench
    const mySeat = room.seats.find(s => s.seatId === room.mySeatId);
    if ($('benchVerTag')) {
      $('benchVerTag').textContent = isLobby ? 'v0 初版' : `v${targetVer} 进化版`;
    }
    if (!mySeat) {
      $('spectatorNotice').classList.remove('hidden');
      $('benchForm').classList.add('hidden');
    } else {
      $('spectatorNotice').classList.add('hidden');
      $('benchForm').classList.remove('hidden');
      if (!$('inpTankName').dataset.dirty) $('inpTankName').value = mySeat.tankName;
      if (room.phase === 'ITERATING') {
        $('diagnosticPanel').classList.remove('hidden');
        $('benchStep2Head')?.classList.remove('hidden');
        $('diagRoundTag').textContent = `基于第 1–${room.currentRound - 1} 轮`;
      } else {
        $('diagnosticPanel').classList.add('hidden');
        $('benchStep2Head')?.classList.add('hidden');
      }
      if ($('lblIterNote')) {
        $('lblIterNote').textContent = isLobby ? '坦克简介 / 战术思路' : '本轮优化说明（做了哪些改动）';
      }
      if ($('inpIterNote')) {
        const pwrOn = room.config.powerupsOn !== false;
        $('inpIterNote').placeholder = isLobby
          ? '例如：主打 2 跳反弹预判与边缘走位避弹'
          : (pwrOn
            ? `例如：v${targetVer} 修复炮口贴墙自杀，优化残局激光预判`
            : `例如：v${targetVer} 修复炮口贴墙自杀，优化 3 跳反弹封路与自身弹道限额`);
      }

      const btnReady = $('btnToggleReady');
      btnReady.disabled = !mySeat.hasCurrentRoundCode || !mySeat.preflight?.ok;
      btnReady.textContent = mySeat.ready
        ? `已准备 v${targetVer}（点击取消）`
        : `确认准备出战第 ${room.currentRound} 轮`;
    }

    // Completed rounds: standings dashboard (current + prior rounds) & per-round export/replay
    if (hasCompletedRounds) {
      const lastR = room.completedRounds[room.completedRounds.length - 1].roundNo;
      if (lastR !== state.lastKnownCompletedRound) {
        state.lastKnownCompletedRound = lastR;
        state.lobbyStandingsTab = 'total';
        state.lobbyLeftTab = 'standings';
      }
      if ($('lobbyStandingsTitle')) {
        $('lobbyStandingsTitle').textContent = lastR > 1
          ? `战绩总览 · 已完赛第 1–${lastR} 轮（本轮第 ${lastR} 轮）`
          : `战绩总览 · 已完赛第 1 轮`;
      }
      renderRoundStandingsPanel({
        tabsEl: $('lobbyRoundTabs'),
        bodyEl: $('lobbyStandingsBody'),
        room,
        includeTotalTab: true,
        activeTab: state.lobbyStandingsTab,
        onSelectTab: tab => {
          state.lobbyStandingsTab = tab;
          renderLobby(state.room);
        },
      });

      const cacheInfo = getRoundCacheInfo(room, lastR);
      $('lobbyExportTitle').textContent = `第 ${lastR} 轮回放与导出`;
      $('lobbyRoundCacheStatus').textContent = `已缓存 ${cacheInfo.cachedGames.length}/${cacheInfo.totalGames} 局`;
      if ($('btnLobbyTabReplay')) {
        $('btnLobbyTabReplay').textContent = `回放与导出 (${cacheInfo.cachedGames.length}/${cacheInfo.totalGames})`;
      }
      if ($('btnExportLobbyReplayHtml')) {
        $('btnExportLobbyReplayHtml').textContent = `下载第 ${lastR} 轮回放 (.html)`;
      }
      $('btnExportLobbyRoundJson').textContent = `导出第 ${lastR} 轮帧数据 (.json)`;
      $('btnExportLobbyRoundMd').textContent = `文字战报 (.md)`;
      renderReplayPickerInto($('replayPicker'), room);
    }
    applyLobbyTabVisibility(hasCompletedRounds);
  }

  function isHeaderPureMode(h) {
    if (!h) return false;
    if (h.powerupsOn === false || h.ladderMode === 'pure') return true;
    if (h.powerupsOn === true) return false;
    return !state.ladderReplay && state.room?.config?.powerupsOn === false;
  }

  function renderMatchHeader() {
    const ls = state.liveSeries;
    const h = state.liveHeader || state.room?.liveHeader;
    if (!h && !ls) return;
    const isPure = h ? isHeaderPureMode(h) : Boolean(ls?.job?.powerupsOn === false);
    const isMag = h ? Boolean(h.magazineOn) : Boolean(ls?.job?.magazineOn);
    const modeSuffix = isMag ? ' · 战术有限弹仓' : (isPure ? ' · 无道具纯主炮' : '');

    if (ls) {
      const j = ls.job || {};
      const tagMode = isMag ? '（弹仓）' : isPure ? '（无道具）' : '';
      if (ls.kind === 'ladder') {
        const prefix = ls.isOwner ? '攻擂实况' : '围观攻擂';
        const cW = ls.finishedPlayback ? (j.challengerWins ?? ls.watchedWins.challenger) : ls.watchedWins.challenger;
        const dW = ls.finishedPlayback ? (j.defenderWins ?? ls.watchedWins.defender) : ls.watchedWins.defender;
        const swapTxt = h?.swapped ? ' · 换边' : '';
        $('matchStageBadge').textContent = `🔴 ${prefix}${tagMode} · ${j.challengerNickname || '攻方'} ${cW} : ${dW} ${j.defenderDisplayTank || j.defenderNickname || '守方'} · 第 ${ls.currentGameNo}/${j.maxGames || 10} 局${swapTxt}`;
      } else {
        const prefix = ls.isOwner ? '九人混战实况' : '围观九人混战';
        $('matchStageBadge').textContent = `🔴 ${prefix}${tagMode} · 第 ${ls.currentGameNo}/${j.rounds || h?.totalGames || 9} 局`;
      }
    } else {
      $('matchStageBadge').textContent = state.replayReturnView === 'viewFfaLadder'
        ? `九人混战${isMag ? '(弹仓)' : isPure ? '(无道具)' : ''} 60fps回放 · 第 ${h.gameNo}/${h.totalGames || 9} 局`
        : state.ladderReplay
        ? `天梯${isMag ? '（弹仓）' : isPure ? '（无道具）' : ''}回放 · 第 ${h.gameNo}/${h.totalGames || 10} 局${h.swapped ? '（换边）' : ''}`
        : state.replayMode
        ? `本地录像回放 R${h.roundNo} · G${h.gameNo}`
        : `第 ${h.roundNo}/${state.room?.maxRounds || 4} 轮 · 第 ${h.gameNo}/${h.totalGames} 局`;
    }
    if (h) {
      $('matchSeed').textContent = `Seed #${h.seed} · ${h.cols}×${h.rows}${modeSuffix}`;
    }

    const isHost = !!state.room?.isHost;
    const isLocalCtrl = Boolean(state.replayMode || ls);
    document.querySelectorAll('.replay-only-speed').forEach(b => {
      const spd = Number(b.dataset.speed);
      const show = state.replayMode || (Boolean(ls) && spd >= 8);
      b.classList.toggle('hidden', !show);
    });
    document.querySelectorAll('.speed-btn').forEach(b => {
      b.disabled = !isHost && !isLocalCtrl;
      const targetSpd = isLocalCtrl ? player.speed : (state.room?.playbackSpeed || 1);
      b.classList.toggle('active', Number(b.dataset.speed) === targetSpd);
    });
    const skipBtn = $('btnSkipGame');
    if (skipBtn) {
      skipBtn.classList.toggle('hidden', ls ? Boolean(ls.finishedPlayback) : (state.replayMode || !isHost));
      skipBtn.textContent = ls ? '下一局 ⏭' : '跳至本局结算';
    }
    $('btnFastSettleLive')?.classList.toggle('hidden', !(ls && !ls.finishedPlayback));
    $('btnExportReplayVideo')?.classList.toggle('hidden', !state.replayMode);
    $('replayScrubBar')?.classList.toggle('hidden', !state.replayMode);
    const exitBtn = $('btnExitReplay');
    exitBtn.classList.toggle('hidden', !(state.replayMode || ls));
    exitBtn.textContent = ls
      ? (ls.isOwner && !ls.finishedPlayback ? '后台推演并返回' : (ls.kind === 'ffa' ? '返回九人混战榜' : '返回天梯'))
      : state.replayReturnView === 'viewFfaLadder'
        ? '返回九人混战榜'
        : state.ladderReplay
          ? '返回天梯'
          : state.room?.phase === 'FINISHED'
            ? '返回结算总榜'
            : '返回迭代大厅';
  }

  function seatRgbCss(header, seatId) {
    if (window.ArenaRenderer?.seatColorCss) {
      return window.ArenaRenderer.seatColorCss(header, seatId, 1.0);
    }
    const col = header.rosterColors?.[seatId] || [60, 70, 90];
    return `rgb(${Math.round(col[0] * 2.55)},${Math.round(col[1] * 2.55)},${Math.round(col[2] * 2.55)})`;
  }

  function formatFeedEvent(ev, header) {
    const pMap = Object.fromEntries((header?.players || []).map(p => [p.seatId, p.tankName]));
    const wMeta = window.ArenaRenderer?.WEAPON_META || {};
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
      const s1 = nameOf(ev.survivors?.[0]), s2 = nameOf(ev.survivors?.[1]);
      const text = `决胜残局 1v1：${s1} vs ${s2}`;
      return { t: ev.t, tStr, kind: 'clutch', css: 'feed-clutch', color: '#f08a3a', text, highlight: text };
    }
    if (ev.type === 'wallbreak') {
      const text = `${nameOf(ev.seatId)} 破墙开通新通道`;
      return { t: ev.t, tStr, kind: 'wallbreak', css: 'feed-wallbreak', color: '#4aa8d8', text, highlight: '' };
    }
    if (ev.type === 'overtime') {
      const isPure = isHeaderPureMode(header);
      const otLabel = isPure ? '纯主炮缩圈决胜加时赛' : '高爆缩圈加时赛';
      const text = `拖入平局，剩余 ${ev.survivors?.length || 2} 辆坦克进入 ${ev.cols}×${ev.rows} ${otLabel}`;
      return { t: ev.t, tStr, kind: 'overtime', css: 'feed-overtime', color: '#e5534b', text, highlight: text };
    }

    // Default: kill / suicide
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

  function computeLiveStandings(header, frame, killFeedSoFar) {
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

    const baseScoreMap = Object.fromEntries((state.room?.standings || []).map(s => [s.seatId, s.totalScore]));
    const rawList = players.map(p => {
      const t = tanksBySeat.get(p.seatId);
      const alive = t ? !!t.alive : false;
      const deathEv = deathMap.get(p.seatId) || null;
      const kills = Math.max(t ? (t.kills || 0) : 0, killMap.get(p.seatId) || 0);
      const suicides = suicideMap.get(p.seatId) || 0;
      const survivalSec = alive ? dur : (deathEv ? Math.min(dur, deathEv.t) : dur);
      return {
        seatId: p.seatId,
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
      if (state.sortMode === 'game') {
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

  function initTelemetryDom(header) {
    if (!header) return;
    const hKey = `${header.roundNo}:${header.gameNo}:${header.seed}:${(header.players || []).length}`;
    if (player.telHeaderKey === hKey && player.telNodes.size) return;
    player.telHeaderKey = hKey;
    player.lastSortSig = '';
    player.telNodes.clear();

    const list = $('telemetryList');
    list.innerHTML = '';
    for (const p of header.players || []) {
      const rgb = seatRgbCss(header, p.seatId);
      const div = document.createElement('div');
      div.className = 'tel-item';

      const row = document.createElement('div');
      row.className = 'tel-row';
      const nameWrap = document.createElement('span');
      nameWrap.className = 'tel-name';
      const rankBadge = document.createElement('span');
      rankBadge.className = 'rank-badge';
      rankBadge.textContent = '#-';
      const swatch = document.createElement('i');
      swatch.className = 'swatch';
      swatch.style.background = rgb;
      const nameTxt = document.createElement('span');
      nameTxt.className = 'tel-name-txt';
      nameTxt.textContent = p.tankName;
      const wpnPill = document.createElement('span');
      wpnPill.className = 'wpn-pill';
      wpnPill.textContent = '标准炮';
      nameWrap.append(rankBadge, swatch, nameTxt, wpnPill);

      const scoreSpan = document.createElement('span');
      scoreSpan.className = 'tel-score-line';
      scoreSpan.textContent = '总0 · 局0';
      row.append(nameWrap, scoreSpan);

      const actRow = document.createElement('div');
      actRow.className = 'tel-action-row';
      const leftInfo = document.createElement('span');
      leftInfo.textContent = '0 杀 · 危0%';
      const rightCtrl = document.createElement('span');
      const keyPills = document.createElement('span');
      keyPills.className = 'key-pills';
      const keyLabels = [
        ['↑', 'kp'],
        ['↓', 'kp'],
        ['←', 'kp'],
        ['→', 'kp'],
        ['F', 'kp fire'],
      ];
      const keyNodes = keyLabels.map(([lbl, cls]) => {
        const sp = document.createElement('span');
        sp.className = cls;
        sp.textContent = lbl;
        keyPills.appendChild(sp);
        return sp;
      });
      const actText = document.createElement('span');
      actText.style.marginLeft = '5px';
      actText.textContent = '原地停顿';
      rightCtrl.append(keyPills, actText);
      actRow.append(leftInfo, rightCtrl);

      const track = document.createElement('div');
      track.className = 'danger-track';
      const fill = document.createElement('div');
      fill.className = 'danger-fill';
      fill.style.width = '0%';
      fill.style.background = '#5ed16a';
      track.appendChild(fill);

      div.append(row, actRow, track);
      div.title = '点击在沙盘中高亮追踪该战车';
      div.onclick = () => {
        const activeId = window.ArenaRenderer?.setHighlightSeat?.(p.seatId) || 0;
        for (const [sid, nObj] of player.telNodes.entries()) {
          nObj.div.classList.toggle('is-highlighted', sid === activeId);
        }
        if (state.liveHeader && state.liveFrame) {
          window.renderArenaCanvas($('arenaCanvas'), state.liveHeader, state.liveFrame, 0);
        }
      };
      list.appendChild(div);
      player.telNodes.set(p.seatId, {
        div,
        rankBadge,
        wpnPill,
        scoreSpan,
        leftInfo,
        rightCtrl,
        keyPills,
        keyNodes,
        actText,
        fill,
        lastRankTxt: '',
        lastRankCls: '',
        lastWpn: '',
        lastScoreTxt: '',
        lastLeftHtml: '',
        lastDead: false,
        lastKeys: -1,
        lastW: -1,
        lastColor: '',
      });
    }
  }

  function renderXRayHudBar() {
    const bar = $('xrayHudBar');
    if (!bar) return;
    const sum = window.ArenaRenderer?.getXRaySummary?.();
    if (!sum || !sum.enabled) {
      if (state.lastXRaySig !== '') {
        state.lastXRaySig = '';
        bar.classList.add('hidden');
      }
      return;
    }
    bar.classList.remove('hidden');
    if (!sum.tankName) {
      if (state.lastXRaySig !== 'idle') {
        state.lastXRaySig = 'idle';
        bar.innerHTML = '<div class="xray-hud-left"><strong>弹道透视已开启</strong><span class="muted">点击场上任意坦克可切换锁定目标</span></div>';
      }
      return;
    }
    const clearStr = sum.minPx < 90 ? `${sum.minPx.toFixed(1)}px` : '安全';
    const clearCls = sum.minPx < 6 ? 'xray-clear-bad' : sum.minPx < 20 ? 'xray-clear-warn' : 'xray-clear-safe';
    const sig = `${sum.seatId}|${sum.pinned ? 1 : 0}|${sum.threatCount}|${clearStr}|${sum.maneuver}`;
    if (state.lastXRaySig === sig) return;
    state.lastXRaySig = sig;
    bar.innerHTML = `
      <div class="xray-hud-left">
        <span class="xray-tag">弹道透视</span>
        <i class="swatch" style="background:${sum.colorCss || '#e8f5a3'}"></i>
        <strong>${escapeHtml(sum.tankName)}</strong>
        ${sum.pinned ? '<span class="badge">已锁定</span>' : ''}
        <span class="muted">1.0s 透视 · 威胁弹 <strong>${sum.threatCount}</strong> 颗</span>
        <span class="${clearCls}">净距 ${clearStr}</span>
        <span>动作：<strong>${escapeHtml(sum.maneuver)}</strong></span>
      </div>
      <div class="xray-hud-right muted small">点击场上坦克可切换锁定</div>
    `;
  }

  function renderMatchTelemetry() {
    const f = state.liveFrame;
    const h = state.liveHeader;
    if (!f || !h) return;
    const ot = h.overtime;
    const clockEl = $('matchClock');
    if (ot && f.t >= ot.startSec) {
      const otElapsed = Math.max(0, f.t - ot.startSec).toFixed(1);
      const otStr = `加时 +${otElapsed}s / ${ot.maxSec}s`;
      if (clockEl.textContent !== otStr) {
        clockEl.textContent = otStr;
        clockEl.classList.add('clock-overtime');
      }
      const otSeedStr = `Seed #${h.seed} · 加时 ${ot.cols}×${ot.rows}${isHeaderPureMode(h) ? ' · 无道具纯主炮' : ''}`;
      if ($('matchSeed').textContent !== otSeedStr) $('matchSeed').textContent = otSeedStr;
    } else {
      const clockStr = `${f.t.toFixed(1)}s / ${h.maxGameSec}s`;
      if (clockEl.textContent !== clockStr) clockEl.textContent = clockStr;
      clockEl.classList.remove('clock-overtime');
    }

    initTelemetryDom(h);
    const ranked = computeLiveStandings(h, f, state.killFeed);
    const list = $('telemetryList');
    const sortSig = ranked.map(r => r.seatId).join(',');
    if (sortSig && sortSig !== player.lastSortSig) {
      player.lastSortSig = sortSig;
      for (const r of ranked) {
        const node = player.telNodes.get(r.seatId);
        if (node) list.appendChild(node.div);
      }
    }

    const wMeta = window.ArenaRenderer?.WEAPON_META || {};
    const decode = window.ArenaRenderer?.decodeManeuver || (() => '');

    ranked.forEach((entry, idx) => {
      const node = player.telNodes.get(entry.seatId);
      if (!node) return;
      const dispRank = idx + 1;
      const rTxt = `#${dispRank}`;
      const rCls = dispRank <= 3 ? `rank-badge r${dispRank}` : 'rank-badge';
      if (node.lastRankTxt !== rTxt) { node.lastRankTxt = rTxt; node.rankBadge.textContent = rTxt; }
      if (node.lastRankCls !== rCls) { node.lastRankCls = rCls; node.rankBadge.className = rCls; }

      const t = entry.tank;
      const alive = entry.alive;
      const wpnKey = alive && t ? (t.weapon || 'Default') : 'DEAD';
      if (node.lastWpn !== wpnKey) {
        node.lastWpn = wpnKey;
        if (wpnKey === 'DEAD') {
          node.wpnPill.textContent = '已阵亡';
          node.wpnPill.style.borderColor = 'rgba(229, 83, 75,0.5)';
          node.wpnPill.style.color = '#f2938d';
        } else {
          const wm = wMeta[wpnKey] || { label: wpnKey, color: '#9a9a9e' };
          node.wpnPill.textContent = wm.label || wpnKey;
          node.wpnPill.style.borderColor = wm.color || '#3a3a3d';
          node.wpnPill.style.color = wm.color || '#c9c9cd';
        }
      }

      const gSign = entry.gameScore >= 0 ? '+' : '';
      const scoreTxt = `总 ${entry.totalScore} · 局 ${gSign}${entry.gameScore}`;
      if (node.lastScoreTxt !== scoreTxt) {
        node.lastScoreTxt = scoreTxt;
        node.scoreSpan.textContent = scoreTxt;
      }

      if (node.lastDead !== !alive) {
        node.lastDead = !alive;
        node.div.classList.toggle('dead', !alive);
        node.keyPills.classList.toggle('hidden', !alive);
      }

      if (alive) {
        const danger = t ? Math.round(t.danger) : 0;
        const magTxt = h.magazineOn && t
          ? ((t.ammo === 0 && (t.reloadPct ?? 100) < 100) ? ` · 装填${t.reloadPct}%` : ` · 弹${t.ammo ?? 6}/${t.capacity ?? 6}`)
          : '';
        const minPxTxt = t && t.minPx != null && t.minPx < 90 ? ` · 距${t.minPx}px` : '';
        const lTxt = `${entry.kills} 杀 · 危${danger}%${magTxt}${minPxTxt}`;
        if (node.lastLeftHtml !== lTxt) {
          node.lastLeftHtml = lTxt;
          node.leftInfo.textContent = lTxt;
        }
        const k = t ? (t.keys | 0) : 0;
        if (node.lastKeys !== k) {
          node.lastKeys = k;
          const bits = [1, 2, 4, 8, 16];
          for (let bi = 0; bi < 5; bi++) {
            node.keyNodes[bi].classList.toggle('on', (k & bits[bi]) !== 0);
          }
          node.actText.textContent = decode(k);
        }
        const dColor = danger >= 75 ? '#e5534b' : danger >= 40 ? '#f0a43a' : '#5ed16a';
        if (node.lastW !== danger) { node.lastW = danger; node.fill.style.width = `${danger}%`; }
        if (node.lastColor !== dColor) { node.lastColor = dColor; node.fill.style.background = dColor; }
      } else {
        const dEv = entry.deathEv;
        const dTimeTxt = dEv ? `阵亡 @ ${dEv.t.toFixed(1)}s` : '已阵亡';
        if (node.lastLeftHtml !== dTimeTxt) {
          node.lastLeftHtml = dTimeTxt;
          node.leftInfo.innerHTML = `<span class="kia-time">${escapeHtml(dTimeTxt)}</span>`;
        }
        const causeStr = dEv
          ? (dEv.self ? (dEv.how || '意外自毁') : `${dEv.how || '被击败'} · ${entry.kills}杀`)
          : `${entry.kills} 杀`;
        if (node.actText.textContent !== causeStr) {
          node.actText.textContent = causeStr;
        }
        if (node.lastW !== 0) { node.lastW = 0; node.fill.style.width = '0%'; }
      }
    });
  }

  function renderKillFeed() {
    const box = $('killFeedList');
    const items = state.feedEvents.length
      ? state.feedEvents
      : state.killFeed.map(ev => formatFeedEvent({ type: 'kill', ...ev }, state.liveHeader));
    box.innerHTML = items.slice().reverse().map(it =>
      `<div class="kill-row ${it.css}" style="border-left-color:${it.color}">[${it.tStr}s] ${escapeHtml(it.text)}</div>`
    ).join('') || '<div class="muted small">本局暂无战况播报</div>';
  }

  function getUnpackedFrame(idx) {
    if (!player.pack || !player.pack.frames) return null;
    if (idx < 0 || idx >= player.pack.frames.length) return null;
    if (player.unpacked[idx]) return player.unpacked[idx];
    const raw = player.pack.frames[idx];
    if (!Array.isArray(raw)) {
      player.unpacked[idx] = raw;
      return raw;
    }
    const weapons = player.pack.weapons || [];
    const seats = player.pack.seats || [];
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
    player.unpacked[idx] = obj;
    return obj;
  }

  function lerpAngleDeg(a, b, t) {
    const d = (((b - a) % 360) + 540) % 360 - 180;
    return a + d * t;
  }

  function decorateFrameWithWalls(frameObj, f0 = null, f1 = null) {
    if (!frameObj) return frameObj;
    const out = { ...frameObj };
    if (player.activeWalls) {
      out.activeWalls = player.activeWalls;
      out.wallVer = player.wallVer;
    }
    if (player.activeBoard) {
      out.activeBoard = player.activeBoard;
      out.activeCols = player.activeCols;
      out.activeRows = player.activeRows;
      out.isOvertime = player.isOvertime;
    }
    if (window.ArenaRenderer?.getXRay() && f0 && f1 && f0 !== f1) {
      const b0 = f0.bullets || [];
      const b1 = f1.bullets || [];
      if (b0.length && b0.length === b1.length) {
        const dt = Math.max(1 / 120, (f1.t - f0.t) || (1 / (player.fps || 30)));
        out.bulletVels = b0.map((a, i) => {
          const b = b1[i];
          if (!b || a[3] !== b[3] || a[4] !== b[4]) return null;
          return [(b[0] - a[0]) / dt, (b[1] - a[1]) / dt];
        });
      }
    }
    return out;
  }

  function interpolateFrame(f0, f1, alpha) {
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
        minPx: Number((t0.minPx + (t1.minPx - t0.minPx) * alpha).toFixed(1)),
        ammo: t1.ammo ?? 6,
        capacity: t1.capacity ?? 6,
        reloadPct: t1.reloadPct ?? 100,
        shield: t1.shield || 0,
      };
    });

    const b0 = f0.bullets || [], b1 = f1.bullets || [];
    const bullets = b0.length === b1.length
      ? b0.map((a, i) => {
          const b = b1[i];
          if (!b || a[3] !== b[3] || a[4] !== b[4] || Math.hypot(b[0] - a[0], b[1] - a[1]) > 24) return b || a;
          return [a[0] + (b[0] - a[0]) * alpha, a[1] + (b[1] - a[1]) * alpha, b[2], b[3], b[4], b[5] || 0];
        })
      : (alpha < 0.5 ? b0 : b1);

    const m0 = f0.missiles || [], m1 = f1.missiles || [];
    const missiles = m0.length === m1.length
      ? m0.map((a, i) => {
          const b = m1[i];
          if (!b || a[3] !== b[3] || Math.hypot(b[0] - a[0], b[1] - a[1]) > 24) return b || a;
          return [a[0] + (b[0] - a[0]) * alpha, a[1] + (b[1] - a[1]) * alpha, lerpAngleDeg(a[2], b[2], alpha), b[3], b[4]];
        })
      : (alpha < 0.5 ? m0 : m1);

    const src = alpha < 0.5 ? f0 : f1;
    return {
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
  }

  function processEventsAtTime(tSec, silent = false) {
    while (player.wallSnapCursor < player.wallSnapshots.length && player.wallSnapshots[player.wallSnapCursor].t <= tSec) {
      const snap = player.wallSnapshots[player.wallSnapCursor++];
      player.activeWalls = snap.walls;
      if (snap.board) player.activeBoard = snap.board;
      if (snap.cols) player.activeCols = snap.cols;
      if (snap.rows) player.activeRows = snap.rows;
      if (snap.isOvertime) player.isOvertime = true;
      player.wallVer += 1;
    }

    while (player.sfxCursor < player.sfx.length && player.sfx[player.sfxCursor][0] <= tSec) {
      const ev = player.sfx[player.sfxCursor++];
      if (silent) continue;
      const kind = ev[1];
      window.ArenaAudio?.play(kind);
      if (kind === 'boom' && state.liveHeader) {
        const col = seatRgbCss(state.liveHeader, ev[4]);
        window.ArenaRenderer?.spawnBurst(ev[2], ev[3], col, true);
      } else if (kind === 'pickup' && state.liveHeader) {
        window.ArenaRenderer?.spawnBurst(ev[2], ev[3], '#4aa8d8', false);
      }
    }

    let feedChanged = false;
    while (player.eventCursor < player.eventsAll.length && player.eventsAll[player.eventCursor].t <= tSec) {
      const ev = player.eventsAll[player.eventCursor++];
      if (ev.type === 'kill') {
        state.killFeed.push(ev);
      }
      const formatted = formatFeedEvent(ev, state.liveHeader);
      state.feedEvents.push(formatted);
      feedChanged = true;
      if (!silent && formatted.highlight) {
        showHighlightBanner(formatted.highlight, formatted.color);
      }
    }
    if (feedChanged) renderKillFeed();
  }

  function flushRemainingSfx() {
    while (player.sfxCursor < player.sfx.length) {
      const ev = player.sfx[player.sfxCursor++];
      if (ev[1] === 'boom' || ev[1] === 'point') {
        window.ArenaAudio?.play(ev[1]);
        if (ev[1] === 'boom' && state.liveHeader) {
          const col = seatRgbCss(state.liveHeader, ev[4]);
          window.ArenaRenderer?.spawnBurst(ev[2], ev[3], col, true);
        }
      }
    }
  }

  function applyPlaybackSync(sync) {
    if (sync.serverNow) {
      player.serverOffsetMs = sync.serverNow - Date.now();
    }
    if (sync.anchorFrame != null) player.anchorFrame = sync.anchorFrame;
    if (sync.anchorServerMs != null) player.anchorMs = sync.anchorServerMs;
    if (sync.speed != null) player.speed = Math.max(1, Number(sync.speed) || 1);
    if (sync.fps != null) player.fps = Math.max(1, Number(sync.fps) || 30);
  }

  function updateReplayScrubberUI(idx, frameT) {
    if (!player.isReplay || !player.pack) return;
    const total = Math.max(1, player.pack.frames.length - 1);
    const scrub = $('replayScrubber');
    if (scrub) {
      scrub.max = String(total);
      scrub.value = String(idx);
    }
    const dur = player.pack.header?.durationSec || (getUnpackedFrame(total)?.t ?? 0);
    const info = $('replayTimeInfo');
    if (info) info.textContent = `${Number(frameT || 0).toFixed(2)}s / ${Number(dur || 0).toFixed(1)}s · 帧 ${idx + 1}/${total + 1}`;
  }

  function startRafLoop() {
    if (player.rafId != null) cancelAnimationFrame(player.rafId);
    player.active = true;
    player.paused = false;
    player.lastRafMs = performance.now();
    const btnPP = $('btnReplayPlayPause');
    if (btnPP && player.isReplay) btnPP.textContent = '暂停';

    const step = nowPerf => {
      if (!player.active || player.paused || !player.pack || !player.pack.frames.length) return;
      const dtReal = Math.min(0.05, Math.max(0.001, (nowPerf - player.lastRafMs) / 1000));
      player.lastRafMs = nowPerf;

      let floatIdx;
      if (player.isReplay || state.liveSeries) {
        const elapsedSec = Math.max(0, (nowPerf - player.anchorMs) / 1000);
        floatIdx = player.anchorFrame + elapsedSec * player.fps * player.speed;
      } else {
        const estServerNow = Date.now() + player.serverOffsetMs;
        const elapsedSec = Math.max(0, (estServerNow - player.anchorMs) / 1000);
        floatIdx = player.anchorFrame + elapsedSec * player.fps * player.speed;
      }

      const maxIdx = player.pack.frames.length - 1;
      const clamped = Math.max(0, Math.min(maxIdx, floatIdx));
      const i0 = Math.floor(clamped);
      const i1 = Math.min(maxIdx, i0 + 1);
      const frac = clamped - i0;

      const f0 = getUnpackedFrame(i0);
      const f1 = i1 === i0 ? f0 : getUnpackedFrame(i1);
      const interp = interpolateFrame(f0, f1, frac);

      if (interp) {
        processEventsAtTime(interp.t, false);
        const decorated = decorateFrameWithWalls(interp, f0, f1);
        state.liveFrame = decorated;
        window.renderArenaCanvas($('arenaCanvas'), state.liveHeader, decorated, dtReal);
        renderXRayHudBar();
        renderMatchTelemetry();
        updateReplayScrubberUI(i0, interp.t);
      }

      if (state.liveSeries && floatIdx >= maxIdx) {
        player.active = false;
        player.rafId = null;
        onLiveSeriesGameEnded();
        return;
      }
      if (player.isReplay && floatIdx >= maxIdx) {
        player.active = false;
        player.rafId = null;
        if (btnPP) btnPP.textContent = '重播';
        return;
      }
      player.rafId = requestAnimationFrame(step);
    };

    player.rafId = requestAnimationFrame(step);
  }

  function setupPackPlaybackState(pack) {
    player.pack = pack;
    player.unpacked = new Array(pack.frames.length);
    player.sfx = pack.sfx || [];
    player.sfxCursor = 0;
    const evList = Array.isArray(pack.events) && pack.events.length
      ? pack.events
      : (pack.killFeed || []).map(k => ({ type: 'kill', ...k }));
    player.eventsAll = evList;
    player.eventCursor = 0;
    player.wallSnapshots = pack.wallSnapshots || [];
    player.wallSnapCursor = 0;
    player.activeWalls = pack.header?.walls || null;
    player.activeBoard = pack.header?.board || null;
    player.activeCols = pack.header?.cols || 9;
    player.activeRows = pack.header?.rows || 9;
    player.isOvertime = false;
    player.wallVer = 0;
    player.fps = pack.fps || 30;
  }

  function upgradePlayerPack(fullPack) {
    if (!fullPack || !Array.isArray(fullPack.frames)) return;
    const prevUnpacked = player.unpacked || [];
    const nextUnpacked = new Array(fullPack.frames.length);
    const keepLen = Math.min(prevUnpacked.length, nextUnpacked.length);
    for (let i = 0; i < keepLen; i++) {
      if (prevUnpacked[i]) nextUnpacked[i] = prevUnpacked[i];
    }
    player.pack = fullPack;
    player.unpacked = nextUnpacked;
    player.sfx = fullPack.sfx || [];
    player.eventsAll = Array.isArray(fullPack.events) && fullPack.events.length
      ? fullPack.events
      : (fullPack.killFeed || []).map(k => ({ type: 'kill', ...k }));
    player.wallSnapshots = fullPack.wallSnapshots || [];
    player.fps = fullPack.fps || 30;
    if (!player.active && !player.paused && !player.isReplay) {
      startRafLoop();
    }
  }

  async function startSyncedGamePlayer(header, sync, introPack = null) {
    stopPlayerLoop();
    const cacheKey = `${header.roundNo}:${header.gameNo}`;
    const gKey = `${header.roundNo}:${header.gameNo}:${header.seed}`;
    player.isReplay = false;
    player.gameKey = gKey;
    player.pack = null;
    player.unpacked = [];
    player.sfx = [];
    player.sfxCursor = 0;
    player.eventsAll = [];
    player.eventCursor = 0;
    player.wallSnapshots = [];
    player.wallSnapCursor = 0;
    player.activeWalls = header.walls || null;
    player.activeBoard = header.board || null;
    player.activeCols = header.cols || 9;
    player.activeRows = header.rows || 9;
    player.isOvertime = false;
    player.wallVer = 0;
    applyPlaybackSync(sync);

    // 1) Instant playback if full pack was already prefetched in background
    const prefetched = state.localPackCache.get(cacheKey);
    if (prefetched && prefetched.frames?.length && !prefetched.isPartialIntro) {
      setupPackPlaybackState(prefetched);
      startRafLoop();
      return;
    }

    // 2) Instant playback from WS-embedded first 5s introPack, then upgrade seamlessly in background
    if (introPack && Array.isArray(introPack.frames) && introPack.frames.length) {
      setupPackPlaybackState(introPack);
      startRafLoop();
      if (!introPack.isPartialIntro) {
        state.localPackCache.set(cacheKey, introPack);
        return;
      }
      api(sync.liveUrl)
        .then(fullPack => {
          state.localPackCache.set(cacheKey, fullPack);
          if (player.gameKey !== gKey || state.replayMode) return;
          upgradePlayerPack(fullPack);
        })
        .catch(() => {});
      return;
    }

    // 3) Fallback full HTTP fetch
    try {
      const pack = await api(sync.liveUrl);
      state.localPackCache.set(cacheKey, pack);
      if (player.gameKey !== gKey || state.replayMode) return;
      setupPackPlaybackState(pack);
      startRafLoop();
    } catch (err) {
      // Non-fatal: fallback WS frames still render if download drops
    }
  }

  function triggerLocalDownload(filename, content, mime = 'application/json;charset=utf-8') {
    const blob = new Blob([content], { type: mime });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  function getRoundCacheInfo(room, roundNo) {
    const roundObj = (room?.completedRounds || []).find(r => r.roundNo === roundNo) || null;
    const games = roundObj?.games || [];
    const cachedGames = [];
    const missingGames = [];
    for (const g of games) {
      const pack = state.localPackCache.get(`${roundNo}:${g.gameNo}`);
      if (pack) cachedGames.push({ gameNo: g.gameNo, pack });
      else missingGames.push(g.gameNo);
    }
    return { roundObj, totalGames: games.length, cachedGames, missingGames };
  }

  function buildRoundMarkdown(room, roundNo, isFinal) {
    const players = (room.seats || []).filter(s => s.occupied);
    const pName = id => {
      const s = players.find(x => x.seatId === id);
      return s ? s.tankName : `#${id}`;
    };
    const { roundObj, totalGames, cachedGames, missingGames } = getRoundCacheInfo(room, roundNo);
    const lines = [
      isFinal
        ? `# 房间 ${room.code} · 终局总战报与第 ${roundNo} 轮明细`
        : `# 房间 ${room.code} · 第 ${roundNo} 轮完整比赛战报`,
      '',
      `- **导出时间**：${new Date().toISOString()}`,
      `- **武器规则模式**：${room.config?.powerupsOn !== false ? '标准道具赛（随机刷新特殊武器）' : '无道具纯主炮赛（禁用全部道具）'}`,
      `- **导出方式**：浏览器本地零流量汇总（绝无服务器补拉、不含任何玩家源码）`,
      `- **本轮逐帧录像本地缓存状态**：已缓存 \`${cachedGames.length}/${totalGames}\` 局${missingGames.length ? `（缺缓存局号：${missingGames.join(', ')}）` : '（完整）'}`,
      '',
    ];

    if (isFinal && room.honors?.length) {
      lines.push('## 一、终局荣誉榜');
      for (const h of room.honors) {
        lines.push(`- **${h.title}**：${h.tankName}（${h.detail}）`);
      }
      lines.push('');
    }

    lines.push(isFinal ? '## 二、四轮最终综合排行榜' : `## 一、截至第 ${roundNo} 轮累计积分榜`);
    lines.push('| 排名 | 共创者 | 坦克名 | 基座模型 | 版本 | 累计总分 | 击杀 / 死亡 / 自杀 | 吃鸡 | 均帧耗时 |');
    lines.push('|---|---|---|---|---|---|---|---|---|');
    for (const row of room.standings || []) {
      lines.push(`| #${row.overallRank} | ${row.nickname} | ${row.tankName} | ${row.baseModel} | v${row.version} | ${row.totalScore} | ${row.kills}/${row.deaths}/${row.suicides} | ${row.wins} | ${row.avgMs} ms |`);
    }
    lines.push('');

    if (roundObj) {
      lines.push(isFinal ? `## 三、第 ${roundNo} 轮（最后一轮）分场战绩` : `## 二、第 ${roundNo} 轮分场战绩`);
      lines.push(`- 本轮倍率：\`${roundObj.weight}×\` · 共 \`${totalGames}\` 局`);
      lines.push('');
      lines.push('| 局号 | 种子 Seed | 地图 | 时长 | 胜者 | 各席位本局得分 |');
      lines.push('|---|---|---|---|---|---|');
      for (const g of roundObj.games) {
        const winTxt = g.timedOut ? '超时平局' : g.winnerId ? pName(g.winnerId) : '同归于尽平局';
        const scoreTxt = (g.standings || [])
          .slice()
          .sort((a, b) => b.score - a.score)
          .map(s => `${pName(s.seatId)}:${s.score}`)
          .join('，');
        lines.push(`| R${roundNo}-G${g.gameNo} | #${g.seed} | ${g.cols}×${g.rows} | ${g.durationSec}s | ${winTxt} | ${scoreTxt} |`);
      }
      lines.push('');

      lines.push(isFinal ? `## 四、第 ${roundNo} 轮战况事件时间线（取自本地缓存）` : `## 三、第 ${roundNo} 轮战况事件时间线（取自本地缓存）`);
      let anyEv = false;
      for (const g of roundObj.games) {
        const pack = state.localPackCache.get(`${roundNo}:${g.gameNo}`);
        const sum = state.localSummaryCache.get(`${roundNo}:${g.gameNo}`);
        const rawEvs = pack?.events?.length ? pack.events : (pack?.killFeed || sum?.killFeed || []).map(k => ({ type: 'kill', ...k }));
        if (rawEvs.length) {
          anyEv = true;
          lines.push(`- **R${roundNo}-G${g.gameNo} (Seed #${g.seed})**：`);
          for (const ev of rawEvs) {
            const fmt = formatFeedEvent(ev, pack?.header || { players: players.map(p => ({ seatId: p.seatId, tankName: p.tankName })) });
            lines.push(`  - \`[${fmt.tStr}s]\` ${fmt.text}`);
          }
        }
      }
      if (!anyEv) lines.push('- 暂无本机缓存的事件时间线（未在本机观赛的场次不作服务器补拉）。');
    }
    return lines.join('\n');
  }

  function exportRoundBundleJson(roundNo, isFinal) {
    const room = state.room;
    if (!room) return;
    const { roundObj, totalGames, cachedGames, missingGames } = getRoundCacheInfo(room, roundNo);
    if (!roundObj) {
      toast(`第 ${roundNo} 轮尚未完赛，暂无可导出数据`, true);
      return;
    }
    const markdownReport = buildRoundMarkdown(room, roundNo, isFinal);
    const payload = {
      format: 'arena_round_bundle_v1',
      exportedAt: new Date().toISOString(),
      roomCode: room.code,
      roundNo,
      isFinalRound: !!isFinal,
      zeroBackfill: true,
      includesSourceCode: false,
      config: room.config,
      players: (room.seats || [])
        .filter(s => s.occupied)
        .map(s => ({
          seatId: s.seatId,
          nickname: s.nickname,
          tankName: s.tankName,
          baseModel: s.baseModel,
          version: s.currentVersion,
          iterationNote: s.iterationNote,
          shareSourceAfterMatch: !!s.shareSourceAfterMatch,
        })),
      standings: room.standings || [],
      ...(isFinal ? { honors: room.honors || [], allRoundsSummary: room.completedRounds || [] } : {}),
      roundSummary: roundObj,
      cacheStats: {
        totalGames,
        cachedReplayCount: cachedGames.length,
        missingReplayGames: missingGames,
      },
      markdownReport,
      replays: cachedGames,
    };
    const fname = `arena_${room.code}_R${roundNo}${isFinal ? '_final' : ''}_data.json`;
    triggerLocalDownload(fname, JSON.stringify(payload), 'application/json;charset=utf-8');
    toast(`已零流量导出第 ${roundNo} 轮完整数据（含 ${cachedGames.length}/${totalGames} 局本地录像）`);
  }

  function exportRoundReportMd(roundNo, isFinal) {
    const room = state.room;
    if (!room) return;
    const md = buildRoundMarkdown(room, roundNo, isFinal);
    const fname = `arena_${room.code}_R${roundNo}${isFinal ? '_final' : ''}_report.md`;
    triggerLocalDownload(fname, md, 'text/markdown;charset=utf-8');
    toast(`已零流量导出第 ${roundNo} 轮战报 (${fname})`);
  }

  function computeSingleRoundStandings(room, roundObj) {
    const seats = (room?.seats || []).filter(s => s.occupied);
    const prevScoreMap = new Map();
    if (roundObj.roundNo > 1) {
      for (const s of room.standings || []) {
        prevScoreMap.set(s.seatId, Number(s.roundScores?.[roundObj.roundNo - 1] ?? 0));
      }
    }
    const overallMap = new Map((room.standings || []).map(s => [s.seatId, s]));
    const map = new Map();
    for (const s of seats) {
      const ov = overallMap.get(s.seatId);
      map.set(s.seatId, {
        seatId: s.seatId,
        nickname: s.nickname || ov?.nickname || `席位 ${s.seatId}`,
        tankName: s.tankName || ov?.tankName || `Tank-${s.seatId}`,
        baseModel: s.baseModel || ov?.baseModel || '-',
        version: ov?.version ?? Math.min(s.currentVersion || 0, roundObj.roundNo - 1),
        score: 0,
        kills: 0,
        deaths: 0,
        suicides: 0,
        wins: 0,
        totalSurv: 0,
        totalDur: 0,
        gamesPlayed: 0,
      });
    }
    for (const g of roundObj.games || []) {
      for (const p of g.standings || []) {
        let entry = map.get(p.seatId);
        if (!entry) {
          const ov = overallMap.get(p.seatId);
          entry = {
            seatId: p.seatId,
            nickname: ov?.nickname || `#${p.seatId}`,
            tankName: ov?.tankName || `Tank-${p.seatId}`,
            baseModel: ov?.baseModel || '-',
            version: ov?.version ?? 0,
            score: 0,
            kills: 0,
            deaths: 0,
            suicides: 0,
            wins: 0,
            totalSurv: 0,
            totalDur: 0,
            gamesPlayed: 0,
          };
          map.set(p.seatId, entry);
        }
        entry.score += p.score || 0;
        entry.kills += p.kills || 0;
        entry.deaths += p.deaths || 0;
        entry.suicides += p.suicides || 0;
        if (p.won) entry.wins += 1;
        entry.totalSurv += p.survivalSec || 0;
        entry.totalDur += g.durationSec || 0;
        entry.gamesPlayed += 1;
      }
    }
    const rows = [...map.values()].map(r => {
      const score = Number(r.score.toFixed(2));
      const delta = roundObj.roundNo > 1 && prevScoreMap.has(r.seatId)
        ? Number((score - prevScoreMap.get(r.seatId)).toFixed(2))
        : null;
      return {
        ...r,
        score,
        delta,
        avgSurvivalSec: r.gamesPlayed ? Number((r.totalSurv / r.gamesPlayed).toFixed(2)) : 0,
        avgSurvivalRatio: r.totalDur ? Math.round((r.totalSurv / r.totalDur) * 100) : 0,
      };
    });
    rows.sort((a, b) => {
      if (Math.abs(b.score - a.score) > 0.001) return b.score - a.score;
      if (b.kills !== a.kills) return b.kills - a.kills;
      if (a.deaths !== b.deaths) return a.deaths - b.deaths;
      return b.avgSurvivalRatio - a.avgSurvivalRatio;
    });
    rows.forEach((r, i) => { r.roundRank = i + 1; });
    return rows;
  }

  function formatDeltaBadge(delta) {
    if (delta == null) return '';
    if (delta > 0.01) return `<span class="delta-up">▲+${delta}</span>`;
    if (delta < -0.01) return `<span class="delta-down">▼${delta}</span>`;
    return `<span class="delta-flat">±0</span>`;
  }

  function renderRoundStandingsPanel({ tabsEl, bodyEl, room, includeTotalTab, activeTab, onSelectTab }) {
    if (!tabsEl || !bodyEl || !room) return;
    const rounds = room.completedRounds || [];
    if (!rounds.length) {
      tabsEl.innerHTML = '';
      bodyEl.innerHTML = '';
      return;
    }
    const lastR = rounds[rounds.length - 1].roundNo;
    let curTab = activeTab;
    if (curTab !== 'total' && !rounds.some(r => r.roundNo === curTab)) {
      curTab = includeTotalTab ? 'total' : lastR;
    }

    tabsEl.innerHTML = '';
    const addTab = (val, label) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `round-tab-btn${curTab === val ? ' active' : ''}`;
      btn.textContent = label;
      btn.onclick = () => onSelectTab(val);
      tabsEl.appendChild(btn);
    };
    if (includeTotalTab) {
      addTab('total', lastR > 1 ? `累计总榜 (R1–R${lastR})` : '累计总榜 (R1)');
    }
    for (let i = rounds.length - 1; i >= 0; i--) {
      const rn = rounds[i].roundNo;
      addTab(rn, rn === lastR ? `第 ${rn} 轮（本轮）` : `第 ${rn} 轮`);
    }

    if (curTab === 'total') {
      const rCols = rounds.map(r => `<th>R${r.roundNo}${r.roundNo === lastR ? ' (本轮)' : ''}</th>`).join('');
      const rowsHtml = (room.standings || []).map(row => {
        const roundCells = rounds.map(r => {
          const val = Number(row.roundScores?.[r.roundNo] ?? 0);
          let deltaHtml = '';
          if (r.roundNo === lastR && r.roundNo >= 2) {
            const prev = Number(row.roundScores?.[r.roundNo - 1] ?? 0);
            deltaHtml = formatDeltaBadge(Number((val - prev).toFixed(2)));
          }
          return `<td>${r.roundNo === lastR ? `<strong>${val}</strong>` : val}${deltaHtml}</td>`;
        }).join('');
        return `
          <tr>
            <td><strong>#${row.overallRank}</strong></td>
            <td>${escapeHtml(row.nickname)}</td>
            <td><strong>${escapeHtml(row.tankName)}</strong></td>
            <td>${escapeHtml(row.baseModel)}</td>
            <td>v${row.version}</td>
            <td><strong class="score-hi">${row.totalScore}</strong></td>
            ${roundCells}
            <td>${row.kills} / ${row.deaths} / ${row.suicides}</td>
            <td>${row.avgSurvivalSec}s (${Math.round(row.avgSurvivalRatio * 100)}%)</td>
            <td>${row.wins}</td>
            <td>${row.avgMs} ms</td>
          </tr>
        `;
      }).join('');
      bodyEl.innerHTML = `
        <div class="table-wrap">
          <table class="score-table">
            <thead>
              <tr>
                <th>排名</th><th>共创者</th><th>坦克名</th><th>基座模型</th><th>版本</th><th>总积分</th>
                ${rCols}
                <th>击败 / 死亡 / 自杀</th><th>平均存活 / 占比</th><th>吃鸡</th><th>平均耗时</th>
              </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        </div>
      `;
      return;
    }

    const rObj = rounds.find(r => r.roundNo === curTab);
    if (!rObj) return;
    const roundRows = computeSingleRoundStandings(room, rObj);
    const deltaCol = rObj.roundNo > 1 ? `<th>较上轮 R${rObj.roundNo - 1}</th>` : '';
    const rRowsHtml = roundRows.map(r => `
      <tr>
        <td><strong>#${r.roundRank}</strong></td>
        <td>${escapeHtml(r.nickname)}</td>
        <td><strong>${escapeHtml(r.tankName)}</strong></td>
        <td>${escapeHtml(r.baseModel)}</td>
        <td><strong class="score-hi">${r.score}</strong></td>
        ${rObj.roundNo > 1 ? `<td>${formatDeltaBadge(r.delta) || '<span class="muted">-</span>'}</td>` : ''}
        <td>${r.kills} / ${r.deaths} / ${r.suicides}</td>
        <td>${r.avgSurvivalSec}s (${r.avgSurvivalRatio}%)</td>
        <td>${r.wins}</td>
      </tr>
    `).join('');

    const seats = (room.seats || []).filter(s => s.occupied);
    const pName = sid => {
      const f = seats.find(s => s.seatId === sid);
      return f ? f.tankName : `#${sid}`;
    };
    const gamesHtml = (rObj.games || []).map(g => {
      const cached = state.localPackCache.has(`${rObj.roundNo}:${g.gameNo}`);
      const winTxt = g.timedOut ? '超时平局' : g.winnerId ? escapeHtml(pName(g.winnerId)) : '同归于尽平局';
      const detailTxt = (g.standings || [])
        .slice()
        .sort((a, b) => b.score - a.score)
        .map(s => `${escapeHtml(pName(s.seatId))}:${s.score}`)
        .join(' · ');
      const opHtml = cached
        ? `<span class="replay-item-pair"><button type="button" class="btn-xs inline-play-btn" data-r="${rObj.roundNo}" data-g="${g.gameNo}">回放</button><button type="button" class="btn-xs inline-video-btn" data-r="${rObj.roundNo}" data-g="${g.gameNo}" title="录制下载本局高清视频">录屏</button></span>`
        : '<span class="muted small">未缓存（0流量不补拉）</span>';
      return `
        <tr>
          <td><strong>R${rObj.roundNo}-G${g.gameNo}</strong></td>
          <td>#${g.seed}</td>
          <td>${g.cols}×${g.rows}</td>
          <td>${g.durationSec}s</td>
          <td>${winTxt}</td>
          <td class="muted small">${detailTxt}</td>
          <td>${opHtml}</td>
        </tr>
      `;
    }).join('');

    bodyEl.innerHTML = `
      <div class="table-wrap">
        <table class="score-table">
          <thead>
            <tr>
              <th>本轮名次</th><th>共创者</th><th>坦克名</th><th>基座模型</th><th>本轮积分</th>${deltaCol}
              <th>击败 / 死亡 / 自杀</th><th>平均存活 / 占比</th><th>本轮吃鸡</th>
            </tr>
          </thead>
          <tbody>${rRowsHtml}</tbody>
        </table>
      </div>
      <div class="round-subhead">第 ${rObj.roundNo} 轮逐局赛果明细（倍率 ${rObj.weight}× · 共 ${(rObj.games || []).length} 局）</div>
      <div class="table-wrap">
        <table class="game-mini-table">
          <thead>
            <tr><th>局号</th><th>Seed</th><th>地图</th><th>时长</th><th>胜者</th><th>本局得分明细</th><th>本地回放 / 视频</th></tr>
          </thead>
          <tbody>${gamesHtml}</tbody>
        </table>
      </div>
    `;

    bodyEl.querySelectorAll('.inline-play-btn').forEach(b => {
      b.onclick = () => startReplay(Number(b.dataset.r), Number(b.dataset.g));
    });
    bodyEl.querySelectorAll('.inline-video-btn').forEach(b => {
      b.onclick = () => {
        const pack = state.localPackCache.get(`${b.dataset.r}:${b.dataset.g}`);
        startGameVideoExport(pack);
      };
    });
  }

  async function loadLocalAssetSources() {
    if (state.assetSourceCache) return state.assetSourceCache;
    const [rRes, eRes] = await Promise.all([
      fetch('/arena_canvas.js'),
      fetch('/replay_exporter.js'),
    ]);
    if (!rRes.ok || !eRes.ok) {
      throw new Error('加载离线打包脚本资源失败');
    }
    const [rendererSource, exporterSource] = await Promise.all([rRes.text(), eRes.text()]);
    state.assetSourceCache = { rendererSource, exporterSource };
    return state.assetSourceCache;
  }

  async function exportStandaloneReplayHtml(roundNo, isFinal) {
    const room = state.room;
    if (!room) return;
    const exporter = window.ArenaReplayExporter;
    if (!exporter?.buildStandaloneReplayHtml) {
      toast('离线回放打包模块未加载', true);
      return;
    }
    const targetRounds = isFinal
      ? (room.completedRounds || [])
      : (room.completedRounds || []).filter(r => r.roundNo === roundNo);
    const replays = [];
    let totalGames = 0;
    for (const r of targetRounds) {
      for (const g of r.games || []) {
        totalGames += 1;
        const pack = state.localPackCache.get(`${r.roundNo}:${g.gameNo}`);
        if (pack) replays.push({ roundNo: r.roundNo, gameNo: g.gameNo, pack });
      }
    }
    if (!replays.length) {
      toast('本机暂无可播放的已缓存局录像（仅对本机实时观战过并缓存的局生成离线回放，不向服务器补拉）', true);
      return;
    }
    try {
      const { rendererSource, exporterSource } = await loadLocalAssetSources();
      const html = exporter.buildStandaloneReplayHtml({
        roomMeta: { code: room.code, config: room.config, exportedRound: roundNo, isFinal: !!isFinal },
        standings: room.standings || [],
        completedRounds: room.completedRounds || [],
        honors: isFinal ? (room.honors || []) : [],
        replays,
        title: isFinal
          ? `房间 ${room.code}${room.config?.powerupsOn === false ? '（无道具纯主炮）' : ''} · 全 ${targetRounds.length} 轮完整离线回放 (${replays.length}/${totalGames} 局)`
          : `房间 ${room.code}${room.config?.powerupsOn === false ? '（无道具纯主炮）' : ''} · 第 ${roundNo} 轮离线可播放回放 (${replays.length}/${totalGames} 局)`,
        rendererSource,
        exporterSource,
      });
      const fname = `arena_${room.code}_R${roundNo}${isFinal ? '_all_replay' : '_replay'}.html`;
      triggerLocalDownload(fname, html, 'text/html;charset=utf-8');
      toast(`已零流量下载可播放回放 ${fname}（含 ${replays.length}/${totalGames} 局，双击即可播放）`);
    } catch (err) {
      toast(err.message, true);
    }
  }

  function cancelActiveVideoExport() {
    if (state.activeVideoExport) {
      try { state.activeVideoExport.cancel(); } catch (_) {}
      state.activeVideoExport = null;
    }
    $('videoExportModal')?.classList.add('hidden');
  }

  function startGameVideoExport(pack, exportOpts = {}) {
    if (!pack || !pack.header || !pack.frames?.length) {
      toast('本局未在本机缓存或暂无可录制帧（仅可录制本机已缓存录像）', true);
      return;
    }
    const exporter = window.ArenaReplayExporter;
    if (!exporter?.exportGameVideo) {
      toast('视频录制模块未加载', true);
      return;
    }
    if (state.activeVideoExport) {
      toast('已有正在进行中的视频录制任务', true);
      return;
    }
    if (state.replayMode && player.active) {
      player.paused = true;
      stopPlayerLoop();
      const btnPP = $('btnReplayPlayPause');
      if (btnPP) btnPP.textContent = '继续';
    }

    const modal = $('videoExportModal');
    const barFill = $('videoExportBarFill');
    const statusEl = $('videoExportStatus');
    if (barFill) barFill.style.width = '0%';
    if (statusEl) statusEl.textContent = `正在初始化第 ${pack.header.roundNo} 轮第 ${pack.header.gameNo} 局视频编码器...`;
    modal?.classList.remove('hidden');

    const isLadder = Boolean(exportOpts.isLadder || state.ladderReplay);
    const baseScoreMap = isLadder
      ? {}
      : Object.fromEntries((state.room?.standings || []).map(s => [s.seatId, s.totalScore]));
    const job = exporter.exportGameVideo(pack, {
      roomCode: isLadder ? 'LADDER' : (state.room?.code || ''),
      baseScoreMap,
      sortMode: isLadder ? 'game' : state.sortMode,
      xray: window.ArenaRenderer?.getXRay?.() || false,
      onProgress: p => {
        if (barFill) barFill.style.width = `${p.pct}%`;
        if (statusEl) {
          statusEl.textContent = `正在本地录制 ${(p.ext || 'video').toUpperCase()} · ${p.curSec.toFixed(1)}s / ${p.totalSec.toFixed(1)}s (${p.pct}%)`;
        }
      },
    });
    state.activeVideoExport = job;
    job.promise
      .then(res => {
        state.activeVideoExport = null;
        modal?.classList.add('hidden');
        toast(`视频导出完成：${res.filename}（${(res.bytes / (1024 * 1024)).toFixed(2)} MB）`);
      })
      .catch(err => {
        state.activeVideoExport = null;
        modal?.classList.add('hidden');
        if (err?.message !== '已取消视频录制') {
          toast(err.message || '视频录制失败', true);
        } else {
          toast('已取消视频录制');
        }
      });
  }

  function renderReplayPickerInto(containerEl, room) {
    if (!containerEl) return;
    containerEl.innerHTML = '';
    for (const r of room.completedRounds || []) {
      const grp = document.createElement('div');
      grp.className = 'replay-group';
      const lbl = document.createElement('span');
      lbl.className = 'replay-group-label';
      lbl.textContent = `第 ${r.roundNo} 轮`;
      grp.appendChild(lbl);
      for (const g of r.games) {
        const pack = state.localPackCache.get(`${r.roundNo}:${g.gameNo}`);
        const cached = Boolean(pack);
        if (cached) {
          const pair = document.createElement('span');
          pair.className = 'replay-item-pair';
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'btn-xs';
          b.textContent = `R${r.roundNo}-G${g.gameNo} (${g.durationSec}s)`;
          b.title = '从本地缓存 60fps 回放（0 流量）';
          b.onclick = () => startReplay(r.roundNo, g.gameNo);
          const v = document.createElement('button');
          v.type = 'button';
          v.className = 'btn-xs';
          v.textContent = '录屏';
          v.title = `在本地浏览器录制 R${r.roundNo}-G${g.gameNo} 高清视频并下载（0 流量）`;
          v.onclick = () => startGameVideoExport(pack);
          pair.append(b, v);
          grp.appendChild(pair);
        } else {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'btn-xs uncached';
          b.disabled = true;
          b.textContent = `R${r.roundNo}-G${g.gameNo} (未缓存)`;
          b.title = '未在本机缓存，按零流量规则不向服务器补拉';
          grp.appendChild(b);
        }
      }
      containerEl.appendChild(grp);
    }
  }

  function seekReplayToFrame(targetIdx) {
    if (!player.pack || !player.pack.frames.length) return;
    const maxIdx = player.pack.frames.length - 1;
    const idx = Math.max(0, Math.min(maxIdx, Math.round(targetIdx)));
    const targetFrame = getUnpackedFrame(idx);
    const nextFrame = getUnpackedFrame(Math.min(maxIdx, idx + 1));
    if (!targetFrame) return;

    // Reset cursors cleanly to match targetTime without audio spam
    player.sfxCursor = 0;
    player.eventCursor = 0;
    player.wallSnapCursor = 0;
    player.activeWalls = player.pack.header?.walls || null;
    player.activeBoard = player.pack.header?.board || null;
    player.activeCols = player.pack.header?.cols || 9;
    player.activeRows = player.pack.header?.rows || 9;
    player.isOvertime = false;
    player.wallVer = 0;
    state.killFeed = [];
    state.feedEvents = [];
    window.ArenaRenderer?.resetEffects(state.liveHeader);
    processEventsAtTime(targetFrame.t, true);
    renderKillFeed();

    player.anchorFrame = idx;
    player.anchorMs = performance.now();
    const decorated = decorateFrameWithWalls(targetFrame, targetFrame, nextFrame);
    state.liveFrame = decorated;
    window.renderArenaCanvas($('arenaCanvas'), state.liveHeader, decorated, 1 / 60);
    renderXRayHudBar();
    renderMatchTelemetry();
    updateReplayScrubberUI(idx, targetFrame.t);
  }

  function loadSeriesIntoReplayCache(prefix, games) {
    const pfx = `${prefix}:`;
    for (const k of Array.from(state.localPackCache.keys())) {
      if (String(k).startsWith(pfx)) state.localPackCache.delete(k);
    }
    const list = Array.isArray(games) ? games : [];
    for (const g of list) {
      if (g && g.pack) state.localPackCache.set(`${prefix}:${g.gameNo}`, g.pack);
    }
    state.activeSeriesGames = {
      prefix: String(prefix),
      games: list.filter(g => g && g.pack).map(g => ({
        gameNo: g.gameNo,
        swapped: Boolean(g.swapped || g.pack?.header?.swapped),
        winnerSide: g.winnerSide || '',
      })),
    };
  }

  function syncReplayGameSelectUI(roundNo, gameNo) {
    const sel = $('replayGameSelect');
    if (!sel) return;
    const series = state.activeSeriesGames;
    if (!series || series.prefix !== String(roundNo) || !Array.isArray(series.games) || series.games.length <= 1) {
      sel.classList.add('hidden');
      sel.innerHTML = '';
      sel.onchange = null;
      return;
    }
    const total = series.games.length;
    sel.innerHTML = series.games.map(g => {
      const sideTxt = g.winnerSide === 'challenger' ? ' · 攻胜' : g.winnerSide === 'defender' ? ' · 守胜' : g.winnerSide === 'draw' ? ' · 平' : '';
      const swapTxt = g.swapped ? ' · 换边' : '';
      return `<option value="${g.gameNo}"${Number(g.gameNo) === Number(gameNo) ? ' selected' : ''}>第 ${g.gameNo}/${total} 局${swapTxt}${sideTxt}</option>`;
    }).join('');
    sel.classList.remove('hidden');
    sel.onchange = () => startReplay(roundNo, Number(sel.value));
  }

  function startReplay(roundNo, gameNo) {
    const rStr = String(roundNo);
    const isLadderSeries = rStr === 'L' || rStr === 'LH' || rStr.startsWith('L_');
    const pack = state.localPackCache.get(`${roundNo}:${gameNo}`);
    if (!pack) {
      toast(isLadderSeries ? '该局回放尚未加载' : '本局未在本机缓存（按零流量规则不向服务器补拉）', true);
      return;
    }
    if (!isLadderSeries && rStr !== 'FFA') {
      state.activeSeriesGames = null;
    }
    clearLiveSeriesTimers();
    state.liveSeries = null;
    stopPlayerLoop();
    clearInterval(state.replayTimer);
    state.replayMode = true;
    state.ladderReplay = isLadderSeries;
    state.liveHeader = pack.header;
    state.killFeed = [];
    state.feedEvents = [];
    resetOverlayBanner();
    $('highlightToastBar')?.classList.add('hidden');
    hideMatchLoadingStage();
    showView('viewMatch');

    player.isReplay = true;
    player.paused = false;
    player.gameKey = `replay:${roundNo}:${gameNo}`;
    player.speed = Math.max(1, Number(state.room?.playbackSpeed) || 1);
    setupPackPlaybackState(pack);
    player.anchorFrame = 0;
    player.anchorMs = performance.now();

    syncReplayGameSelectUI(roundNo, gameNo);
    renderMatchHeader();
    initTelemetryDom(pack.header);
    renderKillFeed();
    window.ArenaRenderer?.resetEffects(pack.header);
    renderXRayHudBar();
    updateReplayScrubberUI(0, 0);
    startRafLoop();
  }

  function renderResults(room) {
    const honorsBox = $('honorsGrid');
    honorsBox.innerHTML = (room.honors || []).map(h => `
      <div class="honor-card">
        <div class="honor-title">${escapeHtml(h.title)}</div>
        <div class="honor-who">${escapeHtml(h.tankName)}</div>
        <div class="muted small">${escapeHtml(h.detail)}</div>
      </div>
    `).join('');

    const tbody = $('finalTable').querySelector('tbody');
    tbody.innerHTML = (room.standings || []).map(row => `
      <tr>
        <td><strong>#${row.overallRank}</strong></td>
        <td>${escapeHtml(row.nickname)}</td>
        <td><strong>${escapeHtml(row.tankName)}</strong></td>
        <td>${escapeHtml(row.baseModel)}</td>
        <td>v${row.version}</td>
        <td><strong class="score-hi">${row.totalScore}</strong></td>
        <td>${row.roundScores[1]} / ${row.roundScores[2]} / ${row.roundScores[3]} / ${row.roundScores[4]}</td>
        <td>${row.kills} / ${row.deaths} / ${row.suicides}</td>
        <td>${row.avgSurvivalSec}s (${Math.round(row.avgSurvivalRatio * 100)}%)</td>
        <td>${row.wins}</td>
        <td>${row.avgMs} ms</td>
      </tr>
    `).join('');

    const finalR = room.completedRounds?.length
      ? room.completedRounds[room.completedRounds.length - 1].roundNo
      : (room.maxRounds || 4);

    if (room.completedRounds?.length) {
      if (!state.resultsRoundTab || !room.completedRounds.some(r => r.roundNo === state.resultsRoundTab)) {
        state.resultsRoundTab = finalR;
      }
      $('resultsRoundBreakdownBox')?.classList.remove('hidden');
      renderRoundStandingsPanel({
        tabsEl: $('resultsRoundTabs'),
        bodyEl: $('resultsRoundBody'),
        room,
        includeTotalTab: false,
        activeTab: state.resultsRoundTab,
        onSelectTab: tab => {
          state.resultsRoundTab = tab;
          renderResults(state.room);
        },
      });
    } else {
      $('resultsRoundBreakdownBox')?.classList.add('hidden');
    }

    const cacheInfo = getRoundCacheInfo(room, finalR);
    $('resultsExportTitle').textContent = `终局数据导出与本地回放`;
    $('resultsRoundCacheStatus').textContent = `第 ${finalR} 轮已缓存 ${cacheInfo.cachedGames.length}/${cacheInfo.totalGames} 局录像`;
    if ($('btnExportFinalReplayHtml')) {
      const roundCnt = room.completedRounds?.length || finalR;
      $('btnExportFinalReplayHtml').textContent = `一键下载全 ${roundCnt} 轮可播放回放 (.html)`;
    }
    $('btnExportFinalRoundJson').textContent = `导出第 ${finalR} 轮完整数据与总榜 (.json)`;
    renderReplayPickerInto($('resultsReplayPicker'), room);
  }

  function escapeHtml(s) {
    return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  // ── Event bindings ──
  function syncJoinShareVisibility() {
    const isPlayer = $('joinRole').value === 'player';
    $('joinShareSourceWrap').classList.toggle('hidden', !isPlayer);
  }
  $('joinRole').onchange = syncJoinShareVisibility;
  syncJoinShareVisibility();

  function setCreatePowerupsMode(powerupsOn, magazineOn = false) {
    const chk = $('createPowerups');
    const magChk = $('createMagazine');
    if (chk) chk.checked = Boolean(powerupsOn);
    if (magChk) magChk.checked = Boolean(magazineOn);
    document.querySelectorAll('#createWeaponModeSeg .seg-mode-btn').forEach(btn => {
      const btnPwr = btn.dataset.powerups === 'on';
      const btnMag = btn.dataset.magazine === 'on';
      const active = btnPwr === Boolean(powerupsOn) && btnMag === Boolean(magazineOn);
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-checked', active ? 'true' : 'false');
    });
    const otLbl = $('lblCreateOvertime');
    if (otLbl) {
      otLbl.textContent = magazineOn
        ? '开启平局有限弹仓缩圈加时赛（120s 未分胜负缩圈 45s 决胜）'
        : powerupsOn
          ? '开启平局高爆缩圈加时赛（120s 未分胜负缩圈 45s 决胜）'
          : '开启平局纯主炮缩圈加时赛（120s 未分胜负缩圈 45s 决胜）';
    }
  }
  document.querySelectorAll('#createWeaponModeSeg .seg-mode-btn').forEach(btn => {
    btn.onclick = () => setCreatePowerupsMode(btn.dataset.powerups === 'on', btn.dataset.magazine === 'on');
  });
  setCreatePowerupsMode($('createPowerups') ? $('createPowerups').checked : true, $('createMagazine') ? $('createMagazine').checked : false);

  function setFormError(id, msg) {
    const el = $(id);
    if (!el) return;
    if (msg) {
      el.textContent = msg;
      el.classList.remove('hidden');
    } else {
      el.textContent = '';
      el.classList.add('hidden');
    }
  }

  $('btnCreateRoom').onclick = async () => {
    const btn = $('btnCreateRoom');
    setFormError('createRoomError', '');
    const seats = Number($('createSeats').value);
    if (!Number.isInteger(seats) || seats < 2 || seats > 32) {
      const msg = '初始席位人数须在 2 至 32 人之间。';
      setFormError('createRoomError', msg);
      toast(msg, true);
      return;
    }
    btn.disabled = true;
    try {
      const data = await api('/api/rooms', {
        method: 'POST',
        body: JSON.stringify({
          nickname: $('createNickname').value,
          passcode: $('createPasscode').value,
          initialSeats: seats,
          iterationMinutes: Number($('createIterMin').value),
          powerupsOn: $('createPowerups').checked,
          magazineOn: $('createMagazine') ? $('createMagazine').checked : false,
          progressiveScoring: $('createProgressive').checked,
          overtimeOn: $('createOvertime') ? $('createOvertime').checked : true,
          shareSourceAfterMatch: $('createShareSource').checked,
          skinUrl: state.savedSkinUrl || null,
        }),
      });
      state.code = data.code;
      state.token = data.token;
      state.role = 'player';
      $('createPasscode').value = '';
      clearSavedSession(data.code);
      connectWs(data.code, data.token);
      onRoomState(data.state);
      toast(`房间 ${data.code} 创建成功`);
    } catch (err) {
      setFormError('createRoomError', err.message);
      toast(err.message, true);
    } finally {
      btn.disabled = false;
    }
  };

  $('btnJoinRoom').onclick = async () => {
    const btn = $('btnJoinRoom');
    setFormError('joinRoomError', '');
    btn.disabled = true;
    try {
      const code = $('joinCode').value.trim().toUpperCase();
      if (!code) throw new Error('请输入房间号');
      const role = $('joinRole').value;
      clearSavedSession(code);
      const data = await api(`/api/rooms/${code}/join`, {
        method: 'POST',
        body: JSON.stringify({
          nickname: $('joinNickname').value,
          role,
          shareSourceAfterMatch: role === 'player' ? $('joinShareSource').checked : false,
          skinUrl: state.savedSkinUrl || null,
        }),
      });
      state.code = data.code;
      state.token = data.token;
      state.role = data.role;
      connectWs(data.code, data.token);
      onRoomState(data.state);
      toast(data.role === 'spectator'
        ? `已以观战身份加入房间 ${data.code}（不占参赛席位）`
        : `已加入房间 ${data.code}（参赛席 #${data.seatId}）`);
    } catch (err) {
      setFormError('joinRoomError', err.message);
      toast(err.message, true);
    } finally {
      btn.disabled = false;
    }
  };

  $('btnCopyInvite').onclick = () => {
    const url = `${location.origin}/?room=${state.code}`;
    copyText(`房间号：${state.code}\n直达链接：${url}`).then(
      () => toast('已复制房间号与邀请链接'),
      () => toast(`房间号：${state.code}`)
    );
  };

  function leaveCurrentRoom({ silent = false, useBeacon = false } = {}) {
    const code = state.code;
    const token = state.token;
    const ws = state.ws;
    if (!code || !token) {
      if (!silent) resetToEntryView();
      return;
    }

    clearSavedSession(code);
    state.code = null;
    state.token = null;
    if (ws) {
      try { ws.close(1000, 'Leave room'); } catch (_) {}
    }

    if (useBeacon && navigator.sendBeacon) {
      try {
        navigator.sendBeacon(
          `/api/rooms/${code}/leave`,
          new Blob([JSON.stringify({ token })], { type: 'application/json' })
        );
      } catch (_) {}
    } else {
      fetch(`/api/rooms/${code}/leave`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
        keepalive: true,
      }).catch(() => {});
    }

    if (!silent) {
      resetToEntryView('已退出房间，占位已清理；如需返回请重新输入房间号');
    }
  }

  $('btnLeaveRoom').onclick = () => leaveCurrentRoom();
  window.addEventListener('pagehide', () => leaveCurrentRoom({ silent: true, useBeacon: true }));

  $('btnCapPlus').onclick = async () => {
    try {
      await api(`/api/rooms/${state.code}/capacity`, {
        method: 'POST',
        body: JSON.stringify({ token: state.token, capacity: state.room.seatCapacity + 1 }),
      });
    } catch (err) { toast(err.message, true); }
  };
  $('btnCapMinus').onclick = async () => {
    try {
      await api(`/api/rooms/${state.code}/capacity`, {
        method: 'POST',
        body: JSON.stringify({ token: state.token, capacity: state.room.seatCapacity - 1 }),
      });
    } catch (err) { toast(err.message, true); }
  };
  if ($('selHostPowerups')) {
    $('selHostPowerups').onchange = async () => {
      const val = $('selHostPowerups').value;
      const wantOn = val !== 'off';
      const wantMag = val === 'mag';
      try {
        await api(`/api/rooms/${state.code}/powerups`, {
          method: 'POST',
          body: JSON.stringify({ token: state.token, powerupsOn: wantOn, magazineOn: wantMag }),
        });
      } catch (err) {
        if ($('selHostPowerups') && state.room?.config) {
          $('selHostPowerups').value = state.room.config.magazineOn ? 'mag' : (state.room.config.powerupsOn !== false ? 'on' : 'off');
        }
        toast(err.message, true);
      }
    };
  }
  if ($('selHostMapSize')) {
    $('selHostMapSize').onchange = async () => {
      try {
        const res = await api(`/api/rooms/${state.code}/map-size`, {
          method: 'POST',
          body: JSON.stringify({ token: state.token, mapSize: $('selHostMapSize').value }),
        });
        toast(`地形已调整为 ${res.effective.cols}×${res.effective.rows}`);
      } catch (err) {
        if ($('selHostMapSize') && state.room?.config?.mapSize) {
          $('selHostMapSize').value = state.room.config.mapSize;
        }
        toast(err.message, true);
      }
    };
  }

  const MODEL_VERSION_HINTS = {
    Claude: '例如：Opus 4.5 / Sonnet 4',
    GPT: '例如：6.2sol / o3-pro',
    Gemini: '例如：2.5 Pro / 3.0 Flash',
    DeepSeek: '例如：R1 / V3.1',
    '豆包 Doubao': '例如：1.6-pro / Seed-Thinking',
    Qwen: '例如：Qwen3-235B / Max',
    Grok: '例如：Grok 4',
  };

  function syncModelInputs(selEl, verEl, verWrapEl, customWrapEl) {
    if (!selEl) return;
    const isCustom = selEl.value === 'Custom';
    const isHandwritten = selEl.value === '纯手写';
    verWrapEl?.classList.toggle('hidden', isCustom || isHandwritten);
    customWrapEl?.classList.toggle('hidden', !isCustom);
    if (!isCustom && !isHandwritten && verEl) {
      verEl.placeholder = MODEL_VERSION_HINTS[selEl.value] || '例如：6.2sol';
    }
  }

  function readFullBaseModel(selEl, verEl, customEl, required = true) {
    const brand = selEl ? selEl.value : 'Custom';
    if (brand === '纯手写') return '纯手写';
    if (brand === 'Custom') {
      const val = (customEl?.value || '').trim();
      if (required && !val) {
        throw new Error('请填写自定义模型名称及具体版本（例如：Kimi k2）');
      }
      return val;
    }
    const ver = (verEl?.value || '').trim();
    if (required && !ver) {
      throw new Error(`请填写 ${brand} 的具体版本（${MODEL_VERSION_HINTS[brand] || '例如：6.2sol'}）`);
    }
    if (!ver) return '';
    if (ver.toLowerCase().startsWith(brand.toLowerCase())) {
      return ver;
    }
    return `${brand} ${ver}`;
  }

  function fillModelInputs(selEl, verEl, verWrapEl, customEl, customWrapEl, fullStr) {
    if (!selEl) return;
    const raw = String(fullStr || '').trim();
    const presets = [...selEl.options].map(o => o.value).filter(v => v !== 'Custom');
    let matchedBrand = null;
    let matchedVer = '';
    for (const brand of presets) {
      if (raw.toLowerCase() === brand.toLowerCase()) {
        matchedBrand = brand;
        matchedVer = '';
        break;
      }
      if (raw.toLowerCase().startsWith(`${brand.toLowerCase()} `) || raw.toLowerCase().startsWith(`${brand.toLowerCase()}-`)) {
        matchedBrand = brand;
        matchedVer = raw.slice(brand.length).replace(/^[\s-]+/, '').trim();
        break;
      }
    }
    if (matchedBrand) {
      selEl.value = matchedBrand;
      if (verEl) verEl.value = matchedVer;
      if (customEl) customEl.value = '';
    } else if (raw) {
      selEl.value = 'Custom';
      if (verEl) verEl.value = '';
      if (customEl) customEl.value = raw;
    }
    syncModelInputs(selEl, verEl, verWrapEl, customWrapEl);
  }

  $('selBaseModel').onchange = () => {
    syncModelInputs($('selBaseModel'), $('inpModelVersion'), $('modelVersionWrap'), $('customModelWrap'));
  };
  syncModelInputs($('selBaseModel'), $('inpModelVersion'), $('modelVersionWrap'), $('customModelWrap'));
  $('inpTankName').oninput = () => { $('inpTankName').dataset.dirty = '1'; };

  function currentMeta(requireVersion = false) {
    const bm = readFullBaseModel($('selBaseModel'), $('inpModelVersion'), $('inpCustomModel'), requireVersion);
    return {
      tankName: $('inpTankName').value.trim(),
      ...(bm ? { baseModel: bm } : {}),
      skinUrl: state.savedSkinUrl || null,
      iterationNote: $('inpIterNote').value.trim(),
    };
  }

  async function handleCodeUpload(file) {
    if (!file) return;
    try {
      const meta = currentMeta(true);
      const code = await file.text();
      const box = $('preflightResult');
      box.className = 'preflight-box';
      box.textContent = '正在隔离沙盒中运行 3 秒空白迷宫体检...';
      box.classList.remove('hidden');

      const report = await api(`/api/rooms/${state.code}/preflight`, {
        method: 'POST',
        body: JSON.stringify({ token: state.token, code, ...meta }),
      });

      if (report.ok) {
        box.className = 'preflight-box ok';
        const warn = report.warnings?.length ? `\n提示：${report.warnings.join('；')}` : '';
        box.textContent = `体检通过，版本 v${report.version} (${report.diffStats?.label || ''})\n适配方式：${report.adapterType}\n平均耗时：${report.avgMs} ms/帧（峰值 ${report.maxMs} ms）· ${report.codeLines} 行${warn}`;
        toast('代码通过 3 秒沙盒体检，可以点击准备');
      } else {
        box.className = 'preflight-box err';
        box.innerHTML = `<div><strong>体检未通过：</strong>${escapeHtml(report.error)}</div><button id="btnCopyErrFix" class="btn-xs" style="margin-top:8px">一键复制报错给 AI 修复</button>`;
        $('btnCopyErrFix').onclick = () => {
          const prompt = `我的参赛坦克 JS 代码在 3 秒空场体检中失败，请帮我修复并保持单文件纯 JS（TT.registerAI 接口，动态读取 obs.cols/rows/walls）：\n错误信息：${report.error}`;
          copyText(prompt).then(
            () => toast('已复制修复 Prompt'),
            err => toast(err.message, true)
          );
        };
      }
    } catch (err) {
      toast(err.message, true);
    } finally {
      if ($('fileCodeInput')) $('fileCodeInput').value = '';
    }
  }

  $('fileCodeInput').onchange = e => handleCodeUpload(e.target.files[0]);
  const dz = $('dropZone');
  dz.ondragover = e => { e.preventDefault(); dz.classList.add('dragover'); };
  dz.ondragleave = () => dz.classList.remove('dragover');
  dz.ondrop = e => {
    e.preventDefault(); dz.classList.remove('dragover');
    if (e.dataTransfer.files?.length) handleCodeUpload(e.dataTransfer.files[0]);
  };

  $('btnToggleReady').onclick = async () => {
    try {
      const mySeat = state.room.seats.find(s => s.seatId === state.room.mySeatId);
      await api(`/api/rooms/${state.code}/ready`, {
        method: 'POST',
        body: JSON.stringify({ token: state.token, ready: !mySeat.ready, ...currentMeta() }),
      });
    } catch (err) { toast(err.message, true); }
  };

  $('btnCarryOver').onclick = async () => {
    try {
      await api(`/api/rooms/${state.code}/carryover`, {
        method: 'POST',
        body: JSON.stringify({ token: state.token, ...currentMeta() }),
      });
      toast('已沿用上一版代码并设为准备');
    } catch (err) { toast(err.message, true); }
  };

  $('btnCopyDiagPrompt').onclick = async () => {
    try {
      const r = state.room.currentRound - 1;
      const d = await api(`/api/rooms/${state.code}/diagnostic?token=${state.token}&round=${r}`);
      await copyText(d.markdown);
      toast(`已复制第 ${r} 轮战报诊断与 AI 迭代 Prompt`);
    } catch (err) { toast(err.message, true); }
  };

  $('btnDownloadDiagMd').onclick = async () => {
    try {
      const r = state.room.currentRound - 1;
      const res = await fetch(`/api/rooms/${state.code}/diagnostic?token=${state.token}&round=${r}&format=md`);
      if (!res.ok) throw new Error('下载失败');
      const text = await res.text();
      const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `diag_${state.code}_R${r}_seat${state.room.mySeatId}.md`;
      a.click();
    } catch (err) { toast(err.message, true); }
  };

  $('btnCopyCurlCmds').onclick = async () => {
    try {
      const r = state.room.currentRound - 1;
      const base = location.origin;
      const cmds = [
        `# 1. 拉取第 ${r} 轮个人战报诊断 (.md)`,
        `curl -s "${base}/api/rooms/${state.code}/diagnostic?token=${state.token}&round=${r}&format=md" -o round${r}_diag.md`,
        `# 2. 让你的 AI 把新代码提交到 3 秒空白迷宫预检（不会打正式对手，100% 公平）`,
        `# POST ${base}/api/rooms/${state.code}/preflight  JSON: { token: "${state.token}", code: "<JS源码>", tankName: "...", baseModel: "...", iterationNote: "..." }`,
      ].join('\n');
      await copyText(cmds);
      toast('已复制 AI 专属拉取与预检命令');
    } catch (err) { toast(err.message, true); }
  };

  $('btnDownloadDiagJson').onclick = async () => {
    try {
      const r = state.room.currentRound - 1;
      const d = await api(`/api/rooms/${state.code}/diagnostic?token=${state.token}&round=${r}`);
      const blob = new Blob([JSON.stringify(d.json, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `diag_${state.code}_R${r}_seat${state.room.mySeatId}.json`;
      a.click();
    } catch (err) { toast(err.message, true); }
  };

  $('btnStartRound').onclick = async () => {
    try {
      await api(`/api/rooms/${state.code}/start`, {
        method: 'POST',
        body: JSON.stringify({ token: state.token }),
      });
    } catch (err) { toast(err.message, true); }
  };

  function syncXRayButton() {
    const on = window.ArenaRenderer?.getXRay() || false;
    const btn = $('btnToggleXRay');
    if (!btn) return;
    btn.classList.toggle('active', on);
    btn.textContent = '弹道透视';
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
  function syncBannerButton() {
    const btn = $('btnToggleBanner');
    if (!btn) return;
    btn.classList.toggle('active', state.bannerEnabled);
    btn.textContent = '播报条';
    btn.setAttribute('aria-pressed', state.bannerEnabled ? 'true' : 'false');
  }
  function syncSoundButton() {
    const muted = window.ArenaAudio?.isMuted() || false;
    const btn = $('btnToggleSound');
    btn.textContent = '音效';
    btn.setAttribute('aria-pressed', muted ? 'false' : 'true');
    btn.classList.toggle('muted', muted);
  }
  syncXRayButton();
  syncBannerButton();
  syncSoundButton();

  $('btnToggleXRay').onclick = () => {
    const next = !(window.ArenaRenderer?.getXRay());
    window.ArenaRenderer?.setXRay(next);
    syncXRayButton();
    if (state.liveHeader && state.liveFrame) {
      window.renderArenaCanvas($('arenaCanvas'), state.liveHeader, state.liveFrame);
    }
    renderXRayHudBar();
  };
  $('btnToggleBanner').onclick = () => {
    state.bannerEnabled = !state.bannerEnabled;
    if (!state.bannerEnabled) $('highlightToastBar')?.classList.add('hidden');
    syncBannerButton();
  };
  $('btnToggleSound').onclick = () => {
    const nextMuted = !(window.ArenaAudio?.isMuted());
    window.ArenaAudio?.setMuted(nextMuted);
    syncSoundButton();
  };

  // Re-fit the arena when the window or container changes size (also while paused / between frames)
  let arenaResizeRaf = 0;
  function scheduleArenaResize() {
    if (arenaResizeRaf) return;
    arenaResizeRaf = requestAnimationFrame(() => {
      arenaResizeRaf = 0;
      if ($('viewMatch').classList.contains('hidden') || !state.liveHeader || !state.liveFrame) return;
      window.renderArenaCanvas($('arenaCanvas'), state.liveHeader, state.liveFrame, 0);
      renderXRayHudBar();
    });
  }
  window.addEventListener('resize', scheduleArenaResize);
  if (typeof ResizeObserver !== 'undefined' && document.querySelector('.canvas-wrap')) {
    new ResizeObserver(scheduleArenaResize).observe(document.querySelector('.canvas-wrap'));
  }
  $('arenaCanvas').onclick = e => {
    if (!state.liveHeader || !state.liveFrame || !window.ArenaRenderer?.getXRay()) return;
    const pinned = window.ArenaRenderer.pinXRayAtCanvas($('arenaCanvas'), state.liveHeader, state.liveFrame, e.clientX, e.clientY);
    window.renderArenaCanvas($('arenaCanvas'), state.liveHeader, state.liveFrame);
    renderXRayHudBar();
    if (pinned) {
      const p = (state.liveHeader.players || []).find(x => x.seatId === pinned);
      toast(`X-Ray 已锁定 ${p ? p.tankName : `#${pinned}`}`);
    }
  };

  document.querySelectorAll('.sort-btn').forEach(btn => {
    btn.onclick = () => {
      state.sortMode = btn.dataset.sort === 'game' ? 'game' : 'total';
      document.querySelectorAll('.sort-btn').forEach(b => b.classList.toggle('active', b.dataset.sort === state.sortMode));
      renderMatchTelemetry();
    };
  });

  $('btnReplayPlayPause').onclick = () => {
    if (!state.replayMode || !player.pack) return;
    const maxIdx = Math.max(0, player.pack.frames.length - 1);
    if (player.paused || !player.active) {
      if (player.anchorFrame >= maxIdx) {
        seekReplayToFrame(0);
      } else {
        player.anchorMs = performance.now();
      }
      startRafLoop();
    } else {
      const elapsedSec = Math.max(0, (performance.now() - player.anchorMs) / 1000);
      const curIdx = Math.min(maxIdx, Math.floor(player.anchorFrame + elapsedSec * player.fps * player.speed));
      player.anchorFrame = curIdx;
      player.paused = true;
      stopPlayerLoop();
      $('btnReplayPlayPause').textContent = '继续';
    }
  };

  function stepReplayByFrames(delta) {
    if (!state.replayMode || !player.pack || !player.pack.frames.length) return;
    const maxIdx = Math.max(0, player.pack.frames.length - 1);
    let baseIdx = Math.round(player.anchorFrame || 0);
    if (!player.paused && player.active) {
      const elapsedSec = Math.max(0, (performance.now() - player.anchorMs) / 1000);
      baseIdx = Math.min(maxIdx, Math.floor(player.anchorFrame + elapsedSec * player.fps * player.speed));
    }
    player.paused = true;
    stopPlayerLoop();
    if ($('btnReplayPlayPause')) $('btnReplayPlayPause').textContent = '继续';
    seekReplayToFrame(Math.max(0, Math.min(maxIdx, baseIdx + delta)));
  }

  if ($('btnReplayPrevFrame')) $('btnReplayPrevFrame').onclick = () => stepReplayByFrames(-1);
  if ($('btnReplayNextFrame')) $('btnReplayNextFrame').onclick = () => stepReplayByFrames(1);

  window.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      if ($('notifPopover') && !$('notifPopover').classList.contains('hidden')) {
        closeNotifPopover(true);
        return;
      }
      if ($('docModal') && !$('docModal').classList.contains('hidden')) {
        $('docModal').classList.add('hidden');
        return;
      }
      if ($('skinModal') && !$('skinModal').classList.contains('hidden')) {
        $('skinModal').classList.add('hidden');
        return;
      }
      if ($('ladderModal') && !$('ladderModal').classList.contains('hidden') && !ladder.submitting) {
        closeLadderModal();
        return;
      }
    }
    if (!state.replayMode || $('viewMatch').classList.contains('hidden')) return;
    const tag = (e.target && e.target.tagName) ? e.target.tagName.toUpperCase() : '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON') return;
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      stepReplayByFrames(-1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      stepReplayByFrames(1);
    } else if (e.key === ' ') {
      e.preventDefault();
      $('btnReplayPlayPause')?.click();
    }
  });

  $('replayScrubber').oninput = e => {
    if (!state.replayMode || !player.pack) return;
    player.paused = true;
    stopPlayerLoop();
    $('btnReplayPlayPause').textContent = '继续';
    seekReplayToFrame(Number(e.target.value));
  };

  document.querySelectorAll('.speed-btn').forEach(btn => {
    btn.onclick = async () => {
      const spd = Number(btn.dataset.speed) || 1;
      if (state.replayMode || state.liveSeries) {
        if (player.pack && player.active) {
          const now = performance.now();
          const cur = player.anchorFrame + ((now - player.anchorMs) / 1000) * player.fps * player.speed;
          player.anchorFrame = Math.min(player.pack.frames.length - 1, Math.max(0, cur));
          player.anchorMs = now;
        }
        player.speed = spd;
        if (state.liveSeries) state.liveSeries.speed = spd;
        document.querySelectorAll('.speed-btn').forEach(b => b.classList.toggle('active', Number(b.dataset.speed) === spd));
        return;
      }
      if (!state.room?.isHost) return;
      try {
        await api(`/api/rooms/${state.code}/playback`, {
          method: 'POST',
          body: JSON.stringify({ token: state.token, speed: spd }),
        });
      } catch (err) { toast(err.message, true); }
    };
  });

  $('btnSkipGame').onclick = async () => {
    if (state.liveSeries) {
      skipCurrentLiveSeriesGame();
      return;
    }
    try {
      await api(`/api/rooms/${state.code}/playback`, {
        method: 'POST',
        body: JSON.stringify({ token: state.token, skipGame: true }),
      });
    } catch (err) { toast(err.message, true); }
  };

  if ($('btnFastSettleLive')) $('btnFastSettleLive').onclick = () => fastSettleLiveSeries();
  if ($('btnLoadingFastSettle')) $('btnLoadingFastSettle').onclick = () => fastSettleLiveSeries();
  if ($('btnLoadingExitLive')) $('btnLoadingExitLive').onclick = () => exitLiveSeriesBroadcast({ keepBackgroundPolling: true });

  function cleanupDetachedReplay() {
    if (!state.replayMode) return;
    stopPlayerLoop();
    resetOverlayBanner();
    state.replayMode = false;
    state.ladderReplay = false;
    state.replayReturnView = '';
    state.activeSeriesGames = null;
    $('replayGameSelect')?.classList.add('hidden');
    clearInterval(state.replayTimer);
  }

  $('btnExitReplay').onclick = () => {
    if (state.liveSeries) {
      exitLiveSeriesBroadcast({ keepBackgroundPolling: true });
      return;
    }
    const retView = state.replayReturnView;
    const wasLadder = state.ladderReplay;
    cleanupDetachedReplay();
    if (retView === 'viewFfaLadder') {
      showView('viewFfaLadder');
      return;
    }
    if (wasLadder) {
      showView('viewLadder');
      return;
    }
    onRoomState(state.room);
  };

  $('btnExportLobbyReplayHtml').onclick = () => {
    const rounds = state.room?.completedRounds || [];
    if (!rounds.length) return;
    exportStandaloneReplayHtml(rounds[rounds.length - 1].roundNo, false);
  };
  $('btnExportLobbyRoundJson').onclick = () => {
    const rounds = state.room?.completedRounds || [];
    if (!rounds.length) return;
    exportRoundBundleJson(rounds[rounds.length - 1].roundNo, false);
  };
  $('btnExportLobbyRoundMd').onclick = () => {
    const rounds = state.room?.completedRounds || [];
    if (!rounds.length) return;
    exportRoundReportMd(rounds[rounds.length - 1].roundNo, false);
  };
  $('btnExportFinalReplayHtml').onclick = () => {
    const rounds = state.room?.completedRounds || [];
    const finalR = rounds.length ? rounds[rounds.length - 1].roundNo : (state.room?.maxRounds || 4);
    exportStandaloneReplayHtml(finalR, true);
  };
  $('btnExportFinalRoundJson').onclick = () => {
    const rounds = state.room?.completedRounds || [];
    const finalR = rounds.length ? rounds[rounds.length - 1].roundNo : (state.room?.maxRounds || 4);
    exportRoundBundleJson(finalR, true);
  };
  $('btnExportFinalRoundMd').onclick = () => {
    const rounds = state.room?.completedRounds || [];
    const finalR = rounds.length ? rounds[rounds.length - 1].roundNo : (state.room?.maxRounds || 4);
    exportRoundReportMd(finalR, true);
  };
  $('btnExportReplayVideo').onclick = () => {
    if (!state.replayMode || !player.pack) return;
    startGameVideoExport(player.pack);
  };
  $('btnCancelVideoExport').onclick = () => cancelActiveVideoExport();

  $('btnLoadAudit').onclick = async () => {
    try {
      const data = await api(`/api/rooms/${state.code}/audit?token=${state.token}`);
      const box = $('auditContainer');
      box.classList.remove('hidden');
      box.innerHTML = '';
      for (const p of data.players) {
        const div = document.createElement('div');
        div.className = 'audit-player';
        const consentBadge = p.shareSourceAfterMatch
          ? '<span class="badge ok">已同意赛后公开</span>'
          : '<span class="badge lock">赛后源码保密</span>';
        div.innerHTML = `<div class="audit-head"><strong>#${p.seatId} ${escapeHtml(p.tankName)} (${escapeHtml(p.nickname)} · ${escapeHtml(p.baseModel)})</strong>${consentBadge}</div>`;
        const tabs = document.createElement('div');
        tabs.className = 'audit-tabs';

        if (!p.shareSourceAfterMatch) {
          p.versions.forEach(v => {
            const tag = document.createElement('span');
            tag.className = 'badge';
            tag.textContent = `v${v.version} (${v.diffStats?.label || ''}${v.avgMs != null ? ` · ${v.avgMs}ms` : ''})`;
            tabs.appendChild(tag);
          });
          div.appendChild(tabs);
          const locked = document.createElement('div');
          locked.className = 'audit-locked';
          locked.textContent = '该选手入场前未勾选「同意赛后公开源码」，源码按约定严格保密，服务端未下发源码内容。';
          div.appendChild(locked);
          box.appendChild(div);
          continue;
        }

        let currentVer = p.versions[p.versions.length - 1] || null;
        const pre = document.createElement('pre');
        pre.className = 'code-view';
        const renderVer = v => {
          currentVer = v;
          if (!v) return;
          pre.textContent = `// 迭代说明：${v.iterationNote || '无'}\n// 平均耗时：${v.avgMs ?? '—'} ms/帧\n\n${v.code || ''}`;
        };

        p.versions.forEach((v, idx) => {
          const b = document.createElement('button');
          b.className = `btn-xs ${idx === p.versions.length - 1 ? 'active' : ''}`;
          b.textContent = `v${v.version} (${v.diffStats?.label || ''})`;
          b.onclick = () => {
            tabs.querySelectorAll('button').forEach(x => x.classList.remove('active'));
            b.classList.add('active');
            renderVer(v);
          };
          tabs.appendChild(b);
        });
        renderVer(currentVer);

        const actions = document.createElement('div');
        actions.className = 'audit-actions';
        const btnCopy = document.createElement('button');
        btnCopy.className = 'btn-xs';
        btnCopy.textContent = '复制当前版本';
        btnCopy.onclick = async () => {
          if (!currentVer?.code) return;
          try {
            await copyText(currentVer.code);
            toast(`已复制 ${p.tankName} v${currentVer.version} 源码`);
          } catch (err) { toast(err.message, true); }
        };
        const btnDl = document.createElement('button');
        btnDl.className = 'btn-xs';
        btnDl.textContent = '下载 .js';
        btnDl.onclick = () => {
          if (!currentVer?.code) return;
          const safeName = String(p.tankName || 'tank').replace(/[^\w\-\u4e00-\u9fa5]+/g, '_');
          const blob = new Blob([currentVer.code], { type: 'application/javascript;charset=utf-8' });
          const a = document.createElement('a');
          a.href = URL.createObjectURL(blob);
          a.download = `seat${p.seatId}_${safeName}_v${currentVer.version}.js`;
          a.click();
          setTimeout(() => URL.revokeObjectURL(a.href), 2000);
        };
        actions.appendChild(btnCopy);
        actions.appendChild(btnDl);

        div.appendChild(tabs);
        div.appendChild(actions);
        div.appendChild(pre);
        box.appendChild(div);
      }
    } catch (err) { toast(err.message, true); }
  };

  // Doc modal
  document.querySelectorAll('.btn-doc').forEach(btn => {
    btn.onclick = async () => {
      try {
        const data = await api(`/api/docs/${btn.dataset.doc}`);
        state.currentDocMarkdown = data.content || '';
        $('docModalTitle').textContent = data.title;
        $('docModalBody').innerHTML = renderMarkdownBasic(data.content);
        $('docModal').classList.remove('hidden');
      } catch (err) { toast(err.message, true); }
    };
  });
  $('btnCopyDoc').onclick = async () => {
    try {
      if (!state.currentDocMarkdown) return;
      await copyText(state.currentDocMarkdown);
      toast('已复制当前文档全文');
    } catch (err) { toast(err.message, true); }
  };
  $('btnCloseDoc').onclick = () => $('docModal').classList.add('hidden');
  document.querySelector('.modal-backdrop').onclick = () => $('docModal').classList.add('hidden');

  // ══════════════════════════ 天梯赛 (Ladder · 多赛道独立隔离) ══════════════════════════
  const GATEKEEPER_ID = 'gatekeeper_fablev2';
  const ladder = {
    mode: 'standard',     // 'standard' | 'pure' | 'magazine'
    portalMode: 'standard',
    portalSummary: null,
    authToken: (() => { try { return localStorage.getItem('ladder_auth') || ''; } catch (_) { return ''; } })(),
    requirePasscode: true,
    data: null,
    expandedDefIds: new Set(),
    record: null,
    recordsByMode: { standard: null, pure: null, magazine: null },
    loadingByMode: { standard: false, pure: false, magazine: false },
    pollTimer: null,
    pollingJobId: '',
    authMode: 'recover',
    target: null,
    fileCode: '',
    fileName: '',
    submitting: false,
  };

  function ladderTrackName(mode = ladder.mode) {
    if (mode === 'pure') return '无道具纯主炮榜';
    if (mode === 'magazine') return '战术有限弹仓榜';
    return '标准道具榜';
  }

  function ladderTrackShortName(mode = ladder.mode) {
    if (mode === 'pure') return '无道具榜';
    if (mode === 'magazine') return '弹仓榜';
    return '道具榜';
  }

  function ladderSaveToken(tok) {
    ladder.authToken = tok || '';
    try {
      if (tok) localStorage.setItem('ladder_auth', tok);
      else localStorage.removeItem('ladder_auth');
    } catch (_) {}
  }

  // Tiny IndexedDB cache: keep ONLY the latest 1 challenge record per track per player locally (0 repeat traffic)
  function idbOpen() {
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') return reject(new Error('no idb'));
      const req = indexedDB.open('arena_ladder', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('records');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async function idbGet(key) {
    try {
      const db = await idbOpen();
      return await new Promise(resolve => {
        const tx = db.transaction('records', 'readonly');
        const r = tx.objectStore('records').get(key);
        r.onsuccess = () => resolve(r.result || null);
        r.onerror = () => resolve(null);
      });
    } catch (_) { return null; }
  }
  function idbTrackKey(trackMode, playerId) {
    return `track_${normalizeClientLadderMode(trackMode)}_${playerId || 'me'}`;
  }
  async function idbGetLatest(trackMode, playerId, expectedChallengeId) {
    const norm = normalizeClientLadderMode(trackMode);
    let wrap = await idbGet(idbTrackKey(norm, playerId));
    if (wrap && wrap.challengeId === expectedChallengeId) return wrap.val;
    wrap = await idbGet(`track_${norm}`);
    if (wrap && wrap.challengeId === expectedChallengeId) return wrap.val;
    return null;
  }
  async function idbPutLatest(trackMode, playerId, challengeId, val) {
    try {
      const norm = normalizeClientLadderMode(trackMode);
      const db = await idbOpen();
      await new Promise(resolve => {
        const tx = db.transaction('records', 'readwrite');
        const store = tx.objectStore('records');
        store.put({ challengeId, val }, idbTrackKey(norm, playerId));
        store.delete(`track_${norm}`);
        store.delete('latest');
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch (_) {}
  }

  function normalizeClientLadderMode(raw) {
    if (raw === 'pure') return 'pure';
    if (raw === 'magazine') return 'magazine';
    return 'standard';
  }

  function syncLadderTrackTabUI() {
    const sum = ladder.data?.tracksSummary || ladder.portalSummary || null;
    document.querySelectorAll('#ladderTrackTabs [data-ladder-mode]').forEach(btn => {
      const m = normalizeClientLadderMode(btn.dataset.ladderMode);
      const active = m === ladder.mode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
      const label = ladderTrackName(m);
      const cnt = sum && sum[m] && typeof sum[m].rankedCount === 'number' ? sum[m].rankedCount : null;
      btn.innerHTML = cnt != null ? `${label}<span class="track-cnt">${cnt}</span>` : label;
    });
    if ($('ladderBoardTitle')) $('ladderBoardTitle').textContent = ladderTrackName(ladder.mode);
    if ($('ladderRecordTitle')) {
      $('ladderRecordTitle').textContent = `最近一次挑战记录（${ladderTrackShortName(ladder.mode)}）`;
    }
  }

  function setLadderMode(nextMode) {
    const norm = normalizeClientLadderMode(nextMode);
    const changed = ladder.mode !== norm;
    ladder.mode = norm;
    ladder.portalMode = norm;
    if (changed) {
      ladder.expandedDefIds.clear();
      ladder.record = ladder.recordsByMode[norm] || null;
    }
    syncLadderTrackTabUI();
    if (changed) renderLadderRecord();
    loadLadder();
  }

  function openLadderView(initialMode = null) {
    if (initialMode === 'pure' || initialMode === 'standard' || initialMode === 'magazine') {
      if (ladder.mode !== initialMode) {
        ladder.mode = initialMode;
        ladder.expandedDefIds.clear();
      }
    }
    ladder.record = ladder.recordsByMode[ladder.mode] || null;
    syncLadderTrackTabUI();
    renderLadderRecord();
    showView('viewLadder');
    loadLadder();
  }

  async function loadLadder() {
    const reqMode = ladder.mode;
    try {
      const qsParams = new URLSearchParams({ mode: reqMode });
      if (ladder.authToken) qsParams.set('token', ladder.authToken);
      const data = await api(`/api/ladder?${qsParams.toString()}`);
      if (reqMode !== ladder.mode) return;
      if (ladder.authToken && !data.me) ladderSaveToken('');
      ladder.data = data;
      if (data.tracksSummary) ladder.portalSummary = data.tracksSummary;
      renderLadder();
      if (data.me?.activeJobId && ladder.pollingJobId !== data.me.activeJobId && state.liveSeries?.jobId !== data.me.activeJobId) {
        startLadderPolling(data.me.activeJobId);
      }
      if (data.me?.latestChallengeMeta) {
        loadLadderRecord(false, reqMode, data.me.playerId, data.me.latestChallengeMeta);
      } else {
        ladder.recordsByMode[reqMode] = null;
        if (reqMode === ladder.mode) {
          ladder.record = null;
          renderLadderRecord();
        }
      }
    } catch (err) {
      toast(err.message, true);
    }
  }

  function renderLadder() {
    const d = ladder.data;
    if (!d) return;
    syncLadderTrackTabUI();
    const curMode = d.mode || ladder.mode;
    const isPure = curMode === 'pure';
    const isMag = curMode === 'magazine';
    const rules = d.rules || {};
    $('ladderRulePills').innerHTML = [
      `<span class="meta-pill accent">1v1 单挑</span>`,
      isMag
        ? `<span class="meta-pill warn">6发有限弹仓 · 空仓2.6s装填</span>`
        : isPure
          ? `<span class="meta-pill pure">无道具 · 纯主炮硬核弹道</span>`
          : `<span class="meta-pill">随机道具 + 3秒落点预告</span>`,
      `<span class="meta-pill">${rules.pairsCount || 5} 组地图 × 正反换边 = ${rules.maxGames || 10} 局</span>`,
      `<span class="meta-pill">先胜 ${rules.earlyStopWins || 6} 局提前结束</span>`,
      `<span class="meta-pill">地形 ${String(rules.mapSize || '7x7').replace('x', '×')}</span>`,
      `<span class="meta-pill ok">QuickJS 32MB 沙盒在线</span>`,
    ].join('');

    const me = d.me;
    if (me) reconcilePlayerSkinWithLocal(me.skinUrl || null, 'ladder');
    const idBox = $('ladderIdentityBox');
    if (me) {
      const boardShort = ladderTrackShortName(curMode);
      idBox.innerHTML = `
        <span class="id-name">${escapeHtml(me.nickname)}</span>
        ${me.ranked ? `<span class="badge model">${escapeHtml(me.baseModel)}</span>` : ''}
        <span class="badge ${(isPure || isMag) && me.ranked ? 'warn' : ''}">${boardShort} · ${me.ranked ? `第 ${me.rank} 名` : '未入榜'}</span>
        <span class="muted small">胜 ${me.wins} / ${me.totalMatches}</span>
        <button type="button" id="btnLadderLogout" class="btn-xs">退出登录</button>`;
      $('btnLadderLogout').onclick = () => {
        ladderSaveToken('');
        ladder.record = null;
        ladder.recordsByMode = { standard: null, pure: null, magazine: null };
        stopLadderPolling();
        $('ladderJobCard').classList.add('hidden');
        loadLadder();
      };
    } else {
      idBox.innerHTML = `<button type="button" id="btnLadderLogin" class="btn-primary btn-xs">登录 / 注册（各赛道通用）</button>`;
      $('btnLadderLogin').onclick = () => openLadderModal(null, 'recover');
    }

    renderLadderLiveBanner(d.liveBroadcast || null, me);
    renderLadderStandings();
    const myHistory = me?.defenseHistory || [];
    $('ladderMyDefenseCard').classList.toggle('hidden', !myHistory.length);
    $('ladderMyDefenseBody').innerHTML = myHistory.length ? renderDefenseHistory(myHistory) : '';
  }

  const defenseTimeFormat = new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });

  function renderDefenseHistory(history) {
    if (!history.length) return '<p class="muted small">暂无可查看的明细</p>';
    const sorted = history.slice().sort((a, b) => (b.at || '').localeCompare(a.at || ''));
    return `<ul class="ladder-def-list">${sorted.map(item => {
      const date = item.at ? new Date(item.at) : null;
      const when = date && Number.isFinite(date.getTime()) ? defenseTimeFormat.format(date).replace('/', '-') : '';
      const rank = item.rankBefore != null && item.rankAfter != null && item.rankBefore !== item.rankAfter
        ? `<span>名次 #${item.rankBefore} → #${item.rankAfter}</span>` : '';
      const replayBtn = item.hasReplay && item.challengeId
        ? `<button type="button" class="btn-xs" data-hist-replay="${escapeHtml(item.challengeId)}" title="本赛道最近 1 场被挑战对局 · 通过 Action Tape 重建 60fps 逐帧回放">60fps 回放</button>`
        : '';
      return `<li>
        <div class="ladder-def-opponent">
          ${item.defended ? '<span class="def-badge win">守擂胜</span>' : '<span class="def-badge lose">守擂败</span>'}
          <span>被 <strong>${escapeHtml(item.challengerNickname)}</strong> <span class="badge model">${escapeHtml(item.challengerBaseModel || '-')}</span> 挑战</span>
        </div>
        <div class="ladder-def-meta">
          <span>比分 <strong>${item.defenderWins} : ${item.challengerWins}</strong>${item.draws ? `（平 ${item.draws}）` : ''}</span>
          ${rank}${when ? `<time datetime="${date.toISOString()}">${when}</time>` : ''}
          ${replayBtn}
        </div>
      </li>`;
    }).join('')}</ul>`;
  }

  function renderLadderRow(entry, id, rowClass, rank, action) {
    const nickname = escapeHtml(entry.nickname);
    const model = escapeHtml(entry.baseModel);
    const history = entry.defenseHistory || [];
    const latest = history[0];
    const count = entry.defenseCount || history.length;
    const expanded = Boolean(count && ladder.expandedDefIds.has(id));
    const wins = entry.defenseWins || 0;
    const losses = entry.defenseLosses || 0;
    const toggle = count ? `<button type="button" class="btn-def-toggle" data-def-toggle="${id}" aria-expanded="${expanded}">
      <span>${wins}胜 ${losses}败 <span aria-hidden="true">${expanded ? '▴' : '▾'}</span></span>
      ${latest ? `<span class="def-latest">最近 vs ${escapeHtml(latest.challengerNickname)} · ${latest.defended ? '胜' : '败'}</span>` : ''}
    </button>` : '<span class="muted small">暂无被挑战</span>';
    const skinIcon = entry.skinUrl ? `<img class="skin-thumb" src="${escapeHtml(entry.skinUrl)}" alt="" />` : '';
    return `<tr class="${rowClass}">
      <td>${rank}</td>
      <td>
        <span class="ladder-nick">${skinIcon}${nickname}</span>
        <div class="ladder-mobile-sub"><span class="badge model">${model}</span>${toggle}</div>
      </td>
      <td class="col-model">${model}</td>
      <td><span class="ladder-wl">${entry.wins || 0}/${entry.totalMatches || 0}</span></td>
      <td class="col-def col-def-desktop">${toggle}</td>
      <td class="ladder-action">${action}</td>
    </tr>${expanded ? `
      <tr class="ladder-def-detail-row"><td colspan="6">
        <div class="ladder-def-title">${nickname} 的被挑战记录（共 ${count} 场，守擂 ${wins} 胜 ${losses} 败 · 各赛道仅保留最近 1 场回放）</div>
        ${renderDefenseHistory(history)}
      </td></tr>` : ''}`;
  }

  function renderLadderStandings() {
    const d = ladder.data;
    const me = d.me;
    const rows = [];
    const myRank = me?.ranked ? me.rank : null;
    const q = ($('ladderSearchInput')?.value || '').trim().toLowerCase();
    for (const s of d.standings || []) {
      if (q && !`${s.nickname} ${s.baseModel}`.toLowerCase().includes(q)) continue;
      const isMe = me && s.playerId === me.playerId;
      let btn = '';
      if (isMe) {
        btn = s.rank === 1
          ? `<button type="button" class="btn-xs btn-challenge" data-target="${s.playerId}">更新守擂</button>`
          : `<span class="muted small">我</span>`;
      } else if (myRank != null && s.rank > myRank) {
        btn = `<span class="muted small">—</span>`;
      } else {
        btn = `<button type="button" class="btn-xs btn-challenge" data-target="${s.playerId}">挑战他</button>`;
      }
      const medal = s.rank <= 3 ? ` r${s.rank}` : '';
      rows.push(renderLadderRow(s, s.playerId, isMe ? 'me-row' : '', `<span class="rank-medal${medal}">#${s.rank}</span>`, btn));
    }
    if (!rows.length) {
      const emptyMsg = (d.mode || ladder.mode) === 'pure'
        ? '无道具纯主炮榜虚位以待 · 第一个在纯主炮规则下击败守门员 Fable v2 的人将登顶第 1 名'
        : '榜单虚位以待 · 第一个击败守门员 Fable v2 的人将登顶第 1 名';
      rows.push(`<tr><td colspan="6" class="ladder-empty">${emptyMsg}</td></tr>`);
    }
    const gk = d.gatekeeper || {};
    const gkBtn = myRank
      ? `<span class="muted small">已通过</span>`
      : `<button type="button" class="btn-xs btn-challenge" data-target="${GATEKEEPER_ID}">挑战他</button>`;
    rows.push(renderLadderRow(
      { ...gk, nickname: gk.nickname || 'Fable v2', baseModel: gk.baseModel || '官方基准' },
      GATEKEEPER_ID, 'gk-row', '<span class="rank-medal gk">守门员</span>', gkBtn,
    ));
    $('ladderTbody').innerHTML = rows.join('');
  }

  async function playHistoricalLadderChallenge(challengeId) {
    try {
      toast('正在从 Action Tape 重建 60fps 满帧回放...');
      const bundle = await api(`/api/ladder/replay/${encodeURIComponent(challengeId)}`);
      if (!bundle?.games?.length) throw new Error('该场录像为空');
      loadSeriesIntoReplayCache('LH', bundle.games);
      state.replayReturnView = 'viewLadder';
      startReplay('LH', bundle.games[0].gameNo || 1);
    } catch (err) {
      toast(err.message, true);
    }
  }

  if ($('ladderSearchInput')) $('ladderSearchInput').oninput = () => { if (ladder.data) renderLadderStandings(); };
  if ($('ladderMyDefenseBody')) {
    $('ladderMyDefenseBody').onclick = ev => {
      const b = ev.target.closest('button[data-hist-replay]');
      if (b) playHistoricalLadderChallenge(b.dataset.histReplay);
    };
  }

  $('ladderTbody').onclick = event => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.dataset.histReplay) {
      playHistoricalLadderChallenge(button.dataset.histReplay);
      return;
    }
    if (button.dataset.target) {
      onLadderChallengeClick(button.dataset.target);
      return;
    }
    const id = button.dataset.defToggle;
    if (!id) return;
    if (!ladder.expandedDefIds.delete(id)) ladder.expandedDefIds.add(id);
    const mobile = Boolean(button.closest('.ladder-mobile-sub'));
    renderLadderStandings();
    const toggles = $('ladderTbody').querySelectorAll(mobile ? '.ladder-mobile-sub .btn-def-toggle' : '.col-def .btn-def-toggle');
    Array.from(toggles).find(toggle => toggle.dataset.defToggle === id)?.focus({ preventScroll: true });
  };

  function onLadderChallengeClick(targetId) {
    const d = ladder.data || {};
    const me = d.me;
    if (!me) {
      toast('请先登录或注册后再发起挑战', true);
      openLadderModal(null, 'recover');
      return;
    }
    if (ladder.pollingJobId) {
      toast('你有一场挑战正在进行中，请等待结算', true);
      return;
    }
    if (targetId === GATEKEEPER_ID) {
      openLadderModal({ id: GATEKEEPER_ID, nickname: d.gatekeeper?.nickname || 'Fable v2', kind: 'gatekeeper' });
      return;
    }
    const t = (d.standings || []).find(s => s.playerId === targetId);
    if (!t) return;
    if (!me.ranked) {
      toast('你尚未入榜，请先挑战守门员 Fable v2，胜场多于对方即可入榜', true);
      return;
    }
    if (t.playerId === me.playerId) {
      if (me.rank !== 1) return;
      openLadderModal({ id: t.playerId, nickname: t.nickname, kind: 'self' });
      return;
    }
    if (t.rank >= me.rank) {
      toast('只能向上挑战排名比你高的选手', true);
      return;
    }
    openLadderModal({ id: t.playerId, nickname: t.nickname, rank: t.rank, kind: 'rank' });
  }

  function setLadderAuthMode(mode) {
    ladder.authMode = mode;
    document.querySelectorAll('[data-auth-mode]').forEach(b => b.classList.toggle('active', b.dataset.authMode === mode));
    $('ladderNickWrap').classList.toggle('hidden', mode === 'recover');
    if (!ladder.target) {
      if (mode === 'recover') {
        $('ladderModalTitle').textContent = '登录天梯赛（全赛道通用）';
        $('ladderModalTarget').textContent = '输入你注册专属昵称时使用的天梯口令即可登录，同一身份可通行 1v1 三赛道与九人混战三赛道。';
        $('btnLadderSubmit').textContent = '登录';
      } else {
        $('ladderModalTitle').textContent = '注册天梯赛（全赛道通用）';
        $('ladderModalTarget').textContent = '输入天梯专用口令并设置唯一专属昵称（兼坦克名），一码通行 1v1 三赛道与九人混战三赛道，各赛道排名与守擂代码各自独立。';
        $('btnLadderSubmit').textContent = '注册并登录';
      }
    }
  }

  function openLadderModal(target, authMode = 'recover') {
    ladder.target = target;
    const isAuthOnly = !target;
    const isPure = ladder.mode === 'pure';
    $('ladderModalError').classList.add('hidden');
    $('ladderAuthFields').classList.toggle('hidden', !isAuthOnly);
    $('ladderDropZone').classList.toggle('hidden', isAuthOnly);
    $('ladderWatchLiveWrap')?.classList.toggle('hidden', isAuthOnly);
    $('ladderModelBlock').classList.toggle('hidden', isAuthOnly);
    const trackTag = $('ladderModalTrackTag');
    if (trackTag) {
      trackTag.classList.toggle('hidden', isAuthOnly);
      trackTag.classList.toggle('pure', isPure);
      trackTag.textContent = ladder.mode === 'magazine'
        ? '当前挑战赛道：战术有限弹仓榜 · 6 发弹仓 + 空仓 2.6s 整仓装填 + 扩容弹夹'
        : isPure
          ? '当前挑战赛道：无道具纯主炮榜 · 全场禁用道具（纯几何弹道对决）'
          : '当前挑战赛道：标准道具榜 · 随机刷新特殊武器（含 3 秒落点预告）';
    }

    if (isAuthOnly) {
      setLadderAuthMode(authMode === 'register' ? 'register' : 'recover');
    } else {
      const rules = ladder.data?.rules || {};
      const games = `${rules.maxGames || 10} 局（先胜 ${rules.earlyStopWins || 6} 局即结束）`;
      const boardName = ladderTrackName(ladder.mode);
      if (target.kind === 'gatekeeper') {
        $('ladderModalTitle').textContent = `闯关入榜 · ${boardName}`;
        $('ladderModalTarget').textContent = `对手：守门员 · ${target.nickname} · ${games}，胜场多于对方即进入${boardName}。`;
      } else if (target.kind === 'self') {
        $('ladderModalTitle').textContent = `更新守擂代码 · ${boardName}`;
        $('ladderModalTarget').textContent = `新代码 vs 你在${boardName}当前的守擂代码 · ${games}，新代码胜场更多才会替换（不影响另一榜单守擂代码）。`;
      } else {
        $('ladderModalTitle').textContent = `挑战${boardName}第 ${target.rank} 名`;
        $('ladderModalTarget').textContent = `对手：${target.nickname} · ${games}，获胜即顶替其在${boardName}的名次并更新本榜守擂代码。`;
      }
      $('btnLadderSubmit').textContent = '提交代码并开始挑战';
      if (ladder.data?.me?.ranked && ladder.data?.me?.baseModel) {
        fillModelInputs(
          $('ladderBaseModel'),
          $('ladderModelVersion'),
          $('ladderModelVersionWrap'),
          $('ladderCustomModel'),
          $('ladderCustomModelWrap'),
          ladder.data.me.baseModel
        );
      } else {
        syncModelInputs($('ladderBaseModel'), $('ladderModelVersion'), $('ladderModelVersionWrap'), $('ladderCustomModelWrap'));
      }
    }
    ladder.fileCode = '';
    ladder.fileName = '';
    $('ladderFileInput').value = '';
    $('ladderFileLabel').textContent = '点击选择或拖拽单文件 .js 坦克代码';
    $('ladderModal').classList.remove('hidden');
  }

  function closeLadderModal() {
    $('ladderModal').classList.add('hidden');
  }

  async function onLadderFile(file) {
    if (!file) return;
    if (file.size > 256 * 1024) {
      toast('代码文件不能超过 256 KB', true);
      return;
    }
    ladder.fileCode = await file.text();
    ladder.fileName = file.name;
    $('ladderFileLabel').textContent = `已选择：${file.name}（${(file.size / 1024).toFixed(1)} KB）`;
  }

  async function submitLadderModal() {
    if (ladder.submitting) return;
    const errEl = $('ladderModalError');
    errEl.classList.add('hidden');
    const showErr = msg => { errEl.textContent = msg; errEl.classList.remove('hidden'); };
    const passcode = $('ladderPasscode').value.trim();
    const nickname = $('ladderNickname').value.trim();
    const btn = $('btnLadderSubmit');

    ladder.submitting = true;
    btn.disabled = true;
    try {
      if (!ladder.target) {
        if (ladder.authMode === 'recover') {
          if (!passcode) throw new Error('请输入天梯口令');
          const res = await api('/api/ladder/auth', {
            method: 'POST',
            body: JSON.stringify({ passcode, mode: 'recover', ladderMode: ladder.mode }),
          });
          ladderSaveToken(res.authToken);
          ladder.data = res.ladder;
          $('ladderPasscode').value = '';
          toast(`欢迎回来，${res.me.nickname}`);
        } else {
          if (ladder.requirePasscode && !passcode) throw new Error('请输入天梯专用口令');
          if (nickname.length < 2) throw new Error('请填写 2–18 个字符的专属昵称');
          const res = await api('/api/ladder/auth', {
            method: 'POST',
            body: JSON.stringify({ passcode, nickname, mode: 'auto', ladderMode: ladder.mode }),
          });
          ladderSaveToken(res.authToken);
          ladder.data = res.ladder;
          $('ladderPasscode').value = '';
          $('ladderNickname').value = '';
          if (res.issuedPasscode) {
            toast(`注册成功，找回口令：${res.issuedPasscode}（请妥善保存）`);
          } else {
            toast(`注册成功，欢迎 ${res.me.nickname}`);
          }
        }
        closeLadderModal();
        loadLadder();
        return;
      }

      if (!ladder.authToken) throw new Error('请先登录后再发起挑战');
      const baseModel = readFullBaseModel($('ladderBaseModel'), $('ladderModelVersion'), $('ladderCustomModel'), true);
      if (!ladder.fileCode) throw new Error('请先选择 .js 坦克代码文件');
      btn.textContent = '3 秒沙盒体检中...';
      const res = await api('/api/ladder/challenge', {
        method: 'POST',
        body: JSON.stringify({
          authToken: ladder.authToken,
          ladderMode: ladder.mode,
          baseModel,
          targetId: ladder.target.id,
          code: ladder.fileCode,
        }),
      });
      if (res.authToken) ladderSaveToken(res.authToken);
      const watchLive = $('ladderWatchLive') ? $('ladderWatchLive').checked : true;
      closeLadderModal();
      if (watchLive) {
        toast('代码体检通过，进入攻擂实况赛场！');
        startLiveSeriesBroadcast({
          kind: 'ladder',
          jobId: res.jobId,
          initialJob: res.job,
          isOwner: true,
          syncToWallClock: false,
        });
      } else {
        toast('代码体检通过，挑战已在后台开始');
        startLadderPolling(res.jobId, res.job);
        loadLadder();
      }
    } catch (err) {
      showErr(err.message);
    } finally {
      ladder.submitting = false;
      btn.disabled = false;
      if (ladder.target) {
        btn.textContent = '提交代码并开始挑战';
      } else {
        btn.textContent = ladder.authMode === 'recover' ? '登录' : '注册并登录';
      }
    }
  }

  function stopLadderPolling() {
    clearTimeout(ladder.pollTimer);
    ladder.pollTimer = null;
    ladder.pollingJobId = '';
  }

  function startLadderPolling(jobId, initialJob = null) {
    stopLadderPolling();
    ladder.pollingJobId = jobId;
    if (initialJob) renderLadderJob(initialJob);
    const tick = async () => {
      if (ladder.pollingJobId !== jobId) return;
      try {
        const job = await api(`/api/ladder/jobs/${jobId}`);
        renderLadderJob(job);
        if (job.status === 'done' || job.status === 'error') {
          ladder.pollingJobId = '';
          if (job.status === 'done') {
            const won = job.succeeded;
            const doneMode = normalizeClientLadderMode(job.ladderMode);
            const bShort = `【${ladderTrackShortName(doneMode)}】`;
            let msg = `${bShort}挑战结束 ${job.challengerWins} : ${job.defenderWins}`;
            if (job.challengeType === 'gatekeeper') msg += won ? ' · 成功入榜' : ' · 未能击败守门员';
            else if (job.challengeType === 'self_upgrade') msg += won ? ' · 守擂代码已更新' : ' · 新代码未胜出，保留原守擂代码';
            else msg += won ? ` · 攻擂成功，升至第 ${job.rankAfter} 名` : ' · 攻擂失败，名次不变';
            toast(msg, !won);
            ladder.recordsByMode[doneMode] = null;
            await loadLadder();
            if (doneMode === ladder.mode) {
              loadLadderRecord(true, doneMode);
            }
          } else {
            toast(`挑战异常中止：${job.error || '未知错误'}`, true);
            loadLadder();
          }
          return;
        }
      } catch (err) {
        if (/不存在|过期/.test(err.message)) {
          stopLadderPolling();
          $('ladderJobCard').classList.add('hidden');
          return;
        }
      }
      ladder.pollTimer = setTimeout(tick, 1500);
    };
    ladder.pollTimer = setTimeout(tick, 900);
  }

  function renderLadderJob(job) {
    const card = $('ladderJobCard');
    card.classList.remove('hidden');
    const rules = ladder.data?.rules || {};
    const maxGames = job.maxGames || rules.maxGames || 10;
    const perGameSec = (rules.maxGameSec || 45) + (rules.overtimeMaxSec || 20);
    const played = (job.gamesSummary || []).length;
    let pct;
    let badge;
    if (job.status === 'queued') {
      pct = 1;
      badge = job.queuePosition > 1 ? `排队第 ${job.queuePosition} 位` : '即将开始';
    } else if (job.status === 'running') {
      const cur = Math.min(0.95, (Number(job.currentSimSec) || 0) / perGameSec);
      pct = Math.min(99, Math.max(2, Math.round(((played + cur) / maxGames) * 100)));
      badge = `第 ${job.currentGameNo}/${maxGames} 局 · 第 ${job.currentPairNo} 组${job.currentSwapped ? '换边' : ''}`;
    } else if (job.status === 'done') {
      pct = 100;
      badge = job.succeeded ? '挑战成功' : '挑战失败';
    } else {
      pct = 100;
      badge = '异常中止';
    }
    const jobBoardTag = `${ladderTrackShortName(normalizeClientLadderMode(job.ladderMode))} · `;
    $('ladderJobTitle').textContent = `${jobBoardTag}${job.status === 'done' || job.status === 'error' ? '挑战已结束' : '挑战进行中'}`;
    $('ladderJobBadge').textContent = badge;
    $('ladderJobPct').textContent = `${pct}%`;
    $('ladderJobFill').style.width = `${pct}%`;
    $('ladderJobVs').innerHTML = `
      <div class="vs-side c"><div class="vs-name">${escapeHtml(job.challengerNickname)}</div><div class="vs-score">${job.challengerWins}</div></div>
      <div class="vs-mid">VS${job.draws ? `<div class="muted small">平 ${job.draws}</div>` : ''}</div>
      <div class="vs-side d"><div class="vs-name">${escapeHtml(job.defenderDisplayTank || job.defenderNickname)}</div><div class="vs-score">${job.defenderWins}</div></div>`;
    const dots = [];
    for (let i = 1; i <= maxGames; i++) {
      const g = (job.gamesSummary || []).find(x => x.gameNo === i);
      let cls = '';
      let txt = i;
      if (g) {
        cls = g.winnerSide === 'challenger' ? 'win' : g.winnerSide === 'defender' ? 'lose' : 'draw';
        txt = g.winnerSide === 'challenger' ? '胜' : g.winnerSide === 'defender' ? '负' : '平';
      } else if (job.status === 'running' && i === job.currentGameNo) {
        cls = 'live';
      }
      dots.push(`<span class="ladder-dot ${cls}" title="第 ${i} 局">${txt}</span>`);
    }
    $('ladderJobDots').innerHTML = dots.join('');
    const actBox = $('ladderJobActions');
    if (actBox) {
      const canWatch = (job.status === 'queued' || job.status === 'running' || job.hasLiveWires) && job.status !== 'error';
      actBox.classList.toggle('hidden', !canWatch);
      if (canWatch) {
        actBox.innerHTML = `<button type="button" id="btnJobEnterLive" class="btn-primary btn-xs">${job.status === 'done' ? '进入赛场观看对局 ▶' : '进入赛场观看实况 ▶'}</button>`;
        $('btnJobEnterLive').onclick = () => {
          startLiveSeriesBroadcast({
            kind: 'ladder',
            jobId: job.jobId,
            initialJob: job,
            isOwner: true,
            syncToWallClock: false,
          });
        };
      } else {
        actBox.innerHTML = '';
      }
    }
  }

  async function loadLadderRecord(force, modeArg = ladder.mode, playerIdArg = null, metaArg = null) {
    const reqMode = normalizeClientLadderMode(modeArg);
    const meta = metaArg || (reqMode === ladder.mode ? ladder.data?.me?.latestChallengeMeta : null);
    const playerId = playerIdArg || ladder.data?.me?.playerId || '';
    if (!meta || !ladder.authToken) return;
    const cachedMem = ladder.recordsByMode[reqMode];
    if (!force && cachedMem && cachedMem.challengeId === meta.challengeId) {
      if (reqMode === ladder.mode) {
        ladder.record = cachedMem;
        renderLadderRecord();
      }
      return;
    }
    if (ladder.loadingByMode[reqMode]) return;
    ladder.loadingByMode[reqMode] = true;
    try {
      let rec = force ? null : await idbGetLatest(reqMode, playerId, meta.challengeId);
      if (!rec) {
        if (reqMode === ladder.mode) $('ladderRecordBadge').textContent = '加载中...';
        const res = await fetch(`/api/ladder/record?mode=${encodeURIComponent(reqMode)}&token=${encodeURIComponent(ladder.authToken)}`);
        if (!res.ok) throw new Error('挑战记录加载失败');
        rec = await res.json();
        if (rec?.challengeId) idbPutLatest(reqMode, playerId, rec.challengeId, rec);
      }
      ladder.recordsByMode[reqMode] = rec || null;
      if (reqMode === ladder.mode) {
        ladder.record = rec || null;
      }
    } catch (err) {
      toast(err.message, true);
    } finally {
      ladder.loadingByMode[reqMode] = false;
      if (reqMode === ladder.mode) {
        renderLadderRecord();
      }
    }
  }

  function renderLadderRecord() {
    const body = $('ladderRecordBody');
    const badge = $('ladderRecordBadge');
    const rec = ladder.recordsByMode[ladder.mode] || ladder.record;
    ladder.record = rec || null;
    if (!rec) {
      badge.textContent = ladder.loadingByMode[ladder.mode] ? '加载中...' : '暂无';
      body.innerHTML = `<p class="muted small">完成一次挑战后，本赛道（${ladderTrackName(ladder.mode)}）的全部对局回放会保存在这里（各赛道分别独立保留最近一次挑战）。</p>`;
      return;
    }
    const typeLabel = rec.challengeType === 'gatekeeper' ? '闯关守门员' : rec.challengeType === 'self_upgrade' ? '更新守擂' : '攻擂';
    badge.textContent = `${rec.totalPlayed} 局 · 已存本机`;
    const resultTxt = rec.succeeded
      ? `<span class="ok">胜出</span>`
      : `<span class="bad">未胜出</span>`;
    let rankTxt = '';
    if (rec.challengeType === 'gatekeeper' && rec.succeeded) rankTxt = ` · 入榜第 ${rec.rankAfter} 名`;
    else if (rec.challengeType === 'rank_up' && rec.succeeded) rankTxt = ` · 第 ${rec.rankBefore} → ${rec.rankAfter} 名`;
    const when = new Date(rec.finishedAt).toLocaleString();
    const gameRows = (rec.games || []).map(g => {
      const res = g.winnerSide === 'challenger' ? '<span class="ok">胜</span>' : g.winnerSide === 'defender' ? '<span class="bad">负</span>' : '平';
      return `
        <tr>
          <td>第 ${g.gameNo} 局</td>
          <td class="muted">第 ${g.pairNo} 组${g.swapped ? ' · 换边' : ''}</td>
          <td>${res}</td>
          <td>${g.durationSec}s${g.overtime ? ' · 加时' : ''}</td>
          <td class="ladder-game-actions">
            <button type="button" class="btn-xs lr-play" data-g="${g.gameNo}">回放</button>
            <button type="button" class="btn-xs lr-video" data-g="${g.gameNo}" title="本地录制视频">录屏</button>
          </td>
        </tr>`;
    }).join('');
    body.innerHTML = `
      <div class="ladder-record-sum">
        <div><strong>${typeLabel}</strong> · ${escapeHtml(rec.challengerNickname)} <span class="badge model">${escapeHtml(rec.challengerBaseModel || '-')}</span> vs ${escapeHtml(rec.defenderDisplayTank || rec.defenderNickname)} <span class="badge model">${escapeHtml(rec.defenderBaseModel || '-')}</span></div>
        <div>比分 <strong>${rec.challengerWins} : ${rec.defenderWins}</strong>${rec.draws ? `（平 ${rec.draws}）` : ''} · ${resultTxt}${rankTxt}${rec.earlyStopped ? ' · 提前结束' : ''}</div>
        <div class="muted small">${when}</div>
      </div>
      <div class="archive-actions">
        <button type="button" id="btnLrHtml" class="btn-primary btn-sm">下载全部回放 (.html)</button>
        <button type="button" id="btnLrJson" class="btn-accent btn-sm">帧数据 (.json)</button>
        <button type="button" id="btnLrMd" class="btn-xs">诊断报告 (.md)</button>
        <button type="button" id="btnLrCopy" class="btn-xs">复制 AI 迭代 Prompt</button>
      </div>
      <div class="table-wrap">
        <table class="score-table ladder-games-table"><tbody>${gameRows}</tbody></table>
      </div>`;
    body.querySelectorAll('.lr-play').forEach(b => { b.onclick = () => playLadderGame(Number(b.dataset.g)); });
    body.querySelectorAll('.lr-video').forEach(b => {
      b.onclick = () => {
        const g = (rec.games || []).find(x => x.gameNo === Number(b.dataset.g));
        if (g) startGameVideoExport(g.pack, { isLadder: true });
      };
    });
    const recMode = normalizeClientLadderMode(rec.ladderMode || (rec.magazineOn ? 'magazine' : rec.powerupsOn === false ? 'pure' : 'standard'));
    const modeFilePrefix = recMode === 'pure' ? 'pure_' : recMode === 'magazine' ? 'mag_' : '';
    const fileTag = `ladder_${modeFilePrefix}${String(rec.challengerNickname).replace(/[^\w\-\u4e00-\u9fa5]+/g, '_')}_${String(rec.challengeId).slice(-6)}`;
    $('btnLrHtml').onclick = () => exportLadderHtml(rec, fileTag);
    $('btnLrJson').onclick = () => {
      triggerLocalDownload(`${fileTag}.json`, JSON.stringify(rec));
      toast('已下载帧数据（本地生成，0 额外流量）');
    };
    $('btnLrMd').onclick = () => {
      if (!rec.diagnosticMarkdown) return toast('本次挑战暂无诊断报告', true);
      triggerLocalDownload(`${fileTag}_diag.md`, rec.diagnosticMarkdown, 'text/markdown;charset=utf-8');
    };
    $('btnLrCopy').onclick = () => {
      if (!rec.diagnosticMarkdown) return toast('本次挑战暂无诊断报告', true);
      copyText(rec.diagnosticMarkdown).then(() => toast('已复制诊断报告与 AI 迭代 Prompt'), err => toast(err.message, true));
    };
  }

  function playLadderGame(gameNo) {
    const rec = ladder.recordsByMode[ladder.mode] || ladder.record;
    const g = rec?.games?.find(x => x.gameNo === gameNo);
    if (!g?.pack) return toast('该局回放不存在', true);
    const recMode = normalizeClientLadderMode(rec.ladderMode || ladder.mode);
    const prefix = `L_${recMode}`;
    loadSeriesIntoReplayCache(prefix, rec.games);
    state.replayReturnView = 'viewLadder';
    startReplay(prefix, gameNo);
  }

  async function exportLadderHtml(rec, fileTag) {
    const exporter = window.ArenaReplayExporter;
    if (!exporter?.buildStandaloneReplayHtml) return toast('离线回放打包模块未加载', true);
    try {
      const { rendererSource, exporterSource } = await loadLocalAssetSources();
      const sums = { 1: { kills: 0, deaths: 0, suicides: 0, wins: 0 }, 2: { kills: 0, deaths: 0, suicides: 0, wins: 0 } };
      for (const g of rec.games || []) {
        for (const s of g.standings || []) {
          const a = sums[s.seatId];
          if (!a) continue;
          a.kills += s.kills || 0;
          a.deaths += s.deaths || 0;
          a.suicides += s.suicides || 0;
          if (s.won) a.wins += 1;
        }
      }
      const mkRow = (seatId, nick, tank, bm, wins) => ({
        seatId, overallRank: 0, nickname: nick, tankName: tank, baseModel: bm, version: 1,
        totalScore: wins, roundScores: { 1: wins },
        kills: sums[seatId].kills, deaths: sums[seatId].deaths, suicides: sums[seatId].suicides,
        wins: sums[seatId].wins, avgMs: '-',
      });
      const standings = [
        mkRow(1, rec.challengerNickname, rec.challengerNickname, rec.challengerBaseModel, rec.challengerWins),
        mkRow(2, rec.defenderNickname, rec.defenderDisplayTank || rec.defenderNickname, rec.defenderBaseModel, rec.defenderWins),
      ].sort((a, b) => b.totalScore - a.totalScore);
      standings.forEach((s, i) => { s.overallRank = i + 1; });
      const html = exporter.buildStandaloneReplayHtml({
        roomMeta: { code: 'LADDER' },
        standings,
        completedRounds: [{ roundNo: 1, weight: 1, games: rec.games.map(({ pack, ...rest }) => rest) }],
        honors: [],
        replays: rec.games.map(g => ({ roundNo: 1, gameNo: g.gameNo, pack: g.pack })),
        title: `天梯赛（${ladderTrackName(normalizeClientLadderMode(rec.ladderMode || (rec.magazineOn ? 'magazine' : rec.powerupsOn === false ? 'pure' : 'standard')))}）· ${rec.challengerNickname} vs ${rec.defenderDisplayTank || rec.defenderNickname} · ${rec.challengerWins}:${rec.defenderWins}`,
        rendererSource,
        exporterSource,
      });
      triggerLocalDownload(`${fileTag}_replay.html`, html, 'text/html;charset=utf-8');
      toast(`已下载全部 ${rec.games.length} 局回放（双击即可离线播放）`);
    } catch (err) {
      toast(err.message, true);
    }
  }

  // Portal & ladder bindings
  $('btnPortalMulti').onclick = () => showView('viewEntry');
  $('btnPortalLadder').onclick = () => openLadderView(ladder.portalMode);

  function drawPortalLadderTopFromSummary() {
    const box = $('portalLadderTop');
    if (!box) return;
    const sum = ladder.portalSummary;
    if (!sum) { box.classList.add('hidden'); box.innerHTML = ''; return; }
    const stdTop = sum.standard?.top3 || [];
    const pureTop = sum.pure?.top3 || [];
    if (!stdTop.length && !pureTop.length) { box.classList.add('hidden'); box.innerHTML = ''; return; }
    const curMode = ladder.portalMode === 'pure' ? 'pure' : 'standard';
    const top = curMode === 'pure' ? pureTop : stdTop;
    const rowsHtml = top.length
      ? top.map(s => `
        <span class="pt3-row">
          <span class="rank-medal${s.rank <= 3 ? ` r${s.rank}` : ''}">${s.rank}</span>
          <span class="pt3-name">${escapeHtml(s.nickname)}</span>
          <span class="pt3-model">${escapeHtml(s.baseModel)}</span>
          <span class="pt3-wl">${Number(s.wins) || 0}/${Number(s.totalMatches) || 0}</span>
        </span>`).join('')
      : `<span class="pt3-empty">无道具榜虚位以待 · 点击抢占榜首</span>`;
    box.innerHTML = `
      <span class="pt3-head">
        <span class="pt3-tabs" role="tablist" aria-label="天梯预览切换">
          <span role="tab" tabindex="0" class="pt3-tab ${curMode === 'standard' ? 'active' : ''}" data-pt3-mode="standard">道具榜</span>
          <span role="tab" tabindex="0" class="pt3-tab ${curMode === 'pure' ? 'active' : ''}" data-pt3-mode="pure">无道具榜</span>
        </span>
        <span>胜 / 场</span>
      </span>` + rowsHtml;
    box.classList.remove('hidden');
    box.querySelectorAll('[data-pt3-mode]').forEach(tab => {
      const switchTab = ev => {
        ev.preventDefault();
        ev.stopPropagation();
        ladder.portalMode = tab.dataset.pt3Mode || tab.getAttribute('data-pt3-mode') || 'standard';
        drawPortalLadderTopFromSummary();
      };
      tab.onclick = switchTab;
      tab.onkeydown = ev => {
        if (ev.key === 'Enter' || ev.key === ' ') switchTab(ev);
      };
    });
  }

  // Portal: real top-3 from the ladder API; shows dual-track switch when at least one track has players.
  async function renderPortalLadderTop() {
    const box = $('portalLadderTop');
    if (!box) return;
    try {
      const data = await api('/api/ladder');
      ladder.portalSummary = data.tracksSummary || {
        standard: { rankedCount: (data.standings || []).length, top3: (data.standings || []).slice(0, 3) },
        pure: { rankedCount: 0, top3: [] },
      };
      drawPortalLadderTopFromSummary();
    } catch (_) {
      box.classList.add('hidden');
    }
  }
  renderPortalLadderTop();

  // ── Portal motion (ANIMATION.md 1, 5, 6; 2–4 and 7 are CSS) ──
  // The SMIL animations in the portal map (selected tank on #pmRoute, route reveal) run on a clock we drive
  // ourselves: the SVG timeline is paused and advanced per frame, so hovering can speed the tank up smoothly,
  // and the map stops when the tab is hidden, another view is up, or the user prefers reduced motion.
  portalMotion = (() => {
    const svg = document.querySelector('#btnPortalMulti .portal-map');
    const card = $('btnPortalMulti');
    const canDrive = !!(svg && typeof svg.pauseAnimations === 'function' && typeof svg.setCurrentTime === 'function');
    const HOLD_T = 5.4;            // a moment inside the 1.2 s hold at the route end (keyTimes 0.8–1 of 6 s)
    const wideHover = () => typeof window.matchMedia === 'function' && window.matchMedia('(hover: hover) and (pointer: fine) and (min-width: 761px)').matches;
    let t = 0, last = 0, speed = 1, raf = 0;
    if (canDrive) svg.pauseAnimations();

    const running = () => canDrive && !document.hidden && !prefersReducedMotion() && !$('viewPortal').classList.contains('hidden');
    function frame(now) {
      raf = 0;
      if (!running()) { last = 0; return; }
      const dt = last ? Math.min(0.1, (now - last) / 1000) : 0;
      last = now;
      t += dt * speed;
      svg.setCurrentTime(t);
      raf = requestAnimationFrame(frame);
    }
    function sync() {
      document.body.classList.toggle('motion-paused', !!document.hidden);
      if (!canDrive) return;
      if (prefersReducedMotion()) { svg.setCurrentTime(HOLD_T); last = 0; return; }   // parked at the route end
      if (running() && !raf) { last = 0; raf = requestAnimationFrame(frame); }
    }
    document.addEventListener('visibilitychange', sync);
    if (typeof window.matchMedia === 'function') {
      const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
      if (mq.addEventListener) mq.addEventListener('change', sync);
    }
    // 6 · hover: tank drives 1.5× and the map follows the pointer by a few px (desktop only)
    if (card && svg) {
      card.addEventListener('mouseenter', () => { if (wideHover() && !prefersReducedMotion()) speed = 1.5; });
      card.addEventListener('mousemove', e => {
        if (!wideHover() || prefersReducedMotion()) return;
        const r = card.getBoundingClientRect();
        const nx = ((e.clientX - r.left) / r.width) * 2 - 1;
        const ny = ((e.clientY - r.top) / r.height) * 2 - 1;
        svg.style.setProperty('--px', (nx * -5).toFixed(2) + 'px');
        svg.style.setProperty('--py', (ny * -4).toFixed(2) + 'px');
      });
      card.addEventListener('mouseleave', () => {
        speed = 1;
        svg.style.setProperty('--px', '0px');
        svg.style.setProperty('--py', '0px');
      });
    }
    sync();
    return { sync };
  })();

  // 5 · count-up for the portal figures (4 × 10, 120 s, 60 min, 10 局, 先胜 6): only the digits roll
  function runPortalCountUp() {
    const nodes = document.querySelectorAll('#viewPortal .pstat b');
    const reduce = prefersReducedMotion();
    nodes.forEach(el => {
      if (!el.dataset.text) el.dataset.text = el.textContent;
      const text = el.dataset.text;
      if (reduce) { el.textContent = text; return; }
      const parts = text.split(/(\d+)/);
      const start = performance.now(), dur = 700;
      const step = now => {
        const k = Math.min(1, (now - start) / dur);
        const e = 1 - Math.pow(1 - k, 3);
        el.textContent = parts.map((p, i) => (i % 2 ? String(Math.round(Number(p) * e)) : p)).join('');
        if (k < 1) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    });
  }
  if (!$('viewPortal').classList.contains('hidden')) runPortalCountUp();
  document.querySelectorAll('.rail-btn[data-nav]').forEach(b => {
    b.onclick = () => {
      if (state.code) { toast('你正在房间中，请先点右上角「退出房间」再切换赛制', true); return; }
      if (state.liveSeries) {
        exitLiveSeriesBroadcast({ keepBackgroundPolling: true, suppressNav: true });
      }
      if (state.replayMode) {
        cleanupDetachedReplay();
      }
      if (b.dataset.nav === 'viewLadder') openLadderView();
      else if (b.dataset.nav === 'viewFfaLadder') openFfaLadderView();
      else if (b.dataset.nav === 'viewShowcase') openShowcaseView();
      else showView(b.dataset.nav);
    };
  });
  if ($('btnPortalFfa')) $('btnPortalFfa').onclick = () => openFfaLadderView();
  if ($('btnPortalShowcase')) $('btnPortalShowcase').onclick = () => openShowcaseView();

  // ══════════════════════════ 九人异步混战 Elo 天梯 ══════════════════════════
  const ffa = {
    mode: 'ffa-plus',
    data: null,
    fileCode: '',
    pollingJobId: '',
    pollTimer: null,
  };
  const FFA_TITLES = {
    'ffa-plus': '九人混战 · 有道具积分榜',
    'ffa-pure': '九人混战 · 无道具纯主炮榜',
    'ffa-mag': '九人混战 · 战术有限弹仓榜',
  };

  function renderFfaRulePills(curMode, maxGameSec = 75) {
    const box = $('ffaRulePills');
    if (!box) return;
    const isPure = curMode === 'ffa-pure';
    const isMag = curMode === 'ffa-mag';
    const weaponPill = isMag
      ? '<span class="meta-pill warn">6发有限弹仓 · 空仓2.6s装填</span>'
      : isPure
        ? '<span class="meta-pill pure">无道具 · 纯主炮硬核混战</span>'
        : '<span class="meta-pill">随机道具 + 3秒落点预告</span>';
    box.innerHTML = [
      '<span class="meta-pill accent">9×9 迷宫 · 9 车同场</span>',
      `<span class="meta-pill">${maxGameSec}s 混战</span>`,
      weaponPill,
      '<span class="meta-pill">逐局席位轮换 · 多人对比分 Elo</span>',
      '<span id="ffaRefereePill" class="meta-pill ok">QuickJS 裁判在线</span>',
    ].join('');
  }

  function openFfaLadderView(mode = null) {
    if (mode && FFA_TITLES[mode]) ffa.mode = mode;
    document.querySelectorAll('#ffaTrackTabs [data-ffa-mode]').forEach(b => {
      b.classList.toggle('active', b.dataset.ffaMode === ffa.mode);
    });
    if ($('ffaBoardTitle')) $('ffaBoardTitle').textContent = FFA_TITLES[ffa.mode] || FFA_TITLES['ffa-plus'];
    renderFfaRulePills(ffa.mode, ffa.data?.maxGameSec || 75);
    showView('viewFfaLadder');
    loadFfaLadder();
  }

  async function loadFfaLadder() {
    try {
      const qsP = new URLSearchParams({ mode: ffa.mode });
      if (ladder.authToken) qsP.set('token', ladder.authToken);
      const d = await api(`/api/ffa-ladder?${qsP.toString()}`);
      ffa.data = d;
      renderFfaLadder();
    } catch (err) {
      toast(err.message, true);
    }
  }

  function renderFfaLadder() {
    const d = ffa.data;
    if (!d) return;
    if (d.me) reconcilePlayerSkinWithLocal(d.me.skinUrl || null, 'ffa');
    renderFfaLiveBanner(d.liveBroadcast || null, d.me || null);
    renderFfaRulePills(d.mode || ffa.mode, d.maxGameSec || 75);
    if ($('ffaBoardTitle')) $('ffaBoardTitle').textContent = FFA_TITLES[d.mode] || FFA_TITLES['ffa-plus'];
    if ($('ffaAuthWrap')) $('ffaAuthWrap').classList.toggle('hidden', Boolean(d.me));
    if ($('ffaMyBadge')) {
      $('ffaMyBadge').textContent = d.me
        ? `${d.me.nickname} · ${d.me.rating} 分${d.me.rank ? ` (#${d.me.rank})` : ''}`
        : '初始 1000 分';
    }
    if ($('btnFfaReuse')) $('btnFfaReuse').classList.toggle('hidden', !(d.me && d.me.hasCode));

    const q = ($('ffaSearchInput')?.value || '').trim().toLowerCase();
    const filterKind = $('selFfaFilter')?.value || 'all';
    const rows = (d.standings || []).filter(r => {
      if (filterKind === 'human' && r.isBuiltin) return false;
      if (filterKind === 'bot' && !r.isBuiltin) return false;
      if (q && !`${r.nickname} ${r.strategyName} ${r.baseModel}`.toLowerCase().includes(q)) return false;
      return true;
    });

    $('ffaTbody').innerHTML = rows.map(r => {
      const skinImg = r.skinUrl ? `<img class="skin-thumb" src="${escapeHtml(r.skinUrl)}" alt="" />` : '';
      const aiTag = r.isBuiltin ? '<span class="badge">官方AI</span> ' : '';
      const wr = r.games > 0 ? `${Math.round((r.soloWins / r.games) * 100)}%` : '—';
      const deltaTag = r.recentDeltas?.length
        ? `<span class="muted small" style="margin-left:6px">(${r.recentDeltas[0].delta >= 0 ? '+' : ''}${r.recentDeltas[0].delta})</span>`
        : '';
      return `<tr class="${d.me && r.id === d.me.playerId ? 'me-row' : ''}">
        <td><span class="rank-medal${r.rank <= 3 ? ` r${r.rank}` : ''}">#${r.rank}</span></td>
        <td>${skinImg}${aiTag}<strong>${escapeHtml(r.nickname)}</strong></td>
        <td>${escapeHtml(r.strategyName || '-')}</td>
        <td class="col-model"><span class="badge model">${escapeHtml(r.baseModel || '-')}</span></td>
        <td>${r.games || '常驻'}</td>
        <td>${wr}</td>
        <td><strong>${r.rating}</strong>${deltaTag}</td>
      </tr>`;
    }).join('') || '<tr><td colspan="7" class="ladder-empty">暂无匹配的席位记录</td></tr>';

    $('ffaHistoryList').innerHTML = (d.history || []).slice(0, 15).map(h => {
      const top = h.settlement?.[0];
      const chRow = (h.settlement || []).find(s => s.id === h.challengerId);
      const dStr = chRow ? `${chRow.delta >= 0 ? '+' : ''}${chRow.delta} 分` : '';
      return `<div class="ffa-hist-row">
        <div>
          <strong>${escapeHtml(h.challengerNickname)}</strong> 发起 ${h.rounds} 局混战
          <span class="badge">${dStr}</span>
          ${top ? `<span class="muted small">· 榜首：${escapeHtml(top.nickname)} (${top.points}对比分)</span>` : ''}
        </div>
        <div class="head-inline" style="gap:6px">
          <span class="muted small">${new Date(h.finishedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}</span>
          ${h.hasReplay && h.seriesId ? `<button type="button" class="btn-xs" data-ffa-replay="${escapeHtml(h.seriesId)}">观看 60fps 回放</button>` : ''}
        </div>
      </div>`;
    }).join('') || '<p class="muted small">暂无近期混战记录，点击右侧提交你的策略开启首战，或点击右上角观看「AI 表演赛」。</p>';
  }

  document.querySelectorAll('#ffaTrackTabs [data-ffa-mode]').forEach(btn => {
    btn.onclick = () => openFfaLadderView(btn.dataset.ffaMode);
  });
  if ($('btnFfaRefresh')) $('btnFfaRefresh').onclick = () => loadFfaLadder();
  if ($('ffaSearchInput')) $('ffaSearchInput').oninput = () => renderFfaLadder();
  if ($('selFfaFilter')) $('selFfaFilter').onchange = () => renderFfaLadder();
  async function onFfaFile(f) {
    if (!f) return;
    if (f.size > 256 * 1024) {
      toast('策略不能超过 256 KB', true);
      return;
    }
    ffa.fileCode = await f.text();
    if ($('ffaFileLabel')) $('ffaFileLabel').textContent = `已选：${f.name} (${(f.size / 1024).toFixed(1)} KB)`;
  }
  if ($('ffaFileInput')) {
    $('ffaFileInput').onchange = async e => {
      const f = e.target.files?.[0];
      await onFfaFile(f);
      e.target.value = '';
    };
  }
  if ($('ffaDropZone')) {
    const fdz = $('ffaDropZone');
    fdz.ondragover = e => { e.preventDefault(); fdz.classList.add('dragover'); };
    fdz.ondragleave = () => fdz.classList.remove('dragover');
    fdz.ondrop = e => {
      e.preventDefault();
      fdz.classList.remove('dragover');
      if (e.dataTransfer.files?.length) onFfaFile(e.dataTransfer.files[0]);
    };
  }
  function syncBrandModelInput(brandSel, modelInp, defaultPlaceholder) {
    if (!brandSel || !modelInp) return;
    const isManual = brandSel.value === '纯手写';
    modelInp.disabled = isManual;
    if (isManual) modelInp.value = '';
    modelInp.placeholder = isManual ? '纯手写免填型号' : defaultPlaceholder;
  }
  if ($('ffaAiBrand') && $('ffaAiModel')) {
    $('ffaAiBrand').onchange = () => syncBrandModelInput($('ffaAiBrand'), $('ffaAiModel'), '例如：Opus 5.5');
    syncBrandModelInput($('ffaAiBrand'), $('ffaAiModel'), '例如：Opus 5.5');
  }
  if ($('scAiBrand') && $('scAiModel')) {
    $('scAiBrand').onchange = () => syncBrandModelInput($('scAiBrand'), $('scAiModel'), '例如：Opus 5.5 / 6.2 Astra');
    syncBrandModelInput($('scAiBrand'), $('scAiModel'), '例如：Opus 5.5 / 6.2 Astra');
  }

  async function submitFfaSeries(reuseCurrent = false) {
    setFormError('ffaSubmitError', '');
    const btn = $('btnFfaSubmit');
    btn.disabled = true;
    try {
      const res = await api('/api/ffa-ladder/submit', {
        method: 'POST',
        body: JSON.stringify({
          authToken: ladder.authToken || undefined,
          passcode: $('ffaPasscode')?.value.trim(),
          nickname: $('ffaNickname')?.value.trim(),
          mode: ffa.mode,
          rounds: Number($('ffaRounds')?.value) || 9,
          strategyName: $('ffaStrategyName')?.value.trim(),
          aiBrand: $('ffaAiBrand')?.value,
          aiModel: $('ffaAiModel')?.value.trim(),
          reuseCurrent,
          code: reuseCurrent ? '' : ffa.fileCode,
        }),
      });
      if (res.authToken) ladderSaveToken(res.authToken);
      const watchLive = $('ffaWatchLive') ? $('ffaWatchLive').checked : true;
      if (watchLive) {
        toast('QuickJS 预检通过，进入 9 人混战实况赛场！');
        startLiveSeriesBroadcast({
          kind: 'ffa',
          jobId: res.jobId,
          initialJob: res.job,
          isOwner: true,
          syncToWallClock: false,
        });
      } else {
        toast('QuickJS 预检通过，九人混战系列赛已入队开打！');
        pollFfaJob(res.jobId);
        loadFfaLadder();
      }
    } catch (err) {
      setFormError('ffaSubmitError', err.message);
      toast(err.message, true);
    } finally {
      btn.disabled = false;
    }
  }
  if ($('btnFfaSubmit')) $('btnFfaSubmit').onclick = () => submitFfaSeries(false);
  if ($('btnFfaReuse')) $('btnFfaReuse').onclick = () => submitFfaSeries(true);

  function pollFfaJob(jobId) {
    clearTimeout(ffa.pollTimer);
    ffa.pollingJobId = jobId;
    const step = async () => {
      try {
        const j = await api(`/api/ffa-ladder/jobs/${encodeURIComponent(jobId)}`);
        const stEl = $('ffaJobStatus');
        if (j.status === 'queued' || j.status === 'running') {
          if (stEl) stEl.textContent = `系列赛推演中：第 ${j.currentRound || 1}/${j.rounds} 局...`;
          ffa.pollTimer = setTimeout(step, 1200);
        } else if (j.status === 'done') {
          if (stEl) stEl.textContent = `系列赛已完成结算！可在左侧列表点击「观看 60fps 回放」。`;
          toast('九人混战系列赛已完成 Elo 结算！');
          loadFfaLadder();
        } else {
          if (stEl) stEl.textContent = `异常中止：${j.error || ''}`;
        }
      } catch (_) {}
    };
    step();
  }

  async function playFfaBundle(url, loadingMsg) {
    try {
      toast(loadingMsg);
      const bundle = await api(url);
      if (!bundle?.games?.length) throw new Error('录像数据为空');
      loadSeriesIntoReplayCache('FFA', bundle.games);
      state.replayReturnView = 'viewFfaLadder';
      startReplay('FFA', bundle.games[0].gameNo || 1);
    } catch (err) {
      toast(err.message, true);
    }
  }
  if ($('ffaHistoryList')) {
    $('ffaHistoryList').onclick = ev => {
      const b = ev.target.closest('button[data-ffa-replay]');
      if (b) playFfaBundle(`/api/ffa-ladder/replay/${encodeURIComponent(b.dataset.ffaReplay)}`, '正在通过动作磁带重建 9 人 60fps 战场...');
    };
  }
  if ($('btnFfaExhibition')) {
    $('btnFfaExhibition').onclick = () => playFfaBundle(`/api/ffa-ladder/exhibition?mode=${encodeURIComponent(ffa.mode)}`, '正在生成 9 位官方内置 AI 的 60fps 表演赛...');
  }

  // ══════════════════════════ 天梯 & 九人混战 · 逐局防剧透实况直播控制器 ══════════════════════════
  function clearLiveSeriesTimers() {
    const ls = state.liveSeries;
    if (!ls) return;
    clearTimeout(ls.pollTimer);
    clearTimeout(ls.intermissionTimer);
    ls.pollTimer = null;
    ls.intermissionTimer = null;
  }

  function renderLadderLiveBanner(lb, me) {
    const box = $('ladderLiveBanner');
    if (!box) return;
    if (!lb || !lb.jobId) {
      box.classList.add('hidden');
      box.innerHTML = '';
      return;
    }
    const isMine = Boolean(me && lb.playerId === me.playerId);
    const trackShort = ladderTrackShortName(normalizeClientLadderMode(lb.ladderMode));
    box.innerHTML = `
      <div class="live-watch-info">
        <span class="live-dot">${isMine ? '我的攻擂实况' : '正在攻擂'}</span>
        <span class="badge">${escapeHtml(trackShort)}</span>
        <span>
          <strong>${escapeHtml(lb.challengerNickname)}</strong>
          <span class="badge model">${escapeHtml(lb.challengerBaseModel || '-')}</span>
          攻擂
          <strong>${escapeHtml(lb.defenderDisplayTank || lb.defenderNickname)}</strong>
        </span>
        <span class="live-watch-score">${lb.airedChallengerWins} : ${lb.airedDefenderWins} · 第 ${lb.airedGameNo}/${lb.maxGames || 10} 局</span>
      </div>
      <button type="button" id="btnWatchLadderLive" class="btn-primary btn-xs">${isMine ? '回到实况赛场 ▶' : '点击实时围观 ▶'}</button>`;
    box.classList.remove('hidden');
    $('btnWatchLadderLive').onclick = () => {
      startLiveSeriesBroadcast({
        kind: 'ladder',
        jobId: lb.jobId,
        isOwner: isMine,
        syncToWallClock: !isMine,
      });
    };
  }

  function renderFfaLiveBanner(lb, me) {
    const box = $('ffaLiveBanner');
    if (!box) return;
    if (!lb || !lb.jobId) {
      box.classList.add('hidden');
      box.innerHTML = '';
      return;
    }
    const isMine = Boolean(me && lb.playerId === me.playerId);
    const titleShort = lb.mode === 'ffa-pure' ? '无道具混战' : lb.mode === 'ffa-mag' ? '战术弹仓混战' : '有道具混战';
    box.innerHTML = `
      <div class="live-watch-info">
        <span class="live-dot">${isMine ? '我的混战实况' : '正在混战'}</span>
        <span class="badge">${escapeHtml(titleShort)}</span>
        <span>
          <strong>${escapeHtml(lb.challengerNickname)}</strong>
          ${lb.challengerBaseModel ? `<span class="badge model">${escapeHtml(lb.challengerBaseModel)}</span>` : ''}
          发起 ${lb.rounds || 9} 局 9 车大乱斗
        </span>
        <span class="live-watch-score">第 ${lb.airedGameNo}/${lb.rounds || 9} 局激战中</span>
      </div>
      <button type="button" id="btnWatchFfaLive" class="btn-primary btn-xs">${isMine ? '回到实况赛场 ▶' : '点击实时围观 ▶'}</button>`;
    box.classList.remove('hidden');
    $('btnWatchFfaLive').onclick = () => {
      startLiveSeriesBroadcast({
        kind: 'ffa',
        jobId: lb.jobId,
        isOwner: isMine,
        syncToWallClock: !isMine,
      });
    };
  }

  function showLiveSeriesLoadingStage() {
    const ls = state.liveSeries;
    const stage = $('matchLoadingStage');
    const liveShell = $('matchLiveShell');
    if (!ls || !stage || !liveShell) return;
    liveShell.classList.add('hidden');
    stage.classList.remove('hidden');
    $('loadingLiveActions')?.classList.remove('hidden');

    const j = ls.job || {};
    const isLadder = ls.kind === 'ladder';
    const totG = isLadder ? (j.maxGames || 10) : (j.rounds || 9);
    const gNo = Math.min(totG, Math.max(1, ls.currentGameNo || j.currentGameNo || 1));

    const eyebrow = $('loadingRoundEyebrow');
    if (eyebrow) {
      if (ls.fastForwardToEnd) {
        eyebrow.textContent = '⏩ 正在快进等待服务端完成剩余对局结算';
      } else if (j.status === 'queued' && (j.queuePosition || 0) > 1) {
        eyebrow.textContent = `排队等待裁判沙盒（第 ${j.queuePosition} 位）`;
      } else {
        eyebrow.textContent = isLadder ? '🔴 天梯 1v1 攻擂 · 实时沙盒推演中' : '🔴 九人混战天梯 · 实时沙盒推演中';
      }
    }

    const titleEl = $('loadingRoundTitle');
    if (titleEl) {
      if (ls.fastForwardToEnd) {
        const doneCnt = (j.gamesSummary || []).length;
        titleEl.textContent = `后台极速结算中 · 已完成 ${doneCnt}/${totG} 局`;
      } else if (isLadder) {
        titleEl.textContent = `第 ${gNo}/${totG} 局 · ${j.challengerNickname || '挑战者'} ${ls.watchedWins.challenger} : ${ls.watchedWins.defender} ${j.defenderDisplayTank || j.defenderNickname || '守擂者'}`;
      } else {
        titleEl.textContent = `第 ${gNo}/${totG} 局 · 9 车迷宫混战载入中`;
      }
    }

    const metaEl = $('loadingMetaLine');
    if (metaEl) {
      const pwrTag = j.magazineOn ? '战术有限弹仓(6发)' : (j.powerupsOn === false ? '无道具纯主炮' : '标准随机道具');
      metaEl.textContent = isLadder
        ? `7×7 迷宫 · ${pwrTag} · 5 组同图正反换边（先胜 6 局决胜）`
        : `9×9 迷宫 · ${pwrTag} · 逐局轮换出生席位 · 多人对比分 Elo`;
    }

    const rosterGrid = $('loadingRosterGrid');
    if (rosterGrid) {
      const cards = isLadder
        ? [
            {
              seatId: 1,
              tag: '#1 · 红方攻擂',
              name: j.challengerNickname || '挑战者',
              model: j.challengerBaseModel || '-',
              skinUrl: j.challengerSkinUrl || (ls.isOwner ? state.savedSkinUrl : '') || null,
              bio: '出战代码已通过 3 秒沙盒体检，正在加载迷宫对局...',
              foot: j.challengerPreflight?.avgMs != null ? `${j.challengerPreflight.avgMs} ms/帧` : '挑战方就绪',
              isMe: ls.isOwner,
            },
            {
              seatId: 2,
              tag: '#2 · 蓝方守擂',
              name: j.defenderDisplayTank || j.defenderNickname || '守擂者',
              model: j.defenderBaseModel || '-',
              skinUrl: j.defenderSkinUrl || null,
              bio: j.challengeType === 'gatekeeper' ? '官方守门员基准策略 Fable v2' : '当前榜单驻守策略，迎战攻擂挑战',
              foot: '守擂方就绪',
              isMe: false,
            },
          ]
        : (j.rosterPreview && j.rosterPreview.length
            ? j.rosterPreview.map(p => ({
                seatId: p.seatId,
                tag: `#${p.seatId}${p.seatId === 1 ? ' · 发起者' : (p.isBuiltin ? ' · 官方AI' : ' · 玩家')}`,
                name: p.nickname,
                model: p.baseModel || '-',
                skinUrl: p.skinUrl || (ls.isOwner && p.seatId === 1 ? state.savedSkinUrl : '') || null,
                bio: `${p.strategyName || p.nickname} · 赛前 Elo ${p.startRating ?? 1000}`,
                foot: `Elo ${p.startRating ?? 1000}`,
                isMe: ls.isOwner && p.seatId === 1,
              }))
            : []);

      const sig = `live:${ls.jobId}:${cards.map(c => `${c.seatId}:${c.name}:${c.model}:${c.skinUrl || ''}`).join('|')}`;
      if (sig !== state.loadingRosterSig && cards.length) {
        state.loadingRosterSig = sig;
        rosterGrid.classList.toggle('compact-grid', cards.length >= 6);
        rosterGrid.innerHTML = cards.map((c, idx) => {
          const pal = getSeatPaletteColor(idx);
          return `
            <div class="load-hero-card ${c.isMe ? 'me' : ''}" style="--seat-color:${pal.rgb};--seat-glow:${pal.glow}">
              <div class="load-card-top">
                <span class="load-seat-tag">${escapeHtml(c.tag)}</span>
                <span class="load-model-pill">${escapeHtml(c.model)}</span>
              </div>
              <div class="load-tank-stage">${buildTankPreviewSvg(pal.rgb, c.skinUrl)}</div>
              <div class="load-tank-name">${escapeHtml(c.name)}</div>
              <div class="load-bio">${escapeHtml(c.bio)}</div>
              <div class="load-card-foot">
                <span>${escapeHtml(c.foot)}</span>
                <span class="load-ready-dot">已就位</span>
              </div>
            </div>`;
        }).join('');
      }
    }

    const doneGames = (j.gamesSummary || []).length;
    const maxSec = isLadder ? ((ladder.data?.rules?.maxGameSec || 45) + (ladder.data?.rules?.overtimeMaxSec || 20)) : (j.maxGameSec || 75);
    let pct = 8;
    if (ls.fastForwardToEnd) {
      const sub = Math.min(0.95, (Number(j.currentSimSec) || 0) / Math.max(1, maxSec));
      pct = Math.min(98, Math.max(8, Math.round(((doneGames + sub) / Math.max(1, totG)) * 100)));
    } else if (doneGames >= gNo) {
      pct = 96;
    } else if ((j.currentGameNo || j.currentRound || 0) === gNo) {
      pct = Math.min(95, Math.max(10, Math.round(((Number(j.currentSimSec) || 0) / Math.max(1, maxSec)) * 100)));
    }
    if ($('loadingPercent')) $('loadingPercent').textContent = `${pct}%`;
    if ($('loadingProgressFill')) {
      $('loadingProgressFill').style.width = `${pct}%`;
      $('loadingProgressFill').classList.remove('overtime');
    }
  }

  function startLiveSeriesBroadcast({ kind, jobId, initialJob = null, isOwner = false, syncToWallClock = false }) {
    if (!jobId) return;
    cancelActiveVideoExport();
    clearLiveSeriesTimers();
    stopPlayerLoop();
    clearInterval(state.replayTimer);
    if (kind === 'ladder' && ladder.pollingJobId === jobId) {
      stopLadderPolling();
    } else if (kind === 'ffa' && ffa.pollingJobId === jobId) {
      clearTimeout(ffa.pollTimer);
      ffa.pollingJobId = '';
    }

    state.replayMode = false;
    state.ladderReplay = kind === 'ladder';
    state.replayReturnView = kind === 'ffa' ? 'viewFfaLadder' : 'viewLadder';
    state.activeSeriesGames = null;
    state.liveHeader = null;
    state.liveFrame = null;
    state.killFeed = [];
    state.feedEvents = [];
    state.sortMode = kind === 'ladder' ? 'game' : 'total';
    document.querySelectorAll('.sort-btn').forEach(b => b.classList.toggle('active', b.dataset.sort === state.sortMode));
    resetOverlayBanner();
    $('highlightToastBar')?.classList.add('hidden');
    $('replayGameSelect')?.classList.add('hidden');

    state.liveSeries = {
      kind,
      jobId,
      returnView: kind === 'ffa' ? 'viewFfaLadder' : 'viewLadder',
      isOwner: Boolean(isOwner),
      syncToWallClock: Boolean(syncToWallClock),
      initialSyncApplied: false,
      initialSeekSec: 0,
      job: initialJob || null,
      currentGameNo: 1,
      inGamePlayback: false,
      inIntermission: false,
      intermissionTimer: null,
      pollTimer: null,
      fastForwardToEnd: false,
      finishedPlayback: false,
      speed: 1,
      games: new Map(),
      fetchingGames: new Set(),
      countedGames: new Set(),
      watchedWins: { challenger: 0, defender: 0, draws: 0 },
    };
    player.speed = 1;

    showView('viewMatch');
    renderMatchHeader();
    showLiveSeriesLoadingStage();
    pollLiveSeriesTick();
  }

  function fetchLiveSeriesGamePack(ls, gameNo) {
    if (!ls || ls.games.has(gameNo) || ls.fetchingGames.has(gameNo)) return;
    ls.fetchingGames.add(gameNo);
    const url = ls.kind === 'ffa'
      ? `/api/ffa-ladder/jobs/${encodeURIComponent(ls.jobId)}/games/${gameNo}`
      : `/api/ladder/jobs/${encodeURIComponent(ls.jobId)}/games/${gameNo}`;
    api(url)
      .then(gameBundle => {
        if (state.liveSeries !== ls) return;
        if (gameBundle && gameBundle.pack) {
          ls.games.set(gameNo, gameBundle);
          advanceLiveSeriesState();
        }
      })
      .catch(() => {})
      .finally(() => {
        ls.fetchingGames.delete(gameNo);
      });
  }

  async function pollLiveSeriesTick() {
    const ls = state.liveSeries;
    if (!ls) return;
    clearTimeout(ls.pollTimer);
    const jobUrl = ls.kind === 'ffa'
      ? `/api/ffa-ladder/jobs/${encodeURIComponent(ls.jobId)}`
      : `/api/ladder/jobs/${encodeURIComponent(ls.jobId)}`;
    try {
      const job = await api(jobUrl);
      if (state.liveSeries !== ls) return;
      ls.job = job;

      if (job.status === 'error') {
        toast(`推演异常中止：${job.error || '未知错误'}`, true);
        exitLiveSeriesBroadcast({ keepBackgroundPolling: false });
        return;
      }

      const summaries = job.gamesSummary || [];
      if (ls.syncToWallClock && !ls.initialSyncApplied && summaries.length > 0) {
        const elapsedSec = Math.max(0, ((job.serverNow || Date.now()) - (job.startedAtMs || Date.now())) / 1000);
        let cumSec = 0;
        let targetG = summaries[0].gameNo;
        let seekSec = 0;
        for (let i = 0; i < summaries.length; i++) {
          const g = summaries[i];
          const segDur = (Number(g.durationSec) || 20) + 1.5;
          if (cumSec + segDur <= elapsedSec && i < summaries.length - 1) {
            cumSec += segDur;
            ls.countedGames.add(g.gameNo);
            if (g.winnerSide === 'challenger') ls.watchedWins.challenger += 1;
            else if (g.winnerSide === 'defender') ls.watchedWins.defender += 1;
            else ls.watchedWins.draws += 1;
            targetG = summaries[i + 1].gameNo;
          } else {
            targetG = g.gameNo;
            seekSec = Math.max(0, Math.min(Math.max(0, (Number(g.durationSec) || 20) - 1.5), elapsedSec - cumSec));
            break;
          }
        }
        ls.currentGameNo = targetG;
        ls.initialSeekSec = seekSec;
        ls.initialSyncApplied = true;
      }

      if (summaries.length > 0) {
        const order = [];
        if (summaries.some(x => x.gameNo === ls.currentGameNo)) order.push(ls.currentGameNo);
        if (summaries.some(x => x.gameNo === ls.currentGameNo + 1)) order.push(ls.currentGameNo + 1);
        for (const g of summaries) {
          if (!order.includes(g.gameNo)) order.push(g.gameNo);
        }
        for (const gNo of order) fetchLiveSeriesGamePack(ls, gNo);
      }

      advanceLiveSeriesState();

      if (job.status === 'queued' || job.status === 'running') {
        ls.pollTimer = setTimeout(pollLiveSeriesTick, 650);
      }
    } catch (err) {
      if (state.liveSeries !== ls) return;
      if (/不存在|过期/.test(err.message)) {
        toast(err.message, true);
        exitLiveSeriesBroadcast({ keepBackgroundPolling: false });
        return;
      }
      ls.pollTimer = setTimeout(pollLiveSeriesTick, 1200);
    }
  }

  function advanceLiveSeriesState() {
    const ls = state.liveSeries;
    if (!ls || ls.finishedPlayback) return;
    const job = ls.job;

    if (ls.fastForwardToEnd) {
      if (job && job.status === 'done') {
        const summaries = job.gamesSummary || [];
        ls.watchedWins = {
          challenger: job.challengerWins ?? summaries.filter(g => g.winnerSide === 'challenger').length,
          defender: job.defenderWins ?? summaries.filter(g => g.winnerSide === 'defender').length,
          draws: job.draws ?? summaries.filter(g => g.winnerSide === 'draw').length,
        };
        const lastNo = summaries.length ? summaries[summaries.length - 1].gameNo : 1;
        ls.currentGameNo = lastNo;
        const lastBundle = ls.games.get(lastNo) || Array.from(ls.games.values()).pop() || null;
        if (lastBundle?.pack?.frames?.length && !state.liveHeader) {
          state.liveHeader = lastBundle.pack.header;
          setupPackPlaybackState(lastBundle.pack);
          const lastF = getUnpackedFrame(lastBundle.pack.frames.length - 1);
          processEventsAtTime(9999, true);
          if (lastF) {
            state.liveFrame = decorateFrameWithWalls(lastF);
            hideMatchLoadingStage();
            window.renderArenaCanvas($('arenaCanvas'), state.liveHeader, state.liveFrame);
            initTelemetryDom(state.liveHeader);
            renderMatchTelemetry();
            renderKillFeed();
          }
        }
        showLiveSeriesFinale();
      } else {
        showLiveSeriesLoadingStage();
      }
      return;
    }

    if (ls.inGamePlayback || ls.inIntermission) return;

    const readyGame = ls.games.get(ls.currentGameNo);
    if (readyGame && readyGame.pack) {
      playLiveSeriesGame(ls, readyGame);
      return;
    }

    const totalDone = (job?.gamesSummary || []).length;
    if (job && job.status === 'done' && totalDone > 0 && ls.currentGameNo > totalDone) {
      showLiveSeriesFinale();
      return;
    }
    if (job && job.status === 'done' && totalDone >= ls.currentGameNo && !ls.fetchingGames.has(ls.currentGameNo)) {
      fetchLiveSeriesGamePack(ls, ls.currentGameNo);
    }
    showLiveSeriesLoadingStage();
  }

  function playLiveSeriesGame(ls, gameObj) {
    const pack = gameObj.pack;
    stopPlayerLoop();
    ls.inGamePlayback = true;
    ls.inIntermission = false;
    state.liveHeader = pack.header;
    state.killFeed = [];
    state.feedEvents = [];
    resetOverlayBanner();
    $('highlightToastBar')?.classList.add('hidden');
    hideMatchLoadingStage();

    player.isReplay = false;
    player.paused = false;
    player.gameKey = `live:${ls.jobId}:${gameObj.gameNo}`;
    player.speed = ls.speed || 1;
    setupPackPlaybackState(pack);

    let startIdx = 0;
    if (ls.initialSeekSec > 0 && pack.frames.length > 2) {
      startIdx = Math.min(Math.max(0, pack.frames.length - 10), Math.floor(ls.initialSeekSec * (pack.fps || 15)));
      ls.initialSeekSec = 0;
      const fStart = getUnpackedFrame(startIdx);
      if (fStart) processEventsAtTime(fStart.t, true);
    }
    player.anchorFrame = startIdx;
    player.anchorMs = performance.now();

    renderMatchHeader();
    initTelemetryDom(pack.header);
    renderKillFeed();
    window.ArenaRenderer?.resetEffects(pack.header);
    renderXRayHudBar();
    startRafLoop();
  }

  function onLiveSeriesGameEnded({ immediateNext = false } = {}) {
    const ls = state.liveSeries;
    if (!ls || ls.finishedPlayback) return;
    stopPlayerLoop();
    ls.inGamePlayback = false;

    if (player.pack && player.pack.frames.length) {
      flushRemainingSfx();
      const last = getUnpackedFrame(player.pack.frames.length - 1);
      if (last) {
        processEventsAtTime(last.t + 1, true);
        state.liveFrame = decorateFrameWithWalls(last);
        window.renderArenaCanvas($('arenaCanvas'), state.liveHeader, state.liveFrame);
        renderMatchTelemetry();
        renderKillFeed();
      }
    }

    const gNo = ls.currentGameNo;
    const gSum = ls.games.get(gNo) || (ls.job?.gamesSummary || []).find(x => x.gameNo === gNo);
    if (gSum && !ls.countedGames.has(gNo)) {
      ls.countedGames.add(gNo);
      if (gSum.winnerSide === 'challenger') ls.watchedWins.challenger += 1;
      else if (gSum.winnerSide === 'defender') ls.watchedWins.defender += 1;
      else ls.watchedWins.draws += 1;
    }
    renderMatchHeader();

    const job = ls.job;
    const summaries = job?.gamesSummary || [];
    const isSeriesEnd = Boolean(job && job.status === 'done' && gNo >= summaries.length);
    if (isSeriesEnd) {
      showLiveSeriesFinale();
      return;
    }

    if (immediateNext) {
      ls.inIntermission = false;
      ls.currentGameNo = gNo + 1;
      advanceLiveSeriesState();
      return;
    }

    const banner = $('gameOverlayBanner');
    if (banner) {
      banner.classList.remove('is-finale', 'is-lose');
      if (ls.kind === 'ladder') {
        const resTxt = gSum?.winnerSide === 'challenger'
          ? `红方 ${job?.challengerNickname || '挑战者'} 获胜`
          : gSum?.winnerSide === 'defender'
            ? `蓝方 ${job?.defenderDisplayTank || job?.defenderNickname || '守擂者'} 获胜`
            : '平局';
        const nextHint = gNo % 2 === 1 ? '同图正反换边战' : '新随机种子迷宫';
        banner.textContent = `第 ${gNo} 局 · ${resTxt}（比分 ${ls.watchedWins.challenger} : ${ls.watchedWins.defender}）· 即将进入第 ${gNo + 1} 局（${nextHint}）`;
      } else {
        const wName = gSum?.winnerNickname || (gSum?.timedOut ? '到时混战结算' : '同归于尽');
        banner.textContent = `第 ${gNo}/${job?.rounds || 9} 局结束 · ${gSum?.winnerNickname ? `独胜：${wName}` : wName} · 即将进入第 ${gNo + 1} 局（席位轮换）`;
      }
      banner.classList.remove('hidden');
    }

    ls.inIntermission = true;
    clearTimeout(ls.intermissionTimer);
    ls.intermissionTimer = setTimeout(() => {
      if (state.liveSeries !== ls) return;
      ls.inIntermission = false;
      ls.currentGameNo = gNo + 1;
      advanceLiveSeriesState();
    }, 1250);
  }

  function skipCurrentLiveSeriesGame() {
    const ls = state.liveSeries;
    if (!ls || ls.finishedPlayback) return;
    if (ls.inIntermission) {
      clearTimeout(ls.intermissionTimer);
      ls.inIntermission = false;
      ls.currentGameNo += 1;
      advanceLiveSeriesState();
      return;
    }
    if (ls.inGamePlayback) {
      onLiveSeriesGameEnded({ immediateNext: true });
    }
  }

  function fastSettleLiveSeries() {
    const ls = state.liveSeries;
    if (!ls || ls.finishedPlayback) return;
    stopPlayerLoop();
    clearTimeout(ls.intermissionTimer);
    ls.inGamePlayback = false;
    ls.inIntermission = false;
    ls.fastForwardToEnd = true;
    advanceLiveSeriesState();
  }

  function showLiveSeriesFinale() {
    const ls = state.liveSeries;
    if (!ls) return;
    stopPlayerLoop();
    clearTimeout(ls.intermissionTimer);
    ls.inGamePlayback = false;
    ls.inIntermission = false;
    ls.finishedPlayback = true;
    hideMatchLoadingStage();
    renderMatchHeader();

    const job = ls.job || {};
    const banner = $('gameOverlayBanner');
    if (!banner) return;

    if (ls.kind === 'ladder') {
      const doneMode = normalizeClientLadderMode(job.ladderMode || ladder.mode);
      if (ls.isOwner) {
        ladder.recordsByMode[doneMode] = null;
        loadLadder();
        loadLadderRecord(true, doneMode);
      } else {
        loadLadder();
      }

      const won = Boolean(job.succeeded);
      let outcomeVerb = won ? '攻擂成功' : '攻擂未果';
      let rankLine = '';
      if (job.challengeType === 'gatekeeper') {
        outcomeVerb = won ? '闯关成功' : '闯关未过';
        rankLine = won ? `已正式入榜第 #${job.rankAfter} 名` : '未能击败守门员 Fable v2';
      } else if (job.challengeType === 'self_upgrade') {
        outcomeVerb = won ? '守擂更新成功' : '保留原守擂代码';
        rankLine = won ? '本赛道第 #1 名守擂代码已替换为新版' : '新版胜场未超旧版，原守擂代码不变';
      } else {
        rankLine = won ? `本赛道名次升至第 #${job.rankAfter} 名` : '守擂方防守成功，名次保持不变';
      }
      const totalPlayed = (job.gamesSummary || []).length || ls.currentGameNo;
      const subParts = [
        rankLine,
        `共战 ${totalPlayed} 局${job.draws ? `（平 ${job.draws}）` : ''}${job.earlyStopped ? ' · 先胜 6 局提前决胜' : ''}`,
      ];

      banner.classList.add('is-finale');
      banner.classList.toggle('is-lose', !won);
      banner.innerHTML = `
        <span class="finale-eyebrow">${escapeHtml(ladderTrackName(doneMode))} · 实况终局结算</span>
        <div class="finale-title">${won ? '🏆' : '🛡️'} ${outcomeVerb} · ${escapeHtml(job.challengerNickname || '挑战者')} ${job.challengerWins ?? 0} : ${job.defenderWins ?? 0} ${escapeHtml(job.defenderDisplayTank || job.defenderNickname || '守擂者')}</div>
        <div class="finale-sub">${escapeHtml(subParts.filter(Boolean).join(' · '))}</div>
        <div class="finale-actions">
          <button type="button" id="btnFinaleReplay" class="btn-primary btn-sm">留在赛场自由复盘</button>
          ${ls.isOwner ? '<button type="button" id="btnFinaleCopyDiag" class="btn-accent btn-sm">复制 AI 诊断迭代 Prompt</button>' : ''}
          <button type="button" id="btnFinaleBack" class="btn-xs">返回天梯榜单</button>
        </div>`;
      banner.classList.remove('hidden');

      $('btnFinaleReplay').onclick = () => convertLiveSeriesToReplay(ls);
      if ($('btnFinaleCopyDiag')) {
        $('btnFinaleCopyDiag').onclick = async () => {
          try {
            let rec = ladder.recordsByMode[doneMode];
            if (!rec || rec.challengeId !== ls.jobId) {
              await loadLadderRecord(true, doneMode);
              rec = ladder.recordsByMode[doneMode];
            }
            if (!rec?.diagnosticMarkdown) throw new Error('诊断报告正在生成或暂无内容，请稍后再试');
            await copyText(rec.diagnosticMarkdown);
            toast('已复制诊断报告与 AI 迭代 Prompt');
          } catch (err) {
            toast(err.message, true);
          }
        };
      }
      $('btnFinaleBack').onclick = () => exitLiveSeriesBroadcast({ keepBackgroundPolling: false });
    } else {
      loadFfaLadder();
      const settlement = Array.isArray(job.settlement) ? job.settlement : [];
      const chRow = settlement.find(r => r.nickname === job.challengerNickname && !r.isBuiltin) || settlement[0] || null;
      const top3 = settlement.slice(0, 3).map((r, i) => `#${i + 1} ${r.nickname}(${r.points}分)`).join(' · ');
      const good = !chRow || chRow.delta >= 0;
      const dTxt = chRow ? `${chRow.delta >= 0 ? '+' : ''}${chRow.delta} 分（新积分 ${chRow.newRating}）` : '';

      banner.classList.add('is-finale');
      banner.classList.toggle('is-lose', !good);
      banner.innerHTML = `
        <span class="finale-eyebrow">${escapeHtml(FFA_TITLES[job.mode] || '九人混战天梯')} · ${job.rounds || 9} 局 Elo 结算</span>
        <div class="finale-title">🏁 ${chRow ? `${escapeHtml(chRow.nickname)} 位列系列赛第 #${chRow.seriesPlace} 名 · Elo ${escapeHtml(dTxt)}` : `${job.rounds || 9} 局九人混战完赛`}</div>
        <div class="finale-sub">${escapeHtml(top3 || '全部轮次已完成多人对比分结算')}</div>
        <div class="finale-actions">
          <button type="button" id="btnFinaleReplay" class="btn-primary btn-sm">留在赛场自由复盘</button>
          <button type="button" id="btnFinaleBack" class="btn-xs">返回九人混战榜</button>
        </div>`;
      banner.classList.remove('hidden');

      $('btnFinaleReplay').onclick = () => convertLiveSeriesToReplay(ls);
      $('btnFinaleBack').onclick = () => exitLiveSeriesBroadcast({ keepBackgroundPolling: false });
    }
  }

  async function convertLiveSeriesToReplay(ls) {
    if (!ls) return;
    const total = (ls.job?.gamesSummary || []).length;
    try {
      const missing = [];
      for (let i = 1; i <= total; i++) {
        if (!ls.games.has(i)) missing.push(i);
      }
      if (missing.length > 0) {
        toast('正在补齐完整小局帧数据...');
        await Promise.all(missing.map(async gNo => {
          const url = ls.kind === 'ffa'
            ? `/api/ffa-ladder/jobs/${encodeURIComponent(ls.jobId)}/games/${gNo}`
            : `/api/ladder/jobs/${encodeURIComponent(ls.jobId)}/games/${gNo}`;
          const bundle = await api(url).catch(() => null);
          if (bundle?.pack) ls.games.set(gNo, bundle);
        }));
      }
      const gamesList = Array.from(ls.games.values()).sort((a, b) => a.gameNo - b.gameNo);
      if (!gamesList.length) {
        if (ls.kind === 'ffa') {
          exitLiveSeriesBroadcast({ keepBackgroundPolling: false, suppressNav: true });
          await playFfaBundle(`/api/ffa-ladder/replay/${encodeURIComponent(ls.jobId)}`, '正在通过动作磁带重建 60fps 回放...');
          return;
        }
        exitLiveSeriesBroadcast({ keepBackgroundPolling: false, suppressNav: true });
        await playHistoricalLadderChallenge(ls.jobId);
        return;
      }
      const prefix = ls.kind === 'ffa' ? 'FFA' : 'LH';
      const retView = ls.returnView;
      const targetG = gamesList.some(g => g.gameNo === ls.currentGameNo) ? ls.currentGameNo : gamesList[gamesList.length - 1].gameNo;
      loadSeriesIntoReplayCache(prefix, gamesList);
      clearLiveSeriesTimers();
      state.liveSeries = null;
      state.replayReturnView = retView;
      startReplay(prefix, targetG);
    } catch (err) {
      toast(err.message, true);
    }
  }

  function exitLiveSeriesBroadcast({ keepBackgroundPolling = true, suppressNav = false } = {}) {
    const ls = state.liveSeries;
    if (!ls) return;
    clearLiveSeriesTimers();
    stopPlayerLoop();
    resetOverlayBanner();
    hideMatchLoadingStage();
    const { kind, jobId, isOwner, job, returnView } = ls;
    state.liveSeries = null;
    state.ladderReplay = false;
    state.replayReturnView = '';

    const stillRunning = !job || job.status === 'queued' || job.status === 'running';
    if (keepBackgroundPolling && isOwner && stillRunning) {
      if (kind === 'ladder') startLadderPolling(jobId, job);
      else if (kind === 'ffa') pollFfaJob(jobId);
      toast('已切回后台推演，你随时可再次点击进入实况赛场');
    }

    if (!suppressNav) {
      if (returnView === 'viewFfaLadder') openFfaLadderView();
      else openLadderView();
    }
  }

  // ══════════════════════════ 64×64 DIY 坦克涂装工作台 ══════════════════════════
  const skinEditor = {
    sourceImg: null,
    currentRgba: null,
  };

  function syncTopbarSkinBadge() {
    if ($('hdrSkinLabel')) $('hdrSkinLabel').textContent = state.savedSkinUrl ? '已装备涂装' : '坦克换肤';
  }
  syncTopbarSkinBadge();

  function renderSkinEditorPreview() {
    const spec = window.TankSkinSpec;
    const cvs = $('skinEditCanvas');
    if (!spec || !cvs) return;
    const ctx = cvs.getContext('2d');
    const off = document.createElement('canvas');
    off.width = 64;
    off.height = 64;
    const octx = off.getContext('2d');

    if (skinEditor.sourceImg) {
      const zoom = Number($('skinZoom').value) || 1;
      const rot = (Number($('skinRot').value) || 0) * (Math.PI / 180);
      const ox = Number($('skinOffX').value) || 0;
      const oy = Number($('skinOffY').value) || 0;
      octx.save();
      octx.translate(32 + ox, 32 + oy);
      octx.rotate(rot);
      const scale = Math.min(38 / Math.max(1, skinEditor.sourceImg.width), 30 / Math.max(1, skinEditor.sourceImg.height)) * zoom;
      octx.drawImage(skinEditor.sourceImg, -skinEditor.sourceImg.width * scale / 2, -skinEditor.sourceImg.height * scale / 2, skinEditor.sourceImg.width * scale, skinEditor.sourceImg.height * scale);
      octx.restore();
    } else if (skinEditor.currentRgba) {
      octx.putImageData(new ImageData(new Uint8ClampedArray(skinEditor.currentRgba), 64, 64), 0, 0);
    } else {
      skinEditor.currentRgba = spec.generatePresetRgba('red-flash');
      octx.putImageData(new ImageData(new Uint8ClampedArray(skinEditor.currentRgba), 64, 64), 0, 0);
    }

    const rawData = octx.getImageData(0, 0, 64, 64);
    const checked = spec.applyAndValidateSkinRgba(rawData.data);
    const displayRgba = checked.rgba || (() => {
      const tmp = new Uint8ClampedArray(rawData.data);
      for (let y = 0; y < 64; y++) {
        for (let x = 0; x < 64; x++) {
          if (!spec.isDrawablePixel(x, y)) {
            const idx = (y * 64 + x) * 4;
            tmp[idx] = tmp[idx + 1] = tmp[idx + 2] = tmp[idx + 3] = 0;
          }
        }
      }
      return tmp;
    })();
    skinEditor.maskedRgba = displayRgba;
    skinEditor.lastValid = checked;

    octx.clearRect(0, 0, 64, 64);
    octx.putImageData(new ImageData(displayRgba, 64, 64), 0, 0);

    ctx.clearRect(0, 0, 192, 192);
    ctx.imageSmoothingEnabled = false;
    // Draw chassis & cutout guides
    ctx.strokeStyle = 'rgba(255,255,255,0.22)';
    ctx.strokeRect(12 * 3, 16 * 3, 40 * 3, 32 * 3);
    ctx.fillStyle = 'rgba(250, 61, 87, 0.45)';
    ctx.fillRect(16 * 3, 18 * 3, 8 * 3, 4 * 3);
    ctx.fillRect(16 * 3, 42 * 3, 8 * 3, 4 * 3);
    ctx.fillStyle = 'rgba(56, 189, 248, 0.25)';
    ctx.fillRect(40 * 3, 28 * 3, 24 * 3, 8 * 3);
    ctx.drawImage(off, 0, 0, 192, 192);

    const opaque = checked.opaquePixels ?? 0;
    if ($('skinPixelStat')) {
      $('skinPixelStat').textContent = `有效不透明像素：${opaque} / 864（最低要求 216）${checked.ok ? ' · 合规' : ' · 不足'}`;
    }

    const strip = $('skinSeatPreviews');
    if (strip) {
      strip.innerHTML = '';
      for (const col of ['#fa3d57', '#339eff', '#1feb85', '#ffc21f']) {
        const sc = document.createElement('canvas');
        sc.width = 64;
        sc.height = 64;
        sc.className = 'skin-seat-chip';
        const sctx = sc.getContext('2d');
        sctx.fillStyle = col;
        sctx.fillRect(13, 17, 38, 30);
        sctx.drawImage(off, 0, 0);
        sctx.fillStyle = '#e6e6e8';
        sctx.fillRect(36, 30, 24, 4);
        strip.appendChild(sc);
      }
    }
  }

  function openSkinModal() {
    setFormError('skinError', '');
    $('skinModal')?.classList.remove('hidden');
    renderSkinEditorPreview();
  }
  if ($('btnOpenSkinModal')) $('btnOpenSkinModal').onclick = openSkinModal;
  if ($('btnOpenSkinFromShowcase')) $('btnOpenSkinFromShowcase').onclick = openSkinModal;
  document.querySelectorAll('[data-close="skinModal"]').forEach(el => {
    el.onclick = () => $('skinModal')?.classList.add('hidden');
  });
  document.querySelectorAll('.skin-preset-btn').forEach(btn => {
    btn.onclick = () => {
      skinEditor.sourceImg = null;
      skinEditor.currentRgba = window.TankSkinSpec?.generatePresetRgba(btn.dataset.preset);
      renderSkinEditorPreview();
    };
  });
  if ($('skinFileInput')) {
    $('skinFileInput').onchange = e => {
      const f = e.target.files?.[0];
      e.target.value = '';
      if (!f) return;
      if (f.size > 4 * 1024 * 1024) return toast('源图片不能超过 4 MB', true);
      const url = URL.createObjectURL(f);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        skinEditor.sourceImg = img;
        $('skinZoom').value = '1';
        $('skinRot').value = '0';
        $('skinOffX').value = '0';
        $('skinOffY').value = '0';
        renderSkinEditorPreview();
      };
      img.src = url;
    };
  }
  ['skinZoom', 'skinRot', 'skinOffX', 'skinOffY'].forEach(id => {
    if ($(id)) {
      $(id).oninput = () => {
        if ($('skinZoomVal')) $('skinZoomVal').textContent = `${Number($('skinZoom').value).toFixed(2)}×`;
        if ($('skinRotVal')) $('skinRotVal').textContent = `${$('skinRot').value}°`;
        renderSkinEditorPreview();
      };
    }
  });
  if ($('btnDownloadSkinTpl')) {
    $('btnDownloadSkinTpl').onclick = () => {
      const spec = window.TankSkinSpec;
      if (!spec) return;
      const c = document.createElement('canvas');
      c.width = 64; c.height = 64;
      const g = c.getContext('2d');
      const img = g.createImageData(64, 64);
      for (let y = 0; y < 64; y++) {
        for (let x = 0; x < 64; x++) {
          if (!spec.isDrawablePixel(x, y)) continue;
          const idx = (y * 64 + x) * 4;
          img.data[idx] = 80; img.data[idx + 1] = 160; img.data[idx + 2] = 220; img.data[idx + 3] = 200;
        }
      }
      g.putImageData(img, 0, 0);
      const a = document.createElement('a');
      a.href = c.toDataURL('image/png');
      a.download = 'tank-skin-64-template.png';
      a.click();
    };
  }
  let attemptedSkinBindKey = '';
  function refreshViewsAfterSkinUpdate(preferredSource = '') {
    if (preferredSource === 'ladder' || !$('viewLadder')?.classList.contains('hidden')) loadLadder();
    if (preferredSource === 'ffa' || !$('viewFfaLadder')?.classList.contains('hidden')) loadFfaLadder();
    if (!$('viewShowcase')?.classList.contains('hidden')) loadShowcase();
  }

  function reconcilePlayerSkinWithLocal(serverSkinUrl, source = '') {
    if (!ladder.authToken) return;
    if (serverSkinUrl) {
      if (!state.savedSkinUrl) {
        state.savedSkinUrl = serverSkinUrl;
        try { localStorage.setItem('arena_skin_url', serverSkinUrl); } catch (_) {}
        syncTopbarSkinBadge();
      }
      return;
    }
    if (state.savedSkinUrl && /^\/api\/skins\/sk_[a-f0-9]{20}\.png$/.test(state.savedSkinUrl)) {
      const bindKey = `${ladder.authToken}:${state.savedSkinUrl}`;
      if (attemptedSkinBindKey === bindKey) return;
      attemptedSkinBindKey = bindKey;
      api('/api/skins/bind', {
        method: 'POST',
        body: JSON.stringify({ authToken: ladder.authToken, skinUrl: state.savedSkinUrl }),
      })
        .then(() => refreshViewsAfterSkinUpdate(source))
        .catch(() => {});
    }
  }

  if ($('btnSaveSkin')) {
    $('btnSaveSkin').onclick = async () => {
      setFormError('skinError', '');
      try {
        renderSkinEditorPreview();
        if (!skinEditor.lastValid?.ok) throw new Error(skinEditor.lastValid?.error || '涂装未达标');
        let bin = '';
        const bytes = skinEditor.maskedRgba;
        for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
        const rgbaBase64 = btoa(bin);
        const res = await api('/api/skins', {
          method: 'POST',
          body: JSON.stringify({ authToken: ladder.authToken || undefined, rgbaBase64 }),
        });
        state.savedSkinUrl = res.skinUrl;
        try { localStorage.setItem('arena_skin_url', res.skinUrl); } catch (_) {}
        syncTopbarSkinBadge();
        $('skinModal')?.classList.add('hidden');
        refreshViewsAfterSkinUpdate();
        toast(res.boundPlayer ? `涂装已保存并同步至全赛道身份「${res.boundPlayer.nickname}」` : '涂装已生成并装备（多人房即刻生效，登录天梯后自动同步）');
      } catch (err) {
        setFormError('skinError', err.message);
      }
    };
  }
  if ($('btnResetSkin')) {
    $('btnResetSkin').onclick = async () => {
      state.savedSkinUrl = '';
      attemptedSkinBindKey = '';
      try { localStorage.removeItem('arena_skin_url'); } catch (_) {}
      if (ladder.authToken) {
        await api('/api/skins/reset', { method: 'POST', body: JSON.stringify({ authToken: ladder.authToken }) }).catch(() => {});
      }
      syncTopbarSkinBadge();
      $('skinModal')?.classList.add('hidden');
      refreshViewsAfterSkinUpdate();
      toast('已恢复默认战车涂装');
    };
  }

  // ══════════════════════════ 战车开源展厅 (Compliant Showcase) ══════════════════════════
  const MODE_LABELS = {
    standard: '1v1 标准道具',
    pure: '1v1 无道具',
    magazine: '1v1 战术弹仓',
    'ffa-plus': '九人混战·有道具',
    'ffa-pure': '九人混战·无道具',
    'ffa-mag': '九人混战·战术弹仓',
  };

  function openShowcaseView() {
    if ($('scPassWrap')) $('scPassWrap').classList.toggle('hidden', Boolean(ladder.authToken));
    showView('viewShowcase');
    loadShowcase();
  }

  async function loadShowcase() {
    try {
      const qsP = new URLSearchParams();
      const m = $('scFilterMode')?.value || 'all';
      const q = ($('scSearchInput')?.value || '').trim();
      if (m !== 'all') qsP.set('mode', m);
      if (q) qsP.set('q', q);
      if ($('scOnlyCode')?.checked) qsP.set('code', '1');
      if (ladder.authToken) qsP.set('token', ladder.authToken);
      const data = await api(`/api/showcase?${qsP.toString()}`);
      renderShowcaseCards(data.cards || []);
    } catch (err) {
      toast(err.message, true);
    }
  }

  function renderShowcaseCards(cards) {
    const box = $('showcaseList');
    if (!box) return;
    if (!cards.length) {
      box.innerHTML = '<p class="muted small">当前筛选条件下暂无战车展卡。点击右上角「+ 发布我的战车展卡」分享你的第一台开源战车！</p>';
      return;
    }
    box.innerHTML = cards.map(c => {
      const skinHtml = c.skinUrl ? `<img class="skin-thumb" src="${escapeHtml(c.skinUrl)}" alt="" style="width:32px;height:32px" />` : '';
      const codeActions = c.hasCode
        ? `<button type="button" class="btn-xs" data-sc-view="${escapeHtml(c.id)}">查看源码 (${(c.codeBytes / 1024).toFixed(1)}KB)</button>
           <a class="btn-xs" href="/api/showcase/${encodeURIComponent(c.id)}/code?download=1" download="${escapeHtml(c.id)}.js">下载 .js</a>`
        : '<span class="muted small">仅思路展示（未附源码）</span>';
      const delBtn = c.mine ? `<button type="button" class="btn-xs danger" data-sc-del="${escapeHtml(c.id)}">撤回</button>` : '';
      return `<article class="showcase-card">
        <div class="showcase-card-head">
          ${skinHtml}
          <div style="min-width:0">
            <strong style="display:block;font-size:14px">${escapeHtml(c.title)}</strong>
            <span class="muted small">作者：${escapeHtml(c.nickname)} · ${new Date(c.createdAt).toLocaleDateString('zh-CN')}</span>
          </div>
        </div>
        <div class="head-inline" style="flex-wrap:wrap;gap:6px">
          <span class="badge">${escapeHtml(MODE_LABELS[c.targetMode] || c.targetMode)}</span>
          <span class="badge model">${escapeHtml(c.baseModel)}</span>
        </div>
        <div class="showcase-summary">${escapeHtml(c.summary)}</div>
        <div class="head-inline" style="justify-content:space-between;flex-wrap:wrap;gap:6px;margin-top:4px">
          <div class="head-inline" style="gap:6px">${codeActions}</div>
          ${delBtn}
        </div>
      </article>`;
    }).join('');
  }

  if ($('btnToggleShowcaseForm')) {
    $('btnToggleShowcaseForm').onclick = () => {
      if ($('scPassWrap')) $('scPassWrap').classList.toggle('hidden', Boolean(ladder.authToken));
      $('showcasePublishCard')?.classList.toggle('hidden');
    };
  }
  if ($('btnCloseShowcaseForm')) $('btnCloseShowcaseForm').onclick = () => $('showcasePublishCard')?.classList.add('hidden');
  if ($('btnRefreshShowcase')) $('btnRefreshShowcase').onclick = () => loadShowcase();
  if ($('scFilterMode')) $('scFilterMode').onchange = () => loadShowcase();
  if ($('scSearchInput')) $('scSearchInput').oninput = () => loadShowcase();
  if ($('scOnlyCode')) $('scOnlyCode').onchange = () => loadShowcase();

  if ($('btnSubmitShowcase')) {
    $('btnSubmitShowcase').onclick = async () => {
      setFormError('scError', '');
      try {
        let code = '';
        const f = $('scCodeFile')?.files?.[0];
        if (f) {
          if (f.size > 256 * 1024) throw new Error('公开源码不能超过 256 KB');
          code = await f.text();
        }
        await api('/api/showcase', {
          method: 'POST',
          body: JSON.stringify({
            authToken: ladder.authToken || undefined,
            passcode: $('scPasscode')?.value.trim(),
            nickname: $('scNickname')?.value.trim(),
            skinUrl: state.savedSkinUrl || undefined,
            title: $('scTitle')?.value.trim(),
            targetMode: $('scMode')?.value,
            aiBrand: $('scAiBrand')?.value,
            aiModel: $('scAiModel')?.value.trim(),
            summary: $('scSummary')?.value.trim(),
            code,
          }),
        });
        if ($('scTitle')) $('scTitle').value = '';
        if ($('scSummary')) $('scSummary').value = '';
        if ($('scCodeFile')) $('scCodeFile').value = '';
        $('showcasePublishCard')?.classList.add('hidden');
        toast('战车展卡已发布到开源展厅！');
        loadShowcase();
      } catch (err) {
        setFormError('scError', err.message);
      }
    };
  }

  if ($('showcaseList')) {
    $('showcaseList').onclick = async ev => {
      const vBtn = ev.target.closest('button[data-sc-view]');
      if (vBtn) {
        try {
          const d = await api(`/api/showcase/${encodeURIComponent(vBtn.dataset.scView)}/code`);
          state.currentDocMarkdown = d.code || '';
          $('docModalTitle').textContent = `${d.title}（作者：${d.nickname}）`;
          $('docModalBody').innerHTML = `<pre><code>${escapeHtml(d.code)}</code></pre>`;
          $('docModal').classList.remove('hidden');
        } catch (err) { toast(err.message, true); }
        return;
      }
      const dBtn = ev.target.closest('button[data-sc-del]');
      if (dBtn) {
        try {
          await api(`/api/showcase/${encodeURIComponent(dBtn.dataset.scDel)}`, {
            method: 'DELETE',
            body: JSON.stringify({ authToken: ladder.authToken || undefined, passcode: $('scPasscode')?.value.trim() }),
          });
          toast('已撤回删除展卡');
          loadShowcase();
        } catch (err) { toast(err.message, true); }
      }
    };
  }
  document.querySelectorAll('.btn-back-portal').forEach(b => { b.onclick = () => showView('viewPortal'); });
  $('btnLadderRefresh').onclick = () => loadLadder();
  document.querySelectorAll('#ladderTrackTabs [data-ladder-mode]').forEach(btn => {
    btn.onclick = () => setLadderMode(btn.dataset.ladderMode);
  });
  $('btnLadderSubmit').onclick = () => submitLadderModal();
  document.querySelectorAll('[data-close="ladderModal"]').forEach(el => { el.onclick = () => closeLadderModal(); });
  document.querySelectorAll('[data-auth-mode]').forEach(b => { b.onclick = () => setLadderAuthMode(b.dataset.authMode); });
  $('ladderBaseModel').onchange = () => {
    syncModelInputs($('ladderBaseModel'), $('ladderModelVersion'), $('ladderModelVersionWrap'), $('ladderCustomModelWrap'));
  };
  syncModelInputs($('ladderBaseModel'), $('ladderModelVersion'), $('ladderModelVersionWrap'), $('ladderCustomModelWrap'));
  $('ladderFileInput').onchange = async e => {
    const f = e.target.files?.[0];
    await onLadderFile(f);
    e.target.value = '';
  };
  {
    const ldz = $('ladderDropZone');
    ldz.ondragover = e => { e.preventDefault(); ldz.classList.add('dragover'); };
    ldz.ondragleave = () => ldz.classList.remove('dragover');
    ldz.ondrop = e => {
      e.preventDefault();
      ldz.classList.remove('dragover');
      if (e.dataTransfer.files?.length) onLadderFile(e.dataTransfer.files[0]);
    };
  }

  // ══════════════════════════ 顶栏小铃铛 · 平台更新与修复公告 ══════════════════════════
  const NOTIF_STORAGE_KEY = 'arena_read_ann_ids';
  const notifState = {
    list: [],
    readIds: (() => {
      try {
        const arr = JSON.parse(localStorage.getItem(NOTIF_STORAGE_KEY) || '[]');
        return new Set(Array.isArray(arr) ? arr : []);
      } catch (_) {
        return new Set();
      }
    })(),
  };

  function persistReadNotifs() {
    try {
      localStorage.setItem(NOTIF_STORAGE_KEY, JSON.stringify(Array.from(notifState.readIds)));
    } catch (_) {}
  }

  function countUnreadNotifs() {
    return notifState.list.filter(item => item && item.id && !notifState.readIds.has(item.id)).length;
  }

  function syncNotifBellBadge() {
    const unread = countUnreadNotifs();
    const badge = $('notifUnreadBadge');
    const btn = $('btnNotifBell');
    if (badge) {
      badge.textContent = String(unread);
      badge.classList.toggle('hidden', unread <= 0);
    }
    if (btn) {
      btn.classList.toggle('has-unread', unread > 0);
    }
    if ($('btnNotifReadAll')) {
      $('btnNotifReadAll').disabled = unread <= 0;
    }
  }

  function renderNotifList() {
    const box = $('notifList');
    if (!box) return;
    if (!notifState.list.length) {
      box.innerHTML = '<p class="muted small" style="margin:6px 0">暂无更新公告</p>';
      syncNotifBellBadge();
      return;
    }
    box.innerHTML = notifState.list.map(item => {
      const isUnread = Boolean(item.id && !notifState.readIds.has(item.id));
      const points = Array.isArray(item.items) ? item.items : [];
      return `<article class="notif-item ${isUnread ? 'is-unread' : ''}" data-ann-id="${escapeHtml(item.id || '')}">
        <div class="notif-item-top">
          <div class="head-inline" style="gap:6px">
            <span class="badge ${isUnread ? 'ok' : ''}">${escapeHtml(item.tag || '更新')}</span>
            ${isUnread ? '<span class="notif-new-dot">新</span>' : ''}
          </div>
          <span class="notif-date">${escapeHtml(item.date || '')}</span>
        </div>
        <div class="notif-item-title">${escapeHtml(item.title || '')}</div>
        ${points.length ? `<ul class="notif-item-points">${points.map(pt => `<li>${escapeHtml(pt)}</li>`).join('')}</ul>` : ''}
      </article>`;
    }).join('');
    syncNotifBellBadge();
  }

  function markAllNotifsRead() {
    let changed = false;
    for (const item of notifState.list) {
      if (item && item.id && !notifState.readIds.has(item.id)) {
        notifState.readIds.add(item.id);
        changed = true;
      }
    }
    if (changed) persistReadNotifs();
    renderNotifList();
  }

  function closeNotifPopover(markSeen = false) {
    const pop = $('notifPopover');
    if (!pop || pop.classList.contains('hidden')) return;
    pop.classList.add('hidden');
    $('btnNotifBell')?.setAttribute('aria-expanded', 'false');
    if (markSeen) markAllNotifsRead();
  }

  if ($('btnNotifBell')) {
    $('btnNotifBell').onclick = ev => {
      ev.stopPropagation();
      const pop = $('notifPopover');
      if (!pop) return;
      const willOpen = pop.classList.contains('hidden');
      if (willOpen) {
        renderNotifList();
        pop.classList.remove('hidden');
        $('btnNotifBell').setAttribute('aria-expanded', 'true');
      } else {
        closeNotifPopover(true);
      }
    };
  }
  if ($('btnNotifReadAll')) {
    $('btnNotifReadAll').onclick = ev => {
      ev.stopPropagation();
      markAllNotifsRead();
    };
  }
  if ($('btnNotifClose')) {
    $('btnNotifClose').onclick = ev => {
      ev.stopPropagation();
      closeNotifPopover(true);
    };
  }
  document.addEventListener('click', ev => {
    const wrap = $('notifWrap');
    const pop = $('notifPopover');
    if (!wrap || !pop || pop.classList.contains('hidden')) return;
    if (!wrap.contains(ev.target)) {
      closeNotifPopover(true);
    }
  });

  // Load server public config (optional passcode prompt, admin contact hint & update announcements)
  api('/api/config').then(cfg => {
    if (Array.isArray(cfg.announcements)) {
      notifState.list = cfg.announcements;
      renderNotifList();
    }
    ladder.requirePasscode = Boolean(cfg.requirePasscode);
    if (!ladder.requirePasscode && $('ladderPasscode')) {
      $('ladderPasscode').placeholder = '留空将自动为你生成找回口令（也可自填口令）';
    }
    if (cfg.passcodeHint && $('ladderPassHintRow')) {
      $('ladderPassHintText').textContent = cfg.passcodeHint;
      $('ladderPassHintRow').classList.remove('hidden');
    }
    if (cfg.contactId && $('btnLadderCopyContact')) {
      const lb = $('btnLadderCopyContact');
      lb.classList.remove('hidden');
      lb.onclick = ev => {
        ev.preventDefault();
        ev.stopPropagation();
        copyText(cfg.contactId).then(
          () => toast(`已复制管理员抖音号：${cfg.contactId}`),
          err => toast(err.message, true)
        );
      };
    }
    if (cfg.requirePasscode) $('passcodeWrap').classList.remove('hidden');
    if (cfg.passcodeHint && $('passcodeHintRow') && $('passcodeHintText')) {
      $('passcodeHintText').textContent = cfg.passcodeHint;
      $('passcodeHintRow').classList.remove('hidden');
    }
    if (cfg.contactId && $('btnCopyContactId')) {
      const btn = $('btnCopyContactId');
      btn.classList.remove('hidden');
      btn.onclick = ev => {
        ev.preventDefault();
        ev.stopPropagation();
        copyText(cfg.contactId).then(
          () => toast(`已复制管理员抖音号：${cfg.contactId}`),
          err => toast(err.message, true)
        );
      };
    }
  }).catch(() => {});

  // Auto-fill ?room=CODE or open ?view=ladder(&mode=pure)
  const qs = new URLSearchParams(location.search);
  const qRoom = qs.get('room');
  const qView = qs.get('view');
  const qMode = qs.get('mode');
  if (qRoom) {
    $('joinCode').value = qRoom.toUpperCase();
    showView('viewEntry');
  } else if (qView === 'ladder') {
    openLadderView(qMode === 'pure' ? 'pure' : qMode === 'magazine' ? 'magazine' : 'standard');
  } else if (qView === 'ffa') {
    openFfaLadderView(qMode);
  } else if (qView === 'showcase') {
    openShowcaseView();
  }
})();
