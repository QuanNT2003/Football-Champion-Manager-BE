import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import {
  aggregateGlobalPlayerProfiles,
  buildCompetitionAwardBaseName,
  buildCompetitionAwardKey,
  ClubTrophyRecord,
  CompetitionAwardMetric,
  CompetitionPlayerStatInput,
  GLOBAL_AWARD_DEFINITIONS,
  GlobalAwardCode,
  GlobalPlayerProfile,
  LEGACY_AWARD_ALIASES,
  normalizeAwardCode,
  PlayerStatWeightRow,
  rankCompetitionAwards,
  rankGlobalAward,
  selectWorldXi,
  TEAM_AWARD_CODE,
  WORLD_XI_SLOTS,
} from './awards-scoring.rules';

export interface AwardPlayerEntryDto {
  rank: number;
  playerId: string;
  playerName: string;
  photoUrl: string | null;
  clubId: string | null;
  clubName: string;
  clubLogoUrl: string | null;
  score: number;
  primaryStatText: string;
}

interface CachedProfiles {
  expiresAt: number;
  profiles: GlobalPlayerProfile[];
}

export interface ProcessSeasonAwardsOptions {
  playersAlreadyAged?: boolean;
  replaceExisting?: boolean;
}

const LIVE_CACHE_TTL_MS = 3 * 60 * 1000;
const LIVE_CACHE_MAX_ENTRIES = 20;

@Injectable()
export class IndividualAwardsService {
  private readonly logger = new Logger(IndividualAwardsService.name);
  private readonly liveProfileCache = new Map<string, CachedProfiles>();
  private readonly activeSeasonLocks = new Set<string>();

  constructor(private readonly prisma: PrismaService) {}

  invalidateWorldCache(worldId: bigint) {
    const prefix = `${worldId.toString()}:`;
    for (const key of this.liveProfileCache.keys()) {
      if (key.startsWith(prefix)) {
        this.liveProfileCache.delete(key);
      }
    }
  }

  private setCacheEntry(key: string, profiles: GlobalPlayerProfile[]) {
    const now = Date.now();
    // Sweep expired entries
    for (const [k, v] of this.liveProfileCache.entries()) {
      if (v.expiresAt <= now) {
        this.liveProfileCache.delete(k);
      }
    }
    // Enforce max size (FIFO eviction)
    while (this.liveProfileCache.size >= LIVE_CACHE_MAX_ENTRIES) {
      const oldestKey = this.liveProfileCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.liveProfileCache.delete(oldestKey);
    }
    this.liveProfileCache.set(key, {
      expiresAt: now + LIVE_CACHE_TTL_MS,
      profiles,
    });
  }

  /**
   * Resolves world_id strictly from the authenticated user's club.
   * Only ADMIN users may override via requestedWorldId (prevents cross-world IDOR).
   */
  async resolveWorldId(
    user?: { id?: string | number | bigint; role?: string } | null,
    requestedWorldId?: bigint | null,
  ): Promise<bigint> {
    const isAdmin = String(user?.role || '').toUpperCase() === 'ADMIN';
    if (isAdmin && requestedWorldId && requestedWorldId > 0n) {
      return requestedWorldId;
    }
    if (user?.id != null) {
      const userIdBigInt = BigInt(user.id);
      const club = await this.prisma.clubs.findFirst({
        where: { owner_user_id: userIdBigInt },
        select: { world_id: true },
      });
      if (club?.world_id) {
        return club.world_id;
      }
    }
    const world = await this.prisma.game_worlds.findFirst({
      orderBy: { id: 'asc' },
      select: { id: true },
    });
    return world?.id ?? 1n;
  }

  private async ensureCategory(code: string, name: string, scope: string, description: string) {
    if (typeof (this.prisma.award_categories as any).upsert === 'function') {
      return this.prisma.award_categories.upsert({
        where: { code },
        update: {},
        create: { code, name, scope, description },
      });
    }
    const existing = await this.prisma.award_categories.findUnique({ where: { code } });
    if (existing) return existing;
    return this.prisma.award_categories.create({
      data: { code, name, scope, description },
    });
  }

  private async ensureAward(
    categoryId: bigint,
    code: string,
    name: string,
    frequency: string,
    trophyUrl?: string | null,
  ) {
    if (typeof (this.prisma.awards as any).upsert === 'function') {
      return this.prisma.awards.upsert({
        where: { code },
        update: {},
        create: {
          category_id: categoryId,
          code,
          name,
          frequency,
          trophy_url: trophyUrl ?? null,
        },
      });
    }
    const existing = await this.prisma.awards.findUnique({ where: { code } });
    if (existing) return existing;
    return this.prisma.awards.create({
      data: {
        category_id: categoryId,
        code,
        name,
        frequency,
        trophy_url: trophyUrl ?? null,
      },
    });
  }

