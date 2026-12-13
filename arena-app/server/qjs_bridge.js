'use strict';

const fs = require('fs');
const { QuickJSWASMModule, shouldInterruptAfterDeadline } = require('quickjs-emscripten-core');
const { QuickJSFFI } = require('@jitl/quickjs-wasmfile-release-sync/ffi');
const createEmModule = require('@jitl/quickjs-wasmfile-release-sync/emscripten-module');
const wasmPath = require.resolve('@jitl/quickjs-wasmfile-release-sync/wasm');

const QJS_MEMORY_LIMIT_BYTES = 32 * 1024 * 1024; // 32 MiB hard heap cap
const QJS_MAX_STACK_BYTES = 256 * 1024;          // 256 KiB hard call stack cap
const QJS_LOAD_TIMEOUT_MS = 600;
const QJS_INIT_TIMEOUT_MS = 600;
const QJS_SINGLE_ACT_TIMEOUT_MS = 650;

let cachedQJS = null;
let cachedWasmModule = null;

function getQuickJSSync() {
  if (cachedQJS) return cachedQJS;
  if (!cachedWasmModule) {
    const wasmBuf = fs.readFileSync(wasmPath);
    cachedWasmModule = new WebAssembly.Module(wasmBuf);
  }
  const c = {};
  let exportsObj = null;
  createEmModule(
    Object.assign(c, {
      instantiateWasm(imports, successCallback) {
        const inst = new WebAssembly.Instance(cachedWasmModule, imports);
        exportsObj = inst.exports;
        successCallback(inst, cachedWasmModule);
        return inst.exports;
      },
    })
  ).catch(() => {});
  exportsObj.u();
  c.quickjsEmscriptenInit();
  cachedQJS = new QuickJSWASMModule(c, new QuickJSFFI(c));
  return cachedQJS;
}

const QJS_CLEANUP_REGISTRY = new FinalizationRegistry(handles => {
  try {
    if (handles.disposed) return;
    handles.disposed = true;
    for (const h of handles.fns || []) {
      try { h.dispose(); } catch (_) {}
    }
    try { handles.ctx.dispose(); } catch (_) {}
    try { handles.rt.dispose(); } catch (_) {}
  } catch (_) {}
});

function buildGuestBootstrapSource(seed, slotId) {
  return `(function () {
  'use strict';
  let a = (${seed | 0} + ${(slotId | 0) * 9973}) | 0;
  Math.random = function () {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
  try { delete globalThis.eval; } catch (_) {}
  let __simTick = 0;
  const __logs = [];
  const __registered = [];
  const __mod = { exports: {} };
  globalThis.console = {
    log: (...xs) => { if (__logs.length < 25) __logs.push(xs.map(String).join(' ').slice(0, 200)); },
    warn: (...xs) => { if (__logs.length < 25) __logs.push('[warn] ' + xs.map(String).join(' ').slice(0, 200)); },
    error: (...xs) => { if (__logs.length < 25) __logs.push('[err] ' + xs.map(String).join(' ').slice(0, 200)); },
  };
  globalThis.performance = { now() { return __simTick * 16.6667; } };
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
    POWERUP_WEAPON: ['Laser', 'FragBomb', 'GatlingGun', 'HomingMissile', 'DeathRay', 'Mines', 'RCMissile', 'WallBreaker', 'Tribullet', 'ExtendedMag'],
    registerAI(name, spec) {
      __registered.push({ name: String(name || ('slot_' + ${slotId | 0})), spec });
    },
  };

  let __spec = null;
  let __state = {};
  let __staticObs = null;

  globalThis.__qjsBridge = {
    resolve() {
      let adapterType = '';
      const exp = (globalThis.module && globalThis.module.exports) || __mod.exports;
      if (__registered.length > 0) {
        const last = __registered[__registered.length - 1];
        __spec = last.spec;
        adapterType = "TT.registerAI('" + last.name + "') -> slot_" + ${slotId | 0};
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
        __spec = { act: globalThis.act, init: typeof globalThis.init === 'function' ? globalThis.init : undefined };
        adapterType = 'global function act(obs, state)';
      } else if (typeof globalThis.think === 'function') {
        __spec = { act: globalThis.think, init: typeof globalThis.init === 'function' ? globalThis.init : undefined };
        adapterType = 'global function think(obs, state)';
      }
      if (!__spec || typeof __spec.act !== 'function') {
        return JSON.stringify({ ok: false, adapterType: '', thinkEvery: 0 });
      }
      return JSON.stringify({ ok: true, adapterType, thinkEvery: Number(__spec.thinkEvery) || 0 });
    },
    setStatic(jsonStr) {
      __staticObs = JSON.parse(jsonStr);
    },
    runInit(jsonStr) {
      const info = JSON.parse(jsonStr);
      __state = {};
      if (__spec && typeof __spec.init === 'function') {
        const res = __spec.init({ id: info.id, mode: info.mode, round: info.round, state: __state });
        if (res && typeof res.then === 'function') throw new Error('init 必须为同步函数，禁止返回 Promise / async');
      }
    },
    runAct(dynJson) {
      __simTick++;
      const o = JSON.parse(dynJson);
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
    getLogs() {
      return JSON.stringify(__logs);
    },
  };
})();`;
}

