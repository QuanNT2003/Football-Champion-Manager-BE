import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import {
  calculatePlayerMarketValue,
  PlayerInjurySummary,
  PlayerValuationBreakdown,
  ValuationMode,
} from './player-valuation.rules';

export const PLAYER_VALUATION_WEEKLY_CRON = '0 0 4 * * 0'; // Every Sunday at 04:00 UTC
export const PLAYER_VALUATION_TIME_ZONE = 'UTC';

const BATCH_SIZE = 1000;
const DEFAULT_THROTTLE_MS = 35;
const MIN_RELATIVE_CHANGE_THRESHOLD = 0.02; // 2%

export interface RevalueWorldOptions {
  mode?: ValuationMode;
  dryRun?: boolean;
  throttleMs?: number;
}

export interface RevalueWorldResult {
  worldId: string;
  mode: ValuationMode;
  dryRun: boolean;
  scanned: number;
  updated: number;
  skippedUnchanged: number;
  durationMs: number;
  skippedConcurrent?: boolean;
}

@Injectable()
export class PlayerValuationService {
  private readonly logger = new Logger(PlayerValuationService.name);
  private readonly activeWorldLocks = new Set<string>();

  constructor(private readonly prisma: PrismaService) {}

  @Cron(PLAYER_VALUATION_WEEKLY_CRON, {
    name: 'weekly-player-market-valuation',
    timeZone: PLAYER_VALUATION_TIME_ZONE,
  })
  async runWeeklyWorldValuations() {
    this.logger.log('[PlayerValuationService] Starting weekly real-time market valuation scan...');
    try {
      const worlds = await this.prisma.game_worlds.findMany({
        orderBy: { id: 'asc' },
        select: { id: true },
      });
      for (const w of worlds) {
        try {
          await this.revalueWorldPlayers(w.id, { mode: 'PERIODIC' });
        } catch (err) {
          this.logger.error(
            `[PlayerValuationService] Weekly valuation failed for world ${w.id}:`,
            err,
          );
        }
      }
    } catch (err) {
      this.logger.error('[PlayerValuationService] Weekly valuation cron failed:', err);
    }
  }

  private sleep(ms: number): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async loadCountryRankMap(worldId: bigint): Promise<Map<string, number>> {
    const rows = await this.prisma.country_rankings.findMany({
      where: {
        world_id: worldId,
        ranking_type: 'LEAGUE_COEFFICIENT',
      },
      orderBy: [{ ranking_date: 'desc' }, { id: 'desc' }],
      select: { country_id: true, rank: true },
    });
    const map = new Map<string, number>();
    for (const r of rows) {
      const key = r.country_id.toString();
      if (!map.has(key) && r.rank > 0) {
        map.set(key, r.rank);
      }
    }
    return map;
  }

  private async loadLatestSeasonContext(worldId: bigint): Promise<{
    currentSeasonId: bigint | null;
    recentSeasonIds: bigint[];
  }> {
    const seasons = await this.prisma.seasons.findMany({
      where: { world_id: worldId },
      orderBy: { season_number: 'desc' },
      take: 2,
      select: { id: true, status: true },
    });
    const active = seasons.find((s) => s.status === 'ACTIVE') || seasons[0] || null;
    return {
      currentSeasonId: active?.id ?? null,
      recentSeasonIds: seasons.map((s) => s.id),
    };
  }

  private detectContinentalLevel(
    stats: Array<{ competition_seasons?: { competitions?: { competition_type?: string | null } | null } | null }>,
  ): 'C1' | 'C2' | 'C3' | null {
    let best: 'C1' | 'C2' | 'C3' | null = null;
    for (const s of stats) {
      const ct = String(s.competition_seasons?.competitions?.competition_type || '').toUpperCase();
      if (ct === 'CONTINENTAL_CLUB_C1') return 'C1';
      if (ct === 'CONTINENTAL_CLUB_C2') best = 'C2';
      else if (ct === 'CONTINENTAL_CLUB_C3' && best !== 'C2') best = 'C3';
    }
    return best;
  }