  private async ensureAwardsBatch(
    items: Array<{
      categoryId: bigint;
      code: string;
      name: string;
      frequency: string;
      trophyUrl?: string | null;
    }>,
  ): Promise<Map<string, { id: bigint; code: string }>> {
    const uniqueByCode = new Map<
      string,
      { categoryId: bigint; code: string; name: string; frequency: string; trophyUrl?: string | null }
    >();
    for (const item of items) {
      if (!uniqueByCode.has(item.code)) {
        uniqueByCode.set(item.code, item);
      }
    }
    const codes = Array.from(uniqueByCode.keys());
    const result = new Map<string, { id: bigint; code: string }>();
    if (codes.length === 0) return result;

    if (
      typeof (this.prisma.awards as any).findMany === 'function' &&
      typeof (this.prisma.awards as any).createMany === 'function'
    ) {
      const existing = await this.prisma.awards.findMany({
        where: { code: { in: codes } },
        select: { id: true, code: true },
      });
      for (const row of existing) {
        result.set(row.code, row);
      }

      const missing = codes
        .filter((code) => !result.has(code))
        .map((code) => {
          const item = uniqueByCode.get(code)!;
          return {
            category_id: item.categoryId,
            code: item.code,
            name: item.name,
            frequency: item.frequency,
            trophy_url: item.trophyUrl ?? null,
          };
        });

      if (missing.length > 0) {
        const CHUNK = 500;
        for (let i = 0; i < missing.length; i += CHUNK) {
          await this.prisma.awards.createMany({
            data: missing.slice(i, i + CHUNK),
            skipDuplicates: true,
          });
        }
        const reloaded = await this.prisma.awards.findMany({
          where: { code: { in: missing.map((m) => m.code) } },
          select: { id: true, code: true },
        });
        for (const row of reloaded) {
          result.set(row.code, row);
        }
      }
      return result;
    }

    // Fallback for lightweight unit-test mocks
    for (const item of uniqueByCode.values()) {
      const row = await this.ensureAward(
        item.categoryId,
        item.code,
        item.name,
        item.frequency,
        item.trophyUrl,
      );
      result.set(item.code, { id: row.id, code: row.code });
    }
    return result;
  }

  private async ensureEditionsBatch(
    seasonId: bigint,
    periodStart: Date,
    periodEnd: Date,
    requests: Array<{ awardId: bigint; countryId: bigint | null }>,
  ): Promise<Map<string, bigint>> {
    const keyOf = (awardId: bigint, countryId: bigint | null) =>
      `${awardId.toString()}:${countryId ? countryId.toString() : 'null'}`;

    const uniqueReqs = new Map<string, { awardId: bigint; countryId: bigint | null }>();
    for (const r of requests) {
      uniqueReqs.set(keyOf(r.awardId, r.countryId), r);
    }

    const result = new Map<string, bigint>();
    if (uniqueReqs.size === 0) return result;

    const awardIds = Array.from(new Set(Array.from(uniqueReqs.values()).map((r) => r.awardId)));

    if (
      typeof (this.prisma.award_editions as any).findMany === 'function' &&
      typeof (this.prisma.award_editions as any).createMany === 'function'
    ) {
      const existing = await this.prisma.award_editions.findMany({
        where: {
          season_id: seasonId,
          award_id: { in: awardIds },
        },
        select: { id: true, award_id: true, country_id: true },
      });
      for (const ed of existing) {
        const k = keyOf(ed.award_id, ed.country_id ?? null);
        if (!result.has(k)) {
          result.set(k, ed.id);
        }
      }

      const missing = Array.from(uniqueReqs.entries())
        .filter(([k]) => !result.has(k))
        .map(([, req]) => ({
          award_id: req.awardId,
          season_id: seasonId,
          country_id: req.countryId,
          period_start: periodStart,
          period_end: periodEnd,
          status: 'AWARDED',
        }));

      if (missing.length > 0) {
        const CHUNK = 500;
        for (let i = 0; i < missing.length; i += CHUNK) {
          await this.prisma.award_editions.createMany({
            data: missing.slice(i, i + CHUNK),
            skipDuplicates: true,
          });
        }
        const reloaded = await this.prisma.award_editions.findMany({
          where: {
            season_id: seasonId,
            award_id: { in: awardIds },
          },
          select: { id: true, award_id: true, country_id: true },
        });
        for (const ed of reloaded) {
          const k = keyOf(ed.award_id, ed.country_id ?? null);
          if (!result.has(k)) {
            result.set(k, ed.id);
          }
        }
      }
      return result;
    }

    // Fallback for lightweight unit-test mocks
    for (const [k, req] of uniqueReqs.entries()) {
      const existing = await this.prisma.award_editions.findFirst({
        where: {
          award_id: req.awardId,
          season_id: seasonId,
          country_id: req.countryId,
        },
      });
      if (existing) {
        result.set(k, existing.id);
      } else {
        const created = await this.prisma.award_editions.create({
          data: {
            award_id: req.awardId,
            season_id: seasonId,
            country_id: req.countryId,
            period_start: periodStart,
            period_end: periodEnd,
            status: 'AWARDED',
          },
        });
        result.set(k, created.id);
      }
    }
    return result;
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

  private async loadChampionTrophiesMap(seasonId: bigint): Promise<Map<string, ClubTrophyRecord[]>> {
    const rows = await this.prisma.club_trophies.findMany({
      where: {
        season_id: seasonId,
        title_type: 'CHAMPION',
      },
      include: {
        competitions: {
          select: { competition_type: true, tier: true, country_id: true },
        },
        competition_seasons: {
          select: { country_id: true },
        },
      },
    });
    const map = new Map<string, ClubTrophyRecord[]>();
    for (const row of rows) {
      const key = row.club_id.toString();
      const list = map.get(key) || [];
      list.push({
        clubId: row.club_id,
        competitionType: row.competitions?.competition_type ?? null,
        tier: row.competitions?.tier ?? null,
        countryId: row.competition_seasons?.country_id ?? row.competitions?.country_id ?? null,
      });
      map.set(key, list);
    }
    return map;
  }

  private async loadSeasonPlayerStats(worldId: bigint, seasonId: bigint) {
    return this.prisma.player_statistics.findMany({
      where: {
        season_id: seasonId,
        appearances: { gt: 0 },
        competition_season_id: { not: null },
        players: { world_id: worldId },
      },
      include: {
        players: {
          select: {
            id: true,
            first_name: true,
            last_name: true,
            photo_url: true,
            age: true,
            potential: true,
            player_positions: {
              select: {
                is_preferred: true,
                positions: { select: { code: true } },
              },
            },
          },
        },
        clubs: {
          select: { id: true, name: true, logo_url: true },
        },
        competition_seasons: {
          select: {
            id: true,
            name: true,
            country_id: true,
            confederation_id: true,
            countries: { select: { id: true, name: true } },
            confederations: { select: { id: true, short_name: true, name: true } },
            competitions: {
              select: {
                id: true,
                code: true,
                name: true,
                competition_type: true,
                tier: true,
                is_youth: true,
              },
            },
          },
        },
      },
    });
  }

  private mapToWeightRows(rawStats: any[], playersAlreadyAged = false): PlayerStatWeightRow[] {
    const out: PlayerStatWeightRow[] = [];
    for (const stat of rawStats) {
      const cs = stat.competition_seasons;
      const comp = cs?.competitions;
      const ct = String(comp?.competition_type || '').toUpperCase();
      if (ct === 'FRIENDLY') continue;

      const posList = stat.players?.player_positions || [];
      const positions = posList
        .map((pp: any) => String(pp?.positions?.code || '').toUpperCase())
        .filter(Boolean);
      const preferredPos =
        posList.find((pp: any) => pp.is_preferred)?.positions?.code || positions[0] || '';
      const playerName =
        `${stat.players?.first_name || ''} ${stat.players?.last_name || ''}`.trim() ||
        `Player #${stat.player_id}`;

      const rawAge = Number(stat.players?.age || 0);
      const effectiveAge = playersAlreadyAged && rawAge > 15 ? rawAge - 1 : rawAge;

      out.push({
        playerId: stat.player_id,
        playerName,
        photoUrl: stat.players?.photo_url ?? null,
        age: effectiveAge,
        potential: Number(stat.players?.potential || 0),
        primaryPosition: String(preferredPos).toUpperCase(),
        positions,
        clubId: stat.club_id ?? null,
        clubName: stat.clubs?.name || 'Unknown',
        clubLogoUrl: stat.clubs?.logo_url ?? null,
        competitionType: comp?.competition_type ?? null,
        tier: comp?.tier != null ? Number(comp.tier) : null,
        isYouth: Boolean(comp?.is_youth),
        countryId: cs?.country_id ?? null,
        appearances: Number(stat.appearances || 0),
        goals: Number(stat.goals || 0),
        assists: Number(stat.assists || 0),
        cleanSheets: Number(stat.clean_sheets || 0),
        motm: Number(stat.motm || 0),
        averageRating: Number(stat.average_rating || 0),
      });
    }
    return out;
  }

  private async getCachedSeasonGlobalProfiles(
    worldId: bigint,
    seasonId: bigint,
  ): Promise<GlobalPlayerProfile[]> {
    const cacheKey = `${worldId.toString()}:${seasonId.toString()}`;
    const cached = this.liveProfileCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.profiles;
    }

    const [rawStats, countryRankMap, trophiesMap] = await Promise.all([
      this.loadSeasonPlayerStats(worldId, seasonId),
      this.loadCountryRankMap(worldId),
      this.loadChampionTrophiesMap(seasonId),
    ]);

    const weightRows = this.mapToWeightRows(rawStats, false);
    const profiles = aggregateGlobalPlayerProfiles(weightRows, countryRankMap, trophiesMap);
    this.setCacheEntry(cacheKey, profiles);
    return profiles;
  }

