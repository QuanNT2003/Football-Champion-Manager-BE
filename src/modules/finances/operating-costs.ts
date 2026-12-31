import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { cashCents } from './finance-report';
import { realFinanceWeek } from './real-finance-week';
import { computeFinancialDirectorEffects } from '@/common/director-effects';

export const MAINTENANCE_PER_LEVEL = 50000;
export const STADIUM_MAINTENANCE_PER_SEAT = 10;
export const DAILY_GRANT = 25000;
interface OperatingAccount {
  account_id: bigint; club_id: bigint;
  player_wages: Prisma.Decimal | number; staff_wages: Prisma.Decimal | number;
  maintenance: Prisma.Decimal | number;
  stadium_maintenance: Prisma.Decimal | number;
}

export async function loadOperatingCosts(tx: Prisma.TransactionClient, scope: { worldId: bigint } | { clubId: bigint }) {
  const filter = 'worldId' in scope ? Prisma.sql`c.world_id = ${scope.worldId}` : Prisma.sql`fa.club_id = ${scope.clubId}`;
  const accounts = await tx.$queryRaw<OperatingAccount[]>(Prisma.sql`
    SELECT fa.id AS account_id, fa.club_id,
      CAST(ROUND(COALESCE((
        SELECT SUM(pc.salary) FROM player_contracts pc
        JOIN players p ON p.id = pc.player_id AND p.current_club_id = pc.club_id
        JOIN currencies cur ON cur.id = pc.salary_currency_id AND cur.code = 'CASH'
        WHERE pc.club_id = fa.club_id AND pc.status = 'ACTIVE'
      ), 0), 2) AS DECIMAL(18,2)) AS player_wages,
      CAST(ROUND(COALESCE((
        SELECT SUM(sc.salary) FROM staff_contracts sc
        JOIN currencies cur ON cur.id = sc.salary_currency_id AND cur.code = 'CASH'
        WHERE sc.club_id = fa.club_id AND sc.status = 'ACTIVE'
      ), 0), 2) AS DECIMAL(18,2)) AS staff_wages,
      CAST(COALESCE((
        SELECT SUM(fl.level * ${MAINTENANCE_PER_LEVEL}) FROM facilities f
        JOIN facility_levels fl ON fl.id = f.facility_level_id
        WHERE f.club_id = fa.club_id AND f.status IN ('OPERATIONAL', 'ACTIVE', 'UPGRADING')
      ), 0) AS DECIMAL(18,2)) AS maintenance,
      CAST(COALESCE((
        SELECT SUM(GREATEST(s.capacity, 0) * ${STADIUM_MAINTENANCE_PER_SEAT}) FROM stadiums s
        WHERE s.club_id = fa.club_id
      ), 0) AS DECIMAL(18,2)) AS stadium_maintenance
    FROM financial_accounts fa JOIN clubs c ON c.id = fa.club_id
    WHERE ${filter} AND fa.id = (SELECT MIN(canonical.id) FROM financial_accounts canonical WHERE canonical.club_id = fa.club_id)
    ORDER BY fa.id
  `);

  if (!accounts.length || typeof tx.staff_contracts?.findMany !== 'function') {
    return accounts;
  }

  const clubIds = accounts.map(a => a.club_id);
  const directorContracts = await tx.staff_contracts.findMany({
    where: { club_id: { in: clubIds }, role: 'FINANCIAL_DIRECTOR', status: 'ACTIVE' },
    include: {
      staff: {
        select: {
          ovr: true,
          staff_attributes: { select: { man_management: true, determination: true, adaptability: true } },
        },
      },
    },
    orderBy: { id: 'desc' },
  });

  if (!directorContracts.length) return accounts;

  const discountByClub = new Map<string, number>();
  for (const dc of directorContracts) {
    const key = dc.club_id.toString();
    if (discountByClub.has(key)) continue;
    const { maintenanceDiscountRate } = computeFinancialDirectorEffects(dc.staff ?? null);
    if (maintenanceDiscountRate > 0) {
      discountByClub.set(key, maintenanceDiscountRate);
    }
  }

  if (!discountByClub.size) return accounts;

  return accounts.map(account => {
    const discount = discountByClub.get(account.club_id.toString()) ?? 0;
    if (discount <= 0) return account;
    const factor = 1 - discount;
    return {
      ...account,
      maintenance: Math.round(Number(account.maintenance) * factor * 100) / 100,
      stadium_maintenance: Math.round(Number(account.stadium_maintenance) * factor * 100) / 100,
    };
  });
}

