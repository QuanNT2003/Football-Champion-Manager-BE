import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { MatchSimulatorService } from './match-simulator.service';

const MAX_CONCURRENT_MATCHES = 50;

@Injectable()
export class MatchAutoSchedulerService implements OnApplicationBootstrap {
  private readonly logger = new Logger(MatchAutoSchedulerService.name);
  private running = false;

  constructor(private readonly prisma: PrismaService, private readonly simulator: MatchSimulatorService) {}

  async onApplicationBootstrap() {
    await this.processDueMatches();
  }

  @Cron(CronExpression.EVERY_MINUTE, { timeZone: 'UTC' })
  async processDueMatches(now = new Date()) {
    if (this.running) return;
    this.running = true;

    try {
      const activeSeasons = await this.prisma.seasons.findMany({
        where: { status: 'ACTIVE' },
        select: { id: true, current_day: true, server_timeline: { select: { is_paused: true } } },
      });
      const runningSeasons = activeSeasons.filter(season => !season.server_timeline.some(timeline => timeline.is_paused));
      if (!runningSeasons.length) return;

      const currentUtcClock = new Date(Date.UTC(1970, 0, 1, now.getUTCHours(), now.getUTCMinutes(), now.getUTCSeconds()));
      const baseWhere: Prisma.matchesWhereInput = {
        status: { in: ['SCHEDULED', 'NOT_STARTED', 'WAITING', ''] },
        home_club_id: { not: null },
        away_club_id: { not: null },
        OR: runningSeasons.map(season => ({
          season_id: season.id,
          OR: [
            { season_day: { lt: season.current_day } },
            { season_day: season.current_day, kickoff_time: { lte: currentUtcClock } },
          ],
        })),
      };
      const attemptedIds: bigint[] = [];
      let totalDue = 0;
      let totalFailed = 0;

      while (true) {
        const dueMatches = await this.prisma.matches.findMany({
          where: { ...baseWhere, ...(attemptedIds.length ? { id: { notIn: attemptedIds } } : {}) },
          select: { id: true },
          orderBy: [{ season_day: 'asc' }, { kickoff_time: 'asc' }, { id: 'asc' }],
          take: MAX_CONCURRENT_MATCHES,
        });
        if (!dueMatches.length) break;

        attemptedIds.push(...dueMatches.map(match => match.id));
        totalDue += dueMatches.length;
        const outcomes = await Promise.allSettled(dueMatches.map(match => this.simulator.simulateMatch(match.id)));
        outcomes.forEach((outcome, index) => {
          if (outcome.status === 'rejected') {
            totalFailed++;
            this.logger.error(`Không thể tự động mô phỏng trận ${dueMatches[index].id}; sẽ thử lại ở lượt quét sau`, outcome.reason);
          }
        });
      }

      if (totalDue) this.logger.log(`Đã quét ${totalDue} trận đến giờ; lỗi cần thử lại: ${totalFailed}`);
    } catch (error) {
      this.logger.error('Không thể kiểm tra lịch trận tự động; sẽ thử lại ở lượt quét sau', error);
    } finally {
      this.running = false;
    }
  }
}
