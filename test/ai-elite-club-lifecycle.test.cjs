const { test } = require('node:test');
const assert = require('node:assert/strict');
require('reflect-metadata');
require('tsconfig-paths').register({ baseUrl: './dist', paths: { '@/*': ['*'] } });

const {
  AI_ALL_MANAGED_STAFF_ROLES,
  AI_BASELINE_STAFF_ROLES,
  AI_ELITE_MANAGED_STAFF_ROLES,
  computeEliteSeasonalBudgetGrant,
  ELITE_AI_CASH_CAP,
  ELITE_AI_MIN_FIRST_TEAM_SIZE,
  ELITE_AI_SEASONAL_BUDGET_GRANT,
  getAiRequiredStaffRoles,
  planAiClubExpiringPlayerDecisions,
  planAiClubSquadActions,
  planEliteEndOfSeasonSellOff,
} = require('../dist/modules/competitions/ai-club-maintenance.rules');
const {
  planAiClubPositionShortages,
  planPostWindowYouthPromotions,
} = require('../dist/modules/competitions/ai-player-recruitment.rules');
const {
  computeAiSpendableTransferBudget,
  sampleHealthyAiClubsWithPriority,
  selectEliteYouthShoppingCandidate,
} = require('../dist/modules/competitions/ai-market-shopping.rules');
const {
  computeConsecutiveLeagueWinless,
  evaluateEliteDailySacking,
} = require('../dist/modules/competitions/ai-staff-lifecycle.rules');
const {
  AiDailyTrainingService,
  filterEliteTrainingEligiblePlayerIds,
} = require('../dist/modules/competitions/ai-daily-training.service');

// =========================================================================
// 1. SQUAD FLOOR (~25 FOR ELITE vs 20 FOR STANDARD)
// =========================================================================

test('planAiClubSquadActions and planAiClubPositionShortages use 25-player First Team floor for ELITE AI', () => {
  const mkFirstTeam = (count) =>
    Array.from({ length: count }, (_, idx) => ({
      id: BigInt(idx + 1),
      age: 24,
      ovr: 72,
      potential: 78,
      squadType: 'FIRST_TEAM',
      squadNumber: idx + 1,
      isGoalkeeper: idx < 2,
      positionCategory: idx < 2 ? 'GK' : idx < 9 ? 'DEF' : idx < 16 ? 'MID' : 'ATT',
    }));

  // 22 First Team players -> STANDARD needs 0 signings, ELITE needs 4 (to target 26)
  const roster22 = mkFirstTeam(22);
  const stdPlan = planAiClubSquadActions(1, roster22, { aiProfile: 'STANDARD' });
  const elitePlan = planAiClubSquadActions(1, roster22, { aiProfile: 'ELITE' });
  assert.equal(stdPlan.firstTeamSignNeeded, 0);
  assert.equal(elitePlan.firstTeamSignNeeded, 4);

  const stdShortage = planAiClubPositionShortages(roster22, [], 'STANDARD');
  const eliteShortage = planAiClubPositionShortages(roster22, [], 'ELITE');
  assert.equal(stdShortage.needs.length, 0);
  assert.equal(eliteShortage.needs.length, 4);
  assert.equal(ELITE_AI_MIN_FIRST_TEAM_SIZE, 25);

  // Post-window youth promotion also respects ELITE 25 floor while keeping youth >= 17
  const youth20 = Array.from({ length: 20 }, (_, idx) => ({
    id: BigInt(100 + idx),
    age: 19,
    ovr: 65,
    potential: 80,
    positionCategory: idx < 2 ? 'GK' : 'MID',
  }));
  const promoPlan = planPostWindowYouthPromotions(roster22, youth20, 17, 2, 'ELITE');
  assert.equal(promoPlan.promoteYouthIds.length, 3); // 20 - 17 = 3 youth promoted
});

test('planAiClubExpiringPlayerDecisions protects ELITE 25-player First Team floor', () => {
  const retained = { firstTeamCount: 22, firstTeamGkCount: 2, youthCount: 18, youthGkCount: 2 };
  const expiring = [1, 2, 3].map((i) => ({
    contractId: BigInt(i),
    playerId: BigInt(i),
    clubId: 1n,
    age: 34,
    ovr: 70,
    potential: 70,
    reputation: 4000,
    squadType: 'FIRST_TEAM',
    isGoalkeeper: false,
    currentSalary: 50000,
    currentEndSeasonId: 1n,
    currentEndDate: null,
    squadRole: 'ROTATION',
    mentality: { loyalty: 50, ambition: 50, greed: 50 },
  }));

  // random = 0.01 would trigger AGING_TURNOVER if not floor-protected
  const eliteDecisions = planAiClubExpiringPlayerDecisions(1, 1, retained, expiring, () => 0.01, {
    aiProfile: 'ELITE',
  });
  assert.equal(eliteDecisions.toRenew.length, 3);
  assert.equal(eliteDecisions.toRelease.length, 0);
});

