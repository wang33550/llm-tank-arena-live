'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { runPreflight } = require('../server/ai_sandbox');
const { runGame, replayGameFromTape } = require('../server/sim_engine');
const { createArenaServer } = require('../server/index');
const SkinSpec = require('../public/skin_spec');

async function main() {
  console.log('1) QuickJS WASM 32MB heap / 256KB stack / multi-stage high-pressure preflight...');
  const oom = runPreflight(`function act(){ globalThis.big = new Float64Array(8 * 1024 * 1024); return {}; }`);
  assert.strictEqual(oom.ok, false, 'OOM >32MB must fail');
  assert.match(oom.error, /32 MiB|out of memory/);

  const stk = runPreflight(`function f(n){ return f(n+1)+1; } function act(){ return { up: !!f(0) }; }`);
  assert.strictEqual(stk.ok, false, 'Stack overflow >256KB must fail');

  const stage2Crash = runPreflight(`function act(obs){ if (obs.zone && obs.zone.phase === 'shrinking') return obs.badRef.boom(); return { up: true }; }`);
  assert.strictEqual(stage2Crash.ok, false, 'Stage-2 t=43s shrinking zone bug must be caught');

  const asyncCrash = runPreflight(`async function act(){ return { up: true }; }`);
  assert.strictEqual(asyncCrash.ok, false, 'Async Promise act must be rejected');
  console.log('   ✓ QuickJS WASM hard limits & multi-stage preflight verified');

  console.log('2) Magazine mode + Dynamic Zone + 3s Powerup Preview + Bit-Exact Action Tape replay...');
  const botA = fs.readFileSync(path.join(__dirname, '..', '..', 'ai', 'qwen.js'), 'utf8');
  const botB = fs.readFileSync(path.join(__dirname, '..', '..', 'ai', 'claude.js'), 'utf8');
  const g1 = runGame({
    seed: 778899,
    roundNo: 1,
    gameNo: 1,
    powerupsOn: true,
    magazineOn: true,
    dynamicZoneOn: true,
    maxGameSec: 40,
    mapSize: '7x7',
    frameStride: 1,
    players: [
      { seatId: 1, tankName: 'QwenMag', code: botA },
      { seatId: 2, tankName: 'ClaudeMag', code: botB },
    ],
  });
  const rep1 = replayGameFromTape(g1.actionTape, { frameStride: 1 });
  assert.strictEqual(rep1.durationSec, g1.durationSec);
  assert.strictEqual(rep1.winnerId, g1.winnerId);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(rep1.standings)), JSON.parse(JSON.stringify(g1.standings)));
  assert.deepStrictEqual(
    JSON.parse(JSON.stringify(rep1.frames[rep1.frames.length - 1])),
    JSON.parse(JSON.stringify(g1.frames[g1.frames.length - 1]))
  );
  assert.ok(g1.frames.some(f => f.tanks.some(t => t.ammo < t.capacity)), 'Expected magazine ammo consumption');

  // Verify 3s powerup preview & dynamic zone warning/shrinking on a 20s match
  const spinBot = `TT.registerAI('spin', { act(obs){ return { left: true, fire: false }; } });`;
  const gZone = runGame({
    seed: 123456,
    roundNo: 1,
    gameNo: 1,
    powerupsOn: true,
    magazineOn: true,
    dynamicZoneOn: true,
    overtimeOn: false,
    maxGameSec: 22,
    mapSize: '9x9',
    frameStride: 2,
    players: [
      { seatId: 1, tankName: 'Spin1', code: spinBot },
      { seatId: 2, tankName: 'Spin2', code: spinBot },
    ],
  });
  assert.ok(gZone.frames.some(f => Array.isArray(f.powerupPreview)), 'Expected 3s powerup drop preview');
  assert.ok(gZone.frames.some(f => Array.isArray(f.zone) && f.zone[3] >= 2), 'Expected dynamic shrinking zone');
  console.log('   ✓ Bit-exact 60fps Action Tape replay & magazine/zone/preview mechanics verified');

  console.log('3) HTTP integration: 1v1 Magazine Track, 9-Player FFA Elo Ladder, 64x64 DIY Skins, Showcase...');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'merge_e2e_'));
  const { server, wss } = createArenaServer({
    ladderDir: tmp,
    passcodeFile: '',
    passcode: 'RANK-M1,RANK-M2,TANK-R1',
    ladderPairsCount: 1,
    ladderMaxGameSec: 5,
    ladderOvertimeMaxSec: 2,
    ffaMaxGameSec: 5,
    ladderCooldownMs: 0,
    ffaCooldownMs: 0,
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const req = async (u, o = {}) => {
    const res = await fetch(base + u, { headers: { 'Content-Type': 'application/json' }, ...o });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  };

  try {
    // Register & equip DIY skin
    let r = await req('/api/ladder/auth', {
      method: 'POST',
      body: JSON.stringify({ passcode: 'RANK-M1', nickname: '测试车长', aiBrand: 'Gemini', aiModel: 'v4 Hyd', ladderMode: 'magazine' }),
    });
    assert.strictEqual(r.status, 200);
    const tok = r.data.authToken;

    const badSkin = Buffer.alloc(64 * 64 * 4).toString('base64');
    assert.strictEqual((await req('/api/skins', { method: 'POST', body: JSON.stringify({ authToken: tok, rgbaBase64: badSkin }) })).status, 400);

    const okSkin = Buffer.from(SkinSpec.generatePresetRgba('gold-cyber')).toString('base64');
    const skinRes = await req('/api/skins', { method: 'POST', body: JSON.stringify({ authToken: tok, rgbaBase64: okSkin }) });
    assert.strictEqual(skinRes.status, 200);
    assert.strictEqual((await fetch(base + skinRes.data.skinUrl)).status, 200);

    // Showcase auth guard + publish + code download + delete
    assert.strictEqual((await req('/api/showcase', { method: 'POST', body: JSON.stringify({ title: '无口令', summary: '应被拒绝' }) })).status, 400);
    const simpleBot = `TT.registerAI('scout', { act(obs){ const m = obs.self; return { up: true, left: (obs.time*4|0)%2===0, fire: !!(m && m.canFire && (obs.time*10|0)%2===0) }; } });`;
    const scPub = await req('/api/showcase', {
      method: 'POST',
      body: JSON.stringify({ authToken: tok, title: '黑金弹仓斥候', targetMode: 'magazine', aiBrand: 'Gemini', aiModel: 'v4 Hyd', summary: '开源有限弹仓斥候模板', code: simpleBot }),
    });
    assert.strictEqual(scPub.status, 201);
    const scList = await req('/api/showcase?mode=magazine&code=1');
    assert.strictEqual(scList.data.cards.length, 1);

    // 1v1 Magazine Track + 60fps Historical Tape Replay
    const chRes = await req('/api/ladder/challenge', {
      method: 'POST',
      body: JSON.stringify({ authToken: tok, ladderMode: 'magazine', targetId: 'gatekeeper_fablev2', code: simpleBot }),
    });
    assert.strictEqual(chRes.status, 200);
    let chJob;
    for (let i = 0; i < 150; i++) {
      chJob = (await req(`/api/ladder/jobs/${chRes.data.jobId}`)).data;
      if (chJob.status === 'done' || chJob.status === 'error') break;
      await new Promise(s => setTimeout(s, 100));
    }
    assert.strictEqual(chJob.status, 'done', chJob.error || '1v1 mag job failed');
    const tapeRep = await req(`/api/ladder/replay/${chRes.data.jobId}`);
    assert.strictEqual(tapeRep.status, 200);
    assert.strictEqual(tapeRep.data.replayFps, 60);

    // 9-Player Async FFA Elo Ladder + 60fps Tape Replay
    const ffaSub = await req('/api/ffa-ladder/submit', {
      method: 'POST',
      body: JSON.stringify({ authToken: tok, mode: 'ffa-mag', rounds: 5, strategyName: '九宫斥候', code: simpleBot }),
    });
    assert.strictEqual(ffaSub.status, 200);
    let ffaJob;
    for (let i = 0; i < 300; i++) {
      ffaJob = (await req(`/api/ffa-ladder/jobs/${ffaSub.data.jobId}`)).data;
      if (ffaJob.status === 'done' || ffaJob.status === 'error') break;
      await new Promise(s => setTimeout(s, 150));
    }
    assert.strictEqual(ffaJob.status, 'done', ffaJob.error || 'ffa job failed');
    assert.strictEqual(ffaJob.settlement.length, 9);
    const ffaRep = await req(`/api/ffa-ladder/replay/${ffaSub.data.jobId}`);
    assert.strictEqual(ffaRep.status, 200);
    assert.strictEqual(ffaRep.data.games.length, 5);
    console.log('   ✓ 1v1 Magazine track, 9-Player FFA Elo, DIY Skins, Showcase & 60fps Tape Replays verified');
  } finally {
    wss.close();
    server.close();
  }

  console.log('4) CLI batch runner (practice_cli.js --json & --html)...');
  const cliTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'prac_cli_'));
  const botPath = path.join(cliTmp, 'my_bot.js');
  const jsonOut = path.join(cliTmp, 'report.json');
  const htmlOut = path.join(cliTmp, 'review.html');
  fs.writeFileSync(botPath, `TT.registerAI('cli_bot', { act(obs){ return { up: true, right: true, fire: !!(obs.self && obs.self.canFire && (obs.time*10|0)%2===0) }; } });`, 'utf8');
  execFileSync(process.execPath, [
    path.join(__dirname, '..', 'scripts', 'practice_cli.js'),
    '--mode', 'duel-mag',
    '--rounds', '2',
    '--seed', '731',
    botPath,
    '--json', jsonOut,
    '--html', htmlOut,
  ], { stdio: 'pipe' });
  const cliRep = JSON.parse(fs.readFileSync(jsonOut, 'utf8'));
  assert.strictEqual(cliRep.status, 'done');
  assert.strictEqual(cliRep.magazine, true);
  assert.strictEqual(cliRep.games.length, 2);
  assert.ok(cliRep.games[0].tape.length > 0);
  assert.ok(fs.statSync(htmlOut).size > 20_000);
  console.log('   ✓ practice_cli.js fixed-seed batch JSON + standalone 60fps HTML replay verified');
  console.log('\nALL MERGED CO-CREATOR FEATURES PASSED!');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
