import { GAME_TIME_ZONE } from '../../common/match-schedule';

export const FINANCE_TIME_ZONE = GAME_TIME_ZONE;
export const REAL_DAY_MS = 86400000;
export const REAL_WEEK_MS = 7 * REAL_DAY_MS;

export function utcDate(date: Date) {
  return date.toISOString().slice(0, 10);
}

export function realFinanceWeek(now: Date) {
  const local = new Date(now.getTime());
  const daysSinceMonday = (local.getUTCDay() + 6) % 7;
  local.setUTCHours(0, 0, 0, 0);
  const start = new Date(local.getTime() - daysSinceMonday * REAL_DAY_MS);
  return {
    id: utcDate(start), start,
    startDate: utcDate(start), endDate: utcDate(new Date(start.getTime() + 6 * REAL_DAY_MS)),
    nextStart: new Date(start.getTime() + REAL_WEEK_MS),
  };
}
