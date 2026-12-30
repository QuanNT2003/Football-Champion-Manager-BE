import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '@/prisma/prisma.service';
import { GAME_TIME_ZONE } from '@/common/match-schedule';
import { calculateDynamicOvr } from '../players/players.service';
import { isYouthSquadType } from '../players/squad-limits';
import { TransfersService } from './transfers.service';
import {
  AI_TRANSFER_OFFERS_CRON,
  assessAiTransferOffer,
  calculateAiPlayerImportance,
} from './ai-transfer-offers.rules';

interface ClubSquadDepthState {
  firstTeamCount: number;
  firstTeamGkCount: number;
  youthCount: number;
  youthGkCount: number;
}

const isGoalkeeperByPositions = (
  positions?: Array<{ positions?: { code?: string | null } | null }> | null,
): boolean => Boolean(positions?.some((pos) => pos.positions?.code === 'GK'));

@Injectable()
export class AiTransferOffersService {
  private readonly logger = new Logger(AiTransferOffersService.name);
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly transfers: TransfersService,
  ) {}

  @Cron(AI_TRANSFER_OFFERS_CRON, {
    name: 'daily-ai-transfer-offers',
    timeZone: GAME_TIME_ZONE,
  })
  async processPendingOffers() {
    if (this.running) return;
    this.running = true;

    try {
      const openTimelines = await this.prisma.server_timeline.findMany({
        where: {
          is_transfer_window_open: true,
          is_paused: false,
        },
        select: { world_id: true, season_id: true, season_day: true },
      });
      if (openTimelines.length === 0) return;

      const activeSeasons = await this.prisma.seasons.findMany({
        where: {
          id: { in: openTimelines.map((timeline) => timeline.season_id) },
          status: 'ACTIVE',
          is_transfer_window_open: true,
        },
        select: { id: true },
      });
      const activeSeasonIds = new Set(activeSeasons.map((season) => season.id.toString()));

      for (const timeline of openTimelines) {
        if (!activeSeasonIds.has(timeline.season_id.toString())) continue;
        try {
          await this.processWorldOffers(
            timeline.world_id,
            timeline.season_id,
            Number(timeline.season_day) || 1,
          );
        } catch (error) {
          this.logger.error(`Không thể xử lý offer AI ở thế giới ${timeline.world_id}`, error);
        }
      }
    } catch (error) {
      this.logger.error('Không thể kiểm tra offer cho các CLB AI', error);
    } finally {
      this.running = false;
    }
  }

  private async processWorldOffers(worldId: bigint, seasonId: bigint, seasonDay: number) {
    const offers = await this.prisma.transfer_offers.findMany({
      where: {
        status: 'PENDING',
        to_club_id: { not: null },
        players: { world_id: worldId },
        clubs_transfer_offers_to_club_idToclubs: {
          world_id: worldId,
          owner_user_id: null,
        },
        clubs_transfer_offers_from_club_idToclubs: {
          world_id: worldId,
        },
      },
      include: {
        players: {
          include: {
            player_attributes: true,
            player_mentality: true,
            player_positions: {
              include: {
                positions: {
                  include: {
                    position_attributes: {
                      include: { attributes: { select: { code: true } } },
                    },
                  },
                },
              },
            },
            player_status: {
              select: {
                is_transfer_listed: true,
                is_loan_listed: true,
                asking_price: true,
              },
            },
          },
        },
        clubs_transfer_offers_from_club_idToclubs: {
          select: { world_id: true, country_id: true },
        },
        clubs_transfer_offers_to_club_idToclubs: {
          select: { ai_profile: true },
        },
      },
      // Consider stronger bids first when a player has multiple pending offers.
      orderBy: [{ offer_amount: 'desc' }, { created_at: 'asc' }, { id: 'asc' }],
    });

    const sameWorldOffers = offers.filter(
      (offer) => offer.clubs_transfer_offers_from_club_idToclubs?.world_id === worldId,
    );
    if (sameWorldOffers.length === 0) return;

    const playerIds = [...new Set(sameWorldOffers.map((offer) => offer.player_id))];
    const sellerClubIds = [
      ...new Set(
        sameWorldOffers
          .map((offer) => offer.to_club_id)
          .filter((id): id is bigint => id !== null),
      ),
    ];

    const [statistics, tacticalStarters, sellerClubPlayers] = await Promise.all([
      this.prisma.player_statistics.findMany({
        where: {
          season_id: seasonId,
          player_id: { in: playerIds },
          club_id: { in: sellerClubIds },
        },
        select: {
          player_id: true,
          club_id: true,
          appearances: true,
          starts: true,
          average_rating: true,
        },
      }),
      this.prisma.club_tactic_positions.findMany({
        where: {
          player_id: { in: playerIds },
          lineup_role: 'STARTING',
          club_tactics: {
            club_id: { in: sellerClubIds },
            squad_type: 'FIRST_TEAM',
          },
        },
        select: {
          player_id: true,
          club_tactics: { select: { club_id: true } },
        },
      }),
      this.prisma.players.findMany({
        where: { current_club_id: { in: sellerClubIds } },
        select: {
          id: true,
          current_club_id: true,
          squad_type: true,
          player_positions: {
            select: {
              positions: { select: { code: true } },
            },
          },
        },
      }),
    ]);

    const squadDepthByClub = new Map<string, ClubSquadDepthState>();
    for (const clubId of sellerClubIds) {
      squadDepthByClub.set(clubId.toString(), {
        firstTeamCount: 0,
        firstTeamGkCount: 0,
        youthCount: 0,
        youthGkCount: 0,
      });
    }
    for (const clubPlayer of sellerClubPlayers) {
      if (!clubPlayer.current_club_id) continue;
      const state = squadDepthByClub.get(clubPlayer.current_club_id.toString());
      if (!state) continue;
      const isGk = isGoalkeeperByPositions(clubPlayer.player_positions);
      if (isYouthSquadType(clubPlayer.squad_type)) {
        state.youthCount += 1;
        if (isGk) state.youthGkCount += 1;
      } else {
        state.firstTeamCount += 1;
        if (isGk) state.firstTeamGkCount += 1;
      }
    }

    const aggregateByPlayer = new Map<
      string,
      { appearances: number; starts: number; ratingTotal: number; ratedAppearances: number }
    >();
    for (const stat of statistics) {
      const key = `${stat.club_id}:${stat.player_id}`;
      const aggregate = aggregateByPlayer.get(key) ?? {
        appearances: 0,
        starts: 0,
        ratingTotal: 0,
        ratedAppearances: 0,
      };
      const appearances = Math.max(0, Number(stat.appearances) || 0);
      const rating = Number(stat.average_rating) || 0;
      aggregate.appearances += appearances;
      aggregate.starts += Math.max(0, Number(stat.starts) || 0);
      if (appearances > 0 && rating > 0) {
        aggregate.ratingTotal += rating * appearances;
        aggregate.ratedAppearances += appearances;
      }
      aggregateByPlayer.set(key, aggregate);
    }

    const tacticalStarterKeys = new Set(
      tacticalStarters.map(
        (position) => `${position.club_tactics.club_id}:${position.player_id}`,
      ),
    );
    const settledPlayerIds = new Set<string>();
    let acceptedCount = 0;
    let rejectedCount = 0;

    for (const offer of sameWorldOffers) {
      const playerKey = offer.player_id.toString();
      if (settledPlayerIds.has(playerKey) || !offer.to_club_id || !offer.players) continue;

      const player = offer.players;
      const sellerClubKey = offer.to_club_id.toString();
      const clubPlayerKey = `${offer.to_club_id}:${offer.player_id}`;
      const stats = aggregateByPlayer.get(clubPlayerKey);
      const averageRating =
        stats && stats.ratedAppearances > 0
          ? stats.ratingTotal / stats.ratedAppearances
          : 0;
      const isTacticalStarter = tacticalStarterKeys.has(clubPlayerKey);
      const importance = calculateAiPlayerImportance({
        isTacticalStarter,
        squadType: player.squad_type,
        starts: stats?.starts ?? 0,
        appearances: stats?.appearances ?? 0,
        averageRating,
        seasonDay,
      });

      const positionRatings = player.player_positions.map((playerPosition) =>
        calculateDynamicOvr(
          player.player_attributes,
          playerPosition.positions.position_attributes,
        ),
      );
      const overall =
        player.player_attributes && positionRatings.length > 0
          ? Math.max(...positionRatings)
          : Number(player.ovr) || 0;

      const isGoalkeeper = isGoalkeeperByPositions(player.player_positions);
      const sellerDepth = squadDepthByClub.get(sellerClubKey);
      const buyerCountryId = offer.clubs_transfer_offers_from_club_idToclubs?.country_id ?? null;
      const isForeignMove =
        buyerCountryId !== null
        && player.nationality_id !== null
        && buyerCountryId !== player.nationality_id
        && buyerCountryId !== player.second_nationality_id;

      const mentality = player.player_mentality
        ? {
            professionalism: player.player_mentality.professionalism,
            determination: player.player_mentality.determination,
            complacency: player.player_mentality.complacency,
            leadership: player.player_mentality.leadership,
            temperament: player.player_mentality.temperament,
            pressureHandling: player.player_mentality.pressure_handling,
            greed: player.player_mentality.greed,
            ambition: player.player_mentality.ambition,
            loyalty: player.player_mentality.loyalty,
            adaptability: player.player_mentality.adaptability,
            injuryProneness: player.player_mentality.injury_proneness,
          }
        : null;

      const assessment = assessAiTransferOffer({
        offerAmount: Number(offer.offer_amount) || 0,
        marketValue: Number(player.market_value) || 0,
        askingPrice:
          player.player_status?.asking_price == null
            ? null
            : Number(player.player_status.asking_price),
        isTransferListed: Boolean(player.player_status?.is_transfer_listed),
        isLoanListed: Boolean(player.player_status?.is_loan_listed),
        isLoan: Boolean(offer.is_loan),
        age: player.age,
        squadType: player.squad_type,
        overall,
        potential: Number(player.potential) || overall,
        importance,
        mentality,
        isForeignMove,
        aiProfile: (offer as any).clubs_transfer_offers_to_club_idToclubs?.ai_profile ?? null,
        squadDepth: sellerDepth
          ? {
              ...sellerDepth,
              isGoalkeeper,
            }
          : null,
      });

      try {
        await this.transfers.respondOffer(
          offer.id,
          offer.to_club_id,
          assessment.accept ? 'ACCEPTED' : 'REJECTED',
        );
        if (assessment.accept) {
          acceptedCount += 1;
          settledPlayerIds.add(playerKey);
          if (sellerDepth) {
            if (isYouthSquadType(player.squad_type)) {
              sellerDepth.youthCount = Math.max(0, sellerDepth.youthCount - 1);
              if (isGoalkeeper) {
                sellerDepth.youthGkCount = Math.max(0, sellerDepth.youthGkCount - 1);
              }
            } else {
              sellerDepth.firstTeamCount = Math.max(0, sellerDepth.firstTeamCount - 1);
              if (isGoalkeeper) {
                sellerDepth.firstTeamGkCount = Math.max(0, sellerDepth.firstTeamGkCount - 1);
              }
            }
          }
          // Refresh player_status for remaining offers to the same AI seller club in case
          // post-sale distress recovery (respondOffer BƯỚC 4.5) delisted its other players.
          if (
            !offer.is_loan &&
            typeof this.prisma.player_status?.findMany === 'function'
          ) {
            const remainingSellerOffers = sameWorldOffers.filter(
              (other) =>
                other.id !== offer.id &&
                other.to_club_id === offer.to_club_id &&
                !settledPlayerIds.has(other.player_id.toString()) &&
                other.players?.player_status?.is_transfer_listed,
            );
            if (remainingSellerOffers.length > 0) {
              const remainingPlayerIds = [
                ...new Set(remainingSellerOffers.map((other) => other.player_id)),
              ];
              const freshStatuses = await this.prisma.player_status.findMany({
                where: { player_id: { in: remainingPlayerIds } },
                select: {
                  player_id: true,
                  is_transfer_listed: true,
                  is_loan_listed: true,
                  asking_price: true,
                },
              });
              const freshByPlayer = new Map(
                freshStatuses.map((s) => [s.player_id.toString(), s]),
              );
              for (const other of remainingSellerOffers) {
                const fresh = freshByPlayer.get(other.player_id.toString());
                if (fresh && other.players?.player_status) {
                  other.players.player_status.is_transfer_listed = fresh.is_transfer_listed;
                  other.players.player_status.is_loan_listed = fresh.is_loan_listed;
                  other.players.player_status.asking_price = fresh.asking_price;
                }
              }
            }
          }
          this.logger.log(
            `[AI TRANSFER] Chấp nhận offer ${offer.id} cho cầu thủ ${offer.player_id} (${assessment.reason}, OVR ${overall}, độ quan trọng ${importance.toFixed(2)}, tâm lý ${assessment.mentalityAdjustment >= 0 ? '+' : ''}${assessment.mentalityAdjustment.toFixed(2)}).`,
          );
        } else {
          rejectedCount += 1;
        }
      } catch (error) {
        // Invalid or no-longer-completable offers should not be retried on the next daily run.
        if (error instanceof BadRequestException) {
          try {
            await this.transfers.respondOffer(offer.id, offer.to_club_id, 'REJECTED');
            rejectedCount += 1;
          } catch (rejectError) {
            this.logger.warn(`Không thể đóng offer ${offer.id}: ${String(rejectError)}`);
          }
          continue;
        }
        this.logger.warn(`Không thể xử lý offer ${offer.id}: ${String(error)}`);
      }
    }

    if (acceptedCount > 0 || rejectedCount > 0) {
      this.logger.log(
        `[AI TRANSFER] Thế giới ${worldId}: chấp nhận ${acceptedCount}, từ chối ${rejectedCount} offer.`,
      );
    }
  }
}
