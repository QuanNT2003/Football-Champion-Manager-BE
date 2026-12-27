import { FINANCE_TIME_ZONE, REAL_WEEK_MS, realFinanceWeek } from './real-finance-week';

interface LedgerRow {
  id: bigint | string; type: string; category: string; amount: unknown;
  currency_type: string; description?: string | null; season_day: number;
  transaction_date: Date; reference_type?: string; reference_id?: bigint;
}

export const cashCents = (amount: unknown) => Math.round(Number(amount) * 100);
const fromCents = (amount: number) => amount / 100;

// Older writers store expenses as positive numbers. The type determines direction.
export function signedTransactionAmount(row: Pick<LedgerRow, 'type' | 'amount'>) {
  const amount = cashCents(row.amount);
  const expense = ['EXPENSE', 'FACILITY_UPGRADE', 'STAFF_LICENSE_COURSE', 'PLAYER_WAGES', 'STAFF_WAGES', 'FACILITY_MAINTENANCE', 'STADIUM_MAINTENANCE', 'GOLD_EXCHANGE_OUT'].includes(row.type);
  return fromCents(expense ? -Math.abs(amount) : amount);
}

export function buildSeasonFinanceReport(
  season: { id: bigint; season_number: number; current_day: number; total_days: number },
  balance: { cash: number; gold: number }, rows: LedgerRow[], now = new Date(),
) {
  const current = realFinanceWeek(now);
  const datedRows = rows.filter(row => Number.isFinite(new Date(row.transaction_date).getTime()));
  let earliest = current.start.getTime();
  let latest = earliest;
  for (const row of datedRows) {
    const ts = realFinanceWeek(new Date(row.transaction_date)).start.getTime();
    if (ts < earliest) earliest = ts;
    if (ts > latest) latest = ts;
  }
  const MAX_REPORT_WEEKS = 260;
  const rawWeeks = Math.round((latest - earliest) / REAL_WEEK_MS) + 1;
  const weekCount = Math.max(1, Math.min(MAX_REPORT_WEEKS, rawWeeks));
  if (rawWeeks > MAX_REPORT_WEEKS) {
    earliest = latest - (weekCount - 1) * REAL_WEEK_MS;
  }
  const weeks = Array.from({ length: weekCount }, (_, index) => ({
    id: realFinanceWeek(new Date(earliest + index * REAL_WEEK_MS)).id,
    startDate: realFinanceWeek(new Date(earliest + index * REAL_WEEK_MS)).startDate,
    endDate: realFinanceWeek(new Date(earliest + index * REAL_WEEK_MS)).endDate,
    opening: { cash: 0, gold: 0 }, income: { cash: 0, gold: 0 }, expense: { cash: 0, gold: 0 }, closing: { cash: 0, gold: 0 },
    entries: [] as Array<{
      id: string; type: string; category: string; amount: number; currency: 'CASH' | 'GOLD';
      description: string | null; date: Date;
    }>,
  }));
  const income = { cash: 0, gold: 0 }, expense = { cash: 0, gold: 0 };
  for (const row of datedRows) {
    const amount = signedTransactionAmount(row);
    if (!Number.isFinite(amount)) continue;
    const weekIdx = Math.round((realFinanceWeek(new Date(row.transaction_date)).start.getTime() - earliest) / REAL_WEEK_MS);
    const week = weeks[Math.min(weeks.length - 1, Math.max(0, weekIdx))];
    const currency = row.currency_type === 'GOLD' ? 'GOLD' : 'CASH';
    const key = currency === 'GOLD' ? 'gold' : 'cash';
    const direction = amount >= 0 ? 'income' : 'expense';
    const target = amount >= 0 ? income : expense;
    const positive = Math.abs(cashCents(amount));
    week[direction][key] += positive;
    target[key] += positive;
    week.entries.push({
      id: String(row.id), type: row.type, category: row.category, amount, currency,
      description: row.description ?? null, date: row.transaction_date,
    });
  }
  // Carry-in also reconciles balances created before complete season tagging existed.
  const opening = {
    cash: cashCents(balance.cash) - income.cash + expense.cash,
    gold: cashCents(balance.gold) - income.gold + expense.gold,
  };
  const running = { ...opening };
  for (const week of weeks) {
    for (const key of ['cash', 'gold'] as const) {
      week.opening[key] = fromCents(running[key]);
      running[key] += week.income[key] - week.expense[key];
      week.closing[key] = fromCents(running[key]);
      week.income[key] = fromCents(week.income[key]);
      week.expense[key] = fromCents(week.expense[key]);
    }
  }
  return {
    season: { id: season.id.toString(), number: season.season_number, currentDay: season.current_day, totalDays: season.total_days },
    currentWeek: current.id, timeZone: FINANCE_TIME_ZONE, balance,
    opening: { cash: fromCents(opening.cash), gold: fromCents(opening.gold) },
    income: { cash: fromCents(income.cash), gold: fromCents(income.gold) },
    expense: { cash: fromCents(expense.cash), gold: fromCents(expense.gold) }, weeks,
  };
}