  private aggregateSeasonStats(
    stats: Array<{
      appearances: number;
      goals: number;
      assists: number;
      clean_sheets: number;
      motm: number;
      average_rating: any;
      competition_seasons?: { competitions?: { competition_type?: string | null } | null } | null;
    }>,
  ) {
    let appearances = 0;
    let goals = 0;
    let assists = 0;
    let cleanSheets = 0;
    let motm = 0;
    let ratingSum = 0;

    for (const s of stats) {
      const ct = String(s.competition_seasons?.competitions?.competition_type || '').toUpperCase();
      if (ct === 'FRIENDLY') continue;
      const apps = Math.max(0, Number(s.appearances || 0));
      appearances += apps;
      goals += Number(s.goals || 0);
      assists += Number(s.assists || 0);
      cleanSheets += Number(s.clean_sheets || 0);
      motm += Number(s.motm || 0);
      const r = Number(s.average_rating || 0);
      if (r > 0 && apps > 0) {
        ratingSum += r * apps;
      }
    }

    return {
      appearances,
      goals,
      assists,
      cleanSheets,
      motm,
      averageRating: appearances > 0 ? ratingSum / appearances : 0,
      continentalLevel: this.detectContinentalLevel(stats),
    };
  }

  async getPlayerValuationBreakdown(
    playerId: bigint,
    mode: ValuationMode = 'EVENT',
  ): Promise<{
    playerId: string;
    isRetired: boolean;
    currentValue: number;
    breakdown: PlayerValuationBreakdown;
  }> {
    const player = await this.prisma.players.findUnique({
      where: { id: playerId },
      select: {
        id: true,
        world_id: true,
        ovr: true,
        potential: true,
        age: true,
        market_value: true,
        current_club_id: true,
        is_retired: true,
        player_status: {
          select: { form: true, is_injured: true },
        },
        player_positions: {
          select: { is_preferred: true, positions: { select: { code: true } } },
        },
        clubs_players_current_club_idToclubs: {
          select: {
            id: true,
            country_id: true,
            competitions: { select: { tier: true, competition_type: true } },
          },
        },
      },
    });

    if (!player) {
      throw new NotFoundException(`Không tìm thấy cầu thủ #${playerId}`);
    }

    const [seasonCtx, countryRankMap] = await Promise.all([
      this.loadLatestSeasonContext(player.world_id),
      this.loadCountryRankMap(player.world_id),
    ]);

    const [statsRows, injuryRows, awardsCount] = await Promise.all([
      seasonCtx.currentSeasonId
        ? this.prisma.player_statistics.findMany({
            where: {
              player_id: player.id,
              season_id: seasonCtx.currentSeasonId,
              appearances: { gt: 0 },
            },
            select: {
              appearances: true,
              goals: true,
              assists: true,
              clean_sheets: true,
              motm: true,
              average_rating: true,
              competition_seasons: {
                select: { competitions: { select: { competition_type: true } } },
              },
            },
          })
        : Promise.resolve([]),
      this.prisma.injuries.findMany({
        where: {
          player_id: player.id,
          ...(seasonCtx.recentSeasonIds.length > 0
            ? { start_season_id: { in: seasonCtx.recentSeasonIds } }
            : {}),
        },
        select: { severity: true, days_injured: true },
      }),
      this.prisma.player_awards.count({ where: { player_id: player.id } }),
    ]);

    const posList = player.player_positions || [];
    const primaryPos =
      posList.find((pp) => pp.is_preferred)?.positions?.code || posList[0]?.positions?.code || null;

    const club = player.clubs_players_current_club_idToclubs;
    const countryRank = club?.country_id
      ? countryRankMap.get(club.country_id.toString()) ?? null
      : null;

    const agg = this.aggregateSeasonStats(statsRows);
    const recentInjuries: PlayerInjurySummary[] = injuryRows.map((i) => ({
      severity: String(i.severity),
      daysInjured: Number(i.days_injured || 0),
    }));

    const currentValue = Number(player.market_value || 0);
    const breakdown = calculatePlayerMarketValue(
      {
        ovr: Number(player.ovr || 50),
        potential: Number(player.potential || player.ovr || 50),
        age: Number(player.age || 22),
        primaryPosition: primaryPos,
        currentMarketValue: currentValue,
        isFreeAgent: player.current_club_id == null,
        leagueTier: club?.competitions?.tier ?? null,
        countryRank,
        continentalLevel: agg.continentalLevel,
        form: player.player_status?.form ?? 50,
        appearances: agg.appearances,
        goals: agg.goals,
        assists: agg.assists,
        cleanSheets: agg.cleanSheets,
        motm: agg.motm,
        averageRating: agg.averageRating,
        awardsCount,
        isCurrentlyInjured: Boolean(player.player_status?.is_injured),
        recentInjuries,
      },
      mode,
    );

    return {
      playerId: player.id.toString(),
      isRetired: Boolean(player.is_retired),
      currentValue,
      breakdown,
    };
  }