  /**
   * End-of-season award distribution (batched, idempotent, lock-guarded):
   * 1. 5 Global Individual Awards (Top 3)
   * 2. FIFPro World XI (11-player 4-3-3 lineup, rank 1..11)
   * 3. Competition-level awards (Top 1 only across Golden Boot, Playmaker, Best Player)
   */
  async processSeasonAwards(
    worldId: bigint,
    completedSeason: { id: bigint; season_number?: number; start_date?: Date | null; end_date?: Date | null },
    options: ProcessSeasonAwardsOptions = {},
  ) {
    const seasonId = completedSeason.id;
    const lockKey = `${worldId.toString()}:${seasonId.toString()}`;
    if (this.activeSeasonLocks.has(lockKey)) {
      this.logger.warn(`[processSeasonAwards] Skipping concurrent run for ${lockKey}`);
      return {
        awardsGiven: [],
        totalAwardsProcessed: 0,
        worldXiCount: 0,
        competitionAwardsProcessed: 0,
        skippedConcurrent: true,
      };
    }

    this.activeSeasonLocks.add(lockKey);
    try {
      const periodStart = completedSeason.start_date ? new Date(completedSeason.start_date) : new Date();
      const periodEnd = completedSeason.end_date ? new Date(completedSeason.end_date) : new Date();
      const awardedAt = new Date();

      const [catGlobal, catYouth, catTournamentMvp, catTeam, catCompetition] = await Promise.all([
        this.ensureCategory(
          'INDIVIDUAL_GLOBAL',
          'Giải thưởng Cá nhân Toàn cầu',
          'PLAYER',
          'Các danh hiệu cá nhân tối cao dành cho cầu thủ xuất sắc nhất thế giới',
        ),
        this.ensureCategory(
          'INDIVIDUAL_YOUTH',
          'Tài năng trẻ Toàn cầu',
          'PLAYER',
          'Tôn vinh các thần đồng bóng đá dưới 21 tuổi',
        ),
        this.ensureCategory(
          'TOURNAMENT_MVP',
          'Cầu thủ xuất sắc nhất giải đấu',
          'PLAYER',
          'Vinh danh ngôi sao sáng nhất của các giải Cúp Châu Lục và World Cup',
        ),
        this.ensureCategory(
          'TEAM_AWARDS',
          'Đội hình tiêu biểu của năm',
          'PLAYER',
          'Đội hình 11 ngôi sao xuất sắc nhất hành tinh theo từng tuyến',
        ),
        this.ensureCategory(
          'COMPETITION_SEASON',
          'Giải thưởng Cá nhân Cấp Giải Đấu',
          'COMPETITION',
          'Vua phá lưới, Vua kiến tạo và Cầu thủ xuất sắc nhất từng giải đấu mỗi mùa',
        ),
      ]);

      const [rawStats, countryRankMap, trophiesMap] = await Promise.all([
        this.loadSeasonPlayerStats(worldId, seasonId),
        this.loadCountryRankMap(worldId),
        this.loadChampionTrophiesMap(seasonId),
      ]);

      if (rawStats.length === 0) {
        return {
          awardsGiven: [],
          totalAwardsProcessed: 0,
          worldXiCount: 0,
          competitionAwardsProcessed: 0,
          message: 'Chưa có dữ liệu thống kê cầu thủ cho mùa này',
        };
      }

      const weightRows = this.mapToWeightRows(rawStats, Boolean(options.playersAlreadyAged));
      const profiles = aggregateGlobalPlayerProfiles(weightRows, countryRankMap, trophiesMap);

      // Prepare all awards & winners in memory first (eliminates N+1 DB queries)
      const awardDefsToEnsure: Array<{
        categoryId: bigint;
        code: string;
        name: string;
        frequency: string;
        trophyUrl?: string | null;
      }> = [];

      const pendingWinners: Array<{
        awardCode: string;
        countryId: bigint | null;
        entries: Array<{ playerId: bigint; clubId: bigint | null; rank: number; score: number }>;
      }> = [];

      const awardsGiven: any[] = [];

      // 1. 5 Global Individual Awards (Top 3, strict minAppearances)
      for (const def of GLOBAL_AWARD_DEFINITIONS) {
        const catId = def.categoryCode === 'INDIVIDUAL_YOUTH' ? catYouth.id : catGlobal.id;
        awardDefsToEnsure.push({
          categoryId: catId,
          code: def.code,
          name: def.name,
          frequency: def.frequency,
          trophyUrl: def.trophyUrl,
        });

        const top3 = rankGlobalAward(profiles, def.code, 3);
        pendingWinners.push({
          awardCode: def.code,
          countryId: null,
          entries: top3.map((item) => ({
            playerId: item.profile.playerId,
            clubId: item.profile.clubId,
            rank: item.rank,
            score: item.score,
          })),
        });

        if (top3[0]) {
          awardsGiven.push({
            awardCode: def.code,
            awardName: def.name,
            winner: {
              playerId: top3[0].profile.playerId.toString(),
              playerName: top3[0].profile.playerName,
              clubName: top3[0].profile.clubName,
              score: top3[0].primaryStatText,
            },
          });
        }
      }

      // 2. FIFPro World XI (11 slots, rank 1..11)
      awardDefsToEnsure.push({
        categoryId: catTeam.id,
        code: TEAM_AWARD_CODE,
        name: 'FIFPro World XI (Đội Hình Tiêu Biểu Thế Giới)',
        frequency: 'YEARLY',
        trophyUrl: '/assets/trophies/world_xi.png',
      });
      const xiSlots = selectWorldXi(profiles);
      const xiEntries = xiSlots
        .filter((s) => s.profile != null)
        .map((s) => ({
          playerId: s.profile!.playerId,
          clubId: s.profile!.clubId,
          rank: s.slotRank,
          score: s.score,
        }));
      pendingWinners.push({
        awardCode: TEAM_AWARD_CODE,
        countryId: null,
        entries: xiEntries,
      });

      // 3. Competition-level awards (Top 1 only across Golden Boot, Playmaker, Best Player)
      const byCompetitionSeason = new Map<
        string,
        {
          baseName: string;
          countryId: bigint | null;
          competitionType: string;
          rows: CompetitionPlayerStatInput[];
        }
      >();

      for (const stat of rawStats) {
        const cs = stat.competition_seasons;
        if (!cs) continue;
        const comp = cs.competitions;
        const ct = String(comp?.competition_type || '').toUpperCase();
        if (ct === 'FRIENDLY') continue;

        const csKey = cs.id.toString();
        let bucket = byCompetitionSeason.get(csKey);
        if (!bucket) {
          const baseName = buildCompetitionAwardBaseName({
            competitionSeasonName: cs.name,
            competitionName: comp?.name,
            countryName: cs.countries?.name,
            confederationName: cs.confederations?.short_name || cs.confederations?.name,
            competitionType: comp?.competition_type,
            tier: comp?.tier,
          });
          bucket = {
            baseName,
            countryId: cs.country_id ?? null,
            competitionType: ct,
            rows: [],
          };
          byCompetitionSeason.set(csKey, bucket);
        }

        const playerName =
          `${stat.players?.first_name || ''} ${stat.players?.last_name || ''}`.trim() ||
          `Player #${stat.player_id}`;

        bucket.rows.push({
          playerId: stat.player_id,
          playerName,
          photoUrl: stat.players?.photo_url ?? null,
          clubId: stat.club_id ?? null,
          clubName: stat.clubs?.name || 'Unknown',
          clubLogoUrl: stat.clubs?.logo_url ?? null,
          appearances: Number(stat.appearances || 0),
          goals: Number(stat.goals || 0),
          assists: Number(stat.assists || 0),
          motm: Number(stat.motm || 0),
          averageRating: Number(stat.average_rating || 0),
        });
      }

      let competitionAwardsProcessed = 0;
      const c1MvpCandidates: Array<{
        winner: NonNullable<ReturnType<typeof rankCompetitionAwards>['bestPlayer']>;
      }> = [];
      const wcMvpCandidates: Array<{
        winner: NonNullable<ReturnType<typeof rankCompetitionAwards>['bestPlayer']>;
      }> = [];

      for (const bucket of byCompetitionSeason.values()) {
        const ranked = rankCompetitionAwards(bucket.rows);
        const entries: Array<{ metric: CompetitionAwardMetric; winner: typeof ranked.topScorer }> = [
          { metric: 'GOLDEN_BOOT', winner: ranked.topScorer },
          { metric: 'PLAYMAKER', winner: ranked.topAssists },
          { metric: 'BEST_PLAYER', winner: ranked.bestPlayer },
        ];

        for (const { metric, winner } of entries) {
          if (!winner) continue;
          const { code, name } = buildCompetitionAwardKey(bucket.baseName, metric);
          awardDefsToEnsure.push({
            categoryId: catCompetition.id,
            code,
            name,
            frequency: 'SEASONAL',
            trophyUrl: null,
          });
          pendingWinners.push({
            awardCode: code,
            countryId: bucket.countryId,
            entries: [
              {
                playerId: winner.playerId,
                clubId: winner.clubId,
                rank: 1,
                score: winner.score,
              },
            ],
          });
          competitionAwardsProcessed++;
        }

        if (bucket.competitionType === 'CONTINENTAL_CLUB_C1' && ranked.bestPlayer) {
          c1MvpCandidates.push({ winner: ranked.bestPlayer });
        }
        if (bucket.competitionType === 'WORLD_NATIONAL' && ranked.bestPlayer) {
          wcMvpCandidates.push({ winner: ranked.bestPlayer });
        }
      }

      if (c1MvpCandidates.length > 0) {
        c1MvpCandidates.sort((a, b) => b.winner.score - a.winner.score);
        const bestC1 = c1MvpCandidates[0].winner;
        awardDefsToEnsure.push({
          categoryId: catTournamentMvp.id,
          code: 'C1_BEST_PLAYER',
          name: 'UEFA/AFC C1 Player of the Season (Cầu Thủ Xuất Sắc Nhất C1)',
          frequency: 'SEASONAL',
          trophyUrl: '/assets/trophies/c1_mvp.png',
        });
        pendingWinners.push({
          awardCode: 'C1_BEST_PLAYER',
          countryId: null,
          entries: [{ playerId: bestC1.playerId, clubId: bestC1.clubId, rank: 1, score: bestC1.score }],
        });
      }

      if (wcMvpCandidates.length > 0) {
        wcMvpCandidates.sort((a, b) => b.winner.score - a.winner.score);
        const bestWc = wcMvpCandidates[0].winner;
        awardDefsToEnsure.push({
          categoryId: catTournamentMvp.id,
          code: 'WORLD_CUP_GOLDEN_BALL',
          name: 'World Cup Golden Ball (Quả Bóng Vàng World Cup)',
          frequency: 'SEASONAL',
          trophyUrl: '/assets/trophies/wc_golden_ball.png',
        });
        pendingWinners.push({
          awardCode: 'WORLD_CUP_GOLDEN_BALL',
          countryId: null,
          entries: [{ playerId: bestWc.playerId, clubId: bestWc.clubId, rank: 1, score: bestWc.score }],
        });
      }

      // Batch ensure all awards & editions (reduces ~2,000 queries to ~6)
      const awardsByCode = await this.ensureAwardsBatch(awardDefsToEnsure);

      const editionRequests: Array<{ awardId: bigint; countryId: bigint | null }> = [];
      for (const pw of pendingWinners) {
        const award = awardsByCode.get(pw.awardCode);
        if (!award) continue;
        editionRequests.push({ awardId: award.id, countryId: pw.countryId });
      }
      const editionIdByKey = await this.ensureEditionsBatch(
        seasonId,
        periodStart,
        periodEnd,
        editionRequests,
      );

      const keyOf = (awardId: bigint, countryId: bigint | null) =>
        `${awardId.toString()}:${countryId ? countryId.toString() : 'null'}`;

      const affectedEditionIds = new Set<bigint>();
      const playerAwardsBatch: Array<{
        award_edition_id: bigint;
        player_id: bigint;
        club_id: bigint | null;
        rank: number;
        score: number;
        awarded_at: Date;
      }> = [];
      const nomineesBatch: Array<{
        award_edition_id: bigint;
        player_id: bigint;
        club_id: bigint | null;
        rank: number;
        score: number;
      }> = [];

      for (const pw of pendingWinners) {
        const award = awardsByCode.get(pw.awardCode);
        if (!award) continue;
        const editionId = editionIdByKey.get(keyOf(award.id, pw.countryId));
        if (!editionId) continue;
        affectedEditionIds.add(editionId);

        for (const e of pw.entries) {
          playerAwardsBatch.push({
            award_edition_id: editionId,
            player_id: e.playerId,
            club_id: e.clubId,
            rank: e.rank,
            score: e.score,
            awarded_at: awardedAt,
          });
          nomineesBatch.push({
            award_edition_id: editionId,
            player_id: e.playerId,
            club_id: e.clubId,
            rank: e.rank,
            score: e.score,
          });
        }
      }

      const persistBatches = async (tx: any) => {
        if (options.replaceExisting && affectedEditionIds.size > 0) {
          const ids = Array.from(affectedEditionIds);
          if (typeof tx.player_awards?.deleteMany === 'function') {
            await tx.player_awards.deleteMany({ where: { award_edition_id: { in: ids } } });
          }
          if (typeof tx.award_nominees?.deleteMany === 'function') {
            await tx.award_nominees.deleteMany({ where: { award_edition_id: { in: ids } } });
          }
        }
        const CHUNK = 500;
        for (let i = 0; i < playerAwardsBatch.length; i += CHUNK) {
          await tx.player_awards.createMany({
            data: playerAwardsBatch.slice(i, i + CHUNK),
            skipDuplicates: true,
          });
        }
        for (let i = 0; i < nomineesBatch.length; i += CHUNK) {
          await tx.award_nominees.createMany({
            data: nomineesBatch.slice(i, i + CHUNK),
            skipDuplicates: true,
          });
        }
      };

      if (options.replaceExisting && typeof (this.prisma as any).$transaction === 'function') {
        await this.prisma.$transaction(async (tx) => persistBatches(tx));
      } else {
        await persistBatches(this.prisma);
      }

      this.invalidateWorldCache(worldId);

      this.logger.log(
        `[processSeasonAwards] World ${worldId} Season #${completedSeason.season_number ?? seasonId}: ` +
          `${awardsGiven.length} global awards, ${xiEntries.length} World XI slots, ${competitionAwardsProcessed} competition awards.`,
      );

      return {
        awardsGiven,
        totalAwardsProcessed: awardsGiven.length,
        worldXiCount: xiEntries.length,
        competitionAwardsProcessed,
      };
    } finally {
      this.activeSeasonLocks.delete(lockKey);
    }
  }

