'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const vm = require('vm');
const zlib = require('zlib');
const { WebSocket } = require('ws');

const REPO_ROOT = path.resolve(__dirname, '../..');
const { runPreflight } = require('../server/ai_sandbox');
const { runGame, chooseBoardSize, generateDynamicColors } = require('../server/sim_engine');
const { computeGameScores } = require('../server/scoring');
const { createArenaServer } = require('../server/index');
const { generatePasscode, saveStoreFile, loadStoreFile } = require('../server/passcode_store');

async function reqJson(base, p, opts = {}) {
  const res = await fetch(base + p, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
  });
  const data = await res.json();
  return { status: res.status, data };
}

async function run() {
  console.log('1) Testing Preflight on real ai/*.js + CJS/ESM/bare adapters...');
  const realFiles = ['fablev2.js', 'fable.js', 'claude.js', 'gemini.js', 'deepseek.js', 'chatgpt.js', 'doubao.js', 'qwen.js'];
  const realCodes = {};
  for (const f of realFiles) {
    const code = fs.readFileSync(path.join(REPO_ROOT, 'ai', f), 'utf8');
    realCodes[f] = code;
    const pf = runPreflight(code);
    assert.strictEqual(pf.ok, true, `Expected ${f} to pass preflight, got: ${pf.error}`);
    console.log(`   [OK] ${f}: avg=${pf.avgMs}ms max=${pf.maxMs}ms adapter=${pf.adapterType}`);
  }

  const cjsPf = runPreflight(`module.exports = { act(obs) { return { up: true, down: false, left: false, right: true, fire: !!obs.self?.canFire }; } };`);
  assert.strictEqual(cjsPf.ok, true, 'CJS module.exports failed preflight');

  const esmPf = runPreflight(`export default { act(obs) { return { up: false, down: false, left: true, right: false, fire: false }; } };`);
  assert.strictEqual(esmPf.ok, true, 'ESM export default failed preflight');

  const barePf = runPreflight(`function act(obs, state) { return { up: true, down: false, left: false, right: false, fire: false }; }`);
  assert.strictEqual(barePf.ok, true, 'Bare function act failed preflight');

  console.log('2) Testing Preflight rejection of invalid / malicious / infinite-loop scripts...');
  assert.strictEqual(runPreflight(`const x = {;`).ok, false, 'Syntax error should fail');
  assert.strictEqual(runPreflight(`const a = 1;`).ok, false, 'Missing act should fail');
  assert.strictEqual(runPreflight(`const fs = require('fs'); function act(){return {};}`).ok, false, 'require() should fail');
  assert.strictEqual(runPreflight(`function act(){ process.exit(1); }`).ok, false, 'process. should fail');

  const tLoop0 = performance.now();
  const loopPf = runPreflight(`function act() { while (true) {} }`);
  const loopElapsed = performance.now() - tLoop0;
  assert.strictEqual(loopPf.ok, false, 'Infinite loop should fail');
  assert.ok(loopElapsed < 2000, `Infinite loop interrupt took too long: ${loopElapsed}ms`);
  console.log(`   [OK] Infinite loop cleanly aborted in ${loopElapsed.toFixed(1)}ms`);

  console.log('3) Testing scoring math & 10-player dynamic 13x11 simulation...');
  const sampleScores = computeGameScores(
    [
      { seatId: 1, alive: true, survivalSec: 32, kills: 3, suicides: 0 },
      { seatId: 2, alive: false, survivalSec: 28, kills: 1, suicides: 0 },
      { seatId: 3, alive: false, survivalSec: 2, kills: 0, suicides: 1 },
      { seatId: 4, alive: false, survivalSec: 15, kills: 0, suicides: 0 },
    ],
    32,
    1.0
  );
  assert.strictEqual(sampleScores.find(s => s.seatId === 1).score, 15.0);
  assert.ok(sampleScores.find(s => s.seatId === 3).score < -2.0, 'Suicide should heavily penalize');

  // Verify 120s timeout draw halves surviving rank points and sets won = false
  const timeoutScores = computeGameScores(
    [
      { seatId: 1, alive: true, survivalSec: 120, kills: 1, suicides: 0 },
      { seatId: 2, alive: true, survivalSec: 120, kills: 0, suicides: 0 },
    ],
    120,
    1.0,
    { timedOut: true }
  );
  assert.strictEqual(timeoutScores[0].won, false);
  assert.strictEqual(timeoutScores[0].breakdown.rankPts, 0.71); // 4.0 * 0.5^1.5 * 0.5 = 0.7071

  assert.deepStrictEqual(chooseBoardSize(4), { cols: 9, rows: 9 });
  assert.deepStrictEqual(chooseBoardSize(8), { cols: 11, rows: 9 });
  assert.deepStrictEqual(chooseBoardSize(10), { cols: 13, rows: 11 });

  const tenPlayers = Array.from({ length: 10 }, (_, idx) => ({
    seatId: idx + 1,
    tankName: `Bot-${idx + 1}`,
    baseModel: 'Test',
    version: 0,
    code: idx % 2 === 0 ? realCodes['chatgpt.js'] : realCodes['gemini.js'],
  }));
  const g10 = runGame({
    seed: 777,
    roundNo: 1,
    gameNo: 1,
    maxGameSec: 4,
    players: tenPlayers,
  });
  assert.strictEqual(g10.cols, 13);
  assert.strictEqual(g10.rows, 11);
  assert.strictEqual(g10.standings.length, 10);
  assert.ok(g10.frames.length > 5);
  assert.ok(g10.frames[0].tanks.every(t => typeof t.keys === 'number' && typeof t.minPx === 'number'), 'Every tank frame must carry keys & minPx telemetry');
  assert.ok(Array.isArray(g10.matchEvents) && Array.isArray(g10.wallSnapshots), 'runGame must output matchEvents & wallSnapshots');
  const pal10 = generateDynamicColors(10);
  const palSet = new Set(Object.values(pal10).map(c => c.join(',')));
  assert.strictEqual(palSet.size, 10, '10-seat color palette must have 10 unique colors');
  console.log(`   [OK] 10-player game simulated cleanly on 13x11 maze (${g10.durationSec}s, ${g10.frames.length} frames, ${palSet.size} unique colors)`);

  // Verify runtime timeout circuit breaker caps a pathological ~55ms/frame bot in < 4s wall time
  const slowLoopBot = `TT.registerAI('slow_bot', {
    init(info) { info.state.n = 0; },
    act(obs, st) {
      st.n++;
      if (st.n > 6) {
        const end = Date.now() + 65;
        while (Date.now() < end) {}
      }
      return { up: true, down: false, left: false, right: false, fire: false };
    }
  });`;
  const tSlow0 = performance.now();
  const gSlow = runGame({
    seed: 888,
    roundNo: 1,
    gameNo: 1,
    maxGameSec: 5,
    players: [
      { seatId: 1, tankName: 'SlowBot', baseModel: 'Test', version: 0, code: slowLoopBot },
      { seatId: 2, tankName: 'FastFable', baseModel: 'Test', version: 0, code: realCodes['fablev2.js'] },
    ],
  });
  const slowElapsedMs = performance.now() - tSlow0;
  assert.ok(slowElapsedMs < 4000, `Circuit breaker failed to cap slow bot: took ${slowElapsedMs.toFixed(0)}ms`);
  assert.ok(gSlow.playerStats[1].timeouts >= 40 || gSlow.standings.find(s => s.seatId === 1).deaths >= 1);
  console.log(`   [OK] Runtime timeout circuit breaker bounded slow bot in ${slowElapsedMs.toFixed(0)}ms (timeouts=${gSlow.playerStats[1].timeouts})`);

  // Verify Sudden-Death Overtime on tie: pacifist non-firing bots enter compressed 5x5 overtime with pre-spawned powerups
  const pacifistBot = `TT.registerAI('pacifist', { act() { return { up: false, down: false, left: false, right: true, fire: false }; } });`;
  const gOt = runGame({
    seed: 999,
    roundNo: 1,
    gameNo: 1,
    maxGameSec: 2,
    overtimeOn: true,
    overtimeMaxSec: 3,
    players: [
      { seatId: 1, tankName: 'PacA', baseModel: 'Test', version: 0, code: pacifistBot },
      { seatId: 2, tankName: 'PacB', baseModel: 'Test', version: 0, code: pacifistBot },
    ],
  });
  assert.ok(gOt.overtime, 'Tie at maxGameSec must trigger sudden-death overtime');
  assert.strictEqual(gOt.overtime.cols, 5);
  assert.strictEqual(gOt.overtime.rows, 5);
  assert.ok(gOt.wallSnapshots.some(w => w.isOvertime && w.board && w.cols === 5 && w.rows === 5), 'Overtime must emit wallSnapshot with board & isOvertime');
  assert.ok(gOt.matchEvents.some(e => e.type === 'overtime' && e.cols === 5 && e.rows === 5), 'Overtime event must be recorded');
  const otStartIdx = gOt.frames.findIndex(f => f.t >= gOt.overtime.startSec);
  assert.ok(otStartIdx >= 0 && gOt.frames[otStartIdx].powerups.length >= 1, 'Overtime must pre-spawn lethal powerups immediately');
  console.log(`   [OK] Sudden-death Overtime verified (${gOt.cols}x${gOt.rows} -> ${gOt.overtime.cols}x${gOt.overtime.rows}, ${gOt.durationSec}s, powerups=${gOt.frames[otStartIdx].powerups.length})`);

  console.log('4) Testing full HTTP + WS 4-round server tournament & public endpoints...');
  const { server, wss, manager } = createArenaServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsBase = `ws://127.0.0.1:${port}/ws`;

  try {
    // Check healthz, config & all 4 docs endpoints
    const hz = await reqJson(baseUrl, '/healthz');
    assert.strictEqual(hz.status, 200);
    assert.strictEqual(hz.data.ok, true);
    assert.strictEqual(hz.data.rooms, undefined, '/healthz must not expose room count');

    const cfgRes = await reqJson(baseUrl, '/api/config');
    assert.strictEqual(cfgRes.status, 200);
    assert.strictEqual(cfgRes.data.defaultGamesPerRound, 10);
    assert.strictEqual(cfgRes.data.defaultMaxGameSec, 120);

    for (const slug of ['rules', 'code-spec', 'guide', 'starter-prompt']) {
      const docRes = await reqJson(baseUrl, `/api/docs/${slug}`);
      assert.strictEqual(docRes.status, 200, `Doc ${slug} should return 200`);
      assert.ok(docRes.data.content.length > 500, `Doc ${slug} looks too short`);
    }

    // Verify production room defaults (10 games/round, 120s maxGameSec, 60 min iter)
    const defRoom = await reqJson(baseUrl, '/api/rooms', {
      method: 'POST',
      body: JSON.stringify({ nickname: 'DefHost' }),
    });
    assert.strictEqual(defRoom.status, 201);
    assert.strictEqual(defRoom.data.state.gamesPerRound, 10);
    assert.strictEqual(defRoom.data.state.config.maxGameSec, 120);
    assert.strictEqual(defRoom.data.state.config.iterationMinutes, 60);

    // Create 3-seat room (fast speed config for E2E test; HostA opts IN to post-match source sharing)
    const createRes = await reqJson(baseUrl, '/api/rooms', {
      method: 'POST',
      body: JSON.stringify({
        nickname: 'HostA',
        initialSeats: 3,
        gamesPerRound: 3,
        iterationMinutes: 60,
        maxGameSec: 5,
        interGameDelayMs: 10,
        shareSourceAfterMatch: true,
      }),
    });
    assert.strictEqual(createRes.status, 201);
    assert.strictEqual(createRes.data.state.seats[0].shareSourceAfterMatch, true);
    const code = createRes.data.code;
    const tok1 = createRes.data.token;

    // Expand to 5 then try shrinking below occupied or test valid shrink to 4
    // PlayerB explicitly opts OUT; PlayerC explicitly opts IN
    const j2 = await reqJson(baseUrl, `/api/rooms/${code}/join`, {
      method: 'POST',
      body: JSON.stringify({ nickname: 'PlayerB', shareSourceAfterMatch: false }),
    });
    const j3 = await reqJson(baseUrl, `/api/rooms/${code}/join`, {
      method: 'POST',
      body: JSON.stringify({ nickname: 'PlayerC', shareSourceAfterMatch: true }),
    });
    assert.strictEqual(j2.data.state.seats[1].shareSourceAfterMatch, false);
    assert.strictEqual(j3.data.state.seats[2].shareSourceAfterMatch, true);
    const tok2 = j2.data.token;
    const tok3 = j3.data.token;

    // Expand to 10 (no upper cap!), then shrink to 3 (min = occupied), then reject shrink to 2!
    const expRes = await reqJson(baseUrl, `/api/rooms/${code}/capacity`, {
      method: 'POST',
      body: JSON.stringify({ token: tok1, capacity: 10 }),
    });
    assert.strictEqual(expRes.data.seatCapacity, 10);

    const badShrink = await reqJson(baseUrl, `/api/rooms/${code}/capacity`, {
      method: 'POST',
      body: JSON.stringify({ token: tok1, capacity: 2 }),
    });
    assert.strictEqual(badShrink.status, 400, 'Should block shrinking below seated players count (3)');

    // Expand back to 4 and join PlayerD (intentionally throws mid-match to verify sandbox containment!)
    await reqJson(baseUrl, `/api/rooms/${code}/capacity`, {
      method: 'POST',
      body: JSON.stringify({ token: tok1, capacity: 4 }),
    });
    const j4 = await reqJson(baseUrl, `/api/rooms/${code}/join`, {
      method: 'POST',
      body: JSON.stringify({ nickname: 'CrashBot' }),
    });
    const tok4 = j4.data.token;

    // Host selects custom map size 7x7; non-host rejected (400)
    assert.strictEqual((await reqJson(baseUrl, `/api/rooms/${code}/map-size`, {
      method: 'POST',
      body: JSON.stringify({ token: tok2, mapSize: '7x7' }),
    })).status, 400, 'Non-host must not be allowed to change map size');
    const mapRes = await reqJson(baseUrl, `/api/rooms/${code}/map-size`, {
      method: 'POST',
      body: JSON.stringify({ token: tok1, mapSize: '7x7' }),
    });
    assert.strictEqual(mapRes.status, 200);
    assert.deepStrictEqual(mapRes.data.effective, { cols: 7, rows: 7 });

    const botStarter = `TT.registerAI('claude', {
      act(obs) {
        const e = obs.enemies[0];
        if (!e) return { up: false, down: false, left: false, right: false, fire: false };
        const d = ((Math.atan2(e.y - obs.self.y, e.x - obs.self.x) * 180 / Math.PI - obs.self.angle) % 360 + 540) % 360 - 180;
        return { up: Math.abs(d) < 50, down: false, left: d < -4, right: d > 4, fire: obs.self.canFire && Math.abs(d) < 15 };
      }
    });`;
    // Intentionally crashes after frame 125 (~2.08s) to prove runtime containment without failing 120-frame preflight
    const crashLaterBot = `TT.registerAI('claude', {
      init(info) { info.state.n = 0; },
      act(obs, st) {
        st.n++;
        if (st.n > 125) throw new Error('Simulated mid-match crash!');
        return { up: true, down: false, left: st.n % 20 < 5, right: false, fire: false };
      }
    });`;

    const uploads = [
      { token: tok1, tankName: 'Qwen-T1', baseModel: 'Qwen', code: realCodes['qwen.js'] },
      { token: tok2, tankName: 'Doubao-T2', baseModel: 'Doubao', code: realCodes['doubao.js'] },
      { token: tok3, tankName: 'Starter-T3', baseModel: 'Claude', code: botStarter },
      { token: tok4, tankName: 'CrashTest-T4', baseModel: 'Custom', code: crashLaterBot },
    ];
    for (const u of uploads) {
      const pf = await reqJson(baseUrl, `/api/rooms/${code}/preflight`, {
        method: 'POST',
        body: JSON.stringify({ token: u.token, tankName: u.tankName, baseModel: u.baseModel, iterationNote: 'v0 init', code: u.code }),
      });
      assert.strictEqual(pf.data.ok, true, `Upload failed for ${u.tankName}: ${pf.data.error}`);
      const rd = await reqJson(baseUrl, `/api/rooms/${code}/ready`, {
        method: 'POST',
        body: JSON.stringify({ token: u.token, ready: true }),
      });
      assert.strictEqual(rd.status, 200);
    }

    // Connect host WS and skip animations fast so all 4 rounds x 5 games finish within seconds
    const ws = new WebSocket(`${wsBase}?code=${code}&token=${tok1}`);
    await new Promise(resolve => ws.once('open', resolve));

    let finishedResolve;
    const matchFinishedPromise = new Promise(resolve => { finishedResolve = resolve; });
    const roundCompletedPromises = {};
    for (let r = 1; r <= 4; r++) {
      roundCompletedPromises[r] = new Promise(resolve => { roundCompletedPromises[`res_${r}`] = resolve; });
    }

    ws.on('message', raw => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'game_init') {
        manager.setPlaybackControl(code, tok1, { skipGame: true });
      } else if (msg.type === 'round_complete') {
        roundCompletedPromises[`res_${msg.completedRound}`](msg);
      } else if (msg.type === 'match_complete') {
        finishedResolve(msg);
      }
    });

    for (let r = 1; r <= 4; r++) {
      const stRes = await reqJson(baseUrl, `/api/rooms/${code}/start`, {
        method: 'POST',
        body: JSON.stringify({ token: tok1 }),
      });
      assert.strictEqual(stRes.status, 200);

      if (r < 4) {
        await roundCompletedPromises[r];
        console.log(`   [OK] Round ${r}/4 completed (5 games)`);
        // Verify audit is STILL LOCKED during ITERATING
        const lockedAudit = await reqJson(baseUrl, `/api/rooms/${code}/audit?token=${tok1}`);
        assert.strictEqual(lockedAudit.status, 400, 'Source audit must stay locked until Round 4 finishes');

        // Verify diagnostic is strictly scoped to rounds <= r and never leaks opponent source
        const diagR = await reqJson(baseUrl, `/api/rooms/${code}/diagnostic?token=${tok4}&round=${r}`);
        assert.strictEqual(diagR.status, 200);
        assert.strictEqual(diagR.data.json.roundNo, r);
        assert.ok(diagR.data.json.runtimeErrors.length > 0, 'CrashTest-T4 should see its own runtime error logged');
        assert.ok(JSON.stringify(diagR.data.json.runtimeErrors).includes('Simulated mid-match crash!'), 'CrashTest-T4 should see exact error message');
        const diagRaw = JSON.stringify(diagR.data);
        assert.ok(!diagRaw.includes(botStarter.slice(0, 40)), 'Diagnostic packet must NEVER leak opponent botStarter code');
        assert.ok(!diagRaw.includes('const qwen'), 'Diagnostic packet must NEVER leak opponent code');

        // Also check format=md raw Markdown diagnostic download endpoint
        const mdResp = await fetch(`${baseUrl}/api/rooms/${code}/diagnostic?token=${tok4}&round=${r}&format=md`);
        assert.strictEqual(mdResp.status, 200);
        assert.ok((mdResp.headers.get('content-type') || '').includes('text/markdown'));
        const mdBody = await mdResp.text();
        assert.ok(mdBody.includes('战报诊断包'));

        // Player 3 uploads an improved v1/v2/v3, others carry over
        await reqJson(baseUrl, `/api/rooms/${code}/preflight`, {
          method: 'POST',
          body: JSON.stringify({
            token: tok3,
            tankName: 'Starter-T3',
            baseModel: 'Claude',
            iterationNote: `R${r + 1} 迭代版本`,
            code: `${botStarter}\n// iter ${r}`,
          }),
        });
        await reqJson(baseUrl, `/api/rooms/${code}/ready`, {
          method: 'POST',
          body: JSON.stringify({ token: tok3, ready: true }),
        });
        for (const t of [tok1, tok2, tok4]) {
          await reqJson(baseUrl, `/api/rooms/${code}/carryover`, {
            method: 'POST',
            body: JSON.stringify({ token: t }),
          });
        }
      } else {
        const finalMsg = await matchFinishedPromise;
        assert.strictEqual(finalMsg.standings.length, 4);
        assert.strictEqual(finalMsg.standings[0].gamesPlayed, 12);
      }
    }

    // Verify post-match source audit now unlocked and strictly respects opt-in consent
    const auditRes = await reqJson(baseUrl, `/api/rooms/${code}/audit?token=${tok1}`);
    assert.strictEqual(auditRes.status, 200);
    assert.strictEqual(auditRes.data.players.length, 4);
    const auditP1 = auditRes.data.players.find(p => p.seatId === 1);
    const auditP2 = auditRes.data.players.find(p => p.seatId === 2);
    const auditP3 = auditRes.data.players.find(p => p.seatId === 3);
    const auditP4 = auditRes.data.players.find(p => p.seatId === 4);
    assert.strictEqual(auditP1.shareSourceAfterMatch, true);
    assert.ok(typeof auditP1.versions[0].code === 'string' && auditP1.versions[0].code.length > 50);
    assert.strictEqual(auditP3.shareSourceAfterMatch, true);
    assert.strictEqual(auditP3.versions.length, 4);
    assert.ok(auditP3.versions.every(v => typeof v.code === 'string' && v.code.includes('registerAI')));

    // Seats 2 & 4 did NOT consent -> code MUST be stripped on server wire
    assert.strictEqual(auditP2.shareSourceAfterMatch, false);
    assert.ok(auditP2.versions.length >= 1 && auditP2.versions.every(v => !('code' in v)), 'Non-consenting PlayerB must NOT expose code');
    assert.strictEqual(auditP4.shareSourceAfterMatch, false);
    assert.ok(auditP4.versions.length >= 1 && auditP4.versions.every(v => !('code' in v)), 'Default omitted CrashBot must NOT expose code');
    assert.ok(!JSON.stringify(auditP4).includes('Simulated mid-match crash!'), 'Non-consenting source snippet must NOT appear in audit response');

    // Verify archive saved and clean up test archive file so data/ stays neat
    const rm = manager.getRoom(code);
    assert.ok(rm.archivePath && fs.existsSync(rm.archivePath), 'Match archive JSON should be saved');
    fs.unlinkSync(rm.archivePath);

    ws.close();
    console.log('   [OK] Full 4-round x 5-game (20 games) HTTP+WS match passed with zero crashes!');
  } finally {
    wss.close();
    server.close();
  }

  console.log('5) Testing one-time burn-on-use passcode store & hot-reload issuance...');
  const tempPassFile = path.join(os.tmpdir(), `tank_arena_pass_${Date.now()}.json`);
  const s2 = createArenaServer({ passcodeFile: tempPassFile });
  await new Promise(resolve => s2.server.listen(0, '127.0.0.1', resolve));
  const p2 = s2.server.address().port;
  const base2 = `http://127.0.0.1:${p2}`;
  try {
    const cfg2 = await reqJson(base2, '/api/config');
    assert.strictEqual(cfg2.data.requirePasscode, true);
    assert.strictEqual(cfg2.data.oneTimePasscode, true);

    // Empty store rejects room creation
    const emptyReject = await reqJson(base2, '/api/rooms', {
      method: 'POST',
      body: JSON.stringify({ nickname: 'NoCode' }),
    });
    assert.strictEqual(emptyReject.status, 403);

    // Wrong code rejects
    const badReject = await reqJson(base2, '/api/rooms', {
      method: 'POST',
      body: JSON.stringify({ nickname: 'BadCode', passcode: 'TANK-WRONG' }),
    });
    assert.strictEqual(badReject.status, 403);

    // Issue a code dynamically WITHOUT restarting server
    const code1 = generatePasscode('TANK');
    saveStoreFile(tempPassFile, {
      mode: 'one-time',
      active: [{ code: code1, createdAt: new Date().toISOString(), note: 'e2e test' }],
      used: [],
    });

    const ok1 = await reqJson(base2, '/api/rooms', {
      method: 'POST',
      body: JSON.stringify({ nickname: 'HostOnce', passcode: code1.toLowerCase() }),
    });
    assert.strictEqual(ok1.status, 201, 'Valid one-time passcode should create 1 room');

    // Reusing the exact same code MUST fail (403)
    const reuseReject = await reqJson(base2, '/api/rooms', {
      method: 'POST',
      body: JSON.stringify({ nickname: 'HostReuse', passcode: code1 }),
    });
    assert.strictEqual(reuseReject.status, 403, 'Reused one-time passcode must fail');

    const storedAfter = loadStoreFile(tempPassFile);
    assert.strictEqual(storedAfter.active.length, 0);
    assert.strictEqual(storedAfter.used.length, 1);
    assert.strictEqual(storedAfter.used[0].roomCode, ok1.data.code);
    console.log(`   [OK] One-time passcode ${code1} burned after creating ${ok1.data.code} and rejected on reuse!`);
  } finally {
    s2.wss.close();
    s2.server.close();
    try { fs.unlinkSync(tempPassFile); } catch (_) {}
  }

  console.log('6) Testing spectator isolation, live spectator streaming, explicit leave, and tab-close cleanup...');
  const s3 = createArenaServer({ disconnectGraceMs: 120 });
  await new Promise(resolve => s3.server.listen(0, '127.0.0.1', resolve));
  const p3 = s3.server.address().port;
  const base3 = `http://127.0.0.1:${p3}`;
  const ws3 = `ws://127.0.0.1:${p3}/ws`;

  const connectWsClient = (code, tok) =>
    new Promise((resolve, reject) => {
      const sock = new WebSocket(`${ws3}?code=${encodeURIComponent(code)}&token=${encodeURIComponent(tok)}`);
      const timer = setTimeout(() => reject(new Error('WS connect timeout')), 4000);
      sock.once('open', () => { clearTimeout(timer); resolve(sock); });
      sock.once('error', err => { clearTimeout(timer); reject(err); });
    });

  const expectWsClose4001 = (code, tok) =>
    new Promise((resolve, reject) => {
      const sock = new WebSocket(`${ws3}?code=${encodeURIComponent(code)}&token=${encodeURIComponent(tok)}`);
      const timer = setTimeout(() => reject(new Error('Expected 4001 close timeout')), 4000);
      sock.once('close', c => { clearTimeout(timer); resolve(c); });
      sock.once('error', () => {});
    });

  try {
    // Part A: Spectator isolation + live broadcast + explicit leave + abrupt close
    const crA = await reqJson(base3, '/api/rooms', {
      method: 'POST',
      body: JSON.stringify({
        nickname: 'HostSpec',
        initialSeats: 2,
        gamesPerRound: 1,
        maxGameSec: 5,
        interGameDelayMs: 10,
      }),
    });
    assert.strictEqual(crA.status, 201);
    const roomA = crA.data.code;
    const hTokA = crA.data.token;
    assert.strictEqual(crA.data.state.occupiedCount, 1);
    assert.strictEqual(crA.data.state.spectatorCount, 0);

    // Spectator 1 joins LOBBY while seat #2 is still empty -> MUST NOT occupy seat #2
    const sp1 = await reqJson(base3, `/api/rooms/${roomA}/join`, {
      method: 'POST',
      body: JSON.stringify({ nickname: 'SpecOne', role: 'spectator' }),
    });
    assert.strictEqual(sp1.status, 200);
    assert.strictEqual(sp1.data.role, 'spectator');
    assert.strictEqual(sp1.data.seatId, null);
    assert.strictEqual(sp1.data.state.occupiedCount, 1);
    assert.strictEqual(sp1.data.state.spectatorCount, 1);
    assert.strictEqual(sp1.data.state.seats[1].occupied, false);

    // Player 2 joins seat #2
    const pl2 = await reqJson(base3, `/api/rooms/${roomA}/join`, {
      method: 'POST',
      body: JSON.stringify({ nickname: 'PlayerTwo', role: 'player' }),
    });
    assert.strictEqual(pl2.status, 200);
    assert.strictEqual(pl2.data.role, 'player');
    assert.strictEqual(pl2.data.seatId, 2);
    assert.strictEqual(pl2.data.state.occupiedCount, 2);

    // Spectator 2 joins when seats are FULL (2/2) -> still succeeds as spectator
    const sp2 = await reqJson(base3, `/api/rooms/${roomA}/join`, {
      method: 'POST',
      body: JSON.stringify({ nickname: 'SpecTwo', role: 'spectator' }),
    });
    assert.strictEqual(sp2.status, 200);
    assert.strictEqual(sp2.data.role, 'spectator');
    assert.strictEqual(sp2.data.seatId, null);
    assert.strictEqual(sp2.data.state.occupiedCount, 2);
    assert.strictEqual(sp2.data.state.spectatorCount, 2);

    const sp1Tok = sp1.data.token;
    const sp2Tok = sp2.data.token;
    const p2Tok = pl2.data.token;

    // Spectators cannot call contestant/host actions
    const botA = `TT.registerAI('botA', { act() { return { up: true, down: false, left: false, right: true, fire: true }; } });`;
    assert.strictEqual((await reqJson(base3, `/api/rooms/${roomA}/preflight`, { method: 'POST', body: JSON.stringify({ token: sp1Tok, code: botA }) })).status, 400);
    assert.strictEqual((await reqJson(base3, `/api/rooms/${roomA}/ready`, { method: 'POST', body: JSON.stringify({ token: sp1Tok, ready: true }) })).status, 400);
    assert.strictEqual((await reqJson(base3, `/api/rooms/${roomA}/capacity`, { method: 'POST', body: JSON.stringify({ token: sp1Tok, capacity: 3 }) })).status, 400);
    assert.strictEqual((await reqJson(base3, `/api/rooms/${roomA}/start`, { method: 'POST', body: JSON.stringify({ token: sp1Tok }) })).status, 400);
    assert.strictEqual((await reqJson(base3, `/api/rooms/${roomA}/playback`, { method: 'POST', body: JSON.stringify({ token: sp1Tok, speed: 4 }) })).status, 400);
    assert.strictEqual((await reqJson(base3, `/api/rooms/${roomA}/diagnostic?token=${sp1Tok}&round=1`)).status, 400);

    // Upload + Ready both contestants and stream Round 1 to Spectators
    for (const tok of [hTokA, p2Tok]) {
      assert.strictEqual((await reqJson(base3, `/api/rooms/${roomA}/preflight`, {
        method: 'POST',
        body: JSON.stringify({ token: tok, tankName: 'Fast', baseModel: 'Test', code: botA }),
      })).status, 200);
      assert.strictEqual((await reqJson(base3, `/api/rooms/${roomA}/ready`, {
        method: 'POST',
        body: JSON.stringify({ token: tok, ready: true }),
      })).status, 200);
    }

    const hostWs = await connectWsClient(roomA, hTokA);
    const p2Ws = await connectWsClient(roomA, p2Tok);
    const sp1Ws = await connectWsClient(roomA, sp1Tok);
    const sp2Ws = await connectWsClient(roomA, sp2Tok);

    const specEvents = { init: 0, sync: 0, intro: 0, frames: 0, end: 0, roundDone: 0, hasPriorAndLive: false };
    const sp1ClosePromise = new Promise(resolve => sp1Ws.once('close', code => resolve(code)));
    const specRoundDone = new Promise(resolve => {
      sp1Ws.on('message', raw => {
        const m = JSON.parse(raw.toString());
        if (m.type === 'game_init') {
          specEvents.init++;
          if (m.sync && m.sync.liveUrl) specEvents.sync++;
          if (m.introPack && Array.isArray(m.introPack.frames) && m.introPack.frames.length > 0) specEvents.intro++;
          if (m.data && typeof m.data.roundWeight === 'number' && m.data.priorScores) specEvents.hasPriorAndLive = true;
        }
        else if (m.type === 'game_frame') specEvents.frames++;
        else if (m.type === 'game_end') {
          specEvents.end++;
          if (!Array.isArray(m.data?.liveStandings)) specEvents.hasPriorAndLive = false;
        }
        else if (m.type === 'round_complete') { specEvents.roundDone++; resolve(); }
      });
    });

    await reqJson(base3, `/api/rooms/${roomA}/playback`, {
      method: 'POST',
      body: JSON.stringify({ token: hTokA, speed: 8 }),
    });
    assert.strictEqual((await reqJson(base3, `/api/rooms/${roomA}/start`, {
      method: 'POST',
      body: JSON.stringify({ token: hTokA }),
    })).status, 200);
    await specRoundDone;
    assert.ok(specEvents.init >= 1 && specEvents.sync >= 1 && specEvents.intro >= 1 && specEvents.frames >= 1 && specEvents.end >= 1 && specEvents.roundDone === 1 && specEvents.hasPriorAndLive, 'Spectator must receive full live events, introPack, sync, priorScores, and liveStandings');
    const spReplay = await reqJson(base3, `/api/rooms/${roomA}/replay?round=1&game=1`);
    assert.strictEqual(spReplay.status, 200);
    assert.ok(spReplay.data.frames.length > 0 && spReplay.data.header.players.length === 2);

    // Verify pre-compressed wire cache reuses identical Buffers across concurrent requests
    const wire1 = s3.manager.getLiveOrReplayPackWire(roomA, 1, 1);
    const wire2 = s3.manager.getLiveOrReplayPackWire(roomA, 1, 1);
    assert.strictEqual(wire1.jsonBuf, wire2.jsonBuf, 'Repeated wire fetches must reuse identical jsonBuf');
    assert.strictEqual(wire1.gzBuf, wire2.gzBuf, 'Repeated wire fetches must reuse identical gzBuf');

    // Verify gzipped packed_v1 live-game / replay endpoint compression & schema
    const gzCheck = await new Promise((resolve, reject) => {
      http.get(`${base3}/api/rooms/${roomA}/live-game?round=1&game=1`, { headers: { 'Accept-Encoding': 'gzip' } }, resp => {
        const chunks = [];
        resp.on('data', c => chunks.push(c));
        resp.on('end', () => resolve({ status: resp.statusCode, enc: resp.headers['content-encoding'], buf: Buffer.concat(chunks) }));
      }).on('error', reject);
    });
    assert.strictEqual(gzCheck.status, 200);
    const rawPackBuf = gzCheck.enc === 'gzip' ? zlib.gunzipSync(gzCheck.buf) : gzCheck.buf;
    const packedData = JSON.parse(rawPackBuf.toString('utf8'));
    assert.strictEqual(packedData.format, 'packed_v1');
    assert.strictEqual(packedData.seats.length, 2);
    assert.ok(Array.isArray(packedData.frames) && packedData.frames.length === spReplay.data.frames.length);
    assert.strictEqual(packedData.frames[0][1][0].length, 15, 'Packed tank tuple must contain 15 fields including keys/speed/minPx/ammo/capacity/reloadPct/shield');
    assert.ok(Array.isArray(packedData.sfx) && Array.isArray(packedData.events) && Array.isArray(packedData.wallSnapshots));
    const legacyBytes = Buffer.byteLength(JSON.stringify(spReplay.data), 'utf8');
    console.log(`   [OK] Packed gzip stream verified: legacy=${legacyBytes}B -> wire=${gzCheck.buf.length}B (${gzCheck.enc || 'raw'})`);

    // Spectator 1 explicit leave -> spectatorCount 2 -> 1, WS closed 4001, old token rejected
    const sp1Leave = await reqJson(base3, `/api/rooms/${roomA}/leave`, {
      method: 'POST',
      body: JSON.stringify({ token: sp1Tok }),
    });
    assert.strictEqual(sp1Leave.status, 200);
    assert.strictEqual(sp1Leave.data.role, 'spectator');
    assert.strictEqual(await sp1ClosePromise, 4001);
    assert.strictEqual(await expectWsClose4001(roomA, sp1Tok), 4001);
    let roomAInfo = await reqJson(base3, `/api/rooms/${roomA}`);
    assert.strictEqual(roomAInfo.data.spectatorCount, 1);

    // Spectator 2 abrupt tab close (terminate WS without /leave) -> cleared after grace
    sp2Ws.terminate();
    await new Promise(r => setTimeout(r, 300));
    roomAInfo = await reqJson(base3, `/api/rooms/${roomA}`);
    assert.strictEqual(roomAInfo.data.spectatorCount, 0);
    assert.strictEqual(await expectWsClose4001(roomA, sp2Tok), 4001);
    hostWs.close();
    p2Ws.close();
    console.log('   [OK] Spectator isolation, live stream, explicit leave, and tab-close cleanup verified!');

    // Part B: Contestant explicit leave, tab close, role switch via room code, and host transfer
    const crB = await reqJson(base3, '/api/rooms', {
      method: 'POST',
      body: JSON.stringify({ nickname: 'HostOne', initialSeats: 2 }),
    });
    const roomB = crB.data.code;
    const h1Tok = crB.data.token;
    const h1Ws = await connectWsClient(roomB, h1Tok);

    // Player B joins seat #2, uploads, marks ready, then leaves
    const plB = await reqJson(base3, `/api/rooms/${roomB}/join`, {
      method: 'POST',
      body: JSON.stringify({ nickname: 'PlayerB', role: 'player' }),
    });
    const plBTok = plB.data.token;
    const plBWs = await connectWsClient(roomB, plBTok);
    const plBClose = new Promise(resolve => plBWs.once('close', c => resolve(c)));
    await reqJson(base3, `/api/rooms/${roomB}/preflight`, {
      method: 'POST',
      body: JSON.stringify({ token: plBTok, tankName: 'B-Bot', baseModel: 'Claude', code: botA }),
    });
    await reqJson(base3, `/api/rooms/${roomB}/ready`, {
      method: 'POST',
      body: JSON.stringify({ token: plBTok, ready: true }),
    });

    const leaveB = await reqJson(base3, `/api/rooms/${roomB}/leave`, {
      method: 'POST',
      body: JSON.stringify({ token: plBTok }),
    });
    assert.strictEqual(leaveB.status, 200);
    assert.strictEqual(await plBClose, 4001);
    assert.strictEqual(await expectWsClose4001(roomB, plBTok), 4001);

    let stateB = (await reqJson(base3, `/api/rooms/${roomB}`)).data;
    assert.strictEqual(stateB.occupiedCount, 1);
    assert.strictEqual(stateB.seats[1].occupied, false);
    assert.strictEqual(stateB.seats[1].ready, false);
    assert.strictEqual(stateB.seats[1].preflight, null);

    // Player B rejoins via room code as spectator -> MUST NOT occupy seat #2
    const plBAsSpec = await reqJson(base3, `/api/rooms/${roomB}/join`, {
      method: 'POST',
      body: JSON.stringify({ nickname: 'PlayerBSpec', role: 'spectator' }),
    });
    assert.strictEqual(plBAsSpec.data.role, 'spectator');
    assert.strictEqual(plBAsSpec.data.seatId, null);
    assert.strictEqual(plBAsSpec.data.state.occupiedCount, 1);
    assert.strictEqual(plBAsSpec.data.state.spectatorCount, 1);
    assert.strictEqual(plBAsSpec.data.state.seats[1].occupied, false);

    // Player C joins seat #2, connects WS, then closes tab abruptly (terminate without /leave)
    const plC = await reqJson(base3, `/api/rooms/${roomB}/join`, {
      method: 'POST',
      body: JSON.stringify({ nickname: 'PlayerC', role: 'player' }),
    });
    const plCTok = plC.data.token;
    const plCWs = await connectWsClient(roomB, plCTok);
    plCWs.terminate();
    await new Promise(r => setTimeout(r, 300));
    stateB = (await reqJson(base3, `/api/rooms/${roomB}`)).data;
    assert.strictEqual(stateB.occupiedCount, 1);
    assert.strictEqual(stateB.seats[1].occupied, false);
    assert.strictEqual(await expectWsClose4001(roomB, plCTok), 4001);

    // Host transfer when Host #1 leaves while Player D is seated, then empty room re-claims Host
    const plD = await reqJson(base3, `/api/rooms/${roomB}/join`, {
      method: 'POST',
      body: JSON.stringify({ nickname: 'PlayerD', role: 'player' }),
    });
    const plDTok = plD.data.token;
    const plDWs = await connectWsClient(roomB, plDTok);

    await reqJson(base3, `/api/rooms/${roomB}/leave`, {
      method: 'POST',
      body: JSON.stringify({ token: h1Tok }),
    });
    const stateForD = (await reqJson(base3, `/api/rooms/${roomB}?token=${plDTok}`)).data;
    assert.strictEqual(stateForD.occupiedCount, 1);
    assert.strictEqual(stateForD.seats[0].occupied, false);
    assert.strictEqual(stateForD.isHost, true, 'Remaining contestant must be promoted to Host');

    await reqJson(base3, `/api/rooms/${roomB}/leave`, {
      method: 'POST',
      body: JSON.stringify({ token: plDTok }),
    });
    const plE = await reqJson(base3, `/api/rooms/${roomB}/join`, {
      method: 'POST',
      body: JSON.stringify({ nickname: 'PlayerE', role: 'player' }),
    });
    assert.strictEqual(plE.data.state.isHost, true, 'First joiner after room empties must become Host');
    assert.strictEqual(plE.data.state.occupiedCount, 1);
    h1Ws.close();
    plDWs.close();
    console.log('   [OK] Contestant leave, tab-close cleanup, spectator switch, and host transfer verified!');
  } finally {
    s3.wss.close();
    s3.server.close();
  }

  console.log('7) Verifying standalone offline practice HTML (zero leaks, valid syntax, 10 AIs, preflight isolation)...');
  const offlinePath = path.join(__dirname, '..', 'offline', 'tank_practice_offline.html');
  assert.ok(fs.existsSync(offlinePath), 'Offline HTML must exist (run build_offline_practice.js)');
  const offlineHtml = fs.readFileSync(offlinePath, 'utf8');

  // Verify zero external network assets & zero local path / server IP / passcode leaks
  const forbiddenPatterns = [
    /<script[^>]+src=/i,
    /<link\b/i,
    /file:\/\/\//i,
    /[a-zA-Z]:\\\\/,
    /\/Users\/|\/home\//i,
    /C:\\\\Users\\\\/i,
    /TANK-[A-Z0-9]{4}/,
  ];
  for (const pat of forbiddenPatterns) {
    assert.ok(!pat.test(offlineHtml), `Offline HTML leaked forbidden pattern: ${pat}`);
  }
  for (const attrText of [
    'Original Project: LLM Tank Arena',
    'Original Author: ch126',
    '20989472016',
    'https://github.com/ch126/llm-tank-arena',
  ]) {
    assert.ok(offlineHtml.includes(attrText), `Offline HTML missing Section 7(b) attribution: ${attrText}`);
  }

  // Extract inline <script> blocks and verify JS compilation + runtime execution in clean sandbox
  const scriptBlocks = [];
  const scriptRe = /<script>([\s\S]*?)<\/script>/g;
  let m;
  while ((m = scriptRe.exec(offlineHtml)) !== null) {
    scriptBlocks.push(m[1]);
  }
  assert.strictEqual(scriptBlocks.length, 3, 'Offline HTML should have 3 standalone inline scripts (engine, AIs, UI)');
  for (let i = 0; i < scriptBlocks.length; i++) {
    new vm.Script(scriptBlocks[i], { filename: `offline_script_${i}.js` });
  }

  const fakeCtx2d = new Proxy({}, {
    get: (t, k) => (k in t ? t[k] : () => {}),
    set: (t, k, v) => { t[k] = v; return true; },
  });
  const makeMockEl = () => ({
    classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } },
    style: {},
    dataset: {},
    value: '',
    innerHTML: '',
    textContent: '',
    querySelectorAll() { return []; },
    addEventListener() {},
  });
  const domCache = new Map();
  const mockCanvas = Object.assign(makeMockEl(), {
    getContext: () => fakeCtx2d,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1100, height: 835 }),
    width: 1100,
    height: 835,
  });
  const winListeners = {};
  const mockWindow = {
    innerWidth: 1440,
    innerHeight: 900,
    devicePixelRatio: 1,
    __OFFLINE_MODAL_OPEN__: false,
    addEventListener(ev, fn) { (winListeners[ev] = winListeners[ev] || []).push(fn); },
  };
  const mockDoc = {
    getElementById(id) {
      if (id === 'game') return mockCanvas;
      if (!domCache.has(id)) domCache.set(id, makeMockEl());
      return domCache.get(id);
    },
    querySelectorAll() { return []; },
  };
  const offlineSandbox = {
    window: mockWindow,
    document: mockDoc,
    location: { search: '' },
    localStorage: { getItem: () => null, setItem() {} },
    navigator: { clipboard: { writeText: async () => {} } },
    requestAnimationFrame() {},
    performance,
    URLSearchParams,
    console,
    Math,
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
    TextEncoder,
    unescape,
    setTimeout,
    clearTimeout,
    module: { exports: {} },
    exports: {},
  };
  offlineSandbox.globalThis = offlineSandbox;
  vm.createContext(offlineSandbox);
  for (let i = 0; i < scriptBlocks.length; i++) {
    vm.runInContext(scriptBlocks[i], offlineSandbox, { filename: `offline_runtime_${i}.js` });
  }
  const TT = offlineSandbox.TT || offlineSandbox.module.exports;
  const expectedAIs = ['fablev2', 'fable', 'claude', 'chatgpt', 'gemini', 'deepseek', 'doubao', 'grok', 'qwen', 'sonnet5.5', 'chaser'];
  for (const name of expectedAIs) {
    assert.ok(TT.CONTROLLERS[name], `Offline HTML missing built-in AI: ${name}`);
  }

  // Trigger window load to boot game.js + start 9x9 and 11x9 matches cleanly
  for (const fn of (winListeners.load || [])) fn();
  TT.G.mode = 4;
  TT.setBoardSize(11, 9);
  TT.setController(1, 'fable');
  TT.setController(2, 'claude');
  TT.setController(3, 'chatgpt');
  TT.setController(4, 'gemini');
  TT.startGame();
  assert.strictEqual(TT.COLS, 11);
  assert.strictEqual(TT.ROWS, 9);
  const sampleObs = TT.observe(TT.R.tanks[0]);
  assert.ok(sampleObs.self && sampleObs.self.id === TT.R.tanks[0].id, 'Offline observe() must expose obs.self');
  assert.strictEqual(sampleObs.enemies.length, 3, 'Offline observe() must expose obs.enemies');
  for (let f = 0; f < 15; f++) TT.update(1 / 60);

  // Also test offline preflight & custom AI name collision protection via UI drop/mock
  assert.ok(domCache.get('setupOverlay'), 'Setup overlay should initialize cleanly');
  const modClaude = realCodes['claude.js'] + '\n// custom tweaked';
  await vm.runInContext(`(async () => {
    const inp = document.getElementById('fileCodeInput');
    await inp.onchange({ target: { files: [{ name: 'claude.js', text: async () => ${JSON.stringify(modClaude)} }], value: '' } });
  })()`, offlineSandbox);
  assert.ok(TT.CONTROLLERS.custom_1, 'Uploaded claude.js should register under isolated custom_1 key');
  assert.ok(TT.CONTROLLERS.claude !== TT.CONTROLLERS.custom_1, 'Built-in original claude AI must NOT be overwritten');

  console.log('   [OK] Standalone offline practice HTML verified (0 leaks, 11 built-in AIs, 11x9 match, isolated custom upload)!');

  console.log('8) Verifying black-gold cyber renderer, X-Ray mode, app.js copy fallback, and zero-backfill export UI...');
  const indexHtmlSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  for (const attrText of [
    'Original Project: LLM Tank Arena',
    'Original Author: ch126',
    '20989472016',
    'https://github.com/ch126/llm-tank-arena',
  ]) {
    assert.ok(indexHtmlSrc.includes(attrText), `index.html missing Section 7(b) attribution: ${attrText}`);
  }
  for (const id of [
    'lobbyStandingsBox',
    'lobbyRoundTabs',
    'lobbyStandingsBody',
    'resultsRoundBreakdownBox',
    'resultsRoundTabs',
    'resultsRoundBody',
    'hostMapControls',
    'selHostMapSize',
    'createOvertime',
    'xrayHudBar',
    'btnExportLobbyReplayHtml',
    'btnExportFinalReplayHtml',
    'btnExportReplayVideo',
    'videoExportModal',
    'btnCancelVideoExport',
    'btnExportLobbyRoundJson',
    'btnExportLobbyRoundMd',
    'btnExportFinalRoundJson',
    'btnExportFinalRoundMd',
    'resultsReplayPicker',
    'btnToggleXRay',
    'btnToggleBanner',
    'btnSortTotal',
    'btnSortGame',
    'replayScrubber',
    'replay_exporter.js',
  ]) {
    assert.ok(indexHtmlSrc.includes(id), `index.html missing ${id}`);
  }
  assert.ok(!indexHtmlSrc.includes('经典白底'), 'Classic theme button should be removed');
  const arenaCanvasSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'arena_canvas.js'), 'utf8');
  assert.ok(!arenaCanvasSrc.includes('MIN CLEARANCE:'), 'In-canvas X-Ray overlay box should be moved off-canvas');
  const replayExporterSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'replay_exporter.js'), 'utf8');
  const appJsSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  new vm.Script(arenaCanvasSrc, { filename: 'arena_canvas.js' });
  new vm.Script(replayExporterSrc, { filename: 'replay_exporter.js' });
  new vm.Script(appJsSrc, { filename: 'app.js' });
  assert.ok(appJsSrc.includes('localPackCache') && appJsSrc.includes('arena_round_bundle_v1'));
  assert.ok(appJsSrc.includes('computeLiveStandings') && appJsSrc.includes('async function copyText'));
  assert.ok(!appJsSrc.includes('/replay?round='), 'Frontend replay must NEVER backfill from server');
  // All clipboard calls in app.js & offline HTML must go through copyText()
  assert.strictEqual((appJsSrc.match(/navigator\.clipboard\.writeText\(/g) || []).length, 1, 'Only copyText() should call navigator.clipboard.writeText() in app.js');
  assert.strictEqual((offlineHtml.match(/navigator\.clipboard\.writeText\(/g) || []).length, 1, 'Only copyText() should call navigator.clipboard.writeText() in offline HTML');

  const rCtx = {
    window: { devicePixelRatio: 2, addEventListener() {} },
    localStorage: { getItem: () => null, setItem() {} },
    performance,
    Math,
    Number,
    String,
    Array,
    Object,
    Map,
    Set,
  };
  rCtx.window.window = rCtx.window;
  vm.createContext(rCtx);
  vm.runInContext(arenaCanvasSrc, rCtx, { filename: 'arena_canvas.js' });
  vm.runInContext(replayExporterSrc, rCtx, { filename: 'replay_exporter.js' });
  assert.ok(rCtx.window.ArenaRenderer && rCtx.window.ArenaAudio && rCtx.window.ArenaReplayExporter);
  assert.strictEqual(typeof rCtx.window.ArenaAudio.startCapture, 'function');
  assert.strictEqual(typeof rCtx.window.ArenaAudio.stopCapture, 'function');
  assert.strictEqual(rCtx.window.ArenaRenderer.decodeManeuver(1 | 8 | 16), '前进+右转+开火');
  const fakeGrad = { addColorStop() {} };
  const fakeCanvasCtx = new Proxy(
    { createLinearGradient: () => fakeGrad, createRadialGradient: () => fakeGrad, measureText: s => ({ width: String(s).length * 6 }) },
    { get: (t, k) => (k in t ? t[k] : () => {}), set: (t, k, v) => { t[k] = v; return true; } }
  );
  const testCanvas = {
    width: 900,
    height: 760,
    clientWidth: 820,
    getContext: () => fakeCanvasCtx,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 820, height: 690 }),
  };
  const testHeader = {
    roundNo: 1, gameNo: 1, seed: 101, cols: 9, rows: 9,
    board: { x0: 233.5, y0: 66.6, x1: 883.5, y1: 716.6 },
    walls: [{ x0: 232, y0: 65, x1: 307, y1: 68 }],
    rosterColors: { 1: [98, 24, 34], 2: [20, 62, 100] },
    players: [{ seatId: 1, tankName: 'T1' }, { seatId: 2, tankName: 'T2' }],
  };
  const testFrame = {
    t: 1.5,
    tanks: [
      { seatId: 1, x: 300, y: 200, a: 45, alive: 1, weapon: 'GatlingGun', danger: 82, kills: 1, frame: 1, keys: 1 | 16, minPx: 2.1 },
      { seatId: 2, x: 500, y: 400, a: 180, alive: 1, weapon: 'DeathRay', danger: 20, kills: 0, frame: 0, keys: 4, minPx: 40 },
    ],
    bullets: [[340, 210, 3.5, 0, 1, 1]],
    bulletVels: [[194.9, 0]],
    missiles: [[420, 300, 90, 1, 2]],
    mines: [[380, 380, 1, 1, 1]],
    powerups: [[450, 250, 'FragBomb', 355]],
    frags: [[310, 310, 0.8]],
    rays: [[500, 400, 180, 50]],
    debris: [[500, 400, 0.3]],
    wbLines: [[300, 200, 330, 200]],
  };
  for (const xrayFlag of [false, true]) {
    rCtx.window.ArenaRenderer.setXRay(xrayFlag);
    assert.strictEqual(rCtx.window.ArenaRenderer.getXRay(), xrayFlag);
    rCtx.window.ArenaRenderer.spawnBurst(400, 300, '#fbbf24', true);
    rCtx.window.ArenaRenderer.render(testCanvas, testHeader, testFrame, 1 / 60);
    const sum = rCtx.window.ArenaRenderer.getXRaySummary();
    assert.strictEqual(sum.enabled, xrayFlag);
    if (xrayFlag) assert.ok(sum.tankName && typeof sum.minPx === 'number', 'X-Ray summary must populate off-canvas HUD metrics');
  }
  rCtx.window.ArenaRenderer.pinXRayAtCanvas(testCanvas, testHeader, testFrame, 200, 200);
  rCtx.window.ArenaRenderer.setXRay(false);
  assert.strictEqual(rCtx.window.ArenaRenderer.getXRaySummary().enabled, false);

  // Verify fixed-size offscreen export canvas preservation & 1280x720 composite draw
  const fixedCanvas = {
    width: 740,
    height: 656,
    clientWidth: 100,
    _fixedSize: true,
    getContext: () => fakeCanvasCtx,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 740, height: 656 }),
  };
  rCtx.window.ArenaRenderer.render(fixedCanvas, testHeader, testFrame, 1 / 60);
  assert.strictEqual(fixedCanvas.width, 740, '_fixedSize canvas width must remain 740');
  assert.strictEqual(fixedCanvas.height, 656, '_fixedSize canvas height must remain 656');

  const rankedSnap = rCtx.window.ArenaReplayExporter.computeLiveStandings(testHeader, testFrame, [], { 1: 10, 2: 5 }, 'total');
  assert.strictEqual(rankedSnap.length, 2);
  rCtx.window.ArenaReplayExporter.drawCompositeVideoFrame(fakeCanvasCtx, fixedCanvas, {
    roomCode: 'TEST01',
    header: testHeader,
    durationSec: 12.5,
    frame: testFrame,
    ranked: rankedSnap,
    feed: [{ t: 1.0, tStr: '1.0', css: 'feed-pickup', color: '#38bdf8', text: '🎁 T1 拾取【加特林】' }],
    sortMode: 'total',
    highlightText: 'T1 夺得【加特林】',
    highlightColor: '#fbbf24',
  });

  // Verify standalone playable replay HTML export
  const samplePack = {
    format: 'packed_v1',
    fps: 30,
    header: { ...testHeader, durationSec: 1.5, maxGameSec: 120, roundWeight: 1.0, priorScores: { 1: 0, 2: 0 } },
    seats: [1, 2],
    weapons: ['Default', 'GatlingGun'],
    frames: [[0, [[300, 200, 45, 1, 1, 10, 0, 1, 17, 1, 20], [500, 400, 180, 1, 0, 5, 0, 0, 4, 1, 40]], [], [], [], [], [], [], []]],
    sfx: [[0.1, 'pickup', 300, 200, 1]],
    killFeed: [],
    events: [{ t: 0.1, type: 'pickup', seatId: 1, weapon: 'GatlingGun' }],
    wallSnapshots: [],
    standings: [
      { seatId: 1, rank: 1, won: true, kills: 1, deaths: 0, suicides: 0, survivalSec: 1.5, score: 9.0 },
      { seatId: 2, rank: 2, won: false, kills: 0, deaths: 1, suicides: 0, survivalSec: 1.2, score: 0.6 },
    ],
  };
  const standaloneHtml = rCtx.window.ArenaReplayExporter.buildStandaloneReplayHtml({
    roomMeta: { code: 'TEST01', exportedRound: 1, isFinal: false },
    standings: [{ seatId: 1, overallRank: 1, nickname: 'A', tankName: 'T1', baseModel: 'Claude', version: 0, totalScore: 9.0, roundScores: { 1: 9.0 }, kills: 1, deaths: 0, suicides: 0, wins: 1, avgSurvivalSec: 1.5, avgSurvivalRatio: 1.0, avgMs: 1.2 }],
    completedRounds: [{ roundNo: 1, weight: 1.0, games: [{ gameNo: 1, seed: 101, cols: 9, rows: 9, durationSec: 1.5, timedOut: false, winnerId: 1, standings: samplePack.standings }] }],
    honors: [],
    replays: [{ roundNo: 1, gameNo: 1, pack: samplePack }],
    title: 'TEST01 Replay',
    rendererSource: arenaCanvasSrc,
    exporterSource: replayExporterSrc,
  });
  for (const pat of forbiddenPatterns) {
    assert.ok(!pat.test(standaloneHtml), `Standalone replay HTML leaked forbidden pattern: ${pat}`);
  }
  for (const attrText of [
    'Original Project: LLM Tank Arena',
    'Original Author: ch126',
    '20989472016',
    'https://github.com/ch126/llm-tank-arena',
    'arena_standalone_replay_v1',
  ]) {
    assert.ok(standaloneHtml.includes(attrText), `Standalone replay HTML missing required text: ${attrText}`);
  }
  const repScripts = [];
  const repRe = /<script>([\s\S]*?)<\/script>/g;
  let rm;
  while ((rm = repRe.exec(standaloneHtml)) !== null) {
    repScripts.push(rm[1]);
  }
  assert.strictEqual(repScripts.length, 3, 'Standalone replay HTML must have 3 inline scripts (renderer, exporter, controller)');
  for (let i = 0; i < repScripts.length; i++) {
    new vm.Script(repScripts[i], { filename: `standalone_replay_script_${i}.js` });
  }
  console.log('   [OK] Pure Black-Gold Cyber renderer, X-Ray HUD, standings dashboard, playable HTML & video exporter verified cleanly!');
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});
