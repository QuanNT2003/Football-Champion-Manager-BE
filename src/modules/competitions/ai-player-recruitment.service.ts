import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { GAME_TIME_ZONE } from '@/common/match-schedule';
import { parseOptionalPositiveBigInt } from '@/common/pipes/parse-bigint.pipe';
import { PlayStyle, playerTacticsForCreate } from '@/common/player-play-styles';
import { evaluatePlayerWageFromDb } from '@/common/wage-valuation';
import { isYouthSquadType } from '../players/squad-limits';
import {
  AI_MIN_YOUTH_GK,
  AI_MIN_YOUTH_SIZE,
  allocateNextSquadNumber,
  classifyPositionCategory,
  computeContractEndDate,
  ELITE_AI_MAX_YOUTH_AGE,
  ELITE_AI_MIN_YOUTH_POTENTIAL,
  generateAiSeniorPlayerData,
  generateAiYouthPlayerData,
  normalizeAiClubProfile,
  normalizeClubTier,
  pickBalancedPosition,
  pickStaggeredPlayerRenewalSeasons,
  PositionLookup,
} from './ai-club-maintenance.rules';
import {
  AI_PLAYER_MAX_REJECTIONS_BEFORE_FALLBACK,
  AI_PLAYER_RECRUITMENT_CRON,
  AI_PLAYER_RECRUITMENT_MAX_AGE,
  AiFirstTeamPlayerSummary,
  AiYouthPromotionCandidate,
  buildAiPlayerOfferTerms,
  extractPrimaryPositionCategory,
  FreeAgentPlayerCandidate,
  planAiClubPositionShortages,
  planPostWindowYouthPromotions,
  PositionCategory,
  selectFreeAgentPlayerForOffer,
} from './ai-player-recruitment.rules';

const SQL_CHUNK_SIZE = 250;
const CLUB_BATCH_SIZE = 250;
const CREATE_CONCURRENCY = 16;

export interface AiPlayerRecruitmentSummary {
  worldId: string;
  seasonNumber: number | null;
  seasonDay: number | null;
  skipped: boolean;
  clubsChecked: number;
  clubsWithShortages: number;
  offersCreatedCount: number;
  skippedPendingOffersCount: number;
  fallbackGeneratedSeniorPlayersCount: number;
}

export interface AiPostWindowReconciliationSummary {
  worldId: string;
  seasonNumber: number;
  seasonDay: number;
  clubsChecked: number;
  promotedYouthCount: number;
  fallbackGeneratedSeniorPlayersCount: number;
}

@Injectable()
export class AiPlayerRecruitmentService {
  private readonly logger = new Logger(AiPlayerRecruitmentService.name);
  private running = false;
  private readonly runningWorlds = new Set<string>();

  constructor(private readonly prisma: PrismaService) {}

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
   * Independent daily cron running at 00:35 UTC during open transfer windows
   * (Days 1–2 and 18–19), after advanceDay/settleDay (00:00), AI staff (00:20),
   * and AI incoming transfer responses (00:30).
   */
  @Cron(AI_PLAYER_RECRUITMENT_CRON, {
    name: 'daily-ai-player-recruitment',
    timeZone: GAME_TIME_ZONE,
  })
  async runDailyCron() {
    if (this.running) return;
    this.running = true;
    try {
      const openTimelines = await this.prisma.server_timeline.findMany({
        where: {
          is_transfer_window_open: true,
          is_paused: false,
        },
        select: { world_id: true },
      });
      for (const { world_id } of openTimelines) {
        try {
          await this.runDailyRecruitmentForWorld(world_id);
        } catch (error) {
          this.logger.error(
            `[AiPlayerRecruitment] Lỗi tuyển cầu thủ tự do AI thế giới ${world_id}:`,
            error,
          );
        }
      }
    } catch (error) {
      this.logger.error('[AiPlayerRecruitment] Lỗi quét cron hằng ngày:', error);
    } finally {
      this.running = false;
    }
  }

