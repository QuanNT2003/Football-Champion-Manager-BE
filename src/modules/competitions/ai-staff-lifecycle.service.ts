import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma, staff_contracts_role, staff_contracts_squad_type } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { GAME_TIME_ZONE } from '@/common/match-schedule';
import { calculateStaffWageValuation, evaluateStaffWageFromDb } from '@/common/wage-valuation';
import { parseOptionalPositiveBigInt } from '@/common/pipes/parse-bigint.pipe';
import { TransfersService } from '../transfers/transfers.service';
import { ReputationService } from './reputation.service';
import {
  AI_ALL_MANAGED_STAFF_ROLES,
  AI_BASELINE_STAFF_ROLES,
  AI_ELITE_MANAGED_STAFF_ROLES,
  AI_SELLING_CLUB_MANAGED_STAFF_ROLES,
  computeContractEndDate,
  generateAiStaffData,
  getAiRequiredStaffRoles,
  getAiTierConfig,
  normalizeAiClubProfile,
  normalizeClubTier,
  pickStaggeredStaffRenewalSeasons,
  STAFF_RETIREMENT_MIN_AGE,
} from './ai-club-maintenance.rules';
import {
  AI_COACH_MIDSEASON_DAY,
  AI_STAFF_MAINTENANCE_CRON,
  AI_STAFF_MAX_REJECTIONS_BEFORE_FALLBACK,
  AiCoachSackingReason,
  assessIncomingAiStaffPoachOffer,
  buildAiStaffOfferTerms,
  buildExpectedRankMap,
  computeConsecutiveLeagueLosses,
  computeConsecutiveLeagueWinless,
  ELITE_AI_SACK_OUTSIDE_TOP_RANK,
  EmployedStaffPoachCandidate,
  evaluateDailyCrisisSacking,
  evaluateEliteDailySacking,
  evaluateEndOfSeasonSacking,
  evaluateEndOfSeasonSpecialistSackings,
  evaluateMidseasonSacking,
  FreeAgentCoachCandidate,
  isCoachInGracePeriod,
  selectEmployedStaffForPoaching,
  selectFreeAgentCoachForOffer,
  shouldClearOutAssistantWithHeadCoach,
  shouldPromoteYouthCoachToHead,
} from './ai-staff-lifecycle.rules';

const SQL_CHUNK_SIZE = 250;
const CREATE_CONCURRENCY = 16;

export interface AiStaffCoverageSummary {
  vacantClubsChecked: number;
  offersCreatedCount: number;
  skippedPendingOffersCount: number;
  fallbackGeneratedStaffCount: number;
}

export interface AiCoachSackingSummary {
  clubsSackedCount: number;
  promotedYouthCoachesCount: number;
  reasons: Partial<Record<AiCoachSackingReason, number>>;
  excludedStaffByClub: Map<bigint, Set<bigint>>;
  avoidStyleByClub: Map<bigint, string>;
}

export interface DailyAiStaffMaintenanceSummary {
  worldId: string;
  seasonNumber: number | null;
  seasonDay: number | null;
  skipped: boolean;
  midseasonSackedCount: number;
  crisisSackedCount: number;
  promotedYouthCoachesCount: number;
  coverage: AiStaffCoverageSummary;
}

interface SackingTarget {
  clubId: bigint;
  clubTier: 1 | 2 | 3 | 4;
  headContractId: bigint;
  headStaffId: bigint;
  headTacticalStyle: string | null;
  reason: AiCoachSackingReason;
}

