'use strict';

const { parentPort } = require('worker_threads');
const { runPreflight } = require('./ai_sandbox');
const { runGame } = require('./sim_engine');

parentPort.on('message', msg => {
  const { id, type, payload } = msg;
  try {
    let result;
    if (type === 'preflight') {
      result = runPreflight(payload.code, { powerupsOn: payload.powerupsOn !== false });
    } else if (type === 'runGame') {
      result = runGame(payload, {
        onProgress(p) {
          parentPort.postMessage({ id, progress: true, ...p });
        },
      });
    } else {
      throw new Error(`Unknown worker task type: ${type}`);
    }
    parentPort.postMessage({ id, ok: true, result });
  } catch (err) {
    parentPort.postMessage({
      id,
      ok: false,
      error: err && err.stack ? err.stack : String(err),
    });
  }
});