  async runDailyRecruitmentForWorld(
    worldId: bigint,
    options?: { countryId?: string; random?: () => number },
  ): Promise<AiPlayerRecruitmentSummary> {
    const worldKey = worldId.toString();
    const empty: AiPlayerRecruitmentSummary = {
      worldId: worldKey,
      seasonNumber: null,
      seasonDay: null,
      skipped: true,
      clubsChecked: 0,
      clubsWithShortages: 0,
      offersCreatedCount: 0,
      skippedPendingOffersCount: 0,
      fallbackGeneratedSeniorPlayersCount: 0,
    };

    if (this.runningWorlds.has(worldKey)) return empty;
    this.runningWorlds.add(worldKey);

    try {
      const season = await this.prisma.seasons.findFirst({
        where: { world_id: worldId, status: 'ACTIVE' },
        orderBy: { season_number: 'desc' },
      });
      if (!season) return empty;

      const timeline =
        typeof this.prisma.server_timeline?.findUnique === 'function'
          ? await this.prisma.server_timeline.findUnique({ where: { world_id: worldId } })
          : null;

      if (timeline?.is_paused) {
        return { ...empty, seasonNumber: season.season_number, seasonDay: timeline.season_day };
      }

      const isWindowOpen =
        timeline?.is_transfer_window_open ?? Boolean(season.is_transfer_window_open);
      if (!isWindowOpen) {
        return {
          ...empty,
          seasonNumber: season.season_number,
          seasonDay: timeline?.season_day ?? season.current_day ?? 1,
        };
      }

      const seasonDay = timeline?.season_day ?? season.current_day ?? 1;
      const totalDays = season.total_days || 36;
      const referenceDate = timeline?.real_date ? new Date(timeline.real_date) : new Date();

      return await this.ensureAiClubsFreeAgentOffers(
        worldId,
        {
          seasonId: season.id,
          seasonNumber: season.season_number,
          seasonDay,
          totalDays,
          referenceDate,
        },
        options,
      );
    } finally {
      this.runningWorlds.delete(worldKey);
    }
  }

