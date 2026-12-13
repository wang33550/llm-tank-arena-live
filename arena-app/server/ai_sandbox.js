'use strict';

const vm = require('vm');
const crypto = require('crypto');
const {
  QJS_MEMORY_LIMIT_BYTES,
  QJS_MAX_STACK_BYTES,
  createQuickJSSandboxedAI,
} = require('./qjs_bridge');

const HAS_DONT_CONTEXTIFY = Boolean(vm.constants && vm.constants.DONT_CONTEXTIFY);
const MAX_CODE_BYTES = 512 * 1024;
const INIT_TIMEOUT_MS = 500;
const FIRST_ACT_TIMEOUT_MS = 150; // allow V8 JIT + maze spatial grid warmup on first frames
const ACT_TIMEOUT_MS = 50;
const LOAD_TIMEOUT_MS = 500;
const PREFLIGHT_AVG_LIMIT_MS = 8;

// Runs purely inside the guest VM realm so Math, TypedArrays, and runner functions stay realm-native (zero Contextify / cross-realm proxy penalty).
const BOOTSTRAP_SCRIPT = new vm.Script(`(function (seed, slotId, runnerKey) {
  'use strict';
  let a = (seed + slotId * 9973) | 0;
  Math.random = function () {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };

  const __logs = [];
  const __t0 = Date.now();
  const __jsonParse = JSON.parse;
  const __registered = [];
  const __mod = { exports: {} };

  globalThis.console = {
    log: (...xs) => { if (__logs.length < 25) __logs.push(xs.map(String).join(' ').slice(0, 200)); },
    warn: (...xs) => { if (__logs.length < 25) __logs.push('[warn] ' + xs.map(String).join(' ').slice(0, 200)); },
    error: (...xs) => { if (__logs.length < 25) __logs.push('[err] ' + xs.map(String).join(' ').slice(0, 200)); },
  };
  globalThis.performance = { now() { return Date.now() - __t0; } };
  globalThis.module = __mod;
  globalThis.exports = __mod.exports;
  globalThis.self = globalThis;
  globalThis.TT = {
    TILE: 72,
    BULLETS: {
      med: { size: 7, speed: 194.922, life: 10 },
      ai: { size: 4.2, speed: 194.922, life: 10 },
      small: { size: 4, speed: 198.943, life: 5 },
      large: { size: 10, speed: 127.324, life: 5 },
    },
    POWERUP_WEAPON: ['Laser', 'FragBomb', 'GatlingGun', 'HomingMissile', 'DeathRay', 'Mines', 'RCMissile', 'WallBreaker', 'Tribullet'],
    registerAI(name, spec) {
      __registered.push({ name: String(name || ('slot_' + slotId)), spec });
    },
  };

  let __spec = null;
  let __state = {};
  let __staticObs = null;
  let __staticJson = '';
  let __dynJson = '';
  let __initInfo = { id: slotId, mode: 2, round: 1 };

  const runner = Object.freeze({
    loadStatic() {
      __staticObs = __jsonParse(__staticJson);
    },
    runInit() {
      __state = {};
      if (__spec && typeof __spec.init === 'function') {
        const res = __spec.init({ id: __initInfo.id, mode: __initInfo.mode, round: __initInfo.round, state: __state });
        if (res && typeof res.then === 'function') {
          throw new Error('init 必须为同步函数，禁止返回 Promise / async');
        }
      }
    },
    runAct() {
      const o = __jsonParse(__dynJson);
      if (__staticObs) {
        o.board = __staticObs.board;
        o.cols = __staticObs.cols;
        o.rows = __staticObs.rows;
        o.cell = __staticObs.cell;
        o.origin = __staticObs.origin;
        o.maze = __staticObs.maze;
        o.walls = __staticObs.walls;
      }
      const r = __spec.act(o, __state);
      if (r && typeof r.then === 'function') {
        throw new Error('act 必须为同步函数，禁止返回 Promise / async');
      }
      if (!r || typeof r !== 'object' || Array.isArray(r)) return 0;
      return (r.up ? 1 : 0) | (r.down ? 2 : 0) | (r.left ? 4 : 0) | (r.right ? 8 : 0) | (r.fire ? 16 : 0);
    },
  });

  Object.defineProperty(globalThis, runnerKey, {
    value: runner,
    writable: false,
    enumerable: false,
    configurable: false,
  });

  return {
    resolveSpec() {
      let adapterType = '';
      const exp = (globalThis.module && globalThis.module.exports) || __mod.exports;
      if (__registered.length > 0) {
        const last = __registered[__registered.length - 1];
        __spec = last.spec;
        adapterType = "TT.registerAI('" + last.name + "') -> slot_" + slotId;
      } else if (typeof exp === 'function') {
        __spec = { act: exp };
        adapterType = 'module.exports (function)';
      } else if (exp && typeof exp.act === 'function') {
        __spec = exp;
        adapterType = 'module.exports { act }';
      } else if (exp && exp.default && typeof exp.default.act === 'function') {
        __spec = exp.default;
        adapterType = 'export default { act }';
      } else if (typeof globalThis.act === 'function') {
        __spec = {
          act: globalThis.act,
          init: typeof globalThis.init === 'function' ? globalThis.init : undefined,
        };
        adapterType = 'global function act(obs, state)';
      } else if (typeof globalThis.think === 'function') {
        __spec = {
          act: globalThis.think,
          init: typeof globalThis.init === 'function' ? globalThis.init : undefined,
        };
        adapterType = 'global function think(obs, state)';
      }
      if (!__spec || typeof __spec.act !== 'function') {
        return { ok: false, adapterType: '', thinkEvery: 0 };
      }
      return {
        ok: true,
        adapterType,
        thinkEvery: Number(__spec.thinkEvery) || 0,
      };
    },
    setStaticJson(s) { __staticJson = s; },
    setDynJson(s) { __dynJson = s; },
    setInitInfo(id, mode, round) { __initInfo = { id, mode, round }; },
    getLogs() { return __logs.slice(); },
  };
})`);

