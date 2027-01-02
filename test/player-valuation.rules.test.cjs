const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  calculatePlayerMarketValue,
  roundMarketValue,
} = require('../dist/modules/players/player-valuation.rules');

function baseInput(overrides = {}) {
  return {
    ovr: 75,
    potential: 78,
    age: 24,
    primaryPosition: 'ST',
    currentMarketValue: null,
    isFreeAgent: false,
    leagueTier: 1,
    countryRank: 3,
    continentalLevel: null,
    form: 60,
    appearances: 15,
    goals: 8,
    assists: 4,
    cleanSheets: 0,
    motm: 2,
    averageRating: 7.2,
    awardsCount: 0,
    isCurrentlyInjured: false,
    recentInjuries: [],
    ...overrides,
  };
}

test('Higher OVR and prime age outvalue lower OVR or aging players', () => {
  const primeStar = calculatePlayerMarketValue(baseInput({ ovr: 84, age: 24 }));
  const agingStar = calculatePlayerMarketValue(baseInput({ ovr: 84, age: 34 }));
  const midPlayer = calculatePlayerMarketValue(baseInput({ ovr: 72, age: 24 }));

  assert.ok(primeStar.finalValue > agingStar.finalValue);
  assert.ok(primeStar.finalValue > midPlayer.finalValue);
});

test('Young high-potential wonderkid receives upside premium while age 26+ gets 1.0', () => {
  const wonderkid = calculatePlayerMarketValue(baseInput({ ovr: 70, potential: 90, age: 19 }));
  const mature = calculatePlayerMarketValue(baseInput({ ovr: 70, potential: 90, age: 26 }));

  assert.ok(wonderkid.potentialFactor > 1.5);
  assert.equal(mature.potentialFactor, 1.0);
  assert.ok(wonderkid.finalValue > mature.finalValue);
});

test('Tier 1 Top-4 + C1 player outvalues Tier 4 player and Free Agent gets discount', () => {
  const elite = calculatePlayerMarketValue(baseInput({ leagueTier: 1, countryRank: 2, continentalLevel: 'C1' }));
  const tier4 = calculatePlayerMarketValue(baseInput({ leagueTier: 4, countryRank: 28, continentalLevel: null }));
  const freeAgent = calculatePlayerMarketValue(baseInput({ isFreeAgent: true }));

  assert.ok(elite.finalValue > tier4.finalValue * 2);
  assert.equal(freeAgent.leagueFactor, 0.8);
});

test('Form, season stats, and injury history adjust valuation properly', () => {
  const hotForm = calculatePlayerMarketValue(baseInput({ form: 92, averageRating: 8.1, goals: 20, assists: 8, motm: 6 }));
  const coldForm = calculatePlayerMarketValue(baseInput({ form: 20, averageRating: 5.8, goals: 1, assists: 0, motm: 0 }));
  assert.ok(hotForm.formPerfFactor > 1.15);
  assert.ok(coldForm.formPerfFactor < 0.9);
  assert.ok(hotForm.finalValue > coldForm.finalValue);

  const healthy = calculatePlayerMarketValue(baseInput({ recentInjuries: [], isCurrentlyInjured: false }));
  const severeInjured = calculatePlayerMarketValue(
    baseInput({
      recentInjuries: [
        { severity: 'SEVERE', daysInjured: 35 },
        { severity: 'MODERATE', daysInjured: 14 },
      ],
      isCurrentlyInjured: true,
    }),
  );
  assert.ok(severeInjured.injuryFactor < 0.75);
  assert.ok(severeInjured.finalValue < healthy.finalValue);
});

test('Periodic damping clamps single-cycle jumps to +-15% and rounding enforces floor', () => {
  const damped = calculatePlayerMarketValue(
    baseInput({ ovr: 85, currentMarketValue: 10_000_000 }),
    'PERIODIC',
  );
  assert.equal(damped.finalValue, 11_500_000);

  assert.equal(roundMarketValue(10_000), 50_000);
  assert.equal(roundMarketValue(246_000), 250_000);
  assert.equal(roundMarketValue(2_340_000), 2_350_000);
  assert.equal(roundMarketValue(18_460_000), 18_500_000);
});