// =========================================================================
// 2. SEASONAL +100M BUDGET INJECTION (500M CAP)
// =========================================================================

test('computeEliteSeasonalBudgetGrant adds up to 100M capped at 500M', () => {
  assert.equal(ELITE_AI_SEASONAL_BUDGET_GRANT, 100_000_000);
  assert.equal(ELITE_AI_CASH_CAP, 500_000_000);

  assert.equal(computeEliteSeasonalBudgetGrant(180_000_000), 100_000_000);
  assert.equal(computeEliteSeasonalBudgetGrant(400_000_000), 100_000_000);
  assert.equal(computeEliteSeasonalBudgetGrant(460_000_000), 40_000_000);
  assert.equal(computeEliteSeasonalBudgetGrant(500_000_000), 0);
  assert.equal(computeEliteSeasonalBudgetGrant(620_000_000), 0);
});

// =========================================================================
// 3. END-OF-SEASON SELL-OFF (LOW RATING OR LOW APPEARANCES)
// =========================================================================

test('planEliteEndOfSeasonSellOff lists low-rating and low-appearance players while protecting loans and floors', () => {
  const candidates = Array.from({ length: 24 }, (_, idx) => ({
    id: BigInt(idx + 1),
    age: 25,
    ovr: 74,
    potential: 78,
    marketValue: 5_000_000,
    squadType: 'FIRST_TEAM',
    isGoalkeeper: idx < 2,
    isOnActiveLoan: false,
    isTransferListed: false,
    appearances: 20,
    averageRating: 7.0,
  }));

  // Player 3: poor rating (5.9 over 10 apps) -> should list (LOW_RATING)
  candidates[2].appearances = 10;
  candidates[2].averageRating = 5.9;
  // Player 4: low appearances (2 apps) -> should list (LOW_APPEARANCES)
  candidates[3].appearances = 2;
  candidates[3].averageRating = 6.8;
  // Player 5: poor rating BUT on active loan -> MUST NOT list
  candidates[4].appearances = 12;
  candidates[4].averageRating = 5.5;
  candidates[4].isOnActiveLoan = true;
  // Player 1 (GK): poor rating BUT only 2 GKs -> MUST NOT list (GK floor)
  candidates[0].appearances = 15;
  candidates[0].averageRating = 5.8;

  const decisions = planEliteEndOfSeasonSellOff(candidates);
  const ids = decisions.map((d) => d.playerId);
  assert.deepEqual(ids.sort((a, b) => Number(a - b)), [3n, 4n]);
  assert.equal(decisions.find((d) => d.playerId === 3n).reason, 'LOW_RATING');
  assert.equal(decisions.find((d) => d.playerId === 4n).reason, 'LOW_APPEARANCES');
});

// =========================================================================
// 4. MARKET SHOPPING & MANDATORY HIGH-POTENTIAL YOUTH QUOTA
// =========================================================================

test('ELITE market shopping allocates 80% surplus, prioritizes ELITE clubs, and picks high-potential youth', () => {
  const stdBudget = computeAiSpendableTransferBudget(105_000_000, 1, 'STANDARD');
  const eliteBudget = computeAiSpendableTransferBudget(105_000_000, 1, 'ELITE');
  assert.equal(stdBudget, 65_000_000);
  assert.equal(eliteBudget, 80_000_000);

  const sampled = sampleHealthyAiClubsWithPriority(
    [
      { id: 1n, ai_profile: 'STANDARD' },
      { id: 2n, ai_profile: 'ELITE' },
      { id: 3n, ai_profile: 'STANDARD' },
    ],
    2,
    () => 0.1,
  );
  assert.equal(sampled[0].id, 2n);

  const youthPick = selectEliteYouthShoppingCandidate(
    [
      {
        id: 10n,
        clubId: 2n,
        clubCountryId: 1n,
        nationalityId: 1n,
        age: 22, // too old (> 20)
        ovr: 74,
        potential: 88,
        reputation: 3000,
        marketValue: 10_000_000,
        isTransferListed: false,
        askingPrice: null,
        primaryStyleId: null,
        secondaryStyleId: null,
        greed: 50,
      },
      {
        id: 11n,
        clubId: 3n,
        clubCountryId: 1n,
        nationalityId: 1n,
        age: 18,
        ovr: 66,
        potential: 86,
        reputation: 2500,
        marketValue: 8_000_000,
        isTransferListed: true,
        askingPrice: 9_000_000,
        primaryStyleId: null,
        secondaryStyleId: null,
        greed: 50,
      },
    ],
    1n,
    50_000_000,
    new Set(),
    () => 0.5,
  );
  assert.ok(youthPick);
  assert.equal(youthPick.candidate.id, 11n);
  assert.equal(youthPick.offerAmount, 9_000_000);
});

