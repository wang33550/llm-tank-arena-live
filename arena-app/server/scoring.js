'use strict';

/**
 * Composite scoring, round aggregation, honors, and per-round strictly-scoped
 * diagnostic packet generator (NEVER exposes opponent source or future data).
 */

function computeGameScores(results, gameDurationSec, roundWeight = 1.0, opts = {}) {
  // results: [{ seatId, alive, survivalSec, kills, suicides }]
  const n = results.length;
  const dur = Math.max(0.1, gameDurationSec);
  const timedOut = !!opts.timedOut;

  // Rank: living tanks tie for top ranks ordered by kills desc, survivalSec desc?
  // Wait: living tanks at timeout share rank evenly; dead tanks ordered by survivalSec desc (then kills desc)
  const ordered = [...results].sort((a, b) => {
    if (a.alive !== b.alive) return a.alive ? -1 : 1;
    if (Math.abs(b.survivalSec - a.survivalSec) > 0.02) return b.survivalSec - a.survivalSec;
    return b.kills - a.kills;
  });

  // Group ties: alive tanks tie together; dead tanks within 0.02s tie together
  let idx = 0;
  const rankMap = new Map();
  while (idx < ordered.length) {
    let end = idx + 1;
    while (
      end < ordered.length &&
      ordered[end].alive === ordered[idx].alive &&
      (ordered[idx].alive || Math.abs(ordered[end].survivalSec - ordered[idx].survivalSec) <= 0.02)
    ) {
      end++;
    }
    // Average rank across positions [idx+1 .. end]
    const avgRank = (idx + 1 + end) / 2;
    for (let k = idx; k < end; k++) {
      rankMap.set(ordered[k].seatId, avgRank);
    }
    idx = end;
  }

  return results.map(r => {
    const rank = rankMap.get(r.seatId) || n;
    const killPts = r.kills * 3.0;
    const rawRankPts = n > 1 ? 4.0 * Math.pow((n - rank) / (n - 1), 1.5) : 4.0;
    // Honor original rule: 120s timeout draws do not count as a full win -> surviving rank points halved
    const rankPts = timedOut && r.alive ? rawRankPts * 0.5 : rawRankPts;
    const survRatio = Math.max(0, Math.min(1, r.survivalSec / dur));
    const survPts = 2.0 * survRatio;
    const deathPen = r.alive ? 0.0 : -1.0;
    const suicidePen = (r.suicides || 0) * -1.5;
    const rawTotal = killPts + rankPts + survPts + deathPen + suicidePen;
    const weightedTotal = rawTotal * roundWeight;
    const won = !timedOut && rank === 1 && r.alive;
    return {
      seatId: r.seatId,
      rank: Number(rank.toFixed(2)),
      won,
      kills: r.kills,
      deaths: r.alive ? 0 : 1,
      suicides: r.suicides || 0,
      survivalSec: Number(r.survivalSec.toFixed(2)),
      survivalRatio: Number(survRatio.toFixed(3)),
      breakdown: {
        killPts: Number(killPts.toFixed(2)),
        rankPts: Number(rankPts.toFixed(2)),
        survPts: Number(survPts.toFixed(2)),
        deathPen: Number(deathPen.toFixed(2)),
        suicidePen: Number(suicidePen.toFixed(2)),
      },
      rawScore: Number(rawTotal.toFixed(2)),
      score: Number(weightedTotal.toFixed(2)),
    };
  });
}

function getRoundWeight(roundNo, progressiveScoring) {
  if (!progressiveScoring) return 1.0;
  const table = { 1: 1.0, 2: 1.1, 3: 1.25, 4: 1.5 };
  return table[roundNo] || 1.0;
}