  async revaluePlayer(
    playerId: bigint,
    options: { mode?: ValuationMode; dryRun?: boolean } = {},
  ) {
    const mode = options.mode ?? 'EVENT';
    const info = await this.getPlayerValuationBreakdown(playerId, mode);
    if (info.isRetired) {
      return { ...info, updated: false, reason: 'RETIRED_SKIPPED' };
    }

    const updated = !options.dryRun && info.breakdown.finalValue !== info.currentValue;
    if (updated) {
      await this.prisma.players.update({
        where: { id: playerId },
        data: { market_value: info.breakdown.finalValue },
      });
    }

    return { ...info, updated };
  }

  async revalueWorldPlayers(
    worldId: bigint,
    options: RevalueWorldOptions = {},
  ): Promise<RevalueWorldResult> {
    const mode = options.mode ?? 'PERIODIC';
    const dryRun = Boolean(options.dryRun);
    const throttleMs = options.throttleMs ?? DEFAULT_THROTTLE_MS;
    const lockKey = worldId.toString();

    if (this.activeWorldLocks.has(lockKey)) {
      this.logger.warn(`[revalueWorldPlayers] Skipping concurrent run for world ${lockKey}`);
      return {
        worldId: lockKey,
        mode,
        dryRun,
        scanned: 0,
        updated: 0,
        skippedUnchanged: 0,
        durationMs: 0,
        skippedConcurrent: true,
      };
    }

    const startedAt = Date.now();
    this.activeWorldLocks.add(lockKey);

    try {
      const [seasonCtx, countryRankMap, clubs] = await Promise.all([
        this.loadLatestSeasonContext(worldId),
        this.loadCountryRankMap(worldId),
        this.prisma.clubs.findMany({
          where: { world_id: worldId },
          select: {
            id: true,
            country_id: true,
            competitions: { select: { tier: true, competition_type: true } },
          },
        }),
      ]);

      const clubMap = new Map<string, { countryId: bigint | null; tier: number | null }>();
      for (const c of clubs) {
        clubMap.set(c.id.toString(), {
          countryId: c.country_id ?? null,
          tier: c.competitions?.tier ?? null,
        });
      }

      let lastId: bigint | null = null;
      let scanned = 0;
      let updated = 0;
      let skippedUnchanged = 0;

      while (true) {
        const batch = await this.prisma.players.findMany({
          where: {
            world_id: worldId,
            is_retired: false,
            ...(lastId !== null ? { id: { gt: lastId } } : {}),
          },
          orderBy: { id: 'asc' },
          take: BATCH_SIZE,
          select: {
            id: true,
            ovr: true,
            potential: true,
            age: true,
            market_value: true,
            current_club_id: true,
            player_status: { select: { form: true, is_injured: true } },
            player_positions: {
              select: { is_preferred: true, positions: { select: { code: true } } },
            },
          },
        });

        if (batch.length === 0) break;
        lastId = batch[batch.length - 1].id;
        scanned += batch.length;

        const playerIds = batch.map((p) => p.id);

        const [statsRows, injuryRows, awardsGroups] = await Promise.all([
          seasonCtx.currentSeasonId
            ? this.prisma.player_statistics.findMany({
                where: {
                  player_id: { in: playerIds },
                  season_id: seasonCtx.currentSeasonId,
                  appearances: { gt: 0 },
                },
                select: {
                  player_id: true,
                  appearances: true,
                  goals: true,
                  assists: true,
                  clean_sheets: true,
                  motm: true,
                  average_rating: true,
                  competition_seasons: {
                    select: { competitions: { select: { competition_type: true } } },
                  },
                },
              })
            : Promise.resolve([]),
          this.prisma.injuries.findMany({
            where: {
              player_id: { in: playerIds },
              ...(seasonCtx.recentSeasonIds.length > 0
                ? { start_season_id: { in: seasonCtx.recentSeasonIds } }
                : {}),
            },
            select: { player_id: true, severity: true, days_injured: true },
          }),
          typeof (this.prisma.player_awards as any).groupBy === 'function'
            ? this.prisma.player_awards.groupBy({
                by: ['player_id'],
                where: { player_id: { in: playerIds } },
                _count: { id: true },
              })
            : Promise.resolve([]),
        ]);

        const statsByPlayer = new Map<string, typeof statsRows>();
        for (const s of statsRows) {
          const k = s.player_id.toString();
          const list = statsByPlayer.get(k) || [];
          list.push(s);
          statsByPlayer.set(k, list);
        }

        const injuriesByPlayer = new Map<string, PlayerInjurySummary[]>();
        for (const inj of injuryRows) {
          const k = inj.player_id.toString();
          const list = injuriesByPlayer.get(k) || [];
          list.push({
            severity: String(inj.severity),
            daysInjured: Number(inj.days_injured || 0),
          });
          injuriesByPlayer.set(k, list);
        }

        const awardsByPlayer = new Map<string, number>();
        for (const g of awardsGroups as any[]) {
          awardsByPlayer.set(g.player_id.toString(), Number(g._count?.id || 0));
        }

        const updates: Array<{ id: bigint; value: number }> = [];

        for (const p of batch) {
          const pKey = p.id.toString();
          const posList = p.player_positions || [];
          const primaryPos =
            posList.find((pp) => pp.is_preferred)?.positions?.code ||
            posList[0]?.positions?.code ||
            null;

          const clubMeta = p.current_club_id ? clubMap.get(p.current_club_id.toString()) : null;
          const countryRank = clubMeta?.countryId
            ? countryRankMap.get(clubMeta.countryId.toString()) ?? null
            : null;

          const agg = this.aggregateSeasonStats(statsByPlayer.get(pKey) || []);
          const currentValue = Number(p.market_value || 0);

          const result = calculatePlayerMarketValue(
            {
              ovr: Number(p.ovr || 50),
              potential: Number(p.potential || p.ovr || 50),
              age: Number(p.age || 22),
              primaryPosition: primaryPos,
              currentMarketValue: currentValue,
              isFreeAgent: p.current_club_id == null,
              leagueTier: clubMeta?.tier ?? null,
              countryRank,
              continentalLevel: agg.continentalLevel,
              form: p.player_status?.form ?? 50,
              appearances: agg.appearances,
              goals: agg.goals,
              assists: agg.assists,
              cleanSheets: agg.cleanSheets,
              motm: agg.motm,
              averageRating: agg.averageRating,
              awardsCount: awardsByPlayer.get(pKey) || 0,
              isCurrentlyInjured: Boolean(p.player_status?.is_injured),
              recentInjuries: injuriesByPlayer.get(pKey) || [],
            },
            mode,
          );

          const relDiff =
            currentValue > 0
              ? Math.abs(result.finalValue - currentValue) / currentValue
              : 1;

          if (result.finalValue !== currentValue && relDiff >= MIN_RELATIVE_CHANGE_THRESHOLD) {
            updates.push({ id: p.id, value: result.finalValue });
          } else {
            skippedUnchanged++;
          }
        }

        if (updates.length > 0) {
          updated += updates.length;
          if (!dryRun) {
            await this.bulkUpdateMarketValues(updates);
          }
        }

        if (batch.length < BATCH_SIZE) break;
        if (throttleMs > 0) {
          await this.sleep(throttleMs);
        }
      }

      const durationMs = Date.now() - startedAt;
      this.logger.log(
        `[revalueWorldPlayers] World ${lockKey} (${mode}${dryRun ? ', DRY_RUN' : ''}): ` +
          `scanned=${scanned}, updated=${updated}, skipped=${skippedUnchanged}, duration=${durationMs}ms`,
      );

      return {
        worldId: lockKey,
        mode,
        dryRun,
        scanned,
        updated,
        skippedUnchanged,
        durationMs,
      };
    } finally {
      this.activeWorldLocks.delete(lockKey);
    }
  }

  private async bulkUpdateMarketValues(updates: Array<{ id: bigint; value: number }>) {
    if (updates.length === 0) return;
    if (typeof (this.prisma as any).$executeRaw === 'function') {
      const cases = updates.map((u) => Prisma.sql`WHEN ${u.id} THEN ${u.value}`);
      const ids = updates.map((u) => u.id);
      await this.prisma.$executeRaw(
        Prisma.sql`
          UPDATE players
          SET market_value = CASE id ${Prisma.join(cases, ' ')} END
          WHERE id IN (${Prisma.join(ids)})
        `,
      );
      return;
    }

    // Fallback for lightweight mocks
    for (const u of updates) {
      await this.prisma.players.update({
        where: { id: u.id },
        data: { market_value: u.value },
      });
    }
  }
}
