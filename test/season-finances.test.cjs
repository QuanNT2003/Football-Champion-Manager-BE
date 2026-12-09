const { test } = require('node:test');
const assert = require('node:assert/strict');
require('reflect-metadata');
require('tsconfig-paths').register({ baseUrl: './dist', paths: { '@/*': ['*'] } });
const { paySeasonPrize, purgePreviousSeasonFinances } = require('../dist/modules/finances/season-finances');
const { CompetitionsService } = require('../dist/modules/competitions/competitions.service');

function fixture() {
  let state = {
    cash: 1000, ledger: [], bonuses: [], failLedger: false,
    seasons: [
      { id: 7n, world_id: 9n, season_number: 1, total_days: 36, status: 'COMPLETED' },
      { id: 20n, world_id: 9n, season_number: 2, total_days: 36, status: 'ACTIVE' },
      { id: 3n, world_id: 8n, season_number: 1, total_days: 36, status: 'COMPLETED' },
    ],
  };
  const matches = (row, where) => Object.entries(where).every(([key, value]) => {
    if (key === 'OR') return value.some(branch => matches(row, branch));
    if (key === 'clubs') return (row.club_id === 1n ? 9n : 8n) === value.world_id;
    if (value && typeof value === 'object') {
      if ('in' in value) return value.in.includes(row[key]);
      if ('lt' in value) return row[key] < value.lt;
      if ('startsWith' in value) return row[key].startsWith(value.startsWith);
    }
    return row[key] === value;
  });
  const tx = {
    $queryRaw: async () => [{ id: 1n }], $executeRaw: async () => 1,
    seasons: {
      findUnique: async ({ where }) => structuredClone(state.seasons.find(row => row.id === where.id)),
      findMany: async ({ where }) => state.seasons.filter(row => matches(row, where)),
      update: async ({ where, data }) => Object.assign(state.seasons.find(row => row.id === where.id), data),
    },
    financial_accounts: {
      findFirst: async () => ({ id: 10n, club_id: 1n, balance_cash: state.cash }),
      update: async ({ data }) => { state.cash += Number(data.balance_cash.increment); },
    },
    financial_transactions: {
      findFirst: async ({ where }) => state.ledger.find(row => matches(row, where)) ?? null,
      findMany: async ({ where }) => state.ledger.filter(row => matches(row, where)),
      create: async ({ data }) => { if (state.failLedger) throw new Error('ledger failed'); state.ledger.push(data); },
      deleteMany: async ({ where }) => {
        const before = state.ledger.length; state.ledger = state.ledger.filter(row => !matches(row, where));
        return { count: before - state.ledger.length };
      },
    },
    club_bonuses: {
      findFirst: async ({ where }) => state.bonuses.find(row => matches(row, where)) ?? null,
      findMany: async ({ where }) => state.bonuses.filter(row => matches(row, where)),
      create: async ({ data }) => { state.bonuses.push(data); return data; },
      createMany: async ({ data }) => { state.bonuses.push(...data); return { count: data.length }; },
    },
    currencies: { findUnique: async () => ({ id: 1n, code: 'CASH' }) },
    club_sponsorships: { updateMany: async () => ({ count: 0 }) },
    player_attribute_history: { deleteMany: async () => ({ count: 0 }) },
    transfer_offers: { deleteMany: async () => ({ count: 0 }) },
  };
  const prisma = { ...tx, $transaction: async work => {
    const before = structuredClone(state);
    try { return await work(tx); } catch (error) { state = before; throw error; }
  } };
  return { prisma, get state() { return state; } };
}
const prize = { clubId: 1n, seasonId: 7n, seasonDay: 36, competitionSeasonId: 77n, amount: 1000, rank: 1, currencyId: 1n, category: 'SEASON_REWARDS', description: 'Prize' };

test('purging the old season keeps balances and payout receipts, so a retry cannot pay a prize twice', async () => {
  const f = fixture();
  assert.equal(await paySeasonPrize(f.prisma, prize), true);
  assert.equal(f.state.cash, 2000);
  assert.equal((await purgePreviousSeasonFinances(f.prisma, 9n, 20n)).count, 1);
  assert.equal(f.state.ledger.length, 0);
  assert.equal(await paySeasonPrize(f.prisma, prize), false);
  assert.equal(f.state.cash, 2000);
  assert.equal(f.state.bonuses.length, 1);
});

test('cleanup removes only prior/untagged ledger entries belonging to the transitioning world', async () => {
  const f = fixture();
  f.state.ledger.push(
    { club_id: 1n, season_id: 7n, type: 'INCOME' },
    { club_id: 1n, season_id: 20n, type: 'INCOME' },
    { club_id: 2n, season_id: 3n, type: 'INCOME' },
    { club_id: 1n, season_id: null, type: 'INCOME' },
    { club_id: 2n, season_id: null, type: 'INCOME' },
  );
  assert.equal((await purgePreviousSeasonFinances(f.prisma, 9n, 20n)).count, 2);
  assert.deepEqual(f.state.ledger.map(row => [row.club_id, row.season_id]), [[1n, 20n], [2n, 3n], [2n, null]]);
  assert.equal(f.state.cash, 1000);
  await assert.rejects(purgePreviousSeasonFinances(f.prisma, 8n, 20n), error => error.getStatus() === 400);
});

test('legacy prize ledger entries are converted to receipts before deletion', async () => {
  const f = fixture();
  f.state.ledger.push({ club_id: 1n, season_id: 7n, reference_id: 77n, reference_type: 'COMPETITION_SEASON', type: 'PRIZE_MONEY', amount: 1000 });
  await purgePreviousSeasonFinances(f.prisma, 9n, 20n);
  assert.equal(f.state.ledger.length, 0);
  assert.equal(await paySeasonPrize(f.prisma, prize), false);
  assert.equal(f.state.cash, 1000);
});

test('failed prize ledger writes cannot increment balances or leave a payout receipt', async () => {
  const f = fixture(); f.state.failLedger = true;
  await assert.rejects(paySeasonPrize(f.prisma, prize), /ledger failed/);
  assert.equal(f.state.cash, 1000);
  assert.equal(f.state.bonuses.length, 0);
});

test('the actual season transition purges history only after the old season prizes have been processed', async () => {
  const f = fixture(); f.state.seasons[0].status = 'ACTIVE';
  const service = new CompetitionsService(f.prisma,
    { updateCountryRankingsForNewSeason: async () => ({ updatedCountriesCount: 0 }) },
    { awardSeasonTrophies: async () => ({ newlyCreatedCount: 0 }) },
    { expireSeason: async () => undefined });
  service.processPromotionsAndRelegations = async () => ({ promotions: [], relegations: [], continentalQualifications: [], domesticCompSeasons: [] });
  service.initializeNewSeason = async () => ({ season: { id: '20', seasonNumber: 2 } });
  service.distributeSeasonFinancesAndObjectives = async () => {
    await paySeasonPrize(f.prisma, prize);
    return { totalPrizesDistributed: 1000, clubsRewardedCount: 1, objectivesProcessedCount: 0 };
  };
  const result = await service.processSeasonTransition({
    worldId: '9', completedSeasonId: '7', agePlayers: false, processContracts: false, processSuspensions: false, processAwards: false,
  });
  assert.equal(result.financeHistoryCleanup.count, 1);
  assert.equal(f.state.cash, 2000);
  assert.equal(f.state.ledger.length, 0);
  assert.equal(f.state.bonuses.length, 1);
});