function aggregateStandings(seats, completedRounds) {
  const map = new Map();
  for (const s of seats) {
    map.set(s.seatId, {
      seatId: s.seatId,
      nickname: s.nickname || `席位 ${s.seatId}`,
      tankName: s.tankName || `Tank-${s.seatId}`,
      baseModel: s.baseModel || '-',
      version: s.currentVersion || 0,
      totalScore: 0,
      roundScores: { 1: 0, 2: 0, 3: 0, 4: 0 },
      kills: 0,
      deaths: 0,
      suicides: 0,
      wins: 0,
      totalSurvivalSec: 0,
      totalDurationSec: 0,
      gamesPlayed: 0,
      frameMsSum: 0,
      frameCount: 0,
      errors: 0,
      timeouts: 0,
    });
  }

  for (const r of completedRounds) {
    for (const g of r.games) {
      for (const p of g.standings) {
        const entry = map.get(p.seatId);
        if (!entry) continue;
        entry.totalScore += p.score;
        entry.roundScores[r.roundNo] = (entry.roundScores[r.roundNo] || 0) + p.score;
        entry.kills += p.kills;
        entry.deaths += p.deaths;
        entry.suicides += p.suicides;
        if (p.won) entry.wins += 1;
        entry.totalSurvivalSec += p.survivalSec;
        entry.totalDurationSec += g.durationSec;
        entry.gamesPlayed += 1;
        const ps = g.playerStats?.[p.seatId];
        if (ps) {
          entry.frameMsSum += ps.avgMs * (ps.ticks || 1);
          entry.frameCount += ps.ticks || 1;
          entry.errors += ps.errors || 0;
          entry.timeouts += ps.timeouts || 0;
        }
      }
    }
  }

  const list = [...map.values()].map(e => ({
    ...e,
    totalScore: Number(e.totalScore.toFixed(2)),
    roundScores: Object.fromEntries(
      Object.entries(e.roundScores).map(([k, v]) => [k, Number(v.toFixed(2))])
    ),
    avgSurvivalSec: e.gamesPlayed ? Number((e.totalSurvivalSec / e.gamesPlayed).toFixed(2)) : 0,
    avgSurvivalRatio: e.totalDurationSec ? Number((e.totalSurvivalSec / e.totalDurationSec).toFixed(3)) : 0,
    avgMs: e.frameCount ? Number((e.frameMsSum / e.frameCount).toFixed(3)) : 0,
  }));

  list.sort((a, b) => {
    if (Math.abs(b.totalScore - a.totalScore) > 0.001) return b.totalScore - a.totalScore;
    if (b.kills !== a.kills) return b.kills - a.kills;
    if (a.deaths !== b.deaths) return a.deaths - b.deaths;
    return b.avgSurvivalRatio - a.avgSurvivalRatio;
  });

  list.forEach((row, i) => { row.overallRank = i + 1; });
  return list;
}

function computeHonors(standings, completedRounds) {
  if (!standings.length) return [];
  const honors = [];
  const champ = standings[0];
  honors.push({
    key: 'champion',
    title: '总冠军',
    seatId: champ.seatId,
    tankName: champ.tankName,
    detail: `总积分 ${champ.totalScore} 分（${champ.kills} 杀 / ${champ.wins} 局吃鸡）`,
  });

  // Strongest evolution: R4 - R1 gain
  if (completedRounds.length >= 2) {
    const firstR = completedRounds[0].roundNo;
    const lastR = completedRounds[completedRounds.length - 1].roundNo;
    const evoSorted = [...standings].sort(
      (a, b) => (b.roundScores[lastR] - b.roundScores[firstR]) - (a.roundScores[lastR] - a.roundScores[firstR])
    );
    const bestEvo = evoSorted[0];
    const delta = Number((bestEvo.roundScores[lastR] - bestEvo.roundScores[firstR]).toFixed(2));
    honors.push({
      key: 'evolution',
      title: '最强迭代进化奖',
      seatId: bestEvo.seatId,
      tankName: bestEvo.tankName,
      detail: `第 ${lastR} 轮较第 ${firstR} 轮净增 ${delta >= 0 ? '+' : ''}${delta} 分`,
    });
  }

  const sniper = [...standings].sort((a, b) => b.kills - a.kills || a.deaths - b.deaths)[0];
  honors.push({
    key: 'sniper',
    title: '几何狙神奖',
    seatId: sniper.seatId,
    tankName: sniper.tankName,
    detail: `全场最高有效击败 ${sniper.kills} 次`,
  });

  const maxSuicide = [...standings].sort((a, b) => b.suicides - a.suicides)[0];
  if (maxSuicide && maxSuicide.suicides > 0) {
    honors.push({
      key: 'suicide',
      title: '艺术自爆奖',
      seatId: maxSuicide.seatId,
      tankName: maxSuicide.tankName,
      detail: `累计乌龙自杀 ${maxSuicide.suicides} 次`,
    });
  }

  const halfIdx = Math.max(1, Math.ceil(standings.length / 2));
  const topHalf = standings.slice(0, halfIdx);
  const fastest = [...topHalf].sort((a, b) => a.avgMs - b.avgMs)[0];
  if (fastest) {
    honors.push({
      key: 'efficient',
      title: '极致算力奖',
      seatId: fastest.seatId,
      tankName: fastest.tankName,
      detail: `前 50% 强手中单帧最轻仅 ${fastest.avgMs} ms/帧`,
    });
  }

  return honors;
}

