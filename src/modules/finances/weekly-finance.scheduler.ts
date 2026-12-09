import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '@/prisma/prisma.service';
import { FINANCE_TIME_ZONE } from './real-finance-week';
import { settleRealWeekFinances } from './operating-costs';

@Injectable()
export class WeeklyFinanceScheduler implements OnApplicationBootstrap {
  private readonly logger = new Logger(WeeklyFinanceScheduler.name);
  private running = false;

  constructor(private readonly prisma: PrismaService) {}

  async onApplicationBootstrap() { await this.process(); }

  // A persisted calendar cursor makes startup/retry and multiple workers safe.
  @Cron(CronExpression.EVERY_MINUTE, { timeZone: FINANCE_TIME_ZONE })
  async process(now = new Date()) {
    if (this.running) return;
    this.running = true;
    try {
      const worlds = await this.prisma.seasons.findMany({ where: { status: 'ACTIVE' }, select: { world_id: true }, distinct: ['world_id'] });
      for (const { world_id: worldId } of worlds) {
        try {
          await this.prisma.$transaction(tx => settleRealWeekFinances(tx, worldId, now), { isolationLevel: 'ReadCommitted', timeout: 120000 });
        } catch (error) {
          this.logger.error(`Không thể thanh toán phí tuần thực tế cho thế giới ${worldId}; sẽ thử lại`, error);
        }
      }
    } catch (error) {
      this.logger.error('Không thể kiểm tra lịch tài chính hằng tuần', error);
    } finally { this.running = false; }
  }
}
