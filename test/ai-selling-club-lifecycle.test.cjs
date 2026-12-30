const { test } = require('node:test');
const assert = require('node:assert/strict');
require('reflect-metadata');
require('tsconfig-paths').register({ baseUrl: './dist', paths: { '@/*': ['*'] } });

const {
  AI_PROFILE_CONFIG,
  getAiProfileConfig,
  getAiRequiredStaffRoles,
  planSellingClubProfitListings,
} = require('../dist/modules/competitions/ai-club-maintenance.rules');
const {
  computeAiSpendableTransferBudget,
  sampleHealthyAiClubsWithPriority,
  selectEliteYouthShoppingCandidate,
} = require('../dist/modules/competitions/ai-market-shopping.rules');
const {
  filterEliteTrainingEligiblePlayerIds,
} = require('../dist/modules/competitions/ai-daily-training.service');
const {
  assessAiTransferOffer,
} = require('../dist/modules/transfers/ai-transfer-offers.rules');
const { TrainingService } = require('../dist/modules/training/training.service');

test('AI_PROFILE_CONFIG centralizes STANDARD, ELITE, and SELLING_CLUB parameters accurately', () => {
  const std = getAiProfileConfig('STANDARD');
  const elite = getAiProfileConfig('ELITE');
  const selling = getAiProfileConfig('SELLING_CLUB');

  assert.equal(Object.keys(AI_PROFILE_CONFIG).length, 3);

  assert.equal(selling.minFirstTeamSize, 22);
  assert.equal(selling.seasonalBudgetGrant, 0);
  assert.equal(selling.matchEngineAttributeBonus, 0);
  assert.equal(selling.maxShoppingAge, 22);
  assert.equal(selling.seasonalYouthQuota, 2);
  assert.equal(selling.minYouthPotential, 75);
  assert.equal(selling.dailyTrainingMode, 'YOUTH_AND_U23');
  assert.equal(selling.dailyTrainingFirstTeamMaxAge, 23);
  assert.equal(selling.strictEliteSacking, false);
  assert.equal(selling.sellingClubProfitAcceptRatio, 1.15);

  assert.equal(elite.matchEngineAttributeBonus, 8);
  assert.equal(std.matchEngineAttributeBonus, 0);
});

test('getAiRequiredStaffRoles returns 10 roles (with YOUTH_DIRECTOR & SCOUT_DIRECTOR only) for SELLING_CLUB', () => {
  const roles = getAiRequiredStaffRoles(1, 'SELLING_CLUB').map((r) => r.role);
  assert.equal(roles.length, 10);
  assert.ok(roles.includes('YOUTH_DIRECTOR'));
  assert.ok(roles.includes('SCOUT_DIRECTOR'));
  assert.ok(!roles.includes('PHYSIO_DIRECTOR'));
  assert.ok(!roles.includes('FINANCIAL_DIRECTOR'));
});

test('filterEliteTrainingEligiblePlayerIds restricts SELLING_CLUB FIRST_TEAM to age <= 23 while keeping all YOUTH', () => {
  const players = [
    { id: 1n, age: 21, hasAttributes: true, fitness: 85, isInjured: false, isOnNationalDuty: false },
    { id: 2n, age: 23, hasAttributes: true, fitness: 85, isInjured: false, isOnNationalDuty: false },
    { id: 3n, age: 27, hasAttributes: true, fitness: 95, isInjured: false, isOnNationalDuty: false },
  ];

  // SELLING_CLUB FIRST_TEAM excludes 27-year-old veteran
  assert.deepEqual(filterEliteTrainingEligiblePlayerIds(players, 'FIRST_TEAM', 'SELLING_CLUB'), ['1', '2']);
  // ELITE FIRST_TEAM includes all ages
  assert.deepEqual(filterEliteTrainingEligiblePlayerIds(players, 'FIRST_TEAM', 'ELITE'), ['1', '2', '3']);
  // STANDARD returns empty
  assert.deepEqual(filterEliteTrainingEligiblePlayerIds(players, 'FIRST_TEAM', 'STANDARD'), []);
});

test('TrainingService.executeTrainingSession allows SELLING_CLUB and rejects STANDARD under AI_AUTOMATED mode', async () => {
  const makePrisma = (clubRow) => {
    const tx = {
      $queryRaw: async () => [],
      clubs: { findUnique: async () => clubRow },
      server_timeline: {
        findUnique: async () => ({ world_id: 1n, season_id: 1n, season_day: 5, seasons: { status: 'ACTIVE', world_id: 1n } }),
      },
      training_sessions: {
        findMany: async () => [{ id: 1n, plan: { squadType: 'FIRST_TEAM' } }],
      },
    };
    return { $transaction: async (fn) => fn(tx) };
  };

  // SELLING_CLUB passes guard (hits idempotency early return cleanly)
  const sellingSvc = new TrainingService(
    makePrisma({ id: 10n, world_id: 1n, owner_user_id: null, ai_profile: 'SELLING_CLUB' }),
  );
  const res = await sellingSvc.executeTrainingSession(
    10n,
    { squadType: 'FIRST_TEAM', trainingTypeIds: ['1', '2', '3', '4', '5', '6'], playerIds: ['100'] },
    { mode: 'AI_AUTOMATED' },
  );
  assert.equal(res.skippedAlreadyTrained, true);

  // STANDARD AI is rejected
  const stdSvc = new TrainingService(
    makePrisma({ id: 11n, world_id: 1n, owner_user_id: null, ai_profile: 'STANDARD' }),
  );
  await assert.rejects(
    () =>
      stdSvc.executeTrainingSession(
        11n,
        { squadType: 'FIRST_TEAM', trainingTypeIds: ['1', '2', '3', '4', '5', '6'], playerIds: ['100'] },
        { mode: 'AI_AUTOMATED' },
      ),
    /CLB không còn thuộc nhóm AI được tập luyện tự động/,
  );
});

