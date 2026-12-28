const { test } = require('node:test');
const assert = require('node:assert/strict');
require('reflect-metadata');
require('tsconfig-paths').register({ baseUrl: './dist', paths: { '@/*': ['*'] } });

const { simulateMatchEngine } = require('../dist/modules/matches/match-engine');
const { ROLE_FAMILIES } = require('../dist/modules/matches/player-suitability');
const {
  MATCH_EXECUTION_MODEL_V2,
  ROLE_BEHAVIOURS_V2,
  calculatePlayerRatingV2,
  captainRallyFactor,
  leadManagementProfile,
  preferredFootModifier,
  roleFactorV2,
  scoreSubstitutionUrgency,
  tacticalSubDuty,
  teamFoulWeight,
  tickFoulProbability,
} = require('../dist/modules/matches/match-engine-v2-6-policy');
const {
  classifyInjurySeverity,
  selectInjuryType,
} = require('../dist/modules/matches/match-result.service');
const {
  partitionConflictFreeChunks,
} = require('../dist/modules/matches/match-auto-scheduler.service');
const { actionInput } = require('./helpers/execution-fixture.cjs');
const { fixture: lineupFixture } = require('./helpers/match-lineup-fixture.cjs');

function actionV2Input(seed = 42) {
  const input = actionInput(seed);
  input.config.executionModel = MATCH_EXECUTION_MODEL_V2;
  return input;
}

test('2.6 replays a JSON snapshot immutably and keeps 2.5 on frozen module', () => {
  const v25 = actionInput(73);
  assert.equal(simulateMatchEngine(v25).version, '2.5.0');

  const input = actionV2Input(73), saved = structuredClone(input);
  const result = simulateMatchEngine(input);
  assert.equal(result.version, '2.6.0');
  assert.deepEqual(input, saved);
  assert.deepEqual(result, simulateMatchEngine(JSON.parse(JSON.stringify(input))));
});

test('all 36 play styles are mapped in ROLE_BEHAVIOURS_V2 and all 33 outfield styles receive roleFactorV2 bonus', () => {
  const allStyles = Object.keys(ROLE_FAMILIES);
  assert.equal(allStyles.length, 36);
  const gkStyles = new Set(['SWEEPER_KEEPER', 'SHOT_STOPPER', 'COMMANDING_KEEPER']);
  for (const style of allStyles) {
    assert.ok(ROLE_BEHAVIOURS_V2[style], `Missing ROLE_BEHAVIOURS_V2 entry for ${style}`);
    if (!gkStyles.has(style)) {
      const dummy = { role: style, duty: 'SUPPORT', traits: {}, instructions: [] };
      const bonuses = ['attack', 'control', 'defense'].map(mode => roleFactorV2(dummy, mode, false));
      assert.ok(bonuses.some(b => b > 1), `Style ${style} must earn roleFactorV2 bonus in at least one mode`);
    }
  }
});