  /**
   * Scans unowned AI clubs (`owner_user_id IS NULL`) for First Team positional & size shortages
   * (GK / DEF / MID / ATT) and submits competitive Free Agent `transfer_offers` so AI clubs
   * compete with each other and with human clubs during `FreeAgentTransfersService.settleDay`.
   *
   * Falls back to generating a senior player ONLY when a club is below the critical floor
   * (GK < 2 or First Team < 20) and no eligible Free Agent exists in the market (or after
   * repeated rejections in the same season).
   */
  async ensureAiClubsFreeAgentOffers(
    worldId: bigint,
    context: {
      seasonId: bigint;
      seasonNumber: number;
      seasonDay: number;
      totalDays: number;
      referenceDate?: Date;
    },
    options?: {
      countryId?: string;
      random?: () => number;
      allowFallbackGeneration?: boolean;
    },
  ): Promise<AiPlayerRecruitmentSummary> {
    const random = options?.random ?? Math.random;
    // During open transfer windows, default to bidding Free Agents without immediate fallback generation;
    // post-window reconciliation promotes youth first and only generates fallbacks if still below floor.
    const allowFallbackGeneration = options?.allowFallbackGeneration === true;
    const summary: AiPlayerRecruitmentSummary = {
      worldId: worldId.toString(),
      seasonNumber: context.seasonNumber,
      seasonDay: context.seasonDay,
      skipped: false,
      clubsChecked: 0,
      clubsWithShortages: 0,
      offersCreatedCount: 0,
      skippedPendingOffersCount: 0,
      fallbackGeneratedSeniorPlayersCount: 0,
    };

    if (
      typeof this.prisma.clubs?.findMany !== 'function' ||
      typeof this.prisma.players?.findMany !== 'function'
    ) {
      return summary;
    }

    const countryFilterId = parseOptionalPositiveBigInt(options?.countryId, 'ID quốc gia') ?? null;

    const unownedClubs = await this.prisma.clubs.findMany({
      where: {
        world_id: worldId,
        owner_user_id: null,
        ...(countryFilterId ? { country_id: countryFilterId } : {}),
      },
      select: {
        id: true,
        country_id: true,
        reputation: true,
        ai_profile: true,
        competitions: { select: { tier: true } },
      },
      orderBy: [{ reputation: 'desc' }, { id: 'asc' }],
    });

    if (unownedClubs.length === 0) return summary;
    summary.clubsChecked = unownedClubs.length;

    // Preload ALL eligible Free Agent players (including those with human bids so AI competes fairly!)
    const [currency, positions, playStyles, rawFreeAgents] = await Promise.all([
      typeof this.prisma.currencies?.findFirst === 'function'
        ? this.prisma.currencies.findFirst({
            where: { code: 'CASH', is_active: true },
            orderBy: { id: 'asc' },
          })
        : Promise.resolve(null),
      typeof this.prisma.positions?.findMany === 'function'
        ? this.prisma.positions.findMany({ select: { id: true, code: true }, orderBy: { id: 'asc' } })
        : Promise.resolve([]),
      typeof this.prisma.play_styles?.findMany === 'function'
        ? this.prisma.play_styles.findMany({ orderBy: { id: 'asc' } })
        : Promise.resolve([]),
      this.prisma.players.findMany({
        where: {
          world_id: worldId,
          is_retired: false,
          current_club_id: null,
          age: { lte: AI_PLAYER_RECRUITMENT_MAX_AGE },
          player_contracts: { none: { status: { in: ['ACTIVE', 'RETIRED'] } } },
        },
        select: {
          id: true,
          age: true,
          ovr: true,
          potential: true,
          reputation: true,
          nationality_id: true,
          player_mentality: { select: { greed: true } },
          player_positions: {
            select: { is_preferred: true, positions: { select: { code: true } } },
          },
        },
        orderBy: [{ ovr: 'desc' }, { id: 'asc' }],
        take: 25000,
      }),
    ]);

    const currencyId = currency?.id ?? 1n;
    const positionList: PositionLookup[] = positions.length
      ? positions
      : [
          { id: 1n, code: 'GK' },
          { id: 2n, code: 'CB' },
          { id: 3n, code: 'CM' },
          { id: 4n, code: 'ST' },
        ];

    const freeAgentPool: FreeAgentPlayerCandidate[] = rawFreeAgents.map((fa: any) => ({
      id: fa.id,
      age: fa.age,
      ovr: fa.ovr,
      potential: fa.potential || fa.ovr,
      reputation: fa.reputation || 1000,
      nationalityId: fa.nationality_id,
      positionCategory: extractPrimaryPositionCategory(fa.player_positions),
      greed: fa.player_mentality?.greed ?? 50,
    }));

    const canSendOffers = typeof this.prisma.transfer_offers?.createMany === 'function';
    // Shared bid count across batches so AI clubs spread bids across the pool while still competing (up to 3 per player)
    const bidCountByPlayerId = new Map<bigint, number>();
    const dbWageCache = new Map<bigint, { recommendedWage: number; minAcceptableWage: number } | null>();
    const startDate = context.referenceDate || new Date();

    for (const clubBatch of this.chunkArray(unownedClubs, CLUB_BATCH_SIZE)) {
      const batchClubIds = clubBatch.map((c) => c.id);

      const [batchPlayers, batchOffers] = await Promise.all([
        this.prisma.players.findMany({
          where: { current_club_id: { in: batchClubIds } },
          select: {
            id: true,
            current_club_id: true,
            squad_type: true,
            squad_number: true,
            player_positions: {
              select: { is_preferred: true, positions: { select: { code: true } } },
            },
          },
        }),
        typeof this.prisma.transfer_offers?.findMany === 'function'
          ? this.prisma.transfer_offers.findMany({
              where: {
                from_club_id: { in: batchClubIds },
                is_loan: false,
                status: { in: ['PENDING', 'REJECTED'] },
              },
              select: {
                id: true,
                from_club_id: true,
                to_club_id: true,
                player_id: true,
                status: true,
                season_number: true,
                players: {
                  select: {
                    is_retired: true,
                    current_club_id: true,
                    age: true,
                    player_positions: {
                      select: { is_preferred: true, positions: { select: { code: true } } },
                    },
                    player_contracts: {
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

      const playersByClub = new Map<bigint, AiFirstTeamPlayerSummary[]>();
      const usedFirstNumbersByClub = new Map<bigint, Set<number>>();
      for (const p of batchPlayers) {
        if (!p.current_club_id) continue;
        const cat = extractPrimaryPositionCategory(p.player_positions);
        const list = playersByClub.get(p.current_club_id) || [];
        list.push({ id: p.id, squadType: p.squad_type, positionCategory: cat });
        playersByClub.set(p.current_club_id, list);

        if (!isYouthSquadType(p.squad_type) && p.squad_number && p.squad_number > 0) {
          const set = usedFirstNumbersByClub.get(p.current_club_id) || new Set<number>();
          set.add(p.squad_number);
          usedFirstNumbersByClub.set(p.current_club_id, set);
        }
      }

      const pendingCategoriesByClub = new Map<bigint, PositionCategory[]>();
      const excludedPlayersByClub = new Map<bigint, Set<bigint>>();
      const rejectedCountByClubCat = new Map<string, number>();
      const stalePendingOfferIds: bigint[] = [];

      for (const offer of batchOffers as any[]) {
        const target = offer.players;
        const cat = extractPrimaryPositionCategory(target?.player_positions);
        const isFreeAgentOffer = offer.to_club_id == null;
        if (offer.status === 'PENDING') {
          const isStale =
            isFreeAgentOffer &&
            target != null &&
            (Boolean(target.is_retired) ||
              target.current_club_id != null ||
              (typeof target.age === 'number' && target.age > AI_PLAYER_RECRUITMENT_MAX_AGE) ||
              (Array.isArray(target.player_contracts) && target.player_contracts.length > 0));
          if (isStale) {
            if (offer.id != null) stalePendingOfferIds.push(offer.id);
            const ex = excludedPlayersByClub.get(offer.from_club_id) || new Set<bigint>();
            ex.add(offer.player_id);
            excludedPlayersByClub.set(offer.from_club_id, ex);
            continue;
          }
          // Count ALL pending non-loan offers (both Free Agent and paid market shopping) toward squad cap & position needs
          const cats = pendingCategoriesByClub.get(offer.from_club_id) || [];
          cats.push(cat);
          pendingCategoriesByClub.set(offer.from_club_id, cats);
          if (isFreeAgentOffer) {
            bidCountByPlayerId.set(
              offer.player_id,
              (bidCountByPlayerId.get(offer.player_id) || 0) + 1,
            );
          }
          const ex = excludedPlayersByClub.get(offer.from_club_id) || new Set<bigint>();
          ex.add(offer.player_id);
          excludedPlayersByClub.set(offer.from_club_id, ex);
        } else if (
          isFreeAgentOffer &&
          offer.status === 'REJECTED' &&
          (offer.season_number == null || offer.season_number === context.seasonNumber)
        ) {
          const key = `${offer.from_club_id.toString()}:${cat}`;
          rejectedCountByClubCat.set(key, (rejectedCountByClubCat.get(key) || 0) + 1);
          const ex = excludedPlayersByClub.get(offer.from_club_id) || new Set<bigint>();
          ex.add(offer.player_id);
          excludedPlayersByClub.set(offer.from_club_id, ex);
        }
      }

      if (
        stalePendingOfferIds.length > 0 &&
        typeof this.prisma.transfer_offers?.updateMany === 'function'
      ) {
        for (const chunk of this.chunkArray(stalePendingOfferIds, SQL_CHUNK_SIZE)) {
          await this.prisma.transfer_offers.updateMany({
            where: { id: { in: chunk }, status: 'PENDING' },
            data: { status: 'REJECTED' },
          });
        }
      }

      const offersToCreate: Prisma.transfer_offersCreateManyInput[] = [];
      const fallbackSeniorTasks: Array<{
        clubId: bigint;
        squadNumber: number;
        durationSeasons: number;
        spec: ReturnType<typeof generateAiSeniorPlayerData>;
      }> = [];

      for (const club of clubBatch) {
        const tier = normalizeClubTier(club.competitions?.tier);
        const roster = playersByClub.get(club.id) || [];
        const pendingCats = pendingCategoriesByClub.get(club.id) || [];
        const clubExcluded = excludedPlayersByClub.get(club.id) || new Set<bigint>();
        excludedPlayersByClub.set(club.id, clubExcluded);

        const shortagePlan = planAiClubPositionShortages(
          roster,
          pendingCats,
          (club as any).ai_profile,
        );
        summary.skippedPendingOffersCount += shortagePlan.pendingOfferCount;

        if (shortagePlan.needs.length === 0) continue;
        summary.clubsWithShortages++;

        const firstNums = usedFirstNumbersByClub.get(club.id) || new Set<number>();
        usedFirstNumbersByClub.set(club.id, firstNums);

        for (const need of shortagePlan.needs) {
          const rejectKey = `${club.id.toString()}:${need.category}`;
          const rejections = rejectedCountByClubCat.get(rejectKey) || 0;

          const candidate =
            canSendOffers &&
            (!need.isCriticalFloor || rejections < AI_PLAYER_MAX_REJECTIONS_BEFORE_FALLBACK)
              ? selectFreeAgentPlayerForOffer({
                  pool: freeAgentPool,
                  clubTier: tier,
                  clubCountryId: club.country_id,
                  category: need.category,
                  excludedPlayerIds: clubExcluded,
                  bidCountByPlayerId,
                })
              : null;

          if (candidate) {
            let dbValuation = dbWageCache.get(candidate.id);
            if (dbValuation === undefined) {
              const evaluated = await evaluatePlayerWageFromDb(this.prisma, candidate.id, {
                isFreeAgent: true,
              });
              dbValuation = evaluated
                ? {
                    recommendedWage: evaluated.recommendedWage,
                    minAcceptableWage: evaluated.minAcceptableWage,
                  }
                : null;
              dbWageCache.set(candidate.id, dbValuation);
            }
            const { proposedWage, contractYears } = buildAiPlayerOfferTerms(
              candidate,
              tier,
              random,
              dbValuation,
            );
            offersToCreate.push({
              player_id: candidate.id,
              from_club_id: club.id,
              to_club_id: null,
              transfer_type:
                candidate.nationalityId === club.country_id ? 'DOMESTIC' : 'INTERNATIONAL',
              offer_amount: 0,
              proposed_wage: proposedWage,
              contract_years: contractYears,
              currency_type: 'CASH',
              status: 'PENDING',
              season_number: context.seasonNumber,
              season_day: context.seasonDay,
              is_loan: false,
            });
            clubExcluded.add(candidate.id);
            bidCountByPlayerId.set(
              candidate.id,
              (bidCountByPlayerId.get(candidate.id) || 0) + 1,
            );
          } else if (allowFallbackGeneration && need.isCriticalFloor) {
            const matchingPositions = positionList.filter(
              (pos) => classifyPositionCategory(pos.code) === need.category,
            );
            const pos =
              matchingPositions.length > 0
                ? matchingPositions[Math.floor(random() * matchingPositions.length)]
                : pickBalancedPosition(
                    positionList,
                    need.category === 'GK',
                    {
                      DEF: shortagePlan.countsByCategory.DEF,
                      MID: shortagePlan.countsByCategory.MID,
                      ATT: shortagePlan.countsByCategory.ATT,
                    },
                    random,
                  );
            const spec = generateAiSeniorPlayerData(
              tier,
              club.country_id,
              context.seasonNumber,
              pos,
              playStyles as PlayStyle[],
              random,
            );
            fallbackSeniorTasks.push({
              clubId: club.id,
              squadNumber: allocateNextSquadNumber(firstNums),
              durationSeasons: pickStaggeredPlayerRenewalSeasons(spec.age, random),
              spec,
            });
          }
        }
      }

      if (offersToCreate.length > 0 && canSendOffers) {
        for (const chunk of this.chunkArray(offersToCreate, SQL_CHUNK_SIZE)) {
          const created = await this.prisma.transfer_offers.createMany({ data: chunk });
          summary.offersCreatedCount += created.count;
        }
      }

      if (fallbackSeniorTasks.length > 0 && typeof this.prisma.players?.create === 'function') {
        await this.runWithConcurrency(fallbackSeniorTasks, CREATE_CONCURRENCY, async (task) => {
          const { spec } = task;
          const tactics = playerTacticsForCreate(
            spec.tactics,
            playStyles as PlayStyle[],
            spec.positionCode,
          );
          await this.prisma.players.create({
            data: {
              world_id: worldId,
              nationality_id: spec.nationalityId,
              first_name: spec.firstName,
              last_name: spec.lastName,
              age: spec.age,
              ovr: spec.ovr,
              potential: spec.potential,
              reputation: spec.reputation,
              current_club_id: task.clubId,
              trained_club_id: null,
              squad_type: 'FIRST_TEAM',
              squad_number: task.squadNumber,
              birth_season: spec.birthSeason,
              birth_season_day: spec.birthSeasonDay,
              preferred_foot: spec.preferredFoot,
              height: spec.height,
              weight: spec.weight,
              photo_url: spec.photoUrl,
              market_value: spec.marketValue,
              player_attributes: { create: spec.attributes },
              player_mentality: { create: spec.mentality },
              player_tactics: { create: tactics },
              player_positions: {
                create: { position_id: spec.primaryPositionId, ability: 100, is_preferred: true },
              },
              player_status: {
                create: {
                  fitness: 100,
                  condition: 100,
                  morale: 70,
                  happiness: 70,
                  match_sharpness: 50,
                  form: 50,
                },
              },
              player_contracts: {
                create: {
                  club_id: task.clubId,
                  start_season_id: BigInt(context.seasonNumber),
                  start_season_day: context.seasonDay,
                  end_season_id: BigInt(context.seasonNumber + task.durationSeasons - 1),
                  end_season_day: context.totalDays,
                  start_date: startDate,
                  end_date: computeContractEndDate(
                    startDate,
                    task.durationSeasons,
                    context.totalDays,
                  ),
                  salary: spec.weeklyWage,
                  salary_currency_id: currencyId,
                  squad_role: 'ROTATION',
                  status: 'ACTIVE',
                  is_loan_contract: false,
                },
              },
              player_statistics: {
                create: { club_id: task.clubId, season_id: context.seasonId },
              },
            },
          });
          summary.fallbackGeneratedSeniorPlayersCount++;
        });
      }
    }

    if (summary.offersCreatedCount > 0 || summary.fallbackGeneratedSeniorPlayersCount > 0) {
      this.logger.log(
        `[AiPlayerRecruitment] World ${worldId} S${context.seasonNumber} D${context.seasonDay}: clubsChecked=${summary.clubsChecked}, clubsWithShortages=${summary.clubsWithShortages}, offersSent=${summary.offersCreatedCount}, fallbackGen=${summary.fallbackGeneratedSeniorPlayersCount}`,
      );
    }

    return summary;
  }

  /**
   * Runs right after a transfer window closes (Day 2 -> Day 3 and Day 19 -> Day 20),
   * once all Free Agent offers have settled and sales have completed:
   * 1. Checks which positions (`GK`/`DEF`/`MID`/`ATT`) or squad floors (`< 20`) each AI club still lacks.
   * 2. Promotes matching `YOUTH_U21` players to `FIRST_TEAM` (switching contract role `ACADEMY -> ROTATION`
   *    and assigning a new First Team shirt number) while keeping youth `>= 17` & `>= 2 GK`.
   * 3. Only if a club is STILL below critical floor (`GK < 2` or `< 20` First Team) after youth promotion,
   *    generates a fallback senior player so the club stays playable.
   */
  async reconcilePostTransferWindowSquads(
    worldId: bigint,
    context: {
      seasonId: bigint;
      seasonNumber: number;
      seasonDay: number;
      totalDays: number;
      referenceDate?: Date;
    },
    options?: { countryId?: string; random?: () => number },
  ): Promise<AiPostWindowReconciliationSummary> {
    const random = options?.random ?? Math.random;
    const summary: AiPostWindowReconciliationSummary = {
      worldId: worldId.toString(),
      seasonNumber: context.seasonNumber,
      seasonDay: context.seasonDay,
      clubsChecked: 0,
      promotedYouthCount: 0,
      fallbackGeneratedSeniorPlayersCount: 0,
    };

    if (
      typeof this.prisma.clubs?.findMany !== 'function' ||
      typeof this.prisma.players?.findMany !== 'function'
    ) {
      return summary;
    }

    const countryFilterId = parseOptionalPositiveBigInt(options?.countryId, 'ID quốc gia') ?? null;

    const unownedClubs = await this.prisma.clubs.findMany({
      where: {
        world_id: worldId,
        owner_user_id: null,
        ...(countryFilterId ? { country_id: countryFilterId } : {}),
      },
      select: {
        id: true,
        country_id: true,
        ai_profile: true,
        competitions: { select: { tier: true } },
      },
      orderBy: { id: 'asc' },
    });

    if (unownedClubs.length === 0) return summary;
    summary.clubsChecked = unownedClubs.length;

    const [currency, positions, playStyles] = await Promise.all([
      typeof this.prisma.currencies?.findFirst === 'function'
        ? this.prisma.currencies.findFirst({
            where: { code: 'CASH', is_active: true },
            orderBy: { id: 'asc' },
          })
        : Promise.resolve(null),
      typeof this.prisma.positions?.findMany === 'function'
        ? this.prisma.positions.findMany({ select: { id: true, code: true }, orderBy: { id: 'asc' } })
        : Promise.resolve([]),
      typeof this.prisma.play_styles?.findMany === 'function'
        ? this.prisma.play_styles.findMany({ orderBy: { id: 'asc' } })
        : Promise.resolve([]),
    ]);

    const currencyId = currency?.id ?? 1n;
    const positionList: PositionLookup[] = positions.length
      ? positions
      : [
          { id: 1n, code: 'GK' },
          { id: 2n, code: 'CB' },
          { id: 3n, code: 'CM' },
          { id: 4n, code: 'ST' },
        ];
    const startDate = context.referenceDate || new Date();

    for (const clubBatch of this.chunkArray(unownedClubs, CLUB_BATCH_SIZE)) {
      const batchClubIds = clubBatch.map((c) => c.id);
      const batchPlayers = await this.prisma.players.findMany({
        where: { current_club_id: { in: batchClubIds } },
        select: {
          id: true,
          current_club_id: true,
          age: true,
          ovr: true,
          potential: true,
          squad_type: true,
          squad_number: true,
          player_positions: {
            select: { is_preferred: true, positions: { select: { code: true } } },
          },
        },
      });

      const firstTeamByClub = new Map<bigint, AiFirstTeamPlayerSummary[]>();
      const youthByClub = new Map<bigint, AiYouthPromotionCandidate[]>();
      const usedFirstNumbersByClub = new Map<bigint, Set<number>>();

      for (const p of batchPlayers) {
        if (!p.current_club_id) continue;
        const cat = extractPrimaryPositionCategory(p.player_positions);
        if (isYouthSquadType(p.squad_type)) {
          const list = youthByClub.get(p.current_club_id) || [];
          list.push({
            id: p.id,
            age: p.age,
            ovr: p.ovr,
            potential: p.potential || p.ovr,
            positionCategory: cat,
          });
          youthByClub.set(p.current_club_id, list);
        } else if (p.squad_type !== 'RESERVES') {
          const list = firstTeamByClub.get(p.current_club_id) || [];
          list.push({ id: p.id, squadType: p.squad_type, positionCategory: cat });
          firstTeamByClub.set(p.current_club_id, list);
          if (p.squad_number && p.squad_number > 0) {
            const set = usedFirstNumbersByClub.get(p.current_club_id) || new Set<number>();
            set.add(p.squad_number);
            usedFirstNumbersByClub.set(p.current_club_id, set);
          }
        }
      }

      const promoteUpdates: Array<{ playerId: bigint; squadNumber: number }> = [];
      const fallbackSeniorTasks: Array<{
        clubId: bigint;
        squadNumber: number;
        durationSeasons: number;
        spec: ReturnType<typeof generateAiSeniorPlayerData>;
      }> = [];

      for (const club of clubBatch) {
        const tier = normalizeClubTier(club.competitions?.tier);
        const firstTeam = firstTeamByClub.get(club.id) || [];
        const youth = youthByClub.get(club.id) || [];
        const firstNums = usedFirstNumbersByClub.get(club.id) || new Set<number>();
        usedFirstNumbersByClub.set(club.id, firstNums);

        const plan = planPostWindowYouthPromotions(
          firstTeam,
          youth,
          AI_MIN_YOUTH_SIZE,
          AI_MIN_YOUTH_GK,
          (club as any).ai_profile,
        );

        for (const playerId of plan.promoteYouthIds) {
          promoteUpdates.push({
            playerId,
            squadNumber: allocateNextSquadNumber(firstNums),
          });
        }

        const catCounts: Record<'DEF' | 'MID' | 'ATT', number> = { DEF: 0, MID: 0, ATT: 0 };
        for (const p of firstTeam) {
          if (p.positionCategory !== 'GK') catCounts[p.positionCategory]++;
        }

        for (const need of plan.remainingCriticalNeeds) {
          const matchingPositions = positionList.filter(
            (pos) => classifyPositionCategory(pos.code) === need.category,
          );
          const pos =
            matchingPositions.length > 0
              ? matchingPositions[Math.floor(random() * matchingPositions.length)]
              : pickBalancedPosition(positionList, need.category === 'GK', catCounts, random);
          const cat = classifyPositionCategory(pos.code);
          if (cat !== 'GK') catCounts[cat]++;
          const spec = generateAiSeniorPlayerData(
            tier,
            club.country_id,
            context.seasonNumber,
            pos,
            playStyles as PlayStyle[],
            random,
          );
          fallbackSeniorTasks.push({
            clubId: club.id,
            squadNumber: allocateNextSquadNumber(firstNums),
            durationSeasons: pickStaggeredPlayerRenewalSeasons(spec.age, random),
            spec,
          });
        }

        // Elite AI post-window fallback: guarantee at least 1 high-potential youth signing/prospect per season
        if (normalizeAiClubProfile((club as any).ai_profile) === 'ELITE') {
          const remainingYouthCount = youth.length - plan.promoteYouthIds.length;
          if (remainingYouthCount < 21 && typeof this.prisma.players?.create === 'function') {
            const hasSeasonYouthTransfer =
              typeof this.prisma.transfers?.findFirst === 'function'
                ? Boolean(
                    await this.prisma.transfers.findFirst({
                      where: {
                        to_club_id: club.id,
                        season_id: context.seasonId,
                        players: {
                          age: { lte: ELITE_AI_MAX_YOUTH_AGE },
                          potential: { gte: ELITE_AI_MIN_YOUTH_POTENTIAL },
                        },
                      },
                      select: { id: true },
                    }),
                  )
                : false;
            const hasSeasonSignedProspect =
              !hasSeasonYouthTransfer && typeof this.prisma.player_contracts?.findFirst === 'function'
                ? Boolean(
                    await this.prisma.player_contracts.findFirst({
                      where: {
                        club_id: club.id,
                        status: 'ACTIVE',
                        start_season_id: BigInt(context.seasonNumber),
                        players: {
                          age: { lte: ELITE_AI_MAX_YOUTH_AGE },
                          potential: { gte: ELITE_AI_MIN_YOUTH_POTENTIAL },
                        },
                      },
                      select: { id: true },
                    }),
                  )
                : false;
            if (!hasSeasonYouthTransfer && !hasSeasonSignedProspect) {
              const youthPos = pickBalancedPosition(positionList, false, catCounts, random);
              const youthSpec = generateAiYouthPlayerData(
                tier,
                8,
                club.country_id,
                context.seasonNumber,
                youthPos,
                playStyles as PlayStyle[],
                random,
              );
              youthSpec.potential = Math.max(youthSpec.potential, ELITE_AI_MIN_YOUTH_POTENTIAL);
              const youthTactics = playerTacticsForCreate(
                youthSpec.tactics,
                playStyles as PlayStyle[],
                youthSpec.positionCode,
              );
              const youthContractStart = context.referenceDate ?? new Date();
              const youthSeasonDays = context.totalDays || 36;
              await this.prisma.players.create({
                data: {
                  world_id: worldId,
                  nationality_id: youthSpec.nationalityId,
                  first_name: youthSpec.firstName,
                  last_name: youthSpec.lastName,
                  age: youthSpec.age,
                  ovr: youthSpec.ovr,
                  potential: youthSpec.potential,
                  reputation: youthSpec.reputation,
                  current_club_id: club.id,
                  trained_club_id: club.id,
                  squad_type: 'YOUTH_U21',
                  squad_number: allocateNextSquadNumber(new Set<number>()),
                  birth_season: youthSpec.birthSeason,
                  birth_season_day: youthSpec.birthSeasonDay,
                  preferred_foot: youthSpec.preferredFoot,
                  height: youthSpec.height,
                  weight: youthSpec.weight,
                  photo_url: youthSpec.photoUrl,
                  market_value: youthSpec.marketValue,
                  player_attributes: { create: youthSpec.attributes },
                  player_mentality: { create: youthSpec.mentality },
                  player_tactics: { create: youthTactics },
                  player_positions: {
                    create: { position_id: youthSpec.primaryPositionId, ability: 100, is_preferred: true },
                  },
                  player_status: {
                    create: { fitness: 100, condition: 100, morale: 75 },
                  },
                  player_contracts: {
                    create: {
                      club_id: club.id,
                      start_season_id: BigInt(context.seasonNumber),
                      start_season_day: context.seasonDay,
                      end_season_id: BigInt(context.seasonNumber + 2),
                      end_season_day: youthSeasonDays,
                      start_date: youthContractStart,
                      end_date: computeContractEndDate(youthContractStart, 3, youthSeasonDays),
                      salary: youthSpec.weeklyWage,
                      salary_currency_id: currencyId,
                      squad_role: 'ACADEMY',
                      status: 'ACTIVE',
                      is_loan_contract: false,
                    },
                  },
                },
              });
            }
          }
        }
      }

      if (promoteUpdates.length > 0 && typeof this.prisma.players?.update === 'function') {
        await this.runWithConcurrency(promoteUpdates, CREATE_CONCURRENCY, async (item) => {
          await this.prisma.players.update({
            where: { id: item.playerId },
            data: { squad_type: 'FIRST_TEAM', squad_number: item.squadNumber },
          });
        });
        if (typeof this.prisma.player_contracts?.updateMany === 'function') {
          for (const chunk of this.chunkArray(
            promoteUpdates.map((p) => p.playerId),
            SQL_CHUNK_SIZE,
          )) {
            await this.prisma.player_contracts.updateMany({
              where: { player_id: { in: chunk }, status: 'ACTIVE', squad_role: 'ACADEMY' },
              data: { squad_role: 'ROTATION' },
            });
          }
        }
        summary.promotedYouthCount += promoteUpdates.length;
      }

      if (fallbackSeniorTasks.length > 0 && typeof this.prisma.players?.create === 'function') {
        await this.runWithConcurrency(fallbackSeniorTasks, CREATE_CONCURRENCY, async (task) => {
          const { spec } = task;
          const tactics = playerTacticsForCreate(
            spec.tactics,
            playStyles as PlayStyle[],
            spec.positionCode,
          );
          await this.prisma.players.create({
            data: {
              world_id: worldId,
              nationality_id: spec.nationalityId,
              first_name: spec.firstName,
              last_name: spec.lastName,
              age: spec.age,
              ovr: spec.ovr,
              potential: spec.potential,
              reputation: spec.reputation,
              current_club_id: task.clubId,
              trained_club_id: null,
              squad_type: 'FIRST_TEAM',
              squad_number: task.squadNumber,
              birth_season: spec.birthSeason,
              birth_season_day: spec.birthSeasonDay,
              preferred_foot: spec.preferredFoot,
              height: spec.height,
              weight: spec.weight,
              photo_url: spec.photoUrl,
              market_value: spec.marketValue,
              player_attributes: { create: spec.attributes },
              player_mentality: { create: spec.mentality },
              player_tactics: { create: tactics },
              player_positions: {
                create: { position_id: spec.primaryPositionId, ability: 100, is_preferred: true },
              },
              player_status: {
                create: {
                  fitness: 100,
                  condition: 100,
                  morale: 70,
                  happiness: 70,
                  match_sharpness: 50,
                  form: 50,
                },
              },
              player_contracts: {
                create: {
                  club_id: task.clubId,
                  start_season_id: BigInt(context.seasonNumber),
                  start_season_day: context.seasonDay,
                  end_season_id: BigInt(context.seasonNumber + task.durationSeasons - 1),
                  end_season_day: context.totalDays,
                  start_date: startDate,
                  end_date: computeContractEndDate(
                    startDate,
                    task.durationSeasons,
                    context.totalDays,
                  ),
                  salary: spec.weeklyWage,
                  salary_currency_id: currencyId,
                  squad_role: 'ROTATION',
                  status: 'ACTIVE',
                  is_loan_contract: false,
                },
              },
              player_statistics: {
                create: { club_id: task.clubId, season_id: context.seasonId },
              },
            },
          });
          summary.fallbackGeneratedSeniorPlayersCount++;
        });
      }
    }

    if (summary.promotedYouthCount > 0 || summary.fallbackGeneratedSeniorPlayersCount > 0) {
      this.logger.log(
        `[AiPlayerRecruitment:PostWindow] World ${worldId} S${context.seasonNumber} D${context.seasonDay}: clubsChecked=${summary.clubsChecked}, promotedYouth=${summary.promotedYouthCount}, fallbackGen=${summary.fallbackGeneratedSeniorPlayersCount}`,
      );
    }

    return summary;
  }
}