function formatQjsError(ctx, errHandle) {
  try {
    const dumped = ctx.dump(errHandle);
    if (dumped && typeof dumped === 'object') {
      const msg = dumped.message || dumped.name || JSON.stringify(dumped);
      if (/interrupted/i.test(msg)) return 'QuickJS 执行超时被强制中断 (timed out)';
      if (/out of memory/i.test(msg)) return 'QuickJS 内存分配超出 32 MiB 沙盒上限 (out of memory)';
      if (/stack overflow/i.test(msg)) return 'QuickJS 调用栈超出 256 KiB 沙盒上限 (stack overflow)';
      return msg;
    }
    return String(dumped || 'QuickJS 运行异常');
  } finally {
    try { errHandle.dispose(); } catch (_) {}
  }
}

function createQuickJSSandboxedAI(wrappedCode, slotId, seed = 1001, opts = {}) {
  const qjs = getQuickJSSync();
  const rt = qjs.newRuntime();
  rt.setMemoryLimit(opts.memoryLimitBytes || QJS_MEMORY_LIMIT_BYTES);
  rt.setMaxStackSize(opts.maxStackBytes || QJS_MAX_STACK_BYTES);
  const ctx = rt.newContext();
  const handles = { rt, ctx, fns: [], disposed: false };

  const cleanup = () => {
    if (handles.disposed) return;
    handles.disposed = true;
    for (const h of handles.fns) {
      try { h.dispose(); } catch (_) {}
    }
    handles.fns = [];
    try { ctx.dispose(); } catch (_) {}
    try { rt.dispose(); } catch (_) {}
  };

  try {
    const tLoad0 = performance.now();
    rt.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + QJS_LOAD_TIMEOUT_MS));
    const bootRes = ctx.evalCode(buildGuestBootstrapSource(seed, slotId), 'bootstrap.js');
    if (bootRes.error) throw new Error(formatQjsError(ctx, bootRes.error));
    bootRes.value.dispose();

    const codeRes = ctx.evalCode(wrappedCode, `player_slot_${slotId}.js`);
    if (codeRes.error) throw new Error(formatQjsError(ctx, codeRes.error));
    codeRes.value.dispose();
    const loadMs = Number((performance.now() - tLoad0).toFixed(3));

    const bridgeObj = ctx.getProp(ctx.global, '__qjsBridge');
    const fnResolve = ctx.getProp(bridgeObj, 'resolve');
    const fnSetStatic = ctx.getProp(bridgeObj, 'setStatic');
    const fnRunInit = ctx.getProp(bridgeObj, 'runInit');
    const fnRunAct = ctx.getProp(bridgeObj, 'runAct');
    const fnGetLogs = ctx.getProp(bridgeObj, 'getLogs');
    handles.fns.push(bridgeObj, fnResolve, fnSetStatic, fnRunInit, fnRunAct, fnGetLogs);

    const resCall = ctx.callFunction(fnResolve, bridgeObj);
    if (resCall.error) throw new Error(formatQjsError(ctx, resCall.error));
    const resolved = JSON.parse(ctx.getString(resCall.value));
    resCall.value.dispose();
    if (!resolved || !resolved.ok) {
      throw new Error('未检测到有效的控制函数：请使用 TT.registerAI(name, { act(obs, state) })、module.exports 或 function act(obs, state)。');
    }

    let lastStaticSig = '';
    const metrics = {
      loadMs,
      initMs: 0,
      ticks: 0,
      totalMs: 0,
      maxMs: 0,
      timeouts: 0,
      errors: 0,
      peakMemoryBytes: 0,
      errorSamples: [],
      lastError: null,
    };
    const priorTimeouts = Math.max(0, Number(opts?.initialTimeouts) || 0);
    let circuitTripped = priorTimeouts >= 40;

    const recordError = (phase, msg) => {
      metrics.errors += 1;
      const isTimeout = /timed out|超时/i.test(msg);
      if (isTimeout) {
        metrics.timeouts += 1;
        if (priorTimeouts + metrics.timeouts >= 40) {
          circuitTripped = true;
          metrics.lastError = '本局累计触发 40 次单帧超时，已触发算力熔断保护（余下帧静止）';
        }
      }
      if (!circuitTripped) metrics.lastError = `${phase}: ${msg}`;
      if (metrics.errorSamples.length < 5) {
        metrics.errorSamples.push({ phase, message: String(msg).slice(0, 300), timeout: isTimeout });
      }
    };

    const sampleMemory = () => {
      try {
        const memHandle = rt.computeMemoryUsage();
        const memInfo = ctx.dump(memHandle);
        memHandle.dispose();
        const used = Number(memInfo && (memInfo.memory_used_size || memInfo.malloc_size)) || 0;
        if (used > metrics.peakMemoryBytes) metrics.peakMemoryBytes = used;
      } catch (_) {}
    };

    const instance = {
      slotId,
      sandboxEngine: 'quickjs-wasm-0.32',
      adapterType: resolved.adapterType,
      thinkEvery: resolved.thinkEvery,
      metrics,
      get logs() {
        if (handles.disposed) return [];
        const r = ctx.callFunction(fnGetLogs, bridgeObj);
        if (r.error) { r.error.dispose(); return []; }
        const arr = JSON.parse(ctx.getString(r.value));
        r.value.dispose();
        return arr;
      },
      init(info) {
        if (handles.disposed) return;
        lastStaticSig = '';
        circuitTripped = priorTimeouts >= 40;
        if (circuitTripped) return;
        const t0 = performance.now();
        rt.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + QJS_INIT_TIMEOUT_MS));
        const arg = ctx.newString(JSON.stringify({ id: info.id, mode: info.mode, round: info.round }));
        const r = ctx.callFunction(fnRunInit, bridgeObj, arg);
        arg.dispose();
        metrics.initMs = Number((performance.now() - t0).toFixed(3));
        if (r.error) {
          recordError('init', formatQjsError(ctx, r.error));
        } else {
          r.value.dispose();
        }
        sampleMemory();
      },
      act(obs, buildDynFn) {
        if (handles.disposed || circuitTripped) {
          return { up: false, down: false, left: false, right: false, fire: false };
        }
        const t0 = performance.now();
        let mask = 0;
        const budgetMs = Number(opts.actTimeoutMs) || QJS_SINGLE_ACT_TIMEOUT_MS;
        try {
          const sig = `${obs.cols}x${obs.rows}:${obs.walls.length}:${obs.board.x0}:${obs.board.y0}`;
          if (sig !== lastStaticSig) {
            rt.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + 120));
            const stArg = ctx.newString(JSON.stringify({
              board: obs.board,
              cols: obs.cols,
              rows: obs.rows,
              cell: obs.cell,
              origin: obs.origin,
              maze: obs.maze,
              walls: obs.walls,
            }));
            const sr = ctx.callFunction(fnSetStatic, bridgeObj, stArg);
            stArg.dispose();
            if (sr.error) throw new Error(formatQjsError(ctx, sr.error));
            sr.value.dispose();
            lastStaticSig = sig;
          }
          rt.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + budgetMs));
          const dynPayload = buildDynFn ? buildDynFn(obs) : obs;
          const dynArg = ctx.newString(JSON.stringify(dynPayload));
          const ar = ctx.callFunction(fnRunAct, bridgeObj, dynArg);
          dynArg.dispose();
          if (ar.error) throw new Error(formatQjsError(ctx, ar.error));
          mask = ctx.getNumber(ar.value) | 0;
          ar.value.dispose();
        } catch (err) {
          recordError('act', err && err.message ? err.message : String(err));
          mask = 0;
        } finally {
          const dtMs = performance.now() - t0;
          metrics.ticks += 1;
          metrics.totalMs += dtMs;
          if (dtMs > metrics.maxMs) metrics.maxMs = dtMs;
          if (metrics.ticks === 1 || metrics.ticks % 20 === 0) sampleMemory();
        }
        return {
          up: Boolean(mask & 1),
          down: Boolean(mask & 2),
          left: Boolean(mask & 4),
          right: Boolean(mask & 8),
          fire: Boolean(mask & 16),
        };
      },
      sampleMemory,
      dispose: cleanup,
    };

    QJS_CLEANUP_REGISTRY.register(instance, handles);
    return instance;
  } catch (err) {
    cleanup();
    throw err;
  }
}

module.exports = {
  QJS_MEMORY_LIMIT_BYTES,
  QJS_MAX_STACK_BYTES,
  getQuickJSSync,
  createQuickJSSandboxedAI,
};