test('leadManagementProfile eases attacking frenzy at 3+ goal lead and reduces extreme blowouts', () => {
  assert.equal(leadManagementProfile(0).attackScale, 1);
  assert.equal(leadManagementProfile(2).chanceScale, 1);
  assert.equal(leadManagementProfile(2).shouldEaseMentality, false);

  const up3 = leadManagementProfile(3);
  const up5 = leadManagementProfile(5);
  assert.equal(up3.shouldEaseMentality, true);
  assert.ok(up3.attackScale < 1 && up3.chanceScale < 1 && up3.tempoReduction > 0 && up3.controlScale > 1);
  assert.ok(up5.chanceScale < up3.chanceScale && up5.tempoReduction > up3.tempoReduction);

  // Paired mismatch: 88-OVR powerhouse vs 45-OVR minnow across 80 seeds.
  let v25MaxMargin = 0, v26MaxMargin = 0;
  let v25Huge = 0, v26Huge = 0;
  let v26Wins = 0, protectEvents = 0;
  for (let seed = 500; seed < 580; seed++) {
    for (const [isV26, input] of [[false, actionInput(seed)], [true, actionV2Input(seed)]]) {
      for (const p of input.home.players) {
        p.ovr = 88;
        for (const k of Object.keys(p.attributes)) p.attributes[k] = 88;
      }
      for (const p of input.away.players) {
        p.ovr = 45;
        for (const k of Object.keys(p.attributes)) p.attributes[k] = 45;
      }
      input.home.tactic.mentality = 'VERY_ATTACKING';
      input.home.tactic.tempo = 85;
      const result = simulateMatchEngine(input);
      const margin = Math.abs(result.homeScore - result.awayScore);
      if (isV26) {
        v26MaxMargin = Math.max(v26MaxMargin, margin);
        if (margin >= 6) v26Huge++;
        if (result.winnerClubId === input.home.id) v26Wins++;
        protectEvents += result.events.filter(e => e.eventType === 'TACTICAL_CHANGE' && e.data?.reason === 'PROTECT_BIG_LEAD').length;
      } else {
        v25MaxMargin = Math.max(v25MaxMargin, margin);
        if (margin >= 6) v25Huge++;
      }
    }
  }
  assert.ok(v26Wins >= 65, `Stronger team must still dominate wins (${v26Wins}/80)`);
  assert.ok(protectEvents > 0, 'Expected PROTECT_BIG_LEAD tactical changes');
  assert.ok(v26Huge < v25Huge || v26MaxMargin <= v25MaxMargin,
    `Expected fewer huge blowouts in 2.6 (${v26Huge}, max ${v26MaxMargin}) vs 2.5 (${v25Huge}, max ${v25MaxMargin})`);
});

test('contextual foul weighting penalizes high pressing and GET_STUCK_IN over STAY_ON_FEET_DEF', () => {
  const aggressive = teamFoulWeight({
    possessionShare: 0.35, pressing: 90, instructions: ['GET_STUCK_IN', 'COUNTER_PRESS'],
    coachDiscipline: 30, averageFitness: 60,
  });
  const disciplined = teamFoulWeight({
    possessionShare: 0.65, pressing: 20, instructions: ['STAY_ON_FEET_DEF', 'REGROUP_DEFENCE'],
    coachDiscipline: 85, averageFitness: 95,
  });
  assert.ok(aggressive > disciplined * 2.5);
  assert.ok(tickFoulProbability(aggressive, aggressive) > tickFoulProbability(disciplined, disciplined));

  let aggFouls = 0, calmFouls = 0;
  for (let seed = 900; seed < 960; seed++) {
    const input = actionV2Input(seed);
    input.home.tactic.pressing = 95;
    input.home.instructions = ['GET_STUCK_IN', 'COUNTER_PRESS'];
    input.away.tactic.pressing = 15;
    input.away.instructions = ['STAY_ON_FEET_DEF', 'REGROUP_DEFENCE'];
    const result = simulateMatchEngine(input);
    aggFouls += result.home.statistics.fouls;
    calmFouls += result.away.statistics.fouls;
  }
  assert.ok(aggFouls > calmFouls * 1.35, `Expected aggressive fouls (${aggFouls}) >> calm fouls (${calmFouls})`);
});

test('corners and free kicks produce real set-piece deliveries and shots without runaway recursion', () => {
  let corners = 0, cornerHeaders = 0, freeKicks = 0, directFkShots = 0;
  for (let seed = 1000; seed < 1050; seed++) {
    const result = simulateMatchEngine(actionV2Input(seed));
    for (let i = 0; i < result.events.length; i++) {
      const e = result.events[i];
      if (e.eventType === 'CORNER') {
        corners++;
        const next = result.events[i + 1];
        if (next && next.clubId === e.clubId && next.data?.shotType === 'HEADER') cornerHeaders++;
      }
      if (e.eventType === 'FREE_KICK') {
        freeKicks++;
        const next = result.events[i + 1];
        if (next && next.clubId === e.clubId && next.data?.shotType === 'FREE_KICK') directFkShots++;
      }
    }
  }
  assert.ok(corners > 100 && cornerHeaders > 20, `Expected real corner shots: ${cornerHeaders}/${corners}`);
  assert.ok(freeKicks > 40 && directFkShots > 10, `Expected real free kicks: ${directFkShots}/${freeKicks}`);
});