// =========================================================================
// 5. FULL 12 STAFF ROLES & STRICT ELITE DAILY SACKING
// =========================================================================

test('getAiRequiredStaffRoles returns all 12 roles for ELITE and keeps 7/8 for STANDARD', () => {
  assert.equal(AI_BASELINE_STAFF_ROLES.length, 7);
  assert.equal(AI_ALL_MANAGED_STAFF_ROLES.length, 8);
  assert.equal(AI_ELITE_MANAGED_STAFF_ROLES.length, 12);

  assert.equal(getAiRequiredStaffRoles(1, 'ELITE').length, 12);
  assert.equal(getAiRequiredStaffRoles(2, 'ELITE').length, 12);
  assert.equal(getAiRequiredStaffRoles(1, 'STANDARD').length, 8);
  assert.equal(getAiRequiredStaffRoles(3, 'STANDARD').length, 7);
});

test('computeConsecutiveLeagueWinless and evaluateEliteDailySacking enforce AND of rank>10, tenure>=10, winless>=5', () => {
  const clubId = 50n;
  const matchesNewestFirst = [
    { seasonDay: 15, homeClubId: 50n, awayClubId: 51n, homeScore: 1, awayScore: 1 }, // Draw
    { seasonDay: 14, homeClubId: 52n, awayClubId: 50n, homeScore: 2, awayScore: 0 }, // Loss
    { seasonDay: 13, homeClubId: 50n, awayClubId: 53n, homeScore: 0, awayScore: 0 }, // Draw
    { seasonDay: 12, homeClubId: 54n, awayClubId: 50n, homeScore: 3, awayScore: 1 }, // Loss
    { seasonDay: 11, homeClubId: 50n, awayClubId: 55n, homeScore: 2, awayScore: 2 }, // Draw
    { seasonDay: 10, homeClubId: 50n, awayClubId: 56n, homeScore: 2, awayScore: 1 }, // Win breaks streak
  ];

  assert.equal(computeConsecutiveLeagueWinless(matchesNewestFirst, clubId, 1, 1, 1), 5);
  assert.equal(computeConsecutiveLeagueWinless(matchesNewestFirst, clubId, 1, 1, 12), 4);

  const tenure10 = { startSeasonNumber: 1, startSeasonDay: 5, currentSeasonNumber: 1, currentSeasonDay: 15, seasonDays: 36 };
  const tenure9 = { startSeasonNumber: 1, startSeasonDay: 6, currentSeasonNumber: 1, currentSeasonDay: 15, seasonDays: 36 };

  // 1. All 3 met (rank 11, tenure 10, 5 winless) -> SACK
  const s1 = evaluateEliteDailySacking({ position: 11, consecutiveWinless: 5, tenure: tenure10 });
  assert.equal(s1.sack, true);
  assert.equal(s1.reason, 'ELITE_DAILY_OUTSIDE_TOP10_WINLESS');

  // 2. Inside Top 10 (rank 10) -> DO NOT SACK
  const s2 = evaluateEliteDailySacking({ position: 10, consecutiveWinless: 5, tenure: tenure10 });
  assert.equal(s2.sack, false);

  // 3. Tenure < 10 days (9 days) -> DO NOT SACK
  const s3 = evaluateEliteDailySacking({ position: 12, consecutiveWinless: 5, tenure: tenure9 });
  assert.equal(s3.sack, false);

  // 4. Only 4 winless matches (won 1 of last 5) -> DO NOT SACK
  const s4 = evaluateEliteDailySacking({ position: 12, consecutiveWinless: 4, tenure: tenure10 });
  assert.equal(s4.sack, false);
});

// =========================================================================
// 6. DAILY AUTOMATED TRAINING FOR ELITE AI
// =========================================================================

