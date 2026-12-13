#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');
const { runPreflight } = require('../server/ai_sandbox');
const { runGame } = require('../server/sim_engine');
const { packGameForClient } = require('../server/room_manager');
const { BUILTIN_BOTS, computeSeriesEloSettlement } = require('../server/ffa_ladder_manager');

const MODE_CONFIG = {
  'duel-plus': { size: 2, mapSize: '9x9', maxGameSec: 90, powerupsOn: true, magazineOn: false },
  duel:        { size: 2, mapSize: '9x9', maxGameSec: 90, powerupsOn: false, magazineOn: false },
  'duel-pure': { size: 2, mapSize: '9x9', maxGameSec: 90, powerupsOn: false, magazineOn: false },
  'duel-mag':  { size: 2, mapSize: '9x9', maxGameSec: 90, powerupsOn: true, magazineOn: true },
  'ffa-plus':  { size: 9, mapSize: '9x9', maxGameSec: 90, powerupsOn: true, magazineOn: false },
  ffa:         { size: 9, mapSize: '9x9', maxGameSec: 90, powerupsOn: false, magazineOn: false },
  'ffa-pure':  { size: 9, mapSize: '9x9', maxGameSec: 90, powerupsOn: false, magazineOn: false },
  'ffa-mag':   { size: 9, mapSize: '9x9', maxGameSec: 90, powerupsOn: true, magazineOn: true },
};

function printHelp() {
  console.log(`用法: node scripts/practice_cli.js [选项] <策略1.js> [策略2.js ...]

选项:
  --mode <模式>     duel-plus (默认) | duel | duel-mag | ffa-plus | ffa | ffa-mag
  --rounds <局数>   整数 2..50，默认 5（逐局轮换席位，换边消除地形偏差）
  --seed <种子>     起始 32 位正整数种子，默认 42
  --json <路径>     输出包含 Action Tape 与 Elo 统计的 UTF-8 JSON 战报
  --html <路径>     输出无需服务器、双击即可 60fps 逐帧复盘的独立 HTML 回放文件
  --help            显示此帮助说明`);
}

function parseArgs(argv) {
  const opts = { mode: 'duel-plus', rounds: 5, seed: 42, jsonOut: '', htmlOut: '', files: [], help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--mode') opts.mode = String(argv[++i] || '');
    else if (a === '--rounds') opts.rounds = Number(argv[++i]);
    else if (a === '--seed') opts.seed = Number(argv[++i]) >>> 0;
    else if (a === '--json') opts.jsonOut = String(argv[++i] || '');
    else if (a === '--html') opts.htmlOut = String(argv[++i] || '');
    else if (!a.startsWith('-')) opts.files.push(a);
    else throw new Error(`未知参数: ${a}`);
  }
  return opts;
}

