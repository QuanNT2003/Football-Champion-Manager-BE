const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  getCountryCoefficientFactor,
  getCompetitionEffectiveWeight,
  buildCompetitionAwardKey,
  buildCompetitionAwardBaseName,
  aggregateGlobalPlayerProfiles,
  rankGlobalAward,
  selectWorldXi,
  rankCompetitionAwards,
} = require('../dist/modules/awards/awards-scoring.rules');

function makeRow(overrides = {}) {
  return {
    playerId: 1n,
    playerName: 'Player One',
    photoUrl: '/p1.png',
    age: 24,
    potential: 88,
    primaryPosition: 'ST',
    positions: ['ST'],
    clubId: 10n,
    clubName: 'Club A',
    clubLogoUrl: '/c10.png',
    competitionType: 'DOMESTIC_LEAGUE',
    tier: 1,
    isYouth: false,
    countryId: 1n,
    appearances: 28,
    goals: 20,
    assists: 6,
    cleanSheets: 0,
    motm: 5,
    averageRating: 7.8,
    ...overrides,
  };
}

test('Tier 1 Top-4 striker strictly outranks Tier 4 striker with identical goals', () => {
  const countryRanks = new Map([
    ['1', 2], // Top 4 -> 1.50
    ['2', 25], // Rank 25 -> 1.00
  ]);
  const rows = [
    makeRow({ playerId: 1n, playerName: 'Tier1 Star', countryId: 1n, tier: 1, goals: 25 }),
    makeRow({ playerId: 2n, playerName: 'Tier4 Striker', countryId: 2n, tier: 4, goals: 25 }),
  ];

  const profiles = aggregateGlobalPlayerProfiles(rows, countryRanks, new Map());
  const goldenBoot = rankGlobalAward(profiles, 'GOLDEN_BOOT_GLOBAL', 3);
  const ballonDor = rankGlobalAward(profiles, 'BALLON_DOR', 3);

  assert.equal(goldenBoot[0].profile.playerId, 1n);
  assert.ok(goldenBoot[0].score > goldenBoot[1].score);
  assert.equal(ballonDor[0].profile.playerId, 1n);
  assert.ok(ballonDor[0].score > ballonDor[1].score);
});

test('Missing country ranking falls back cleanly to 1.0', () => {
  assert.equal(getCountryCoefficientFactor(null), 1.0);
  assert.equal(getCountryCoefficientFactor(undefined), 1.0);
  assert.equal(getCountryCoefficientFactor(1), 1.5);
  assert.equal(getCompetitionEffectiveWeight('DOMESTIC_LEAGUE', 1, 1.0), 1.0);
  assert.equal(getCompetitionEffectiveWeight('CONTINENTAL_CLUB_C1', 0, 1.0), 1.65);
});

test('Yashin Trophy filters strictly GK and Golden Boy filters strictly age <= 21', () => {
  const rows = [
    makeRow({ playerId: 1n, primaryPosition: 'GK', positions: ['GK'], age: 27, goals: 0, cleanSheets: 18, averageRating: 7.4 }),
    makeRow({ playerId: 2n, primaryPosition: 'ST', positions: ['ST'], age: 27, goals: 30, cleanSheets: 20, averageRating: 8.2 }),
    makeRow({ playerId: 3n, primaryPosition: 'LW', positions: ['LW'], age: 19, potential: 92, goals: 14, assists: 9, averageRating: 7.6 }),
    makeRow({ playerId: 4n, primaryPosition: 'ST', positions: ['ST'], age: 22, potential: 95, goals: 25, assists: 10, averageRating: 8.1 }),
  ];

  const profiles = aggregateGlobalPlayerProfiles(rows, new Map([['1', 1]]), new Map());
  const yashin = rankGlobalAward(profiles, 'YASHIN_TROPHY', 3);
  const goldenBoy = rankGlobalAward(profiles, 'GOLDEN_BOY', 3);

  assert.equal(yashin.length, 1);
  assert.equal(yashin[0].profile.playerId, 1n);

  assert.equal(goldenBoy.length, 1);
  assert.equal(goldenBoy[0].profile.playerId, 3n);
});

