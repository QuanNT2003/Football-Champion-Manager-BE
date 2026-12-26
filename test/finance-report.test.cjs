const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildSeasonFinanceReport, signedTransactionAmount } = require('../dist/modules/finances/finance-report');
const { realFinanceWeek } = require('../dist/modules/finances/real-finance-week');
const season = { id: 20n, season_number: 2, current_day: 8, total_days: 36 };
const now = new Date('2026-12-09T05:00:00Z');
const row = (id, date, amount, type = 'INCOME', currency_type = 'CASH', season_day = 7) => ({
  id, season_day, amount, type, currency_type, category: type, transaction_date: new Date(date),
});

test('calendar weeks roll over at Monday 00:00 UTC, including year boundaries', () => {
  assert.equal(realFinanceWeek(new Date('2026-12-06T23:59:59.999Z')).id, '2026-11-30');
  assert.equal(realFinanceWeek(new Date('2026-12-07T00:00:00Z')).id, '2026-12-07');
  assert.equal(realFinanceWeek(new Date('2027-01-01T00:00:00Z')).startDate, '2026-12-28');
  assert.equal(realFinanceWeek(new Date('2027-01-01T00:00:00Z')).endDate, '2027-01-03');
});

test('an empty season has the current real calendar week, not six game-day weeks', () => {
  const report = buildSeasonFinanceReport(season, { cash: 0, gold: 0 }, [], now);
  assert.equal(report.weeks.length, 1);
  assert.equal(report.currentWeek, '2026-12-07');
  assert.equal(report.weeks[0].startDate, '2026-12-07');
  assert.equal(report.weeks[0].endDate, '2026-12-13');
});

test('real transaction timestamps determine weeks even when game days are equal or out of order', () => {
  const report = buildSeasonFinanceReport(season, { cash: 3, gold: 0 }, [
    row(1n, '2026-12-06T23:59:59Z', 1, 'INCOME', 'CASH', 36),
    row(2n, '2026-12-07T00:00:00Z', 1, 'INCOME', 'CASH', 1),
    row(3n, '2026-12-09T03:00:00Z', 1, 'INCOME', 'CASH', 36),
  ], now);
  assert.equal(report.weeks.length, 2);
  assert.equal(report.weeks[0].entries.length, 1);
  assert.equal(report.weeks[1].entries.length, 2);
  const fastForward = buildSeasonFinanceReport({ ...season, current_day: 36, total_days: 400 }, { cash: 3, gold: 0 }, [], now);
  assert.equal(fastForward.currentWeek, report.currentWeek);
  assert.equal(fastForward.weeks.length, 1);
});

test('positive legacy expenses and infrastructure purchases remain expenses', () => {
  assert.equal(signedTransactionAmount({ type: 'EXPENSE', amount: '500000.00' }), -500000);
  assert.equal(signedTransactionAmount({ type: 'FACILITY_UPGRADE', amount: 10000000 }), -10000000);
  assert.equal(signedTransactionAmount({ type: 'STAFF_LICENSE_COURSE', amount: 4000 }), -4000);
  assert.equal(signedTransactionAmount({ type: 'EXPENSE', amount: -50 }), -50);
  assert.equal(signedTransactionAmount({ type: 'STADIUM_MAINTENANCE', amount: 150000 }), -150000);
});

test('real weekly lists reconcile to the account balance without mixing Gold or losing cents', () => {
  const report = buildSeasonFinanceReport(season, { cash: 1060.3, gold: 90 }, [
    row(1n, '2026-12-01T00:00:00Z', 100.1), row(2n, '2026-12-04T00:00:00Z', 40, 'EXPENSE'),
    row(3n, '2026-12-09T00:00:00Z', -50, 'PLAYER_EDIT', 'GOLD'),
    row(4n, '2026-12-09T00:00:00Z', 20, 'INCOME', 'GOLD'), row(5n, '2026-12-09T00:00:00Z', 0.2),
  ], now);
  assert.deepEqual(report.opening, { cash: 1000, gold: 120 });
  assert.deepEqual(report.income, { cash: 100.3, gold: 20 });
  assert.deepEqual(report.expense, { cash: 40, gold: 50 });
  assert.deepEqual(report.weeks.at(-1).closing, report.balance);
  assert.deepEqual(report.weeks[1].opening, report.weeks[0].closing);
});
