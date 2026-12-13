'use strict';
// Ladder backend + HTML portal test: auth/binding, gatekeeper rejection, rank_up swap, self_upgrade, record fetch, admin controls
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createArenaServer } = require('../server/index');
const { generatePasscode, saveStoreFile } = require('../server/passcode_store');

const ROOT = path.join(__dirname, '..', '..');
const fable = fs.readFileSync(path.join(ROOT, 'ai', 'fablev2.js'), 'utf8');
const idle = `TT.registerAI('idle', { act(obs){ return { up:false, down:false, left:false, right:false, fire:false }; } });`;

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ladder_'));
  const { server, wss, ladder } = createArenaServer({
    ladderDir: tmp,
    passcodeFile: '',
    passcode: 'RANK-AAA,RANK-BBB,RANK-CCC,TANK-ROOM1',
    ladderMaxGameSec: 6,
    ladderOvertimeMaxSec: 3,
    ladderCooldownMs: 0,
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const j = async (url, opts = {}) => {
    const res = await fetch(base + url, { headers: { 'Content-Type': 'application/json' }, ...opts });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  };
  const assert = (cond, msg) => { if (!cond) throw new Error('ASSERT: ' + msg); console.log('  ✓', msg); };
  const waitJob = async jobId => {
    for (let i = 0; i < 600; i++) {
      const { data } = await j(`/api/ladder/jobs/${jobId}`);
      if (data.status === 'done' || data.status === 'error') return data;
      await new Promise(r => setTimeout(r, 300));
    }
    throw new Error('job timeout');
  };

  // 0. Entry HTML serves dual portal & /api/config exposes ladder rules
  const html = await (await fetch(`${base}/`)).text();
  assert(html.includes('多人混战赛') && html.includes('天梯赛') && html.includes('viewLadder'), 'HTML serves dual portal & ladder view');
  let r = await j('/api/config');
  assert(r.status === 200 && r.data.ladder && r.data.ladder.maxGames === 10 && r.data.ladder.earlyStopWins === 6, '/api/config exposes ladder rules');

  // 1. Bad passcode & room passcode rejected in ladder, no player created
  r = await j('/api/ladder/auth', { method: 'POST', body: JSON.stringify({ passcode: 'WRONG', nickname: '张三', baseModel: 'GPT' }) });
  assert(r.status === 400 && /口令/.test(r.data.error), 'wrong passcode rejected');
  r = await j('/api/ladder/auth', { method: 'POST', body: JSON.stringify({ passcode: 'TANK-ROOM1', nickname: '张三', baseModel: 'GPT' }) });
  assert(r.status === 400 && /建房口令/.test(r.data.error), 'room passcode blocked from ladder registration');
  r = await j('/api/rooms', { method: 'POST', body: JSON.stringify({ nickname: '混用者', passcode: 'RANK-AAA' }) });
  assert(r.status === 403 && /天梯赛专用口令/.test(r.data.error), 'ladder passcode blocked from room creation');

  // 2. Reserved nickname rejected
  r = await j('/api/ladder/auth', { method: 'POST', body: JSON.stringify({ passcode: 'RANK-AAA', nickname: '守门员', baseModel: 'GPT' }) });
  assert(r.status === 400, 'reserved nickname rejected');

  // 3. Idle bot fails gatekeeper (registration + challenge in one go)
  r = await j('/api/ladder/challenge', { method: 'POST', body: JSON.stringify({ passcode: 'RANK-AAA', nickname: '路人甲', baseModel: 'Qwen', targetId: 'gatekeeper_fablev2', code: idle }) });
  assert(r.status === 200 && r.data.jobId && r.data.authToken, 'idle challenge accepted');
  const tokA = r.data.authToken;
  let job = await waitJob(r.data.jobId);
  console.log('   idle vs fable:', job.challengerWins, ':', job.defenderWins, 'draws', job.draws, 'games', job.gamesSummary.length, 'early', job.earlyStopped);
  assert(job.status === 'done' && !job.succeeded, 'idle bot fails gatekeeper');
  assert(job.gamesSummary.length <= 10, 'at most 10 games');
  assert(job.gamesSummary[0].seed === job.gamesSummary[1].seed && job.gamesSummary[1].swapped, 'pair 1 same seed swapped back-to-back');
  r = await j(`/api/ladder?token=${tokA}`);
  assert(r.data.standings.length === 0 && r.data.me && !r.data.me.ranked, 'failed player not ranked');
  assert(r.data.gatekeeper.wins === 1 && r.data.gatekeeper.totalMatches === 1, 'gatekeeper stats counted');
  const gatekeeperDefense = r.data.gatekeeper.defenseHistory[0];
  assert(gatekeeperDefense.challengerNickname === '路人甲' && gatekeeperDefense.defended === true &&
    gatekeeperDefense.rankBefore === null && gatekeeperDefense.rankAfter === null &&
    r.data.gatekeeper.defenseWins === 1 && r.data.gatekeeper.defenseLosses === 0,
  'gatekeeper defense history records 路人甲 and the successful defense');

  // 4. Same code same target blocked
  r = await j('/api/ladder/challenge', { method: 'POST', body: JSON.stringify({ authToken: tokA, baseModel: 'Qwen', targetId: 'gatekeeper_fablev2', code: idle }) });
  assert(r.status === 400 && /完全相同/.test(r.data.error), 'identical failed code blocked');

  // 5. Passcode reuse with different nickname blocked; recover works
  r = await j('/api/ladder/auth', { method: 'POST', body: JSON.stringify({ passcode: 'RANK-AAA', nickname: '冒充者' }) });
  assert(r.status === 400 && /绑定/.test(r.data.error), 'passcode bound to nickname');
  r = await j('/api/ladder/auth', { method: 'POST', body: JSON.stringify({ passcode: 'RANK-AAA', mode: 'recover' }) });
  assert(r.status === 200 && r.data.me.nickname === '路人甲', 'recover identity via passcode');

  // 6. Record download (gzip) contains games with 15fps frames + diagnostic
  r = await j(`/api/ladder/record?token=${r.data.authToken}`);
  assert(r.status === 200 && r.data.games.length === job.gamesSummary.length && r.data.games[0].pack.frames.length > 0, 'latest record has all games with frames');
  assert(r.data.games[0].pack.fps === 15, 'record stored at 15fps');
  assert(typeof r.data.diagnosticMarkdown === 'string' && r.data.diagnosticMarkdown.length > 50, 'diagnostic markdown present');

  // 7. Register B (#1 with weak code) and C (#2), test rank_up overtake & #1 self_upgrade
  const authB = (await j('/api/ladder/auth', { method: 'POST', body: JSON.stringify({ passcode: 'RANK-BBB', nickname: '擂主B', baseModel: 'Claude' }) })).data;
  const authC = (await j('/api/ladder/auth', { method: 'POST', body: JSON.stringify({ passcode: 'RANK-CCC', nickname: '攻擂C', baseModel: 'Gemini' }) })).data;
  // Promote B=#1 (idle code) and C=#2 (idle code) on standard track inside test harness to verify rank_up swap + self_upgrade cleanly
  const pB = ladder.state.players[authB.me.playerId];
  const pC = ladder.state.players[authC.me.playerId];
  const stdTrack = ladder.state.tracks.standard;
  stdTrack.stats[pB.id].ranked = true;
  stdTrack.stats[pC.id].ranked = true;
  fs.writeFileSync(ladder._codePath(pB.id, 'standard'), idle, 'utf8');
  fs.writeFileSync(ladder._codePath(pC.id, 'standard'), idle, 'utf8');
  stdTrack.ladderOrder = [pB.id, pC.id];
  ladder._saveState();

  // #1 tries to challenge #2 (downward) -> blocked
  r = await j('/api/ladder/challenge', { method: 'POST', body: JSON.stringify({ authToken: authB.authToken, targetId: pC.id, code: fable }) });
  assert(r.status === 400 && /向上/.test(r.data.error), 'downward challenge rejected');

  // #2 tries to self-upgrade -> blocked (only #1 allowed)
  r = await j('/api/ladder/challenge', { method: 'POST', body: JSON.stringify({ authToken: authC.authToken, targetId: pC.id, code: fable }) });
  assert(r.status === 400 && /第 1 名/.test(r.data.error), '#2 self-upgrade rejected');

  // #2 challenges #1 using fablev2 -> wins and takes #1 spot, #1 drops to #2
  r = await j('/api/ladder/challenge', { method: 'POST', body: JSON.stringify({ authToken: authC.authToken, targetId: pB.id, baseModel: 'Gemini', code: fable }) });
  assert(r.status === 200 && r.data.jobId, 'rank_up challenge accepted');
  job = await waitJob(r.data.jobId);
  console.log('   #2 C(fable) vs #1 B(idle):', job.challengerWins, ':', job.defenderWins);
  assert(job.status === 'done' && job.succeeded && job.rankBefore === 2 && job.rankAfter === 1, 'C overtakes #1');
  r = await j('/api/ladder');
  assert(r.data.standings[0].playerId === pC.id && r.data.standings[0].wins === 1 && r.data.standings[0].totalMatches === 1, 'standings updated #1 C (1/1)');
  assert(r.data.standings[1].playerId === pB.id && r.data.standings[1].wins === 0 && r.data.standings[1].totalMatches === 1, 'defender #2 B totalMatches counted (0/1)');
  const standingB = r.data.standings[1];
  const defenseB = standingB.defenseHistory[0];
  assert(defenseB.challengerNickname === '攻擂C' && defenseB.challengerBaseModel === 'Gemini' && defenseB.defended === false &&
    defenseB.defenderWins === job.defenderWins && defenseB.challengerWins === job.challengerWins && defenseB.draws === job.draws &&
    defenseB.rankBefore === 1 && defenseB.rankAfter === 2 && defenseB.at === ladder.jobs.get(job.jobId).finishedAt &&
    standingB.defenseCount === 1 && standingB.defenseLosses === 1,
  'B defense history records the loss, score, rank change and settlement time');
  const defenseC = r.data.standings[0].defenseHistory;
  r = await j(`/api/ladder?token=${authB.authToken}`);
  assert(JSON.stringify(r.data.me.defenseHistory) === JSON.stringify(standingB.defenseHistory),
    'authenticated defender sees the same history as the standings');

  // #1 C self-upgrades using idle against own fablev2 -> fails & keeps fablev2 code
  r = await j('/api/ladder/challenge', { method: 'POST', body: JSON.stringify({ authToken: authC.authToken, targetId: pC.id, code: idle }) });
  assert(r.status === 200 && r.data.jobId, '#1 self_upgrade accepted');
  job = await waitJob(r.data.jobId);
  assert(job.status === 'done' && !job.succeeded, '#1 weak code fails self_upgrade and keeps strong code');
  assert(fs.readFileSync(ladder._codePath(pC.id), 'utf8').includes('fable'), '#1 defense code preserved');
  r = await j(`/api/ladder?token=${authC.authToken}`);
  assert(defenseC.length === 0 && r.data.me.defenseCount === 0 && r.data.me.defenseHistory.length === 0 &&
    r.data.standings[0].defenseHistory.length === 0,
  'self_upgrade leaves C defense history and totals unchanged');

  // 8. Dual-track isolation & pure cannon (powerupsOn=false) verification
  const strictPureBot = `TT.registerAI('strict_pure', {
    act(obs) {
      if (obs.powerupsOn !== false) throw new Error('Expected obs.powerupsOn === false');
      if ((obs.powerups && obs.powerups.length) || (obs.missiles && obs.missiles.length) || (obs.mines && obs.mines.length) || obs.deathRays) {
        throw new Error('Unexpected powerup entity in pure mode');
      }
      return { up: true, down: false, left: true, right: false, fire: true };
    }
  });`;

  // Same account C (#1 on standard) is initially unranked on pure track
  r = await j(`/api/ladder?mode=pure&token=${authC.authToken}`);
  assert(r.status === 200 && r.data.mode === 'pure' && r.data.powerupsOn === false, 'GET /api/ladder?mode=pure returns pure track');
  assert(r.data.standings.length === 0 && r.data.me && !r.data.me.ranked, 'ranked standard player starts unranked on pure track');
  assert(r.data.tracksSummary.standard.rankedCount === 2 && r.data.tracksSummary.pure.rankedCount === 0, 'tracksSummary reports both track counts');

  // strictPureBot fails preflight on standard track (where obs.powerupsOn === true), but passes on pure track!
  r = await j('/api/ladder/challenge', {
    method: 'POST',
    body: JSON.stringify({ authToken: tokA, ladderMode: 'standard', baseModel: 'Qwen 3', targetId: 'gatekeeper_fablev2', code: strictPureBot }),
  });
  assert(r.status === 400 && /体检/.test(r.data.error), 'strictPureBot rejected on standard preflight (obs.powerupsOn=true)');

  r = await j('/api/ladder/challenge', {
    method: 'POST',
    body: JSON.stringify({ authToken: authC.authToken, ladderMode: 'pure', baseModel: 'Gemini 2.5 Pro', targetId: 'gatekeeper_fablev2', code: strictPureBot }),
  });
  assert(r.status === 200 && r.data.jobId && r.data.job.ladderMode === 'pure' && r.data.job.powerupsOn === false, 'pure track challenge accepted with strictPureBot');
  const pureJob = await waitJob(r.data.jobId);
  assert(pureJob.status === 'done' && pureJob.ladderMode === 'pure' && pureJob.powerupsOn === false, 'pure track challenge completed');

  // Verify pure record & standard record coexist independently without overwriting each other
  const stdRec = await j(`/api/ladder/record?mode=standard&token=${authC.authToken}`);
  const pureRec = await j(`/api/ladder/record?mode=pure&token=${authC.authToken}`);
  assert(stdRec.status === 200 && pureRec.status === 200 && stdRec.data.challengeId !== pureRec.data.challengeId, 'standard and pure records stored independently');
  assert(pureRec.data.powerupsOn === false && pureRec.data.ladderMode === 'pure' && /无道具纯主炮赛/.test(pureRec.data.diagnosticMarkdown), 'pure record & diagnostic reflect pure cannon mode');
  const anyPowerupInPure = pureRec.data.games.some(g => g.pack.frames.some(fr => Array.isArray(fr[5]) && fr[5].length > 0));
  assert(!anyPowerupInPure, 'zero powerups spawned across all frames of pure ladder match');

  // Standard track #1 defense code and standings remain untouched
  r = await j('/api/ladder?mode=standard');
  assert(r.data.standings.length === 2 && r.data.standings[0].playerId === pC.id, 'standard standings unaffected by pure track activity');

  // 9. Admin HTTP route is NOT exposed online
  r = await j('/api/ladder/admin', { method: 'POST', body: JSON.stringify({ action: 'rename' }) });
  assert(r.status === 404, '/api/ladder/admin disabled (not exposed online)');

  await new Promise(r2 => { wss.close(); server.close(r2); });

  // 9. File-store scope isolation test
  const passFile = path.join(tmp, 'passcodes.json');
  const roomCode = generatePasscode('TANK');
  const ladCode = generatePasscode('RANK');
  saveStoreFile(passFile, {
    mode: 'one-time',
    active: [
      { code: roomCode, scope: 'room', createdAt: new Date().toISOString(), note: 'r' },
      { code: ladCode, scope: 'ladder', createdAt: new Date().toISOString(), note: 'l' },
    ],
    used: [],
  });
  const sFile = createArenaServer({ ladderDir: tmp, passcodeFile: passFile });
  await new Promise(r2 => sFile.server.listen(0, '127.0.0.1', r2));
  const fBase = `http://127.0.0.1:${sFile.server.address().port}`;
  const jf = async (u, o) => {
    const res = await fetch(fBase + u, { headers: { 'Content-Type': 'application/json' }, ...o });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
  r = await jf('/api/ladder');
  assert(r.data.gatekeeper.defenseHistory[0].challengerNickname === '路人甲' &&
    r.data.standings[1].defenseHistory[0].challengerNickname === '攻擂C',
  'gatekeeper and player defense histories persist across restart');
  r = await jf('/api/rooms', { method: 'POST', body: JSON.stringify({ nickname: 'HostX', passcode: ladCode }) });
  assert(r.status === 403 && /天梯赛专用口令/.test(r.data.error), 'file-store blocks ladder code from creating room');
  r = await jf('/api/ladder/auth', { method: 'POST', body: JSON.stringify({ passcode: roomCode, nickname: 'PlayerX' }) });
  assert(r.status === 400 && /建房口令/.test(r.data.error), 'file-store blocks room code from ladder auth');
  r = await jf('/api/rooms', { method: 'POST', body: JSON.stringify({ nickname: 'HostX', passcode: roomCode }) });
  assert(r.status === 201, 'file-store allows room code to create room');
  const createdRoomCode = r.data.code;
  const hostRoomTok = r.data.token;

  // 10. Multi-player room LOBBY powerup toggle + ready reset + lock after LOBBY
  const joinP2 = (await jf(`/api/rooms/${createdRoomCode}/join`, { method: 'POST', body: JSON.stringify({ nickname: 'P2', role: 'player' }) })).data;
  await jf(`/api/rooms/${createdRoomCode}/preflight`, { method: 'POST', body: JSON.stringify({ token: hostRoomTok, code: idle, tankName: 'H', baseModel: 'Claude 4' }) });
  await jf(`/api/rooms/${createdRoomCode}/ready`, { method: 'POST', body: JSON.stringify({ token: hostRoomTok, ready: true }) });
  r = await jf(`/api/rooms/${createdRoomCode}?token=${hostRoomTok}`);
  assert(r.data.config.powerupsOn === true && r.data.seats[0].ready === true, 'room initially powerupsOn=true and host ready');

  // Non-host cannot toggle powerups
  r = await jf(`/api/rooms/${createdRoomCode}/powerups`, { method: 'POST', body: JSON.stringify({ token: joinP2.token, powerupsOn: false }) });
  assert(r.status === 400 && /仅房主/.test(r.data.error), 'non-host blocked from toggling room powerups');

  // Host switches room to no-powerups in LOBBY -> resets ready state automatically
  r = await jf(`/api/rooms/${createdRoomCode}/powerups`, { method: 'POST', body: JSON.stringify({ token: hostRoomTok, powerupsOn: false }) });
  assert(r.status === 200 && r.data.powerupsOn === false && r.data.resetReadyCount === 1, 'host switches room to pure mode and resets ready count');
  r = await jf(`/api/rooms/${createdRoomCode}?token=${hostRoomTok}`);
  assert(r.data.config.powerupsOn === false && r.data.seats[0].ready === false, 'room state reflects powerupsOn=false and ready=false');

  // strictPureBot passes preflight in pure room
  r = await jf(`/api/rooms/${createdRoomCode}/preflight`, { method: 'POST', body: JSON.stringify({ token: joinP2.token, code: strictPureBot, tankName: 'PureP2', baseModel: 'GPT 5' }) });
  assert(r.status === 200 && r.data.ok === true, 'strictPureBot passes preflight inside pure room');

  // Once room leaves LOBBY (e.g. ITERATING), powerup mode is locked
  sFile.manager.getRoom(createdRoomCode).phase = 'ITERATING';
  r = await jf(`/api/rooms/${createdRoomCode}/powerups`, { method: 'POST', body: JSON.stringify({ token: hostRoomTok, powerupsOn: true }) });
  assert(r.status === 400 && /仅第 1 轮开战前/.test(r.data.error), 'powerup mode locked after LOBBY');

  r = await jf('/api/ladder/auth', { method: 'POST', body: JSON.stringify({ passcode: ladCode, nickname: 'PlayerX' }) });
  assert(r.status === 200 && r.data.me.nickname === 'PlayerX', 'file-store allows ladder code to register ladder');

  await new Promise(r2 => { sFile.wss.close(); sFile.server.close(r2); });

  // 11. Legacy v1 state.json lossless upgrade test (mirrors production ECS state.json)
  const tmpV1 = fs.mkdtempSync(path.join(os.tmpdir(), 'ladder_v1_'));
  fs.writeFileSync(path.join(tmpV1, 'state.json'), JSON.stringify({
    version: 1,
    updatedAt: '2026-12-09T12:00:00.000Z',
    ladderOrder: ['lp_legacy1'],
    gatekeeper: { id: 'gatekeeper_fablev2', nickname: 'Fable v2', baseModel: '官方基准', wins: 3, totalMatches: 7, defenseWins: 3, defenseLosses: 4, defenseHistory: [] },
    players: {
      lp_legacy1: {
        id: 'lp_legacy1',
        nickname: '老榜一',
        nicknameNorm: '老榜一',
        baseModel: 'Gemini neno',
        passcodeHash: 'h1',
        authTokenHash: 't1',
        wins: 24,
        totalMatches: 35,
        defenseWins: 14,
        defenseLosses: 6,
        defenseHistory: [{ challengeId: 'lc_old', at: '2026-12-09T10:00:00.000Z', challengerNickname: '挑战者', challengerBaseModel: 'Claude 4', defended: true, defenderWins: 6, challengerWins: 2, draws: 0, rankBefore: 1, rankAfter: 1 }],
        ranked: true,
        banned: false,
      },
    },
  }, null, 2));
  const sV1 = createArenaServer({ ladderDir: tmpV1 });
  await new Promise(r2 => sV1.server.listen(0, '127.0.0.1', r2));
  const v1Base = `http://127.0.0.1:${sV1.server.address().port}`;
  const stdMigrated = await (await fetch(`${v1Base}/api/ladder?mode=standard`)).json();
  const pureMigrated = await (await fetch(`${v1Base}/api/ladder?mode=pure`)).json();
  assert(stdMigrated.standings.length === 1 && stdMigrated.standings[0].nickname === '老榜一' && stdMigrated.standings[0].wins === 24 && stdMigrated.standings[0].defenseWins === 14 && stdMigrated.gatekeeper.wins === 3, 'legacy v1 state.json migrated losslessly to standard track');
  assert(pureMigrated.standings.length === 0 && pureMigrated.gatekeeper.wins === 0, 'migrated pure track initialized cleanly');
  await new Promise(r2 => { sV1.wss.close(); sV1.server.close(r2); });
  fs.rmSync(tmpV1, { recursive: true, force: true });
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('LADDER FULL SMOKE PASS');
  process.exit(0);
}

main().catch(err => { console.error(err); process.exit(1); });