test('SELLING_CLUB shopping allocates 70% surplus, prioritizes SELLING_CLUB, and picks pot>=75 youth', () => {
  assert.equal(computeAiSpendableTransferBudget(105_000_000, 1, 'SELLING_CLUB'), 70_000_000);
  const sampled = sampleHealthyAiClubsWithPriority(
    [
      { id: 1n, ai_profile: 'STANDARD' },
      { id: 2n, ai_profile: 'SELLING_CLUB' },
    ],
    1,
    () => 0.1,
  );
  assert.equal(sampled[0].id, 2n);

  const youthPick = selectEliteYouthShoppingCandidate(
    [
      {
        id: 21n,
        clubId: 9n,
        clubCountryId: 1n,
        nationalityId: 1n,
        age: 19,
        ovr: 64,
        potential: 76, // >= 75 for SELLING_CLUB, < 78 for ELITE
        reputation: 2000,
        marketValue: 3_000_000,
        isTransferListed: false,
        askingPrice: null,
        primaryStyleId: null,
        secondaryStyleId: null,
        greed: 50,
      },
    ],
    1n,
    20_000_000,
    new Set(),
    () => 0.5,
    75,
  );
  assert.ok(youthPick);
  assert.equal(youthPick.candidate.id, 21n);
});

test('planSellingClubProfitListings lists up to 3 peak-value 21-25 players at 115%-130% while protecting loans and floors', () => {
  const candidates = Array.from({ length: 24 }, (_, idx) => ({
    id: BigInt(idx + 1),
    age: idx < 5 ? 23 : 28,
    ovr: idx < 5 ? 72 : 66,
    potential: idx < 5 ? 78 : 66,
    marketValue: idx < 5 ? 10_000_000 : 3_000_000,
    squadType: 'FIRST_TEAM',
    isGoalkeeper: idx < 2,
    isOnActiveLoan: idx === 2, // Player 3 on loan -> must be excluded
    isTransferListed: false,
  }));

  const decisions = planSellingClubProfitListings(candidates, 1);
  // Players 1,2 are the only 2 GKs (protected by GK floor), player 3 is on loan -> only players 4 & 5 listed
  assert.deepEqual(
    decisions.map((d) => d.playerId).sort((a, b) => Number(a - b)),
    [4n, 5n],
  );
  for (const d of decisions) {
    assert.ok(d.markupRatio >= 1.15 && d.markupRatio <= 1.3);
    assert.ok(d.askingPrice >= 11_500_000 && d.askingPrice <= 13_000_000);
  }
});

test('assessAiTransferOffer accepts >=115% bid for SELLING_CLUB key starter but still enforces squad floor', () => {
  const baseInput = {
    offerAmount: 12_000_000, // 120% of 10M
    marketValue: 10_000_000,
    askingPrice: null,
    isTransferListed: false,
    isLoanListed: false,
    isLoan: false,
    age: 22,
    squadType: 'FIRST_TEAM',
    overall: 76,
    potential: 84,
    importance: 0.95, // Key starter
    mentality: { loyalty: 85, ambition: 40, greed: 30 },
    isForeignMove: false,
    squadDepth: { firstTeamCount: 23, firstTeamGkCount: 3, youthCount: 19, youthGkCount: 2, isGoalkeeper: false },
  };

  // SELLING_CLUB accepts 120% bid even for a key starter
  const sellingRes = assessAiTransferOffer({ ...baseInput, aiProfile: 'SELLING_CLUB' });
  assert.equal(sellingRes.accept, true);
  assert.equal(sellingRes.reason, 'SELLING_CLUB_PROFIT_TARGET');

  // Lowball 90% bid is still rejected
  const lowballRes = assessAiTransferOffer({ ...baseInput, offerAmount: 9_000_000, aiProfile: 'SELLING_CLUB' });
  assert.equal(lowballRes.accept, false);

  // Squad floor (<= 20) still blocks sale even for a massive 200% bid
  const floorRes = assessAiTransferOffer({
    ...baseInput,
    offerAmount: 20_000_000,
    aiProfile: 'SELLING_CLUB',
    squadDepth: { ...baseInput.squadDepth, firstTeamCount: 20 },
  });
  assert.equal(floorRes.accept, false);
  assert.equal(floorRes.reason, 'SQUAD_MIN_SIZE');
});
