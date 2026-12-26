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
  const dates = [current.start.getTime(), ...datedRows.map(row => realFinanceWeek(new Date(row.transaction_date)).start.getTime())];
  const earliest = Math.min(...dates), latest = Math.max(...dates);
  const weeks = Array.from({ length: Math.round((latest - earliest) / REAL_WEEK_MS) + 1 }, (_, index) => ({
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
    const week = weeks[Math.round((realFinanceWeek(new Date(row.transaction_date)).start.getTime() - earliest) / REAL_WEEK_MS)];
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