@Injectable()
export class AiStaffLifecycleService {
  private readonly logger = new Logger(AiStaffLifecycleService.name);
  private running = false;
  private readonly runningWorlds = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly transfersService?: TransfersService,
    @Optional() private readonly reputationService?: ReputationService,
  ) {}

  private chunkArray<T>(items: T[], size: number): T[][] {
    const chunks: T[][] = [];
    for (let i = 0; i < items.length; i += size) {
      chunks.push(items.slice(i, i + size));
    }
    return chunks;
  }

  private async runWithConcurrency<T>(
    items: T[],
    concurrency: number,
    worker: (item: T) => Promise<void>,
  ): Promise<void> {
    if (!items.length) return;
    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        await worker(items[idx]);
      }
    });
    await Promise.all(workers);
  }

  /**
   * Independent daily cron running at 00:20 UTC (after midnight advanceDay + settleDay).
   * 1. Day 18: Mid-season relegation & severe underperformance sacking for AI clubs.
   * 2. Daily (Days 7..34): Bottom-of-league + >=5 consecutive losses crisis sacking for AI clubs.
   * 3. Daily (Every day): Ensure all unowned AI clubs maintain 5 baseline staff roles via real `staff_offers`
   *    on the free-agent market (with generated fallback if no free agent fits or after repeated rejections).
   */
  @Cron(AI_STAFF_MAINTENANCE_CRON, {
    name: 'daily-ai-staff-maintenance',
    timeZone: GAME_TIME_ZONE,
  })
  async runDailyCron() {
    if (this.running) return;
    this.running = true;
    try {
      const worlds = await this.prisma.seasons.findMany({
        where: { status: 'ACTIVE' },
        select: { world_id: true },
        distinct: ['world_id'],
      });
      for (const { world_id } of worlds) {
        try {
          await this.runDailyMaintenanceForWorld(world_id);
        } catch (error) {
          this.logger.error(`[AiStaffLifecycle] Lỗi bảo trì staff AI thế giới ${world_id}:`, error);
        }
      }
    } catch (error) {
      this.logger.error('[AiStaffLifecycle] Lỗi quét cron hằng ngày:', error);
    } finally {
      this.running = false;
    }
  }

  async runDailyMaintenanceForWorld(
    worldId: bigint,
    options?: { countryId?: string; random?: () => number },
  ): Promise<DailyAiStaffMaintenanceSummary> {
    const worldKey = worldId.toString();
    const emptyCoverage: AiStaffCoverageSummary = {
      vacantClubsChecked: 0,
      offersCreatedCount: 0,
      skippedPendingOffersCount: 0,
      fallbackGeneratedStaffCount: 0,
    };
    if (this.runningWorlds.has(worldKey)) {
      return {
        worldId: worldKey,
        seasonNumber: null,
        seasonDay: null,
        skipped: true,
        midseasonSackedCount: 0,
        crisisSackedCount: 0,
        promotedYouthCoachesCount: 0,
        coverage: emptyCoverage,
      };
    }
    this.runningWorlds.add(worldKey);
    try {
      const random = options?.random ?? Math.random;
      const validatedCountryId = parseOptionalPositiveBigInt(options?.countryId, 'ID quốc gia')?.toString();

      const season = await this.prisma.seasons.findFirst({
        where: { world_id: worldId, status: 'ACTIVE' },
        orderBy: { season_number: 'desc' },
      });
      if (!season) {
        return {
          worldId: worldId.toString(),
          seasonNumber: null,
          seasonDay: null,
          skipped: true,
          midseasonSackedCount: 0,
          crisisSackedCount: 0,
          promotedYouthCoachesCount: 0,
          coverage: emptyCoverage,
        };
      }

      const timeline =
        typeof this.prisma.server_timeline?.findUnique === 'function'
          ? await this.prisma.server_timeline.findUnique({ where: { world_id: worldId } })
          : null;
      if (timeline?.is_paused) {
        return {
          worldId: worldId.toString(),
          seasonNumber: season.season_number,
          seasonDay: timeline.season_day,
          skipped: true,
          midseasonSackedCount: 0,
          crisisSackedCount: 0,
          promotedYouthCoachesCount: 0,
          coverage: emptyCoverage,
        };
      }

      const seasonDay = timeline?.season_day ?? season.current_day ?? 1;
      const seasonDays = season.total_days || 36;
      const referenceDate = timeline?.real_date ? new Date(timeline.real_date) : new Date();

      const excludedStaffByClub = new Map<bigint, Set<bigint>>();
      const avoidStyleByClub = new Map<bigint, string>();
      const alreadySackedClubs = new Set<bigint>();
      let midseasonSackedCount = 0;
      let crisisSackedCount = 0;
      let promotedYouthCoachesCount = 0;

      // 1. Day 18 Mid-Season Checkpoint Sacking (relegation zone & severe underperformance)
      if (seasonDay === AI_COACH_MIDSEASON_DAY) {
        const midRes = await this.processMidseasonCoachSackings(
          worldId,
          {
            id: season.id,
            season_number: season.season_number,
            current_day: seasonDay,
            total_days: seasonDays,
            real_date: referenceDate,
          },
          validatedCountryId,
          random,
        );
        midseasonSackedCount = midRes.clubsSackedCount;
        promotedYouthCoachesCount += midRes.promotedYouthCoachesCount;
        for (const [cid, set] of midRes.excludedStaffByClub.entries()) {
          alreadySackedClubs.add(cid);
          excludedStaffByClub.set(cid, new Set(set));
        }
        for (const [cid, style] of midRes.avoidStyleByClub.entries()) {
          avoidStyleByClub.set(cid, style);
        }
      }

      // 2. Daily Crisis Sacking: bottom of league table + >=5 consecutive league losses
      if (seasonDay >= 7 && seasonDay <= Math.min(34, seasonDays)) {
        const crisisRes = await this.processDailyCrisisCoachSackings(
          worldId,
          {
            id: season.id,
            season_number: season.season_number,
            current_day: seasonDay,
            total_days: seasonDays,
            real_date: referenceDate,
          },
          alreadySackedClubs,
          validatedCountryId,
          random,
        );
        crisisSackedCount = crisisRes.clubsSackedCount;
        promotedYouthCoachesCount += crisisRes.promotedYouthCoachesCount;
        for (const [cid, set] of crisisRes.excludedStaffByClub.entries()) {
          const merged = excludedStaffByClub.get(cid) || new Set<bigint>();
          for (const sid of set) merged.add(sid);
          excludedStaffByClub.set(cid, merged);
        }
        for (const [cid, style] of crisisRes.avoidStyleByClub.entries()) {
          avoidStyleByClub.set(cid, style);
        }
      }

      // 2.5. Evaluate incoming poaching `staff_offers` addressed to unowned AI clubs (NEVER touches user-owned clubs)
      await this.processIncomingAiStaffOffers(worldId, season.season_number);

      // 3. Daily Unified AI Staff Coverage Check (Free Agent first, then poaching employed staff incl. user clubs)
      const coverage = await this.ensureAiClubsStaffCoverage(
        worldId,
        {
          seasonId: season.id,
          seasonNumber: season.season_number,
          seasonDay,
          totalDays: seasonDays,
          referenceDate,
        },
        {
          countryId: validatedCountryId,
          excludedStaffByClub,
          avoidStyleByClub,
          random,
        },
      );

      if (
        midseasonSackedCount > 0 ||
        crisisSackedCount > 0 ||
        coverage.offersCreatedCount > 0 ||
        coverage.fallbackGeneratedStaffCount > 0
      ) {
        this.logger.log(
          `[AiStaffLifecycle] World ${worldId} S${season.season_number} D${seasonDay}: midseasonSacked=${midseasonSackedCount}, crisisSacked=${crisisSackedCount}, promotedYouth=${promotedYouthCoachesCount}, vacantClubs=${coverage.vacantClubsChecked}, staffOffersSent=${coverage.offersCreatedCount}, fallbackGen=${coverage.fallbackGeneratedStaffCount}`,
        );
      }

      return {
        worldId: worldId.toString(),
        seasonNumber: season.season_number,
        seasonDay,
        skipped: false,
        midseasonSackedCount,
        crisisSackedCount,
        promotedYouthCoachesCount,
        coverage,
      };
    } finally {
      this.runningWorlds.delete(worldKey);
    }
  }

  /**
   * Mid-season (Day 18) relegation & underperformance coach sacking for unowned AI clubs.
   */
  async processMidseasonCoachSackings(
    worldId: bigint,
    season: { id: bigint; season_number: number; current_day: number; total_days: number; real_date: Date },
    countryId?: string,
    random: () => number = Math.random,
  ): Promise<AiCoachSackingSummary> {
    if (typeof this.prisma.competition_seasons?.findMany !== 'function') {
      return this.emptySackingSummary();
    }

    const compSeasons = await this.prisma.competition_seasons.findMany({
      where: {
        season_id: season.id,
        competitions: { scope: 'DOMESTIC', competition_type: 'DOMESTIC_LEAGUE', tier: { in: [1, 2, 3, 4] } },
        ...(countryId ? { country_id: BigInt(countryId) } : {}),
      },
      include: {
        competitions: { select: { tier: true } },
        competition_stages: {
          include: {
            stage_groups: {
              include: {
                stage_standings: {
                  include: {
                    clubs: { select: { id: true, world_id: true, owner_user_id: true, reputation: true } },
                  },
                  orderBy: [{ points: 'desc' }, { goal_difference: 'desc' }, { goals_for: 'desc' }],
                },
              },
            },
            stage_standings: {
              include: {
                clubs: { select: { id: true, world_id: true, owner_user_id: true, reputation: true } },
              },
              orderBy: [{ points: 'desc' }, { goal_difference: 'desc' }, { goals_for: 'desc' }],
            },
          },
        },
      },
    });

    return this.evaluateCheckpointSackingsFromCompSeasons(
      worldId,
      season,
      compSeasons,
      'MIDSEASON',
      random,
    );
  }

  /**
   * End-of-season (Season Transition / Day 36) relegation & underperformance coach sacking for unowned AI clubs.
   */
  async processEndOfSeasonCoachSackings(
    worldId: bigint,
    completedSeason: { id: bigint; season_number: number; total_days?: number | null; end_date?: Date | null },
    domesticCompSeasons: any[],
    random: () => number = Math.random,
  ): Promise<AiCoachSackingSummary> {
    const seasonDays = completedSeason.total_days || 36;
    const refDate = completedSeason.end_date ? new Date(completedSeason.end_date) : new Date();
    return this.evaluateCheckpointSackingsFromCompSeasons(
      worldId,
      {
        id: completedSeason.id,
        season_number: completedSeason.season_number,
        current_day: seasonDays,
        total_days: seasonDays,
        real_date: refDate,
      },
      domesticCompSeasons,
      'END_OF_SEASON',
      random,
    );
  }

  private async evaluateCheckpointSackingsFromCompSeasons(
    worldId: bigint,
    season: { id: bigint; season_number: number; current_day: number; total_days: number; real_date: Date },
    compSeasons: any[],
    mode: 'MIDSEASON' | 'END_OF_SEASON',
    random: () => number,
  ): Promise<AiCoachSackingSummary> {
    const candidateEntries: Array<{
      clubId: bigint;
      tier: 1 | 2 | 3 | 4;
      position: number;
      teamCount: number;
      expectedRank: number;
      played: number;
      points: number;
    }> = [];

    for (const cs of compSeasons || []) {
      const tier = normalizeClubTier(cs.competitions?.tier);
      const stage = cs.competition_stages?.[0];
      if (!stage) continue;

      const groupTables: any[][] =
        stage.stage_groups && stage.stage_groups.length > 0
          ? stage.stage_groups.map((g: any) => g.stage_standings || []).filter((rows: any[]) => rows.length > 0)
          : stage.stage_standings?.length > 0
            ? [stage.stage_standings]
            : [];

      for (const rows of groupTables) {
        const teamCount = rows.length;
        if (teamCount < 4) continue;
        const expectedMap = buildExpectedRankMap(
          rows
            .filter((r: any) => r.club_id)
            .map((r: any) => ({
              clubId: r.club_id,
              reputation: Number(r.clubs?.reputation ?? 1000),
            })),
        );

        for (let idx = 0; idx < rows.length; idx++) {
          const row = rows[idx];
          if (!row.club_id || !row.clubs) continue;
          // Strictly AI/unowned clubs belonging to this world
          if (row.clubs.owner_user_id !== null && row.clubs.owner_user_id !== undefined) continue;
          if (row.clubs.world_id != null && row.clubs.world_id !== worldId) continue;

          const position = idx + 1;
          const expectedRank = expectedMap.get(row.club_id) ?? position;
          // Quick pre-filter so we only query HEAD_COACH for clubs in relegation or deep underperformance
          const inRelegation = position >= Math.max(1, teamCount - 1);
          const deepUnderperform = expectedRank <= 4 && position >= 9;
          if (!inRelegation && !deepUnderperform) continue;

          candidateEntries.push({
            clubId: row.club_id,
            tier,
            position,
            teamCount,
            expectedRank,
            played: Number(row.played || 0),
            points: Number(row.points || 0),
          });
        }
      }
    }

    if (candidateEntries.length === 0 || typeof this.prisma.staff_contracts?.findMany !== 'function') {
      return this.emptySackingSummary();
    }

    const headByClub = await this.loadActiveHeadCoaches(candidateEntries.map((c) => c.clubId));
    const targets: SackingTarget[] = [];

    for (const entry of candidateEntries) {
      const head = headByClub.get(entry.clubId);
      if (!head) continue;

      const evalInput = {
        position: entry.position,
        teamCount: entry.teamCount,
        expectedRank: entry.expectedRank,
        played: entry.played,
        points: entry.points,
        tenure: {
          startSeasonNumber: Number(head.start_season_id || 1),
          startSeasonDay: head.start_season_day ?? 1,
          currentSeasonNumber: season.season_number,
          currentSeasonDay: season.current_day,
          seasonDays: season.total_days,
        },
      };

      const verdict =
        mode === 'MIDSEASON'
          ? evaluateMidseasonSacking(evalInput, random)
          : evaluateEndOfSeasonSacking(evalInput, random);

      if (verdict.sack && verdict.reason) {
        targets.push({
          clubId: entry.clubId,
          clubTier: entry.tier,
          headContractId: head.id,
          headStaffId: head.staff_id,
          headTacticalStyle: head.staff?.tactical_style ?? null,
          reason: verdict.reason,
        });
      }
    }

    return this.executeCoachSackings(targets, season, random);
  }

  /**
   * Daily crisis check: unowned clubs sitting in the bottom relegation spots of their league
   * (`position >= teamCount - 1`) AND losing `>= 5` consecutive league matches under their current HEAD_COACH.
   */
  async processDailyCrisisCoachSackings(
    worldId: bigint,
    season: { id: bigint; season_number: number; current_day: number; total_days: number; real_date: Date },
    skipClubIds: ReadonlySet<bigint> = new Set(),
    countryId?: string,
    random: () => number = Math.random,
  ): Promise<AiCoachSackingSummary> {
    if (
      typeof this.prisma.stage_standings?.findMany !== 'function' ||
      typeof this.prisma.matches?.findMany !== 'function' ||
      typeof this.prisma.staff_contracts?.findMany !== 'function'
    ) {
      return this.emptySackingSummary();
    }

    // Dynamically compute each league group's actual team count so bottom-2 logic works for any table size
    const groupTeamCountMap = new Map<string, number>();
    let minBottomPosition = 15;
    if (typeof (this.prisma.stage_standings as any)?.groupBy === 'function') {
      const groupCounts = await (this.prisma.stage_standings as any).groupBy({
        by: ['stage_id', 'group_id'],
        where: {
          club_id: { not: null },
          competition_stages: {
            competition_seasons: {
              season_id: season.id,
              competitions: {
                scope: 'DOMESTIC',
                competition_type: 'DOMESTIC_LEAGUE',
                tier: { in: [1, 2, 3, 4] },
              },
              ...(countryId ? { country_id: BigInt(countryId) } : {}),
            },
          },
        },
        _count: { _all: true },
      });
      if (Array.isArray(groupCounts) && groupCounts.length > 0) {
        let computedMinBottom = Infinity;
        for (const row of groupCounts) {
          const count = Number(row?._count?._all ?? 0);
          if (count < 4) continue;
          const key = `${row.stage_id?.toString() ?? '0'}:${row.group_id?.toString() ?? '0'}`;
          groupTeamCountMap.set(key, count);
          computedMinBottom = Math.min(computedMinBottom, Math.max(1, count - 1));
        }
        if (Number.isFinite(computedMinBottom)) {
          minBottomPosition = computedMinBottom;
        }
      }
    }

    // Fast filter: standard AI clubs in bottom relegation places OR ELITE AI clubs outside Top 10 (played >= 5)
    const bottomRows = await this.prisma.stage_standings.findMany({
      where: {
        played: { gte: 5 },
        position: { gte: Math.min(minBottomPosition, ELITE_AI_SACK_OUTSIDE_TOP_RANK + 1) },
        club_id: { not: null },
        OR: [
          { position: { gte: minBottomPosition } },
          {
            position: { gt: ELITE_AI_SACK_OUTSIDE_TOP_RANK },
            clubs: { ai_profile: 'ELITE' },
          },
        ],
        clubs: {
          world_id: worldId,
          owner_user_id: null,
          ...(countryId ? { country_id: BigInt(countryId) } : {}),
        },
        competition_stages: {
          competition_seasons: {
            season_id: season.id,
            competitions: {
              scope: 'DOMESTIC',
              competition_type: 'DOMESTIC_LEAGUE',
              tier: { in: [1, 2, 3, 4] },
            },
          },
        },
      },
      select: {
        club_id: true,
        position: true,
        stage_id: true,
        group_id: true,
        clubs: {
          select: {
            id: true,
            ai_profile: true,
            competitions: { select: { tier: true } },
          },
        },
        competition_stages: {
          select: {
            competition_seasons: {
              select: {
                id: true,
                competitions: { select: { tier: true, total_teams: true } },
              },
            },
          },
        },
      },
    });

    const filteredBottom = bottomRows.filter((r) => r.club_id && !skipClubIds.has(r.club_id));
    if (filteredBottom.length === 0) return this.emptySackingSummary();

    const candidateClubIds = Array.from(new Set(filteredBottom.map((r) => r.club_id!)));
    const headByClub = await this.loadActiveHeadCoaches(candidateClubIds);

    // Pre-filter out clubs whose coach is still in grace period before loading matches
    const eligibleEntries = filteredBottom.filter((r) => {
      const head = headByClub.get(r.club_id!);
      if (!head) return false;
      return !isCoachInGracePeriod({
        startSeasonNumber: Number(head.start_season_id || 1),
        startSeasonDay: head.start_season_day ?? 1,
        currentSeasonNumber: season.season_number,
        currentSeasonDay: season.current_day,
        seasonDays: season.total_days,
      });
    });

    if (eligibleEntries.length === 0) return this.emptySackingSummary();

    const eligibleClubIds = Array.from(new Set(eligibleEntries.map((r) => r.club_id!)));
    const compSeasonIdByClub = new Map<bigint, bigint>();
    for (const r of eligibleEntries) {
      const csId = r.competition_stages?.competition_seasons?.id;
      if (csId && r.club_id) compSeasonIdByClub.set(r.club_id, csId);
    }

    // Batch-load finished league matches in the current season for eligible bottom clubs
    const matchesByClub = new Map<bigint, Array<{
      seasonDay: number;
      homeClubId: bigint;
      awayClubId: bigint;
      homeScore: number;
      awayScore: number;
      id: bigint;
    }>>();

    for (const clubChunk of this.chunkArray(eligibleClubIds, SQL_CHUNK_SIZE)) {
      const finished = await this.prisma.matches.findMany({
        where: {
          season_id: season.id,
          status: { in: ['FINISHED', 'COMPLETED'] },
          home_score: { not: null },
          away_score: { not: null },
          competition_seasons: {
            competitions: { competition_type: 'DOMESTIC_LEAGUE' },
          },
          OR: [
            { home_club_id: { in: clubChunk } },
            { away_club_id: { in: clubChunk } },
          ],
        },
        select: {
          id: true,
          competition_season_id: true,
          season_day: true,
          home_club_id: true,
          away_club_id: true,
          home_score: true,
          away_score: true,
        },
        orderBy: [{ season_day: 'desc' }, { id: 'desc' }],
      });

      const chunkSet = new Set(clubChunk);
      for (const m of finished) {
        if (!m.home_club_id || !m.away_club_id || m.home_score == null || m.away_score == null) continue;
        const outcome = {
          id: m.id,
          seasonDay: m.season_day,
          homeClubId: m.home_club_id,
          awayClubId: m.away_club_id,
          homeScore: m.home_score,
          awayScore: m.away_score,
        };
        if (chunkSet.has(m.home_club_id)) {
          const expectedCs = compSeasonIdByClub.get(m.home_club_id);
          if (!expectedCs || !m.competition_season_id || m.competition_season_id === expectedCs) {
            const list = matchesByClub.get(m.home_club_id) || [];
            list.push(outcome);
            matchesByClub.set(m.home_club_id, list);
          }
        }
        if (chunkSet.has(m.away_club_id)) {
          const expectedCs = compSeasonIdByClub.get(m.away_club_id);
          if (!expectedCs || !m.competition_season_id || m.competition_season_id === expectedCs) {
            const list = matchesByClub.get(m.away_club_id) || [];
            list.push(outcome);
            matchesByClub.set(m.away_club_id, list);
          }
        }
      }
    }

    const targets: SackingTarget[] = [];
    const seenClub = new Set<bigint>();
    for (const r of eligibleEntries) {
      const clubId = r.club_id!;
      if (seenClub.has(clubId)) continue;
      seenClub.add(clubId);

      const head = headByClub.get(clubId);
      if (!head) continue;

      const clubMatches = (matchesByClub.get(clubId) || []).sort(
        (a, b) => b.seasonDay - a.seasonDay || (b.id > a.id ? 1 : b.id < a.id ? -1 : 0),
      );
      const aiProfile = normalizeAiClubProfile((r.clubs as any)?.ai_profile);
      const tenure = {
        startSeasonNumber: Number(head.start_season_id || 1),
        startSeasonDay: head.start_season_day ?? 1,
        currentSeasonNumber: season.season_number,
        currentSeasonDay: season.current_day,
        seasonDays: season.total_days,
      };

      const tier = normalizeClubTier(
        r.clubs?.competitions?.tier ?? r.competition_stages?.competition_seasons?.competitions?.tier,
      );
      const groupKey = `${r.stage_id?.toString() ?? '0'}:${r.group_id?.toString() ?? '0'}`;
      const configuredTotalTeams = Number(r.competition_stages?.competition_seasons?.competitions?.total_teams || 0);
      const teamCount =
        groupTeamCountMap.get(groupKey) ??
        (r.group_id == null && configuredTotalTeams >= 4 && configuredTotalTeams <= 24 ? configuredTotalTeams : 16);

      const verdict =
        aiProfile === 'ELITE'
          ? evaluateEliteDailySacking({
              position: r.position,
              consecutiveWinless: computeConsecutiveLeagueWinless(
                clubMatches,
                clubId,
                season.season_number,
                Number(head.start_season_id || 1),
                head.start_season_day ?? 1,
              ),
              tenure,
            })
          : evaluateDailyCrisisSacking({
              position: r.position,
              teamCount,
              consecutiveLosses: computeConsecutiveLeagueLosses(
                clubMatches,
                clubId,
                season.season_number,
                Number(head.start_season_id || 1),
                head.start_season_day ?? 1,
              ),
              tenure,
            });

      if (verdict.sack && verdict.reason) {
        targets.push({
          clubId,
          clubTier: tier,
          headContractId: head.id,
          headStaffId: head.staff_id,
          headTacticalStyle: head.staff?.tactical_style ?? null,
          reason: verdict.reason,
        });
      }
    }

    return this.executeCoachSackings(targets, season, random);
  }

  private async loadActiveHeadCoaches(clubIds: bigint[]) {
    const map = new Map<
      bigint,
      {
        id: bigint;
        club_id: bigint;
        staff_id: bigint;
        start_season_id: bigint;
        start_season_day: number;
        staff: { tactical_style: string | null } | null;
      }
    >();
    for (const chunk of this.chunkArray(Array.from(new Set(clubIds)), SQL_CHUNK_SIZE)) {
      const rows = await this.prisma.staff_contracts.findMany({
        where: {
          club_id: { in: chunk },
          role: 'HEAD_COACH',
          status: 'ACTIVE',
          staff: { id: { gt: 0n } },
        },
        select: {
          id: true,
          club_id: true,
          staff_id: true,
          start_season_id: true,
          start_season_day: true,
          staff: { select: { tactical_style: true } },
        },
      });
      for (const row of rows) {
        if (!map.has(row.club_id)) map.set(row.club_id, row);
      }
    }
    return map;
  }

  private emptySackingSummary(): AiCoachSackingSummary {
    return {
      clubsSackedCount: 0,
      promotedYouthCoachesCount: 0,
      reasons: {},
      excludedStaffByClub: new Map(),
      avoidStyleByClub: new Map(),
    };
  }

  /**
   * Clears stale `club_tactics` for the given clubs & squad type WITHOUT triggering
   * `fk_match_lineups_club_tactic_id` ON DELETE CASCADE (which would destroy historical
   * `match_lineups` and `match_players`). Always detaches `match_lineups.club_tactic_id = null` first.
   */
  private async clearClubTacticsSafely(
    clubIds: bigint[],
    squadType: 'FIRST_TEAM' | 'YOUTH_U21',
  ): Promise<void> {
    if (!clubIds.length || typeof this.prisma.club_tactics?.deleteMany !== 'function') return;
    const uniqueClubIds = Array.from(new Set(clubIds));
    for (const chunk of this.chunkArray(uniqueClubIds, SQL_CHUNK_SIZE)) {
      try {
        if (typeof this.prisma.club_tactics?.findMany === 'function') {
          const tactics = await this.prisma.club_tactics.findMany({
            where: { club_id: { in: chunk }, squad_type: squadType },
            select: { id: true },
          });
          const tacticIds = tactics.map((t) => t.id);
          if (tacticIds.length === 0) continue;
          if (typeof this.prisma.match_lineups?.updateMany === 'function') {
            await this.prisma.match_lineups.updateMany({
              where: { club_tactic_id: { in: tacticIds } },
              data: { club_tactic_id: null },
            });
          }
          await this.prisma.club_tactics.deleteMany({
            where: { id: { in: tacticIds } },
          });
        } else {
          if (typeof this.prisma.match_lineups?.updateMany === 'function') {
            await this.prisma.match_lineups.updateMany({
              where: { club_id: { in: chunk }, club_tactic_id: { not: null } },
              data: { club_tactic_id: null },
            });
          }
          await this.prisma.club_tactics.deleteMany({
            where: { club_id: { in: chunk }, squad_type: squadType },
          });
        }
      } catch (err) {
        this.logger.warn('[AiStaffLifecycle] Lỗi reset club_tactics an toàn:', err);
      }
    }
  }

  /**
   * Executes coach sackings:
   * 1. Terminates the failing HEAD_COACH contract (pushing them into the Free Agent market).
   * 2. Detaches historical `match_lineups` and clears stale `FIRST_TEAM` `club_tactics` so the incoming coach applies their own formation & style.
   * 3. Optionally promotes the club's own `HEAD_COACH_YOUTH` internally (vacating `HEAD_COACH_YOUTH` for market fill).
   */
  private async executeCoachSackings(
    targets: SackingTarget[],
    season: { season_number: number; current_day: number; total_days: number; real_date: Date },
    random: () => number,
  ): Promise<AiCoachSackingSummary> {
    const summary = this.emptySackingSummary();
    if (targets.length === 0) return summary;

    const now = season.real_date || new Date();
    const sackedContractIds = targets.map((t) => t.headContractId);
    const sackedClubIds = targets.map((t) => t.clubId);

    // 1. Terminate sacked HEAD_COACH contracts
    for (const chunk of this.chunkArray(sackedContractIds, SQL_CHUNK_SIZE)) {
      await this.prisma.staff_contracts.updateMany({
        where: { id: { in: chunk }, status: 'ACTIVE' },
        data: {
          status: 'TERMINATED',
          end_date: now,
          departure_season_number: season.season_number,
          departure_season_day: season.current_day,
        },
      });
    }

    const sackedReputationItems: Array<{ staffId: bigint; role: string }> = targets.map((t) => ({
      staffId: t.headStaffId,
      role: 'HEAD_COACH',
    }));

    // 1.5. Backroom Clearout: 65% chance the club's active ASSISTANT_COACH departs alongside the sacked HEAD_COACH
    if (typeof this.prisma.staff_contracts?.findMany === 'function') {
      const assistantContracts = await this.prisma.staff_contracts.findMany({
        where: { club_id: { in: sackedClubIds }, role: 'ASSISTANT_COACH', status: 'ACTIVE' },
        select: { id: true, club_id: true, staff_id: true },
      });
      const clearoutIds: bigint[] = [];
      for (const ac of assistantContracts) {
        if (shouldClearOutAssistantWithHeadCoach(random)) {
          clearoutIds.push(ac.id);
          sackedReputationItems.push({ staffId: ac.staff_id, role: 'ASSISTANT_COACH' });
        }
      }
      for (const chunk of this.chunkArray(clearoutIds, SQL_CHUNK_SIZE)) {
        await this.prisma.staff_contracts.updateMany({
          where: { id: { in: chunk }, status: 'ACTIVE' },
          data: {
            status: 'TERMINATED',
            end_date: now,
            departure_season_number: season.season_number,
            departure_season_day: season.current_day,
          },
        });
      }
    }

    if (this.reputationService && sackedReputationItems.length > 0) {
      try {
        await this.reputationService.applyStaffSackedPenalty(sackedReputationItems);
      } catch (repErr) {
        this.logger.warn('[executeCoachSackings] Không thể trừ reputation cho HLV bị sa thải:', repErr);
      }
    }

    // 2. Safely clear stale FIRST_TEAM club_tactics without cascading historical match_lineups
    await this.clearClubTacticsSafely(sackedClubIds, 'FIRST_TEAM');

    // 3. Load active HEAD_COACH_YOUTH candidates for potential internal promotion
    const youthHeadByClub = new Map<
      bigint,
      {
        id: bigint;
        staff_id: bigint;
        salary_currency_id: bigint;
        staff: {
          age: number;
          ovr: number;
          potential: number;
          reputation: number;
          coaching_license: string | null;
        };
      }
    >();

    for (const chunk of this.chunkArray(sackedClubIds, SQL_CHUNK_SIZE)) {
      const youthRows = await this.prisma.staff_contracts.findMany({
        where: {
          club_id: { in: chunk },
          role: 'HEAD_COACH_YOUTH',
          status: 'ACTIVE',
          staff: { id: { gt: 0n } },
        },
        select: {
          id: true,
          club_id: true,
          staff_id: true,
          salary_currency_id: true,
          staff: {
            select: {
              age: true,
              ovr: true,
              potential: true,
              reputation: true,
              coaching_license: true,
            },
          },
        },
      });
      for (const row of youthRows) {
        if (row.staff && !youthHeadByClub.has(row.club_id)) {
          youthHeadByClub.set(row.club_id, {
            id: row.id,
            staff_id: row.staff_id,
            salary_currency_id: row.salary_currency_id,
            staff: row.staff,
          });
        }
      }
    }

    const youthContractsToTerminate: bigint[] = [];
    const promotedHeadContractsToCreate: Prisma.staff_contractsCreateManyInput[] = [];
    const promotedClubIds: bigint[] = [];
    const isEndOfSeason = season.current_day >= season.total_days;

    for (const target of targets) {
      summary.clubsSackedCount++;
      summary.reasons[target.reason] = (summary.reasons[target.reason] || 0) + 1;

      const exSet = summary.excludedStaffByClub.get(target.clubId) || new Set<bigint>();
      exSet.add(target.headStaffId);
      summary.excludedStaffByClub.set(target.clubId, exSet);
      if (target.headTacticalStyle) {
        summary.avoidStyleByClub.set(target.clubId, target.headTacticalStyle);
      }

      const youthCoach = youthHeadByClub.get(target.clubId);
      if (youthCoach && shouldPromoteYouthCoachToHead(youthCoach.staff, target.clubTier, random)) {
        const years = pickStaggeredStaffRenewalSeasons(youthCoach.staff.age, random);
        const wage = calculateStaffWageValuation({
          ovr: youthCoach.staff.ovr,
          potential: youthCoach.staff.potential,
          age: youthCoach.staff.age,
          reputation: youthCoach.staff.reputation,
          staffType: 'COACH',
          roleOffered: 'HEAD_COACH',
          coachingLicense: youthCoach.staff.coaching_license,
          isFreeAgent: false,
          isRenewal: true,
          previousTier: target.clubTier,
        });
        // On Day 36 (End-of-Season), `years = 1` must cover the full upcoming season (`season_number + 1`)
        // so Step 4 (`processContractsAndRetirements`) never expires a brand-new promoted coach!
        const endSeasonNumber = isEndOfSeason
          ? season.season_number + years
          : season.season_number + years - 1;
        youthContractsToTerminate.push(youthCoach.id);
        promotedClubIds.push(target.clubId);
        promotedHeadContractsToCreate.push({
          staff_id: youthCoach.staff_id,
          club_id: target.clubId,
          role: 'HEAD_COACH',
          squad_type: 'FIRST_TEAM',
          start_season_id: BigInt(season.season_number),
          start_season_day: season.current_day,
          end_season_id: BigInt(endSeasonNumber),
          end_season_day: season.total_days,
          start_date: now,
          end_date: computeContractEndDate(now, years, season.total_days),
          salary: wage.recommendedWage,
          salary_currency_id: youthCoach.salary_currency_id,
          status: 'ACTIVE',
        });
        summary.promotedYouthCoachesCount++;
      }
    }

    if (youthContractsToTerminate.length > 0) {
      for (const chunk of this.chunkArray(youthContractsToTerminate, SQL_CHUNK_SIZE)) {
        await this.prisma.staff_contracts.updateMany({
          where: { id: { in: chunk }, status: 'ACTIVE' },
          data: {
            status: 'TERMINATED',
            end_date: now,
            departure_season_number: season.season_number,
            departure_season_day: season.current_day,
          },
        });
      }
      if (typeof this.prisma.staff_contracts?.createMany === 'function') {
        for (const chunk of this.chunkArray(promotedHeadContractsToCreate, SQL_CHUNK_SIZE)) {
          await this.prisma.staff_contracts.createMany({ data: chunk });
        }
      }
      // Cancel any stale PENDING HEAD_COACH offers so midnight settleDay cannot overwrite the newly promoted coach
      if (promotedClubIds.length > 0 && typeof this.prisma.staff_offers?.updateMany === 'function') {
        for (const chunk of this.chunkArray(promotedClubIds, SQL_CHUNK_SIZE)) {
          await this.prisma.staff_offers.updateMany({
            where: { club_id: { in: chunk }, role_offered: 'HEAD_COACH', status: 'PENDING' },
            data: { status: 'CANCELLED', updated_at: now },
          });
        }
      }
    }

    return summary;
  }

  /**
   * Unified Daily AI Staff Coverage Check (Option 2):
   * - Scans all unowned AI clubs missing any required role
   *   (Tier 1–2: 7 baseline + SCOUT = 8 roles; Tier 3–4: 7 baseline roles).
   * - Sends real `PENDING` `staff_offers` to matching Free Agent staff (`COACH`/`PHYSIO`/`SCOUT`)
   *   so AI clubs compete fairly with human managers at the next daily `FreeAgentTransfersService.settleDay`.
   * - Skips roles that already have a `PENDING` offer.
   * - Falls back to generating & signing a fresh replacement ONLY when the free-agent pool has
   *   no suitable candidate OR after >= 2 rejected market attempts for the same vacant role.
   */
  async ensureAiClubsStaffCoverage(
    worldId: bigint,
    context: {
      seasonId?: bigint;
      seasonNumber: number;
      seasonDay: number;
      totalDays: number;
      referenceDate: Date;
    },
    options?: {
      countryId?: string;
      excludedStaffByClub?: ReadonlyMap<bigint, ReadonlySet<bigint>>;
      avoidStyleByClub?: ReadonlyMap<bigint, string>;
      random?: () => number;
    },
  ): Promise<AiStaffCoverageSummary> {
    const summary: AiStaffCoverageSummary = {
      vacantClubsChecked: 0,
      offersCreatedCount: 0,
      skippedPendingOffersCount: 0,
      fallbackGeneratedStaffCount: 0,
    };
    const random = options?.random ?? Math.random;

    if (
      typeof this.prisma.clubs?.findMany !== 'function' ||
      typeof this.prisma.staff_contracts?.findMany !== 'function'
    ) {
      return summary;
    }

    const countryFilterId = parseOptionalPositiveBigInt(options?.countryId, 'ID quốc gia') ?? null;
    const eliteManagedRoleNames = AI_ELITE_MANAGED_STAFF_ROLES.map((r) => r.role);
    const sellingManagedRoleNames = AI_SELLING_CLUB_MANAGED_STAFF_ROLES.map((r) => r.role);
    const allManagedRoleNames = AI_ALL_MANAGED_STAFF_ROLES.map((r) => r.role);
    const baselineRoleNames = AI_BASELINE_STAFF_ROLES.map((r) => r.role);

    // 1. Fast discovery of ONLY unowned clubs missing at least 1 required role
    //    (ELITE: 12 roles; SELLING_CLUB: 10 roles; STANDARD Tier 1-2: 8 roles; Tier 3-4: 7 roles)
    let vacantClubIds: bigint[] = [];
    if (typeof (this.prisma as any).$queryRaw === 'function') {
      const eliteRoleListSql = Prisma.join(eliteManagedRoleNames.map((r) => Prisma.sql`${r}`));
      const sellingRoleListSql = Prisma.join(sellingManagedRoleNames.map((r) => Prisma.sql`${r}`));
      const allRoleListSql = Prisma.join(allManagedRoleNames.map((r) => Prisma.sql`${r}`));
      const baselineRoleListSql = Prisma.join(baselineRoleNames.map((r) => Prisma.sql`${r}`));
      const countryClause = countryFilterId
        ? Prisma.sql`AND c.country_id = ${countryFilterId}`
        : Prisma.empty;
      const rows = await this.prisma.$queryRaw<Array<{ id: bigint }>>(Prisma.sql`
        SELECT c.id
        FROM clubs c
        LEFT JOIN competitions comp ON comp.id = c.current_competition_id
        LEFT JOIN staff_contracts sc
          ON sc.club_id = c.id
          AND sc.status = 'ACTIVE'
          AND sc.role IN (${eliteRoleListSql})
        WHERE c.world_id = ${worldId}
          AND c.owner_user_id IS NULL
          ${countryClause}
        GROUP BY c.id, comp.tier, c.ai_profile
        HAVING (
          CASE
            WHEN c.ai_profile = 'ELITE' THEN COUNT(DISTINCT sc.role) < ${eliteManagedRoleNames.length}
            WHEN c.ai_profile = 'SELLING_CLUB' THEN COUNT(DISTINCT CASE WHEN sc.role IN (${sellingRoleListSql}) THEN sc.role ELSE NULL END) < ${sellingManagedRoleNames.length}
            WHEN comp.tier IN (1, 2) THEN COUNT(DISTINCT CASE WHEN sc.role IN (${allRoleListSql}) THEN sc.role ELSE NULL END) < ${allManagedRoleNames.length}
            ELSE COUNT(DISTINCT CASE WHEN sc.role IN (${baselineRoleListSql}) THEN sc.role ELSE NULL END) < ${baselineRoleNames.length}
          END
        )
      `);
      vacantClubIds = rows.map((r) => BigInt(r.id));
    } else {
      const unownedClubs = await this.prisma.clubs.findMany({
        where: {
          world_id: worldId,
          owner_user_id: null,
          ...(countryFilterId ? { country_id: countryFilterId } : {}),
        },
        select: { id: true, ai_profile: true, competitions: { select: { tier: true } } },
      });
      const allIds = unownedClubs.map((c) => c.id);
      if (allIds.length > 0) {
        const activeContracts = await this.prisma.staff_contracts.findMany({
          where: {
            club_id: { in: allIds },
            status: 'ACTIVE',
            role: { in: eliteManagedRoleNames },
          },
          select: { club_id: true, role: true },
        });
        const rolesByClub = new Map<bigint, Set<staff_contracts_role>>();
        for (const sc of activeContracts) {
          const set = rolesByClub.get(sc.club_id) || new Set<staff_contracts_role>();
          set.add(sc.role);
          rolesByClub.set(sc.club_id, set);
        }
        vacantClubIds = unownedClubs
          .filter((club) => {
            const required = getAiRequiredStaffRoles(club.competitions?.tier, (club as any).ai_profile);
            const active = rolesByClub.get(club.id) || new Set<staff_contracts_role>();
            return required.some((spec) => !active.has(spec.role));
          })
          .map((c) => c.id);
      }
    }

    if (vacantClubIds.length === 0) return summary;
    summary.vacantClubsChecked = vacantClubIds.length;

    // 2. Preload clubs metadata (chunked for large worlds), per-type free agent staff pools (prevents COACH starving PHYSIO/SCOUT), formations, currency
    const staffPoolSelect = {
      id: true,
      age: true,
      ovr: true,
      potential: true,
      reputation: true,
      nationality_id: true,
      staff_type: true,
      coaching_license: true,
      tactical_style: true,
      staff_attributes: {
        select: {
          tactical: true,
          man_management: true,
          motivating: true,
          fitness: true,
          gk_stopping: true,
          sports_science: true,
          youth_dev: true,
          judge_ability: true,
          judge_potential: true,
          scout_network: true,
          tac_knowledge: true,
          physiotherapy: true,
          injury_prevent: true,
          rehabilitation: true,
          technical: true,
          discipline: true,
        },
      },
    } as const;
    const loadFreeStaffByType = (staffType: 'COACH' | 'PHYSIO' | 'SCOUT' | 'DIRECTOR', take: number) =>
      typeof this.prisma.staff?.findMany === 'function'
        ? this.prisma.staff.findMany({
            where: {
              world_id: worldId,
              is_retired: false,
              staff_type: staffType,
              age: { lt: STAFF_RETIREMENT_MIN_AGE },
              staff_contracts: { none: { status: { in: ['ACTIVE', 'RETIRED'] } } },
            },
            select: staffPoolSelect,
            orderBy: [{ ovr: 'desc' }, { id: 'asc' }],
            take,
          })
        : Promise.resolve([]);

    const [currency, formations, freeCoachRows, freePhysioRows, freeScoutRows, freeDirectorRows] = await Promise.all([
      typeof this.prisma.currencies?.findFirst === 'function'
        ? this.prisma.currencies.findFirst({ where: { code: 'CASH', is_active: true }, orderBy: { id: 'asc' } })
        : Promise.resolve(null),
      typeof this.prisma.formations?.findMany === 'function'
        ? this.prisma.formations.findMany({ select: { id: true }, orderBy: { id: 'asc' } })
        : Promise.resolve([]),
      loadFreeStaffByType('COACH', 10000),
      loadFreeStaffByType('PHYSIO', 3000),
      loadFreeStaffByType('SCOUT', 3000),
      loadFreeStaffByType('DIRECTOR', 3000),
    ]);
    const seenFreeStaffIds = new Set<bigint>();
    const rawFreeCoaches = [...freeCoachRows, ...freePhysioRows, ...freeScoutRows, ...freeDirectorRows].filter((s: any) => {
      if (seenFreeStaffIds.has(s.id)) return false;
      seenFreeStaffIds.add(s.id);
      return true;
    });

    const vacantClubs: Array<{
      id: bigint;
      name?: string;
      country_id: bigint;
      reputation?: number;
      ai_profile?: string | null;
      competitions: { tier: number | null } | null;
      financial_accounts?: Array<{ balance_cash: any }>;
    }> = [];
    for (const chunk of this.chunkArray(vacantClubIds, SQL_CHUNK_SIZE)) {
      const rows = await this.prisma.clubs.findMany({
        where: { id: { in: chunk } },
        select: {
          id: true,
          name: true,
          country_id: true,
          reputation: true,
          ai_profile: true,
          competitions: { select: { tier: true } },
          financial_accounts: { select: { balance_cash: true }, orderBy: { id: 'asc' }, take: 1 },
        },
      });
      vacantClubs.push(...rows);
    }

    // Load employed staff poaching pool (other clubs in the same world — INCLUDING human-owned clubs)
    const employedPoachPool: EmployedStaffPoachCandidate[] = [];
    if (
      typeof this.prisma.staff_offers?.createMany === 'function' &&
      typeof this.prisma.staff_contracts?.findMany === 'function'
    ) {
      const employedContracts = await this.prisma.staff_contracts.findMany({
        where: {
          status: 'ACTIVE',
          clubs: { world_id: worldId },
          staff: {
            world_id: worldId,
            is_retired: false,
            age: { lt: STAFF_RETIREMENT_MIN_AGE },
          },
        },
        select: {
          club_id: true,
          role: true,
          salary: true,
          end_season_id: true,
          clubs: {
            select: {
              id: true,
              name: true,
              owner_user_id: true,
              reputation: true,
              competitions: { select: { tier: true } },
            },
          },
          staff: { select: staffPoolSelect },
        },
        orderBy: [{ staff: { ovr: 'desc' } }, { id: 'asc' }],
        take: 1500,
      });
      for (const ec of employedContracts as any[]) {
        if (!ec.staff || !ec.clubs) continue;
        employedPoachPool.push({
          id: ec.staff.id,
          age: ec.staff.age,
          ovr: ec.staff.ovr,
          potential: ec.staff.potential || ec.staff.ovr,
          reputation: ec.staff.reputation || 1000,
          nationalityId: ec.staff.nationality_id,
          staffType: ec.staff.staff_type ?? 'COACH',
          coachingLicense: ec.staff.coaching_license ?? null,
          tacticalStyle: ec.staff.tactical_style ?? null,
          attributes: ec.staff.staff_attributes ?? null,
          currentClubId: ec.club_id,
          currentClubName: ec.clubs.name || 'CLB',
          currentClubOwnerUserId: ec.clubs.owner_user_id ?? null,
          currentClubTier: normalizeClubTier(ec.clubs.competitions?.tier),
          currentClubReputation: Number(ec.clubs.reputation ?? 1000),
          currentRole: ec.role,
          currentSalary: Number(ec.salary || 0),
          remainingSeasons: Math.max(1, Number(ec.end_season_id || context.seasonNumber) - context.seasonNumber + 1),
        });
      }
    }
    const userPoachNewsToCreate: Prisma.club_newsCreateManyInput[] = [];

    const currencyId = currency?.id ?? 1n;
    const formationIds = formations.map((f) => f.id);
    const freeAgentPool: FreeAgentCoachCandidate[] = rawFreeCoaches.map((s: any) => ({
      id: s.id,
      age: s.age,
      ovr: s.ovr,
      potential: s.potential || s.ovr,
      reputation: s.reputation || 1000,
      nationalityId: s.nationality_id,
      staffType: s.staff_type ?? 'COACH',
      coachingLicense: s.coaching_license ?? null,
      tacticalStyle: s.tactical_style ?? null,
      attributes: s.staff_attributes ?? null,
    }));

    // Load active baseline contracts, current pending/rejected offers, and recently sacked coaches for these vacant clubs
    const activeRolesByClub = new Map<bigint, Set<staff_contracts_role>>();
    const pendingRolesByClub = new Map<bigint, Set<staff_contracts_role>>();
    const committedPoachFeeByClub = new Map<bigint, number>();
    const rejectedCountByClubRole = new Map<string, number>();
    const lastDepartureDayByClubRole = new Map<string, number>();
    const stalePendingOfferIds: bigint[] = [];
    const excludedByClub = new Map<bigint, Set<bigint>>();
    const bidCountByStaffId = new Map<bigint, number>();

    if (options?.excludedStaffByClub) {
      for (const [cid, set] of options.excludedStaffByClub.entries()) {
        excludedByClub.set(cid, new Set(set));
      }
    }

    for (const chunk of this.chunkArray(vacantClubIds, SQL_CHUNK_SIZE)) {
      const [activeContracts, terminatedThisSeason, clubOffers] = await Promise.all([
        this.prisma.staff_contracts.findMany({
          where: { club_id: { in: chunk }, status: 'ACTIVE', role: { in: eliteManagedRoleNames } },
          select: { club_id: true, role: true },
        }),
        this.prisma.staff_contracts.findMany({
          where: {
            club_id: { in: chunk },
            status: 'TERMINATED',
            OR: [
              { departure_season_number: context.seasonNumber },
              ...(context.seasonNumber > 1
                ? [
                    {
                      departure_season_number: context.seasonNumber - 1,
                      departure_season_day: { gte: Math.max(1, context.totalDays - 5) },
                    },
                  ]
                : []),
            ],
          },
          select: {
            club_id: true,
            staff_id: true,
            role: true,
            departure_season_number: true,
            departure_season_day: true,
          },
        }),
        typeof this.prisma.staff_offers?.findMany === 'function'
          ? this.prisma.staff_offers.findMany({
              where: {
                club_id: { in: chunk },
                status: { in: ['PENDING', 'REJECTED'] },
              },
              select: {
                id: true,
                club_id: true,
                staff_id: true,
                current_club_id: true,
                role_offered: true,
                compensation_fee: true,
                status: true,
                season_number: true,
                season_day: true,
                staff: {
                  select: {
                    is_retired: true,
                    age: true,
                    staff_contracts: {
                      where: { status: { in: ['ACTIVE', 'RETIRED'] } },
                      select: { id: true },
                      take: 1,
                    },
                  },
                },
              },
            })
          : Promise.resolve([]),
      ]);

      for (const sc of activeContracts) {
        const set = activeRolesByClub.get(sc.club_id) || new Set<staff_contracts_role>();
        set.add(sc.role);
        activeRolesByClub.set(sc.club_id, set);
      }
      for (const term of terminatedThisSeason as any[]) {
        const set = excludedByClub.get(term.club_id) || new Set<bigint>();
        set.add(term.staff_id);
        excludedByClub.set(term.club_id, set);
        if (
          term.role &&
          typeof term.departure_season_day === 'number' &&
          (term.departure_season_number == null ||
            term.departure_season_number === context.seasonNumber)
        ) {
          const depKey = `${term.club_id.toString()}:${term.role}`;
          const prev = lastDepartureDayByClubRole.get(depKey) ?? 0;
          if (term.departure_season_day > prev) {
            lastDepartureDayByClubRole.set(depKey, term.departure_season_day);
          }
        }
      }
      for (const offer of clubOffers as any[]) {
        if (offer.status === 'PENDING') {
          const targetStaff = offer.staff;
          const isStaleFreeAgentOffer =
            offer.current_club_id == null &&
            targetStaff != null &&
            (Boolean(targetStaff.is_retired) ||
              (typeof targetStaff.age === 'number' && targetStaff.age >= STAFF_RETIREMENT_MIN_AGE) ||
              (Array.isArray(targetStaff.staff_contracts) && targetStaff.staff_contracts.length > 0));
          if (isStaleFreeAgentOffer) {
            if (offer.id != null) stalePendingOfferIds.push(offer.id);
            const ex = excludedByClub.get(offer.club_id) || new Set<bigint>();
            ex.add(offer.staff_id);
            excludedByClub.set(offer.club_id, ex);
            continue;
          }
          const set = pendingRolesByClub.get(offer.club_id) || new Set<staff_contracts_role>();
          set.add(offer.role_offered);
          pendingRolesByClub.set(offer.club_id, set);
          const pendingFee = Math.max(0, Number(offer.compensation_fee || 0));
          if (pendingFee > 0) {
            committedPoachFeeByClub.set(
              offer.club_id,
              (committedPoachFeeByClub.get(offer.club_id) || 0) + pendingFee,
            );
          }
          bidCountByStaffId.set(offer.staff_id, (bidCountByStaffId.get(offer.staff_id) || 0) + 1);
          const ex = excludedByClub.get(offer.club_id) || new Set<bigint>();
          ex.add(offer.staff_id);
          excludedByClub.set(offer.club_id, ex);
        } else if (
          offer.status === 'REJECTED' &&
          (offer.season_number == null || offer.season_number === context.seasonNumber)
        ) {
          const key = `${offer.club_id.toString()}:${offer.role_offered}`;
          const lastDepDay = lastDepartureDayByClubRole.get(key) ?? 0;
          if (offer.season_day == null || offer.season_day >= lastDepDay) {
            rejectedCountByClubRole.set(key, (rejectedCountByClubRole.get(key) || 0) + 1);
          }
          const ex = excludedByClub.get(offer.club_id) || new Set<bigint>();
          ex.add(offer.staff_id);
          excludedByClub.set(offer.club_id, ex);
        }
      }
    }

    // Auto-reject stale PENDING free-agent offers whose target coach is no longer available so clubs never deadlock
    if (stalePendingOfferIds.length > 0 && typeof this.prisma.staff_offers?.updateMany === 'function') {
      const now = context.referenceDate || new Date();
      for (const chunk of this.chunkArray(stalePendingOfferIds, SQL_CHUNK_SIZE)) {
        await this.prisma.staff_offers.updateMany({
          where: { id: { in: chunk }, status: 'PENDING' },
          data: { status: 'REJECTED', updated_at: now },
        });
      }
    }

    const canSendOffers = typeof this.prisma.staff_offers?.createMany === 'function';
    const staffDbWageCache = new Map<bigint, Awaited<ReturnType<typeof evaluateStaffWageFromDb>>>();
    const offersToCreate: Prisma.staff_offersCreateManyInput[] = [];
    const fallbackGenerateTasks: Array<{
      clubId: bigint;
      role: staff_contracts_role;
      squadType: staff_contracts_squad_type;
      durationSeasons: number;
      spec: ReturnType<typeof generateAiStaffData>;
    }> = [];

    for (const club of vacantClubs) {
      const tier = normalizeClubTier(club.competitions?.tier);
      const activeRoles = activeRolesByClub.get(club.id) || new Set<staff_contracts_role>();
      const pendingRoles = pendingRolesByClub.get(club.id) || new Set<staff_contracts_role>();
      const clubExcluded = excludedByClub.get(club.id) || new Set<bigint>();
      excludedByClub.set(club.id, clubExcluded);

      for (const roleSpec of getAiRequiredStaffRoles(tier, (club as any).ai_profile)) {
        if (activeRoles.has(roleSpec.role)) continue;
        if (pendingRoles.has(roleSpec.role)) {
          summary.skippedPendingOffersCount++;
          continue;
        }

        const rejectKey = `${club.id.toString()}:${roleSpec.role}`;
        const rejections = rejectedCountByClubRole.get(rejectKey) || 0;
        const avoidStyle = roleSpec.role === 'HEAD_COACH' ? options?.avoidStyleByClub?.get(club.id) ?? null : null;

        const candidate =
          canSendOffers && rejections < AI_STAFF_MAX_REJECTIONS_BEFORE_FALLBACK
            ? selectFreeAgentCoachForOffer({
                pool: freeAgentPool,
                clubTier: tier,
                clubCountryId: club.country_id,
                role: roleSpec.role,
                excludedStaffIds: clubExcluded,
                avoidTacticalStyle: avoidStyle,
                bidCountByStaffId,
              })
            : null;

        if (candidate) {
          let staffWageEval = staffDbWageCache.get(candidate.id);
          if (staffWageEval === undefined) {
            staffWageEval = await evaluateStaffWageFromDb(this.prisma, candidate.id, {
              isFreeAgent: true,
            });
            staffDbWageCache.set(candidate.id, staffWageEval);
          }
          const dbRoleValuation = staffWageEval
            ? calculateStaffWageValuation({
                ...staffWageEval.baseInput,
                roleOffered: roleSpec.role,
              })
            : null;
          const { proposedWage, contractYears } = buildAiStaffOfferTerms(
            candidate,
            tier,
            roleSpec.role,
            random,
            dbRoleValuation,
          );
          offersToCreate.push({
            staff_id: candidate.id,
            club_id: club.id,
            current_club_id: null,
            role_offered: roleSpec.role,
            proposed_wage: proposedWage,
            contract_years: contractYears,
            signing_bonus: 0,
            compensation_fee: 0,
            status: 'PENDING',
            season_number: context.seasonNumber,
            season_day: context.seasonDay,
          });
          // Prevent this club from bidding on the same staff for 2 roles, and spread bids across the pool
          clubExcluded.add(candidate.id);
          bidCountByStaffId.set(candidate.id, (bidCountByStaffId.get(candidate.id) || 0) + 1);
        } else {
          // Try poaching an employed staff member from a lower-tier/reputation club (including user clubs)
          const clubBalance = Number(club.financial_accounts?.[0]?.balance_cash ?? 0);
          const clubMinReserve = getAiTierConfig(tier).minCashReserve;
          const alreadyCommittedPoachFee = committedPoachFeeByClub.get(club.id) || 0;
          const poachSpendableBudget = Math.max(
            0,
            Math.floor((clubBalance - clubMinReserve) * 0.4) - alreadyCommittedPoachFee,
          );
          const poachPick =
            canSendOffers &&
            rejections < AI_STAFF_MAX_REJECTIONS_BEFORE_FALLBACK &&
            poachSpendableBudget >= 200_000
              ? selectEmployedStaffForPoaching({
                  pool: employedPoachPool,
                  buyingClubId: club.id,
                  buyingClubTier: tier,
                  buyingClubReputation: Number(club.reputation ?? 1000),
                  buyingClubCountryId: club.country_id,
                  role: roleSpec.role,
                  spendableBudget: poachSpendableBudget,
                  excludedStaffIds: clubExcluded,
                  avoidTacticalStyle: avoidStyle,
                  bidCountByStaffId,
                })
              : null;

          if (poachPick) {
            const { candidate: target, compensationFee } = poachPick;
            const { proposedWage: baseWage, contractYears } = buildAiStaffOfferTerms(
              target,
              tier,
              roleSpec.role,
              random,
            );
            const proposedWage = Math.max(baseWage, Math.round((target.currentSalary * 1.15) / 50) * 50);
            offersToCreate.push({
              staff_id: target.id,
              club_id: club.id,
              current_club_id: target.currentClubId,
              role_offered: roleSpec.role,
              proposed_wage: proposedWage,
              contract_years: contractYears,
              signing_bonus: 0,
              compensation_fee: compensationFee,
              status: 'PENDING',
              season_number: context.seasonNumber,
              season_day: context.seasonDay,
            });
            committedPoachFeeByClub.set(club.id, alreadyCommittedPoachFee + compensationFee);
            clubExcluded.add(target.id);
            bidCountByStaffId.set(target.id, (bidCountByStaffId.get(target.id) || 0) + 1);

            if (target.currentClubOwnerUserId !== null) {
              userPoachNewsToCreate.push({
                club_id: target.currentClubId,
                season_id: context.seasonId ?? null,
                news_type: 'TRANSFER',
                title: `Lời đề nghị chiêu mộ nhân sự (${roleSpec.role})`,
                content: `${club.name || 'Một CLB AI'} đã gửi lời đề nghị chiêu mộ nhân sự của bạn với phí đền bù ${compensationFee.toLocaleString('en-US')} CASH. Bạn có thể vào mục Chuyển nhượng nhân sự để đồng ý hoặc từ chối.`,
                published_at: context.referenceDate || new Date(),
              });
            }
          } else {
            // Pool exhausted or repeated rejections -> generate fresh replacement coach directly
            const spec = generateAiStaffData(
              tier,
              roleSpec.role,
              club.country_id,
              context.seasonNumber,
              formationIds,
              random,
            );
            fallbackGenerateTasks.push({
              clubId: club.id,
              role: roleSpec.role,
              squadType: roleSpec.squadType,
              durationSeasons: pickStaggeredStaffRenewalSeasons(spec.age, random),
              spec,
            });
          }
        }
      }
    }

    if (offersToCreate.length > 0 && canSendOffers) {
      for (const chunk of this.chunkArray(offersToCreate, SQL_CHUNK_SIZE)) {
        const res = await this.prisma.staff_offers.createMany({ data: chunk });
        summary.offersCreatedCount += res.count;
      }
    }

    if (userPoachNewsToCreate.length > 0 && typeof this.prisma.club_news?.createMany === 'function') {
      for (const chunk of this.chunkArray(userPoachNewsToCreate, SQL_CHUNK_SIZE)) {
        await this.prisma.club_news.createMany({ data: chunk });
      }
    }

    if (fallbackGenerateTasks.length > 0 && typeof this.prisma.staff?.create === 'function') {
      const startDate = context.referenceDate || new Date();
      const firstTeamFallbackClubIds: bigint[] = [];
      const youthFallbackClubIds: bigint[] = [];
      await this.runWithConcurrency(fallbackGenerateTasks, CREATE_CONCURRENCY, async (task) => {
        const { spec } = task;
        await this.prisma.staff.create({
          data: {
            world_id: worldId,
            name: spec.name,
            birth_season: spec.birthSeason,
            birth_season_day: spec.birthSeasonDay,
            age: spec.age,
            staff_type: spec.staffType,
            nationality_id: spec.nationalityId,
            reputation: spec.reputation,
            ovr: spec.ovr,
            potential: spec.potential,
            coaching_license: spec.coachingLicense,
            preferred_formation_id: spec.preferredFormationId,
            secondary_formation_id: spec.secondaryFormationId,
            tactical_style: spec.tacticalStyle,
            photo_url: spec.photoUrl,
            staff_attributes: { create: spec.attributes },
            staff_contracts: {
              create: {
                club_id: task.clubId,
                role: task.role,
                squad_type: task.squadType,
                start_season_id: BigInt(context.seasonNumber),
                start_season_day: context.seasonDay,
                end_season_id: BigInt(context.seasonNumber + task.durationSeasons - 1),
                end_season_day: context.totalDays,
                start_date: startDate,
                end_date: computeContractEndDate(startDate, task.durationSeasons, context.totalDays),
                salary: spec.weeklyWage,
                salary_currency_id: currencyId,
                status: 'ACTIVE',
              },
            },
          },
        });
        if (task.role === 'HEAD_COACH') firstTeamFallbackClubIds.push(task.clubId);
        if (task.role === 'HEAD_COACH_YOUTH') youthFallbackClubIds.push(task.clubId);
        summary.fallbackGeneratedStaffCount++;
      });
      if (firstTeamFallbackClubIds.length > 0) {
        await this.clearClubTacticsSafely(firstTeamFallbackClubIds, 'FIRST_TEAM');
      }
      if (youthFallbackClubIds.length > 0) {
        await this.clearClubTacticsSafely(youthFallbackClubIds, 'YOUTH_U21');
      }
    }

    return summary;
  }

  /**
   * Automatically evaluates incoming poaching `staff_offers` (`current_club_id IS NOT NULL`)
   * addressed to unowned AI clubs (`owner_user_id IS NULL`).
   * User-owned clubs are strictly excluded so human managers always decide manually.
   */
  async processIncomingAiStaffOffers(
    worldId: bigint,
    currentSeasonNumber: number,
  ): Promise<{ evaluated: number; accepted: number; rejected: number }> {
    const result = { evaluated: 0, accepted: 0, rejected: 0 };
    if (typeof this.prisma.staff_offers?.findMany !== 'function') return result;

    const pendingPoachOffers = await this.prisma.staff_offers.findMany({
      where: {
        status: 'PENDING',
        current_club_id: { not: null },
        clubs_staff_offers_current_club_idToclubs: {
          world_id: worldId,
          owner_user_id: null,
        },
      },
      include: {
        staff: {
          select: {
            id: true,
            ovr: true,
            staff_contracts: {
              where: { status: 'ACTIVE' },
              select: { club_id: true, role: true, salary: true, end_season_id: true },
              take: 1,
            },
          },
        },
        clubs_staff_offers_current_club_idToclubs: {
          select: {
            id: true,
            owner_user_id: true,
            ai_profile: true,
            competitions: { select: { tier: true } },
            financial_accounts: { select: { balance_cash: true }, orderBy: { id: 'asc' }, take: 1 },
          },
        },
      },
      orderBy: [{ compensation_fee: 'desc' }, { id: 'asc' }],
    });

    for (const offer of pendingPoachOffers as any[]) {
      const sellerClub = offer.clubs_staff_offers_current_club_idToclubs;
      if (!sellerClub || sellerClub.owner_user_id !== null || !offer.current_club_id) continue;
      result.evaluated++;

      const activeContract = offer.staff?.staff_contracts?.find((c: any) => c.club_id === sellerClub.id);
      const verdict = assessIncomingAiStaffPoachOffer({
        compensationFee: Number(offer.compensation_fee || 0),
        currentSalary: Number(activeContract?.salary || 5000),
        remainingSeasons: Math.max(
          1,
          Number(activeContract?.end_season_id || currentSeasonNumber) - currentSeasonNumber + 1,
        ),
        staffOvr: Number(offer.staff?.ovr || 55),
        staffRole: activeContract?.role || offer.role_offered,
        sellerTier: sellerClub.competitions?.tier,
        sellerAiProfile: sellerClub.ai_profile,
        sellerBalanceCash: Number(sellerClub.financial_accounts?.[0]?.balance_cash ?? 0),
      });

      const decision = verdict.accept ? 'ACCEPTED' : 'REJECTED';
      try {
        if (this.transfersService && typeof this.transfersService.respondStaffOffer === 'function') {
          await this.transfersService.respondStaffOffer(offer.id, sellerClub.id, decision);
        } else if (typeof this.prisma.staff_offers?.updateMany === 'function') {
          await this.prisma.staff_offers.updateMany({
            where: { id: offer.id, status: 'PENDING' },
            data: { status: decision },
          });
        }
        if (verdict.accept) result.accepted++;
        else result.rejected++;
      } catch (err: any) {
        this.logger.warn(
          `[AiStaffLifecycle] Lỗi xử lý staff_offer ${offer.id} cho CLB AI ${sellerClub.id}: ${(err as Error)?.message || err}`,
        );
        // Prevent permanent PENDING deadlock when offer fails unrecoverable business validation (e.g. insufficient budget, slot occupied, retired/moved)
        const errStatus = err?.status ?? err?.getStatus?.();
        if (errStatus === 400 && typeof this.prisma.staff_offers?.updateMany === 'function') {
          await this.prisma.staff_offers.updateMany({
            where: { id: offer.id, status: 'PENDING' },
            data: { status: 'REJECTED' },
          });
          result.rejected++;
        }
      }
    }

    return result;
  }

  /**
   * End-of-season specialist KPI sacking for unowned AI clubs (`owner_user_id IS NULL`):
   * - Injury KPI (from `injuries` table) -> PHYSIO / PHYSIO_DIRECTOR / FITNESS_COACH
   * - Youth KPI (from youth `matches` + `youth_dev`) -> HEAD_COACH_YOUTH / ASSISTANT_COACH_YOUTH / YOUTH_DIRECTOR
   * - Quality Upgrade Turnover -> ELITE (all non-HEAD roles) & SELLING_CLUB (Youth/Scout roles)
   */
  async processEndOfSeasonSpecialistSackings(
    worldId: bigint,
    completedSeason: { id: bigint; season_number: number; total_days?: number; end_date?: Date | null },
    countryId?: string,
  ): Promise<{ clubsChecked: number; contractsTerminated: number }> {
    const result = { clubsChecked: 0, contractsTerminated: 0 };
    if (
      typeof this.prisma.clubs?.findMany !== 'function' ||
      typeof this.prisma.staff_contracts?.findMany !== 'function'
    ) {
      return result;
    }

    const countryFilterId = parseOptionalPositiveBigInt(countryId, 'ID quốc gia') ?? null;
    const seasonDays = completedSeason.total_days || 36;
    const now = completedSeason.end_date ? new Date(completedSeason.end_date) : new Date();

    const aiClubs = await this.prisma.clubs.findMany({
      where: {
        world_id: worldId,
        owner_user_id: null,
        ...(countryFilterId ? { country_id: countryFilterId } : {}),
      },
      select: {
        id: true,
        ai_profile: true,
        competitions: { select: { tier: true } },
      },
      orderBy: { id: 'asc' },
    });
    if (aiClubs.length === 0) return result;
    result.clubsChecked = aiClubs.length;

    for (const clubBatch of this.chunkArray(aiClubs, SQL_CHUNK_SIZE)) {
      const batchIds = clubBatch.map((c) => c.id);

      const [contracts, injuryRows, youthMatches] = await Promise.all([
        this.prisma.staff_contracts.findMany({
          where: { club_id: { in: batchIds }, status: 'ACTIVE', role: { not: 'HEAD_COACH' } },
          select: {
            id: true,
            club_id: true,
            staff_id: true,
            role: true,
            start_season_id: true,
            start_season_day: true,
            staff: { select: { ovr: true, staff_attributes: true } },
          },
        }),
        typeof this.prisma.injuries?.findMany === 'function'
          ? this.prisma.injuries.findMany({
              where: {
                start_season_id: completedSeason.id,
                players: { current_club_id: { in: batchIds } },
              },
              select: {
                days_injured: true,
                players: { select: { current_club_id: true } },
              },
            })
          : Promise.resolve([]),
        typeof this.prisma.matches?.findMany === 'function'
          ? this.prisma.matches.findMany({
              where: {
                status: { in: ['FINISHED', 'COMPLETED'] },
                competition_seasons: {
                  season_id: completedSeason.id,
                  competitions: { is_youth: true },
                },
                OR: [{ home_club_id: { in: batchIds } }, { away_club_id: { in: batchIds } }],
              },
              select: { home_club_id: true, away_club_id: true, home_score: true, away_score: true },
            })
          : Promise.resolve([]),
      ]);

      const contractsByClub = new Map<bigint, any[]>();
      for (const sc of contracts) {
        const list = contractsByClub.get(sc.club_id) || [];
        list.push(sc);
        contractsByClub.set(sc.club_id, list);
      }

      const injuriesByClub = new Map<bigint, { count: number; days: number }>();
      for (const inj of injuryRows as any[]) {
        const cid = inj.players?.current_club_id;
        if (!cid) continue;
        const cur = injuriesByClub.get(cid) || { count: 0, days: 0 };
        cur.count++;
        cur.days += Math.max(1, Number(inj.days_injured || 0));
        injuriesByClub.set(cid, cur);
      }

      const youthStatsByClub = new Map<bigint, { played: number; wins: number }>();
      const batchSet = new Set(batchIds);
      for (const m of youthMatches as any[]) {
        const hs = Number(m.home_score ?? 0);
        const as = Number(m.away_score ?? 0);
        if (batchSet.has(m.home_club_id)) {
          const cur = youthStatsByClub.get(m.home_club_id) || { played: 0, wins: 0 };
          cur.played++;
          if (hs > as) cur.wins++;
          youthStatsByClub.set(m.home_club_id, cur);
        }
        if (batchSet.has(m.away_club_id)) {
          const cur = youthStatsByClub.get(m.away_club_id) || { played: 0, wins: 0 };
          cur.played++;
          if (as > hs) cur.wins++;
          youthStatsByClub.set(m.away_club_id, cur);
        }
      }

      const contractIdsToTerminate: bigint[] = [];
      for (const club of clubBatch) {
        const clubContracts = contractsByClub.get(club.id) || [];
        if (clubContracts.length === 0) continue;
        const inj = injuriesByClub.get(club.id) || { count: 0, days: 0 };
        const yStat = youthStatsByClub.get(club.id) || { played: 0, wins: 0 };
        const decisions = evaluateEndOfSeasonSpecialistSackings({
          clubTier: club.competitions?.tier,
          aiProfile: (club as any).ai_profile,
          seasonInjuries: inj.count,
          seasonInjuryDays: inj.days,
          youthMatchesPlayed: yStat.played,
          youthWins: yStat.wins,
          contracts: clubContracts.map((sc) => ({
            contractId: sc.id,
            staffId: sc.staff_id,
            role: sc.role,
            ovr: Number(sc.staff?.ovr || 55),
            tenure: {
              startSeasonNumber: Number(sc.start_season_id || 1),
              startSeasonDay: sc.start_season_day ?? 1,
              currentSeasonNumber: completedSeason.season_number,
              currentSeasonDay: seasonDays,
              seasonDays,
            },
            attributes: sc.staff?.staff_attributes ?? null,
          })),
        });
        for (const d of decisions) contractIdsToTerminate.push(d.contractId);
      }

      if (contractIdsToTerminate.length > 0) {
        for (const chunk of this.chunkArray(contractIdsToTerminate, SQL_CHUNK_SIZE)) {
          await this.prisma.staff_contracts.updateMany({
            where: { id: { in: chunk }, status: 'ACTIVE' },
            data: {
              status: 'TERMINATED',
              end_date: now,
              departure_season_number: completedSeason.season_number,
              departure_season_day: seasonDays,
            },
          });
        }
        result.contractsTerminated += contractIdsToTerminate.length;
      }
    }

    return result;
  }
}
