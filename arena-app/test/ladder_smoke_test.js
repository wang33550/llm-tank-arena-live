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
  // Promote B=#1 (idle code) and C=#2 (idle code) inside test harness to verify rank_up swap + self_upgrade cleanly
  const pB = ladder.state.players[authB.me.playerId];
  const pC = ladder.state.players[authC.me.playerId];
  pB.ranked = true;
  pC.ranked = true;
  fs.writeFileSync(ladder._codePath(pB.id), idle, 'utf8');
  fs.writeFileSync(ladder._codePath(pC.id), idle, 'utf8');
  ladder.state.ladderOrder = [pB.id, pC.id];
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

  // 8. Admin HTTP route is NOT exposed online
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
  r = await jf('/api/ladder/auth', { method: 'POST', body: JSON.stringify({ passcode: ladCode, nickname: 'PlayerX' }) });
  assert(r.status === 200 && r.data.me.nickname === 'PlayerX', 'file-store allows ladder code to register ladder');

  await new Promise(r2 => { sFile.wss.close(); sFile.server.close(r2); });
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('LADDER FULL SMOKE PASS');
  process.exit(0);
}

main().catch(err => { console.error(err); process.exit(1); });
