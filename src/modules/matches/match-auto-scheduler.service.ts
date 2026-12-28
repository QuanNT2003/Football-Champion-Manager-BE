import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { MatchSimulatorService } from './match-simulator.service';

const BATCH_SIZE = 50;
const MAX_BATCHES_PER_TICK = 40;
const MAX_CONCURRENT_MATCHES = 8;
const DUE_MATCH_STATUSES = ['SCHEDULED', 'NOT_STARTED', 'WAITING', ''] as const;

export function formatUtcClock(now: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(now.getUTCHours())}:${pad(now.getUTCMinutes())}:${pad(now.getUTCSeconds())}`;
}

export interface DueMatchCandidate {
  id: bigint;
  stageId: bigint | null;
}

/**
 * Groups matches into concurrent execution chunks of size <= maxConcurrent such that
 * no two matches in the same chunk share the same non-null stage_id, preventing
 * `competition_stages FOR UPDATE` row-lock contention during simultaneous kickoffs.
 */
export function partitionConflictFreeChunks(
  matches: DueMatchCandidate[],
  maxConcurrent: number = MAX_CONCURRENT_MATCHES,
): bigint[][] {
  const limit = Math.max(1, Math.trunc(maxConcurrent));
  const pending = [...matches];
  const chunks: bigint[][] = [];

  while (pending.length) {
    const chunk: bigint[] = [];
    const usedStages = new Set<string>();
    const deferred: DueMatchCandidate[] = [];

    for (const item of pending) {
      const stageKey = item.stageId != null ? item.stageId.toString() : null;
      if (chunk.length < limit && (stageKey === null || !usedStages.has(stageKey))) {
        chunk.push(item.id);
        if (stageKey !== null) usedStages.add(stageKey);
      } else {
        deferred.push(item);
      }
    }

    if (chunk.length) chunks.push(chunk);
    pending.length = 0;
    pending.push(...deferred);
  }

  return chunks;
}

@Injectable()
export class MatchAutoSchedulerService implements OnApplicationBootstrap {
  private readonly logger = new Logger(MatchAutoSchedulerService.name);
  private running = false;

  constructor(private readonly prisma: PrismaService, private readonly simulator: MatchSimulatorService) {}

  onApplicationBootstrap() {
    void this.processDueMatches();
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

      const utcClock = formatUtcClock(now);
      const seasonConditions = runningSeasons.map(
        season => Prisma.sql`(season_id = ${season.id} AND (season_day < ${season.current_day} OR (season_day = ${season.current_day} AND kickoff_time <= CAST(${utcClock} AS TIME))))`,
      );
      const skipIds: bigint[] = [];
      const seenIds = new Set<bigint>();
      let totalDue = 0;
      let totalFailed = 0;

      for (let batchIndex = 0; batchIndex < MAX_BATCHES_PER_TICK; batchIndex++) {
        const whereParts: Prisma.Sql[] = [
          Prisma.sql`status IN (${Prisma.join(DUE_MATCH_STATUSES)})`,
          Prisma.sql`home_club_id IS NOT NULL`,
          Prisma.sql`away_club_id IS NOT NULL`,
          Prisma.sql`(${Prisma.join(seasonConditions, ' OR ')})`,
        ];
        if (skipIds.length) {
          whereParts.push(Prisma.sql`id NOT IN (${Prisma.join(skipIds)})`);
        }

        const dueMatches = await this.prisma.$queryRaw<Array<{ id: bigint | number | string; stage_id?: bigint | number | string | null }>>(Prisma.sql`
          SELECT id, stage_id
          FROM matches
          WHERE ${Prisma.join(whereParts, ' AND ')}
          ORDER BY season_day ASC, kickoff_time ASC, id ASC
          LIMIT ${BATCH_SIZE}
        `);
        const batchCandidates: DueMatchCandidate[] = [];
        for (const match of dueMatches) {
          const id = BigInt(match.id);
          if (seenIds.has(id)) continue;
          seenIds.add(id);
          batchCandidates.push({
            id,
            stageId: match.stage_id != null ? BigInt(match.stage_id) : null,
          });
        }
        if (!batchCandidates.length) break;

        totalDue += batchCandidates.length;

        const chunks = partitionConflictFreeChunks(batchCandidates, MAX_CONCURRENT_MATCHES);
        for (const chunk of chunks) {
          const outcomes = await Promise.allSettled(chunk.map(matchId => this.simulator.simulateMatch(matchId)));
          outcomes.forEach((outcome, index) => {
            if (outcome.status === 'rejected') {
              totalFailed++;
              skipIds.push(chunk[index]);
              this.logger.error(`Không thể tự động mô phỏng trận ${chunk[index]}; sẽ thử lại ở lượt quét sau`, outcome.reason);
            }
          });
        }
      }

      if (totalDue) this.logger.log(`Đã quét ${totalDue} trận đến giờ; lỗi cần thử lại: ${totalFailed}`);
    } catch (error) {
      this.logger.error('Không thể kiểm tra lịch trận tự động; sẽ thử lại ở lượt quét sau', error);
    } finally {
      this.running = false;
    }
  }
}
