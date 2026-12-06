'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { createSandboxedAI } = require('./ai_sandbox');
const { computeGameScores } = require('./scoring');

const HAS_DONT_CONTEXTIFY = Boolean(vm.constants && vm.constants.DONT_CONTEXTIFY);

const GAME_JS_PATH = [
  path.join(__dirname, '..', 'game.js'),
  path.join(__dirname, '..', '..', 'game.js'),
].find(p => fs.existsSync(p));
if (!GAME_JS_PATH) {
  throw new Error('Cannot locate game.js in ../game.js or ../../game.js');
}
const BASE_GAME_SOURCE = fs.readFileSync(GAME_JS_PATH, 'utf8');

const DEG = Math.PI / 180;
const TANK_HW = 12.0;
const TANK_HH = 9.7;
const MAX_GAME_SEC = 120.0;
const SIM_DT = 1 / 60;
const r1 = v => Math.round(v * 10) / 10;

const WEAPON_ZH = {
  Default: '普通炮弹',
  Laser: '激光瞄准',
  FragBomb: '破片弹',
  GatlingGun: '加特林机枪',
  HomingMissile: '追踪导弹',
  DeathRay: '死亡射线',
  Mines: '地雷',
  RCMissile: '遥控导弹',
  WallBreaker: '破墙弹',
  Tribullet: '三连发散弹',
};

function dirAscii(angleDeg) {
  const a = ((angleDeg % 360) + 360) % 360;
  if (a >= 315 || a < 45) return '>';
  if (a >= 45 && a < 135) return 'v';
  if (a >= 135 && a < 225) return '<';
  return '^';
}

function dirTextZh(angleDeg) {
  const a = ((angleDeg % 360) + 360) % 360;
  const dirs = ['正右', '右下', '正下', '左下', '正左', '左上', '正上', '右上'];
  const idx = Math.round(a / 45) % 8;
  return `${dirs[idx]}${Math.round(a)}°`;
}

function cellCoordOf(TT, x, y, cols, rows) {
  const ox = TT.INNER.x0 + 1;
  const oy = TT.INNER.y0 + 1;
  const tile = TT.TILE || 72;
  const c = Math.max(0, Math.min(cols - 1, Math.floor((x - ox) / tile)));
  const r = Math.max(0, Math.min(rows - 1, Math.floor((y - oy) / tile)));
  return { c, r, label: `${String.fromCharCode(65 + c)}${r + 1}` };
}

function renderAsciiMazeSnapshot(TT, R, cols, rows, slotToSeat) {
  const g = R.maze?.g;
  if (!g) return '';
  const grid = Array.from({ length: rows }, () => Array.from({ length: cols }, () => '   '));

  for (const b of R.bullets || []) {
    if (b.dead) continue;
    const { c, r } = cellCoordOf(TT, b.x, b.y, cols, rows);
    if (grid[r][c] === '   ') grid[r][c] = ' . ';
  }
  for (const m of R.mines || []) {
    if (m.dead) continue;
    const { c, r } = cellCoordOf(TT, m.x, m.y, cols, rows);
    grid[r][c] = m.armed ? ' x ' : ' o ';
  }
  for (const p of R.powerups || []) {
    if (p.dead) continue;
    const { c, r } = cellCoordOf(TT, p.x, p.y, cols, rows);
    grid[r][c] = ' * ';
  }
  for (const m of R.missiles || []) {
    if (m.dead) continue;
    const { c, r } = cellCoordOf(TT, m.x, m.y, cols, rows);
    grid[r][c] = `M${dirAscii(m.a)} `;
  }
  for (const t of R.tanks || []) {
    if (!t.alive) continue;
    const { c, r } = cellCoordOf(TT, t.x, t.y, cols, rows);
    const sId = slotToSeat.get(t.id) || t.id;
    const tag = `${sId}${dirAscii(t.a)}`;
    grid[r][c] = tag.length === 2 ? `${tag} ` : tag.slice(0, 3);
  }

  const lines = [];
  const colHdr = '   ' + Array.from({ length: cols }, (_, c) => ` ${String.fromCharCode(65 + c)}  `).join('');
  lines.push(colHdr.trimEnd());
  for (let r = 0; r < rows; r++) {
    let topLine = '  +';
    let midLine = `${String(r + 1).padStart(2, ' ')}`;
    for (let c = 0; c < cols; c++) {
      const hasTop = g[c]?.[r]?.has('R');
      topLine += (hasTop ? '---' : '   ') + '+';
      const hasLeft = g[c]?.[r]?.has('D');
      midLine += (hasLeft ? '|' : ' ') + grid[r][c];
    }
    const hasRight = g[cols]?.[r]?.has('D');
    midLine += hasRight ? '|' : ' ';
    lines.push(topLine);
    lines.push(midLine);
  }
  let botLine = '  +';
  for (let c = 0; c < cols; c++) {
    const hasBot = g[c]?.[rows]?.has('R');
    botLine += (hasBot ? '---' : '   ') + '+';
  }
  lines.push(botLine);
  return lines.join('\n');
}

function formatFactTimelineMarkdown(games, participants = []) {
  const nameBySeat = new Map((participants || []).map(p => [p.seatId, p.displayName || p.tankName || `Seat-${p.seatId}`]));
  const lines = ['# 客观时间线战报', ''];
  for (const g of games || []) {
    lines.push(`## 第 ${g.gameNo} 局（Seed ${g.seed}）`);
    const facts = [...(g.factTimeline || [])].sort((a, b) => a.t - b.t || a.tick - b.tick);
    if (facts.length === 0) {
      lines.push('- 本局无道具拾取或击杀记录');
    } else {
      for (const f of facts) {
        const tStr = `\`t=${Number(f.t).toFixed(2)}s\``;
        const loc = f.cell ? `（坐标 ${f.cell}）` : '';
        if (f.type === 'pickup') {
          const pName = f.tankName || nameBySeat.get(f.seatId) || `Seat-${f.seatId}`;
          lines.push(`- ${tStr} **${pName}** 拾取了道具 **${f.weaponZh} (${f.weapon})**${loc}`);
        } else if (f.type === 'kill') {
          const vName = f.victimName || nameBySeat.get(f.victimSeatId) || `Seat-${f.victimSeatId}`;
          const kName = f.killerName || nameBySeat.get(f.killerSeatId) || (f.killerSeatId ? `Seat-${f.killerSeatId}` : '');
          if (f.self || !kName || f.killerSeatId === f.victimSeatId) {
            lines.push(`- ${tStr} **${vName}** ${f.detailHow || f.how}${loc}`);
          } else {
            lines.push(`- ${tStr} **${kName}** 使用 **${f.detailHow || f.how}** 击杀了 **${vName}**${loc}`);
          }
        }
      }
    }
    lines.push('');
  }
  return lines.join('\n');
}