  getCatalog() {
    return {
      global: GLOBAL_AWARD_DEFINITIONS.map((d) => ({
        code: d.code,
        name: d.name,
        category: d.categoryCode,
        frequency: d.frequency,
        trophyUrl: d.trophyUrl,
        metricLabel: d.metricLabel,
      })),
      team: {
        code: TEAM_AWARD_CODE,
        name: 'FIFPro World XI (Đội Hình Tiêu Biểu Thế Giới)',
        category: 'TEAM_AWARDS',
        frequency: 'YEARLY',
        trophyUrl: '/assets/trophies/world_xi.png',
        formation: '4-3-3',
      },
    };
  }

  private async getCurrentSeason(worldId: bigint) {
    const active = await this.prisma.seasons.findFirst({
      where: { world_id: worldId, status: 'ACTIVE' },
      orderBy: { season_number: 'desc' },
    });
    if (active) return active;
    return this.prisma.seasons.findFirst({
      where: { world_id: worldId },
      orderBy: { season_number: 'desc' },
    });
  }

  private getAliasCodesFor(canonicalCode: string): string[] {
    const codes = new Set<string>([canonicalCode]);
    for (const [legacy, target] of Object.entries(LEGACY_AWARD_ALIASES)) {
      if (target === canonicalCode) {
        codes.add(legacy);
      }
    }
    return Array.from(codes);
  }

