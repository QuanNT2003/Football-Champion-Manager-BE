import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { GAME_TIME_ZONE } from '@/common/match-schedule';
import { parseOptionalPositiveBigInt } from '@/common/pipes/parse-bigint.pipe';
import { PlayStyle } from '@/common/player-play-styles';
import { evaluatePlayerWageFromDb } from '@/common/wage-valuation';
import { FIRST_TEAM_SQUAD_LIMIT } from '../players/squad-limits';
import {
  classifyPositionCategory,
  ELITE_AI_MAX_YOUTH_AGE,
  getAiProfileConfig,
  normalizeAiClubProfile,
  normalizeClubTier,
} from './ai-club-maintenance.rules';
import {
  AI_MARKET_SHOPPING_CLUBS_PER_TICK,
  AI_MARKET_SHOPPING_CRON,
  AI_MARKET_SHOPPING_MAX_AGE,
  AI_MARKET_SHOPPING_MAX_PENDING_OFFERS,
  AI_MARKET_SHOPPING_MIN_BUDGET,
  AiShoppingCandidate,
  buildAiShoppingWageAndYears,
  buildCoachDrivenShoppingNeeds,
  computeAiSpendableTransferBudget,
  ELITE_AI_MARKET_SHOPPING_MAX_PENDING_OFFERS,
  sampleHealthyAiClubsWithPriority,
  selectAiShoppingCandidate,
  selectEliteYouthShoppingCandidate,
} from './ai-market-shopping.rules';

export interface AiMarketShoppingSummary {
  worldId: string;
  seasonNumber: number | null;
  seasonDay: number | null;
  skipped: boolean;
  healthyClubsFound: number;
  clubsSampled: number;
  offersCreatedCount: number;
  marketListedOffersCount: number;
  scoutedOffersCount: number;
}