test('abandonment during extra time awards a 3-0 walkover and never proceeds to penalties', () => {
  let observed = false;
  for (let seed = 1; seed <= 200 && !observed; seed++) {
    const input = actionV2Input(seed);
    Object.assign(input.rules, { knockout: true, decidingLeg: true, extraTime: true, penalties: true });
    input.config.cardRate = 1;
    input.config.injuryRate = 0.012;
    // Remove bench for home so injuries/reds in extra time can drop home below 7 players.
    input.home.players = input.home.players.filter(p => p.started);
    for (const p of input.home.players) {
      p.mentality.temperament = 10;
      p.mentality.injury_proneness = 85;
      p.traits.dives_into_tackles = 1;
    }
    const result = simulateMatchEngine(input);
    const abandonedInExtra = result.events.some(
      e => e.eventType === 'MATCH_ABANDONED' && (e.phase === 'EXTRA_FIRST' || e.phase === 'EXTRA_SECOND'),
    );
    if (!abandonedInExtra) continue;
    observed = true;
    assert.equal(result.resultType, 'WALKOVER');
    assert.equal(result.homePenaltyScore, null);
    assert.equal(result.awayPenaltyScore, null);
    assert.ok(!result.events.some(e => e.phase === 'SHOOTOUT'));
    assert.ok(
      (result.homeScore === 3 && result.awayScore === 0) ||
      (result.homeScore === 0 && result.awayScore === 3),
    );
  }
  assert.ok(observed, 'Expected to trigger extra-time abandonment within 200 seeds');
});

test('preferredFoot, captain rally, interceptions rating, and smart substitutions behave as designed', () => {
  // Preferred foot: inverted right-footed LW shooting vs natural left-footed LW crossing.
  const invLW = { preferredFoot: 'RIGHT', coordinates: { x: 20, y: 78 }, role: 'INSIDE_FORWARD', traits: { cuts_inside: 1 }, instructions: [] };
  const tradLW = { preferredFoot: 'LEFT', coordinates: { x: 20, y: 78 }, role: 'TRADITIONAL_WINGER', traits: {}, instructions: [] };
  assert.ok(preferredFootModifier(invLW, { action: 'SHOOT', route: 'CENTRE' }) > 1);
  assert.ok(preferredFootModifier(tradLW, { action: 'CROSS', route: 'WIDE' }) > 1);
  assert.ok(preferredFootModifier(invLW, { action: 'CROSS', route: 'WIDE' }) < 1);
  assert.equal(preferredFootModifier({ ...invLW, preferredFoot: 'BOTH' }, { action: 'SHOOT' }), 1.025);
  assert.equal(preferredFootModifier({ ...invLW, preferredFoot: null }, { action: 'SHOOT' }), 1);

  // Captain rally when trailing.
  assert.ok(captainRallyFactor(90, true) > captainRallyFactor(90, false) + 0.025);
  assert.equal(captainRallyFactor(70, true), captainRallyFactor(70, false));

  // Interceptions improve rating; late cameo gets scaled win bonus.
  const baseStats = {
    minutes: 90, goals: 0, assists: 0, shots: 0, shotsOnTarget: 0, xG: 0,
    passes: 40, passesCompleted: 36, keyPasses: 0, dribbles: 0, dribblesWon: 0,
    tackles: 2, tacklesWon: 2, interceptions: 0, saves: 0, goalsConceded: 0,
    fouls: 0, yellowCards: 0, redCards: 0, rating: 0, cleanSheet: true,
    fitnessStart: 100, fitnessEnd: 82, fatigueEnd: 10, enteredMinute: 0, leftMinute: null,
    injured: false, injuryDays: 0,
  };
  const withInterceptions = calculatePlayerRatingV2({ ...baseStats, interceptions: 6 }, { isGoalkeeper: false, isDefender: true, teamWon: true });
  const withoutInterceptions = calculatePlayerRatingV2(baseStats, { isGoalkeeper: false, isDefender: true, teamWon: true });
  assert.ok(withInterceptions > withoutInterceptions + 0.35);

  const cameo = calculatePlayerRatingV2({ ...baseStats, minutes: 3, passes: 2, passesCompleted: 2, tacklesWon: 0, cleanSheet: false }, { isGoalkeeper: false, isDefender: false, teamWon: true });
  const fullStarter = calculatePlayerRatingV2({ ...baseStats, minutes: 90, passes: 2, passesCompleted: 2, tacklesWon: 0, cleanSheet: false }, { isGoalkeeper: false, isDefender: false, teamWon: true });
  assert.ok(fullStarter > cameo + 0.15);

  // Smart substitution prioritizes booked hot-headed players and adapts tactical duty.
  const bookedRisky = scoreSubstitutionUrgency({
    id: '1', position: 'DM', fitnessEnd: 86, yellowCards: 1, temperament: 20, divesIntoTackles: true,
    minutes: 60, goals: 0, assists: 0, fouls: 2, passes: 20, passesCompleted: 18,
    dribbles: 0, dribblesWon: 0, tackles: 2, tacklesWon: 1, shots: 0,
  }, { minute: 65, scoreDiff: 0, coachDecisions: 75, hasGetStuckIn: true });
  assert.ok(bookedRisky >= 20, `Expected high sub urgency for booked hot-headed player, got ${bookedRisky}`);
  assert.equal(tacticalSubDuty('SUPPORT', 'CM', -1, 75, 70), 'ATTACK');
  assert.equal(tacticalSubDuty('SUPPORT', 'DM', 2, 75, 70), 'DEFEND');
});