  async getAwardOverview(worldId: bigint, rawCode: string) {
    const canonicalCode = normalizeAwardCode(rawCode) as GlobalAwardCode;
    const def = GLOBAL_AWARD_DEFINITIONS.find((d) => d.code === canonicalCode);
    if (!def) {
      throw new NotFoundException(`Không tìm thấy giải thưởng toàn cầu với mã ${rawCode}`);
    }

    const currentSeason = await this.getCurrentSeason(worldId);

    // 1. Live Top 3 for current season (allow min 1 appearance early in an active season if < 3 qualify)
    let currentTop3: AwardPlayerEntryDto[] = [];
    if (currentSeason) {
      const profiles = await this.getCachedSeasonGlobalProfiles(worldId, currentSeason.id);
      let ranked = rankGlobalAward(profiles, canonicalCode, 3);
      if (ranked.length < 3 && currentSeason.status === 'ACTIVE') {
        ranked = rankGlobalAward(profiles, canonicalCode, 3, { minAppearancesOverride: 1 });
      }
      currentTop3 = ranked.map((r) => ({
        rank: r.rank,
        playerId: r.profile.playerId.toString(),
        playerName: r.profile.playerName,
        photoUrl: r.profile.photoUrl,
        clubId: r.profile.clubId ? r.profile.clubId.toString() : null,
        clubName: r.profile.clubName,
        clubLogoUrl: r.profile.clubLogoUrl,
        score: r.score,
        primaryStatText: r.primaryStatText,
      }));
    }

    // 2. Historical winners table (Season x Top 1 / Top 2 / Top 3)
    const lookupCodes = this.getAliasCodesFor(canonicalCode);
    const editions = await this.prisma.award_editions.findMany({
      where: {
        awards: { code: { in: lookupCodes } },
        seasons: { world_id: worldId },
        ...(currentSeason && currentSeason.status === 'ACTIVE'
          ? { season_id: { not: currentSeason.id } }
          : {}),
      },
      include: {
        seasons: { select: { id: true, season_number: true, name: true } },
        player_awards: {
          where: { rank: { in: [1, 2, 3] } },
          orderBy: { rank: 'asc' },
          include: {
            players: { select: { id: true, first_name: true, last_name: true, photo_url: true } },
            clubs: { select: { id: true, name: true, logo_url: true } },
          },
        },
      },
      orderBy: { seasons: { season_number: 'desc' } },
    });

    const historyBySeason = new Map<
      number,
      {
        seasonId: string;
        seasonNumber: number;
        top1: AwardPlayerEntryDto | null;
        top2: AwardPlayerEntryDto | null;
        top3: AwardPlayerEntryDto | null;
      }
    >();

    for (const ed of editions) {
      const sNum = ed.seasons.season_number;
      let row = historyBySeason.get(sNum);
      if (!row) {
        row = {
          seasonId: ed.seasons.id.toString(),
          seasonNumber: sNum,
          top1: null,
          top2: null,
          top3: null,
        };
        historyBySeason.set(sNum, row);
      }

      for (const pa of ed.player_awards) {
        const entry: AwardPlayerEntryDto = {
          rank: pa.rank,
          playerId: pa.player_id.toString(),
          playerName:
            `${pa.players?.first_name || ''} ${pa.players?.last_name || ''}`.trim() ||
            `Player #${pa.player_id}`,
          photoUrl: pa.players?.photo_url ?? null,
          clubId: pa.club_id ? pa.club_id.toString() : null,
          clubName: pa.clubs?.name || 'Free Agent',
          clubLogoUrl: pa.clubs?.logo_url ?? null,
          score: Number(pa.score || 0),
          primaryStatText: `${Number(pa.score || 0).toFixed(1)} đ`,
        };
        if (pa.rank === 1 && !row.top1) row.top1 = entry;
        if (pa.rank === 2 && !row.top2) row.top2 = entry;
        if (pa.rank === 3 && !row.top3) row.top3 = entry;
      }
    }

    const history = Array.from(historyBySeason.values()).sort(
      (a, b) => b.seasonNumber - a.seasonNumber,
    );

    return {
      award: {
        code: def.code,
        name: def.name,
        category: def.categoryCode,
        trophyUrl: def.trophyUrl,
        metricLabel: def.metricLabel,
      },
      currentSeason: currentSeason
        ? {
            seasonId: currentSeason.id.toString(),
            seasonNumber: currentSeason.season_number,
            isFinalized: currentSeason.status !== 'ACTIVE',
            top3: currentTop3,
          }
        : null,
      history,
    };
  }

