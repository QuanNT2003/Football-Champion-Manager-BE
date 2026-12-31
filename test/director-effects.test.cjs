const test = require('node:test');
const assert = require('node:assert/strict');
const {
  computeYouthDirectorEffects,
  computeFinancialDirectorEffects,
  YOUTH_DIRECTOR_MAX_ELITE_PROB_BONUS,
  YOUTH_DIRECTOR_MAX_MIN_POTENTIAL_BONUS,
  YOUTH_DIRECTOR_MAX_OVR_BONUS,
  YOUTH_DIRECTOR_MAX_TRAINING_BONUS,
  FINANCIAL_DIRECTOR_MAX_APPEAL_BONUS,
  FINANCIAL_DIRECTOR_MAX_SPONSOR_MULTIPLIER_BONUS,
  FINANCIAL_DIRECTOR_MAX_MAINTENANCE_DISCOUNT,
} = require('../dist/common/director-effects');
const { academyRules } = require('../dist/modules/academy/academy.rules');
const { sponsorshipProfile, rollSponsorshipAmount, MAX_SPONSOR_AMOUNT } = require('../dist/modules/finances/sponsorship.rules');
const { loadOperatingCosts } = require('../dist/modules/finances/operating-costs');

test('Youth Director effects remain modest and strictly capped', () => {
  const none = computeYouthDirectorEffects(null);
  assert.equal(none.active, false);
  assert.equal(none.eliteProbabilityBonus, 0);
  assert.equal(none.minPotentialBonus, 0);
  assert.equal(none.maxOvrBonus, 0);
  assert.equal(none.youthTrainingChanceBonus, 0);

  const maxDirector = computeYouthDirectorEffects({ youth_dev: 100, judge_potential: 100 });
  assert.equal(maxDirector.active, true);
  assert.equal(maxDirector.score, 100);
  assert.equal(maxDirector.eliteProbabilityBonus, YOUTH_DIRECTOR_MAX_ELITE_PROB_BONUS);
  assert.equal(maxDirector.minPotentialBonus, YOUTH_DIRECTOR_MAX_MIN_POTENTIAL_BONUS);
  assert.equal(maxDirector.maxOvrBonus, YOUTH_DIRECTOR_MAX_OVR_BONUS);
  assert.equal(maxDirector.youthTrainingChanceBonus, YOUTH_DIRECTOR_MAX_TRAINING_BONUS);

  // Level 10 academy with max Youth Director: 30% -> 35% elite prob, maxOvr 54 -> 56 (modest, never broken)
  const baseRules = academyRules(10);
  const boostedRules = academyRules(10, maxDirector);
  assert.equal(baseRules.eliteProbability, 0.3);
  assert.equal(boostedRules.eliteProbability, 0.35);
  assert.equal(boostedRules.maxOvr, baseRules.maxOvr + 2);
});

test('Financial Director boosts sponsorship appeal/amount modestly and discounts maintenance', async () => {
  const none = computeFinancialDirectorEffects(null);
  assert.equal(none.active, false);
  assert.equal(none.sponsorshipAmountMultiplier, 1);
  assert.equal(none.maintenanceDiscountRate, 0);

  const maxFd = computeFinancialDirectorEffects({
    ovr: 100,
    staff_attributes: { man_management: 100, determination: 100, adaptability: 100 },
  });
  assert.equal(maxFd.active, true);
  assert.equal(maxFd.score, 100);
  assert.equal(maxFd.sponsorshipAppealBonus, FINANCIAL_DIRECTOR_MAX_APPEAL_BONUS);
  assert.equal(maxFd.sponsorshipAmountMultiplier, 1 + FINANCIAL_DIRECTOR_MAX_SPONSOR_MULTIPLIER_BONUS);
  assert.equal(maxFd.maintenanceDiscountRate, FINANCIAL_DIRECTOR_MAX_MAINTENANCE_DISCOUNT);

  const baseProfile = sponsorshipProfile(5000, 5);
  const fdProfile = sponsorshipProfile(5000, 5, maxFd);
  assert.ok(fdProfile.appeal > baseProfile.appeal);
  assert.ok(fdProfile.appeal <= 1);

  // Boosted amount respects MAX_SPONSOR_AMOUNT cap
  const baseAmount = rollSponsorshipAmount(0.5, () => 0.8, 1);
  const boostedAmount = rollSponsorshipAmount(0.5, () => 0.8, maxFd.sponsorshipAmountMultiplier);
  assert.ok(boostedAmount >= baseAmount);
  assert.ok(boostedAmount <= MAX_SPONSOR_AMOUNT);
  assert.equal(rollSponsorshipAmount(1, () => 0.999999, 1.5), MAX_SPONSOR_AMOUNT);

  // loadOperatingCosts discounts maintenance & stadium_maintenance by 15% for max Financial Director
  const mockTx = {
    $queryRaw: async () => [
      { account_id: 1n, club_id: 10n, player_wages: 500000, staff_wages: 100000, maintenance: 200000, stadium_maintenance: 100000 },
    ],
    staff_contracts: {
      findMany: async () => [
        { club_id: 10n, staff: { ovr: 100, staff_attributes: { man_management: 100, determination: 100, adaptability: 100 } } },
      ],
    },
  };
  const costs = await loadOperatingCosts(mockTx, { clubId: 10n });
  assert.equal(costs[0].maintenance, 170000);
  assert.equal(costs[0].stadium_maintenance, 85000);
  assert.equal(costs[0].player_wages, 500000);
});