function buildPlayerDiagnostic(room, roundNo, seatId) {
  const validRounds = room.rounds.filter(r => r.roundNo <= roundNo);
  const currentRound = validRounds.find(r => r.roundNo === roundNo);
  if (!currentRound) {
    throw new Error(`Round ${roundNo} has not finished yet.`);
  }

  const seat = room.seats.find(s => s.seatId === seatId);
  if (!seat) {
    throw new Error(`Seat ${seatId} not found.`);
  }

  const standingsAll = aggregateStandings(room.seats, validRounds);
  const myOverall = standingsAll.find(s => s.seatId === seatId);

  const roundGames = [];
  const deathCauses = {};
  const preDeathSlices = [];
  const runtimeErrors = [];
  let rKills = 0;
  let rDeaths = 0;
  let rSuicides = 0;
  let rWins = 0;
  let rScore = 0;
  let rSurv = 0;
  let rDur = 0;
  let rTimeouts = 0;
  let rErrCount = 0;

  // Opponent anonymized style metrics (strictly NO opponent source code!)
  const oppAgg = new Map();
  for (const s of room.seats) {
    if (s.seatId !== seatId) {
      oppAgg.set(s.seatId, {
        seatId: s.seatId,
        tankName: s.tankName,
        baseModel: s.baseModel,
        kills: 0,
        bounceKills: 0,
        suicides: 0,
        deaths: 0,
        firePresses: 0,
        score: 0,
      });
    }
  }

  for (const g of currentRound.games) {
    const meStanding = g.standings.find(p => p.seatId === seatId);
    const meStats = g.playerStats?.[seatId];
    if (meStanding) {
      rKills += meStanding.kills;
      rDeaths += meStanding.deaths;
      rSuicides += meStanding.suicides;
      if (meStanding.won) rWins += 1;
      rScore += meStanding.score;
      rSurv += meStanding.survivalSec;
      rDur += g.durationSec;
    }
    if (meStats) {
      rTimeouts += meStats.timeouts || 0;
      rErrCount += meStats.errors || 0;
      if (meStats.errorSamples?.length) {
        runtimeErrors.push({ gameNo: g.gameNo, errors: meStats.errorSamples });
      }
    }

    // Track opponent stats from killFeed & standings
    for (const ev of g.killFeed || []) {
      if (ev.victim === seatId) {
        const causeKey = ev.self ? `自杀:${ev.how}` : `被击败:${ev.how}`;
        deathCauses[causeKey] = (deathCauses[causeKey] || 0) + 1;
      }
      if (ev.killer && ev.killer !== seatId && oppAgg.has(ev.killer)) {
        const oa = oppAgg.get(ev.killer);
        if (String(ev.how || '').includes('反弹')) oa.bounceKills += 1;
      }
    }

    for (const p of g.standings) {
      if (p.seatId !== seatId && oppAgg.has(p.seatId)) {
        const oa = oppAgg.get(p.seatId);
        oa.kills += p.kills;
        oa.deaths += p.deaths;
        oa.suicides += p.suicides;
        oa.score += p.score;
        const ps = g.playerStats?.[p.seatId];
        if (ps) oa.firePresses += ps.firePresses || 0;
      }
    }

    const mySlice = g.preDeathSlices?.[seatId];
    if (mySlice && mySlice.length) {
      const deathEv = (g.killFeed || []).find(ev => ev.victim === seatId);
      preDeathSlices.push({
        gameNo: g.gameNo,
        seed: g.seed,
        boardSize: `${g.cols}x${g.rows}`,
        deathCause: deathEv ? (deathEv.self ? `自杀(${deathEv.how})` : `被 #${deathEv.killer} 击败(${deathEv.how})`) : '未知',
        framesBeforeDeath: mySlice.slice(-18), // concise last ~1.2s at 15Hz
      });
    }

    roundGames.push({
      gameNo: g.gameNo,
      seed: g.seed,
      board: `${g.cols}x${g.rows}`,
      durationSec: g.durationSec,
      timedOut: g.timedOut,
      rank: meStanding?.rank,
      score: meStanding?.score,
      kills: meStanding?.kills,
      suicides: meStanding?.suicides,
      survivalSec: meStanding?.survivalSec,
      deathCause: (g.killFeed || []).find(ev => ev.victim === seatId)?.how || (meStanding?.won ? '存活吃鸡' : '局终存活'),
    });
  }

  const oppProfiles = [...oppAgg.values()].map(o => ({
    tankName: o.tankName,
    baseModel: o.baseModel,
    roundScore: Number(o.score.toFixed(2)),
    kills: o.kills,
    bounceKillRatio: o.kills ? Number((o.bounceKills / o.kills).toFixed(2)) : 0,
    suicides: o.suicides,
    avgShotsPerGame: Number((o.firePresses / Math.max(1, currentRound.games.length)).toFixed(1)),
  }));

  const powerupsOn = room.config?.powerupsOn !== false;
  const modeLabel = powerupsOn ? '标准道具赛（随机刷新特殊武器）' : '无道具纯主炮赛（禁用全部道具，墙体恒定不变）';

  const jsonPacket = {
    scopeNotice: `Strictly scoped to completed rounds 1..${roundNo} of Room ${room.code}. Zero external match data or opponent source code included.`,
    roomCode: room.code,
    roundNo,
    powerupsOn,
    seatId,
    tankName: seat.tankName,
    baseModel: seat.baseModel,
    codeVersion: `v${seat.currentVersion}`,
    roundSummary: {
      roundScore: Number(rScore.toFixed(2)),
      kills: rKills,
      deaths: rDeaths,
      suicides: rSuicides,
      wins: rWins,
      avgSurvivalSec: Number((rSurv / Math.max(1, currentRound.games.length)).toFixed(2)),
      avgSurvivalRatio: Number((rSurv / Math.max(0.1, rDur)).toFixed(3)),
      timeouts: rTimeouts,
      runtimeErrors: rErrCount,
      overallRankAfterRound: myOverall?.overallRank,
      cumulativeScore: myOverall?.totalScore,
    },
    leaderboardSnapshot: standingsAll.map(s => ({
      rank: s.overallRank,
      tankName: s.tankName,
      baseModel: s.baseModel,
      version: `v${s.version}`,
      totalScore: s.totalScore,
      kills: s.kills,
      deaths: s.deaths,
      suicides: s.suicides,
      avgSurvivalRatio: s.avgSurvivalRatio,
    })),
    deathCauses,
    opponentStyleSummary: oppProfiles,
    roundGames,
    runtimeErrors,
    preDeathSlices,
  };

  const promptRules = [
    `1. 必须保持单文件纯 JS（禁止 require/import/fetch），保留 TT.registerAI(...) 接口，禁止写死 9x9 地图尺寸，必须动态读取 obs.cols / obs.rows / obs.cell / obs.origin / obs.walls；`,
    `2. 重点修复本轮高频死因：${Object.keys(deathCauses).join('、') || '进一步提升击杀效率与主动压迫'}（特别检查炮口顶墙开火与自身子弹反弹自杀拦截）；`,
    `3. 保持单帧平均耗时 < 6ms（稳态硬上限 50ms，预检均帧 ≤ 8ms），确保不超时；`,
  ];
  if (!powerupsOn) {
    promptRules.push(
      `4. 本场为【无道具纯主炮赛】（obs.powerupsOn === false）：全场无道具箱、无导弹/地雷/死亡射线/破墙器，常规局迷宫墙体恒定不变（仅超时缩圈加时赛会换小图）；请精简掉冗余的抢道具与每帧拆墙重算逻辑，将全部算力预算集中于多跳几何反弹瞄准、未来弹道预测躲避、自身在场反弹弹限额控制与走廊卡位博弈；`,
      `5. 简要列出你本次改了哪 3 个点，方便我填写本轮迭代说明。`
    );
  } else {
    promptRules.push(`4. 简要列出你本次改了哪 3 个点，方便我填写本轮迭代说明。`);
  }

  const mdLines = [
    `# 第 ${roundNo} 轮战报诊断包 · ${seat.tankName} (v${seat.currentVersion})`,
    ``,
    `> **公平声明**：本诊断包仅包含房间 \`${room.code}\` 已完成的第 1–${roundNo} 轮官方比赛遥测，不含任何对手源码与场外数据。`,
    ``,
    `## 1. 本轮核心成绩（第 ${roundNo} 轮 / ${currentRound.games.length} 局）`,
    `- **武器规则模式**：${modeLabel}`,
    `- **本轮总分**：\`${jsonPacket.roundSummary.roundScore}\` 分（累计总分 \`${jsonPacket.roundSummary.cumulativeScore}\`，当前总榜第 **#${jsonPacket.roundSummary.overallRankAfterRound}** 名）`,
    `- **击败 / 阵亡 / 自杀 / 吃鸡**：\`${rKills}\` 杀 / \`${rDeaths}\` 死 / \`${rSuicides}\` 自杀 / \`${rWins}\` 吃鸡`,
    `- **场均存活**：\`${jsonPacket.roundSummary.avgSurvivalSec}s\`（占局时 \`${Math.round(jsonPacket.roundSummary.avgSurvivalRatio * 100)}%\`）`,
    `- **运行健康度**：单帧超时 \`${rTimeouts}\` 次，异常报错 \`${rErrCount}\` 次`,
    ``,
    `## 2. 本轮 ${currentRound.games.length} 局明细`,
    `| 局次 | Seed | 地图 | 时长 | 名次 | 本局得分 | 杀/自杀 | 结局 / 死因 |`,
    `|---|---|---|---|---|---|---|---|`,
    ...roundGames.map(
      g => `| 第 ${g.gameNo} 局 | \`${g.seed}\` | \`${g.board}\` | ${g.durationSec}s | #${g.rank} | **${g.score}** | ${g.kills}/${g.suicides} | ${g.deathCause} |`
    ),
    ``,
    `## 3. 阵亡原因分布`,
    ...(Object.keys(deathCauses).length
      ? Object.entries(deathCauses).map(([k, v]) => `- **${k}**：${v} 次`)
      : [`- 本轮零阵亡，全程存活！`]),
    ``,
    `## 4. 对手战斗风格画像（公开统计，无源码）`,
    `| 坦克 | 基座模型 | 本轮得分 | 击败 | 反弹击杀占比 | 场均开火按键 | 自杀 |`,
    `|---|---|---|---|---|---|---|`,
    ...oppProfiles.map(
      o => `| ${o.tankName} | ${o.baseModel} | ${o.roundScore} | ${o.kills} | ${Math.round(o.bounceKillRatio * 100)}% | ${o.avgShotsPerGame} | ${o.suicides} |`
    ),
    ``,
    `## 5. 阵亡前关键帧切片（最多展示近 3 次阵亡的最后几帧）`,
    ...(preDeathSlices.slice(0, 3).flatMap(sl => [
      `### 第 ${sl.gameNo} 局 (${sl.boardSize}) — ${sl.deathCause}`,
      '```json',
      JSON.stringify(sl.framesBeforeDeath.slice(-8)),
      '```',
    ])),
    ``,
    `## 6. 一键复制给 AI 的定向迭代 Prompt（直接连同你当前代码粘贴）`,
    '```text',
    `这是我的迷宫坦克 AI（当前版本 v${seat.currentVersion}）在房间 ${room.code} 第 ${roundNo} 轮（${currentRound.games.length} 局，单局上限 ${room.config?.maxGameSec || 120}s，模式：${powerupsOn ? '标准道具赛 obs.powerupsOn=true' : '无道具纯主炮赛 obs.powerupsOn=false'}）的官方真实对战诊断数据。`,
    `请严格仅依据上述官方战报暴露的问题进行针对性迭代优化（不得引入外部刷参数据），输出一版可直接运行的单文件 JavaScript 代码：`,
    ...promptRules,
    '```',
  ];

  return {
    json: jsonPacket,
    markdown: mdLines.join('\n'),
  };
}

module.exports = {
  computeGameScores,
  getRoundWeight,
  aggregateStandings,
  computeHonors,
  buildPlayerDiagnostic,
};
