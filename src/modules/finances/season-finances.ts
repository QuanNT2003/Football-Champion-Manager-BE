import { BadRequestException } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';

interface SeasonPrize {
  clubId: bigint; seasonId: bigint; seasonDay: number; competitionSeasonId: bigint;
  amount: number; rank: number; currencyId: bigint; category: string; description: string;
}

// Business receipt is retained in club_bonuses after the previous season's ledger is purged.
export async function paySeasonPrize(prisma: PrismaService, prize: SeasonPrize) {
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM clubs WHERE id = ${prize.clubId} FOR UPDATE`;
    const bonusType = `FIN_PRIZE_${prize.competitionSeasonId}`;
    const marker = await tx.club_bonuses.findFirst({ where: {
      club_id: prize.clubId, season_id: prize.seasonId, bonus_type: bonusType, status: 'PAID',
    } });
    if (marker) return false;
    const legacy = await tx.financial_transactions.findFirst({ where: {
      club_id: prize.clubId, season_id: prize.seasonId, reference_id: prize.competitionSeasonId,
      reference_type: 'COMPETITION_SEASON', type: 'PRIZE_MONEY',
    } });
    let account = await tx.financial_accounts.findFirst({ where: { club_id: prize.clubId }, orderBy: { id: 'asc' } });
    if (!account) account = await tx.financial_accounts.create({ data: {
      club_id: prize.clubId, balance_cash: 0, balance_gold: 0, status: 'ACTIVE',
    } });
    if (!legacy) {
      await tx.financial_accounts.update({ where: { id: account.id }, data: { balance_cash: { increment: prize.amount } } });
      await tx.financial_transactions.create({ data: {
        club_id: prize.clubId, financial_account_id: account.id, type: 'PRIZE_MONEY', category: prize.category,
        amount: prize.amount, currency_type: 'CASH', reference_type: 'COMPETITION_SEASON', reference_id: prize.competitionSeasonId,
        season_id: prize.seasonId, season_day: prize.seasonDay, description: prize.description,
        transaction_date: new Date(), idempotency_key: `PRIZE_${prize.seasonId}_${prize.competitionSeasonId}_${prize.clubId}`,
      } });
    }
    await tx.club_bonuses.create({ data: {
      club_id: prize.clubId, season_id: prize.seasonId, bonus_type: bonusType, condition_value: prize.rank,
      amount: prize.amount, currency_id: prize.currencyId, status: 'PAID',
    } });
    return !legacy;
  }, { isolationLevel: 'ReadCommitted' });
}

export async function purgePreviousSeasonFinances(prisma: PrismaService, worldId: bigint, currentSeasonId: bigint) {
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM seasons WHERE id = ${currentSeasonId} AND world_id = ${worldId} FOR UPDATE`;
    const current = await tx.seasons.findUnique({ where: { id: currentSeasonId } });
    if (!current || current.world_id !== worldId || current.status !== 'ACTIVE') throw new BadRequestException('Mùa tài chính không thuộc thế giới hiện tại');
    const previous = await tx.seasons.findMany({ where: { world_id: worldId, season_number: { lt: current.season_number } }, select: { id: true } });
    const ids = previous.map(season => season.id);
    // Preserve payout receipts for legacy prizes before deleting their history.
    const prizes = await tx.financial_transactions.findMany({ where: {
      clubs: { world_id: worldId }, season_id: { in: ids }, type: 'PRIZE_MONEY', reference_type: 'COMPETITION_SEASON',
    } });
    if (prizes.length) {
      const currency = await tx.currencies.findUnique({ where: { code: 'CASH' } });
      if (!currency) throw new BadRequestException('Chưa cấu hình CASH');
      const existing = await tx.club_bonuses.findMany({ where: { season_id: { in: ids }, bonus_type: { startsWith: 'FIN_PRIZE_' } } });
      const keys = new Set(existing.map(row => `${row.club_id}:${row.season_id}:${row.bonus_type}`));
      const data = prizes.flatMap(row => {
        const bonusType = `FIN_PRIZE_${row.reference_id}`;
        const key = `${row.club_id}:${row.season_id}:${bonusType}`;
        if (keys.has(key) || !row.season_id) return [];
        keys.add(key);
        return [{ club_id: row.club_id, season_id: row.season_id, bonus_type: bonusType, condition_value: 0,
          amount: row.amount, currency_id: currency.id, status: 'PAID' }];
      });
      for (let offset = 0; offset < data.length; offset += 500) await tx.club_bonuses.createMany({ data: data.slice(offset, offset + 500) });
    }
    return tx.financial_transactions.deleteMany({ where: {
      clubs: { world_id: worldId }, OR: [{ season_id: { in: ids } }, { season_id: null }],
    } });
  }, { timeout: 120000, isolationLevel: 'ReadCommitted' });
}
