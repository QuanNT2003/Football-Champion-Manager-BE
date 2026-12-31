const { test } = require('node:test');
const assert = require('node:assert/strict');
require('reflect-metadata');
require('tsconfig-paths').register({ baseUrl: './dist', paths: { '@/*': ['*'] } });

const {
  buildCompetitionPrizeRules,
  getCountryPrizeMultiplierByRank,
  resolveCountryPrizeMultiplier,
  resolvePrizeAmountForRank,
  resolvePrizeAmountForStage,
  resolveMatchBonusAmounts,
  loadCompetitionPrizeRulesFromDb,
  DOMESTIC_LEAGUE_PRIZE_SCALE_BY_TIER,
  CONTINENTAL_FIXED_PRIZE_CONFIG,
  MATCHDAY_TICKET_PRICE_CASH,
} = require('../dist/modules/competitions/competition-prize-rules');

test('resolveCountryPrizeMultiplier uses DB country_prize_modifiers first and falls back to brackets', () => {
  assert.equal(getCountryPrizeMultiplierByRank(1), 2.0);
  assert.equal(getCountryPrizeMultiplierByRank(10), 1.5);
  assert.equal(getCountryPrizeMultiplierByRank(17), 1.2);
  assert.equal(getCountryPrizeMultiplierByRank(22), 1.0);
  assert.equal(getCountryPrizeMultiplierByRank(30), 0.8);
  assert.equal(getCountryPrizeMultiplierByRank(null), 1.0);

  const customModifiers = [
    { min_rank: 1, max_rank: 5, multiplier: '2.5000' },
    { min_rank: 6, max_rank: 999, multiplier: '1.1000' },
  ];
  assert.equal(resolveCountryPrizeMultiplier(3, customModifiers), 2.5);
  assert.equal(resolveCountryPrizeMultiplier(12, customModifiers), 1.1);
});

test('buildCompetitionPrizeRules calculates scaled Domestic League prizes and match bonuses', () => {
  const tier1Top = buildCompetitionPrizeRules({
    competitionId: 1n,
    competitionType: 'DOMESTIC_LEAGUE',
    scope: 'DOMESTIC',
    participantType: 'CLUB',
    tier: 1,
    teamCount: 16,
    countryRank: 2,
  });

  assert.equal(tier1Top.hasPrizePool, true);
  assert.equal(tier1Top.payoutMode, 'FINAL_POSITION');
  assert.equal(tier1Top.countryMultiplier, 2.0);
  assert.equal(resolvePrizeAmountForRank(tier1Top, 1), 40_000_000);
  assert.equal(resolvePrizeAmountForRank(tier1Top, 2), 24_000_000);
  assert.equal(resolvePrizeAmountForRank(tier1Top, 4), 16_000_000);
  assert.equal(resolvePrizeAmountForRank(tier1Top, 12), 4_000_000);

  const bonuses = resolveMatchBonusAmounts(tier1Top);
  assert.equal(bonuses.winBonus, 400_000);
  assert.equal(bonuses.drawBonus, 150_000);
  assert.equal(
    tier1Top.matchBonuses.find((b) => b.key === 'HOME_TICKET')?.amount,
    MATCHDAY_TICKET_PRICE_CASH,
  );

  const tier4LowRank = buildCompetitionPrizeRules({
    competitionId: 4n,
    competitionType: 'DOMESTIC_LEAGUE',
    scope: 'DOMESTIC',
    participantType: 'CLUB',
    tier: 4,
    teamCount: 16,
    countryRank: 30,
  });
  assert.equal(tier4LowRank.countryMultiplier, 0.8);
  assert.equal(resolvePrizeAmountForRank(tier4LowRank, 1), Math.round(DOMESTIC_LEAGUE_PRIZE_SCALE_BY_TIER[4].first * 0.8));
});