const MAP_PRESETS = {
  '5x5': { cols: 5, rows: 5, label: '微型 5×5（高爆发）' },
  '7x7': { cols: 7, rows: 7, label: '紧凑 7×7（快节奏）' },
  '9x5': { cols: 9, rows: 5, label: '宽屏 9×5' },
  '9x9': { cols: 9, rows: 9, label: '经典 9×9' },
  '11x9': { cols: 11, rows: 9, label: '中型 11×9' },
  '13x11': { cols: 13, rows: 11, label: '大型 13×11' },
};

function chooseBoardSize(playerCount) {
  if (playerCount <= 6) return { cols: 9, rows: 9 };
  if (playerCount <= 9) return { cols: 11, rows: 9 };
  if (playerCount <= 16) return { cols: 13, rows: 11 };
  return {
    cols: Math.ceil(Math.sqrt(playerCount * 12)),
    rows: Math.ceil(Math.sqrt(playerCount * 9)),
  };
}

function resolveBoardSize(playerCount, mapSize = 'auto') {
  const preset = mapSize && MAP_PRESETS[mapSize];
  if (preset && preset.cols * preset.rows >= playerCount) {
    return { cols: preset.cols, rows: preset.rows };
  }
  return chooseBoardSize(playerCount);
}

function chooseOvertimeBoardSize(survivorCount) {
  if (survivorCount <= 3) return { cols: 5, rows: 5 };
  if (survivorCount <= 6) return { cols: 6, rows: 5 };
  if (survivorCount <= 9) return { cols: 7, rows: 6 };
  return { cols: 8, rows: 6 };
}

function generateDynamicColors(count) {
  // High-contrast esports palette with maximum perceptual hue separation on black-gold cyber canvas
  const base = {
    1: [98, 24, 34],  // 绯红Crimson #fa3d57
    2: [20, 62, 100], // 电蓝Electric Blue #339eff
    3: [12, 92, 52],  // 翠绿Emerald #1feb85
    4: [100, 76, 12], // 鎏金Gold #ffc21f
    5: [72, 34, 100], // 霓虹紫Violet #b857ff
    6: [8, 90, 96],   // 冰青Cyan #14e6f5
    7: [100, 48, 14], // 炽橙Orange #ff7a24
    8: [100, 32, 78], // 洋红Magenta #ff52c7
    9: [92, 94, 98],  // 钛白Titanium #ebeffa
    10: [78, 96, 18], // 酸柠Lime #c7f52e
  };
  const colors = {};
  for (let i = 1; i <= count; i++) {
    if (base[i]) {
      colors[i] = [...base[i]];
    } else {
      // Golden-angle HSL offset away from base hues for 11+ player rooms
      const hue = (18 + (i - 11) * 137.508) % 360;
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
      colors[i] = [
        Math.round((r + m) * 100),
        Math.round((g + m) * 100),
        Math.round((b + m) * 100),
      ];
    }
  }
  return colors;
}

function encodeKeys(cur) {
  if (!cur) return 0;
  return (cur.up ? 1 : 0) | (cur.down ? 2 : 0) | (cur.left ? 4 : 0) | (cur.right ? 8 : 0) | (cur.fire ? 16 : 0);
}