test('dives_into_tackles increases match injury frequency over paired seeds', () => {
  let normalInjuries = 0, recklessInjuries = 0;
  for (let seed = 2000; seed < 2120; seed++) {
    const a = actionV2Input(seed), b = actionV2Input(seed);
    a.config.injuryRate = 0.008;
    b.config.injuryRate = 0.008;
    for (const p of a.home.players) p.traits.dives_into_tackles = 0;
    for (const p of b.home.players) p.traits.dives_into_tackles = 1;
    normalInjuries += simulateMatchEngine(a).home.statistics.injuries;
    recklessInjuries += simulateMatchEngine(b).home.statistics.injuries;
  }
  assert.ok(recklessInjuries > normalInjuries, `Expected dives_into_tackles injuries (${recklessInjuries}) > normal (${normalInjuries})`);
});

test('MatchResultService selects matching injury severity/catalog, applies leader loss morale cushion, and batch-updates standings', async () => {
  assert.equal(classifyInjurySeverity(5), 'MILD');
  assert.equal(classifyInjurySeverity(12), 'MODERATE');
  assert.equal(classifyInjurySeverity(25), 'SEVERE');

  const catalog = [
    { id: 1n, name: 'Căng cơ', min_days_mild: 2, max_days_mild: 7, min_days_moderate: 15, max_days_moderate: 20, min_days_severe: 40, max_days_severe: 60 },
    { id: 2n, name: 'Rách dây chằng', min_days_mild: 5, max_days_mild: 7, min_days_moderate: 8, max_days_moderate: 14, min_days_severe: 21, max_days_severe: 90 },
  ];
  assert.equal(selectInjuryType(catalog, 'MODERATE', 10, 42).id, 2n);
  assert.equal(selectInjuryType(catalog, 'SEVERE', 25, 42).id, 2n);

  const f = lineupFixture();
  // Pre-seed a 3rd club in standings so multiple rows change position -> triggers batch CASE SQL!
  f.state().standings.push({
    id: 999n, stage_id: 12n, group_id: 1n, club_id: 30n,
    played: 1, wins: 0, draws: 1, losses: 0, goals_for: 1, goals_against: 1, goal_difference: 0, points: 1, position: 1,
  });
  const prepared = await f.prepare();
  const input = actionV2Input(77);
  for (const side of ['home', 'away']) {
    const rows = f.state().matchPlayers.filter(p => p.lineup_id === prepared[side].lineupId);
    input[side].players.forEach((p, i) => {
      p.id = rows[i].player_id.toString();
      p.formationPositionId = rows[i].formation_position_id?.toString() || null;
      p.status.morale = 50;
      p.mentality.leadership = side === 'away' && i === 1 ? 88 : 50;
    });
  }
  const result = simulateMatchEngine(input);
  result.homeScore = 2; result.awayScore = 0; result.winnerClubId = input.home.id;
  const injuredTarget = result.home.players.find(p => p.stats.minutes > 0);
  injuredTarget.stats.injured = true;
  injuredTarget.stats.injuryDays = 11;
  // Normalize losing team ratings to 6.0 and morale to 50 so delta is purely match outcome (-3) + leader cushion (+4) = 51.
  for (const p of result.away.players) {
    if (p.stats.minutes > 0) {
      p.stats.rating = 6.0;
      p.player.status.morale = 50;
    }
  }

  await f.db.$transaction(tx => f.results.persist(tx, f.state().match, input, result, prepared));

  // Verify injury severity MODERATE & matching catalog row.
  const createdInjury = f.state().injuries.find(i => i.player_id === BigInt(injuredTarget.player.id));
  assert.equal(createdInjury.severity, 'MODERATE');
  assert.equal(createdInjury.injury_type_id, 2n);

  // Verify away team (lost with leadership=88 on pitch) got +4 morale cushion: 50 - 3 + 4 = 51.
  const awayStarterId = BigInt(result.away.players.find(p => p.stats.minutes >= 30).player.id);
  const awayStatus = f.state().players.find(p => p.id === awayStarterId).player_status;
  assert.equal(awayStatus.morale, 51);

  // Verify batch UPDATE CASE was used for stage_standings instead of per-row updates!
  assert.equal(f.state().standingBatches.length, 1);
  assert.match(f.state().standingBatches[0].sql, /UPDATE stage_standings/);
});