test('buildCompetitionPrizeRules covers National Cup, Super Cup, Continental C1/C2/C3, Youth Cups, and National Team', () => {
  const natCup = buildCompetitionPrizeRules({
    competitionId: 6n,
    competitionType: 'DOMESTIC_CUP',
    scope: 'DOMESTIC',
    participantType: 'CLUB',
    tier: 0,
    teamCount: 86,
    countryRank: 17, // x1.2
  });
  assert.equal(natCup.hasPrizePool, true);
  assert.equal(natCup.payoutMode, 'HIGHEST_ROUND_REACHED');
  assert.equal(natCup.countryMultiplier, 1.2);
  assert.equal(resolvePrizeAmountForStage(natCup, 'CHAMPION'), 9_600_000);
  assert.equal(resolvePrizeAmountForStage(natCup, 'ROUND_16'), 600_000);
  assert.equal(resolveMatchBonusAmounts(natCup).winBonus, 120_000);

  const superCup = buildCompetitionPrizeRules({
    competitionId: 7n,
    competitionType: 'DOMESTIC_SUPER_CUP',
    scope: 'DOMESTIC',
    participantType: 'CLUB',
    tier: 0,
    teamCount: 2,
    countryRank: 2, // x2.0
  });
  assert.equal(superCup.hasPrizePool, true);
  assert.equal(resolvePrizeAmountForStage(superCup, 'CHAMPION'), 10_000_000);
  assert.equal(resolvePrizeAmountForStage(superCup, 'RUNNER_UP'), 4_000_000);

  const c1 = buildCompetitionPrizeRules({
    competitionId: 8n,
    competitionType: 'CONTINENTAL_CLUB_C1',
    scope: 'CONTINENTAL',
    participantType: 'CLUB',
    tier: 0,
    teamCount: 32,
    countryRank: 1,
  });
  assert.equal(c1.isFixed, true);
  assert.equal(c1.countryMultiplier, 1.0);
  assert.equal(resolvePrizeAmountForStage(c1, 'CHAMPION'), CONTINENTAL_FIXED_PRIZE_CONFIG['8'].champion);
  assert.equal(resolveMatchBonusAmounts(c1).winBonus, 2_000_000);
  assert.equal(resolveMatchBonusAmounts(c1).drawBonus, 1_000_000);

  const youthCup = buildCompetitionPrizeRules({
    competitionId: 13n,
    competitionType: 'DOMESTIC_YOUTH_CUP',
    scope: 'DOMESTIC',
    participantType: 'YOUTH_CLUB',
    tier: 0,
    teamCount: 32,
  });
  assert.equal(youthCup.hasPrizePool, true);
  assert.equal(resolvePrizeAmountForStage(youthCup, 'CHAMPION'), 1_500_000);

  const worldCup = buildCompetitionPrizeRules({
    competitionId: 11n,
    competitionType: 'WORLD_NATIONAL',
    scope: 'INTERNATIONAL',
    participantType: 'NATIONAL_TEAM',
    tier: 0,
    teamCount: 48,
  });
  assert.equal(worldCup.hasPrizePool, false);
  assert.equal(worldCup.matchBonuses.length, 0);
});

test('loadCompetitionPrizeRulesFromDb reads DB competition_prizes & country_prize_modifiers with safe fallback', async () => {
  const mockPrisma = {
    competition_prizes: {
      findMany: async () => [
        { prize_type: 'CHAMPION', amount: '12000000.00', rank_from: 1, rank_to: 1 },
        { prize_type: 'RUNNER_UP', amount: '6000000.00', rank_from: 2, rank_to: 2 },
        { prize_type: 'MATCH_WIN', amount: '250000.00', rank_from: 0, rank_to: 0 },
      ],
    },
    country_prize_modifiers: {
      findMany: async () => [{ min_rank: 1, max_rank: 10, multiplier: '1.5000' }],
    },
    country_rankings: {
      findFirst: async () => ({ rank: 6 }),
    },
  };

  const rules = await loadCompetitionPrizeRulesFromDb(mockPrisma, {
    competitionId: 6n,
    competitionType: 'DOMESTIC_CUP',
    scope: 'DOMESTIC',
    participantType: 'CLUB',
    countryId: 10n,
  });

  assert.equal(rules.countryMultiplier, 1.5);
  assert.equal(resolvePrizeAmountForStage(rules, 'CHAMPION'), 18_000_000);
  assert.equal(resolvePrizeAmountForStage(rules, 'RUNNER_UP'), 9_000_000);
  assert.equal(resolveMatchBonusAmounts(rules).winBonus, 375_000);

  // Graceful fallback if DB column is not yet migrated
  const failingPrisma = {
    competition_prizes: {
      findMany: async () => {
        throw new Error('Unknown column competition_id');
      },
    },
    country_prize_modifiers: {
      findMany: async () => [],
    },
    country_rankings: {
      findFirst: async () => ({ rank: 20 }),
    },
  };
  const fallbackRules = await loadCompetitionPrizeRulesFromDb(failingPrisma, {
    competitionId: 6n,
    competitionType: 'DOMESTIC_CUP',
    scope: 'DOMESTIC',
    participantType: 'CLUB',
    countryId: 10n,
  });
  assert.equal(resolvePrizeAmountForStage(fallbackRules, 'CHAMPION'), 8_000_000);
});
