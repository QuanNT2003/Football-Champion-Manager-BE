const { test } = require('node:test');
const assert = require('node:assert/strict');
require('reflect-metadata');
require('tsconfig-paths').register({ baseUrl: './dist', paths: { '@/*': ['*'] } });
const { settleDailyFinances, settleRealWeekFinances, MAINTENANCE_PER_LEVEL } = require('../dist/modules/finances/operating-costs');
const { GameWorldService } = require('../dist/modules/game-world/game-world.service');
const { WeeklyFinanceScheduler } = require('../dist/modules/finances/weekly-finance.scheduler');

function fixture(day = 7) {
  let state = {
    season: { id: 20n, world_id: 9n, status: 'ACTIVE', season_number: 2, current_day: day, total_days: 36 },
    stadiumCapacity: 10000, timelineDay: day, failPost: false, ledger: [], cursor: null,
    accounts: [{ id: 10n, club_id: 1n, world_id: 9n, cash: 1000000 }, { id: 11n, club_id: 2n, world_id: 8n, cash: 500000 }],
  };
  const sqlCalls = [];
  const tx = {
    $queryRaw: async (query, ...values) => {
      const sql = Array.isArray(query) ? query.join('?') : query.sql;
      sqlCalls.push(sql);
      if (sql.includes('FROM financial_accounts')) {
        if (sql.includes('pc.salary')) {
          assert.ok(query.values.includes(50000), 'maintenance uses the agreed price per owned level');
          assert.match(sql, /p.current_club_id = pc.club_id/);
          assert.match(sql, /fl.id = f.facility_level_id/);
          assert.ok(query.values.includes(10), 'stadium maintenance costs 10 per existing seat');
          assert.match(sql, /FROM stadiums s/);
          assert.match(sql, /s.club_id = fa.club_id/);
        }
        const worldId = (Array.isArray(query) ? values : query.values).at(-1);
        return state.accounts.filter(account => account.world_id === worldId).map(account => ({
          account_id: account.id, club_id: account.club_id, player_wages: 100000, staff_wages: 50000, maintenance: 100000, stadium_maintenance: state.stadiumCapacity * 10,
        }));
      }
      return [{ id: state.season.id }];
    },
    $executeRaw: async (query, ...values) => {
      const sql = Array.isArray(query) ? query.join('?') : query.sql;
      if (sql.includes('UPDATE server_timeline')) { state.timelineDay = values[0]; return 1; }
      if (sql.includes('UPDATE financial_accounts')) {
        if (state.failPost) throw new Error('cash update failed');
        const count = [...sql.matchAll(/WHEN /g)].length;
        for (let i = 0; i < count; i++) {
          const account = state.accounts.find(account => account.id === query.values[i * 2]);
          assert.ok(account); account.cash += Number(query.values[i * 2 + 1]);
        }
      }
      return 1;
    },
    seasons: {
      findUnique: async () => structuredClone(state.season),
      findFirst: async ({where}) => state.season.world_id === where.world_id && state.season.status === 'ACTIVE' ? structuredClone(state.season) : null,
      findMany: async () => state.season.status === 'ACTIVE' ? [{world_id: state.season.world_id}] : [],
      updateMany: async ({ where, data }) => {
        if (where.current_day !== state.season.current_day) return { count: 0 };
        Object.assign(state.season, data); return { count: 1 };
      },
    },
    financial_transactions: {
      findMany: async ({ where }) => state.ledger.filter(entry => where.idempotency_key.in.includes(entry.idempotency_key)),
      createMany: async ({ data }) => {
        for (const entry of data) assert.ok(!state.ledger.some(row => row.idempotency_key === entry.idempotency_key));
        state.ledger.push(...data); return { count: data.length };
      },
    },
    game_events: {
      findFirst: async () => state.cursor ? structuredClone(state.cursor) : null,
      create: async ({data}) => { state.cursor = {id: 1n, ...data}; return state.cursor; },
      update: async ({data}) => Object.assign(state.cursor, data),
    },
    transfer_offers: { updateMany: async () => ({ count: 0 }) },
    staff_offers: { updateMany: async () => ({ count: 0 }) },
  };
  let tail = Promise.resolve();
  const prisma = { ...tx, $transaction: async work => {
    const previous = tail; let release; tail = new Promise(resolve => { release = resolve; }); await previous;
    const before = structuredClone(state);
    try { return await work(tx); } catch (error) { state = before; throw error; } finally { release(); }
  } };
  const competitions = { progressKnockoutStages: async () => ({ progressedCount: 0 }), checkAndAwardCompletedCompetitions: async () => ({ awardedCount: 0 }) };
  return { get state() { return state; }, tx, prisma, sqlCalls, world: new GameWorldService(prisma, competitions, { settleDay: async () => {} }, { processDue: async () => {} }),
    settle: now => prisma.$transaction(tx => settleRealWeekFinances(tx, 9n, new Date(now))),
    scheduler: new WeeklyFinanceScheduler(prisma) };
}

const FIRST_WEEK = '2026-12-09T05:00:00Z';
const NEXT_MONDAY = '2026-12-14T00:00:00Z';

test('first installation observes the current calendar week without an immediate/backdated debit', async () => {
  const f = fixture();
  const result = await f.settle(FIRST_WEEK);
  assert.equal(result.initialized, true);
  assert.equal(f.state.accounts[0].cash, 1000000);
  assert.equal(f.state.ledger.length, 0);
  assert.equal(f.state.cursor.event_date.toISOString(), '2026-12-07T00:00:00.000Z');
  assert.equal(MAINTENANCE_PER_LEVEL, 50000);
});