function stripCommentsAndStrings(src) {
  // Replace comments cleanly while keeping basic line structure for static security scan
  return src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, ' ');
}

function staticSafetyScan(code) {
  if (typeof code !== 'string' || !code.trim()) {
    return { ok: false, error: '代码为空，请上传有效 .js 文件。' };
  }
  if (code.includes('\u0000')) {
    return { ok: false, error: '代码包含非法空字符 (NUL)，请上传纯 UTF-8 文本 .js 文件。' };
  }
  const bytes = Buffer.byteLength(code, 'utf8');
  if (bytes > MAX_CODE_BYTES) {
    return { ok: false, error: `代码体积 ${(bytes / 1024).toFixed(1)} KB 超出上限（最大 512 KB）。` };
  }
  const cleaned = stripCommentsAndStrings(code);
  const banned = [
    { re: /\bprocess\s*\./, msg: '禁止访问 Node 全局对象 process' },
    { re: /\bchild_process\b/, msg: '禁止引用或调用 child_process' },
    { re: /\brequire\s*\(/, msg: '禁止使用 require() 导入外部模块（必须单文件自包含）' },
    { re: /\bimport\s+[\w*{]/, msg: '禁止使用静态 import 外部文件（必须单文件自包含）' },
    { re: /\bimport\s*\(/, msg: '禁止动态 import()' },
    { re: /\b(?:fetch|XMLHttpRequest|WebSocket|eval|Function)\b(?=\s*\()/, msg: '禁止网络请求或动态代码生成 (fetch / eval / Function)' },
    { re: /\.__proto__\b|\bconstructor\s*\.\s*constructor\b/, msg: '禁止原型链逃逸或访问构造器链' },
  ];
  for (const rule of banned) {
    if (rule.re.test(cleaned)) {
      return { ok: false, error: `静态安全扫描未通过：${rule.msg}` };
    }
  }
  return { ok: true, bytes, lines: code.split(/\r?\n/).length };
}

function transformModuleSyntax(code) {
  let out = code;
  // Support light ESM default/named exports without breaking normal code
  if (/^\s*export\s+(?:default|function|const|let|var)\b/m.test(out)) {
    out = out
      .replace(/^\s*export\s+default\s+/gm, 'module.exports = ')
      .replace(/^\s*export\s+(?=(?:async\s+)?function\s+([A-Za-z_$][\w$]*))/gm, '')
      .replace(/^\s*export\s+(?=(?:const|let|var)\s+)/gm, '');
  }
  return out;
}

function buildDynamicObsPayload(obs) {
  const selfTank = obs.tanks.find(t => t.id === obs.me) || null;
  const enemies = obs.tanks.filter(t => t.id !== obs.me && t.alive);
  return {
    me: obs.me,
    time: obs.time,
    round: obs.round,
    mode: obs.mode,
    powerupsOn: obs.powerupsOn,
    magazineOn: Boolean(obs.magazineOn),
    zone: obs.zone || null,
    powerupPreview: obs.powerupPreview || null,
    tanks: obs.tanks,
    self: selfTank,
    enemies,
    bullets: obs.bullets,
    missiles: obs.missiles,
    mines: obs.mines,
    powerups: obs.powerups,
    deathRays: obs.deathRays,
  };
}

function createSandboxedAI(code, slotId, seed = 1001, opts = {}) {
  const scan = staticSafetyScan(code);
  if (!scan.ok) {
    throw new Error(scan.error);
  }
  const wrappedCode = transformModuleSyntax(code);
  if (opts && opts.backend === 'quickjs') {
    const qjsAi = createQuickJSSandboxedAI(wrappedCode, slotId, seed, opts);
    return {
      slotId,
      sandboxEngine: qjsAi.sandboxEngine,
      adapterType: qjsAi.adapterType,
      codeBytes: scan.bytes,
      codeLines: scan.lines,
      metrics: qjsAi.metrics,
      get logs() { return qjsAi.logs; },
      thinkEvery: qjsAi.thinkEvery,
      init(info) { return qjsAi.init(info); },
      act(obs) { return qjsAi.act(obs, buildDynamicObsPayload); },
      dispose() { qjsAi.dispose(); },
    };
  }

  const contextOptions = {
    name: `tank_ai_slot_${slotId}`,
    codeGeneration: { strings: false, wasm: false },
  };
  const context = HAS_DONT_CONTEXTIFY
    ? vm.createContext(vm.constants.DONT_CONTEXTIFY, contextOptions)
    : vm.createContext({}, contextOptions);

  const runnerKey = `__ARENA_${crypto.randomBytes(8).toString('hex')}__`;
  const bridge = BOOTSTRAP_SCRIPT.runInContext(context, { timeout: LOAD_TIMEOUT_MS })(seed, slotId, runnerKey);

  const script = new vm.Script(wrappedCode, { filename: `player_slot_${slotId}.js` });
  script.runInContext(context, { timeout: LOAD_TIMEOUT_MS });

  const resolved = bridge.resolveSpec();
  if (!resolved || !resolved.ok) {
    throw new Error('未检测到有效的控制函数：请使用 TT.registerAI(name, { act(obs, state) })、module.exports 或 function act(obs, state)。');
  }

  const loadStaticScript = new vm.Script(`${runnerKey}.loadStatic()`);
  const initScript = new vm.Script(`${runnerKey}.runInit()`);
  const actScript = new vm.Script(`${runnerKey}.runAct()`);
  let lastStaticSig = '';

  const metrics = {
    ticks: 0,
    totalMs: 0,
    maxMs: 0,
    timeouts: 0,
    errors: 0,
    errorSamples: [],
    lastError: null,
  };
  const priorTimeouts = Math.max(0, Number(opts?.initialTimeouts) || 0);
  let cooldownSkip = 0;
  let circuitTripped = priorTimeouts >= 40;

  function recordError(phase, err) {
    metrics.errors += 1;
    const msg = err && err.message ? err.message : String(err);
    const isTimeout = /timed out/i.test(msg);
    if (isTimeout) {
      metrics.timeouts += 1;
      const totalTimeouts = priorTimeouts + metrics.timeouts;
      if (totalTimeouts >= 40) {
        circuitTripped = true;
        metrics.lastError = '本局累计触发 40 次单帧超时，已触发算力熔断保护（余下帧静止）';
      } else if (totalTimeouts >= 15) {
        cooldownSkip = 3;
      } else if (totalTimeouts >= 5) {
        cooldownSkip = 1;
      }
    }
    if (!circuitTripped) metrics.lastError = `${phase}: ${msg}`;
    if (metrics.errorSamples.length < 5) {
      metrics.errorSamples.push({ phase, message: msg.slice(0, 300), timeout: isTimeout });
    }
  }

  return {
    slotId,
    adapterType: resolved.adapterType,
    codeBytes: scan.bytes,
    codeLines: scan.lines,
    metrics,
    get logs() { return bridge.getLogs(); },
    thinkEvery: resolved.thinkEvery,
    init(info) {
      lastStaticSig = '';
      cooldownSkip = 0;
      circuitTripped = priorTimeouts >= 40;
      if (circuitTripped) {
        metrics.lastError = '本局累计触发 40 次单帧超时，已触发算力熔断保护（余下帧静止）';
        return;
      }
      try {
        bridge.setInitInfo(info.id, info.mode, info.round);
        initScript.runInContext(context, { timeout: INIT_TIMEOUT_MS });
      } catch (err) {
        recordError('init', err);
      }
    },
    act(obs) {
      if (circuitTripped) {
        return { up: false, down: false, left: false, right: false, fire: false };
      }
      if (cooldownSkip > 0) {
        cooldownSkip--;
        return { up: false, down: false, left: false, right: false, fire: false };
      }
      const t0 = performance.now();
      let mask = 0;
      const totalTimeouts = priorTimeouts + metrics.timeouts;
      const frameBudget = (metrics.ticks < 5 && priorTimeouts === 0)
        ? FIRST_ACT_TIMEOUT_MS
        : (totalTimeouts >= 15 ? 25 : ACT_TIMEOUT_MS);
      try {
        const sig = `${obs.cols}x${obs.rows}:${obs.walls.length}:${obs.board.x0}:${obs.board.y0}`;
        if (sig !== lastStaticSig) {
          bridge.setStaticJson(JSON.stringify({
            board: obs.board,
            cols: obs.cols,
            rows: obs.rows,
            cell: obs.cell,
            origin: obs.origin,
            maze: obs.maze,
            walls: obs.walls,
          }));
          loadStaticScript.runInContext(context, { timeout: 60 });
          lastStaticSig = sig;
        }
        bridge.setDynJson(JSON.stringify(buildDynamicObsPayload(obs)));
        mask = actScript.runInContext(context, { timeout: frameBudget }) | 0;
      } catch (err) {
        recordError('act', err);
        mask = 0;
      } finally {
        const dtMs = performance.now() - t0;
        metrics.ticks += 1;
        metrics.totalMs += dtMs;
        if (metrics.ticks > 5 && dtMs > metrics.maxMs) metrics.maxMs = dtMs;
      }

      return {
        up: Boolean(mask & 1),
        down: Boolean(mask & 2),
        left: Boolean(mask & 4),
        right: Boolean(mask & 8),
        fire: Boolean(mask & 16),
      };
    },
    dispose() {},
  };
}

// Deterministic 9x9 test maze WITH realistic inner walls (~140 wall rects, ZERO opponent code)
// so O(walls * bullets) algorithms are stress-tested during preflight without hanging real matches.
const STATIC_TEST_LAYOUT_CACHE = new Map();

function getStaticTestMaze(bx = 198.4593505859375, by = 31.57548522949219, tile = 72) {
  const key = `${bx}:${by}:${tile}`;
  if (STATIC_TEST_LAYOUT_CACHE.has(key)) return STATIC_TEST_LAYOUT_CACHE.get(key);

  const cols = 9, rows = 9;
  const x0 = bx + tile / 2 - 1, y0 = by + tile / 2 - 1;
  const x1 = x0 + cols * tile + 2, y1 = y0 + rows * tile + 2;
  const top = Array.from({ length: cols }, (_, x) =>
    Array.from({ length: rows + 1 }, (__, y) => y === 0 || y === rows)
  );
  const left = Array.from({ length: cols + 1 }, (_, x) =>
    Array.from({ length: rows }, (__, y) => x === 0 || x === cols)
  );

  // Add realistic symmetric inner maze walls (~44 inner segments) keeping all cells well connected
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
      if (x < cols && top[x][y]) {
        walls.push({ x0: px - half, y0: py - half, x1: px + tile + half, y1: py + half });
      }
      if (y < rows && left[x][y]) {
        walls.push({ x0: px - half, y0: py - half, x1: px + half, y1: py + tile + half });
      }
    }
  }

  const built = {
    cols, rows, tile,
    board: { x0, y0, x1, y1 },
    origin: { x: bx + tile / 2, y: by + tile / 2 },
    maze,
    walls,
  };
  STATIC_TEST_LAYOUT_CACHE.set(key, built);
  return built;
}

function buildRealisticTestMazeObs(frameIdx, bx = 198.4593505859375, by = 31.57548522949219, tile = 72, powerupsOn = true, magazineOn = false) {
  const st = getStaticTestMaze(bx, by, tile);
  const cx = (st.board.x0 + st.board.x1) / 2;
  const cy = (st.board.y0 + st.board.y1) / 2;
  const isStage2 = frameIdx >= 30 && frameIdx < 90;
  const hasHeavyEntities = Boolean(powerupsOn && frameIdx >= 40 && frameIdx < 52);
  const isStage3 = frameIdx >= 90;
  const simTime = isStage3
    ? 95.0 + (frameIdx - 90) / 60
    : isStage2
      ? 43.0 + (frameIdx - 30) / 60
      : frameIdx / 60;
  const meX = bx + tile * 3;
  const meY = by + tile * 3;
  const bStep = frameIdx % 90;
  const bullets = [
    { x: bx + tile * 6 - bStep * (194.9 / 60), y: meY + 12, vx: -194.9, vy: 0, r: 3.5, kind: 'med', owner: 2, age: Number((bStep / 60).toFixed(2)) },
    { x: bx + tile * 2 + bStep * (140 / 60), y: by + tile * 5, vx: 140, vy: 135, r: 3.5, kind: 'med', owner: 2, age: Number((bStep / 60).toFixed(2)) },
    { x: bx + tile * 7, y: by + tile * 2 + bStep * (194.9 / 60), vx: 0, vy: 194.9, r: 3.5, kind: 'med', owner: 1, age: Number((bStep / 60).toFixed(2)) },
    { x: bx + tile * 5, y: by + tile * 6 - bStep * (120 / 60), vx: -153, vy: -120, r: 3.5, kind: 'med', owner: 2, age: Number((bStep / 60).toFixed(2)) },
    { x: bx + tile * 4 + (frameIdx % 60) * 1.8, y: by + tile * 4, vx: 110, vy: -160, r: powerupsOn && isStage2 ? 2.0 : 3.5, kind: powerupsOn && isStage2 ? 'small' : 'med', owner: 2, age: 0.4 },
    { x: bx + tile * 6, y: by + tile * 7 - (frameIdx % 45) * 2.1, vx: -135, vy: 140, r: powerupsOn && isStage2 ? 5.0 : 3.5, kind: powerupsOn && isStage2 ? 'large' : 'med', owner: 1, age: 0.9 },
  ];

  const finalZone = { x: Number((cx + tile * 0.5).toFixed(1)), y: Number((cy - tile * 0.5).toFixed(1)), radius: 108 };
  const zone = isStage3
    ? {
        x: finalZone.x,
        y: finalZone.y,
        radius: 108,
        phase: 'final',
        next: null,
        startTime: 35,
        endTime: 55,
        finalRadius: 108,
        shrinkRate: 17.58,
        outsideScale: 0.6,
      }
    : isStage2
      ? {
          x: Number((cx + tile * 0.2).toFixed(1)),
          y: Number((cy - tile * 0.2).toFixed(1)),
          radius: 318.9,
          phase: 'shrinking',
          next: finalZone,
          startTime: 35,
          endTime: 55,
          finalRadius: 108,
          shrinkRate: 17.58,
          outsideScale: 0.6,
        }
      : {
          x: Number(cx.toFixed(1)),
          y: Number(cy.toFixed(1)),
          radius: 459.6,
          phase: 'waiting',
          next: null,
          startTime: 35,
          endTime: 55,
          finalRadius: 108,
          shrinkRate: 17.58,
          outsideScale: 0.6,
        };

  const selfOutside = Math.hypot(meX - zone.x, meY - zone.y) > zone.radius;
  const selfScale = selfOutside ? 0.6 : 1;
  const selfAmmo = magazineOn ? (isStage3 ? 0 : isStage2 ? 3 : 6) : 6;
  const selfCap = magazineOn && isStage2 && powerupsOn ? 8 : 6;
  const selfReloading = Boolean(magazineOn && isStage3);
  const selfCanFire = magazineOn ? !selfReloading && (frameIdx % 6 === 0) : true;

  return {
    me: 1,
    time: Number(simTime.toFixed(1)),
    round: 1,
    mode: 2,
    powerupsOn: Boolean(powerupsOn),
    magazineOn: Boolean(magazineOn),
    zone,
    powerupPreview: powerupsOn && isStage2 ? { x: bx + tile * 4.5, y: by + tile * 4.5, spawnIn: 1.4 } : null,
    board: st.board,
    cols: st.cols,
    rows: st.rows,
    cell: tile,
    origin: st.origin,
    maze: st.maze,
    walls: st.walls,
    tanks: [
      {
        id: 1,
        name: 'PreflightSelf',
        me: true,
        alive: true,
        x: meX,
        y: meY,
        angle: (frameIdx * 2) % 360,
        speed: 60,
        speedScale: selfScale,
        weapon: powerupsOn && isStage2 && frameIdx % 25 === 0 ? 'GatlingGun' : 'Default',
        canFire: selfCanFire,
        ammo: selfAmmo,
        capacity: selfCap,
        reloading: selfReloading,
        reloadTime: selfReloading ? 1.2 : 0,
        reloadProgress: selfReloading ? 0.54 : 1,
        cooldown: selfCanFire ? 0 : 0.1,
        shieldTime: 0,
        steeringMissile: false,
      },
      {
        id: 2,
        name: 'DummyTarget',
        me: false,
        alive: true,
        x: bx + tile * 7,
        y: by + tile * 7,
        angle: 180,
        speed: 0,
        speedScale: 1,
        weapon: 'Default',
        canFire: true,
        ammo: 6,
        capacity: 6,
        reloading: false,
        reloadTime: 0,
        reloadProgress: 1,
        cooldown: 0,
        shieldTime: 0,
        steeringMissile: false,
      },
    ],
    bullets,
    missiles: hasHeavyEntities
      ? [{ x: bx + tile * 5.5, y: by + tile * 3.5, angle: 135, speed: 155, kind: 'homing', owner: 2, homing: true, target: 1 }]
      : [],
    mines: hasHeavyEntities
      ? [{ x: bx + tile * 4.5, y: by + tile * 2.5, owner: 2, armed: true }]
      : [],
    powerups: hasHeavyEntities
      ? [
          { x: bx + tile * 5.5, y: by + tile * 5.5, weapon: 'FragBomb' },
          { x: bx + tile * 2.5, y: by + tile * 6.5, weapon: 'GatlingGun' },
        ]
      : [],
    deathRays: hasHeavyEntities ? 1 : 0,
  };
}

function runPreflight(code, opts = {}) {
  const powerupsOn = opts?.powerupsOn !== false;
  const magazineOn = Boolean(opts?.magazineOn);
  const hash = crypto.createHash('sha256').update(String(code || '')).digest('hex').slice(0, 12);

  // Phase 1: QuickJS WASM Hard-Isolation Multi-Stage Audit (32 MiB heap, 256 KiB stack, 0 host globals)
  let qjsPeakMemoryKb = 0;
  let qjsAvgMs = 0;
  {
    const scan = staticSafetyScan(code);
    if (!scan.ok) {
      return { ok: false, codeHash: hash, error: scan.error, warnings: [] };
    }
    let qjsAi;
    try {
      qjsAi = createSandboxedAI(code, 1, 9001, { backend: 'quickjs' });
    } catch (err) {
      return {
        ok: false,
        codeHash: hash,
        error: err.message || String(err),
        warnings: [],
      };
    }
    try {
      qjsAi.init({ id: 1, mode: 2, round: 1 });
      if (qjsAi.metrics.errors > 0) {
        return {
          ok: false,
          codeHash: hash,
          error: `QuickJS 沙盒初始化异常：${qjsAi.metrics.lastError}`,
          warnings: [],
        };
      }
      // 16 high-pressure multi-stage frames: opening + t=43s shrinking/entities + t=95s final/reload
      const sampleFrames = [0, 1, 2, 3, 4, 30, 35, 40, 43, 46, 50, 55, 90, 95, 100, 110];
      for (const fIdx of sampleFrames) {
        qjsAi.act(buildRealisticTestMazeObs(fIdx, undefined, undefined, undefined, powerupsOn, magazineOn));
        if (qjsAi.metrics.errors > 0 || qjsAi.metrics.timeouts > 0) {
          return {
            ok: false,
            codeHash: hash,
            error: `QuickJS 隔离沙盒预检未通过（32 MiB 内存 / 256 KiB 栈）：${qjsAi.metrics.lastError}`,
            warnings: [],
          };
        }
      }
      qjsPeakMemoryKb = Math.round((qjsAi.metrics.peakMemoryBytes || 0) / 1024);
      qjsAvgMs = qjsAi.metrics.ticks ? Number((qjsAi.metrics.totalMs / qjsAi.metrics.ticks).toFixed(3)) : 0;
    } finally {
      qjsAi.dispose();
    }
  }

  // Phase 2: V8 120-Frame Real-Maze Throughput & Liveness Gate
  let ai;
  try {
    ai = createSandboxedAI(code, 1, 9001);
  } catch (err) {
    return {
      ok: false,
      codeHash: hash,
      error: err.message || String(err),
      warnings: [],
    };
  }

  ai.init({ id: 1, mode: 2, round: 1 });
  let moved = 0, turned = 0, fired = 0;
  for (let f = 0; f < 120; f++) {
    const out = ai.act(buildRealisticTestMazeObs(f, undefined, undefined, undefined, powerupsOn, magazineOn));
    if (out.up || out.down) moved++;
    if (out.left || out.right) turned++;
    if (out.fire) fired++;
    if (ai.metrics.timeouts >= 3) break;
  }

  const avgMs = ai.metrics.ticks ? Number((ai.metrics.totalMs / ai.metrics.ticks).toFixed(3)) : 0;
  const maxMs = Number(ai.metrics.maxMs.toFixed(3));
  const warnings = [];
  if (moved === 0 && turned === 0) warnings.push('预检 120 帧内未观察到移动或转向按键');
  if (/\b(?:9\s*\*|TILE|COLS\s*=\s*9)\b/.test(code) && !/obs\.cols/.test(code)) {
    warnings.push('检测到似乎未读取 obs.cols / obs.rows，人数超 6 人时迷宫会自适应放大');
  }
  if (avgMs > 5) warnings.push(`平均单帧耗时偏高 (${avgMs} ms)，建议优化至 < 4 ms 避免高强度多人局拖慢节奏`);

  const ok = ai.metrics.errors === 0 && ai.metrics.timeouts === 0 && avgMs <= PREFLIGHT_AVG_LIMIT_MS && maxMs <= ACT_TIMEOUT_MS;
  let error = null;
  if (!ok) {
    if (ai.metrics.timeouts > 0) {
      error = `预检触发单帧超时（已被 50ms 沙盒强制中断 ${ai.metrics.timeouts} 次，实际单帧耗时 >50ms 或存在死循环；稳态上限 ${ACT_TIMEOUT_MS}ms / 前 5 帧热身 ${FIRST_ACT_TIMEOUT_MS}ms）`;
    } else if (ai.metrics.errors > 0) {
      error = `预检运行时报错：${ai.metrics.lastError}`;
    } else {
      error = `算力开销超限（真实迷宫预检均帧 ${avgMs} ms，超过 ${PREFLIGHT_AVG_LIMIT_MS} ms/帧上限，峰值 ${maxMs} ms/帧）`;
    }
  }

  return {
    ok,
    codeHash: hash,
    sandboxEngine: 'quickjs-wasm+v8',
    adapterType: ai.adapterType,
    codeBytes: ai.codeBytes,
    codeLines: ai.codeLines,
    avgMs,
    maxMs,
    qjsAvgMs,
    qjsPeakMemoryKb,
    timeouts: ai.metrics.timeouts,
    errors: ai.metrics.errors,
    error,
    warnings,
    actionSummary: { movedFrames: moved, turnedFrames: turned, firedFrames: fired },
  };
}

function computeLineDiff(prevCode, nextCode) {
  if (!prevCode) {
    const lines = String(nextCode || '').split(/\r?\n/).length;
    return { added: lines, removed: 0, label: `初版 +${lines} 行` };
  }
  const a = String(prevCode).split(/\r?\n/);
  const b = String(nextCode).split(/\r?\n/);
  const setA = new Map();
  for (const l of a) setA.set(l, (setA.get(l) || 0) + 1);
  let common = 0;
  const setB = new Map();
  for (const l of b) setB.set(l, (setB.get(l) || 0) + 1);
  for (const [line, cntB] of setB.entries()) {
    common += Math.min(cntB, setA.get(line) || 0);
  }
  const added = Math.max(0, b.length - common);
  const removed = Math.max(0, a.length - common);
  return { added, removed, label: `+${added} / -${removed} 行` };
}

module.exports = {
  PREFLIGHT_AVG_LIMIT_MS,
  QJS_MEMORY_LIMIT_BYTES,
  QJS_MAX_STACK_BYTES,
  staticSafetyScan,
  createSandboxedAI,
  runPreflight,
  computeLineDiff,
};
