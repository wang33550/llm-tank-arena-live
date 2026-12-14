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

  const stage2Crash = runPreflight(`function act(obs){ if (obs.powerupPreview && obs.powerupPreview.spawnIn < 2) return obs.badRef.boom(); return { up: true }; }`);
  assert.strictEqual(stage2Crash.ok, false, 'Stage-2 mid-game powerupPreview bug must be caught');

  const asyncCrash = runPreflight(`async function act(){ return { up: true }; }`);
  assert.strictEqual(asyncCrash.ok, false, 'Async Promise act must be rejected');
  console.log('   ✓ QuickJS WASM hard limits & multi-stage preflight verified');

  console.log('2) Magazine mode + 3s Powerup Preview (no in-game shrinking zone) + Bit-Exact Action Tape replay...');
  const botA = fs.readFileSync(path.join(__dirname, '..', '..', 'ai', 'qwen.js'), 'utf8');
  const botB = fs.readFileSync(path.join(__dirname, '..', '..', 'ai', 'claude.js'), 'utf8');
  const g1 = runGame({
    seed: 778899,
    roundNo: 1,
    gameNo: 1,
    powerupsOn: true,
    magazineOn: true,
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
  assert.ok(g1.frames.every(f => f.zone === undefined), 'Expected zero in-game shrinking zone frames');

  // Verify 3s powerup preview & absence of obs.zone on a 15s match
  const spinBot = `TT.registerAI('spin', { act(obs){ if ('zone' in obs) throw new Error('obs.zone must not exist'); return { left: true, fire: false }; } });`;
  const gPreview = runGame({
    seed: 123456,
    roundNo: 1,
    gameNo: 1,
    powerupsOn: true,
    magazineOn: true,
    overtimeOn: false,
    maxGameSec: 15,
    mapSize: '9x9',
    frameStride: 2,
    players: [
      { seatId: 1, tankName: 'Spin1', code: spinBot },
      { seatId: 2, tankName: 'Spin2', code: spinBot },
    ],
  });
  assert.ok(gPreview.frames.some(f => Array.isArray(f.powerupPreview)), 'Expected 3s powerup drop preview');
  assert.strictEqual(gPreview.playerStats[1].errors, 0, 'obs.zone must be absent from runtime obs');
  console.log('   ✓ Bit-exact 60fps Action Tape replay & magazine/preview mechanics (without shrinking zone) verified');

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

    const cfgRes = await req('/api/config');
    assert.strictEqual(cfgRes.status, 200);
    assert.ok(Array.isArray(cfgRes.data.announcements) && cfgRes.data.announcements.length >= 3, 'Announcements must be served in /api/config');
    const annRes = await req('/api/announcements');
    assert.strictEqual(annRes.status, 200);
    assert.strictEqual(annRes.data.announcements[0].id, cfgRes.data.announcements[0].id);

    const badSkin = Buffer.alloc(64 * 64 * 4).toString('base64');
    assert.strictEqual((await req('/api/skins', { method: 'POST', body: JSON.stringify({ authToken: tok, rgbaBase64: badSkin }) })).status, 400);

    // Unauthenticated DIY skin creation -> post-login /api/skins/bind seamless sync
    const okSkin = Buffer.from(SkinSpec.generatePresetRgba('gold-cyber')).toString('base64');
    const skinRes = await req('/api/skins', { method: 'POST', body: JSON.stringify({ rgbaBase64: okSkin }) });
    assert.strictEqual(skinRes.status, 200);
    assert.strictEqual(skinRes.data.boundPlayer, null);
    assert.strictEqual((await fetch(base + skinRes.data.skinUrl)).status, 200);
    const bindRes = await req('/api/skins/bind', { method: 'POST', body: JSON.stringify({ authToken: tok, skinUrl: skinRes.data.skinUrl }) });
    assert.strictEqual(bindRes.status, 200);
    assert.strictEqual(bindRes.data.boundPlayer.skinUrl, skinRes.data.skinUrl);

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

    // Per-track latest-1 isolation check across standard / pure / magazine
    const wait1v1 = async jid => {
      let jb;
      for (let i = 0; i < 150; i++) {
        jb = (await req(`/api/ladder/jobs/${jid}`)).data;
        if (jb.status === 'done' || jb.status === 'error') break;
        await new Promise(s => setTimeout(s, 100));
      }
      assert.strictEqual(jb.status, 'done', jb.error || '1v1 job failed');
      return jb;
    };
    const stdCh = await req('/api/ladder/challenge', {
      method: 'POST',
      body: JSON.stringify({ authToken: tok, ladderMode: 'standard', targetId: 'gatekeeper_fablev2', code: simpleBot }),
    });
    assert.strictEqual(stdCh.status, 200);
    await wait1v1(stdCh.data.jobId);

    const pureCh1 = await req('/api/ladder/challenge', {
      method: 'POST',
      body: JSON.stringify({ authToken: tok, ladderMode: 'pure', targetId: 'gatekeeper_fablev2', code: simpleBot }),
    });
    assert.strictEqual(pureCh1.status, 200);
    await wait1v1(pureCh1.data.jobId);

    // Run a 2nd challenge on pure -> must prune pureCh1 tape while preserving standard & magazine tapes!
    const simpleBotV2 = `${simpleBot}\n// v2`;
    const pureCh2 = await req('/api/ladder/challenge', {
      method: 'POST',
      body: JSON.stringify({ authToken: tok, ladderMode: 'pure', targetId: 'gatekeeper_fablev2', code: simpleBotV2 }),
    });
    assert.strictEqual(pureCh2.status, 200);
    await wait1v1(pureCh2.data.jobId);

    assert.strictEqual((await req(`/api/ladder/replay/${pureCh1.data.jobId}`)).status, 404, 'Superseded pure tape must be pruned');
    assert.strictEqual((await req(`/api/ladder/replay/${pureCh2.data.jobId}`)).status, 200, 'Latest pure tape must be retained');
    assert.strictEqual((await req(`/api/ladder/replay/${stdCh.data.jobId}`)).status, 200, 'Latest standard tape must remain isolated & retained');
    assert.strictEqual((await req(`/api/ladder/replay/${chRes.data.jobId}`)).status, 200, 'Latest magazine tape must remain isolated & retained');
    const pureBoard = (await req(`/api/ladder?mode=pure&token=${tok}`)).data;
    assert.strictEqual(pureBoard.gatekeeper.defenseHistory.length, 2);
    assert.strictEqual(pureBoard.gatekeeper.defenseHistory[0].hasReplay, true);
    assert.strictEqual(pureBoard.gatekeeper.defenseHistory[1].hasReplay, false);
    assert.ok(pureBoard.liveBroadcast && pureBoard.liveBroadcast.jobId === pureCh2.data.jobId, 'Active liveBroadcast banner must be exposed');
    assert.strictEqual(pureBoard.liveBroadcast.succeeded, undefined, 'liveBroadcast must not leak final outcome');
    const pureJob2 = (await req(`/api/ladder/jobs/${pureCh2.data.jobId}`)).data;
    assert.strictEqual(pureJob2.hasLiveWires, true);
    assert.strictEqual(pureJob2.readyGamesCount, pureJob2.gamesSummary.length);
    assert.ok(pureJob2.readyGamesCount >= 2);
    const liveG1 = await req(`/api/ladder/jobs/${pureCh2.data.jobId}/games/1`);
    assert.strictEqual(liveG1.status, 200);
    assert.strictEqual(liveG1.data.gameNo, 1);
    assert.strictEqual(liveG1.data.pack.format, 'packed_v1');
    assert.ok(Array.isArray(liveG1.data.pack.frames) && liveG1.data.pack.frames.length > 5);
    assert.strictEqual(liveG1.data.pack.actionTape, undefined);
    const recStd = (await req(`/api/ladder/record?mode=standard&token=${tok}`)).data;
    const recPure = (await req(`/api/ladder/record?mode=pure&token=${tok}`)).data;
    const recMag = (await req(`/api/ladder/record?mode=magazine&token=${tok}`)).data;
    assert.strictEqual(recStd.challengeId, stdCh.data.jobId);
    assert.strictEqual(recPure.challengeId, pureCh2.data.jobId);
    assert.strictEqual(recMag.challengeId, chRes.data.jobId);

    // 9-Player Async FFA Elo Ladder + 60fps Tape Replay (per-track latest-1 retention)
    const waitFfa = async jid => {
      let jb;
      for (let i = 0; i < 300; i++) {
        jb = (await req(`/api/ffa-ladder/jobs/${jid}`)).data;
        if (jb.status === 'done' || jb.status === 'error') break;
        await new Promise(s => setTimeout(s, 150));
      }
      assert.strictEqual(jb.status, 'done', jb.error || 'ffa job failed');
      return jb;
    };
    const ffaSub = await req('/api/ffa-ladder/submit', {
      method: 'POST',
      body: JSON.stringify({ authToken: tok, mode: 'ffa-mag', rounds: 5, strategyName: '九宫斥候', code: simpleBot }),
    });
    assert.strictEqual(ffaSub.status, 200);
    const ffaJob = await waitFfa(ffaSub.data.jobId);
    assert.strictEqual(ffaJob.settlement.length, 9);
    const ffaRep = await req(`/api/ffa-ladder/replay/${ffaSub.data.jobId}`);
    assert.strictEqual(ffaRep.status, 200);
    assert.strictEqual(ffaRep.data.games.length, 5);

    const ffaPureSub = await req('/api/ffa-ladder/submit', {
      method: 'POST',
      body: JSON.stringify({ authToken: tok, mode: 'ffa-pure', rounds: 5, strategyName: '纯炮斥候', code: simpleBot }),
    });
    assert.strictEqual(ffaPureSub.status, 200);
    await waitFfa(ffaPureSub.data.jobId);

    const ffaMagSub2 = await req('/api/ffa-ladder/submit', {
      method: 'POST',
      body: JSON.stringify({ authToken: tok, mode: 'ffa-mag', rounds: 5, reuseCurrent: true }),
    });
    assert.strictEqual(ffaMagSub2.status, 200);
    await waitFfa(ffaMagSub2.data.jobId);

    assert.strictEqual((await req(`/api/ffa-ladder/replay/${ffaSub.data.jobId}`)).status, 404, 'Superseded ffa-mag tape must be pruned');
    assert.strictEqual((await req(`/api/ffa-ladder/replay/${ffaMagSub2.data.jobId}`)).status, 200, 'Latest ffa-mag tape must be retained');
    assert.strictEqual((await req(`/api/ffa-ladder/replay/${ffaPureSub.data.jobId}`)).status, 200, 'Latest ffa-pure tape must remain isolated & retained');
    const ffaMagState = (await req('/api/ffa-ladder?mode=ffa-mag')).data;
    assert.strictEqual(ffaMagState.history[0].hasReplay, true);
    assert.strictEqual(ffaMagState.history[1].hasReplay, false);
    assert.ok(ffaMagState.liveBroadcast && ffaMagState.liveBroadcast.jobId === ffaMagSub2.data.jobId, 'FFA liveBroadcast banner must be exposed');
    const ffaJob2 = (await req(`/api/ffa-ladder/jobs/${ffaMagSub2.data.jobId}`)).data;
    assert.strictEqual(ffaJob2.hasLiveWires, true);
    assert.strictEqual(ffaJob2.readyGamesCount, 5);
    assert.strictEqual(ffaJob2.rosterPreview.length, 9);
    const ffaLiveG1 = await req(`/api/ffa-ladder/jobs/${ffaMagSub2.data.jobId}/games/1`);
    assert.strictEqual(ffaLiveG1.status, 200);
    assert.strictEqual(ffaLiveG1.data.pack.format, 'packed_v1');
    assert.strictEqual(ffaLiveG1.data.pack.seats.length, 9);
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

  console.log('5) Frontend DOM ID & handler scope integrity...');
  const vm = require('vm');
  const pubDir = path.join(__dirname, '..', 'public');
  for (const jsFile of ['skin_spec.js', 'arena_canvas.js', 'replay_exporter.js', 'app.js']) {
    const src = fs.readFileSync(path.join(pubDir, jsFile), 'utf8');
    new vm.Script(src, { filename: jsFile });
  }
  const indexHtml = fs.readFileSync(path.join(pubDir, 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(pubDir, 'app.js'), 'utf8');
  const htmlIds = new Set();
  let idMatch;
  const idRegex = /\bid=["']([^"']+)["']/g;
  while ((idMatch = idRegex.exec(indexHtml))) {
    assert.ok(!htmlIds.has(idMatch[1]), `Duplicate HTML id in index.html: ${idMatch[1]}`);
    htmlIds.add(idMatch[1]);
  }
  const dynIds = new Set();
  while ((idMatch = idRegex.exec(appJs))) dynIds.add(idMatch[1]);
  const dollarRegex = /\$\(\s*['"]([^'"]+)['"]\s*\)/g;
  while ((idMatch = dollarRegex.exec(appJs))) {
    const refId = idMatch[1];
    assert.ok(htmlIds.has(refId) || dynIds.has(refId), `Missing DOM id referenced via $('${refId}') in app.js`);
  }
  const tbodyClickSlice = appJs.slice(appJs.indexOf("$('ladderTbody').onclick"), appJs.indexOf('function onLadderChallengeClick'));
  assert.ok(tbodyClickSlice.includes('renderLadderStandings()'), 'ladderTbody click must re-render standings on toggle');
  assert.ok(!tbodyClickSlice.includes('d.liveBroadcast'), 'ladderTbody click must not reference out-of-scope d/me');
  console.log('   ✓ Frontend JS syntax, DOM ID bindings, and defense-history expand handler verified');

  console.log('\nALL MERGED CO-CREATOR FEATURES PASSED!');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