  async getWorldXi(worldId: bigint, requestedSeasonId?: bigint | null) {
    const currentSeason = await this.getCurrentSeason(worldId);

    const historicalEditions = await this.prisma.award_editions.findMany({
      where: {
        awards: { code: TEAM_AWARD_CODE },
        seasons: { world_id: worldId },
      },
      include: {
        seasons: { select: { id: true, season_number: true, status: true } },
      },
      orderBy: { seasons: { season_number: 'desc' } },
    });

    const seasonsMap = new Map<string, { seasonId: string; seasonNumber: number; isCurrent: boolean }>();
    if (currentSeason) {
      seasonsMap.set(currentSeason.id.toString(), {
        seasonId: currentSeason.id.toString(),
        seasonNumber: currentSeason.season_number,
        isCurrent: true,
      });
    }
    for (const ed of historicalEditions) {
      const sId = ed.seasons.id.toString();
      if (!seasonsMap.has(sId)) {
        seasonsMap.set(sId, {
          seasonId: sId,
          seasonNumber: ed.seasons.season_number,
          isCurrent: false,
        });
      }
    }

    const seasons = Array.from(seasonsMap.values()).sort((a, b) => b.seasonNumber - a.seasonNumber);
    const targetSeasonId = requestedSeasonId ?? currentSeason?.id ?? null;
    const isCurrent = Boolean(
      currentSeason && targetSeasonId === currentSeason.id && currentSeason.status === 'ACTIVE',
    );

    let slots = WORLD_XI_SLOTS.map((s) => ({
      slotRank: s.slotRank,
      slotCode: s.slotCode,
      line: s.line,
      x: s.x,
      y: s.y,
      player: null as AwardPlayerEntryDto | null,
    }));

    if (targetSeasonId && isCurrent) {
      const profiles = await this.getCachedSeasonGlobalProfiles(worldId, targetSeasonId);
      const selected = selectWorldXi(profiles);
      slots = selected.map((s) => ({
        slotRank: s.slotRank,
        slotCode: s.slotCode,
        line: s.line,
        x: s.x,
        y: s.y,
        player: s.profile
          ? {
              rank: s.slotRank,
              playerId: s.profile.playerId.toString(),
              playerName: s.profile.playerName,
              photoUrl: s.profile.photoUrl,
              clubId: s.profile.clubId ? s.profile.clubId.toString() : null,
              clubName: s.profile.clubName,
              clubLogoUrl: s.profile.clubLogoUrl,
              score: s.score,
              primaryStatText: `${s.profile.rawAvgRating.toFixed(2)} TB`,
            }
          : null,
      }));
    } else if (targetSeasonId) {
      const edition = await this.prisma.award_editions.findFirst({
        where: {
          awards: { code: TEAM_AWARD_CODE },
          season_id: targetSeasonId,
          seasons: { world_id: worldId },
        },
        include: {
          player_awards: {
            orderBy: { rank: 'asc' },
            include: {
              players: { select: { id: true, first_name: true, last_name: true, photo_url: true } },
              clubs: { select: { id: true, name: true, logo_url: true } },
            },
          },
        },
      });

      if (edition) {
        const byRank = new Map<number, (typeof edition.player_awards)[number]>();
        for (const pa of edition.player_awards) {
          byRank.set(pa.rank, pa);
        }
        slots = WORLD_XI_SLOTS.map((s) => {
          const pa = byRank.get(s.slotRank);
          return {
            slotRank: s.slotRank,
            slotCode: s.slotCode,
            line: s.line,
            x: s.x,
            y: s.y,
            player: pa
              ? {
                  rank: pa.rank,
                  playerId: pa.player_id.toString(),
                  playerName:
                    `${pa.players?.first_name || ''} ${pa.players?.last_name || ''}`.trim() ||
                    `Player #${pa.player_id}`,
                  photoUrl: pa.players?.photo_url ?? null,
                  clubId: pa.club_id ? pa.club_id.toString() : null,
                  clubName: pa.clubs?.name || 'Free Agent',
                  clubLogoUrl: pa.clubs?.logo_url ?? null,
                  score: Number(pa.score || 0),
                  primaryStatText: `${Number(pa.score || 0).toFixed(1)} đ`,
                }
              : null,
          };
        });
      }
    }

    const selectedSeasonMeta =
      seasons.find((s) => targetSeasonId && s.seasonId === targetSeasonId.toString()) ||
      seasons[0] ||
      null;

    return {
      formation: '4-3-3',
      seasons,
      selectedSeason: selectedSeasonMeta,
      slots,
    };
  }

