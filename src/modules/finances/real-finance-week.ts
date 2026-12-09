export const FINANCE_TIME_ZONE = 'Asia/Ho_Chi_Minh';
export const REAL_DAY_MS = 86400000;
export const REAL_WEEK_MS = 7 * REAL_DAY_MS;
const VIETNAM_OFFSET_MS = 7 * 3600000;

export function vietnamDate(date: Date) {
  return new Date(date.getTime() + VIETNAM_OFFSET_MS).toISOString().slice(0, 10);
}

export function realFinanceWeek(now: Date) {
  const local = new Date(now.getTime() + VIETNAM_OFFSET_MS);
  const daysSinceMonday = (local.getUTCDay() + 6) % 7;
  local.setUTCHours(0, 0, 0, 0);
  const start = new Date(local.getTime() - daysSinceMonday * REAL_DAY_MS - VIETNAM_OFFSET_MS);
  return {
    id: vietnamDate(start), start,
    startDate: vietnamDate(start), endDate: vietnamDate(new Date(start.getTime() + 6 * REAL_DAY_MS)),
    nextStart: new Date(start.getTime() + REAL_WEEK_MS),
  };
}