@Injectable()
export class AiMarketShoppingService {
  private readonly logger = new Logger(AiMarketShoppingService.name);
  private running = false;
  private readonly runningWorlds = new Set<string>();

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Runs every 30 minutes during open transfer windows (Days 1–2 and 18–19).
   * Picks 10 financially healthy AI clubs per world and submits coach-driven
   * transfer offers (matching formation position + head coach play style) from
   * transfer-listed market first, then scouted unlisted players.
   */
  @Cron(AI_MARKET_SHOPPING_CRON, {
    name: 'periodic-ai-market-shopping',
    timeZone: GAME_TIME_ZONE,
  })
  async runPeriodicCron() {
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
          await this.runShoppingTickForWorld(world_id);
        } catch (error) {
          this.logger.error(
            `[AiMarketShopping] Lỗi chu kỳ mua sắm 30p CLB AI thế giới ${world_id}:`,
            error,
          );
        }
      }
    } catch (error) {
      this.logger.error('[AiMarketShopping] Lỗi quét cron 30p:', error);
    } finally {
      this.running = false;
    }
  }

  async runShoppingTickForWorld(
    worldId: bigint,
    options?: { countryId?: string; limit?: number; random?: () => number },
  ): Promise<AiMarketShoppingSummary> {
    const worldKey = worldId.toString();
    const empty: AiMarketShoppingSummary = {
      worldId: worldKey,
      seasonNumber: null,
      seasonDay: null,
      skipped: true,
      healthyClubsFound: 0,
      clubsSampled: 0,
      offersCreatedCount: 0,
      marketListedOffersCount: 0,
      scoutedOffersCount: 0,
    };

    if (this.runningWorlds.has(worldKey)) return empty;
    this.runningWorlds.add(worldKey);

    try {
      const random = options?.random ?? Math.random;
      const clubLimit = options?.limit ?? AI_MARKET_SHOPPING_CLUBS_PER_TICK;
      const countryFilterId = parseOptionalPositiveBigInt(options?.countryId, 'ID quốc gia') ?? null;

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
      const summary: AiMarketShoppingSummary = {
        worldId: worldKey,
        seasonNumber: season.season_number,
        seasonDay,
        skipped: false,
        healthyClubsFound: 0,
        clubsSampled: 0,
        offersCreatedCount: 0,
        marketListedOffersCount: 0,
        scoutedOffersCount: 0,
      };

      // 1. Load unowned AI clubs with their cash balances & tiers to filter financially healthy clubs
      const [clubs, playStyles] = await Promise.all([
        this.prisma.clubs.findMany({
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
            financial_accounts: {
              select: { balance_cash: true },
              orderBy: { id: 'asc' },
              take: 1,
            },
          },
        }),
        typeof this.prisma.play_styles?.findMany === 'function'
          ? this.prisma.play_styles.findMany({ orderBy: { id: 'asc' } })
          : Promise.resolve([]),
      ]);

      const healthyClubs = clubs
        .map((c) => {
          const tier = normalizeClubTier(c.competitions?.tier);
          const aiProfile = normalizeAiClubProfile((c as any).ai_profile);
          const balanceCash = Number(c.financial_accounts?.[0]?.balance_cash ?? 0);
          const spendableBudget = computeAiSpendableTransferBudget(balanceCash, tier, aiProfile);
          return { ...c, tier, aiProfile, balanceCash, spendableBudget };
        })
        .filter((c) => c.spendableBudget >= AI_MARKET_SHOPPING_MIN_BUDGET);

      summary.healthyClubsFound = healthyClubs.length;
      if (healthyClubs.length === 0) return summary;

      // 2. Prioritize healthy ELITE AI clubs + sample STANDARD AI clubs for this 30-minute tick
      const sampledClubs = sampleHealthyAiClubsWithPriority(healthyClubs, clubLimit, random);
      summary.clubsSampled = sampledClubs.length;

      const offersToCreate: Prisma.transfer_offersCreateManyInput[] = [];
      const claimedPlayerIdsThisTick = new Set<bigint>();

      for (const club of sampledClubs) {
        // Load club's existing paid/pending offers, First Team roster, Head Coach & tactic
        const [clubOffers, roster, coachContract, tactic] = await Promise.all([
          this.prisma.transfer_offers.findMany({
            where: {
              from_club_id: club.id,
              is_loan: false,
              status: { in: ['PENDING', 'REJECTED'] },
            },
            select: {
              player_id: true,
              to_club_id: true,
              offer_amount: true,
              status: true,
              season_number: true,
              players: {
                select: {
                  age: true,
                  potential: true,
                  player_positions: {
                    select: { is_preferred: true, positions: { select: { code: true } } },
                  },
                },
              },
            },
          }),
          this.prisma.players.findMany({
            where: { current_club_id: club.id, squad_type: 'FIRST_TEAM' },
            select: {
              id: true,
              ovr: true,
              player_positions: {
                select: { is_preferred: true, positions: { select: { code: true } } },
              },
            },
          }),
          this.prisma.staff_contracts.findFirst({
            where: {
              club_id: club.id,
              status: 'ACTIVE',
              role: 'HEAD_COACH',
              squad_type: 'FIRST_TEAM',
              staff: { id: { gt: 0n } },
            },
            include: {
              staff: {
                select: {
                  tactical_style: true,
                  preferred_formation_id: true,
                  secondary_formation_id: true,
                },
              },
            },
            orderBy: { id: 'desc' },
          }),
          typeof this.prisma.club_tactics?.findFirst === 'function'
            ? this.prisma.club_tactics.findFirst({
                where: { club_id: club.id, squad_type: 'FIRST_TEAM' },
                select: { formation_id: true },
              })
            : Promise.resolve(null),
        ]);

        const pendingPaidOffers = clubOffers.filter(
          (o) => o.status === 'PENDING' && o.to_club_id != null,
        );
        const pendingPaidCount = pendingPaidOffers.length;
        const totalPendingCount = clubOffers.filter((o) => o.status === 'PENDING').length;

        const profileCfg = getAiProfileConfig(club.aiProfile);
        const maxPendingOffers = profileCfg.maxPendingOffers;
        if (pendingPaidCount >= maxPendingOffers) continue;
        if (roster.length + totalPendingCount >= FIRST_TEAM_SQUAD_LIMIT) continue;

        const committedCash = pendingPaidOffers.reduce(
          (sum, o) => sum + Math.max(0, Number((o as any).offer_amount || 0)),
          0,
        );
        const effectiveBudget = club.spendableBudget - committedCash;
        if (effectiveBudget < AI_MARKET_SHOPPING_MIN_BUDGET) continue;

        const formationId =
          tactic?.formation_id ??
          coachContract?.staff?.preferred_formation_id ??
          coachContract?.staff?.secondary_formation_id;
        if (!formationId) continue;

        const slots = await this.prisma.formation_positions.findMany({
          where: { formation_id: formationId },
          include: { positions: true },
          orderBy: [{ order_no: 'asc' }, { id: 'asc' }],
        });

        const pendingPositions = new Set<string>();
        const excludedPlayerIds = new Set<bigint>(claimedPlayerIdsThisTick);
        for (const o of clubOffers as any[]) {
          if (
            o.status === 'PENDING' ||
            (o.status === 'REJECTED' &&
              (o.season_number == null || o.season_number === season.season_number))
          ) {
            excludedPlayerIds.add(o.player_id);
          }
          if (o.status === 'PENDING') {
            const prefPos =
              o.players?.player_positions?.find((pp: any) => pp.is_preferred)?.positions?.code ||
              o.players?.player_positions?.[0]?.positions?.code;
            if (prefPos) pendingPositions.add(prefPos);
          }
        }

        const needs = buildCoachDrivenShoppingNeeds(
          slots,
          roster,
          coachContract?.staff?.tactical_style,
          playStyles as PlayStyle[],
          club.tier,
          pendingPositions,
          club.aiProfile,
        );
        if (needs.length === 0 && profileCfg.seasonalYouthQuota === 0) continue;

        const candidateSelect = {
          id: true,
          current_club_id: true,
          nationality_id: true,
          age: true,
          ovr: true,
          potential: true,
          reputation: true,
          market_value: true,
          clubs_players_current_club_idToclubs: { select: { country_id: true } },
          player_status: { select: { is_transfer_listed: true, asking_price: true } },
          player_tactics: { select: { primary_style_id: true, secondary_style_id: true } },
          player_mentality: { select: { greed: true } },
          player_positions: {
            select: { is_preferred: true, positions: { select: { code: true } } },
          },
        } satisfies Prisma.playersSelect;

        const mapCandidate = (row: any): AiShoppingCandidate => ({
          id: row.id,
          clubId: row.current_club_id,
          clubCountryId: row.clubs_players_current_club_idToclubs?.country_id ?? null,
          nationalityId: row.nationality_id,
          age: row.age,
          ovr: row.ovr,
          potential: row.potential || row.ovr,
          reputation: row.reputation || 1000,
          marketValue: Number(row.market_value || 0),
          isTransferListed: Boolean(row.player_status?.is_transfer_listed),
          askingPrice:
            row.player_status?.asking_price == null
              ? null
              : Number(row.player_status.asking_price),
          primaryStyleId: row.player_tactics?.primary_style_id ?? null,
          secondaryStyleId: row.player_tactics?.secondary_style_id ?? null,
          greed: row.player_mentality?.greed ?? 50,
        });

        let picked: { candidate: AiShoppingCandidate; offerAmount: number } | null = null;
        let pickedPositionCode: string | null = null;
        let matchedNeed = needs[0] ?? {
          position: 'CM',
          deficit: 0,
          minOvr: 50,
          maxOvr: 95,
          roleCodes: [],
          styleIds: [],
        };
        let source: 'MARKET' | 'SCOUTED' = 'MARKET';

        // Mandatory seasonal high-potential youth quota (ELITE: 1x pot>=78; SELLING_CLUB: 2x pot>=75)
        if (profileCfg.seasonalYouthQuota > 0) {
          const minYouthPotential = profileCfg.minYouthPotential;
          const pendingYouthOffersCount = (clubOffers as any[]).filter(
            (o) =>
              o.status === 'PENDING' &&
              o.players &&
              Number(o.players.age ?? 99) <= ELITE_AI_MAX_YOUTH_AGE &&
              Number(o.players.potential ?? 0) >= minYouthPotential,
          ).length;
          const completedYouthTransfersCount =
            typeof this.prisma.transfers?.count === 'function'
              ? await this.prisma.transfers.count({
                  where: {
                    to_club_id: club.id,
                    season_id: season.id,
                    players: {
                      age: { lte: ELITE_AI_MAX_YOUTH_AGE },
                      potential: { gte: minYouthPotential },
                    },
                  },
                })
              : typeof this.prisma.transfers?.findFirst === 'function'
                ? (await this.prisma.transfers.findFirst({
                    where: {
                      to_club_id: club.id,
                      season_id: season.id,
                      players: {
                        age: { lte: ELITE_AI_MAX_YOUTH_AGE },
                        potential: { gte: minYouthPotential },
                      },
                    },
                    select: { id: true },
                  }))
                  ? 1
                  : 0
                : 0;
          if (completedYouthTransfersCount + pendingYouthOffersCount < profileCfg.seasonalYouthQuota) {
            const excludedList = Array.from(excludedPlayerIds);
            const youthRows = await this.prisma.players.findMany({
              where: {
                world_id: worldId,
                is_retired: false,
                ...(excludedList.length > 0 ? { id: { notIn: excludedList } } : {}),
                current_club_id: { not: null, notIn: [club.id] },
                age: { lte: ELITE_AI_MAX_YOUTH_AGE },
                potential: { gte: minYouthPotential },
                OR: [
                  { market_value: { lte: Math.round(effectiveBudget * 1.05) } },
                  {
                    player_status: {
                      is: {
                        is_transfer_listed: true,
                        asking_price: { lte: effectiveBudget },
                      },
                    },
                  },
                ],
                player_contracts: {
                  none: { status: 'ACTIVE', is_loan_contract: true },
                },
              },
              select: candidateSelect,
              orderBy: [{ potential: 'desc' }, { ovr: 'desc' }],
              take: 40,
            });
            const youthPick = selectEliteYouthShoppingCandidate(
              youthRows.map(mapCandidate),
              club.country_id,
              effectiveBudget,
              excludedPlayerIds,
              random,
              minYouthPotential,
            );
            if (youthPick) {
              picked = youthPick;
              const rawYouthRow = youthRows.find((r: any) => r.id === youthPick.candidate.id) as any;
              pickedPositionCode =
                rawYouthRow?.player_positions?.find((pp: any) => pp.is_preferred)?.positions?.code ||
                rawYouthRow?.player_positions?.[0]?.positions?.code ||
                'CM';
              source = youthPick.candidate.isTransferListed ? 'MARKET' : 'SCOUTED';
            }
          }
        }

        for (const targetNeed of picked ? [] : needs) {
          const styleFilter =
            targetNeed.styleIds.length > 0
              ? {
                  player_tactics: {
                    is: {
                      OR: [
                        { primary_style_id: { in: targetNeed.styleIds } },
                        { secondary_style_id: { in: targetNeed.styleIds } },
                      ],
                    },
                  },
                }
              : {};

          const baseCandidateWhere: Prisma.playersWhereInput = {
            world_id: worldId,
            is_retired: false,
            current_club_id: { not: null, notIn: [club.id] },
            age: { lte: Math.min(AI_MARKET_SHOPPING_MAX_AGE, profileCfg.maxShoppingAge) },
            ovr: { gte: targetNeed.minOvr, lte: targetNeed.maxOvr },
            player_contracts: {
              none: {
                OR: [
                  { status: 'RETIRED' },
                  { status: 'ACTIVE', is_loan_contract: true },
                  { status: 'ACTIVE', parent_club_id: club.id },
                ],
              },
            },
            player_positions: {
              some: { positions: { code: targetNeed.position } },
            },
            ...styleFilter,
          };

          // 3A. Try Transfer-Listed Market first (filtered by affordability in SQL to prevent take:40 starvation)
          const listedRows = await this.prisma.players.findMany({
            where: {
              ...baseCandidateWhere,
              player_status: { is_transfer_listed: true },
              OR: [
                { player_status: { asking_price: { gt: 0, lte: effectiveBudget } } },
                {
                  player_status: { asking_price: null },
                  market_value: { lte: Math.round(effectiveBudget * 1.05) },
                },
              ],
            },
            select: candidateSelect,
            orderBy: [{ ovr: 'desc' }, { id: 'asc' }],
            take: 40,
          });

          picked = selectAiShoppingCandidate(
            listedRows.map(mapCandidate),
            targetNeed,
            club.country_id,
            effectiveBudget,
            excludedPlayerIds,
            random,
          );
          if (picked) {
            matchedNeed = targetNeed;
            source = 'MARKET';
            break;
          }

          // 3B. If no transfer-listed match, scout unlisted players matching position + coach play style
          const scoutedRows = await this.prisma.players.findMany({
            where: {
              ...baseCandidateWhere,
              market_value: { lte: Math.round(effectiveBudget * 1.05) },
            },
            select: candidateSelect,
            orderBy: [{ ovr: 'desc' }, { id: 'asc' }],
            take: 40,
          });

          picked = selectAiShoppingCandidate(
            scoutedRows.map(mapCandidate),
            targetNeed,
            club.country_id,
            effectiveBudget,
            excludedPlayerIds,
            random,
          );
          if (picked) {
            matchedNeed = targetNeed;
            source = 'SCOUTED';
            break;
          }
        }

        if (!picked) continue;

        const dbWage = await evaluatePlayerWageFromDb(this.prisma, picked.candidate.id, {
          isFreeAgent: false,
        });
        const { proposedWage, contractYears } = buildAiShoppingWageAndYears(
          picked.candidate,
          club.tier,
          classifyPositionCategory(pickedPositionCode ?? matchedNeed.position) === 'GK',
          random,
          dbWage
            ? { recommendedWage: dbWage.recommendedWage, minAcceptableWage: dbWage.minAcceptableWage }
            : null,
        );

        const transferType =
          picked.candidate.clubCountryId != null &&
          picked.candidate.clubCountryId === club.country_id
            ? 'DOMESTIC'
            : 'INTERNATIONAL';

        offersToCreate.push({
          player_id: picked.candidate.id,
          from_club_id: club.id,
          to_club_id: picked.candidate.clubId,
          transfer_type: transferType,
          offer_amount: picked.offerAmount,
          proposed_wage: proposedWage,
          contract_years: contractYears,
          currency_type: 'CASH',
          status: 'PENDING',
          season_number: season.season_number,
          season_day: seasonDay,
          is_loan: false,
        });

        claimedPlayerIdsThisTick.add(picked.candidate.id);
        if (source === 'MARKET') summary.marketListedOffersCount++;
        else summary.scoutedOffersCount++;
      }

      if (offersToCreate.length > 0 && typeof this.prisma.transfer_offers?.createMany === 'function') {
        const created = await this.prisma.transfer_offers.createMany({ data: offersToCreate });
        summary.offersCreatedCount = created.count;
      }

      if (summary.offersCreatedCount > 0) {
        this.logger.log(
          `[AiMarketShopping] World ${worldId} S${season.season_number} D${seasonDay}: healthy=${summary.healthyClubsFound}, sampled=${summary.clubsSampled}, offersSent=${summary.offersCreatedCount} (market=${summary.marketListedOffersCount}, scouted=${summary.scoutedOffersCount})`,
        );
      }

      return summary;
    } finally {
      this.runningWorlds.delete(worldKey);
    }
  }
}