test('partitionConflictFreeChunks separates same-stage matches while parallelizing independent stages', () => {
  const chunks = partitionConflictFreeChunks([
    { id: 1n, stageId: 10n },
    { id: 2n, stageId: 10n },
    { id: 3n, stageId: 10n },
    { id: 4n, stageId: 20n },
    { id: 5n, stageId: 20n },
    { id: 6n, stageId: 30n },
    { id: 7n, stageId: null },
    { id: 8n, stageId: null },
  ], 4);
  assert.deepEqual(chunks, [
    [1n, 4n, 6n, 7n],
    [2n, 5n, 8n],
    [3n],
  ]);
});

test('2.6 calibration reports preserve >60% tactical counters while player strength, fatigue and counterplay overcome them', () => {
  const { TACTICAL_RULEBOOK_V2: book } = require('../dist/modules/matches/tactical-rulebook-v2');
  const fingerprint = require('../scripts/tactical-source-fingerprint.cjs');
  const read = name => {
    const [r] = require(`./fixtures/tactical-v2-6-${name}-validation.json`);
    assert.equal(r.engine, '2.6.0');
    assert.equal(r.executionModel, MATCH_EXECUTION_MODEL_V2);
    assert.equal(r.playerFitModel, 'position_role_v1');
    assert.equal(r.hash, book.hash);
    assert.equal(r.sourceHash, fingerprint(MATCH_EXECUTION_MODEL_V2));
    assert.equal(r.guideHash, fingerprint.guideHash());
    assert.equal(r.matches, r.pairs.length * r.samples * 2);
    return r;
  };
  const guide = read('guide');
  const all = read('all-pairs');
  assert.ok(guide.samples >= 64 && guide.startSeed >= 22000);
  assert.equal(guide.pairs.length, 16);
  assert.equal(all.pairs.length, 76);
  assert.ok(all.samples >= 16 && all.startSeed >= 23000);
  for (const r of [guide, all]) {
    assert.ok(r.winRate > 0.60 && r.winRate < 0.85, `${r.suite}: ${r.winRate}`);
  }
  for (const pair of guide.pairs) {
    assert.ok(pair.wins / (guide.samples * 2) > 0.60, `${pair.favored}/${pair.opponent}: ${pair.wins}/${guide.samples * 2}`);
  }
  const baseline = read('scenario-baseline');
  for (const scenario of ['counterplay', 'stronger_opponent', 'tired_favored', 'weak_staff']) {
    const r = read(scenario);
    assert.equal(r.startSeed, baseline.startSeed);
    assert.equal(r.samples, baseline.samples);
    assert.equal(r.matches, 512);
    assert.ok(r.winRate < baseline.winRate, `${scenario}: ${r.winRate} vs baseline ${baseline.winRate}`);
    if (scenario === 'counterplay') assert.ok(r.winRate < 0.65);
  }
});
