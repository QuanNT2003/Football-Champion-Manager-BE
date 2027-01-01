const test = require('node:test');
const assert = require('node:assert/strict');
const {
  computeYouthDirectorEffects,
  computeFinancialDirectorEffects,
  computeMedicalDepartmentEffects,
  YOUTH_DIRECTOR_MAX_ELITE_PROB_BONUS,
  YOUTH_DIRECTOR_MAX_MIN_POTENTIAL_BONUS,
  YOUTH_DIRECTOR_MAX_OVR_BONUS,
  YOUTH_DIRECTOR_MAX_TRAINING_BONUS,
  FINANCIAL_DIRECTOR_MAX_APPEAL_BONUS,
  FINANCIAL_DIRECTOR_MAX_SPONSOR_MULTIPLIER_BONUS,
  FINANCIAL_DIRECTOR_MAX_MAINTENANCE_DISCOUNT,
  MEDICAL_MAX_EXTRA_CONDITION,
  MEDICAL_MAX_EXTRA_FITNESS,
  MEDICAL_MAX_EXTRA_HEAL_CHANCE,
} = require('../dist/common/director-effects');
const { coachingEffects } = require('../dist/modules/matches/match-engine');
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

test('Medical Department (PHYSIO_DIRECTOR + PHYSIO) boosts daily recovery and match injury prevention/rehab', () => {
  const none = computeMedicalDepartmentEffects(null, null);
  assert.equal(none.active, false);
  assert.equal(none.extraConditionRecovery, 0);
  assert.equal(none.extraFitnessRecovery, 0);
  assert.equal(none.extraInjuryHealChance, 0);

  const maxAttrs = { physiotherapy: 100, injury_prevent: 100, rehabilitation: 100, sports_science: 100 };
  const bothMax = computeMedicalDepartmentEffects(maxAttrs, maxAttrs);
  assert.equal(bothMax.active, true);
  assert.equal(bothMax.extraConditionRecovery, MEDICAL_MAX_EXTRA_CONDITION);
  assert.equal(bothMax.extraFitnessRecovery, MEDICAL_MAX_EXTRA_FITNESS);
  assert.equal(bothMax.extraInjuryHealChance, MEDICAL_MAX_EXTRA_HEAL_CHANCE);

  // Director alone contributes more than physio alone, and both together is highest
  const dirOnly = computeMedicalDepartmentEffects(maxAttrs, null);
  const physioOnly = computeMedicalDepartmentEffects(null, maxAttrs);
  assert.ok(dirOnly.combinedScore > physioOnly.combinedScore);
  assert.ok(bothMax.combinedScore > dirOnly.combinedScore);

  // Match engine coachingEffects gives medical staff primary weight for injuryPrevention & rehabilitation
  const baseTeam = {
    squadType: 'FIRST_TEAM',
    coaches: [
      { id: '1', role: 'HEAD_COACH', squadType: 'FIRST_TEAM', attributes: { injury_prevent: 30, physiotherapy: 30, rehabilitation: 30, sports_science: 30 } },
    ],
  };
  const medicalTeam = {
    squadType: 'FIRST_TEAM',
    coaches: [
      ...baseTeam.coaches,
      { id: '2', role: 'PHYSIO_DIRECTOR', squadType: 'FIRST_TEAM', attributes: { injury_prevent: 90, physiotherapy: 90, rehabilitation: 90, sports_science: 90 } },
      { id: '3', role: 'PHYSIO', squadType: 'FIRST_TEAM', attributes: { injury_prevent: 85, physiotherapy: 85, rehabilitation: 85, sports_science: 85 } },
    ],
  };
  const noMed = coachingEffects(baseTeam);
  const withMed = coachingEffects(medicalTeam);
  assert.ok(withMed.injuryPrevention > noMed.injuryPrevention + 45);
  assert.ok(withMed.rehabilitation > noMed.rehabilitation + 45);
});
