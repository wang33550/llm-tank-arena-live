'use strict';

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '../..');
const ARENA_DIR = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ARENA_DIR, 'offline');
const OUT_FILE = path.join(OUT_DIR, 'tank_practice_offline.html');

const AI_FILES = [
  'fablev2.js',
  'fable.js',
  'claude.js',
  'chatgpt.js',
  'gemini.js',
  'deepseek.js',
  'doubao.js',
  'grok.js',
  'qwen.js',
  'sonnet.js',
  'chaser.js',
];

const DOC_SPECS = [
  { slug: 'starter-prompt', title: '官方初始提示词', file: '官方初始提示词.md' },
  { slug: 'rules', title: '赛程与规则', file: '赛程与比赛规则.md' },
  { slug: 'code-spec', title: 'AI 代码规范', file: 'AI代码规范.md' },
  { slug: 'guide', title: '参赛指导手册', file: '参赛指导手册.md' },
];

function escapeScriptContent(str) {
  return String(str || '').replace(/<\/script/gi, '<\\/script');
}

function mustReplace(src, re, replacement, label) {
  if (!re.test(src)) {
    throw new Error(`Patch failed (${label}): pattern not found in game.js`);
  }
  return src.replace(re, replacement);
}

function patchGameSource(raw) {
  let src = raw.replace(/\r\n/g, '\n');

  // 0) Sound hook for replay recording (the practice bridge stores each effect with its game time)
  src = mustReplace(src, /function play\(name\) \{\n/, 'function play(name) {\n  if (typeof window !== \'undefined\' && window.__practiceSfx) window.__practiceSfx(name);\n', 'sfx hook');

  // 1) Support dynamic board sizes (9x9, 9x5, 11x9, 13x11) while keeping classic 9x9 ornate frame
  src = mustReplace(
    src,
    /let COLS = 9, ROWS = 9;\nlet INNER, BOARD_W, BOARD_H, FRAME_K, FRAME_PAD, FRAME_PAD_Y, FRAME_W, PLAY_OX, PLAY_OY, PANEL_X, CANVAS_W, TOT_Y, VH, MENU_OX, MENU_OY, MENU_S;\nlet LAYOUT = null, onLayout = null;\nconst WIDE_PAD = 8;[^\n]*\nfunction applyLayout\(wide\) \{[\s\S]*?\n\}/,
    `let COLS = 9, ROWS = 9;
let CUSTOM_BOARD = null;
let INNER, BOARD_W, BOARD_H, FRAME_K, FRAME_PAD, FRAME_PAD_Y, FRAME_W, PLAY_OX, PLAY_OY, PANEL_X, CANVAS_W, TOT_Y, VH, MENU_OX, MENU_OY, MENU_S;
let LAYOUT = null, LAYOUT_SIG = null, onLayout = null;
const WIDE_PAD = 8;
function setBoardSize(c, r) {
  CUSTOM_BOARD = (c && r) ? { cols: Number(c), rows: Number(r) } : null;
  LAYOUT_SIG = null;
  applyLayout(CUSTOM_BOARD ? (CUSTOM_BOARD.cols === 9 && CUSTOM_BOARD.rows === 5) : false);
}
function applyLayout(wide) {
  const name = wide ? 'wide' : 'classic';
  const nextCols = CUSTOM_BOARD ? CUSTOM_BOARD.cols : 9;
  const nextRows = CUSTOM_BOARD ? CUSTOM_BOARD.rows : (wide ? 5 : 9);
  const sig = name + ':' + nextCols + 'x' + nextRows;
  if (LAYOUT_SIG === sig) return;
  LAYOUT_SIG = sig;
  LAYOUT = name;
  COLS = nextCols;
  ROWS = nextRows;
  INNER = { x0: BX + TILE / 2 - 1, y0: BY + TILE / 2 - 1, x1: BX + TILE / 2 + COLS * TILE + 1, y1: BY + TILE / 2 + ROWS * TILE + 1 };
  BOARD_W = INNER.x1 - INNER.x0; BOARD_H = INNER.y1 - INNER.y0;
  if (!wide && COLS === 9 && ROWS === 9) {
    FRAME_K = BOARD_W / 515;
    FRAME_PAD = 33 * FRAME_K; FRAME_PAD_Y = 32 * FRAME_K; FRAME_W = 580 * FRAME_K;
    PLAY_OX = 20 - (INNER.x0 - FRAME_PAD); PLAY_OY = 52 - (INNER.y0 - FRAME_PAD_Y);
    PANEL_X = 20 + FRAME_W + 18;
    CANVAS_W = PANEL_X + 327 + 20;
    TOT_Y = 52 + FRAME_W + 12;
    VH = TOT_Y + 56;
  } else {
    PLAY_OX = 20 + WIDE_PAD - INNER.x0; PLAY_OY = 46 + WIDE_PAD - INNER.y0;
    PANEL_X = 20 + BOARD_W + 2 * WIDE_PAD + 16;
    CANVAS_W = PANEL_X + 327 + 20;
    TOT_Y = 46 + BOARD_H + 2 * WIDE_PAD + 8;
    VH = TOT_Y + 56;
  }
  MENU_S = Math.min(1, CANVAS_W / W, VH / H);
  MENU_OX = (CANVAS_W - W * MENU_S) / 2; MENU_OY = (VH - H * MENU_S) / 2;
  if (onLayout) onLayout();
}`,
    'applyLayout + setBoardSize'
  );

  // 2) Enlarge pathfinding grid ceiling PN to accommodate up to 13x11 mazes
  src = mustReplace(
    src,
    /const PCELL = 15, PN = Math\.ceil\(10 \* TILE \/ PCELL\);/,
    'const PCELL = 15, PN = Math.ceil(15 * TILE / PCELL);',
    'PN grid size'
  );

  // 3) Include obs.self and obs.enemies shortcuts in observe(me) to match online arena sandbox
  src = mustReplace(
    src,
    /  const seen = id => !ally\(me\.id, id\);\n  return \{\n([\s\S]*?)    tanks: R\.tanks\.filter\(t => seen\(t\.id\)\)\.map\(t => \(\{\n([\s\S]*?)    \}\)\),\n    bullets:/,
    `  const seen = id => !ally(me.id, id);
  const tanksArr = R.tanks.filter(t => seen(t.id)).map(t => ({
$2    }));
  return {
$1    tanks: tanksArr,
    self: tanksArr.find(t => t.id === me.id) || null,
    enemies: tanksArr.filter(t => t.id !== me.id && t.alive),
    bullets:`,
    'observe obs.self/enemies'
  );

  // 4) Reserve fixed topbar height in canvas fit()
  src = mustReplace(
    src,
    /const s = Math\.min\(window\.innerWidth \/ CANVAS_W, window\.innerHeight \/ VH\);/,
    'const s = Math.min(Math.max(320, window.innerWidth - 16) / CANVAS_W, Math.max(240, window.innerHeight - 62) / VH);',
    'fit() topbar clearance'
  );

  // 5) Guard mouse & keyboard events when offline modal is open
  src = mustReplace(
    src,
    /canvas\.addEventListener\('mousedown', e => \{/,
    "canvas.addEventListener('mousedown', e => { if (typeof window !== 'undefined' && window.__OFFLINE_MODAL_OPEN__) return;",
    'mousedown modal guard'
  );
  src = mustReplace(
    src,
    /canvas\.addEventListener\('click', e => \{/,
    "canvas.addEventListener('click', e => { if (typeof window !== 'undefined' && window.__OFFLINE_MODAL_OPEN__) return;",
    'click modal guard'
  );
  src = mustReplace(
    src,
    /window\.addEventListener\('keydown', e => \{\n/,
    "window.addEventListener('keydown', e => {\n    if (typeof window !== 'undefined' && window.__OFFLINE_MODAL_OPEN__) return;\n",
    'keydown modal guard'
  );

  // 6) Export setBoardSize on TT object
  src = mustReplace(
    src,
    /get MAX_PLAYERS\(\) \{ return MAX_PLAYERS; \},/,
    'setBoardSize, tankInput,\n  get MAX_PLAYERS() { return MAX_PLAYERS; },',
    'export setBoardSize'
  );

  // 7a) The practice page draws matches with the live arena renderer (see practice_arena_bridge.js):
  //     game.js keeps simulating, but skips painting its own canvas while that bridge is active.
  src = mustReplace(
    src,
    /function render\(\) \{\n  if \(!ctx\) return;/,
    "function render() {\n  if (!ctx) return;\n  if (typeof window !== 'undefined' && window.__PRACTICE_EXTERNAL_RENDER__) return;",
    'external render switch'
  );

  // 7) Graphite dark theme for the in-match canvas (matches the arena site palette).
  //    Only the play / results screens are re-tinted; the classic canvas menu keeps its light look.
  src = applyGraphiteTheme(src);

  return escapeScriptContent(src);
}

function mustSwap(src, from, to, label, count = 1) {
  const n = src.split(from).length - 1;
  if (n !== count) {
    throw new Error(`Theme patch failed (${label}): expected ${count} match(es) in game.js, found ${n}`);
  }
  return src.split(from).join(to);
}

function applyGraphiteTheme(src) {
  const swaps = [
    // palette constants used by all HUD text
    ["const INK = '#222', MUTED = '#888', PANEL_LINE = '#d6d6d6';",
      "const INK = '#f2f2f2', MUTED = '#8a8a90', PANEL_LINE = 'rgba(255,255,255,0.07)';", 'hud palette'],
    // player-name tint: lift instead of darken on a dark background
    ['const nameColor = c => rgbOf(c.map(v => v * 0.75 + 0), 2.55);',
      'const nameColor = c => rgbOf(c.map(v => v * 0.6 + 38), 2.55);', 'name tint'],
    // page background behind play / results (menu stays light)
    ["  ctx.fillStyle = '#fff';\n  ctx.fillRect(0, 0, CANVAS_W, VH);\n  if (G.screen === 'play')",
      "  ctx.fillStyle = (G.screen === 'play' || G.screen === 'results') ? '#0e0e0f' : '#fff';\n  ctx.fillRect(0, 0, CANVAS_W, VH);\n  if (G.screen === 'play')", 'canvas bg'],
    // board, frame, walls, bullets, debris
    ["ctx.fillStyle = '#f5f3ee'; ctx.fillRect(INNER.x0, INNER.y0, BOARD_W, BOARD_H);",
      "ctx.fillStyle = '#1b1b1d'; ctx.fillRect(INNER.x0, INNER.y0, BOARD_W, BOARD_H);", 'board fill'],
    ["ctx.strokeStyle = '#3c3c3c'; ctx.lineWidth = 6;", "ctx.strokeStyle = '#2f2f33'; ctx.lineWidth = 6;", 'board frame'],
    ["  ctx.fillStyle = '#1c1c1c';\n  for (const r of R.walls.rects)", "  ctx.fillStyle = '#7a7a80';\n  for (const r of R.walls.rects)", 'walls'],
    ["  ctx.fillStyle = '#1e1e1e';\n  // drawn smaller than the hit circle", "  ctx.fillStyle = '#f2f2f2';\n  // drawn smaller than the hit circle", 'bullets'],
    ["} else { ctx.fillStyle = '#2a2a2a'; disc(f.x, f.y, 2); }", "} else { ctx.fillStyle = '#d6d6da'; disc(f.x, f.y, 2); }", 'frag pellets'],
    ["ctx.fillStyle = d.sq ? rgbOf0(d.color) : '#3a3a3a';", "ctx.fillStyle = d.sq ? rgbOf0(d.color) : '#8a8a90';", 'debris'],
    // powerup crates, missiles, mines
    ["ctx.fillStyle = '#fff'; ctx.strokeStyle = '#333'; ctx.lineWidth = 1.5;\n  rrect(-10.5, -10.5, 21, 21, 4);",
      "ctx.fillStyle = '#2a2a2d'; ctx.strokeStyle = '#e8f5a3'; ctx.lineWidth = 1.5;\n  rrect(-10.5, -10.5, 21, 21, 4);", 'powerup crate'],
    ["ctx.fillStyle = '#333'; ctx.strokeStyle = '#333'; ctx.lineWidth = 1.6; ctx.lineCap = 'round';",
      "ctx.fillStyle = '#e8f5a3'; ctx.strokeStyle = '#e8f5a3'; ctx.lineWidth = 1.6; ctx.lineCap = 'round';", 'powerup glyph'],
    ["  ctx.fillStyle = '#222';\n  ctx.beginPath(); ctx.moveTo(-6.5, -2.5);", "  ctx.fillStyle = '#9a9a9e';\n  ctx.beginPath(); ctx.moveTo(-6.5, -2.5);", 'missile fins'],
    ["ctx.fillStyle = m.kind === 'rc' ? rgbOf0(col) : '#5a5a5a';", "ctx.fillStyle = m.kind === 'rc' ? rgbOf0(col) : '#8a8a90';", 'missile body'],
    ["ctx.fillStyle = '#3a3a3a'; ctx.strokeStyle = '#777'; ctx.lineWidth = 1.4;", "ctx.fillStyle = '#2a2a2d'; ctx.strokeStyle = '#8a8a90'; ctx.lineWidth = 1.4;", 'mine'],
    // kill-feed chips over the board
    ["ctx.fillStyle = 'rgba(255,255,255,0.85)'; ctx.fillRect(x - 8, y - 2, wsum + 16, 22);",
      "ctx.fillStyle = 'rgba(35,35,37,0.92)'; ctx.fillRect(x - 8, y - 2, wsum + 16, 22);", 'kill feed chip'],
    // score panel, decision key caps, bottom totals
    ["  ctx.fillStyle = '#fff'; ctx.fillRect(x, y, w, h);\n  ctx.strokeStyle = PANEL_LINE;",
      "  ctx.fillStyle = '#1b1b1d'; ctx.fillRect(x, y, w, h);\n  ctx.strokeStyle = PANEL_LINE;", 'score panel'],
    ["rgbOf(col)) : '#eee';", "rgbOf(col)) : '#2a2a2d';", 'key cap off'],
    ["ctx.strokeStyle = '#bbb'; ctx.lineWidth = 1; ctx.strokeRect(cx + 0.5, ry + 2.5, bw - 1, 15);",
      "ctx.strokeStyle = 'rgba(255,255,255,0.06)'; ctx.lineWidth = 1; ctx.strokeRect(cx + 0.5, ry + 2.5, bw - 1, 15);", 'key cap line'],
    ["on ? '#fff' : '#999', 'center', 'alphabetic', '700');", "on ? '#fff' : '#6b6b70', 'center', 'alphabetic', '700');", 'key cap text'],
    ["  ctx.fillStyle = '#fff'; ctx.fillRect(0, y0, CANVAS_W, VH - y0);", "  ctx.fillStyle = '#141415'; ctx.fillRect(0, y0, CANVAS_W, VH - y0);", 'totals bar'],
    // pause card + results overlay
    ["ctx.fillStyle = 'rgba(255,255,255,0.6)'; ctx.fillRect(0, 0, CANVAS_W, VH);", "ctx.fillStyle = 'rgba(14,14,15,0.66)'; ctx.fillRect(0, 0, CANVAS_W, VH);", 'pause scrim'],
    ["ctx.fillStyle = '#fff'; ctx.strokeStyle = '#ccc'; ctx.lineWidth = 1.5;\n  rrect(W / 2 - 280, 300,",
      "ctx.fillStyle = '#1b1b1d'; ctx.strokeStyle = 'rgba(255,255,255,0.1)'; ctx.lineWidth = 1.5;\n  rrect(W / 2 - 280, 300,", 'pause card'],
    ["text('Paused — Shift+P to resume, Esc for menu, [ ] slow motion', W / 2, 420, 14, 'rgb(60,60,60)', 'center');",
      "text('Paused — Shift+P to resume, Esc for menu, [ ] slow motion', W / 2, 420, 14, '#9a9a9e', 'center');", 'pause hint'],
    ["KD: ${d ? Math.round(k / d * 100) / 100 : k}`, W / 2, y, 11, 'rgb(60,60,60)', 'center');",
      "KD: ${d ? Math.round(k / d * 100) / 100 : k}`, W / 2, y, 11, '#9a9a9e', 'center');", 'pause stats'],
    ["  ctx.fillStyle = 'rgba(255,255,255,0.88)';\n  ctx.fillRect(0, 0, CANVAS_W, VH);", "  ctx.fillStyle = 'rgba(14,14,15,0.92)';\n  ctx.fillRect(0, 0, CANVAS_W, VH);", 'results scrim'],
    // shared typography + accent colours with the live arena renderer, no emoji
    ["const UI = 'Helvetica Neue, Helvetica, Arial, sans-serif';",
      "const UI = '\"Inter\", -apple-system, \"SF Pro Text\", \"Segoe UI\", \"PingFang SC\", \"Microsoft YaHei\", sans-serif';", 'ui font'],
    ["rank === 1 && G.scores[id] > 0 ? '#c9971a' : MUTED", "rank === 1 && G.scores[id] > 0 ? '#e8f5a3' : MUTED", 'leader colour'],
    ["uiText('▲', x + 14, ry + 33, 8, '#3a9a46', 'center');", "uiText('▲', x + 14, ry + 33, 8, '#5ed16a', 'center');", 'rank-up colour'],
    ["uiText('✕', x + 200, ry + 21, 13, '#b33',", "uiText('✕', x + 200, ry + 21, 13, '#e5534b',", 'dead mark'],
    ["22, 31, 13, '#c0392b', 'left', 'alphabetic', 'bold');", "22, 31, 13, '#f0a43a', 'left', 'alphabetic', 'bold');", 'slow-mo colour'],
    ["lives`, x + 70, ry + rowH - 6, 9, '#c0392b');", "lives`, x + 70, ry + rowH - 6, 9, '#ee7a73');", 'lives colour'],
    ['uiText(`💭 ${st.length > 40', 'uiText(`${st.length > 40', 'thought emoji'],
    ["(label === 'FIRE' ? '#e0452b' : rgbOf(col))", "(label === 'FIRE' ? '#e5534b' : rgbOf(col))", 'fire cap'],
  ];
  for (const [from, to, label] of swaps) src = mustSwap(src, from, to, label);
  return src;
}

function loadEmbeddedAIs() {
  return AI_FILES.map(file => {
    const full = path.join(REPO_ROOT, 'ai', file);
    if (!fs.existsSync(full)) {
      throw new Error(`Missing built-in AI file: ${full}`);
    }
    const raw = fs.readFileSync(full, 'utf8').replace(/\r\n/g, '\n');
    return `// === Built-in Original Author AI: ${file} ===\n(function () {\n${escapeScriptContent(raw)}\n})();`;
  }).join('\n\n');
}

function loadEmbeddedDocs() {
  const docs = {};
  for (const spec of DOC_SPECS) {
    const full = path.join(ARENA_DIR, 'docs', spec.file);
    if (!fs.existsSync(full)) {
      throw new Error(`Missing doc file: ${full}`);
    }
    docs[spec.slug] = {
      title: spec.title,
      content: fs.readFileSync(full, 'utf8').replace(/\r\n/g, '\n'),
    };
  }
  return escapeScriptContent(JSON.stringify(docs));
}

function buildOfflineAppScript(docsJson) {
  return escapeScriptContent(`(function () {
  'use strict';

  const DOCS = ${docsJson};
  const BUILTIN_ORDER = ['fablev2', 'fable', 'claude', 'chatgpt', 'gemini', 'deepseek', 'doubao', 'grok', 'qwen', 'sonnet5.5', 'chaser'];
  const BUILTIN_LABELS = {
    fablev2: 'Fable v2 · 原作者最新版',
    fable: 'Fable · 原作者强敌',
    claude: 'Claude · 原作者强敌',
    chatgpt: 'ChatGPT · 原作者强敌',
    gemini: 'Gemini · 原作者强敌',
    deepseek: 'DeepSeek · 原作者强敌',
    doubao: 'Doubao · 原作者强敌',
    grok: 'Grok · 原作者强敌',
    qwen: 'Qwen · 原作者强敌',
    'sonnet5.5': 'Sonnet 5.5 · 原作者强敌',
    chaser: 'Chaser · 基础靶机',
  };

  const MAX_CODE_BYTES = 512 * 1024;
  const INIT_TIMEOUT_MS = 500;
  const FIRST_ACT_TIMEOUT_MS = 150;
  const ACT_TIMEOUT_MS = 50;
  const PREFLIGHT_AVG_LIMIT_MS = 8;

  const $ = id => document.getElementById(id);
  const G = TT.G;

  const state = {
    mode: 'ffa',       // 'ffa' | 'vs'
    ffaN: 4,
    vsN: 3,
    lone: 'human',
    lives: 1,
    input: 'arrows',
    map: '9x9',        // '9x9' | '9x5' | '11x9' | '13x11'
    powerups: 'on',
    decisions: 'on',
    rounds: '10',
    seats: {},
    customAIs: new Map(), // id -> { id, filename, label, report, adapterType, spec }
    customSeq: 0,
    lastReport: null,
    currentDocMarkdown: '',
    pausedByMenu: false,
  };

  try {
    const saved = JSON.parse(localStorage.getItem('tt-offline-arena-v1') || '{}');
    if (saved && typeof saved === 'object') {
      Object.assign(state, {
        mode: saved.mode === 'vs' ? 'vs' : 'ffa',
        ffaN: Math.max(2, Math.min(9, Number(saved.ffaN) || 4)),
        vsN: Math.max(2, Math.min(5, Number(saved.vsN) || 3)),
        lone: typeof saved.lone === 'string' ? saved.lone : 'human',
        lives: Math.max(1, Math.min(5, Number(saved.lives) || 1)),
        input: saved.input === 'mouse' ? 'mouse' : 'arrows',
        map: ['5x5', '7x7', '9x9', '9x5', '11x9', '13x11'].includes(saved.map) ? saved.map : '9x9',
        powerups: saved.powerups === 'off' ? 'off' : 'on',
        decisions: saved.decisions === 'off' ? 'off' : 'on',
        rounds: ['5', '10', '20', '0'].includes(String(saved.rounds)) ? String(saved.rounds) : '10',
        seats: saved.seats && typeof saved.seats === 'object' ? saved.seats : {},
      });
    }
  } catch (_) {}

  function savePrefs() {
    try {
      localStorage.setItem('tt-offline-arena-v1', JSON.stringify({
        mode: state.mode,
        ffaN: state.ffaN,
        vsN: state.vsN,
        lone: state.lone,
        lives: state.lives,
        input: state.input,
        map: state.map,
        powerups: state.powerups,
        decisions: state.decisions,
        rounds: state.rounds,
        seats: state.seats,
      }));
    } catch (_) {}
  }

  function toast(msg, isErr = false) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.toggle('is-err', !!isErr);
    el.classList.remove('hidden');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.add('hidden'), 3600);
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
    if (typeof document !== 'undefined' && typeof document.createElement === 'function' && document.body) {
      const ta = document.createElement('textarea');
      ta.value = value;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      ta.style.top = '0';
      document.body.appendChild(ta);
      ta.select();
      if (typeof ta.setSelectionRange === 'function') ta.setSelectionRange(0, value.length);
      let ok = false;
      try { ok = document.execCommand('copy'); } catch (_) {}
      document.body.removeChild(ta);
      if (ok) return true;
    }
    throw new Error('浏览器限制剪贴板权限，请手动全选复制');
  }

  function escapeHtml(s) {
    return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function syncModalFlag() {
    const setupOpen = !$('setupOverlay').classList.contains('hidden');
    const docOpen = !$('docModal').classList.contains('hidden');
    window.__OFFLINE_MODAL_OPEN__ = setupOpen || docOpen;
  }

  function openSetup(fromPlaying = false) {
    state.pausedByMenu = fromPlaying && (G.screen === 'play' || G.screen === 'results');
    if (G.screen === 'play') G.paused = true;
    $('btnResumeMatch').classList.toggle('hidden', !state.pausedByMenu);
    renderSetup();
    $('setupOverlay').classList.remove('hidden');
    syncModalFlag();
  }

  function closeSetupAndResume() {
    $('setupOverlay').classList.add('hidden');
    if (G.screen === 'play') G.paused = false;
    state.pausedByMenu = false;
    syncModalFlag();
  }

  // Hook into game.js menu transition (Esc during game calls G.onMenu())
  G.onMenu = () => openSetup(false);

  // ── Browser-side Compliance Preflight (mirrors server/ai_sandbox.js rules) ──
  function stripComments(src) {
    return src.replace(/\\/\\*[\\s\\S]*?\\*\\//g, ' ').replace(/\\/\\/[^\\n]*/g, ' ');
  }

  function byteLenUtf8(str) {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(str).length;
    return unescape(encodeURIComponent(str)).length;
  }

  function staticSafetyScan(code) {
    if (typeof code !== 'string' || !code.trim()) {
      return { ok: false, error: '代码为空，请上传有效 .js 文件。' };
    }
    const bytes = byteLenUtf8(code);
    if (bytes > MAX_CODE_BYTES) {
      return { ok: false, error: \`代码体积 \${(bytes / 1024).toFixed(1)} KB 超出上限（最大 512 KB）。\` };
    }
    const cleaned = stripComments(code);
    const banned = [
      { re: /\\bprocess\\s*\\./, msg: '禁止访问 Node 全局对象 process' },
      { re: /\\bchild_process\\b/, msg: '禁止引用或调用 child_process' },
      { re: /\\brequire\\s*\\(/, msg: '禁止使用 require() 导入外部模块（必须单文件自包含）' },
      { re: /\\bimport\\s+[\\w*{]/, msg: '禁止使用静态 import 外部文件（必须单文件自包含）' },
      { re: /\\bimport\\s*\\(/, msg: '禁止动态 import()' },
      { re: /\\b(?:fetch|XMLHttpRequest|WebSocket|eval|Function)\\b(?=\\s*\\()/, msg: '禁止网络请求或动态代码生成 (fetch / eval / Function)' },
      { re: /\\.__proto__\\b|\\bconstructor\\s*\\.\\s*constructor\\b/, msg: '禁止原型链逃逸或访问构造器链' },
    ];
    for (const rule of banned) {
      if (rule.re.test(cleaned)) {
        return { ok: false, error: \`静态安全扫描未通过：\${rule.msg}\` };
      }
    }
    return { ok: true, bytes, lines: code.split(/\\r?\\n/).length };
  }

  function transformModuleSyntax(code) {
    let out = code;
    if (/^\\s*export\\s+(?:default|function|const|let|var)\\b/m.test(out)) {
      out = out
        .replace(/^\\s*export\\s+default\\s+/gm, 'module.exports = ')
        .replace(/^\\s*export\\s+(?=(?:async\\s+)?function\\s+([A-Za-z_$][\\w$]*))/gm, '')
        .replace(/^\\s*export\\s+(?=(?:const|let|var)\\s+)/gm, '');
    }
    return out;
  }

  function loadScopedAISpec(code) {
    const scan = staticSafetyScan(code);
    if (!scan.ok) throw new Error(scan.error);

    const registered = [];
    const mod = { exports: {} };
    const localTT = {
      TILE: 72,
      BULLETS: TT.BULLETS,
      POWERUP_WEAPON: TT.POWERUP_WEAPON,
      registerAI(name, spec) {
        registered.push({ name: String(name || 'bot'), spec });
      },
    };
    const logs = [];
    const safeConsole = {
      log: (...xs) => { if (logs.length < 25) logs.push(xs.map(String).join(' ').slice(0, 200)); },
      warn: (...xs) => { if (logs.length < 25) logs.push('[warn] ' + xs.map(String).join(' ').slice(0, 200)); },
      error: (...xs) => { if (logs.length < 25) logs.push('[err] ' + xs.map(String).join(' ').slice(0, 200)); },
    };

    const wrapped = transformModuleSyntax(code);
    const body = \`'use strict';\\n\${wrapped}\\n;return {
      actFn: (typeof act === 'function' ? act : undefined),
      thinkFn: (typeof think === 'function' ? think : undefined),
      initFn: (typeof init === 'function' ? init : undefined)
    };\`;

    let fn;
    try {
      fn = new Function('TT', 'module', 'exports', 'console', body);
    } catch (err) {
      throw new Error(\`语法错误：\${err.message}\`);
    }
    const globals = fn(localTT, mod, mod.exports, safeConsole) || {};

    let spec = null;
    let adapterType = '';
    const exp = mod.exports;
    if (registered.length > 0) {
      const last = registered[registered.length - 1];
      spec = last.spec;
      adapterType = \`TT.registerAI('\${last.name}') -> 离线隔离定制位\`;
    } else if (typeof exp === 'function') {
      spec = { act: exp };
      adapterType = 'module.exports (function)';
    } else if (exp && typeof exp.act === 'function') {
      spec = exp;
      adapterType = 'module.exports { act }';
    } else if (exp && exp.default && typeof exp.default.act === 'function') {
      spec = exp.default;
      adapterType = 'export default { act }';
    } else if (typeof globals.actFn === 'function') {
      spec = { act: globals.actFn, init: globals.initFn };
      adapterType = 'global function act(obs, state)';
    } else if (typeof globals.thinkFn === 'function') {
      spec = { act: globals.thinkFn, init: globals.initFn };
      adapterType = 'global function think(obs, state)';
    }

    if (!spec || typeof spec.act !== 'function') {
      throw new Error('未检测到有效的控制函数：请使用 TT.registerAI(name, { act(obs, state) })、module.exports 或 function act(obs, state)。');
    }
    return { spec, adapterType, scan, logs };
  }

  function buildRealisticTestMazeObs(frameIdx, cols = 9, rows = 9, bx = 198.4593505859375, by = 31.57548522949219, tile = 72) {
    const x0 = bx + tile / 2 - 1, y0 = by + tile / 2 - 1;
    const x1 = x0 + cols * tile + 2, y1 = y0 + rows * tile + 2;
    const top = Array.from({ length: cols }, (_, x) =>
      Array.from({ length: rows + 1 }, (__, y) => y === 0 || y === rows)
    );
    const left = Array.from({ length: cols + 1 }, (_, x) =>
      Array.from({ length: rows }, (__, y) => x === 0 || x === cols)
    );
    for (let x = 0; x < cols; x++) {
      for (let y = 1; y < rows; y++) {
        if ((x + y) % 3 === 1 && !(x === 2 && y === 2) && !(x === 6 && y === 6)) top[x][y] = true;
      }
    }
    for (let x = 1; x < cols; x++) {
      for (let y = 0; y < rows; y++) {
        if ((x * 2 + y) % 4 === 2 && !(x === 2 && y === 2) && !(x === 6 && y === 6)) left[x][y] = true;
      }
    }
    const maze = Array.from({ length: cols + 1 }, () => Array.from({ length: rows + 1 }, () => ''));
    const walls = [];
    const half = 1.5;
    for (let x = 0; x <= cols; x++) {
      for (let y = 0; y <= rows; y++) {
        const px = bx + tile / 2 + tile * x;
        const py = by + tile / 2 + tile * y;
        let dirs = '';
        if (y > 0 && left[x][y - 1]) dirs += 'U';
        if (x < cols && top[x][y]) dirs += 'R';
        if (y < rows && left[x][y]) dirs += 'D';
        if (x > 0 && top[x - 1][y]) dirs += 'L';
        maze[x][y] = dirs;
        walls.push({ x0: px - half, y0: py - half, x1: px + half, y1: py + half });
        if (x < cols && top[x][y]) walls.push({ x0: px - half, y0: py - half, x1: px + tile + half, y1: py + half });
        if (y < rows && left[x][y]) walls.push({ x0: px - half, y0: py - half, x1: px + half, y1: py + tile + half });
      }
    }
    const t = frameIdx / 60;
    const meX = bx + tile * 3;
    const meY = by + tile * 3;
    const bStep = frameIdx % 90;
    const tanks = [
      { id: 1, name: 'PreflightSelf', me: true, alive: true, x: meX, y: meY, angle: (frameIdx * 2) % 360, speed: 60, weapon: 'Default', canFire: true, steeringMissile: false },
      { id: 2, name: 'DummyTarget', me: false, alive: true, x: bx + tile * 7, y: by + tile * 7, angle: 180, speed: 0, weapon: 'Default', canFire: true, steeringMissile: false },
    ];
    return {
      me: 1,
      time: Number(t.toFixed(2)),
      round: 1,
      mode: 2,
      powerupsOn: true,
      board: { x0, y0, x1, y1 },
      cols,
      rows,
      cell: tile,
      origin: { x: bx + tile / 2, y: by + tile / 2 },
      maze,
      walls,
      tanks,
      self: tanks[0],
      enemies: [tanks[1]],
      bullets: [
        { x: bx + tile * 6 - bStep * (194.9 / 60), y: meY + 12, vx: -194.9, vy: 0, r: 3.5, kind: 'med', owner: 2, age: Number((bStep / 60).toFixed(2)) },
        { x: bx + tile * 2 + bStep * (140 / 60), y: by + tile * 5, vx: 140, vy: 135, r: 3.5, kind: 'med', owner: 2, age: Number((bStep / 60).toFixed(2)) },
        { x: bx + tile * 7, y: by + tile * 2 + bStep * (194.9 / 60), vx: 0, vy: 194.9, r: 3.5, kind: 'med', owner: 1, age: Number((bStep / 60).toFixed(2)) },
      ],
      missiles: [],
      mines: [],
      powerups: [],
      deathRays: 0,
    };
  }

  function runOfflinePreflight(code) {
    let loaded;
    try {
      loaded = loadScopedAISpec(code);
    } catch (err) {
      return { ok: false, error: err.message || String(err), warnings: [] };
    }

    const { spec, adapterType, scan } = loaded;
    const aiState = {};
    let errors = 0;
    let timeouts = 0;
    let lastError = null;
    let initMs = 0;

    if (typeof spec.init === 'function') {
      const t0 = performance.now();
      try {
        spec.init({ id: 1, mode: 2, round: 1, state: aiState });
      } catch (err) {
        errors++;
        lastError = \`init: \${err?.message || err}\`;
      }
      initMs = performance.now() - t0;
      if (initMs > INIT_TIMEOUT_MS) {
        timeouts++;
        lastError = \`init 耗时 \${initMs.toFixed(1)} ms 超过上限 \${INIT_TIMEOUT_MS} ms\`;
      }
    }

    let moved = 0, turned = 0, fired = 0;
    let totalMs = 0, maxSteadyMs = 0, ticks = 0;
    for (let f = 0; f < 120; f++) {
      const budget = f < 5 ? FIRST_ACT_TIMEOUT_MS : ACT_TIMEOUT_MS;
      const obs = buildRealisticTestMazeObs(f, 9, 9);
      const t0 = performance.now();
      let out = null;
      try {
        out = spec.act(obs, aiState);
      } catch (err) {
        errors++;
        lastError = \`act 第 \${f + 1} 帧: \${err?.message || err}\`;
        break;
      }
      const dtMs = performance.now() - t0;
      ticks++;
      totalMs += dtMs;
      if (f >= 5 && dtMs > maxSteadyMs) maxSteadyMs = dtMs;
      if (dtMs > budget) {
        timeouts++;
        if (!lastError) lastError = \`第 \${f + 1} 帧耗时 \${dtMs.toFixed(1)} ms 超出 \${budget} ms\`;
      }
      if (out && typeof out === 'object') {
        if (out.up || out.down) moved++;
        if (out.left || out.right) turned++;
        if (out.fire) fired++;
      }
      if (timeouts >= 3) break;
    }

    const avgMs = ticks ? Number((totalMs / ticks).toFixed(3)) : 0;
    const maxMs = Number(maxSteadyMs.toFixed(3));
    const warnings = [];
    if (moved === 0 && turned === 0) warnings.push('标准迷宫预检 120 帧内未观察到移动或转向按键');
    if (/\\b(?:9\\s*\\*|TILE|COLS\\s*=\\s*9)\\b/.test(code) && !/obs\\.cols/.test(code)) {
      warnings.push('检测到似乎未读取 obs.cols / obs.rows，人数超 6 人时迷宫会自适应放大');
    }

    // Smoke test 13x11 large board compatibility so hardcoded 9x9 bugs get flagged immediately
    try {
      const bigState = {};
      if (typeof spec.init === 'function') spec.init({ id: 1, mode: 10, round: 1, state: bigState });
      spec.act(buildRealisticTestMazeObs(0, 13, 11), bigState);
    } catch (err) {
      warnings.push(\`13×11 大地图兼容试跑报错（请勿写死 9×9）：\${err?.message || err}\`);
    }

    if (avgMs > 5) warnings.push(\`平均单帧耗时偏高 (\${avgMs} ms)，建议优化至 < 4 ms\`);

    const ok = errors === 0 && timeouts === 0 && avgMs <= PREFLIGHT_AVG_LIMIT_MS && maxMs <= ACT_TIMEOUT_MS;
    let error = null;
    if (!ok) {
      if (timeouts > 0) error = \`预检触发单帧超时（超过 \${ACT_TIMEOUT_MS}ms 上限 \${timeouts} 次，真实耗时 >50ms 或存在死循环；前 5 帧热身上限 \${FIRST_ACT_TIMEOUT_MS}ms）\`;
      else if (errors > 0) error = \`预检运行时报错：\${lastError}\`;
      else error = \`算力开销超限（标准迷宫均帧 \${avgMs} ms，超过 \${PREFLIGHT_AVG_LIMIT_MS} ms/帧上限，峰值 \${maxMs} ms/帧）\`;
    }

    return {
      ok,
      adapterType,
      codeBytes: scan.bytes,
      codeLines: scan.lines,
      avgMs,
      maxMs,
      timeouts,
      errors,
      error,
      warnings,
      actionSummary: { movedFrames: moved, turnedFrames: turned, firedFrames: fired },
      spec,
    };
  }

  function registerUploadedCustomAI(filename, report) {
    const cleanBase = String(filename || 'custom.js').replace(/\\.(js|mjs|txt)$/i, '').slice(0, 22) || 'custom';
    // Reuse slot id if re-uploading the same filename
    let entry = Array.from(state.customAIs.values()).find(x => x.filename === filename);
    if (!entry) {
      state.customSeq += 1;
      entry = { id: \`custom_\${state.customSeq}\`, filename };
      state.customAIs.set(entry.id, entry);
    }
    entry.label = \`★ \${cleanBase}（本地上传）\`;
    entry.report = report;

    const rawSpec = report.spec;
    const safeSpec = {
      thinkEvery: Number(rawSpec.thinkEvery) || 0,
      init(info) {
        if (typeof rawSpec.init === 'function') {
          try { rawSpec.init(info); } catch (e) { console.warn(\`[\${entry.id}] init error:\`, e); }
        }
      },
      act(obs, st) {
        try {
          return rawSpec.act(obs, st) || { up: false, down: false, left: false, right: false, fire: false };
        } catch (e) {
          console.warn(\`[\${entry.id}] act error:\`, e);
          return { up: false, down: false, left: false, right: false, fire: false };
        }
      },
    };
    if (typeof rawSpec.status === 'function') safeSpec.status = id => rawSpec.status(id);

    TT.registerAI(entry.id, safeSpec);
    // Point seat 1 to newly uploaded AI for immediate sparring
    if (state.mode === 'vs') state.lone = entry.id;
    else state.seats[1] = entry.id;
    savePrefs();
    renderSetup();
  }

  function renderPreflightReport(report, filename) {
    state.lastReport = report;
    const box = $('preflightResult');
    box.classList.remove('hidden');
    if (report.ok) {
      box.className = 'preflight-box ok';
      const warn = report.warnings?.length ? \`\\n提示：\${report.warnings.join('；')}\` : '';
      box.textContent = \`[\${filename}] 自检通过，已载入为「★ \${filename.replace(/\\.(js|mjs|txt)$/i, '')}」\\n适配方式：\${report.adapterType}\\n平均耗时：\${report.avgMs} ms/帧（稳态峰值 \${report.maxMs} ms）· \${report.codeLines} 行\${warn}\`;
    } else {
      box.className = 'preflight-box err';
      box.innerHTML = \`<div><strong>[\${escapeHtml(filename)}] 自检未通过：</strong>\${escapeHtml(report.error)}</div><button id="btnCopyErrFix" class="btn-xs" style="margin-top:8px">一键复制报错给 AI 修复</button>\`;
      $('btnCopyErrFix').onclick = () => {
        const prompt = \`我的参赛坦克 JS 代码在 3 秒迷宫体检中失败，请帮我修复并保持单文件纯 JS（TT.registerAI 接口，动态读取 obs.cols/rows/walls）：\\n错误信息：\${report.error}\`;
        copyText(prompt).then(() => toast('已复制修复 Prompt')).catch(() => toast(prompt));
      };
    }
  }

  function renderCustomList() {
    const list = $('customAiList');
    const items = Array.from(state.customAIs.values());
    if (!items.length) {
      list.innerHTML = '<div class="muted small">暂未上传本地 .js 脚本（上传后自动出现在右侧各席位下拉框最上方，绝不覆盖原作者 AI）</div>';
      return;
    }
    list.innerHTML = items.map(item => \`
      <div class="custom-ai-row">
        <div>
          <strong>\${escapeHtml(item.label)}</strong>
          <div class="muted small">\${item.report.avgMs} ms/帧 · 峰值 \${item.report.maxMs} ms · \${item.report.codeLines} 行</div>
        </div>
        <div style="display:flex;gap:6px">
          <button class="btn-xs" data-use="\${escapeHtml(item.id)}">设为 1 号位</button>
          <button class="btn-xs danger" data-del="\${escapeHtml(item.id)}">移除</button>
        </div>
      </div>
    \`).join('');
    list.querySelectorAll('[data-use]').forEach(btn => {
      btn.onclick = () => {
        const id = btn.dataset.use;
        if (state.mode === 'vs') state.lone = id;
        else state.seats[1] = id;
        savePrefs();
        renderSetup();
        toast('已将 1 号位切换为该上传脚本');
      };
    });
    list.querySelectorAll('[data-del]').forEach(btn => {
      btn.onclick = () => {
        const id = btn.dataset.del;
        state.customAIs.delete(id);
        delete TT.CONTROLLERS[id];
        if (state.lone === id) state.lone = 'human';
        for (const k of Object.keys(state.seats)) {
          if (state.seats[k] === id) delete state.seats[k];
        }
        savePrefs();
        renderSetup();
      };
    });
  }

  async function handleFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    for (const file of files) {
      const code = await file.text();
      const report = runOfflinePreflight(code);
      renderPreflightReport(report, file.name);
      if (report.ok) {
        registerUploadedCustomAI(file.name, report);
        toast(\`已通过本地自检并加载：\${file.name}\`);
      } else if (report.spec && report.errors === 0) {
        // Allow loading even if frame budget exceeded slightly in browser DevTools, with explicit error warning
        registerUploadedCustomAI(file.name, report);
        toast(\`\${file.name} 耗时超线上红线，请参考红字优化后再参赛\`, true);
      } else {
        toast(\`\${file.name} 未通过自检\`, true);
      }
    }
  }

  // ── Battle Config (Original Versus-style FFA & 1vN with all 10 original AIs) ──
  function availableAIs() {
    const customIds = Array.from(state.customAIs.keys());
    const builtIns = BUILTIN_ORDER.filter(n => !!TT.CONTROLLERS[n]);
    const extras = TT.contestants().filter(n => !customIds.includes(n) && !BUILTIN_ORDER.includes(n));
    return [...customIds, ...builtIns, ...extras];
  }

  function aiDisplayLabel(key) {
    if (key === 'human') return '人（你亲自驾驶）';
    const custom = state.customAIs.get(key);
    if (custom) return custom.label;
    return BUILTIN_LABELS[key] || TT.aiLabel(key);
  }

  function optionHtml(val, cur) {
    return \`<option value="\${escapeHtml(val)}"\${val === cur ? ' selected' : ''}>\${escapeHtml(aiDisplayLabel(val))}</option>\`;
  }

  function renderSeg(id, items, key) {
    const el = $(id);
    if (items) {
      el.innerHTML = items.map(([v, txt]) => \`<button type="button" data-v="\${v}">\${txt}</button>\`).join('');
    }
    el.querySelectorAll('button').forEach(b => {
      b.classList.toggle('on', String(state[key]) === b.dataset.v);
      b.onclick = () => {
        const raw = b.dataset.v;
        state[key] = ['ffaN', 'vsN', 'lives'].includes(key) ? Number(raw) : raw;
        savePrefs();
        renderSetup();
      };
    });
  }

  function pickSeatAI(id, taken) {
    const saved = state.seats[id];
    if (saved && (TT.CONTROLLERS[saved] || state.customAIs.has(saved))) return saved;
    const all = availableAIs();
    return all.find(a => a !== 'chaser' && !taken.has(a)) || all.find(a => !taken.has(a)) || all[0];
  }

  function computeLineup() {
    const vs = state.mode === 'vs';
    const n = vs ? state.vsN + 1 : state.ffaN;
    const out = {};
    const taken = new Set();
    const valid = v => v === 'human' || !!TT.CONTROLLERS[v];
    const firstCustom = Array.from(state.customAIs.keys())[0];
    const defSeat1 = firstCustom || 'human';
    out[1] = vs ? (valid(state.lone) ? state.lone : defSeat1) : (valid(state.seats[1]) ? state.seats[1] : defSeat1);
    taken.add(out[1]);
    for (let id = 2; id <= n; id++) {
      out[id] = pickSeatAI(id, taken);
      taken.add(out[id]);
    }
    return { n, out };
  }

  const colorCss = c => \`rgb(\${(c || [60, 70, 90]).map(v => Math.round(v * 2.55)).join(',')})\`;

  function renderSetup() {
    renderCustomList();
    const vs = state.mode === 'vs';
    renderSeg('segMode', null, 'mode');
    renderSeg('segFfaN', [2, 3, 4, 5, 6, 7, 8, 9].map(v => [v, \`\${v} 人\`]), 'ffaN');
    renderSeg('segVsN', [2, 3, 4, 5].map(v => [v, \`1 v \${v}\`]), 'vsN');
    renderSeg('segLives', [1, 2, 3, 4, 5].map(v => [v, \`\${v} 命\`]), 'lives');
    renderSeg('segInput', null, 'input');
    renderSeg('segMap', null, 'map');
    renderSeg('segPowerups', null, 'powerups');
    renderSeg('segDecisions', null, 'decisions');
    renderSeg('segRounds', null, 'rounds');

    $('rowFfaCount').classList.toggle('hidden', vs);
    $('rowVsCount').classList.toggle('hidden', !vs);
    $('loneSideBox').classList.toggle('hidden', !vs);

    const ais = availableAIs();
    const { n, out } = computeLineup();
    $('selLone').innerHTML = ['human', ...ais].map(a => optionHtml(a, out[1])).join('');
    $('selLone').onchange = e => { state.lone = e.target.value; savePrefs(); renderSetup(); };

    $('manyTitle').textContent = vs ? \`围攻方 AI 阵容（\${state.vsN} 辆队友）\` : \`参战席位配置（\${n} 辆各自为战）\`;
    $('manyHint').textContent = vs
      ? '围攻方互相不伤也不撞，协同包抄 1 号位；1 号位把他们当成普通敌人（可设多条命，复活带 2 秒无敌）。'
      : '1 号位可选本地上传的自测 AI、人类操作或原作者 AI；2~N 号位可自由搭配 10 位原作者程序源码';

    const first = vs ? 2 : 1;
    const rows = [];
    for (let id = first; id <= n; id++) {
      TT.setController(id, out[id]);
      const choices = id === 1 ? ['human', ...ais] : ais;
      const opts = choices.map(a => optionHtml(a, out[id])).join('');
      rows.push(\`<div class="seat-item"><span class="swatch" style="background:\${colorCss(G.colors[id])}"></span><span>#\${id}</span><select data-seat="\${id}">\${opts}</select></div>\`);
    }
    $('seatsGrid').innerHTML = rows.join('');
    $('seatsGrid').querySelectorAll('select').forEach(sel => {
      sel.onchange = e => {
        state.seats[e.target.dataset.seat] = e.target.value;
        savePrefs();
        renderSetup();
      };
    });
    $('rowInput').classList.toggle('hidden', out[1] !== 'human');
  }

  function applyPreset(preset) {
    const firstCustom = Array.from(state.customAIs.keys())[0];
    const p1 = firstCustom || 'human';
    const gk = TT.CONTROLLERS['fablev2'] ? 'fablev2' : 'fable';
    if (preset === 'duel_fable') {
      state.mode = 'ffa'; state.ffaN = 2; state.map = '7x7'; state.powerups = 'on';
      state.seats = { 1: p1, 2: gk };
    } else if (preset === 'duel_fable_pure') {
      state.mode = 'ffa'; state.ffaN = 2; state.map = '7x7'; state.powerups = 'off';
      state.seats = { 1: p1, 2: gk };
    } else if (preset === 'quad') {
      state.mode = 'ffa'; state.ffaN = 4; state.map = '9x9'; state.powerups = 'on';
      state.seats = { 1: p1, 2: gk, 3: 'claude', 4: 'chatgpt' };
    } else if (preset === 'quad_pure') {
      state.mode = 'ffa'; state.ffaN = 4; state.map = '9x9'; state.powerups = 'off';
      state.seats = { 1: p1, 2: gk, 3: 'claude', 4: 'chatgpt' };
    } else if (preset === 'allstar9') {
      state.mode = 'ffa'; state.ffaN = 9; state.map = '11x9'; state.powerups = 'on';
      state.seats = { 1: p1, 2: gk, 3: 'claude', 4: 'chatgpt', 5: 'gemini', 6: 'deepseek', 7: 'doubao', 8: 'grok', 9: 'qwen' };
    }
    savePrefs();
    renderSetup();
  }

  function startOfflineMatch() {
    const vs = state.mode === 'vs';
    const { n, out } = computeLineup();
    G.mode = n;
    G.namesEdited = false;
    for (let id = 1; id <= TT.MAX_PLAYERS; id++) {
      const ctrl = out[id] || 'human';
      TT.setController(id, ctrl);
      if (ctrl === 'human') {
        G.names[id] = id === 1 ? '你' : \`Player \${id}\`;
      } else if (state.customAIs.has(ctrl)) {
        const fn = state.customAIs.get(ctrl).filename.replace(/\\.(js|mjs|txt)$/i, '').slice(0, 12);
        G.names[id] = \`★\${fn}\`;
      } else {
        G.names[id] = TT.aiLabel(ctrl);
      }
    }
    G.inputs[1] = state.input === 'mouse' ? 'mouse' : 'arrows';
    G.teams = vs ? Object.fromEntries(Array.from({ length: TT.MAX_PLAYERS }, (_, i) => [i + 1, i === 0 ? 1 : 2])) : null;
    G.lives = Object.fromEntries(Array.from({ length: TT.MAX_PLAYERS }, (_, i) => [i + 1, vs && i === 0 ? state.lives : 1]));
    G.teamLabel = vs ? { 1: G.names[1], 2: '围攻方' } : {};

    const dims = { '5x5': [5, 5], '7x7': [7, 7], '9x9': [9, 9], '9x5': [9, 5], '11x9': [11, 9], '13x11': [13, 11] }[state.map] || [9, 9];
    G.wide = state.map === '9x5';
    TT.setBoardSize(dims[0], dims[1]);

    G.powerupsOn = state.powerups === 'on';
    G.showDecisions = state.decisions === 'on';
    G.matchRounds = Number(state.rounds) || 0;
    G.speedIdx = 0;

    $('setupOverlay').classList.add('hidden');
    state.pausedByMenu = false;
    syncModalFlag();
    TT.startGame();
  }

  // ── Offline Markdown Viewer ──
  function renderMarkdownBasic(md) {
    const esc = s => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const blocks = [];
    let raw = esc(md).replace(/\`\`\`(\\w*)\\n([\\s\\S]*?)\`\`\`/g, (_, lang, code) => {
      const idx = blocks.length;
      blocks.push(\`<pre><code>\${code}</code></pre>\`);
      return \`@@BLOCK_\${idx}@@\`;
    });
    const lines = raw.split(/\\r?\\n/);
    const html = [];
    let inTable = false, listTag = '';
    const closeAll = () => {
      if (inTable) { html.push('</tbody></table>'); inTable = false; }
      if (listTag) { html.push(\`</\${listTag}>\`); listTag = ''; }
    };
    const inline = s => s
      .replace(/\\*\\*\`([^\`\\n]+)\`\\*\\*/g, '<strong><code>$1</code></strong>')
      .replace(/\`([^\`\\n]+)\`/g, '<code>$1</code>')
      .replace(/\\*\\*([^*\\n]+)\\*\\*/g, '<strong>$1</strong>');

    for (const l of lines) {
      const trimmed = l.trim();
      if (/^@@BLOCK_\\d+@@$/.test(trimmed)) {
        closeAll();
        html.push(blocks[Number(trimmed.slice(8, -2))]);
        continue;
      }
      if (/^\\$\\$.+\\$\\$$/.test(trimmed)) {
        closeAll();
        html.push(trimmed.includes('Kills') ? '<p><strong>单局原始分 = 3.0×Kills + 4.0×[(N−Rank)/(N−1)]^1.5×k_timeout + 2.0×(T_alive/T_game) − 1.0×Dead − 1.5×Suicides</strong></p>' : \`<p>\${trimmed}</p>\`);
        continue;
      }
      if (/^\\|.*\\|$/.test(trimmed)) {
        if (listTag) { html.push(\`</\${listTag}>\`); listTag = ''; }
        const cells = trimmed.slice(1, -1).split('|').map(c => c.trim());
        if (cells.every(c => /^:?-{2,}:?$/.test(c))) continue;
        if (!inTable) {
          inTable = true;
          html.push(\`<table><thead><tr>\${cells.map(c => \`<th>\${inline(c)}</th>\`).join('')}</tr></thead><tbody>\`);
        } else {
          html.push(\`<tr>\${cells.map(c => \`<td>\${inline(c)}</td>\`).join('')}</tr>\`);
        }
        continue;
      }
      if (inTable) { html.push('</tbody></table>'); inTable = false; }
      if (/^&gt;\\s?/.test(trimmed)) { closeAll(); html.push(\`<p><em>\${inline(trimmed.replace(/^&gt;\\s?/, ''))}</em></p>\`); }
      else if (/^###\\s+/.test(trimmed)) { closeAll(); html.push(\`<h3>\${inline(trimmed.replace(/^###\\s+/, ''))}</h3>\`); }
      else if (/^##\\s+/.test(trimmed)) { closeAll(); html.push(\`<h2>\${inline(trimmed.replace(/^##\\s+/, ''))}</h2>\`); }
      else if (/^#\\s+/.test(trimmed)) { closeAll(); html.push(\`<h1>\${inline(trimmed.replace(/^#\\s+/, ''))}</h1>\`); }
      else if (/^\\s*\\d+\\.\\s+/.test(l)) {
        if (listTag !== 'ol') { closeAll(); listTag = 'ol'; html.push('<ol>'); }
        html.push(\`<li>\${inline(l.replace(/^\\s*\\d+\\.\\s+/, ''))}</li>\`);
      } else if (/^\\s*[-*]\\s+/.test(l)) {
        if (listTag !== 'ul') { closeAll(); listTag = 'ul'; html.push('<ul>'); }
        html.push(\`<li>\${inline(l.replace(/^\\s*[-*]\\s+/, ''))}</li>\`);
      } else if (/^---+$/.test(trimmed)) {
        closeAll(); html.push('<hr />');
      } else if (!trimmed) {
        closeAll();
      } else {
        closeAll();
        html.push(\`<p>\${inline(trimmed)}</p>\`);
      }
    }
    closeAll();
    return html.join('\\n');
  }

  // ── UI Event Bindings ──
  $('fileCodeInput').onchange = e => { handleFiles(e.target.files); e.target.value = ''; };
  const dz = $('dropZone');
  dz.ondragover = e => { e.preventDefault(); dz.classList.add('dragover'); };
  dz.ondragleave = () => dz.classList.remove('dragover');
  dz.ondrop = e => {
    e.preventDefault(); dz.classList.remove('dragover');
    if (e.dataTransfer.files?.length) handleFiles(e.dataTransfer.files);
  };

  $('btnOpenSetup').onclick = () => openSetup(G.screen === 'play' || G.screen === 'results');
  $('btnResumeMatch').onclick = closeSetupAndResume;
  $('btnStartMatch').onclick = startOfflineMatch;
  $('btnPauseToggle').onclick = () => { if (G.screen === 'play') G.paused = !G.paused; };
  $('btnDecToggle').onclick = () => { G.showDecisions = !G.showDecisions; };
  if (typeof setInterval === 'function') setInterval(() => {
    document.querySelectorAll('[data-speed-idx]').forEach(b => b.classList.toggle('active', Number(b.dataset.speedIdx) === (G.speedIdx || 0)));
    $('btnDecToggle').classList.toggle('active', !!G.showDecisions);
    $('btnPauseToggle').classList.toggle('active', !!G.paused);
  }, 200);
  document.querySelectorAll('[data-speed-idx]').forEach(btn => {
    btn.onclick = () => { G.speedIdx = Number(btn.dataset.speedIdx) || 0; };
  });
  document.querySelectorAll('[data-preset]').forEach(btn => {
    btn.onclick = () => applyPreset(btn.dataset.preset);
  });

  document.querySelectorAll('.btn-doc').forEach(btn => {
    btn.onclick = () => {
      const doc = DOCS[btn.dataset.doc];
      if (!doc) return;
      state.currentDocMarkdown = doc.content;
      $('docModalTitle').textContent = doc.title + '（离线完整版）';
      $('docModalBody').innerHTML = renderMarkdownBasic(doc.content);
      $('docModal').classList.remove('hidden');
      syncModalFlag();
    };
  });
  $('btnCopyDoc').onclick = async () => {
    if (!state.currentDocMarkdown) return;
    try {
      await copyText(state.currentDocMarkdown);
      toast('已复制当前文档全文');
    } catch (err) { toast('复制失败，请手动全选复制', true); }
  };
  const closeDoc = () => {
    $('docModal').classList.add('hidden');
    syncModalFlag();
  };
  $('btnCloseDoc').onclick = closeDoc;
  $('docBackdrop').onclick = closeDoc;

  window.addEventListener('keydown', e => {
    if (!window.__OFFLINE_MODAL_OPEN__) return;
    if (e.key === 'Escape') {
      if (!$('docModal').classList.contains('hidden')) {
        e.preventDefault();
        closeDoc();
      } else if (state.pausedByMenu) {
        e.preventDefault();
        closeSetupAndResume();
      }
    }
  });
})();`);
}

function buildHtml() {
  const gameRaw = fs.readFileSync(path.join(REPO_ROOT, 'game.js'), 'utf8');
  const patchedGame = patchGameSource(gameRaw);
  const embeddedAIs = loadEmbeddedAIs();
  const docsJson = loadEmbeddedDocs();
  const appScript = buildOfflineAppScript(docsJson);
  const arenaRenderer = escapeScriptContent(fs.readFileSync(path.join(ARENA_DIR, 'public', 'arena_canvas.js'), 'utf8').replace(/\r\n/g, '\n'));
  const replayExporter = escapeScriptContent(fs.readFileSync(path.join(ARENA_DIR, 'public', 'replay_exporter.js'), 'utf8').replace(/\r\n/g, '\n')).replace(/<!--/g, '<\\!--').replace(/<script/gi, '<\\u0073cript');
const arenaBridge = escapeScriptContent(fs.readFileSync(path.join(__dirname, 'practice_arena_bridge.js'), 'utf8').replace(/\r\n/g, '\n'));

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>LLM Tank Arena · 离线练习与自检器（100% 本地零流量）</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0e0e0f; --rail: #161617; --panel: #1b1b1d; --card: #232325; --chip: #2a2a2d; --chip-h: #323236; --inset: #141415;
      --border: rgba(255, 255, 255, 0.06); --border-strong: rgba(255, 255, 255, 0.1);
      --text: #f2f2f2; --muted: #a1a1a6; --dim: #85858b;
      --accent: #e8f5a3; --ink: #141410; --green: #5ed16a; --orange: #f0a43a; --red: #e5534b; --blue: #4aa8d8;
      --ease: cubic-bezier(0.23, 1, 0.32, 1);
      /* legacy aliases */
      --cyan: var(--blue); --gold: var(--orange); --panel-2: var(--card);
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0; height: 100%; background: var(--bg); color: var(--text);
      font: 14px/1.5 "Inter", -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "PingFang SC", "Noto Sans SC", "Source Han Sans SC", "Microsoft YaHei", sans-serif;
      line-break: strict;
      -webkit-font-smoothing: antialiased;
      overflow: hidden;
    }
    :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    .hidden { display: none !important; }
    .muted { color: var(--muted); }
    .small { font-size: 12px; }
    code { font-family: "SF Mono", ui-monospace, Menlo, Consolas, monospace; font-size: 0.92em; background: var(--chip); padding: 1px 4px; border-radius: 5px; }

    .topbar {
      position: fixed; top: 8px; left: 10px; right: 10px; height: 46px; z-index: 20;
      display: flex; align-items: center; justify-content: space-between; gap: 10px;
      padding: 0 6px 0 16px;
      background: rgba(22, 22, 23, 0.94);
      backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px);
      border: 1px solid var(--border);
      border-radius: 999px;
    }
    .brand { display: flex; align-items: center; gap: 8px; white-space: nowrap; min-width: 0; }
    .brand-dot { width: 9px; height: 9px; border-radius: 50%; background: var(--accent); flex: none; }
    .brand-title { font-weight: 600; font-size: 13.5px; overflow: hidden; text-overflow: ellipsis; }
    .offline-pill {
      font-size: 11px; padding: 3px 8px; border-radius: 999px; font-weight: 600;
      background: rgba(94, 209, 106, 0.14); color: var(--green);
    }
    .nav-group { display: flex; align-items: center; gap: 6px; flex-wrap: nowrap; overflow-x: auto; scrollbar-width: none; min-width: 0; }
    .nav-group::-webkit-scrollbar { display: none; }
    .vsep { width: 1px; height: 18px; background: var(--border-strong); margin: 0 2px; flex: none; }

    button {
      cursor: pointer; border: 0; background: var(--chip); color: var(--text);
      border-radius: 999px; height: 32px; padding: 0 12px; font-size: 12.5px; font-weight: 500; font-family: inherit;
      display: inline-flex; align-items: center; justify-content: center; gap: 6px;
      transition: background-color 150ms ease, color 150ms ease, transform 160ms var(--ease); white-space: nowrap;
    }
    button:active:not(:disabled) { transform: scale(0.97); }
    button:disabled { opacity: 0.4; cursor: not-allowed; }
    @media (hover: hover) and (pointer: fine) { button:hover:not(:disabled) { background: var(--chip-h); } }
    .btn-primary { background: var(--accent); color: var(--ink); font-size: 14px; font-weight: 600; height: 42px; padding: 0 24px; }
    @media (hover: hover) and (pointer: fine) { .btn-primary:hover:not(:disabled) { background: #f1fbbf; } }
    .btn-accent { background: var(--text); color: #111; font-weight: 600; }
    @media (hover: hover) and (pointer: fine) { .btn-accent:hover:not(:disabled) { background: #fff; } }
    .btn-xs { height: 30px; padding: 0 12px; font-size: 12px; }
    .btn-xs.active { background: var(--text); color: #111; font-weight: 600; }
    .btn-xs.danger { background: rgba(229, 83, 75, 0.14); color: #f2938d; }
    .seg-mini { display: inline-flex; gap: 2px; padding: 2px; background: var(--card); border-radius: 999px; flex: none; }
    .seg-mini button { height: 26px; background: transparent; color: var(--muted); padding: 0 10px; }
    .seg-mini button.active { background: var(--text); color: #111; }
    .btn-doc { background: transparent; color: var(--muted); }
    @media (hover: hover) and (pointer: fine) { .btn-doc:hover:not(:disabled) { color: var(--text); background: var(--chip); } }

    canvas#game { display: none; }

    /* match stage: same layout and parts as the live match page */
    #practiceStage {
      position: fixed; top: 64px; left: 10px; right: 10px; bottom: 10px;
      display: grid; grid-template-columns: minmax(0, 1fr) 360px; grid-template-rows: auto minmax(0, 1fr); gap: 12px;
    }
    #practiceStage.is-idle .ps-canvas-card canvas, #practiceStage.is-idle .ps-side { visibility: hidden; }
    .ps-strip {
      grid-column: 1 / -1;
      display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
      padding: 8px 8px 8px 14px; background: var(--panel); border: 1px solid var(--border); border-radius: 999px;
    }
    .ps-meta { display: flex; align-items: center; gap: 14px; font-size: 13px; font-variant-numeric: tabular-nums; }
    .ps-stage-tag { display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 12px; border-radius: 999px; background: rgba(232, 245, 163, 0.14); color: var(--accent); font-size: 12px; font-weight: 600; }
    .ps-stage-tag::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
    #psClock { font-size: 15px; font-weight: 600; }
    .ps-slow { height: 24px; display: inline-flex; align-items: center; padding: 0 8px; border-radius: 999px; background: rgba(240, 164, 58, 0.15); color: var(--orange); font-size: 11.5px; font-weight: 600; }
    .ps-canvas-card {
      position: relative; min-height: 0;
      display: flex; align-items: center; justify-content: center;
      padding: 10px; background: var(--inset); border: 1px solid var(--border); border-radius: 20px;
    }
    #arenaCanvas { display: block; border-radius: 14px; cursor: crosshair; }
    .ps-side { display: flex; flex-direction: column; gap: 12px; min-height: 0; }
    .ps-panel { background: var(--panel); border: 1px solid var(--border); border-radius: 20px; padding: 16px; min-height: 0; display: flex; flex-direction: column; }
    .ps-panel.grow { flex: 1 1 0; }
    .ps-panel:not(.grow) { flex: 0 0 auto; max-height: 42%; }
    .ps-panel h3 { margin: 0; font-size: 15px; font-weight: 600; }
    .ps-panel-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 12px; }
    .tel-list { display: flex; flex-direction: column; gap: 8px; overflow-y: auto; scrollbar-width: thin; min-height: 0; }
    .tel-item { background: var(--card); border-radius: 12px; padding: 10px 12px; font-size: 12px; display: flex; flex-direction: column; gap: 6px; }
    .tel-item.dead { opacity: 0.55; }
    .tel-row, .tel-action-row { display: flex; justify-content: space-between; align-items: center; gap: 6px; }
    .tel-action-row { font-size: 11px; color: var(--muted); }
    .tel-name { display: flex; align-items: center; gap: 8px; font-weight: 600; min-width: 0; font-size: 12.5px; }
    .tel-name-txt { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 140px; }
    .tel-score-line { font-size: 12px; font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; }
    .tel-note { font-size: 11px; color: var(--dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .rank-badge { display: inline-grid; place-items: center; min-width: 22px; height: 20px; padding: 0 4px; font-size: 11px; font-weight: 700; border-radius: 6px; background: var(--chip); color: var(--muted); font-variant-numeric: tabular-nums; }
    .rank-badge.r1, .rank-medal.r1 { background: var(--accent); color: var(--ink); }
    .rank-badge.r2, .rank-medal.r2 { background: #d9d9db; color: #111; }
    .rank-badge.r3, .rank-medal.r3 { background: rgba(240, 164, 58, 0.22); color: var(--orange); }
    .key-pills { display: inline-flex; gap: 3px; }
    .kp { display: inline-grid; place-items: center; width: 17px; height: 16px; border-radius: 4px; font-size: 9px; font-weight: 700; background: var(--panel); color: var(--dim); }
    .kp.on { background: rgba(74, 168, 216, 0.3); color: #d7efff; }
    .kp.fire.on { background: rgba(229, 83, 75, 0.4); color: #ffe1df; }
    .wpn-pill { font-size: 10.5px; font-weight: 600; padding: 2px 8px; border-radius: 999px; background: var(--chip); white-space: nowrap; }
    .kia { color: #ee7a73; font-weight: 600; }
    .danger-track { height: 4px; background: var(--chip); border-radius: 99px; overflow: hidden; }
    .danger-fill { height: 100%; border-radius: 99px; transition: width 0.08s linear; }
    .feed { display: flex; flex-direction: column; gap: 6px; overflow-y: auto; font-size: 12px; max-height: 26vh; scrollbar-width: thin; }
    .kill-row { position: relative; background: var(--card); padding: 8px 10px 8px 14px; border-radius: 10px; line-height: 1.45; }
    .kill-row::before { content: ""; position: absolute; left: 5px; top: 8px; bottom: 8px; width: 3px; border-radius: 3px; background: var(--bar, var(--muted)); }
    .tgl { position: relative; background: transparent; color: var(--muted); padding: 0 48px 0 10px; }
    .tgl::before { content: ""; position: absolute; right: 6px; top: 50%; width: 34px; height: 20px; margin-top: -10px; border-radius: 999px; background: var(--chip); transition: background-color 200ms ease; }
    .tgl::after { content: ""; position: absolute; right: 24px; top: 50%; width: 14px; height: 14px; margin-top: -8px; border-radius: 50%; background: var(--dim); transition: transform 220ms var(--ease), background-color 200ms ease; }
    .tgl.active { background: transparent; color: var(--text); }
    .tgl.active::before { background: rgba(94, 209, 106, 0.22); }
    .tgl.active::after { background: var(--green); transform: translateX(14px); }
    @media (hover: hover) and (pointer: fine) { .tgl:hover:not(:disabled) { background: transparent; color: var(--text); } }
    .ps-banner {
      position: absolute; bottom: 24px; left: 50%; transform: translateX(-50%);
      background: rgba(62, 45, 22, 0.94); color: #f6d7a6; padding: 12px 20px; border-radius: 14px;
      font-weight: 600; font-size: 14px; box-shadow: 0 12px 32px rgba(0, 0, 0, 0.55); pointer-events: none; white-space: nowrap;
    }
    .ps-veil {
      position: absolute; inset: 10px; border-radius: 14px; display: grid; place-items: center;
      background: rgba(14, 14, 15, 0.6); backdrop-filter: blur(2px); -webkit-backdrop-filter: blur(2px);
      font-size: 15px; font-weight: 600; color: var(--text); pointer-events: none;
    }
    .ps-veil > div { text-align: center; }
    .ps-veil small { display: block; margin-top: 6px; font-size: 12px; font-weight: 500; color: var(--muted); text-align: center; }
    .ps-rec-list { display: grid; gap: 6px; margin: 12px 0; max-height: 46vh; overflow-y: auto; }
    .ps-rec-row { display: flex; justify-content: space-between; align-items: center; gap: 10px; padding: 6px 10px; background: var(--chip); border-radius: 8px; font-size: 13px; }
    #psReplayPanel, #psResults { position: fixed; inset: 0; z-index: 14; display: grid; place-items: center; background: rgba(10, 10, 11, 0.72); backdrop-filter: blur(4px); -webkit-backdrop-filter: blur(4px); }
    .ps-results-card { width: min(560px, 92vw); background: var(--panel); border: 1px solid var(--border); border-radius: 24px; padding: 24px; box-shadow: 0 30px 80px rgba(0, 0, 0, 0.55); }
    .ps-results-card h2 { margin: 0 0 4px; font-size: 22px; font-weight: 600; letter-spacing: -0.01em; }
    .ps-results-card table { width: 100%; border-collapse: collapse; margin: 16px 0 16px; font-size: 13px; }
    .ps-results-card th, .ps-results-card td { padding: 10px 8px; border-bottom: 1px solid var(--border); text-align: left; }
    .ps-results-card th { color: var(--dim); font-weight: 500; font-size: 12px; }
    .ps-results-card .num { font-variant-numeric: tabular-nums; }
    .ps-results-card .swatch { display: inline-block; vertical-align: -1px; margin-right: 4px; }
    .rank-medal { display: inline-grid; place-items: center; min-width: 26px; height: 22px; padding: 0 8px; border-radius: 999px; font-weight: 700; font-size: 12px; background: var(--chip); }
    .ps-replay-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin: 4px 0 10px; }
    .ps-replay-row.hidden { display: none; }
    .ps-replay-row select { background: var(--chip); color: var(--text); border: 1px solid var(--border-strong); border-radius: 6px; padding: 5px 8px; font-size: 12px; max-width: 300px; }
    .ps-results-actions { display: flex; gap: 8px; justify-content: flex-end; flex-wrap: wrap; }
    @media (max-width: 960px) {
      #practiceStage { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(320px, 62vh) auto; overflow-y: auto; }
      .ps-side { min-height: auto; }
    }

    #setupOverlay {
      position: fixed; inset: 0; z-index: 15;
      background: rgba(10, 10, 11, 0.82); backdrop-filter: blur(6px); -webkit-backdrop-filter: blur(6px);
      overflow-y: auto; padding: 72px 20px 36px;
      display: flex; align-items: flex-start; justify-content: center;
    }
    .setup-shell {
      width: min(1220px, 100%); background: var(--rail); border: 1px solid var(--border);
      border-radius: 24px; padding: 24px; box-shadow: 0 30px 80px rgba(0, 0, 0, 0.6);
      margin: auto;
    }
    .setup-head {
      display: flex; align-items: flex-end; justify-content: space-between; gap: 14px; flex-wrap: wrap;
      padding-bottom: 20px; margin-bottom: 4px;
    }
    .setup-head h1 { margin: 0 0 6px; font-size: 26px; font-weight: 600; letter-spacing: -0.02em; }
    .head-actions { display: flex; gap: 8px; align-items: center; }
    .setup-grid { display: grid; grid-template-columns: 1fr 1.25fr; gap: 16px; align-items: start; }
    @media (max-width: 960px) { .setup-grid { grid-template-columns: 1fr; } }

    .subcard { background: var(--panel); border: 1px solid var(--border); border-radius: 20px; padding: 20px; }
    .subcard h2 { margin: 0 0 8px; font-size: 16px; font-weight: 600; display: flex; align-items: center; gap: 8px; }
    .step-pill { display: inline-grid; place-items: center; width: 22px; height: 22px; border-radius: 50%; background: var(--accent); color: var(--ink); font-size: 11.5px; font-weight: 700; flex: none; }
    .lede { margin: 0 0 12px; line-height: 1.6; }

    .drop-zone {
      border: 1px dashed rgba(255, 255, 255, 0.16); border-radius: 14px; padding: 16px; text-align: center;
      background: var(--card); margin: 12px 0;
      transition: border-color 150ms ease, background-color 150ms ease;
    }
    .drop-zone.dragover { border-color: var(--accent); background: rgba(232, 245, 163, 0.06); }
    .drop-zone p { margin: 4px 0; }
    .drop-zone input[type="file"] { margin-top: 10px; font-size: 12px; color: var(--muted); max-width: 100%; }
    .drop-zone input[type="file"]::file-selector-button {
      font: inherit; font-weight: 600; border: 0; border-radius: 999px; height: 30px; padding: 0 14px; margin-right: 10px;
      background: var(--text); color: #111; cursor: pointer;
    }

    .preflight-box { border-radius: 12px; padding: 12px 12px; font-size: 12px; margin-bottom: 12px; white-space: pre-wrap; word-break: break-word; line-height: 1.5; }
    .preflight-box.ok { background: rgba(94, 209, 106, 0.12); color: #a9e8b0; }
    .preflight-box.err { background: rgba(229, 83, 75, 0.14); color: #f4aaa5; }

    .list-label { font-size: 12.5px; font-weight: 600; margin: 4px 0 6px; }
    .custom-list { display: flex; flex-direction: column; gap: 8px; margin-top: 8px; }
    .custom-ai-row {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      background: var(--card); border-radius: 12px; padding: 10px 12px; font-size: 12.5px;
    }

    .presets-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-bottom: 14px; }
    .cfg-row { display: flex; align-items: center; gap: 10px; margin: 10px 0; flex-wrap: wrap; }
    .cfg-row > label:first-child { width: 74px; color: var(--muted); font-size: 12.5px; flex: none; }
    .seg { display: inline-flex; gap: 2px; padding: 3px; background: var(--card); border: 1px solid var(--border); border-radius: 999px; flex-wrap: wrap; }
    .seg button { height: 28px; background: transparent; color: var(--muted); padding: 0 12px; font-size: 12px; }
    .seg button.on { background: var(--text); color: #111; font-weight: 600; }
    @media (hover: hover) and (pointer: fine) { .seg button:not(.on):hover:not(:disabled) { background: rgba(255, 255, 255, 0.05); color: var(--text); } }

    select {
      appearance: none; height: 34px;
      background: var(--card) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%239a9a9e' stroke-width='2' stroke-linecap='round'%3E%3Cpath d='M6 9l6 6 6-6'/%3E%3C/svg%3E") no-repeat right 10px center / 13px;
      border: 1px solid var(--border); color: var(--text);
      border-radius: 10px; padding: 0 30px 0 12px; font-size: 12.5px; font-family: inherit;
    }
    .side-box { border-radius: 14px; padding: 14px; margin: 12px 0; background: var(--card); }
    .side-box h3 { margin: 0 0 10px; font-size: 13px; font-weight: 600; color: var(--text); }
    .side-box select { background-color: var(--panel); }
    .seats-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 8px; }
    .seat-item { display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; }
    .seat-item select { flex: 1; min-width: 0; }
    .swatch { width: 10px; height: 10px; border-radius: 3px; flex: none; }

    .start-bar { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-top: 16px; padding-top: 14px; border-top: 1px solid var(--border); }

    .modal { position: fixed; inset: 0; z-index: 60; display: flex; align-items: center; justify-content: center; padding: 20px; }
    .modal-backdrop { position: absolute; inset: 0; background: rgba(8, 8, 9, 0.66); backdrop-filter: blur(4px); }
    .modal-card {
      position: relative; z-index: 2; width: min(920px, 95vw); max-height: 88vh;
      background: var(--panel); border: 1px solid var(--border); border-radius: 20px; padding: 20px;
      display: flex; flex-direction: column; box-shadow: 0 30px 80px rgba(0, 0, 0, 0.55);
    }
    .modal-head { display: flex; justify-content: space-between; align-items: center; gap: 10px; border-bottom: 1px solid var(--border); padding-bottom: 14px; margin-bottom: 14px; }
    .modal-head h3 { margin: 0; font-size: 16px; font-weight: 600; }
    .doc-body { overflow-y: auto; font-size: 14px; line-height: 1.7; color: #cfcfd2; padding-right: 8px; scrollbar-width: thin; }
    .doc-body h1, .doc-body h2, .doc-body h3 { color: var(--text); margin-top: 24px; }
    .doc-body code { background: var(--chip); padding: 1px 6px; border-radius: 5px; font-size: 12.5px; }
    .doc-body pre { background: var(--inset); border: 1px solid var(--border); padding: 14px; border-radius: 12px; overflow-x: auto; }
    .doc-body pre code { background: transparent; padding: 0; }
    .doc-body table { width: 100%; border-collapse: collapse; margin: 12px 0; }
    .doc-body th, .doc-body td { border: 1px solid var(--border-strong); padding: 8px 10px; font-size: 13px; }
    .doc-body th { background: var(--card); }
    .doc-body blockquote { margin: 12px 0; padding: 10px 14px; background: rgba(240, 164, 58, 0.1); border-left: 3px solid var(--orange); border-radius: 10px; }
    .doc-body a { color: var(--accent); }

    .toast {
      position: fixed; bottom: 20px; right: 22px; z-index: 80;
      display: flex; align-items: center; gap: 10px; max-width: min(440px, calc(100vw - 44px));
      background: var(--card); border: 1px solid var(--border-strong); color: var(--text);
      padding: 12px 16px; border-radius: 14px; font-size: 13px; box-shadow: 0 16px 40px rgba(0, 0, 0, 0.5);
    }
    .toast::before { content: ""; width: 8px; height: 8px; flex: none; border-radius: 50%; background: var(--green); }
    .toast.is-err::before { background: var(--red); }
    .attribution-footer { margin-top: 16px; padding-top: 14px; border-top: 1px solid var(--border); font-size: 11.5px; color: var(--dim); line-height: 1.7; }
    .attribution-footer a { color: var(--muted); text-decoration: none; }
    @media (hover: hover) and (pointer: fine) { .attribution-footer a:hover { color: var(--accent); text-decoration: underline; } }
    @media (max-width: 760px) {
      .brand-title, .offline-pill { display: none; }
      .setup-shell { padding: 16px; border-radius: 20px; }
      .setup-head h1 { font-size: 20px; }
      #setupOverlay { padding: 66px 10px 24px; }
    }
    @media (prefers-reduced-motion: reduce) { *, *::before, *::after { transition-duration: 0.01ms !important; } }
  </style>
</head>
<body>
  <header class="topbar">
    <div class="brand">
      <span class="brand-dot"></span>
      <span class="brand-title">AI 对抗竞技场 · 离线练习与自检器</span>
      <span class="offline-pill">本地运行，零流量</span>
    </div>
    <div class="nav-group">
      <button id="btnOpenSetup" class="btn-accent btn-xs" type="button">配置与自检 (Esc)</button>
      <button id="btnPauseToggle" class="btn-xs" type="button">暂停</button>
      <button id="btnReplayMenu" class="btn-xs" type="button">保存回放</button>
      <button id="btnDecToggle" class="btn-xs" type="button">AI 决策 (V)</button>
      <button id="btnXRayToggle" class="btn-xs tgl" type="button">弹道透视</button>
      <div class="seg-mini" role="group" aria-label="播放速度">
        <button class="btn-xs" type="button" data-speed-idx="0">1×</button>
        <button class="btn-xs" type="button" data-speed-idx="5">0.5×</button>
        <button class="btn-xs" type="button" data-speed-idx="6">0.25×</button>
      </div>
      <span class="vsep" aria-hidden="true"></span>
      <button class="btn-doc btn-xs" type="button" data-doc="starter-prompt">初始提示词</button>
      <button class="btn-doc btn-xs" type="button" data-doc="rules">赛程与规则</button>
      <button class="btn-doc btn-xs" type="button" data-doc="code-spec">AI 代码规范</button>
      <button class="btn-doc btn-xs" type="button" data-doc="guide">参赛手册</button>
    </div>
  </header>

  <canvas id="game" width="1100" height="835"></canvas>

  <main id="practiceStage" class="is-idle">
    <div class="ps-strip">
      <div class="ps-meta">
        <span id="psStage" class="ps-stage-tag">练习赛</span>
        <span id="psClock">0:00.0</span>
        <span id="psMeta" class="muted small"></span>
        <span id="psSlow" class="ps-slow hidden"></span>
      </div>
      <span class="muted small">Esc 回到配置 · Shift+P 暂停 · [ / ] 慢放 · V 决策面板</span>
    </div>
    <div class="ps-canvas-card">
      <canvas id="arenaCanvas" data-fit="parent" width="900" height="760"></canvas>
      <div id="psBanner" class="ps-banner hidden"></div>
      <div id="psPause" class="ps-veil hidden"><div>已暂停<small>Shift+P 或顶部「暂停」继续</small></div></div>
    </div>
    <aside class="ps-side">
      <section class="ps-panel grow">
        <div class="ps-panel-head"><h3>实时排行</h3><span class="muted small">胜局 · 击杀</span></div>
        <div id="psTelList" class="tel-list"></div>
      </section>
      <section class="ps-panel">
        <div class="ps-panel-head"><h3>战况播报</h3></div>
        <div id="psFeed" class="feed"></div>
      </section>
    </aside>
  </main>

  <div id="psReplayPanel" class="hidden">
    <div class="ps-results-card">
      <h2>保存回放视频（带声音）</h2>
      <div class="muted small">打开此面板时比赛会自动暂停；导出需实时播放一遍，请勿切换标签页。</div>
      <div id="psReplayList" class="ps-rec-list"></div>
      <div class="ps-replay-row"><span id="psReplayPanelMsg" class="muted small"></span></div>
      <div class="ps-results-actions">
        <button id="btnCancelExport" class="btn-xs hidden" type="button">取消导出</button>
        <button id="btnCloseReplayPanel" class="btn-primary" type="button">关闭并继续</button>
      </div>
    </div>
  </div>

  <div id="psResults" class="hidden">
    <div class="ps-results-card">
      <h2 id="psResultsTitle">比赛结束</h2>
      <div id="psResultsSub" class="muted small"></div>
      <table>
        <thead><tr><th>名次</th><th>坦克</th><th>胜局</th><th>击杀</th><th>阵亡</th></tr></thead>
        <tbody id="psResultsBody"></tbody>
      </table>
      <div id="psReplayRow" class="ps-replay-row hidden">
        <select id="psReplaySel"></select>
        <button id="btnSaveReplay" class="btn-xs" type="button">保存回放视频</button>
        <span id="psReplayMsg" class="muted small"></span>
      </div>
      <div class="ps-results-actions">
        <button id="btnBackSetup" class="btn-xs" type="button">返回配置 (Esc)</button>
        <button id="btnRematch" class="btn-primary" type="button">再来一场 (Enter)</button>
      </div>
    </div>
  </div>

  <div id="setupOverlay">
    <div class="setup-shell">
      <div class="setup-head">
        <div>
          <h1>离线练习场</h1>
          <div class="muted small">内置原作者 11 个 AI（含最新 Fable v2）· 战中按 <code>Esc</code> 回到此处 · <code>Shift+P</code> 暂停 · <code>[</code>/<code>]</code> 慢放 · <code>V</code> 开关 AI 决策面板</div>
        </div>
        <div class="head-actions">
          <button id="btnResumeMatch" class="btn-xs hidden" type="button">继续当前对局</button>
          <button id="btnStartMatch" class="btn-primary" type="button">开始离线对战</button>
        </div>
      </div>

      <div class="setup-grid">
        <section class="subcard">
          <h2><span class="step-pill">1</span>上传本地算法，3 秒迷宫自检</h2>
          <p class="muted small lede">完全对照正式比赛沙盒规则本地体检（512KB / 禁用联网与模块导入 / 带内墙迷宫 120 帧均帧 ≤ 8ms、稳态 ≤ 50ms / 13×11 大地图试跑）。通过后自动注册为独立定制 AI，<strong>绝不覆盖原作者 AI</strong>。</p>
          <div id="dropZone" class="drop-zone">
            <p><strong>拖拽或选择你的坦克脚本（.js）</strong></p>
            <p class="muted small">支持 TT.registerAI / module.exports / export default / act(obs, state) · 可多次上传对比</p>
            <input id="fileCodeInput" type="file" accept=".js,.mjs,.txt" multiple />
          </div>
          <div id="preflightResult" class="preflight-box hidden"></div>
          <div>
            <div class="list-label">已载入的本地自测 AI</div>
            <div id="customAiList" class="custom-list"></div>
          </div>
        </section>

        <section class="subcard">
          <h2><span class="step-pill">2</span>对战编队</h2>
          <div class="presets-row">
            <span class="muted small">快捷开局：</span>
            <button type="button" class="btn-xs" data-preset="duel_fable">1v1 天梯道具 (7×7 vs Fable v2)</button>
            <button type="button" class="btn-xs" data-preset="duel_fable_pure">1v1 天梯无道具 (7×7 纯主炮)</button>
            <button type="button" class="btn-xs" data-preset="quad">4 人道具混战</button>
            <button type="button" class="btn-xs" data-preset="quad_pure">4 人无道具混战</button>
            <button type="button" class="btn-xs" data-preset="allstar9">9 人全明星 (11×9)</button>
          </div>

          <div class="cfg-row"><label>模式</label>
            <div class="seg" id="segMode"><button type="button" data-v="ffa">正常混战</button><button type="button" data-v="vs">1 打多</button></div>
          </div>
          <div class="cfg-row" id="rowFfaCount"><label>人数</label><div class="seg" id="segFfaN"></div></div>
          <div class="cfg-row" id="rowVsCount"><label>对阵</label><div class="seg" id="segVsN"></div></div>

          <div class="side-box hidden" id="loneSideBox">
            <h3>单独一方（1 号位）</h3>
            <div class="cfg-row" style="margin:6px 0"><label>驾驶员</label><select id="selLone" style="flex:1;min-width:180px"></select></div>
            <div class="cfg-row" style="margin:6px 0"><label>命数</label><div class="seg" id="segLives"></div></div>
          </div>

          <div class="side-box">
            <h3 id="manyTitle">参战席位配置</h3>
            <div class="seats-grid" id="seatsGrid"></div>
            <p class="hint small muted" id="manyHint" style="margin:8px 0 0"></p>
          </div>

          <div class="cfg-row" id="rowInput"><label>人的操作</label>
            <div class="seg" id="segInput"><button type="button" data-v="arrows">方向键 / WASD</button><button type="button" data-v="mouse">鼠标</button></div>
          </div>
          <div class="cfg-row"><label>地图</label>
            <div class="seg" id="segMap"><button type="button" data-v="5x5">缩圈 5×5</button><button type="button" data-v="7x7">天梯 7×7</button><button type="button" data-v="9x9">经典 9×9</button><button type="button" data-v="9x5">宽屏 9×5</button><button type="button" data-v="11x9">7–9人 11×9</button><button type="button" data-v="13x11">10+人 13×11</button></div>
          </div>
          <div class="cfg-row"><label>道具</label>
            <div class="seg" id="segPowerups"><button type="button" data-v="on">开</button><button type="button" data-v="off">关</button></div>
            <label style="width:auto;margin-left:8px;color:var(--muted);font-size:13px">决策可视</label>
            <div class="seg" id="segDecisions"><button type="button" data-v="on">开</button><button type="button" data-v="off">关</button></div>
          </div>
          <div class="cfg-row"><label>局数</label>
            <div class="seg" id="segRounds"><button type="button" data-v="5">5</button><button type="button" data-v="10">10</button><button type="button" data-v="20">20</button><button type="button" data-v="0">不限</button></div>
          </div>

          <div class="start-bar">
            <span class="muted small">提示：所有文档、体检与对战 100% 在本机浏览器执行，不联网、不耗费公网服务器一分钱流量。</span>
          </div>
        </section>
      </div>

      <footer class="attribution-footer">
        <span>Original Project: LLM Tank Arena</span> ·
        <span>Original Author: ch126</span> ·
        <span>Douyin: 20989472016</span> ·
        <a href="https://github.com/ch126/llm-tank-arena" target="_blank" rel="noopener noreferrer">Source: https://github.com/ch126/llm-tank-arena</a> ·
        <span>GPL-3.0 (Section 7(b))</span>
      </footer>
    </div>
  </div>

  <div id="docModal" class="modal hidden">
    <div id="docBackdrop" class="modal-backdrop"></div>
    <div class="modal-card">
      <div class="modal-head">
        <h3 id="docModalTitle">文档</h3>
        <div class="head-actions">
          <button id="btnCopyDoc" class="btn-accent btn-xs">一键复制全文</button>
          <button id="btnCloseDoc" class="btn-xs">关闭</button>
        </div>
      </div>
      <div id="docModalBody" class="doc-body"></div>
    </div>
  </div>

  <div id="toast" class="toast hidden" role="status" aria-live="polite"></div>

  <script>
${patchedGame}
  </script>
  <script>
${embeddedAIs}
  </script>
  <script>
${arenaRenderer}
${replayExporter}
${appScript}
${arenaBridge}
  </script>
</body>
</html>
`;
}

fs.mkdirSync(OUT_DIR, { recursive: true });
const html = buildHtml();
fs.writeFileSync(OUT_FILE, html, 'utf8');
console.log(`Built standalone offline practice HTML: ${OUT_FILE} (${(Buffer.byteLength(html, 'utf8') / 1024).toFixed(1)} KB)`);