function buildStandaloneHtml(title, reportGames, packedReplays, settlement) {
  const pubDir = path.join(__dirname, '..', 'public');
  const rendererSource = fs.readFileSync(path.join(pubDir, 'arena_canvas.js'), 'utf8');
  const exporterSource = fs.readFileSync(path.join(pubDir, 'replay_exporter.js'), 'utf8');
  const ctx = { window: {} };
  vm.createContext(ctx);
  vm.runInContext(exporterSource, ctx);
  const exporter = ctx.window.ArenaReplayExporter;
  const standings = settlement.map((r, i) => ({
    seatId: r.seatId,
    overallRank: i + 1,
    nickname: r.nickname,
    tankName: r.nickname,
    baseModel: r.baseModel,
    version: 1,
    totalScore: r.points,
    roundScores: { 1: r.points },
    kills: r.kills,
    deaths: r.deaths,
    suicides: 0,
    wins: r.soloWins,
    avgMs: r.avgMs || '-',
  }));
  return exporter.buildStandaloneReplayHtml({
    roomMeta: { code: 'PRACTICE' },
    standings,
    completedRounds: [{ roundNo: 1, weight: 1, games: reportGames }],
    honors: [],
    replays: packedReplays,
    title,
    rendererSource,
    exporterSource,
  });
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }
  const cfg = MODE_CONFIG[opts.mode];
  if (!cfg) throw new Error(`不支持的模式 "${opts.mode}"，可选：${Object.keys(MODE_CONFIG).join(', ')}`);
  if (!Number.isInteger(opts.rounds) || opts.rounds < 2 || opts.rounds > 50) {
    throw new Error('--rounds 须为 2..50 之间的整数');
  }
  if (opts.files.length < 1 || opts.files.length > cfg.size) {
    throw new Error(`模式 ${opts.mode} 需传入 1..${cfg.size} 个 .js 策略文件`);
  }

  const participants = [];
  for (let i = 0; i < opts.files.length; i++) {
    const fp = path.resolve(opts.files[i]);
    if (!fs.existsSync(fp)) throw new Error(`找不到策略文件: ${fp}`);
    const code = fs.readFileSync(fp, 'utf8');
    const pf = runPreflight(code, { powerupsOn: cfg.powerupsOn, magazineOn: cfg.magazineOn });
    if (!pf.ok) {
      throw new Error(`文件 ${path.basename(fp)} 未通过 QuickJS 沙盒预检: ${pf.error}`);
    }
    participants.push({
      id: `P${i + 1}`,
      seatId: i + 1,
      isBuiltin: false,
      nickname: `P${i + 1}:${path.basename(fp, '.js')}`.slice(0, 20),
      strategyName: path.basename(fp, '.js'),
      fileName: path.basename(fp),
      sha256: crypto.createHash('sha256').update(code, 'utf8').digest('hex'),
      bytes: pf.codeBytes,
      probe: { avgMs: pf.avgMs, maxMs: pf.maxMs, qjsAvgMs: pf.qjsAvgMs, qjsPeakMemoryKb: pf.qjsPeakMemoryKb },
      baseModel: '本地测试策略',
      startRating: 1000,
      code,
    });
  }

  const needed = cfg.size - participants.length;
  if (needed > 0) {
    const bots = [...BUILTIN_BOTS]
      .sort((a, b) => Math.abs(a.rating - 1000) - Math.abs(b.rating - 1000))
      .slice(0, needed);
    bots.forEach((b, idx) => {
      participants.push({
        id: b.id,
        seatId: participants.length + 1,
        isBuiltin: true,
        nickname: b.nickname,
        strategyName: b.strategyName,
        fileName: b.file,
        sha256: '',
        bytes: Buffer.byteLength(b.code, 'utf8'),
        probe: null,
        baseModel: b.baseModel,
        startRating: b.rating,
        code: b.code,
      });
    });
  }

  let order = [...participants];
  const roundOutcomes = [];
  const gamesJson = [];
  const reportGames = [];
  const packedReplays = [];
  const totalFramesAcc = { frames: 0, timeouts: 0 };

  for (let r = 1; r <= opts.rounds; r++) {
    if (r > 1) order.push(order.shift());
    const seed = (opts.seed + Math.imul(r - 1, 0x9e3779b9)) >>> 0;
    const g = runGame({
      seed,
      roundNo: 1,
      gameNo: r,
      powerupsOn: cfg.powerupsOn,
      magazineOn: cfg.magazineOn,
      dynamicZoneOn: true,
      overtimeOn: false,
      maxGameSec: cfg.maxGameSec,
      mapSize: cfg.mapSize,
      frameStride: opts.htmlOut ? 1 : 4,
      players: order.map(p => ({
        seatId: p.seatId,
        tankName: p.nickname,
        baseModel: p.baseModel,
        version: 1,
        code: p.code,
      })),
    });

    totalFramesAcc.frames += Math.round(g.durationSec * 60);
    if (g.timedOut) totalFramesAcc.timeouts++;

    const stBySeat = new Map((g.standings || []).map(s => [s.seatId, s]));
    const entries = participants.map(p => {
      const st = stBySeat.get(p.seatId);
      const ps = g.playerStats?.[p.seatId];
      return {
        id: p.id,
        seatId: p.seatId,
        place: st ? st.rank : cfg.size,
        kills: st ? st.kills : 0,
        dead: st ? !st.alive : true,
        soloWin: Boolean(!g.timedOut && g.winnerId === p.seatId),
        faulted: Boolean(ps && (ps.timeouts >= 40 || ps.errors > 5)),
      };
    });
    roundOutcomes.push({ round: r, seed, entries });
    gamesJson.push({
      round: r,
      seed,
      durationSec: g.durationSec,
      timeout: g.timedOut,
      winnerSeatId: g.winnerId,
      players: order.map(p => p.id),
      results: order.map(p => {
        const st = stBySeat.get(p.seatId);
        const ps = g.playerStats?.[p.seatId];
        return {
          id: p.id,
          place: st ? st.rank : cfg.size,
          kills: st ? st.kills : 0,
          alive: st ? st.alive : false,
          avgMs: ps ? ps.avgMs : 0,
          maxMs: ps ? ps.maxMs : 0,
        };
      }),
      tape: g.actionTape.tape,
    });

    if (opts.htmlOut) {
      const header = {
        roundNo: 1, gameNo: r, totalGames: opts.rounds, seed, cols: g.cols, rows: g.rows,
        board: g.board, walls: g.walls, rosterColors: g.rosterColors, maxGameSec: cfg.maxGameSec,
        powerupsOn: cfg.powerupsOn, magazineOn: cfg.magazineOn, dynamicZoneOn: true,
        durationSec: g.durationSec, timedOut: g.timedOut, winnerId: g.winnerId,
        players: order.map(p => ({ seatId: p.seatId, nickname: p.nickname, tankName: p.nickname, baseModel: p.baseModel, version: 1 })),
      };
      reportGames.push({ gameNo: r, seed, cols: g.cols, rows: g.rows, durationSec: g.durationSec, timedOut: g.timedOut, winnerId: g.winnerId, standings: g.standings });
      packedReplays.push({ roundNo: 1, gameNo: r, pack: packGameForClient(header, g, 60) });
    }
  }

  const settlement = computeSeriesEloSettlement(participants, roundOutcomes).map(row => {
    const p = participants.find(x => x.id === row.id);
    return { ...row, seatId: p.seatId, avgMs: p.probe ? p.probe.avgMs : '-' };
  });

  const report = {
    format: 'tank-practice-v1',
    rules: '2.2-arena',
    status: 'done',
    mode: opts.mode,
    size: cfg.size,
    powerups: cfg.powerupsOn,
    magazine: cfg.magazineOn,
    seed: opts.seed,
    rounds: opts.rounds,
    frames: totalFramesAcc.frames,
    timeouts: totalFramesAcc.timeouts,
    players: participants.map(p => ({
      id: p.id,
      nickname: p.nickname,
      fileName: p.fileName,
      bytes: p.bytes,
      sha256: p.sha256,
      probe: p.probe,
    })),
    settlement,
    games: gamesJson,
  };

  if (opts.jsonOut) {
    if (opts.jsonOut === '-') process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    else fs.writeFileSync(path.resolve(opts.jsonOut), JSON.stringify(report, null, 2) + '\n', 'utf8');
  }
  if (opts.htmlOut) {
    const html = buildStandaloneHtml(`本地批量对测 (${opts.mode} · ${opts.rounds}局 · Seed ${opts.seed})`, reportGames, packedReplays, settlement);
    fs.writeFileSync(path.resolve(opts.htmlOut), html, 'utf8');
  }

  if (opts.jsonOut !== '-') {
    console.log(`\n=== 批量对测完成 (${opts.mode} · ${opts.rounds} 局 · Seed ${opts.seed}) ===`);
    for (const s of settlement) {
      const sign = s.delta >= 0 ? '+' : '';
      console.log(`  #${s.seriesPlace} ${s.nickname.padEnd(18)} | 对比分 ${String(s.points).padStart(5)} | 独胜 ${s.soloWins}/${opts.rounds} | 击杀 ${s.kills} | Elo ${s.startRating} -> ${s.newRating} (${sign}${s.delta})`);
    }
    if (opts.jsonOut) console.log(`JSON 战报已写入: ${path.resolve(opts.jsonOut)}`);
    if (opts.htmlOut) console.log(`60fps 离线 HTML 回放已写入: ${path.resolve(opts.htmlOut)}`);
  }
}

try {
  main();
} catch (err) {
  console.error('practice_cli 执行失败:', err.message || err);
  process.exit(1);
}