async function postCashEntries(tx: Prisma.TransactionClient, entries: Prisma.financial_transactionsCreateManyInput[]) {
  let posted = 0;
  // Chunking keeps the daily/weekly world-wide settlement within SQL parameter limits.
  for (let offset = 0; offset < entries.length; offset += 500) {
    const batch = entries.slice(offset, offset + 500);
    const existing = await tx.financial_transactions.findMany({
      where: { idempotency_key: { in: batch.map(entry => entry.idempotency_key!) } }, select: { idempotency_key: true },
    });
    const keys = new Set(existing.map(row => row.idempotency_key));
    const fresh = batch.filter(entry => !keys.has(entry.idempotency_key!));
    if (!fresh.length) continue;
    await tx.financial_transactions.createMany({ data: fresh });
    const deltas = new Map<bigint, number>();
    for (const entry of fresh) {
      const accountId = BigInt(entry.financial_account_id);
      deltas.set(accountId, (deltas.get(accountId) ?? 0) + cashCents(entry.amount));
    }
    const changes = [...deltas].map(([id, cents]) => Prisma.sql`WHEN ${id} THEN ${cents / 100}`);
    await tx.$executeRaw(Prisma.sql`
      UPDATE financial_accounts SET balance_cash = balance_cash + CASE id ${Prisma.join(changes, ' ')} ELSE 0 END
      WHERE id IN (${Prisma.join([...deltas.keys()])})
    `);
    posted += fresh.length;
  }
  return posted;
}

export async function settleDailyFinances(tx: Prisma.TransactionClient, worldId: bigint, seasonId: bigint, day: number) {
  // All invocations, including retries after rollover, share this season lock.
  await tx.$queryRaw`SELECT id FROM seasons WHERE id = ${seasonId} AND world_id = ${worldId} FOR UPDATE`;
  const season = await tx.seasons.findUnique({ where: { id: seasonId } });
  if (!season || season.world_id !== worldId || season.status !== 'ACTIVE' || season.current_day !== day) {
    throw new ConflictException('Ngày tài chính không khớp mùa giải hiện tại');
  }
  const accounts = await tx.$queryRaw<OperatingAccount[]>`
    SELECT MIN(fa.id) AS account_id, fa.club_id, 0 AS player_wages, 0 AS staff_wages, 0 AS maintenance
    FROM financial_accounts fa JOIN clubs c ON c.id = fa.club_id
    WHERE c.world_id = ${worldId} GROUP BY fa.club_id ORDER BY account_id
  `;
  const entries: Prisma.financial_transactionsCreateManyInput[] = accounts.map(account => ({
    club_id: account.club_id, financial_account_id: account.account_id, currency_type: 'CASH',
    season_id: seasonId, season_day: day, reference_type: 'SEASON', reference_id: seasonId,
    transaction_date: new Date(), type: 'DAILY_GRANT', category: 'DAILY_GRANT', amount: DAILY_GRANT,
    description: 'Trợ cấp hoạt động hằng ngày', idempotency_key: `DAILY_${seasonId}_${day}_${account.account_id}`,
  }));
  return { posted: await postCashEntries(tx, entries) };
}

export async function settleRealWeekFinances(tx: Prisma.TransactionClient, worldId: bigint, now: Date) {
  // This cursor lives outside season ledger retention: rollover cannot charge the same real week twice.
  await tx.$queryRaw`SELECT id FROM game_worlds WHERE id = ${worldId} FOR UPDATE`;
  const week = realFinanceWeek(now);
  const cursorWhere = { world_id: worldId, event_type: 'FINANCE_REAL_WEEK', entity_type: 'WORLD', entity_id: worldId };
  const cursor = await tx.game_events.findFirst({ where: cursorWhere, orderBy: { id: 'asc' } });
  if (!cursor) {
    // First installation observes the current week; it never back-charges an untracked week.
    await tx.game_events.create({ data: { ...cursorWhere, event_date: week.start, payload: { initialized_at: now.toISOString() }, status: 'ACTIVE' } });
    return { posted: 0, initialized: true };
  }
  if (cursor.event_date.getTime() >= week.start.getTime()) return { posted: 0, initialized: false };
  await tx.$queryRaw`SELECT id FROM seasons WHERE world_id = ${worldId} AND status = 'ACTIVE' ORDER BY season_number DESC LIMIT 1 FOR UPDATE`;
  const season = await tx.seasons.findFirst({ where: { world_id: worldId, status: 'ACTIVE' }, orderBy: { season_number: 'desc' } });
  if (!season) return { posted: 0, initialized: false };
  const accounts = await loadOperatingCosts(tx, { worldId });
  const entries: Prisma.financial_transactionsCreateManyInput[] = [];
  for (const account of accounts) {
    for (const [type, amount] of [
      ['PLAYER_WAGES', account.player_wages], ['STAFF_WAGES', account.staff_wages], ['FACILITY_MAINTENANCE', account.maintenance],
      ['STADIUM_MAINTENANCE', account.stadium_maintenance],
    ] as const) {
      const cents = cashCents(amount);
      if (cents <= 0) continue;
      entries.push({
        club_id: account.club_id, financial_account_id: account.account_id, currency_type: 'CASH',
        season_id: season.id, season_day: season.current_day, reference_type: 'REAL_WEEK', reference_id: worldId,
        transaction_date: now, type, category: type, amount: -cents / 100,
        description: `${type} · ${week.startDate}–${week.endDate}`,
        idempotency_key: `REAL_WEEK_${week.id}_${account.account_id}_${type}`,
      });
    }
  }
  const posted = await postCashEntries(tx, entries);
  await tx.game_events.update({ where: { id: cursor.id }, data: { event_date: week.start, payload: { processed_at: now.toISOString() } } });
  return { posted, initialized: false };
}
