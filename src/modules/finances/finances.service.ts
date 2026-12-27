import { BadRequestException, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '@/prisma/prisma.service';
import { buildSeasonFinanceReport, signedTransactionAmount } from './finance-report';
import { ownedFinanceContext } from './finance-period';
import { loadOperatingCosts, MAINTENANCE_PER_LEVEL } from './operating-costs';
import { realFinanceWeek } from './real-finance-week';

@Injectable()
export class FinancesService {
  constructor(private readonly prisma: PrismaService) {}

  async getClubBalance(clubId: bigint, userId: bigint) {
    const { account } = await ownedFinanceContext(this.prisma, userId, clubId);
    return { clubId: clubId.toString(), cash: account.balance_cash, gold: account.balance_gold, status: account.status };
  }

  async getTransactions(clubId: bigint, limit: number = 50, userId: bigint) {
    const { season, account } = await ownedFinanceContext(this.prisma, userId, clubId);
    const size = Number.isFinite(limit) ? Math.min(1000, Math.max(1, Math.floor(limit))) : 50;
    const rows = await this.prisma.financial_transactions.findMany({
      where: { financial_account_id: account.id, season_id: season.id },
      orderBy: [{ transaction_date: 'desc' }, { id: 'desc' }], take: size,
    });
    return rows.map(row => ({ ...row, amount: signedTransactionAmount(row) }));
  }

  async getSeasonReport(userId: bigint, clubId: bigint, now = new Date()) {
    return this.prisma.$transaction(async tx => {
      const { season, account } = await ownedFinanceContext(tx, userId, clubId);
      const [rows, operatingAccounts, facilities] = await Promise.all([
        tx.financial_transactions.findMany({
          where: { financial_account_id: account.id, season_id: season.id },
          orderBy: [{ transaction_date: 'asc' }, { id: 'asc' }],
        }),
        loadOperatingCosts(tx, { clubId }),
        tx.facilities.findMany({
          where: { club_id: clubId, status: { in: ['OPERATIONAL', 'ACTIVE', 'UPGRADING'] } },
          include: { facility_levels: true, facility_types: true },
        }),
      ]);
      const operating = operatingAccounts[0];
      const playerWages = Number(operating?.player_wages ?? 0);
      const staffWages = Number(operating?.staff_wages ?? 0);
      const maintenance = Number(operating?.maintenance ?? 0);
      const stadiumMaintenance = Number(operating?.stadium_maintenance ?? 0);
      return {
        clubId: clubId.toString(),
        ...buildSeasonFinanceReport(season, { cash: Number(account.balance_cash), gold: account.balance_gold }, rows, now),
        weeklyCosts: {
          playerWages, staffWages, maintenance, stadiumMaintenance,
          total: Math.round((playerWages + staffWages + maintenance + stadiumMaintenance) * 100) / 100,
          nextChargeAt: realFinanceWeek(now).nextStart.toISOString(),
          facilities: facilities.map(row => ({ id: row.id.toString(), code: row.facility_types.code, name: row.facility_types.name, level: row.facility_levels.level, weeklyCost: row.facility_levels.level * MAINTENANCE_PER_LEVEL })),
        },
      };
    }, { isolationLevel: 'RepeatableRead' });
  }

  async getGoldShopPackages() {
    return this.prisma.gold_exchange_shop.findMany({ where: { is_active: true }, orderBy: { gold_cost: 'asc' } });
  }

  async exchangeGold(clubId: bigint, packageId: bigint, userId: bigint) {
    // Pre-check ownership before acquiring exclusive club row lock
    await ownedFinanceContext(this.prisma, userId, clubId);
    return this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM clubs WHERE id = ${clubId} FOR UPDATE`;
      const { account, season } = await ownedFinanceContext(tx, userId, clubId);
      const pkg = await tx.gold_exchange_shop.findUnique({ where: { id: packageId } });
      if (!pkg || !pkg.is_active) throw new BadRequestException('Gói quy đổi không khả dụng');
      const goldCost = Number(pkg.gold_cost), cashReceived = Number(pkg.cash_reward);
      if (!Number.isInteger(goldCost) || goldCost <= 0 || !Number.isFinite(cashReceived) || cashReceived <= 0) {
        throw new BadRequestException('Cấu hình gói quy đổi không hợp lệ');
      }
      const charged = await tx.financial_accounts.updateMany({
        where: { id: account.id, balance_gold: { gte: goldCost } },
        data: { balance_gold: { decrement: goldCost }, balance_cash: { increment: cashReceived } },
      });
      if (charged.count !== 1) throw new BadRequestException('Không đủ Gold để quy đổi');
      const operation = randomUUID();
      const common = {
        club_id: clubId, financial_account_id: account.id, category: 'CURRENCY_EXCHANGE',
        reference_type: 'GOLD_SHOP', reference_id: packageId, season_id: season.id, season_day: season.current_day,
        transaction_date: new Date(), description: `Đổi ${goldCost} Gold nhận ${cashReceived} CASH`,
      };
      await tx.financial_transactions.create({ data: {
        ...common, type: 'GOLD_EXCHANGE', amount: cashReceived, currency_type: 'CASH', idempotency_key: `EXCHANGE_${operation}_CASH`,
      } });
      await tx.financial_transactions.create({ data: {
        ...common, type: 'GOLD_EXCHANGE_OUT', amount: -goldCost, currency_type: 'GOLD', idempotency_key: `EXCHANGE_${operation}_GOLD`,
      } });
      const balance = await tx.financial_accounts.findFirstOrThrow({ where: { id: account.id } });
      return { remaining_gold: balance.balance_gold, new_cash: Number(balance.balance_cash), gold_spent: goldCost, cash_received: cashReceived };
    }, { isolationLevel: 'ReadCommitted' });
  }
}
