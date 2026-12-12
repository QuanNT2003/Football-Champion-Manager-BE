const { test } = require('node:test');
const assert = require('node:assert/strict');
require('reflect-metadata');
require('tsconfig-paths').register({ baseUrl: './dist', paths: { '@/*': ['*'] } });
const { FinancesService } = require('../dist/modules/finances/finances.service');

function fixture() {
  let state = {
    cash: 1000, gold: 120, failLedger: false,
    pkg: { id: 2n, gold_cost: 100, cash_reward: 1000000, is_active: true },
    rows: [
      { id: 1n, season_id: 20n, season_day: 7, financial_account_id: 10n, club_id: 1n, amount: 100, type: 'EXPENSE', category: 'TRANSFER_FEE', currency_type: 'CASH', transaction_date: new Date() },
      { id: 2n, season_id: 19n, season_day: 1, financial_account_id: 10n, club_id: 1n, amount: 9000000, type: 'INCOME', category: 'SPONSORSHIP', currency_type: 'CASH', transaction_date: new Date() },
    ],
  };
  const account = () => ({ id: 10n, club_id: 1n, balance_cash: state.cash, balance_gold: state.gold, status: 'ACTIVE' });
  const tx = {
    $queryRaw: async query => Array.isArray(query) ? [{ id: 1n }] : [{ account_id: 10n, club_id: 1n, player_wages: 150000, staff_wages: 25000, maintenance: 300000, stadium_maintenance: 200000 }],
    clubs: { findUnique: async ({ where }) => where.id === 1n ? { id: 1n, world_id: 9n, owner_user_id: 100n } : null },
    seasons: { findFirst: async ({ where }) => { assert.equal(where.world_id, 9n); return { id: 20n, season_number: 2, current_day: 8, total_days: 36 }; } },
    financial_accounts: {
      findFirst: async () => account(), findFirstOrThrow: async () => account(),
      updateMany: async ({ where, data }) => {
        if (state.gold < where.balance_gold.gte) return { count: 0 };
        state.gold -= data.balance_gold.decrement; state.cash += data.balance_cash.increment;
        return { count: 1 };
      },
    },
    financial_transactions: {
      findMany: async ({ where, take }) => state.rows.filter(row => row.season_id === where.season_id && row.financial_account_id === where.financial_account_id).slice(0, take),
      create: async ({ data }) => {
        if (state.failLedger) throw new Error('ledger failed');
        state.rows.push({ ...data, id: BigInt(state.rows.length + 1) });
      },
    },
    gold_exchange_shop: { findUnique: async () => state.pkg },
    facilities: { findMany: async () => [{ id: 1n, facility_levels: { level: 2 }, facility_types: { code: 'TRAINING_GROUND', name: 'Training' } }] },
  };
  let tail = Promise.resolve();
  const prisma = { ...tx, $transaction: async work => {
    const previous = tail; let release; tail = new Promise(resolve => { release = resolve; }); await previous;
    const before = structuredClone(state);
    try { return await work(tx); } catch (error) { state = before; throw error; } finally { release(); }
  } };
  return { service: new FinancesService(prisma), get state() { return state; } };
}

test('season report and legacy ledger endpoint include only the current season and normalize expense signs', async () => {
  const f = fixture();
  const report = await f.service.getSeasonReport(100n, 1n, new Date('2026-12-09T05:00:00Z'));
  assert.equal(report.season.id, '20');
  assert.equal(report.expense.cash, 100);
  assert.equal(report.income.cash, 0);
  assert.equal(report.opening.cash, 1100);
  assert.equal(report.weeklyCosts.total, 675000);
  assert.equal(report.weeklyCosts.facilities[0].weeklyCost, 100000);
  assert.equal(report.weeklyCosts.stadiumMaintenance, 200000);
  assert.equal(report.weeklyCosts.nextChargeAt, '2026-12-14T00:00:00.000Z');
  const rows = await f.service.getTransactions(1n, 100, 100n);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].amount, -100);
});

test('financial report, balance, ledger and exchange require the actual club owner', async () => {
  const f = fixture();
  for (const work of [
    () => f.service.getSeasonReport(200n, 1n), () => f.service.getClubBalance(1n, 200n),
    () => f.service.getTransactions(1n, 10, 200n), () => f.service.exchangeGold(1n, 2n, 200n),
  ]) await assert.rejects(work(), error => error.getStatus() === 403);
  assert.equal(f.state.gold, 120);
});

test('exchange credits cash and debits Gold together, recording both currencies in the correct season/week', async () => {
  const f = fixture();
  const result = await f.service.exchangeGold(1n, 2n, 100n);
  assert.equal(result.remaining_gold, 20);
  assert.equal(result.new_cash, 1001000);
  const entries = f.state.rows.slice(2);
  assert.deepEqual(entries.map(row => [row.amount, row.currency_type, row.season_id, row.season_day]), [
    [1000000, 'CASH', 20n, 8], [-100, 'GOLD', 20n, 8],
  ]);
});

test('concurrent exchanges cannot overspend Gold; a ledger failure rolls the entire exchange back', async () => {
  const f = fixture();
  const results = await Promise.allSettled([f.service.exchangeGold(1n, 2n, 100n), f.service.exchangeGold(1n, 2n, 100n)]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(f.state.gold, 20);
  const broken = fixture(); broken.state.failLedger = true;
  await assert.rejects(broken.service.exchangeGold(1n, 2n, 100n), /ledger failed/);
  assert.equal(broken.state.cash, 1000);
  assert.equal(broken.state.gold, 120);
  assert.equal(broken.state.rows.length, 2);
});

test('disabled or invalid exchange packages never change account balances', async () => {
  for (const patch of [{ is_active: false }, { gold_cost: -10 }, { cash_reward: 0 }]) {
    const f = fixture(); Object.assign(f.state.pkg, patch);
    await assert.rejects(f.service.exchangeGold(1n, 2n, 100n), error => error.getStatus() === 400);
    assert.equal(f.state.gold, 120);
  }
});