function mulberry32(a) {
  return function () {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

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

function computeDangerIndex(tank, bullets, time) {
  let minPx = 999;
  let threats130 = 0;
  let closingThreat = false;
  for (const b of bullets) {
    if (b.dead) continue;
    const age = time - b.born;
    const isThreat = b.owner !== tank.id || ((b.bounces || 0) >= 1 && age > 0.35);
    if (!isThreat) continue;
    const dx = tank.x - b.x, dy = tank.y - b.y;
    const dCenter = Math.hypot(dx, dy);
    if (dCenter <= 130) {
      threats130++;
      if (dx * b.vx + dy * b.vy > 0) closingThreat = true;
    }
    const clearance = pointToTankDist(b.x, b.y, tank) - b.r;
    if (clearance < minPx) minPx = clearance;
  }
  let score = 0;
  if (minPx < 2.5) score += 55;
  else if (minPx < 6.0) score += 40;
  else if (minPx < 14.0) score += 24;
  else if (minPx < 28.0) score += 12;
  score += Math.min(45, threats130 * 5);
  if (closingThreat) score += 15;
  return {
    danger: Math.min(100, score),
    minPx: minPx < 900 ? r1(Math.max(0, minPx)) : 99,
    rawMinPx: minPx,
    threats130,
  };
}

function buildPatchedEngineSource(playerCount, cols, rows, opts = {}) {
  const nMax = Math.max(9, playerCount);
  const colors = generateDynamicColors(nMax);
  const slotsArr = Array.from({ length: nMax }, (_, i) => i + 1);
  const dynPN = Math.ceil((Math.max(cols, rows) + 2) * 72 / 15);

  let src = BASE_GAME_SOURCE;
  src = src.replace(
    /function applyLayout\(wide\) \{[\s\S]*?\n\}/,
    `let CUSTOM_BOARD = { cols: ${cols}, rows: ${rows} };
function setBoardSize(c, r) {
  CUSTOM_BOARD = { cols: c, rows: r };
  COLS = c; ROWS = r;
  INNER = { x0: BX + TILE / 2 - 1, y0: BY + TILE / 2 - 1, x1: BX + TILE / 2 + COLS * TILE + 1, y1: BY + TILE / 2 + ROWS * TILE + 1 };
  BOARD_W = INNER.x1 - INNER.x0; BOARD_H = INNER.y1 - INNER.y0;
}
function applyLayout(wide) {
  const name = wide ? 'wide' : 'classic';
  LAYOUT = name;
  COLS = CUSTOM_BOARD ? CUSTOM_BOARD.cols : 9;
  ROWS = CUSTOM_BOARD ? CUSTOM_BOARD.rows : (wide ? 5 : 9);
  INNER = { x0: BX + TILE / 2 - 1, y0: BY + TILE / 2 - 1, x1: BX + TILE / 2 + COLS * TILE + 1, y1: BY + TILE / 2 + ROWS * TILE + 1 };
  BOARD_W = INNER.x1 - INNER.x0; BOARD_H = INNER.y1 - INNER.y0;
  PLAY_OX = 20 + WIDE_PAD - INNER.x0; PLAY_OY = 46 + WIDE_PAD - INNER.y0;
  PANEL_X = 20 + BOARD_W + 2 * WIDE_PAD + 16;
  CANVAS_W = PANEL_X + 327 + 20;
  TOT_Y = 46 + BOARD_H + 2 * WIDE_PAD + 8;
  VH = TOT_Y + 56;
  MENU_S = Math.min(1, CANVAS_W / W, VH / H);
  MENU_OX = (CANVAS_W - W * MENU_S) / 2; MENU_OY = (VH - H * MENU_S) / 2;
}`
  );
  src = src.replace(
    /const COLORS = \{[^\n]+\};/,
    `const COLORS = ${JSON.stringify(colors)};`
  );
  src = src.replace(
    /const MAX_PLAYERS = 9;\s*\r?\nconst SLOTS = \[1, 2, 3, 4, 5, 6, 7, 8, 9\];/,
    `const MAX_PLAYERS = ${nMax};\nconst SLOTS = ${JSON.stringify(slotsArr)};`
  );
  src = src.replace(
    /const PCELL = 15, PN = Math\.ceil\(10 \* TILE \/ PCELL\);/,
    `const PCELL = 15, PN = ${dynPN};`
  );
  if (opts.overtime) {
    src = src.replace(
      /const share = 0\.03 \+ rnd\(\) \* 0\.08, inner = \[\];/,
      'const share = 0.35 + rnd() * 0.15, inner = [];'
    );
    src = src.replace(
      /if \(R\.powerupT >= 12\) \{ R\.powerupT -= 12; if \(R\.powerups\.length <= 2\) spawnPowerup\(\); \}/,
      'if (R.powerupT >= 4) { R.powerupT -= 4; if (R.powerups.length <= 4) spawnPowerup(); }'
    );
  }
  src = src.replace(
    /get MAX_PLAYERS\(\) \{ return MAX_PLAYERS; \},/,
    `setBoardSize,\n  get MAX_PLAYERS() { return MAX_PLAYERS; },`
  );
  // Inject passive kill/frag provenance metadata without altering RNG or ally/kill rules
  src = src.replace(
    /let killBounces = 0;\r?\nconst CAUSE_ZH = \{[^}]+\};\r?\nfunction feedKill\(t, ownerId, cause\) \{[\s\S]*?\r?\n\}/,
    `let killBounces = 0;
let killRealOwner = 0;
let killFragSource = '';
let _fragMeta = null;
const CAUSE_ZH = { frag: '破片', homing: '追踪导弹', rc: '遥控导弹', ray: '死亡射线', turret: '炮口顶墙' };
function feedKill(t, ownerId, cause) {
  if (!R.feed) R.feed = [];
  const bullet = cause.startsWith('bullet');
  const how = bullet ? (killBounces ? \`反弹 \${killBounces} 次\` : '直射') : (CAUSE_ZH[cause] || cause);
  let detailHow = how;
  if (bullet) {
    const bKind = cause.slice(7);
    const wpnName = bKind === 'small' ? '加特林机枪' : bKind === 'large' ? '破片弹本体' : '普通炮弹';
    detailHow = killBounces ? \`\${wpnName}（反弹 \${killBounces} 次）\` : \`\${wpnName}（直射）\`;
  } else if (cause === 'frag' && killFragSource) {
    detailHow = killFragSource;
  }
  const realK = killRealOwner || ownerId || 0;
  const realSelf = realK === t.id;
  const e = {
    t: R.time,
    victim: t.id,
    killer: ownerId && ownerId !== t.id ? ownerId : 0,
    realKiller: realK && realK !== t.id ? realK : 0,
    how,
    detailHow,
    bounces: bullet ? killBounces : 0,
    rawCause: cause,
    self: ownerId === t.id,
    realSelf,
  };
  if (e.self) e.how = cause === 'turret' ? '开火时炮口在墙里' : bullet ? \`被自己的子弹打死\${killBounces ? \`（反弹 \${killBounces} 次）\` : ''}\` : \`被自己的\${how}炸死\`;
  if (e.realSelf) e.detailHow = cause === 'turret' ? '开火时炮口在墙里' : bullet ? \`被自己的\${cause === 'bullet:small' ? '加特林子弹' : '子弹'}打死\${killBounces ? \`（反弹 \${killBounces} 次）\` : ''}\` : \`被自己的\${detailHow}炸死\`;
  R.feed.push(e);
  G.feedLog = (G.feedLog || []).concat(e).slice(-40);
}`
  );
  src = src.replace(
    /function detonate\(b\) \{[\s\S]*?\r?\n\}\r?\nfunction burst\(x, y, n, owner, jitter\) \{[\s\S]*?\r?\n\}/,
    `function detonate(b) {
  b.dead = true;
  play('boom');
  R.shake = 4; R.shakeT = 0.4;
  _fragMeta = { realOwner: b.owner, fragSource: '破片弹爆炸破片' };
  burst(b.x, b.y, Math.floor(rand(25, 31)), G.teams ? b.owner : 0, 0);
  _fragMeta = null;
  const t = tankById(b.owner);
  if (t && t.anim === 'FragBomb') setWeapon(t, 'Default');
}
function burst(x, y, n, owner, jitter) {
  for (let i = 0; i < n; i++) {
    R.frags.push({ x: x + rand(-jitter, jitter), y: y + rand(-jitter, jitter), a: rand(0, 360), speed: 200,
      acc: rand(-70, -50), owner, realOwner: _fragMeta ? _fragMeta.realOwner : owner, fragSource: _fragMeta ? _fragMeta.fragSource : '破片',
      alpha: 1, fading: false, kill: true });
  }
}`
  );
  src = src.replace(
    /later\(0\.35, \(\) => \{ mine\.dead = true; play\('boom'\); R\.shake = 4; R\.shakeT = 0\.4; burst\(mine\.x, mine\.y, Math\.floor\(rand\(30, 36\)\), mine\.owner, 5\); \}\);/,
    `later(0.35, () => { mine.dead = true; play('boom'); R.shake = 4; R.shakeT = 0.4; _fragMeta = { realOwner: mine.owner, fragSource: '地雷破片' }; burst(mine.x, mine.y, Math.floor(rand(30, 36)), mine.owner, 5); _fragMeta = null; });`
  );
  src = src.replace(
    /if \(f\.kill\) for \(const t of R\.tanks\) if \(t\.alive && !ally\(f\.owner, t\.id\) && circleVsOBB\(f\.x, f\.y, 2\.5, tankOBB\(t\)\)\) \{ killTank\(t, f\.owner, 'frag'\); f\.dead = true; break; \}/,
    `if (f.kill) for (const t of R.tanks) if (t.alive && !ally(f.owner, t.id) && circleVsOBB(f.x, f.y, 2.5, tankOBB(t))) { killRealOwner = f.realOwner || f.owner; killFragSource = f.fragSource || ''; killTank(t, f.owner, 'frag'); killRealOwner = 0; killFragSource = ''; f.dead = true; break; }`
  );
  return src;
}

function createIsolatedEngine(playerCount, cols, rows, seed, opts = {}) {
  const fakeCtx = new Proxy(
    {},
    {
      get: (t, k) => (k in t ? t[k] : () => {}),
      set: (t, k, v) => { t[k] = v; return true; },
    }
  );
  const patchedSource = buildPatchedEngineSource(playerCount, cols, rows, opts);
  const rng = mulberry32(seed);

  let TT;
  if (HAS_DONT_CONTEXTIFY) {
    const ctx = vm.createContext(vm.constants.DONT_CONTEXTIFY, { name: `sim_engine_${seed}` });
    const setupEngine = vm.runInContext(
      `(function (rng, fakeCtx, hostConsole, hostPerfNow, hostURLSearchParams) {
        Math.random = rng;
        globalThis.console = hostConsole;
        globalThis.performance = { now: hostPerfNow };
        globalThis.document = { createElement: () => ({ getContext: () => fakeCtx, width: 0, height: 0 }) };
        globalThis.location = { search: '' };
        globalThis.URLSearchParams = hostURLSearchParams;
        globalThis.module = { exports: {} };
        globalThis.exports = globalThis.module.exports;
        globalThis.global = globalThis;
        return () => globalThis.module.exports;
      })`,
      ctx
    );
    const getExports = setupEngine(rng, fakeCtx, console, () => performance.now(), URLSearchParams);
    vm.runInContext(patchedSource, ctx, { filename: 'game.patched.js' });
    TT = getExports();
  } else {
    const safeMath = Object.create(Math);
    safeMath.random = rng;

    const engineSandbox = {
      Math: safeMath,
      Number,
      String,
      Boolean,
      Array,
      Object,
      Map,
      Set,
      Uint8Array,
      Int32Array,
      Float64Array,
      JSON,
      Proxy,
      Error,
      console,
      performance: { now: () => performance.now() },
      document: { createElement: () => ({ getContext: () => fakeCtx, width: 0, height: 0 }) },
      location: { search: '' },
      URLSearchParams,
      module: { exports: {} },
      exports: {},
    };
    engineSandbox.global = engineSandbox;
    engineSandbox.globalThis = engineSandbox;

    const ctx = vm.createContext(engineSandbox, { name: `sim_engine_${seed}` });
    vm.runInContext(patchedSource, ctx, { filename: 'game.patched.js' });
    TT = engineSandbox.module.exports;
  }

  TT.ctx = fakeCtx;
  TT.setBoardSize(cols, rows);
  return TT;
}

const mapWall = w => ({ x0: r1(w.x0), y0: r1(w.y0), x1: r1(w.x1), y1: r1(w.y1) });

function runSimulationPhase({
  TT,
  activeList,
  allSeats,
  seatColors,
  seatNameMap,
  baseKillsBySeat,
  timeOffset,
  maxTicks,
  postEndTicks,
  isOvertime,
  cols,
  rows,
  roundNo,
  gameNo,
  progressTotalSec,
  frameStride = 2,
  emitVisionFeed = false,
  visionStepTicks = 30,
  hooks,
  accum,
}) {
  const R = TT.R;
  const slotToSeat = new Map(activeList.map(it => [it.slotId, it.seatId]));
  let prevWallsLen = R.walls.rects.length;
  const prevFirePresses = new Map();
  const prevWeapons = new Map();
  const lastShotSfxT = new Map();
  let lastWallBreakerSeat = 0;
  let prevRaysCount = 0;
  let prevAliveCount = activeList.length;
  let clutchFired = false;
  let winPointEmitted = false;
  let endedTick = -1;
  let timedOut = false;

  for (let tick = 0; tick < maxTicks + postEndTicks; tick++) {
    if (!R.ending && tick >= maxTicks) {
      timedOut = true;
      break;
    }

    TT.update(SIM_DT);

    if (tick > 0 && tick % 120 === 0 && typeof hooks.onProgress === 'function') {
      hooks.onProgress({
        roundNo,
        gameNo,
        simSec: Number((timeOffset + R.time).toFixed(1)),
        maxGameSec: progressTotalSec,
        tick,
        isOvertime,
      });
    }

    const evTime = Number((timeOffset + R.time).toFixed(2));
    const tickFacts = [];
    for (const t of R.tanks) {
      const sId = slotToSeat.get(t.id) || t.id;
      const curWpn = t.anim || 'Default';
      const prevWpn = prevWeapons.get(t.id) || 'Default';
      if (t.alive && curWpn !== 'Default' && curWpn !== prevWpn) {
        accum.sfxEvents.push([evTime, 'pickup', r1(t.x), r1(t.y), sId]);
        accum.matchEvents.push({ t: evTime, type: 'pickup', seatId: sId, weapon: curWpn });
        const cell = cellCoordOf(TT, t.x, t.y, cols, rows);
        const fPickup = {
          gameNo,
          t: evTime,
          tick: accum.globalTickOffset + tick,
          isOvertime: !!isOvertime,
          type: 'pickup',
          seatId: sId,
          tankName: seatNameMap.get(sId) || `Seat-${sId}`,
          weapon: curWpn,
          weaponZh: WEAPON_ZH[curWpn] || curWpn,
          cell: cell.label,
          x: r1(t.x),
          y: r1(t.y),
        };
        accum.factTimeline.push(fPickup);
        tickFacts.push(fPickup);
      }
      if (prevWpn === 'WallBreaker' && curWpn === 'Default') {
        lastWallBreakerSeat = sId;
      }
      prevWeapons.set(t.id, curWpn);

      const presses = t.ctrl?.firePresses || 0;
      const prevP = prevFirePresses.get(t.id) || 0;
      if (presses > prevP) {
        let kind = 'shot';
        if (curWpn === 'FragBomb') kind = 'heavy';
        else if (curWpn === 'HomingMissile') kind = 'homing';
        else if (curWpn === 'RCMissile') kind = 'rc';
        else if (curWpn === 'DeathRay') kind = 'ray';
        const lastS = lastShotSfxT.get(t.id) ?? -1;
        if (kind !== 'shot' || R.time - lastS >= 0.08) {
          accum.sfxEvents.push([evTime, kind, r1(t.x), r1(t.y), sId]);
          if (kind === 'shot') lastShotSfxT.set(t.id, R.time);
        }
      }
      prevFirePresses.set(t.id, presses);
    }

    let wallBrokeThisTick = false;
    if (R.walls.rects.length !== prevWallsLen) {
      prevWallsLen = R.walls.rects.length;
      wallBrokeThisTick = true;
      const snap = { t: evTime, walls: R.walls.rects.map(mapWall) };
      if (isOvertime) {
        snap.board = { ...TT.INNER };
        snap.cols = cols;
        snap.rows = rows;
        snap.isOvertime = true;
      }
      accum.wallSnapshots.push(snap);
      accum.matchEvents.push({ t: evTime, type: 'wallbreak', seatId: lastWallBreakerSeat || 0 });
    }

    if (R.rays.length > 0 && prevRaysCount === 0) {
      const r0 = R.rays[0];
      accum.sfxEvents.push([evTime, 'ray', r1(r0.x), r1(r0.y), slotToSeat.get(r0.owner) || 0]);
    }
    prevRaysCount = R.rays.length;

    while (R.feed && accum.seenFeedCount < R.feed.length) {
      const ev = R.feed[accum.seenFeedCount++];
      const vSeat = slotToSeat.get(ev.victim) || ev.victim;
      const kSeat = ev.killer ? (slotToSeat.get(ev.killer) || ev.killer) : 0;
      const realKSeat = ev.realKiller ? (slotToSeat.get(ev.realKiller) || ev.realKiller) : (ev.realSelf ? vSeat : kSeat);
      const vTank = R.tanks[ev.victim - 1];
      const killT = Number((timeOffset + ev.t).toFixed(2));
      accum.deathTime.set(vSeat, killT);
      if (ev.self) {
        accum.suicides.set(vSeat, (accum.suicides.get(vSeat) || 0) + 1);
      }
      accum.sfxEvents.push([killT, 'boom', vTank ? r1(vTank.x) : 0, vTank ? r1(vTank.y) : 0, vSeat]);
      const killEntry = {
        t: killT,
        victim: vSeat,
        killer: kSeat,
        how: ev.how,
        self: !!ev.self,
      };
      accum.capturedKillFeed.push(killEntry);
      accum.matchEvents.push({ type: 'kill', ...killEntry });
      const vCell = vTank ? cellCoordOf(TT, vTank.x, vTank.y, cols, rows).label : '';
      const fKill = {
        gameNo,
        t: killT,
        tick: accum.globalTickOffset + tick,
        isOvertime: !!isOvertime,
        type: 'kill',
        killerSeatId: realKSeat,
        killerName: realKSeat ? (seatNameMap.get(realKSeat) || `Seat-${realKSeat}`) : '',
        victimSeatId: vSeat,
        victimName: seatNameMap.get(vSeat) || `Seat-${vSeat}`,
        how: ev.how,
        detailHow: ev.detailHow || ev.how,
        bounces: ev.bounces || 0,
        self: !!ev.realSelf,
        cell: vCell,
        x: vTank ? r1(vTank.x) : 0,
        y: vTank ? r1(vTank.y) : 0,
      };
      accum.factTimeline.push(fKill);
      tickFacts.push(fKill);
      if (!accum.preDeathSlices[vSeat]) {
        accum.preDeathSlices[vSeat] = [...(accum.preDeathBuf.get(vSeat) || [])];
      }
    }

    const aliveNow = R.tanks.filter(t => t.alive);
    if (!clutchFired && activeList.length >= 4 && prevAliveCount > 2 && aliveNow.length === 2) {
      clutchFired = true;
      accum.matchEvents.push({
        t: evTime,
        type: 'clutch',
        survivors: aliveNow.map(t => slotToSeat.get(t.id) || t.id),
      });
    }
    prevAliveCount = aliveNow.length;

    if (R.ending && !winPointEmitted && R.winner) {
      winPointEmitted = true;
      accum.sfxEvents.push([evTime, 'point', 0, 0, slotToSeat.get(R.winner) || 0]);
    }

    for (const t of R.tanks) {
      const sId = slotToSeat.get(t.id);
      if (t.alive && !R.ending) {
        accum.survivalTime.set(sId, timeOffset + R.time);
      }
    }

    const needSlice = !R.ending && tick % 4 === 0;
    const needFrame = tick % frameStride === 0;
    const needVision = emitVisionFeed && (tick === 0 || tick % visionStepTicks === 0 || tickFacts.length > 0 || wallBrokeThisTick || (R.ending && endedTick < 0));
    if (needSlice || needFrame || needVision) {
      const activeBySeat = new Map();
      for (const item of activeList) {
        const t = R.tanks[item.slotId - 1];
        const seatId = item.seatId;
        const ctrl = t.ctrl;
        const dInfo = t.alive
          ? computeDangerIndex(t, R.bullets, R.time)
          : { danger: 0, minPx: 99, rawMinPx: 999, threats130: 0 };
        if (!R.ending && t.alive && dInfo.rawMinPx >= 0 && dInfo.rawMinPx < 2.6) {
          accum.grazeCandidates.push({
            t: evTime,
            seatId,
            minPx: dInfo.minPx,
          });
        }
        if (needSlice && t.alive) {
          const buf = accum.preDeathBuf.get(seatId);
          const nearbyBullets = [];
          for (const b of R.bullets) {
            if (b.dead) continue;
            const d = Math.hypot(b.x - t.x, b.y - t.y);
            if (d <= 160) {
              nearbyBullets.push({
                x: r1(b.x), y: r1(b.y), vx: r1(b.vx), vy: r1(b.vy),
                dist: r1(d), selfBullet: b.owner === t.id, bounces: b.bounces || 0,
              });
            }
          }
          nearbyBullets.sort((a, b) => a.dist - b.dist);
          buf.push({
            t: evTime,
            x: r1(t.x),
            y: r1(t.y),
            angle: r1(((t.a % 360) + 360) % 360),
            speed: r1(t.s),
            weapon: t.anim,
            danger: dInfo.danger,
            action: ctrl ? { ...ctrl.cur } : null,
            nearbyBullets: nearbyBullets.slice(0, 5),
          });
          if (buf.length > 45) buf.shift();
        }
        activeBySeat.set(seatId, {
          seatId,
          slotId: item.slotId,
          x: r1(t.x),
          y: r1(t.y),
          a: r1(t.a),
          alive: t.alive ? 1 : 0,
          weapon: t.anim,
          frame: t.frame || 0,
          danger: dInfo.danger,
          kills: (baseKillsBySeat.get(seatId) || 0) + (R.kills[t.id] || 0),
          keys: ctrl ? encodeKeys(ctrl.cur) : 0,
          speed: Math.round(t.s || 0),
          minPx: dInfo.minPx,
          canFire: R.time - (t.lastShotT ?? -1) >= 0.1,
          cell: cellCoordOf(TT, t.x, t.y, cols, rows).label,
        });
      }

      if (needVision) {
        const tankStatesVision = allSeats.map((seatId) => {
          const cur = activeBySeat.get(seatId);
          if (!cur) {
            return {
              seatId,
              name: seatNameMap.get(seatId) || `Seat-${seatId}`,
              alive: false,
              x: 0, y: 0, angle: 0, dirText: '-', cell: '-',
              speed: 0, weapon: 'Default', danger: 0, kills: baseKillsBySeat.get(seatId) || 0, canFire: false,
            };
          }
          return {
            seatId,
            name: seatNameMap.get(seatId) || `Seat-${seatId}`,
            alive: !!cur.alive,
            x: cur.x,
            y: cur.y,
            angle: r1(((cur.a % 360) + 360) % 360),
            dirText: dirTextZh(cur.a),
            cell: cur.cell,
            speed: cur.speed,
            weapon: cur.weapon,
            danger: cur.danger,
            kills: cur.kills,
            canFire: cur.canFire,
          };
        });
        const bulletsVision = R.bullets.filter(b => !b.dead).map(b => ({
          ownerSeat: slotToSeat.get(b.owner) || 0,
          ownerName: seatNameMap.get(slotToSeat.get(b.owner) || 0) || '',
          kind: b.kind,
          bounces: b.bounces || 0,
          x: r1(b.x),
          y: r1(b.y),
          vx: r1(b.vx),
          vy: r1(b.vy),
          r: r1(b.r),
          cell: cellCoordOf(TT, b.x, b.y, cols, rows).label,
        }));
        const powerupsVision = R.powerups.filter(p => !p.dead).map(p => ({
          weapon: TT.POWERUP_WEAPON[p.frame] || 'Default',
          weaponZh: WEAPON_ZH[TT.POWERUP_WEAPON[p.frame]] || '道具',
          cell: cellCoordOf(TT, p.x, p.y, cols, rows).label,
          x: r1(p.x),
          y: r1(p.y),
        }));
        const minesVision = R.mines.filter(m => !m.dead).map(m => ({
          ownerSeat: slotToSeat.get(m.owner) || 0,
          armed: !!m.armed,
          cell: cellCoordOf(TT, m.x, m.y, cols, rows).label,
          x: r1(m.x),
          y: r1(m.y),
        }));
        const missilesVision = R.missiles.filter(m => !m.dead).map(m => ({
          ownerSeat: slotToSeat.get(m.owner) || 0,
          kind: m.kind,
          homing: !!m.homing,
          cell: cellCoordOf(TT, m.x, m.y, cols, rows).label,
          x: r1(m.x),
          y: r1(m.y),
        }));
        accum.visionFeed.push({
          frameIdx: accum.globalTickOffset + tick,
          t: evTime,
          isOvertime: !!isOvertime,
          ended: !!R.ending,
          cols,
          rows,
          aliveCount: aliveNow.length,
          totalCount: allSeats.length,
          asciiMap: renderAsciiMazeSnapshot(TT, R, cols, rows, slotToSeat),
          tanks: tankStatesVision,
          bullets: bulletsVision,
          powerups: powerupsVision,
          mines: minesVision,
          missiles: missilesVision,
          events: tickFacts,
        });
      }

      if (needFrame) {
        const tankStates = allSeats.map(seatId => activeBySeat.get(seatId) || {
          seatId,
          slotId: 0,
          x: 0,
          y: 0,
          a: 0,
          alive: 0,
          weapon: 'Default',
          frame: 0,
          danger: 0,
          kills: baseKillsBySeat.get(seatId) || 0,
          keys: 0,
          speed: 0,
          minPx: 99,
        });
        const wbLines = Object.values(R.wbLines || {})
          .filter(Boolean)
          .map(seg => [r1(seg[0]), r1(seg[1]), r1(seg[2]), r1(seg[3])]);
        accum.frames.push({
          t: evTime,
          tanks: tankStates,
          bullets: R.bullets.map(b => [r1(b.x), r1(b.y), r1(b.r), b.kind === 'large' ? 2 : b.kind === 'small' ? 1 : 0, slotToSeat.get(b.owner) || 0, b.bounces || 0]),
          missiles: R.missiles.map(m => [r1(m.x), r1(m.y), r1(m.a), m.kind === 'homing' ? 1 : 2, slotToSeat.get(m.owner) || 0]),
          mines: R.mines.map(m => [r1(m.x), m.y ? r1(m.y) : 0, m.armed ? 1 : 0, r1(m.alpha ?? 1), slotToSeat.get(m.owner) || 0]),
          powerups: R.powerups.map(p => [r1(p.x), r1(p.y), TT.POWERUP_WEAPON[p.frame] || 'Default', r1(p.angle || 0)]),
          frags: R.frags.map(f => [r1(f.x), r1(f.y), r1(f.alpha ?? 1)]),
          rays: R.rays.map(s => [r1(s.x), r1(s.y), r1(s.a), r1(s.w)]),
          debris: R.debris.filter(d => d.ring).map(d => [r1(d.x), r1(d.y), r1(d.t / d.life)]),
          wbLines,
        });
      }
    }

    if (R.ending) {
      if (endedTick < 0) endedTick = tick;
      if (tick - endedTick >= postEndTicks) break;
    }
  }

  return { timedOut, phaseEndSec: Number((R.endTime != null ? R.endTime : R.time).toFixed(2)) };
}

function setupPlayersOnEngine(TT, playersList, seedBase, dynColors, roundNo, gameNo, powerupsOn, priorTimeoutsBySeat = null) {
  const count = playersList.length;
  const G = TT.G;
  G.wide = false;
  G.powerupsOn = !!powerupsOn;
  G.matchRounds = 1;
  G.roundNo = roundNo - 1;
  G.teams = null;
  G.lives = Object.fromEntries(playersList.map((_, idx) => [idx + 1, 1]));

  const list = playersList.map((p, idx) => {
    const slotId = idx + 1;
    const ai = createSandboxedAI(
      p.code,
      slotId,
      seedBase + roundNo * 131 + gameNo * 37,
      { initialTimeouts: priorTimeoutsBySeat ? (priorTimeoutsBySeat.get(p.seatId) || 0) : 0 }
    );
    const key = `slot_${slotId}`;
    TT.registerAI(key, {
      thinkEvery: ai.thinkEvery,
      init(info) { ai.init(info); },
      act(obs) { return ai.act(obs); },
    });
    return { seatId: p.seatId, slotId, key, player: p, ai };
  });

  TT.chooseMode(count);
  for (const item of list) {
    TT.setController(item.slotId, item.key);
    G.names[item.slotId] = item.player.tankName || `Seat-${item.seatId}`;
    G.colors[item.slotId] = [...(dynColors[item.seatId] || [80, 80, 80])];
  }
  return list;
}

function runGame(params, hooks = {}) {
  const {
    seed,
    roundNo,
    gameNo,
    powerupsOn = true,
    roundWeight = 1.0,
    maxGameSec = MAX_GAME_SEC,
    mapSize = 'auto',
    overtimeOn = true,
    overtimeMaxSec: rawOvertimeMaxSec,
    frameStride: rawFrameStride = 2,
    emitVisionFeed = false,
    visionStepTicks = 30,
    fixedSeatColors = null,
    players, // [{ seatId, tankName, baseModel, version, code }]
  } = params;
  const frameStride = Math.max(1, Math.min(12, Math.round(Number(rawFrameStride) || 2)));
  const overtimeMaxSec = rawOvertimeMaxSec != null
    ? rawOvertimeMaxSec
    : (maxGameSec >= 30 ? 45 : Math.max(3, Math.round(maxGameSec)));

  const count = players.length;
  const { cols, rows } = resolveBoardSize(count, mapSize);
  const rawDynColors = generateDynamicColors(count);
  const seatColors = fixedSeatColors
    ? Object.fromEntries(players.map((p, i) => [p.seatId, [...(fixedSeatColors[p.seatId] || rawDynColors[i + 1] || [80, 80, 80])]]))
    : Object.fromEntries(players.map((p, i) => [p.seatId, rawDynColors[i + 1]]));
  const seatNameMap = new Map(players.map(p => [p.seatId, p.tankName || `Seat-${p.seatId}`]));

  const TT = createIsolatedEngine(count, cols, rows, seed);
  const sandboxedList = setupPlayersOnEngine(TT, players, seed, seatColors, roundNo, gameNo, powerupsOn);
  TT.startRound();

  const initialWalls = TT.R.walls.rects.map(mapWall);
  const allSeats = players.map(p => p.seatId);
  const accum = {
    survivalTime: new Map(allSeats.map(s => [s, 0])),
    deathTime: new Map(),
    suicides: new Map(allSeats.map(s => [s, 0])),
    preDeathBuf: new Map(allSeats.map(s => [s, []])),
    preDeathSlices: {},
    capturedKillFeed: [],
    matchEvents: [],
    grazeCandidates: [],
    sfxEvents: [],
    wallSnapshots: [],
    frames: [],
    factTimeline: [],
    visionFeed: [],
    globalTickOffset: 0,
    seenFeedCount: 0,
  };

  const regPhase = runSimulationPhase({
    TT,
    activeList: sandboxedList,
    allSeats,
    seatColors,
    seatNameMap,
    baseKillsBySeat: new Map(allSeats.map(s => [s, 0])),
    timeOffset: 0,
    maxTicks: Math.round(maxGameSec * 60),
    postEndTicks: 90,
    isOvertime: false,
    cols,
    rows,
    roundNo,
    gameNo,
    progressTotalSec: maxGameSec,
    frameStride,
    emitVisionFeed,
    visionStepTicks,
    hooks,
    accum,
  });
  accum.globalTickOffset += Math.round(regPhase.phaseEndSec * 60) + 90;

  const baseKillsBySeat = new Map(sandboxedList.map(it => [it.seatId, TT.R.kills[it.slotId] || 0]));
  const aliveFinal = new Map(sandboxedList.map(it => [it.seatId, TT.R.tanks[it.slotId - 1].alive]));
  const otStatsBySeat = new Map();
  let finalTimedOut = regPhase.timedOut;
  let gameDurationSec = Number(Math.min(maxGameSec, regPhase.phaseEndSec).toFixed(2));
  let overtimeMeta = null;

  if (regPhase.timedOut && overtimeOn) {
    const survivors = sandboxedList.filter(it => TT.R.tanks[it.slotId - 1].alive);
    if (survivors.length >= 2) {
      const otStartSec = Number(Math.min(maxGameSec, TT.R.time).toFixed(2));
      const { cols: otCols, rows: otRows } = chooseOvertimeBoardSize(survivors.length);
      const otTT = createIsolatedEngine(survivors.length, otCols, otRows, seed + 7919, { overtime: true });
      const priorTimeoutsBySeat = new Map(survivors.map(s => [s.seatId, s.ai.metrics.timeouts || 0]));
      const otSandboxed = setupPlayersOnEngine(
        otTT,
        survivors.map(s => s.player),
        seed + 7919,
        seatColors,
        roundNo,
        gameNo,
        powerupsOn,
        priorTimeoutsBySeat
      );
      otTT.startRound();
      if (powerupsOn) {
        otTT.spawnPowerup();
        otTT.spawnPowerup();
      }
      const otInitialWalls = otTT.R.walls.rects.map(mapWall);
      const otBoard = { ...otTT.INNER };
      overtimeMeta = {
        startSec: otStartSec,
        cols: otCols,
        rows: otRows,
        board: otBoard,
        walls: otInitialWalls,
        maxSec: overtimeMaxSec,
        survivors: survivors.map(s => s.seatId),
      };
      accum.wallSnapshots.push({
        t: otStartSec,
        walls: otInitialWalls,
        board: otBoard,
        cols: otCols,
        rows: otRows,
        isOvertime: true,
      });
      accum.matchEvents.push({
        t: otStartSec,
        type: 'overtime',
        cols: otCols,
        rows: otRows,
        survivors: survivors.map(s => s.seatId),
      });
      accum.sfxEvents.push([otStartSec, 'point', 0, 0, 0]);
      accum.seenFeedCount = 0;

      const otPhase = runSimulationPhase({
        TT: otTT,
        activeList: otSandboxed,
        allSeats,
        seatColors,
        seatNameMap,
        baseKillsBySeat,
        timeOffset: otStartSec,
        maxTicks: Math.round(overtimeMaxSec * 60),
        postEndTicks: 90,
        isOvertime: true,
        cols: otCols,
        rows: otRows,
        roundNo,
        gameNo,
        progressTotalSec: otStartSec + overtimeMaxSec,
        frameStride,
        emitVisionFeed,
        visionStepTicks,
        hooks,
        accum,
      });

      for (const item of otSandboxed) {
        const otAlive = otTT.R.tanks[item.slotId - 1].alive;
        aliveFinal.set(item.seatId, otAlive);
        baseKillsBySeat.set(item.seatId, (baseKillsBySeat.get(item.seatId) || 0) + (otTT.R.kills[item.slotId] || 0));
        otStatsBySeat.set(item.seatId, {
          metrics: item.ai.metrics,
          firePresses: otTT.R.tanks[item.slotId - 1].ctrl?.firePresses || 0,
        });
      }
      finalTimedOut = otPhase.timedOut;
      gameDurationSec = Number((otStartSec + otPhase.phaseEndSec).toFixed(2));
    }
  }

  // Confirm razor-thin graze events where tank survived >= 1.5s afterward; coalesce within 3.5s
  const sortedGrazes = accum.grazeCandidates
    .filter(g => !accum.deathTime.has(g.seatId) || (accum.deathTime.get(g.seatId) - g.t >= 1.5))
    .sort((a, b) => a.seatId - b.seatId || a.t - b.t);
  const confirmedGrazes = [];
  for (const g of sortedGrazes) {
    const prev = confirmedGrazes[confirmedGrazes.length - 1];
    if (prev && prev.seatId === g.seatId && g.t - prev.t <= 3.5) {
      if (g.minPx < prev.minPx) {
        prev.minPx = g.minPx;
        prev.t = g.t;
      }
    } else {
      confirmedGrazes.push({ t: g.t, type: 'graze', seatId: g.seatId, minPx: g.minPx });
    }
  }
  for (const g of confirmedGrazes) accum.matchEvents.push(g);
  accum.matchEvents.sort((a, b) => a.t - b.t);

  const rawResults = sandboxedList.map(it => {
    const isAlive = !!aliveFinal.get(it.seatId);
    return {
      seatId: it.seatId,
      alive: isAlive,
      survivalSec: isAlive ? gameDurationSec : (accum.deathTime.get(it.seatId) || accum.survivalTime.get(it.seatId) || gameDurationSec),
      kills: baseKillsBySeat.get(it.seatId) || 0,
      suicides: accum.suicides.get(it.seatId) || 0,
    };
  });

  const standings = computeGameScores(rawResults, gameDurationSec, roundWeight, { timedOut: finalTimedOut });
  const playerStats = {};
  for (const it of sandboxedList) {
    const ctrl = TT.R.tanks[it.slotId - 1].ctrl;
    const m = it.ai.metrics;
    const otExtra = otStatsBySeat.get(it.seatId);
    const totalTicks = m.ticks + (otExtra ? otExtra.metrics.ticks : 0);
    const totalMs = m.totalMs + (otExtra ? otExtra.metrics.totalMs : 0);
    const maxMs = Math.max(m.maxMs, otExtra ? otExtra.metrics.maxMs : 0);
    playerStats[it.seatId] = {
      seatId: it.seatId,
      tankName: it.player.tankName,
      avgMs: totalTicks ? Number((totalMs / totalTicks).toFixed(3)) : 0,
      maxMs: Number(maxMs.toFixed(3)),
      ticks: totalTicks,
      timeouts: m.timeouts + (otExtra ? otExtra.metrics.timeouts : 0),
      errors: m.errors + (otExtra ? otExtra.metrics.errors : 0),
      errorSamples: [...m.errorSamples, ...(otExtra ? otExtra.metrics.errorSamples : [])].slice(0, 5),
      firePresses: (ctrl?.firePresses || 0) + (otExtra ? otExtra.firePresses : 0),
    };
  }

  const winEntry = standings.find(s => s.won);
  const winnerId = winEntry ? winEntry.seatId : 0;

  return {
    roundNo,
    gameNo,
    seed,
    cols,
    rows,
    board: { ...TT.INNER },
    walls: initialWalls,
    wallSnapshots: accum.wallSnapshots,
    overtime: overtimeMeta,
    rosterColors: seatColors,
    durationSec: gameDurationSec,
    timedOut: finalTimedOut,
    winnerId,
    killFeed: accum.capturedKillFeed,
    matchEvents: accum.matchEvents,
    standings,
    playerStats,
    preDeathSlices: accum.preDeathSlices,
    sfxEvents: accum.sfxEvents,
    frames: accum.frames,
    factTimeline: accum.factTimeline,
    visionFeed: accum.visionFeed,
  };
}

module.exports = {
  MAP_PRESETS,
  WEAPON_ZH,
  chooseBoardSize,
  resolveBoardSize,
  chooseOvertimeBoardSize,
  generateDynamicColors,
  encodeKeys,
  formatFactTimelineMarkdown,
  runGame,
};