test('no fee before Monday 00:00 UTC; at the boundary charge each recurring expense once', async () => {
  const f = fixture(); await f.settle(FIRST_WEEK);
  assert.equal((await f.settle('2026-12-13T23:59:59.999Z')).posted, 0);
  const result = await f.settle(NEXT_MONDAY);
  assert.equal(result.posted, 4);
  assert.equal(f.state.accounts[0].cash, 650000);
  assert.equal(f.state.accounts[1].cash, 500000);
  assert.deepEqual(f.state.ledger.map(entry => [entry.type, entry.amount]), [
    ['PLAYER_WAGES', -100000], ['STAFF_WAGES', -50000], ['FACILITY_MAINTENANCE', -100000], ['STADIUM_MAINTENANCE', -100000],
  ]);
  assert.ok(f.state.ledger.every(entry => entry.transaction_date.toISOString() === '2026-12-14T00:00:00.000Z'));
});

test('repeated or concurrent real-week processing cannot debit twice', async () => {
  const f = fixture(); await f.settle(FIRST_WEEK);
  await Promise.all([f.settle(NEXT_MONDAY), f.settle(NEXT_MONDAY)]);
  assert.equal(f.state.accounts[0].cash, 650000);
  assert.equal(f.state.ledger.length, 4);
  assert.equal((await f.settle('2026-12-16T00:00:00Z')).posted, 0);
});

test('advancing game days through 7 and 14 only posts the existing daily grants, never weekly fees', async () => {
  const f = fixture(6);
  for (let i = 0; i < 8; i++) await f.world.advanceDay(9n);
  assert.equal(f.state.season.current_day, 14);
  assert.equal(f.state.accounts[0].cash, 1200000);
  assert.ok(f.state.ledger.every(entry => entry.type === 'DAILY_GRANT'));
  assert.equal(f.state.cursor, null);
});

test('season rollover and deletion of its ledger do not reset the real-week billing cursor', async () => {
  const f = fixture(); await f.settle(FIRST_WEEK); await f.settle(NEXT_MONDAY);
  f.state.season.id = 42n; f.state.season.current_day = 1; f.state.ledger = [];
  assert.equal((await f.settle('2026-12-15T00:00:00Z')).posted, 0);
  assert.equal(f.state.accounts[0].cash, 650000);
  await f.settle('2026-12-21T00:00:00Z');
  assert.equal(f.state.accounts[0].cash, 300000);
  assert.ok(f.state.ledger.every(entry => entry.season_id === 42n && entry.season_day === 1));
});

test('failed posting rolls back cursor, cash and ledger so the real-week scheduler can retry', async () => {
  const f = fixture(); await f.settle(FIRST_WEEK); f.state.failPost = true;
  await assert.rejects(f.settle(NEXT_MONDAY), /cash update failed/);
  assert.equal(f.state.cursor.event_date.toISOString(), '2026-12-07T00:00:00.000Z');
  assert.equal(f.state.accounts[0].cash, 1000000);
  assert.equal(f.state.ledger.length, 0);
  f.state.failPost = false; await f.settle(NEXT_MONDAY);
  assert.equal(f.state.accounts[0].cash, 650000);
});

test('the real-time scheduler works without advancing the game and remains safe across worker restarts', async () => {
  const f = fixture();
  await f.scheduler.process(new Date(FIRST_WEEK));
  const secondWorker = new WeeklyFinanceScheduler(f.prisma);
  await Promise.all([f.scheduler.process(new Date(NEXT_MONDAY)), secondWorker.process(new Date(NEXT_MONDAY))]);
  assert.equal(f.state.season.current_day, 7);
  assert.equal(f.state.accounts[0].cash, 650000);
  assert.equal(f.state.ledger.length, 4);
  await new WeeklyFinanceScheduler(f.prisma).process(new Date('2026-12-16T00:00:00Z'));
  assert.equal(f.state.ledger.length, 4);
});

test('weekly liabilities are recorded even when cash is insufficient', async () => {
  const f = fixture(); await f.settle(FIRST_WEEK); f.state.accounts[0].cash = 100;
  await f.settle(NEXT_MONDAY);
  assert.equal(f.state.accounts[0].cash, -349900);
});

test('stadium maintenance follows completed capacity, skips zero seats and cannot charge twice in the same week', async () => {
  const f = fixture(); f.state.stadiumCapacity = 0;
  await f.settle(FIRST_WEEK); await f.settle(NEXT_MONDAY);
  assert.equal(f.state.ledger.filter(entry => entry.type === 'STADIUM_MAINTENANCE').length, 0);
  assert.equal(f.state.accounts[0].cash, 750000);
  f.state.stadiumCapacity = 15000;
  await f.settle('2026-12-16T00:00:00Z');
  assert.equal(f.state.accounts[0].cash, 750000);
  await f.settle('2026-12-21T00:00:00Z');
  const stadiumRows = f.state.ledger.filter(entry => entry.type === 'STADIUM_MAINTENANCE');
  assert.equal(stadiumRows.length, 1);
  assert.equal(stadiumRows[0].amount, -150000);
  assert.equal(stadiumRows[0].currency_type, 'CASH');
  assert.equal(f.state.accounts[0].cash, 350000);
});

test('a failed daily grant still rolls back game-day advancement and the timeline', async () => {
  const f = fixture(6); f.state.failPost = true;
  await assert.rejects(f.world.advanceDay(9n), /cash update failed/);
  assert.equal(f.state.season.current_day, 6);
  assert.equal(f.state.timelineDay, 6);
});