  async getCompetitionAwardsHistory(
    worldId: bigint,
    params: {
      competitionId?: bigint | null;
      countryId?: bigint | null;
      competitionName?: string | null;
    },
  ) {
    let baseName = params.competitionName?.trim().slice(0, 150) || '';

    if (!baseName && params.competitionId) {
      const compMeta =
        typeof (this.prisma.competitions as any)?.findUnique === 'function'
          ? await this.prisma.competitions.findUnique({
              where: { id: params.competitionId },
              include: { confederations: { select: { id: true, short_name: true, name: true } } },
            })
          : null;

      const isContinental = String(compMeta?.scope || '').toUpperCase() === 'CONTINENTAL';
      let confederationId: bigint | null = compMeta?.confederation_id ?? null;
      let countryRow: { name: string; confederation_id: bigint | null } | null = null;

      if (params.countryId && typeof (this.prisma.countries as any)?.findUnique === 'function') {
        countryRow = await this.prisma.countries.findUnique({
          where: { id: params.countryId },
          select: {
            name: true,
            confederation_id: true,
          },
        });
        if (isContinental && countryRow?.confederation_id) {
          confederationId = countryRow.confederation_id;
        }
      }

      const csWhere: any = {
        competition_id: params.competitionId,
        seasons: { world_id: worldId },
      };
      if (isContinental) {
        if (confederationId) {
          csWhere.confederation_id = confederationId;
        }
      } else if (params.countryId) {
        csWhere.country_id = params.countryId;
      }

      const latestCs = await this.prisma.competition_seasons.findFirst({
        where: csWhere,
        include: {
          competitions: { select: { name: true, competition_type: true, tier: true } },
          countries: { select: { name: true } },
          confederations: { select: { short_name: true, name: true } },
        },
        orderBy: { id: 'desc' },
      });

      if (latestCs) {
        baseName = buildCompetitionAwardBaseName({
          competitionSeasonName: latestCs.name,
          competitionName: latestCs.competitions?.name,
          countryName: latestCs.countries?.name,
          confederationName: latestCs.confederations?.short_name || latestCs.confederations?.name,
          competitionType: latestCs.competitions?.competition_type,
          tier: latestCs.competitions?.tier,
        });
      } else if (compMeta) {
        let confedName =
          compMeta.confederations?.short_name || compMeta.confederations?.name || null;
        if (
          !confedName &&
          confederationId &&
          typeof (this.prisma.confederations as any)?.findUnique === 'function'
        ) {
          const confedRow = await this.prisma.confederations.findUnique({
            where: { id: confederationId },
            select: { short_name: true, name: true },
          });
          confedName = confedRow?.short_name || confedRow?.name || null;
        }
        baseName = buildCompetitionAwardBaseName({
          competitionName: compMeta.name,
          countryName: countryRow?.name,
          confederationName: confedName,
          competitionType: compMeta.competition_type,
          tier: compMeta.tier,
        });
      }
    }

    if (!baseName) {
      return { competitionName: '', seasons: [] };
    }

    const gb = buildCompetitionAwardKey(baseName, 'GOLDEN_BOOT');
    const pm = buildCompetitionAwardKey(baseName, 'PLAYMAKER');
    const bp = buildCompetitionAwardKey(baseName, 'BEST_PLAYER');

    const editions = await this.prisma.award_editions.findMany({
      where: {
        awards: { code: { in: [gb.code, pm.code, bp.code] } },
        seasons: { world_id: worldId },
      },
      include: {
        awards: { select: { code: true } },
        seasons: { select: { id: true, season_number: true } },
        player_awards: {
          where: { rank: 1 },
          take: 1,
          include: {
            players: { select: { id: true, first_name: true, last_name: true, photo_url: true } },
            clubs: { select: { id: true, name: true, logo_url: true } },
          },
        },
      },
      orderBy: { seasons: { season_number: 'desc' } },
    });

    const bySeason = new Map<
      number,
      {
        seasonId: string;
        seasonNumber: number;
        topScorer: AwardPlayerEntryDto | null;
        topAssists: AwardPlayerEntryDto | null;
        bestPlayer: AwardPlayerEntryDto | null;
      }
    >();

    for (const ed of editions) {
      const winner = ed.player_awards[0];
      if (!winner) continue;
      const sNum = ed.seasons.season_number;
      let row = bySeason.get(sNum);
      if (!row) {
        row = {
          seasonId: ed.seasons.id.toString(),
          seasonNumber: sNum,
          topScorer: null,
          topAssists: null,
          bestPlayer: null,
        };
        bySeason.set(sNum, row);
      }

      const code = ed.awards.code;
      const scoreNum = Number(winner.score || 0);
      const statText =
        code === gb.code
          ? `${Math.round(scoreNum)} bàn`
          : code === pm.code
            ? `${Math.round(scoreNum)} kiến tạo`
            : `${scoreNum.toFixed(1)} đ`;

      const dto: AwardPlayerEntryDto = {
        rank: 1,
        playerId: winner.player_id.toString(),
        playerName:
          `${winner.players?.first_name || ''} ${winner.players?.last_name || ''}`.trim() ||
          `Player #${winner.player_id}`,
        photoUrl: winner.players?.photo_url ?? null,
        clubId: winner.club_id ? winner.club_id.toString() : null,
        clubName: winner.clubs?.name || 'Free Agent',
        clubLogoUrl: winner.clubs?.logo_url ?? null,
        score: scoreNum,
        primaryStatText: statText,
      };

      if (code === gb.code) row.topScorer = dto;
      else if (code === pm.code) row.topAssists = dto;
      else if (code === bp.code) row.bestPlayer = dto;
    }

    return {
      competitionName: baseName,
      seasons: Array.from(bySeason.values()).sort((a, b) => b.seasonNumber - a.seasonNumber),
    };
  }
}