test('filterEliteTrainingEligiblePlayerIds filters injured, national duty, and low-fitness players', () => {
  const players = [
    { id: 1n, hasAttributes: true, fitness: 85, isInjured: false, isOnNationalDuty: false },
    { id: 2n, hasAttributes: true, fitness: 74, isInjured: false, isOnNationalDuty: false }, // below 75 FIRST_TEAM
    { id: 3n, hasAttributes: true, fitness: 90, isInjured: true, isOnNationalDuty: false },
    { id: 4n, hasAttributes: true, fitness: 90, isInjured: false, isOnNationalDuty: true },
    { id: 5n, hasAttributes: false, fitness: 95, isInjured: false, isOnNationalDuty: false },
  ];
  assert.deepEqual(filterEliteTrainingEligiblePlayerIds(players, 'FIRST_TEAM'), ['1']);
  assert.deepEqual(filterEliteTrainingEligiblePlayerIds(players, 'YOUTH'), ['1', '2']);
});

test('AiDailyTrainingService runs idempotently once per day per squad for ELITE clubs only', async () => {
  const executedCalls = [];
  const prisma = {
    server_timeline: {
      findUnique: async () => ({
        world_id: 1n,
        season_id: 10n,
        season_day: 5,
        is_paused: false,
        seasons: { season_number: 1, status: 'ACTIVE' },
      }),
    },
    clubs: {
      findMany: async () => [{ id: 100n }],
    },
    training_sessions: {
      findMany: async () => [
        // YOUTH already trained today -> should be skipped!
        { club_id: 100n, plan: { squadType: 'YOUTH' } },
      ],
    },
    players: {
      findMany: async () => [
        {
          id: 1001n,
          player_attributes: { player_id: 1001n },
          player_status: { fitness: 88, is_injured: false, is_on_national_duty: false },
        },
      ],
    },
  };
  const trainingService = {
    getSuggestedDrillIdsForClub: async () => ['1', '2', '3', '4', '5', '6'],
    executeTrainingSession: async (clubId, dto, actor) => {
      executedCalls.push({ clubId, dto, actor });
      return { id: '999' };
    },
  };

  const svc = new AiDailyTrainingService(prisma, trainingService);
  const summary = await svc.runDailyTrainingForWorld(1n);

  assert.equal(summary.eliteClubsChecked, 1);
  assert.equal(summary.sessionsExecuted, 1);
  assert.equal(summary.sessionsSkippedAlreadyTrained, 1);
  assert.equal(summary.playersTrained, 1);
  assert.equal(executedCalls.length, 1);
  assert.equal(executedCalls[0].clubId, 100n);
  assert.equal(executedCalls[0].dto.squadType, 'FIRST_TEAM');
  assert.deepEqual(executedCalls[0].dto.playerIds, ['1001']);
  assert.deepEqual(executedCalls[0].actor, { mode: 'AI_AUTOMATED' });
});

test('TrainingService.executeTrainingSession rejects AI_ELITE mode if club was claimed by a user after lock', async () => {
  const { TrainingService } = require('../dist/modules/training/training.service');
  let findCalls = 0;
  const tx = {
    $queryRaw: async () => [],
    clubs: {
      findUnique: async () => {
        findCalls++;
        // First read sees ELITE AI, second read after FOR UPDATE sees user took over!
        if (findCalls === 1) return { id: 100n, world_id: 1n, owner_user_id: null, ai_profile: 'ELITE' };
        return { id: 100n, world_id: 1n, owner_user_id: 77n, ai_profile: 'STANDARD' };
      },
    },
    server_timeline: {
      findUnique: async () => ({ world_id: 1n, season_id: 1n, season_day: 5, seasons: { status: 'ACTIVE', world_id: 1n } }),
    },
  };
  const prisma = { $transaction: async (fn) => fn(tx) };
  const svc = new TrainingService(prisma);

  await assert.rejects(
    () =>
      svc.executeTrainingSession(
        100n,
        { squadType: 'FIRST_TEAM', trainingTypeIds: ['1', '2', '3', '4', '5', '6'], playerIds: ['1001'] },
        { mode: 'AI_ELITE' },
      ),
    /CLB không còn thuộc nhóm AI được tập luyện tự động/,
  );
});

test('Match Engine defines stepped attribute bonuses: User +14, Elite AI +8, Standard AI +0', () => {
  const {
    USER_CLUB_ATTRIBUTE_BONUS,
    ELITE_AI_CLUB_ATTRIBUTE_BONUS,
  } = require('../dist/modules/matches/match-engine');
  assert.equal(USER_CLUB_ATTRIBUTE_BONUS, 14);
  assert.equal(ELITE_AI_CLUB_ATTRIBUTE_BONUS, 8);
});