test('FIFPro World XI selects 11 distinct players without repeating multi-position stars', () => {
  const rows = [
    makeRow({ playerId: 1n, primaryPosition: 'GK', positions: ['GK'], cleanSheets: 16 }),
    makeRow({ playerId: 2n, primaryPosition: 'LB', positions: ['LB', 'LM'], cleanSheets: 12 }),
    makeRow({ playerId: 3n, primaryPosition: 'CB', positions: ['CB'], cleanSheets: 15 }),
    makeRow({ playerId: 4n, primaryPosition: 'CB', positions: ['CB'], cleanSheets: 14 }),
    makeRow({ playerId: 5n, primaryPosition: 'RB', positions: ['RB', 'RWB'], cleanSheets: 13 }),
    makeRow({ playerId: 6n, primaryPosition: 'CM', positions: ['CM', 'CAM', 'LW'], goals: 18, assists: 18, averageRating: 8.5 }),
    makeRow({ playerId: 7n, primaryPosition: 'CDM', positions: ['CDM', 'CM'], assists: 10, averageRating: 7.9 }),
    makeRow({ playerId: 8n, primaryPosition: 'CAM', positions: ['CAM', 'CM', 'RW'], goals: 12, assists: 14, averageRating: 7.8 }),
    makeRow({ playerId: 9n, primaryPosition: 'LW', positions: ['LW', 'LM'], goals: 17, assists: 11, averageRating: 7.9 }),
    makeRow({ playerId: 10n, primaryPosition: 'ST', positions: ['ST', 'CF'], goals: 29, assists: 6, averageRating: 8.3 }),
    makeRow({ playerId: 11n, primaryPosition: 'RW', positions: ['RW', 'RM'], goals: 16, assists: 12, averageRating: 7.85 }),
    makeRow({ playerId: 12n, primaryPosition: 'CM', positions: ['CM'], goals: 6, assists: 8, averageRating: 7.4 }),
  ];

  const profiles = aggregateGlobalPlayerProfiles(rows, new Map([['1', 1]]), new Map());
  const xi = selectWorldXi(profiles, 10);

  assert.equal(xi.length, 11);
  const ids = xi.map((s) => s.profile && s.profile.playerId.toString()).filter(Boolean);
  assert.equal(ids.length, 11);
  assert.equal(new Set(ids).size, 11);
  assert.equal(xi[0].slotCode, 'GK');
  assert.equal(xi[0].profile.playerId, 1n);
  assert.equal(xi[9].slotCode, 'ST');
  assert.equal(xi[9].profile.playerId, 10n);
});

test('Competition award key builder keeps code <= 50 chars, deterministic, and distinct', () => {
  const longNameA = 'Bosnia and Herzegovina League 4 - Group H';
  const longNameB = 'Bosnia and Herzegovina League 4 - Group G';
  const keyA = buildCompetitionAwardKey(longNameA, 'GOLDEN_BOOT');
  const keyA2 = buildCompetitionAwardKey(longNameA, 'GOLDEN_BOOT');
  const keyB = buildCompetitionAwardKey(longNameB, 'GOLDEN_BOOT');

  assert.ok(keyA.code.length <= 50);
  assert.equal(keyA.code, keyA2.code);
  assert.notEqual(keyA.code, keyB.code);
  assert.equal(keyA.name, 'Bosnia and Herzegovina League 4 - Group H Golden Boot');

  assert.equal(
    buildCompetitionAwardBaseName({ competitionSeasonName: 'Vietnam League 1 - Season 2' }),
    'Vietnam League 1',
  );
  assert.equal(
    buildCompetitionAwardBaseName({ confederationName: 'AFC', competitionType: 'CONTINENTAL_CLUB_C1' }),
    'AFC Champions League',
  );
});

test('Competition awards rank returns Top 1 for topScorer, topAssists, and bestPlayer', () => {
  const result = rankCompetitionAwards([
    { playerId: 1n, playerName: 'Scorer', photoUrl: null, clubId: 1n, clubName: 'A', clubLogoUrl: null, appearances: 20, goals: 22, assists: 2, motm: 4, averageRating: 7.5 },
    { playerId: 2n, playerName: 'Playmaker', photoUrl: null, clubId: 2n, clubName: 'B', clubLogoUrl: null, appearances: 20, goals: 5, assists: 19, motm: 5, averageRating: 7.9 },
    { playerId: 3n, playerName: 'MVP', photoUrl: null, clubId: 1n, clubName: 'A', clubLogoUrl: null, appearances: 20, goals: 15, assists: 14, motm: 9, averageRating: 8.4 },
  ]);

  assert.equal(result.topScorer.playerId, 1n);
  assert.equal(result.topAssists.playerId, 2n);
  assert.equal(result.bestPlayer.playerId, 3n);
});

test('Youth + senior aggregation is deterministic regardless of row order and enforces strict minAppearances', () => {
  const countryRanks = new Map([['1', 1]]);
  const youthRow = makeRow({ playerId: 5n, competitionType: 'DOMESTIC_YOUTH_CUP', isYouth: true, appearances: 6, goals: 10, averageRating: 8.5 });
  const seniorRow = makeRow({ playerId: 5n, competitionType: 'DOMESTIC_LEAGUE', isYouth: false, appearances: 20, goals: 12, averageRating: 7.6 });

  const pOrderA = aggregateGlobalPlayerProfiles([youthRow, seniorRow], countryRanks, new Map())[0];
  const pOrderB = aggregateGlobalPlayerProfiles([seniorRow, youthRow], countryRanks, new Map())[0];

  assert.equal(pOrderA.ballonDorScore, pOrderB.ballonDorScore);
  assert.equal(pOrderA.weightedGoals, pOrderB.weightedGoals);

  // Strict minAppearances excludes 2-appearance player from Ballon d'Or even when < 3 qualify
  const lowApps = makeRow({ playerId: 6n, appearances: 2, goals: 10, averageRating: 9.5 });
  const profiles = aggregateGlobalPlayerProfiles([seniorRow, lowApps], countryRanks, new Map());
  const ballon = rankGlobalAward(profiles, 'BALLON_DOR', 3);
  assert.equal(ballon.length, 1);
  assert.equal(ballon[0].profile.playerId, 5n);
});
