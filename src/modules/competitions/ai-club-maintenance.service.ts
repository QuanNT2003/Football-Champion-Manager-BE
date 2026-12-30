import { Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { Prisma, staff_contracts_role, staff_contracts_squad_type, staff_staff_type } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { parseOptionalPositiveBigInt } from '@/common/pipes/parse-bigint.pipe';
import { calculatePlayerWageValuation, calculateStaffWageValuation } from '@/common/wage-valuation';
import { PlayStyle, playerTacticsForCreate } from '@/common/player-play-styles';
import { academyContractExpirationWhere } from '../academy/academy.rules';
import { RetirementService } from './retirement.service';
import {
  getClubSquadCapacity,
  getNextAvailableSquadNumber,
  isYouthSquadType,
  resolveIncomingSquad,
} from '../players/squad-limits';
import {
  rollSponsorshipAmount,
  selectSponsors,
  sponsorshipProfile,
} from '../finances/sponsorship.rules';
import {
  AI_BASELINE_STAFF_ROLES,
  AiClubProfile,
  AiDistressListingDecision,
  AiDistressPlayerCandidate,
  AiExpiringPlayerCandidate,
  AiRosterPlayerSummary,
  AiSquadRetainedSnapshot,
  allocateNextSquadNumber,
  classifyPositionCategory,
  computeContractEndDate,
  computeEliteSeasonalBudgetGrant,
  ELITE_AI_MAX_YOUTH_AGE,
  ELITE_AI_MIN_YOUTH_POTENTIAL,
  EliteSellOffCandidate,
  generateAiSeniorPlayerData,
  generateAiStaffData,
  generateAiYouthPlayerData,
  getAiProfileConfig,
  getAiRequiredStaffRoles,
  getAiTierConfig,
  normalizeAiClubProfile,
  normalizeClubTier,
  pickBalancedPosition,
  pickStaggeredPlayerRenewalSeasons,
  pickStaggeredStaffRenewalSeasons,
  planAiClubExpiringPlayerDecisions,
  planAiClubSquadActions,
  planAiFinancialDistressListings,
  planEliteEndOfSeasonSellOff,
  planEndOfSeasonAttributeDecline,
  planSellingClubProfitListings,
  SellingClubProfitCandidate,
  POOR_SEASON_MIN_APPEARANCES,
  POOR_SEASON_RATING_THRESHOLD,
  PositionLookup,
  STAFF_RETIREMENT_MIN_AGE,
} from './ai-club-maintenance.rules';

const SQL_CHUNK_SIZE = 250;
const CLUB_BATCH_SIZE = 250;
const CREATE_CONCURRENCY = 16;

export interface ContractsAndRetirementsSummary {
  expiredLoansCount: number;
  expiredContractsCount: number;
  retiredPlayersCount: number;
  retiredPlayersConvertedToStaffCount: number;
  ownedExpiredPlayerContracts: number;
  ownedExpiredStaffContracts: number;
  aiRenewedPlayerContracts: number;
  aiReleasedOutgrownPlayers: number;
  aiReleasedOtherPlayers: number;
  aiRenewedStaffContracts: number;
  retiredStaffCount: number;
}

export interface AiSeasonMaintenanceSummary {
  clubsProcessed: number;
  aiPromotedYouthCount: number;
  aiReleasedOverflowYouthCount: number;
  aiSignedFreeAgentPlayersCount: number;
  aiGeneratedSeniorPlayersCount: number;
  aiGeneratedYouthRegensCount: number;
  aiStaffOffersSentCount: number;
  aiHiredFreeAgentStaffCount: number;
  aiGeneratedStaffCount: number;
  aiSponsorshipsCreatedCount: number;
  aiCashReserveTopUpsCount: number;
  aiDistressClubsCount: number;
  aiDistressListedPlayersCount: number;
  aiDistressDelistedPlayersCount: number;
  aiEliteBudgetGrantsCount: number;
  aiEliteSellOffListedCount: number;
}

interface FreeAgentPlayerBucketItem {
  id: bigint;
  age: number;
  ovr: number;
  potential: number;
  reputation: number;
  nationalityId: bigint;
  isGoalkeeper: boolean;
  greed: number;
  claimed: boolean;
}

interface FreeAgentStaffPoolItem {
  id: bigint;
  age: number;
  ovr: number;
  potential: number;
  reputation: number;
  nationalityId: bigint;
  staffType: staff_staff_type;
  coachingLicense: string | null;
  claimed: boolean;
}

@Injectable()
export class AiClubMaintenanceService {
  private readonly logger = new Logger(AiClubMaintenanceService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly retirementService?: RetirementService,
  ) {}

  private getRetirementService(): RetirementService {
    return this.retirementService ?? new RetirementService(this.prisma);
  }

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
        const index = cursor++;
        await worker(items[index]);
      }
    });
    await Promise.all(workers);
  }

  private async batchRenewPlayerContracts(
    renewals: Array<{ id: bigint; endSeasonId: bigint; endDate: Date; salary: number }>,
  ): Promise<void> {
    if (!renewals.length) return;
    const useBatchSql = typeof (this.prisma as any).$executeRaw === 'function';
    for (const chunk of this.chunkArray(renewals, SQL_CHUNK_SIZE)) {
      if (useBatchSql) {
        const endSeasonCases = Prisma.join(
          chunk.map((item) => Prisma.sql`WHEN ${item.id} THEN ${item.endSeasonId}`),
          ' ',
        );
        const endDateCases = Prisma.join(
          chunk.map((item) => {
            const dateStr = item.endDate.toISOString().slice(0, 10);
            return Prisma.sql`WHEN ${item.id} THEN CAST(${dateStr} AS DATE)`;
          }),
          ' ',
        );
        const salaryCases = Prisma.join(
          chunk.map((item) => Prisma.sql`WHEN ${item.id} THEN ${item.salary}`),
          ' ',
        );
        const ids = Prisma.join(chunk.map((item) => Prisma.sql`${item.id}`));
        await this.prisma.$executeRaw(Prisma.sql`
          UPDATE player_contracts
          SET
            end_season_id = CASE id ${endSeasonCases} ELSE end_season_id END,
            end_date = CASE id ${endDateCases} ELSE end_date END,
            salary = CASE id ${salaryCases} ELSE salary END
          WHERE id IN (${ids})
        `);
      } else {
        await Promise.all(
          chunk.map((item) =>
            this.prisma.player_contracts.update({
              where: { id: item.id },
              data: {
                end_season_id: item.endSeasonId,
                end_date: item.endDate,
                salary: item.salary,
              },
            }),
          ),
        );
      }
    }
  }

  private async batchRenewStaffContracts(
    renewals: Array<{ id: bigint; endSeasonId: bigint; endDate: Date; salary: number }>,
  ): Promise<void> {
    if (!renewals.length) return;
    const useBatchSql = typeof (this.prisma as any).$executeRaw === 'function';
    for (const chunk of this.chunkArray(renewals, SQL_CHUNK_SIZE)) {
      if (useBatchSql) {
        const endSeasonCases = Prisma.join(
          chunk.map((item) => Prisma.sql`WHEN ${item.id} THEN ${item.endSeasonId}`),
          ' ',
        );
        const endDateCases = Prisma.join(
          chunk.map((item) => {
            const dateStr = item.endDate.toISOString().slice(0, 10);
            return Prisma.sql`WHEN ${item.id} THEN CAST(${dateStr} AS DATE)`;
          }),
          ' ',
        );
        const salaryCases = Prisma.join(
          chunk.map((item) => Prisma.sql`WHEN ${item.id} THEN ${item.salary}`),
          ' ',
        );
        const ids = Prisma.join(chunk.map((item) => Prisma.sql`${item.id}`));
        await this.prisma.$executeRaw(Prisma.sql`
          UPDATE staff_contracts
          SET
            end_season_id = CASE id ${endSeasonCases} ELSE end_season_id END,
            end_date = CASE id ${endDateCases} ELSE end_date END,
            salary = CASE id ${salaryCases} ELSE salary END
          WHERE id IN (${ids})
        `);
      } else {
        await Promise.all(
          chunk.map((item) =>
            this.prisma.staff_contracts.update({
              where: { id: item.id },
              data: {
                end_season_id: item.endSeasonId,
                end_date: item.endDate,
                salary: item.salary,
              },
            }),
          ),
        );
      }
    }
  }

  /**
   * Step 2 of Season Transition:
   * - Returns expired loans (news only for owned clubs).
   * - Owned clubs (`owner_user_id IS NOT NULL`): expire player & staff contracts and emit news.
   * - Unowned/AI clubs (`owner_user_id IS NULL`):
   *   - Auto-renew eligible expiring player contracts within the club's current competition tier OVR ceiling;
   *     release overqualified stars (`OUTGREW_TIER`), over-cap excess, aging non-stars, and ~10% natural churn to Free Agents.
   *   - Auto-renew expiring staff contracts with staggered 2-4 seasons and recalculated tier-appropriate wages.
   * - Retire veteran players (`age >= 38`, forced at `>= 40`) and staff (`age >= 68`, forced at `>= 70`) cleanly with `status = 'RETIRED'`.
   */
  async processContractsAndRetirements(
    worldId: bigint,
    completedSeasonId: bigint,
    countryId?: string,
    random: () => number = Math.random,
    options?: { skipRetirements?: boolean },
  ): Promise<ContractsAndRetirementsSummary> {
    const completedSeason = await this.prisma.seasons.findFirst({
      where: { id: completedSeasonId, world_id: worldId },
      select: { id: true, season_number: true, total_days: true, end_date: true },
    });
    if (!completedSeason) {
      throw new NotFoundException('Không tìm thấy mùa giải trong thế giới này');
    }

    const now = new Date();
    const baseEndDate = completedSeason.end_date ? new Date(completedSeason.end_date) : now;
    const seasonDays = completedSeason.total_days || 36;
    const countryFilterId = parseOptionalPositiveBigInt(countryId, 'ID quốc gia') ?? null;

    const summary: ContractsAndRetirementsSummary = {
      expiredLoansCount: 0,
      expiredContractsCount: 0,
      retiredPlayersCount: 0,
      retiredPlayersConvertedToStaffCount: 0,
      ownedExpiredPlayerContracts: 0,
      ownedExpiredStaffContracts: 0,
      aiRenewedPlayerContracts: 0,
      aiReleasedOutgrownPlayers: 0,
      aiReleasedOtherPlayers: 0,
      aiRenewedStaffContracts: 0,
      retiredStaffCount: 0,
    };

    if (typeof this.prisma?.clubs?.findMany !== 'function') return summary;

    // Preload club ownership & post-promotion/relegation competition tier map
    const clubs = await this.prisma.clubs.findMany({
      where: {
        world_id: worldId,
        ...(countryFilterId ? { country_id: countryFilterId } : {}),
      },
      select: {
        id: true,
        name: true,
        owner_user_id: true,
        ai_profile: true,
        competitions: { select: { tier: true } },
      },
    });
    const clubMetaMap = new Map<
      bigint,
      { name: string; isOwned: boolean; aiProfile: AiClubProfile; tier: 1 | 2 | 3 | 4; academyLevel: number }
    >();
    for (const c of clubs) {
      clubMetaMap.set(c.id, {
        name: c.name,
        isOwned: c.owner_user_id !== null && c.owner_user_id !== undefined,
        aiProfile: normalizeAiClubProfile((c as any).ai_profile),
        tier: normalizeClubTier(c.competitions?.tier),
        academyLevel: 1,
      });
    }

    // Load academy levels in one query if available
    if (typeof this.prisma.facilities?.findMany === 'function') {
      const academyFacilities = await this.prisma.facilities.findMany({
        where: {
          clubs: {
            world_id: worldId,
            ...(countryFilterId ? { country_id: countryFilterId } : {}),
          },
          facility_types: { code: 'YOUTH_ACADEMY' },
        },
        select: {
          club_id: true,
          facility_levels: { select: { level: true } },
        },
      });
      for (const fac of academyFacilities) {
        const meta = clubMetaMap.get(fac.club_id);
        if (meta && fac.facility_levels?.level) {
          meta.academyLevel = fac.facility_levels.level;
        }
      }
    }

    // =========================================================================
    // 1. EXPIRED LOAN CONTRACTS (return to parent_club_id; news only for owned clubs)
    // =========================================================================
    const expiredLoanContracts = await this.prisma.player_contracts.findMany({
      where: {
        is_loan_contract: true,
        status: 'ACTIVE',
        players: { world_id: worldId },
        end_season_id: { lte: BigInt(completedSeason.season_number) },
      },
    });

    for (const contract of expiredLoanContracts) {
      if (countryFilterId && !clubMetaMap.has(contract.club_id) && (!contract.parent_club_id || !clubMetaMap.has(contract.parent_club_id))) {
        continue;
      }
      await this.prisma.player_contracts.update({
        where: { id: contract.id },
        data: { status: 'EXPIRED', end_date: now },
      });

      if (contract.parent_club_id) {
        const returningPlayer = await this.prisma.players.findUnique({
          where: { id: contract.player_id },
          select: { first_name: true, last_name: true, photo_url: true, age: true },
        });
        const parentCapacity = await getClubSquadCapacity(this.prisma, contract.parent_club_id, contract.player_id);
        const returnSquad = parentCapacity
          ? (resolveIncomingSquad(parentCapacity, returningPlayer?.age, true) || 'FIRST_TEAM')
          : 'YOUTH_U21';
        const assignedSquadNumber = await getNextAvailableSquadNumber(
          this.prisma,
          contract.parent_club_id,
          returnSquad,
          contract.player_id,
        );
        await this.prisma.players.update({
          where: { id: contract.player_id },
          data: {
            current_club_id: contract.parent_club_id,
            squad_type: returnSquad,
            squad_number: assignedSquadNumber,
          },
        });

        const parentMeta = clubMetaMap.get(contract.parent_club_id);
        const borrowerMeta = clubMetaMap.get(contract.club_id);
        const pName = `${returningPlayer?.first_name || ''} ${returningPlayer?.last_name || ''}`.trim() || 'Cầu thủ';

        if (parentMeta?.isOwned && typeof this.prisma.club_news?.create === 'function') {
          try {
            await this.prisma.club_news.create({
              data: {
                club_id: contract.parent_club_id,
                season_id: completedSeasonId,
                news_type: 'TRANSFER',
                title: `Hết Hạn Mượn: ${pName} trở về CLB`,
                thumbnail_url: returningPlayer?.photo_url || null,
                content: `Cầu thủ ${pName} đã hoàn tất thời hạn cho mượn tại ${borrowerMeta?.name || 'đối tác'} và chính thức trở về hội quân cùng ${returnSquad === 'FIRST_TEAM' ? 'Đội Một' : 'Đội Trẻ'} của ${parentMeta.name} cho mùa giải mới.`,
                published_at: now,
              },
            });
          } catch {}
        }

        if (borrowerMeta?.isOwned && typeof this.prisma.club_news?.create === 'function') {
          try {
            await this.prisma.club_news.create({
              data: {
                club_id: contract.club_id,
                season_id: completedSeasonId,
                news_type: 'TRANSFER',
                title: `Hết Hạn Mượn: Chia tay ${pName}`,
                thumbnail_url: returningPlayer?.photo_url || null,
                content: `Hợp đồng mượn cầu thủ ${pName} đã đáo hạn. Cầu thủ chính thức chia tay ${borrowerMeta.name} để trở về hội quân cùng ${parentMeta?.name || 'CLB chủ quản'}.`,
                published_at: now,
              },
            });
          } catch {}
        }
      }
      summary.expiredLoansCount++;
    }

    // =========================================================================
    // 2. RETIREMENTS (delegated to standalone RetirementService covering ALL players & staff)
    // =========================================================================
    const retiringPlayerIdSet = new Set<bigint>();
    const retiringStaffIdSet = new Set<bigint>();
    if (!options?.skipRetirements) {
      const retirementRes = await this.getRetirementService().processWorldRetirements(
        worldId,
        completedSeasonId,
        countryId,
        random,
      );
      summary.retiredPlayersCount = retirementRes.retiredPlayersCount;
      summary.retiredPlayersConvertedToStaffCount = retirementRes.retiredPlayersConvertedToStaffCount;
      summary.retiredStaffCount = retirementRes.retiredStaffCount;
      for (const id of retirementRes.retiredPlayerIds) retiringPlayerIdSet.add(id);
      for (const id of retirementRes.retiredStaffIds) retiringStaffIdSet.add(id);
    }

    // =========================================================================
    // 3. EXPIRING REGULAR PLAYER CONTRACTS (Owned => Expire + News; Unowned => Tier-Aware AI Renewal)
    // =========================================================================
    const expiringRegularContracts = await this.prisma.player_contracts.findMany({
      where: {
        ...academyContractExpirationWhere(worldId, completedSeasonId, completedSeason.season_number),
        ...(countryFilterId ? { clubs_player_contracts_club_idToclubs: { country_id: countryFilterId } } : {}),
      },
      select: {
        id: true,
        player_id: true,
        club_id: true,
        salary: true,
        squad_role: true,
        end_season_id: true,
        end_date: true,
        players: {
          select: {
            id: true,
            first_name: true,
            last_name: true,
            photo_url: true,
            age: true,
            ovr: true,
            potential: true,
            reputation: true,
            squad_type: true,
            player_mentality: { select: { loyalty: true, ambition: true, greed: true } },
            player_positions: {
              select: { is_preferred: true, positions: { select: { code: true } } },
            },
          },
        },
      },
    });

    const ownedExpiringContractIds: bigint[] = [];
    const ownedExpiringPlayerIds: bigint[] = [];
    const ownedExpiryNews: Prisma.club_newsCreateManyInput[] = [];
    const aiExpiringByClub = new Map<bigint, AiExpiringPlayerCandidate[]>();
    const aiExpiringPlayerIdSet = new Set<bigint>();

    for (const contract of expiringRegularContracts) {
      if (retiringPlayerIdSet.has(contract.player_id)) continue;
      const clubMeta = clubMetaMap.get(contract.club_id);
      const isOwned = clubMeta?.isOwned ?? false;
      const player = contract.players;

      if (isOwned) {
        ownedExpiringContractIds.push(contract.id);
        ownedExpiringPlayerIds.push(contract.player_id);
        const pName = `${player?.first_name || ''} ${player?.last_name || ''}`.trim() || 'Cầu thủ';
        ownedExpiryNews.push({
          club_id: contract.club_id,
          season_id: completedSeasonId,
          news_type: 'TRANSFER',
          title: `Hết Hạn Hợp Đồng: Chia tay ${pName}`,
          thumbnail_url: player?.photo_url || null,
          content: `Hợp đồng giữa ${clubMeta?.name || 'CLB'} và cầu thủ ${pName} đã chính thức đáo hạn sau khi mùa giải kết thúc. Cầu thủ rời đội theo diện chuyển nhượng tự do. Cảm ơn những đóng góp của anh cho CLB.`,
          published_at: now,
        });
      } else {
        const preferredPos =
          player?.player_positions?.find((pos) => pos.is_preferred)?.positions?.code ||
          player?.player_positions?.[0]?.positions?.code ||
          'CM';
        const candidate: AiExpiringPlayerCandidate = {
          contractId: contract.id,
          playerId: contract.player_id,
          clubId: contract.club_id,
          age: player?.age ?? 24,
          ovr: player?.ovr ?? 50,
          potential: player?.potential ?? player?.ovr ?? 50,
          reputation: player?.reputation ?? 1000,
          squadType: player?.squad_type ?? 'FIRST_TEAM',
          isGoalkeeper: classifyPositionCategory(preferredPos) === 'GK',
          currentSalary: Number(contract.salary || 0),
          currentEndSeasonId: contract.end_season_id,
          currentEndDate: contract.end_date,
          squadRole: contract.squad_role || 'ROTATION',
          mentality: player?.player_mentality ?? null,
        };
        const list = aiExpiringByClub.get(contract.club_id) || [];
        list.push(candidate);
        aiExpiringByClub.set(contract.club_id, list);
        aiExpiringPlayerIdSet.add(contract.player_id);
      }
    }

    // Batch-expire owned clubs' player contracts
    if (ownedExpiringContractIds.length > 0) {
      for (const chunk of this.chunkArray(ownedExpiringContractIds, SQL_CHUNK_SIZE)) {
        await this.prisma.player_contracts.updateMany({
          where: { id: { in: chunk } },
          data: { status: 'EXPIRED', end_date: now },
        });
      }
      for (const chunk of this.chunkArray(ownedExpiringPlayerIds, SQL_CHUNK_SIZE)) {
        await this.prisma.players.updateMany({
          where: { id: { in: chunk } },
          data: { current_club_id: null, squad_number: null },
        });
        if (typeof this.prisma.player_status?.updateMany === 'function') {
          await this.prisma.player_status.updateMany({
            where: { player_id: { in: chunk } },
            data: { is_transfer_listed: false, is_loan_listed: false, asking_price: null },
          });
        }
        if (typeof this.prisma.club_tactic_positions?.updateMany === 'function') {
          await this.prisma.club_tactic_positions.updateMany({
            where: { player_id: { in: chunk } },
            data: { player_id: null },
          });
        }
      }
      summary.ownedExpiredPlayerContracts = ownedExpiringContractIds.length;
      summary.expiredContractsCount += ownedExpiringContractIds.length;
    }

    // Evaluate & batch-apply unowned/AI clubs' player contract decisions
    if (aiExpiringByClub.size > 0) {
      const affectedClubIds = Array.from(aiExpiringByClub.keys());
      const retainedByClub = new Map<bigint, AiSquadRetainedSnapshot>();
      for (const cid of affectedClubIds) {
        retainedByClub.set(cid, { firstTeamCount: 0, firstTeamGkCount: 0, youthCount: 0, youthGkCount: 0 });
      }

      // Compute non-expiring retained squad counts for affected AI clubs in batches
      for (const clubChunk of this.chunkArray(affectedClubIds, CLUB_BATCH_SIZE)) {
        const clubPlayers = await this.prisma.players.findMany({
          where: { current_club_id: { in: clubChunk } },
          select: {
            id: true,
            current_club_id: true,
            squad_type: true,
            player_positions: {
              select: { is_preferred: true, positions: { select: { code: true } } },
            },
          },
        });
        for (const p of clubPlayers) {
          if (!p.current_club_id || aiExpiringPlayerIdSet.has(p.id) || retiringPlayerIdSet.has(p.id)) {
            continue;
          }
          const snap = retainedByClub.get(p.current_club_id);
          if (!snap) continue;
          const posCode =
            p.player_positions?.find((pos) => pos.is_preferred)?.positions?.code ||
            p.player_positions?.[0]?.positions?.code ||
            'CM';
          const isGk = classifyPositionCategory(posCode) === 'GK';
          if (isYouthSquadType(p.squad_type)) {
            snap.youthCount++;
            if (isGk) snap.youthGkCount++;
          } else if (p.squad_type !== 'RESERVES') {
            snap.firstTeamCount++;
            if (isGk) snap.firstTeamGkCount++;
          }
        }
      }

      const aiRenewalsToPersist: Array<{ id: bigint; endSeasonId: bigint; endDate: Date; salary: number }> = [];
      const aiReleaseContractIds: bigint[] = [];
      const aiReleasePlayerIds: bigint[] = [];

      for (const [clubId, candidates] of aiExpiringByClub.entries()) {
        const clubMeta = clubMetaMap.get(clubId);
        const retained = retainedByClub.get(clubId) || {
          firstTeamCount: 0,
          firstTeamGkCount: 0,
          youthCount: 0,
          youthGkCount: 0,
        };
        const { toRenew, toRelease } = planAiClubExpiringPlayerDecisions(
          clubMeta?.tier ?? 4,
          clubMeta?.academyLevel ?? 1,
          retained,
          candidates,
          random,
          { aiProfile: clubMeta?.aiProfile },
        );

        for (const decision of toRenew) {
          const years = decision.additionalSeasons ?? 2;
          const baseSeasonEnd = Math.max(
            Number(decision.candidate.currentEndSeasonId || 0),
            completedSeason.season_number,
          );
          const newEndSeasonId = BigInt(baseSeasonEnd + years);
          const endAnchor =
            decision.candidate.currentEndDate && decision.candidate.currentEndDate > baseEndDate
              ? decision.candidate.currentEndDate
              : baseEndDate;
          const newEndDate = computeContractEndDate(endAnchor, years, seasonDays);
          aiRenewalsToPersist.push({
            id: decision.candidate.contractId,
            endSeasonId: newEndSeasonId,
            endDate: newEndDate,
            salary: decision.newSalary ?? decision.candidate.currentSalary,
          });
        }

        for (const decision of toRelease) {
          aiReleaseContractIds.push(decision.candidate.contractId);
          aiReleasePlayerIds.push(decision.candidate.playerId);
          if (decision.reason === 'OUTGREW_TIER') {
            summary.aiReleasedOutgrownPlayers++;
          } else {
            summary.aiReleasedOtherPlayers++;
          }
        }
      }

      if (aiRenewalsToPersist.length > 0) {
        await this.batchRenewPlayerContracts(aiRenewalsToPersist);
        summary.aiRenewedPlayerContracts = aiRenewalsToPersist.length;
      }
      if (aiReleaseContractIds.length > 0) {
        for (const chunk of this.chunkArray(aiReleaseContractIds, SQL_CHUNK_SIZE)) {
          await this.prisma.player_contracts.updateMany({
            where: { id: { in: chunk } },
            data: { status: 'EXPIRED', end_date: now },
          });
        }
        for (const chunk of this.chunkArray(aiReleasePlayerIds, SQL_CHUNK_SIZE)) {
          await this.prisma.players.updateMany({
            where: { id: { in: chunk } },
            data: { current_club_id: null, squad_number: null },
          });
          if (typeof this.prisma.player_status?.updateMany === 'function') {
            await this.prisma.player_status.updateMany({
              where: { player_id: { in: chunk } },
              data: { is_transfer_listed: false, is_loan_listed: false, asking_price: null },
            });
          }
          if (typeof this.prisma.club_tactic_positions?.updateMany === 'function') {
            await this.prisma.club_tactic_positions.updateMany({
              where: { player_id: { in: chunk } },
              data: { player_id: null },
            });
          }
        }
        summary.expiredContractsCount += aiReleaseContractIds.length;
      }
    }

    // =========================================================================
    // 4. EXPIRING STAFF CONTRACTS (Owned => Expire + News; Unowned => Auto-Renew)
    // =========================================================================
    if (typeof this.prisma.staff_contracts?.findMany === 'function') {
      const expiringStaffContracts = await this.prisma.staff_contracts.findMany({
        where: {
          status: 'ACTIVE',
          end_season_id: { lte: BigInt(completedSeason.season_number) },
          staff: { world_id: worldId },
          ...(countryFilterId ? { clubs: { country_id: countryFilterId } } : {}),
        },
        select: {
          id: true,
          staff_id: true,
          club_id: true,
          role: true,
          salary: true,
          end_season_id: true,
          end_date: true,
          staff: {
            select: {
              id: true,
              name: true,
              age: true,
              ovr: true,
              potential: true,
              reputation: true,
              staff_type: true,
              coaching_license: true,
              photo_url: true,
            },
          },
        },
      });

      const ownedExpiringStaffContractIds: bigint[] = [];
      const aiStaffRenewals: Array<{ id: bigint; endSeasonId: bigint; endDate: Date; salary: number }> = [];

      for (const sc of expiringStaffContracts) {
        if (!sc.staff || retiringStaffIdSet.has(sc.staff_id)) continue;
        const clubMeta = clubMetaMap.get(sc.club_id);
        const isOwned = clubMeta?.isOwned ?? false;

        if (isOwned) {
          ownedExpiringStaffContractIds.push(sc.id);
          ownedExpiryNews.push({
            club_id: sc.club_id,
            season_id: completedSeasonId,
            news_type: 'TRANSFER',
            title: `Hết Hạn Hợp Đồng Nhân Sự: Chia tay ${sc.staff.name || 'Nhân sự'}`,
            thumbnail_url: sc.staff.photo_url || null,
            content: `Hợp đồng của ${sc.staff.name || 'Nhân sự'} (${sc.role}) với ${clubMeta?.name || 'CLB'} đã đáo hạn sau khi mùa giải kết thúc.`,
            published_at: now,
          });
        } else {
          // User rule #2: Staff at unowned/AI clubs auto-renew smoothly with staggered duration & tier wage
          const years = pickStaggeredStaffRenewalSeasons(sc.staff.age, random);
          const baseSeasonEnd = Math.max(Number(sc.end_season_id || 0), completedSeason.season_number);
          const newEndSeasonId = BigInt(baseSeasonEnd + years);
          const endAnchor = sc.end_date && sc.end_date > baseEndDate ? sc.end_date : baseEndDate;
          const newEndDate = computeContractEndDate(endAnchor, years, seasonDays);
          const wage = calculateStaffWageValuation({
            ovr: sc.staff.ovr,
            potential: sc.staff.potential,
            age: sc.staff.age,
            reputation: sc.staff.reputation,
            staffType: sc.staff.staff_type,
            roleOffered: sc.role,
            coachingLicense: sc.staff.coaching_license,
            isFreeAgent: false,
            isRenewal: true,
            currentContractSalary: Number(sc.salary || 0),
            previousTier: clubMeta?.tier ?? 4,
          });

          aiStaffRenewals.push({
            id: sc.id,
            endSeasonId: newEndSeasonId,
            endDate: newEndDate,
            salary: wage.recommendedWage,
          });
        }
      }

      if (ownedExpiringStaffContractIds.length > 0) {
        for (const chunk of this.chunkArray(ownedExpiringStaffContractIds, SQL_CHUNK_SIZE)) {
          await this.prisma.staff_contracts.updateMany({
            where: { id: { in: chunk } },
            data: {
              status: 'EXPIRED',
              end_date: now,
              departure_season_number: completedSeason.season_number,
              departure_season_day: seasonDays,
            },
          });
        }
        summary.ownedExpiredStaffContracts = ownedExpiringStaffContractIds.length;
      }

      if (aiStaffRenewals.length > 0) {
        await this.batchRenewStaffContracts(aiStaffRenewals);
        summary.aiRenewedStaffContracts = aiStaffRenewals.length;
      }
    }

    // Batch-insert expiry news ONLY for owned clubs (retirement news is emitted by RetirementService)
    if (ownedExpiryNews.length > 0 && typeof this.prisma.club_news?.createMany === 'function') {
      for (const chunk of this.chunkArray(ownedExpiryNews, SQL_CHUNK_SIZE)) {
        try {
          await this.prisma.club_news.createMany({ data: chunk });
        } catch (err) {
          this.logger.warn('[processContractsAndRetirements] Lỗi ghi club_news:', err);
        }
      }
    }

    this.logger.log(
      `[processContractsAndRetirements] World ${worldId}: ownedExpiredPlayers=${summary.ownedExpiredPlayerContracts}, ownedExpiredStaff=${summary.ownedExpiredStaffContracts}, aiRenewedPlayers=${summary.aiRenewedPlayerContracts}, aiOutgrownReleased=${summary.aiReleasedOutgrownPlayers}, aiOtherReleased=${summary.aiReleasedOtherPlayers}, aiRenewedStaff=${summary.aiRenewedStaffContracts}, retiredPlayers=${summary.retiredPlayersCount}, convertedToStaff=${summary.retiredPlayersConvertedToStaffCount}, retiredStaff=${summary.retiredStaffCount}`,
    );

    return summary;
  }

  /**
   * Ages active staff (+1 year) in the given world during Season Transition.
   */
  async ageWorldStaff(worldId: bigint): Promise<number> {
    if (typeof (this.prisma as any).$executeRaw === 'function') {
      const updated = await this.prisma.$executeRaw`
        UPDATE staff
        SET age = age + 1
        WHERE world_id = ${worldId}
          AND is_retired = 0
          AND age < 75
      `;
      return Number(updated);
    }
    if (typeof this.prisma.staff?.updateMany === 'function') {
      const res = await this.prisma.staff.updateMany({
        where: { world_id: worldId, is_retired: false, age: { lt: 75 } },
        data: { age: { increment: 1 } },
      });
      return res.count;
    }
    return 0;
  }

  /**
   * Post-Transition Maintenance for Unowned/AI Clubs (`owner_user_id IS NULL`):
   * Runs AFTER aging (+1), AFTER new season creation, and AFTER season prizes:
   * 1. Graduates over-age U21 (`age >= 22`) to FIRST_TEAM (respecting 28 cap; overflow released).
   * 2. Refills First Team shortages (`< 20` or `< 2` GK) via surplus 19-21 youth, tier-fitting Free Agents, or generated fallback.
   * 3. Replenishes Youth Squad shortages (`< 17` or `< 2` GK) by auto-generating & signing fresh 14-16yo academy regens.
   * 4. Ensures all 5 baseline coach roles are filled (from Free Agent coach pool or freshly generated coaches).
   * 5. Activates baseline seasonal sponsorships & enforces minimum solvency floor so any AI club claimed later is healthy.
   */
  async maintainUnownedClubsForNewSeason(
    worldId: bigint,
    nextSeason: {
      id: bigint;
      season_number: number;
      start_date?: Date | null;
      end_date?: Date | null;
      total_days?: number | null;
    },
    countryId?: string,
    random: () => number = Math.random,
    options?: { skipStaffCoverage?: boolean; skipFirstTeamRecruitment?: boolean },
  ): Promise<AiSeasonMaintenanceSummary> {
    const skipStaffCoverage = Boolean(options?.skipStaffCoverage);
    const skipFirstTeamRecruitment = Boolean(options?.skipFirstTeamRecruitment);
    const summary: AiSeasonMaintenanceSummary = {
      clubsProcessed: 0,
      aiPromotedYouthCount: 0,
      aiReleasedOverflowYouthCount: 0,
      aiSignedFreeAgentPlayersCount: 0,
      aiGeneratedSeniorPlayersCount: 0,
      aiGeneratedYouthRegensCount: 0,
      aiStaffOffersSentCount: 0,
      aiHiredFreeAgentStaffCount: 0,
      aiGeneratedStaffCount: 0,
      aiSponsorshipsCreatedCount: 0,
      aiCashReserveTopUpsCount: 0,
      aiDistressClubsCount: 0,
      aiDistressListedPlayersCount: 0,
      aiDistressDelistedPlayersCount: 0,
      aiEliteBudgetGrantsCount: 0,
      aiEliteSellOffListedCount: 0,
    };

    if (typeof this.prisma?.clubs?.findMany !== 'function') return summary;

    const countryFilterId = parseOptionalPositiveBigInt(countryId, 'ID quốc gia') ?? null;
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
      orderBy: { id: 'asc' },
    });

    if (unownedClubs.length === 0) return summary;
    summary.clubsProcessed = unownedClubs.length;

    const completedSeason =
      nextSeason.season_number > 1 && typeof this.prisma.seasons?.findFirst === 'function'
        ? await this.prisma.seasons.findFirst({
            where: { world_id: worldId, season_number: nextSeason.season_number - 1 },
            select: { id: true },
          })
        : null;

    const seasonDays = nextSeason.total_days || 36;
    const startDate = nextSeason.start_date ? new Date(nextSeason.start_date) : new Date();
    const seasonEndDate = nextSeason.end_date
      ? new Date(nextSeason.end_date)
      : computeContractEndDate(startDate, 1, seasonDays);

    const [currency, positions, playStyles, formations, sponsorsCatalog] = await Promise.all([
      typeof this.prisma.currencies?.findFirst === 'function'
        ? this.prisma.currencies.findFirst({ where: { code: 'CASH', is_active: true }, orderBy: { id: 'asc' } })
        : Promise.resolve(null),
      typeof this.prisma.positions?.findMany === 'function'
        ? this.prisma.positions.findMany({ select: { id: true, code: true }, orderBy: { id: 'asc' } })
        : Promise.resolve([]),
      typeof this.prisma.play_styles?.findMany === 'function'
        ? this.prisma.play_styles.findMany({ orderBy: { id: 'asc' } })
        : Promise.resolve([]),
      typeof this.prisma.formations?.findMany === 'function'
        ? this.prisma.formations.findMany({ select: { id: true }, orderBy: { id: 'asc' } })
        : Promise.resolve([]),
      typeof this.prisma.sponsors?.findMany === 'function'
        ? this.prisma.sponsors.findMany({ select: { id: true, reputation: true }, orderBy: { id: 'asc' } })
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
    const formationIds = formations.map((f) => f.id);

    // Preload facilities (YOUTH_ACADEMY & COMMERCIAL_OFFICE) for unowned clubs
    const academyLevelByClub = new Map<bigint, number>();
    const financeLevelByClub = new Map<bigint, number>();
    if (typeof this.prisma.facilities?.findMany === 'function') {
      const facs = await this.prisma.facilities.findMany({
        where: {
          clubs: {
            world_id: worldId,
            owner_user_id: null,
            ...(countryFilterId ? { country_id: countryFilterId } : {}),
          },
          facility_types: { code: { in: ['YOUTH_ACADEMY', 'COMMERCIAL_OFFICE'] } },
        },
        select: {
          club_id: true,
          facility_types: { select: { code: true } },
          facility_levels: { select: { level: true } },
        },
      });
      for (const f of facs) {
        const lvl = f.facility_levels?.level ?? 1;
        if (f.facility_types?.code === 'YOUTH_ACADEMY') academyLevelByClub.set(f.club_id, lvl);
        if (f.facility_types?.code === 'COMMERCIAL_OFFICE') financeLevelByClub.set(f.club_id, lvl);
      }
    }

    // Preload eligible Free Agent players pool unless delegated to daily AiPlayerRecruitmentService
    const freeAgentGkPool: FreeAgentPlayerBucketItem[] = [];
    const freeAgentOutfieldPool: FreeAgentPlayerBucketItem[] = [];
    if (!skipFirstTeamRecruitment) {
      const rawFreeAgents = await this.prisma.players.findMany({
        where: {
          world_id: worldId,
          is_retired: false,
          current_club_id: null,
          age: { lte: 35 },
          player_contracts: { none: { status: 'RETIRED' } },
          transfer_offers: {
            none: {
              status: 'PENDING',
              clubs_transfer_offers_from_club_idToclubs: { owner_user_id: { not: null } },
            },
          },
        },
        select: {
          id: true,
          age: true,
          ovr: true,
          potential: true,
          reputation: true,
          nationality_id: true,
          player_mentality: { select: { greed: true } },
          player_positions: { select: { is_preferred: true, positions: { select: { code: true } } } },
        },
        orderBy: [{ ovr: 'desc' }, { id: 'asc' }],
        take: 25000,
      });
      for (const fa of rawFreeAgents) {
        const posCode =
          fa.player_positions?.find((pos) => pos.is_preferred)?.positions?.code ||
          fa.player_positions?.[0]?.positions?.code ||
          'CM';
        const item: FreeAgentPlayerBucketItem = {
          id: fa.id,
          age: fa.age,
          ovr: fa.ovr,
          potential: fa.potential || fa.ovr,
          reputation: fa.reputation || 1000,
          nationalityId: fa.nationality_id,
          isGoalkeeper: classifyPositionCategory(posCode) === 'GK',
          greed: fa.player_mentality?.greed ?? 50,
          claimed: false,
        };
        if (item.isGoalkeeper) freeAgentGkPool.push(item);
        else freeAgentOutfieldPool.push(item);
      }
    }

    // Preload eligible Free Agent staff pool (COACH/PHYSIO/SCOUT, non-retired, age < 65) unless delegated to AiStaffLifecycleService
    const freeAgentCoachPool: FreeAgentStaffPoolItem[] = [];
    if (!skipStaffCoverage && typeof this.prisma.staff?.findMany === 'function') {
      const rawFreeStaff = await this.prisma.staff.findMany({
        where: {
          world_id: worldId,
          is_retired: false,
          staff_type: { in: ['COACH', 'PHYSIO', 'SCOUT'] },
          age: { lt: STAFF_RETIREMENT_MIN_AGE },
          staff_contracts: { none: { status: { in: ['ACTIVE', 'RETIRED'] } } },
        },
        select: {
          id: true,
          age: true,
          ovr: true,
          potential: true,
          reputation: true,
          nationality_id: true,
          staff_type: true,
          coaching_license: true,
        },
        orderBy: [{ ovr: 'desc' }, { id: 'asc' }],
        take: 15000,
      });
      for (const s of rawFreeStaff as any[]) {
        freeAgentCoachPool.push({
          id: s.id,
          age: s.age,
          ovr: s.ovr,
          potential: s.potential || s.ovr,
          reputation: s.reputation || 1000,
          nationalityId: s.nationality_id,
          staffType: s.staff_type ?? 'COACH',
          coachingLicense: s.coaching_license,
          claimed: false,
        });
      }
    }

    const claimFreeAgentPlayer = (
      tier: 1 | 2 | 3 | 4,
      countryIdTarget: bigint,
      needGk: boolean,
    ): FreeAgentPlayerBucketItem | null => {
      const cfg = getAiTierConfig(tier);
      const pool = needGk ? freeAgentGkPool : freeAgentOutfieldPool;
      let fallbackMatch: FreeAgentPlayerBucketItem | null = null;
      for (const item of pool) {
        if (item.claimed) continue;
        if (item.ovr > cfg.maxFreeAgentOvr) continue;
        if (item.ovr < cfg.minFreeAgentOvr - 4) break; // sorted desc by OVR
        if (item.nationalityId === countryIdTarget) {
          item.claimed = true;
          return item;
        }
        if (!fallbackMatch) fallbackMatch = item;
      }
      if (fallbackMatch) {
        fallbackMatch.claimed = true;
        return fallbackMatch;
      }
      return null;
    };

    const claimFreeAgentCoach = (
      tier: 1 | 2 | 3 | 4,
      countryIdTarget: bigint,
      staffType: staff_staff_type = 'COACH',
    ): FreeAgentStaffPoolItem | null => {
      const cfg = getAiTierConfig(tier);
      let fallbackMatch: FreeAgentStaffPoolItem | null = null;
      for (const item of freeAgentCoachPool) {
        if (item.claimed) continue;
        if (item.staffType !== staffType) continue;
        if (item.ovr > cfg.coachOvrMax + 4) continue;
        if (item.ovr < cfg.coachOvrMin - 6) break;
        if (item.nationalityId === countryIdTarget) {
          item.claimed = true;
          return item;
        }
        if (!fallbackMatch) fallbackMatch = item;
      }
      if (fallbackMatch) {
        fallbackMatch.claimed = true;
        return fallbackMatch;
      }
      return null;
    };

    // Process unowned clubs in manageable batches
    for (const clubBatch of this.chunkArray(unownedClubs, CLUB_BATCH_SIZE)) {
      const batchClubIds = clubBatch.map((c) => c.id);

      const [batchPlayers, batchStaffContracts, batchPendingStaffOffers, batchSponsorships, batchAccounts] = await Promise.all([
        this.prisma.players.findMany({
          where: { current_club_id: { in: batchClubIds } },
          select: {
            id: true,
            current_club_id: true,
            age: true,
            ovr: true,
            potential: true,
            market_value: true,
            squad_type: true,
            squad_number: true,
            player_status: { select: { is_transfer_listed: true } },
            player_positions: { select: { is_preferred: true, positions: { select: { code: true } } } },
          },
        }),
        !skipStaffCoverage && typeof this.prisma.staff_contracts?.findMany === 'function'
          ? this.prisma.staff_contracts.findMany({
              where: { club_id: { in: batchClubIds }, status: 'ACTIVE' },
              select: { club_id: true, role: true },
            })
          : Promise.resolve([]),
        !skipStaffCoverage && typeof this.prisma.staff_offers?.findMany === 'function'
          ? this.prisma.staff_offers.findMany({
              where: { club_id: { in: batchClubIds }, status: 'PENDING' },
              select: { club_id: true, role_offered: true },
            })
          : Promise.resolve([]),
        typeof this.prisma.club_sponsorships?.findMany === 'function'
          ? this.prisma.club_sponsorships.findMany({
              where: { club_id: { in: batchClubIds }, season_id: nextSeason.id, status: 'ACTIVE' },
              select: { club_id: true },
            })
          : Promise.resolve([]),
        typeof this.prisma.financial_accounts?.findMany === 'function'
          ? this.prisma.financial_accounts.findMany({
              where: { club_id: { in: batchClubIds } },
              select: { id: true, club_id: true, balance_cash: true },
            })
          : Promise.resolve([]),
      ]);

      const playersByClub = new Map<bigint, AiRosterPlayerSummary[]>();
      const distressMetaByPlayer = new Map<bigint, { marketValue: number; isTransferListed: boolean }>();
      const usedFirstNumbersByClub = new Map<bigint, Set<number>>();
      const usedYouthNumbersByClub = new Map<bigint, Set<number>>();

      for (const p of batchPlayers as any[]) {
        if (!p.current_club_id) continue;
        const posCode =
          p.player_positions?.find((pos: any) => pos.is_preferred)?.positions?.code ||
          p.player_positions?.[0]?.positions?.code ||
          'CM';
        const cat = classifyPositionCategory(posCode);
        const list = playersByClub.get(p.current_club_id) || [];
        list.push({
          id: p.id,
          age: p.age,
          ovr: p.ovr,
          potential: p.potential || p.ovr,
          squadType: p.squad_type,
          squadNumber: p.squad_number,
          isGoalkeeper: cat === 'GK',
          positionCategory: cat,
        });
        playersByClub.set(p.current_club_id, list);
        distressMetaByPlayer.set(p.id, {
          marketValue: Number(p.market_value || 0),
          isTransferListed: Boolean(p.player_status?.is_transfer_listed),
        });

        if (p.squad_number && p.squad_number > 0) {
          const targetMap = isYouthSquadType(p.squad_type)
            ? usedYouthNumbersByClub
            : usedFirstNumbersByClub;
          const set = targetMap.get(p.current_club_id) || new Set<number>();
          set.add(p.squad_number);
          targetMap.set(p.current_club_id, set);
        }
      }

      const activeStaffRolesByClub = new Map<bigint, Set<staff_contracts_role>>();
      for (const sc of batchStaffContracts) {
        const set = activeStaffRolesByClub.get(sc.club_id) || new Set<staff_contracts_role>();
        set.add(sc.role);
        activeStaffRolesByClub.set(sc.club_id, set);
      }

      const pendingStaffRolesByClub = new Map<bigint, Set<staff_contracts_role>>();
      for (const offer of batchPendingStaffOffers) {
        const set = pendingStaffRolesByClub.get(offer.club_id) || new Set<staff_contracts_role>();
        set.add(offer.role_offered);
        pendingStaffRolesByClub.set(offer.club_id, set);
      }

      const activeSponsorCountByClub = new Map<bigint, number>();
      for (const sp of batchSponsorships) {
        activeSponsorCountByClub.set(sp.club_id, (activeSponsorCountByClub.get(sp.club_id) || 0) + 1);
      }

      const accountByClub = new Map<bigint, { id: bigint; balanceCash: number }>();
      for (const acc of batchAccounts) {
        if (!accountByClub.has(acc.club_id)) {
          accountByClub.set(acc.club_id, { id: acc.id, balanceCash: Number(acc.balance_cash || 0) });
        }
      }

      const overflowReleaseIds: bigint[] = [];
      const promoteUpdates: Array<{ playerId: bigint; squadNumber: number }> = [];
      const freeAgentPlayerSignings: Array<{
        playerId: bigint;
        clubId: bigint;
        squadNumber: number;
        salary: number;
        durationSeasons: number;
      }> = [];
      const generatedPlayerTasks: Array<{
        clubId: bigint;
        squadType: 'FIRST_TEAM' | 'YOUTH_U21';
        squadRole: 'ROTATION' | 'ACADEMY';
        squadNumber: number;
        durationSeasons: number;
        spec: ReturnType<typeof generateAiYouthPlayerData>;
      }> = [];
      const freeAgentStaffContractsToCreate: Prisma.staff_contractsCreateManyInput[] = [];
      const freeAgentStaffOffersToCreate: Prisma.staff_offersCreateManyInput[] = [];
      const canSendStaffOffers = typeof this.prisma.staff_offers?.createMany === 'function';
      const generatedStaffTasks: Array<{
        clubId: bigint;
        role: staff_contracts_role;
        squadType: staff_contracts_squad_type;
        durationSeasons: number;
        spec: ReturnType<typeof generateAiStaffData>;
      }> = [];
      const sponsorshipsToCreate: Prisma.club_sponsorshipsCreateManyInput[] = [];
      const distressListingsToPersist: AiDistressListingDecision[] = [];
      const distressDelistPlayerIds: bigint[] = [];
      const eliteBudgetGrantsToPersist: Array<{ clubId: bigint; accountId: bigint; amount: number }> = [];

      // Preload completed-season stats & active loan flags for ELITE and SELLING_CLUB AI clubs in this batch
      const eliteBatchClubIds = clubBatch
        .filter((c) => normalizeAiClubProfile((c as any).ai_profile) === 'ELITE')
        .map((c) => c.id);
      const listingProtectedBatchClubIds = clubBatch
        .filter((c) => getAiProfileConfig((c as any).ai_profile).preserveListingsOnDistressRefresh)
        .map((c) => c.id);
      const elitePlayerStatsMap = new Map<bigint, { appearances: number; averageRating: number }>();
      const eliteActiveLoanPlayerIds = new Set<bigint>();
      if (eliteBatchClubIds.length > 0 && completedSeason && typeof this.prisma.player_statistics?.findMany === 'function') {
        const statRows = await this.prisma.player_statistics.findMany({
          where: { club_id: { in: eliteBatchClubIds }, season_id: completedSeason.id },
          select: { player_id: true, appearances: true, average_rating: true },
        });
        const agg = new Map<bigint, { apps: number; weightedRating: number }>();
        for (const row of statRows) {
          const apps = Number(row.appearances || 0);
          const rating = Number(row.average_rating || 0);
          const cur = agg.get(row.player_id) || { apps: 0, weightedRating: 0 };
          cur.apps += apps;
          if (apps > 0 && rating > 0) cur.weightedRating += rating * apps;
          agg.set(row.player_id, cur);
        }
        for (const [pid, v] of agg.entries()) {
          elitePlayerStatsMap.set(pid, {
            appearances: v.apps,
            averageRating: v.apps > 0 ? v.weightedRating / v.apps : 0,
          });
        }
      }
      if (listingProtectedBatchClubIds.length > 0 && typeof this.prisma.player_contracts?.findMany === 'function') {
        const loanRows = await this.prisma.player_contracts.findMany({
          where: { club_id: { in: listingProtectedBatchClubIds }, status: 'ACTIVE', is_loan_contract: true },
          select: { player_id: true },
        });
        for (const row of loanRows) eliteActiveLoanPlayerIds.add(row.player_id);
      }

      for (const club of clubBatch) {
        const tier = normalizeClubTier(club.competitions?.tier);
        const tierConfig = getAiTierConfig(tier);
        const academyLevel = academyLevelByClub.get(club.id) ?? 1;
        const financeLevel = financeLevelByClub.get(club.id) ?? 1;
        const roster = playersByClub.get(club.id) || [];

        const firstNums = usedFirstNumbersByClub.get(club.id) || new Set<number>();
        usedFirstNumbersByClub.set(club.id, firstNums);
        const youthNums = usedYouthNumbersByClub.get(club.id) || new Set<number>();
        usedYouthNumbersByClub.set(club.id, youthNums);

        // --- A. Squad actions: U21 graduation + First Team refill + Youth Regen ---
        const aiProfile = normalizeAiClubProfile((club as any).ai_profile);
        const plan = planAiClubSquadActions(academyLevel, roster, {
          skipEarlyYouthPromotion: skipFirstTeamRecruitment,
          aiProfile,
        });

        for (const playerId of plan.promoteToFirstTeamIds) {
          promoteUpdates.push({
            playerId,
            squadNumber: allocateNextSquadNumber(firstNums),
          });
        }
        for (const playerId of plan.releaseOverflowYouthIds) {
          overflowReleaseIds.push(playerId);
        }

        // First Team signings (skipped when delegated to competitive Free Agent offers via AiPlayerRecruitmentService)
        if (!skipFirstTeamRecruitment) {
          let firstGkRemaining = plan.firstTeamGkSignNeeded;
          const firstTeamCatCounts: Record<'DEF' | 'MID' | 'ATT', number> = { DEF: 0, MID: 0, ATT: 0 };
          for (const p of roster) {
            if (!isYouthSquadType(p.squadType) && p.positionCategory !== 'GK') {
              firstTeamCatCounts[p.positionCategory]++;
            }
          }
          for (let i = 0; i < plan.firstTeamSignNeeded; i++) {
            const needGk = firstGkRemaining > 0;
            const freeAgent = claimFreeAgentPlayer(tier, club.country_id, needGk);
            if (freeAgent) {
              const years = pickStaggeredPlayerRenewalSeasons(freeAgent.age, random);
              const wage = calculatePlayerWageValuation({
                ovr: freeAgent.ovr,
                potential: freeAgent.potential,
                age: freeAgent.age,
                reputation: freeAgent.reputation,
                isFreeAgent: true,
                isYouthSquad: false,
                isGoalkeeper: freeAgent.isGoalkeeper,
                previousTier: tier,
                greed: freeAgent.greed,
              });
              freeAgentPlayerSignings.push({
                playerId: freeAgent.id,
                clubId: club.id,
                squadNumber: allocateNextSquadNumber(firstNums),
                salary: wage.recommendedWage,
                durationSeasons: years,
              });
              if (needGk) firstGkRemaining--;
            } else {
              const pos = pickBalancedPosition(positionList, needGk, firstTeamCatCounts, random);
              const cat = classifyPositionCategory(pos.code);
              if (cat !== 'GK') firstTeamCatCounts[cat]++;
              else if (firstGkRemaining > 0) firstGkRemaining--;
              const spec = generateAiSeniorPlayerData(
                tier,
                club.country_id,
                nextSeason.season_number,
                pos,
                playStyles as PlayStyle[],
                random,
              );
              generatedPlayerTasks.push({
                clubId: club.id,
                squadType: 'FIRST_TEAM',
                squadRole: 'ROTATION',
                squadNumber: allocateNextSquadNumber(firstNums),
                durationSeasons: pickStaggeredPlayerRenewalSeasons(spec.age, random),
                spec,
              });
            }
          }
        }

        // Youth squad auto-regen replenishment (User Note #1)
        let youthGkRemaining = plan.youthRegenGkNeeded;
        const youthCats = { ...plan.youthCategoryCounts };
        for (let i = 0; i < plan.youthRegenNeeded; i++) {
          const needGk = youthGkRemaining > 0;
          const pos = pickBalancedPosition(positionList, needGk, youthCats, random);
          const cat = classifyPositionCategory(pos.code);
          if (cat !== 'GK') youthCats[cat]++;
          else if (youthGkRemaining > 0) youthGkRemaining--;
          const spec = generateAiYouthPlayerData(
            tier,
            academyLevel,
            club.country_id,
            nextSeason.season_number,
            pos,
            playStyles as PlayStyle[],
            random,
          );
          generatedPlayerTasks.push({
            clubId: club.id,
            squadType: 'YOUTH_U21',
            squadRole: 'ACADEMY',
            squadNumber: allocateNextSquadNumber(youthNums),
            durationSeasons: random() < 0.5 ? 3 : 4,
            spec,
          });
        }

        // --- B. AI Staff Baseline Coverage (skipped when ProcessSeasonTransition delegates to AiStaffLifecycleService) ---
        if (!skipStaffCoverage) {
          const existingRoles = activeStaffRolesByClub.get(club.id) || new Set<staff_contracts_role>();
          const pendingRoles = pendingStaffRolesByClub.get(club.id) || new Set<staff_contracts_role>();
          for (const roleSpec of getAiRequiredStaffRoles(tier, aiProfile)) {
            if (existingRoles.has(roleSpec.role) || pendingRoles.has(roleSpec.role)) continue;
            const freeCoach = claimFreeAgentCoach(tier, club.country_id, roleSpec.staffType);
            if (freeCoach) {
              const years = pickStaggeredStaffRenewalSeasons(freeCoach.age, random);
              const wage = calculateStaffWageValuation({
                ovr: freeCoach.ovr,
                potential: freeCoach.potential,
                age: freeCoach.age,
                reputation: freeCoach.reputation,
                staffType: freeCoach.staffType,
                roleOffered: roleSpec.role,
                coachingLicense: freeCoach.coachingLicense,
                isFreeAgent: true,
                previousTier: tier,
              });
              if (canSendStaffOffers) {
                freeAgentStaffOffersToCreate.push({
                  staff_id: freeCoach.id,
                  club_id: club.id,
                  current_club_id: null,
                  role_offered: roleSpec.role,
                  proposed_wage: wage.recommendedWage,
                  contract_years: years,
                  signing_bonus: 0,
                  compensation_fee: 0,
                  status: 'PENDING',
                  season_number: nextSeason.season_number,
                  season_day: 1,
                });
              } else {
                freeAgentStaffContractsToCreate.push({
                  staff_id: freeCoach.id,
                  club_id: club.id,
                  role: roleSpec.role,
                  squad_type: roleSpec.squadType,
                  start_season_id: BigInt(nextSeason.season_number),
                  start_season_day: 1,
                  end_season_id: BigInt(nextSeason.season_number + years - 1),
                  end_season_day: seasonDays,
                  start_date: startDate,
                  end_date: computeContractEndDate(startDate, years, seasonDays),
                  salary: wage.recommendedWage,
                  salary_currency_id: currencyId,
                  status: 'ACTIVE',
                });
              }
            } else {
              const spec = generateAiStaffData(
                tier,
                roleSpec.role,
                club.country_id,
                nextSeason.season_number,
                formationIds,
                random,
              );
              generatedStaffTasks.push({
                clubId: club.id,
                role: roleSpec.role,
                squadType: roleSpec.squadType,
                durationSeasons: pickStaggeredStaffRenewalSeasons(spec.age, random),
                spec,
              });
            }
          }
        }

        // --- C. Elite Seasonal Budget Injection (+100M, 500M cap), Sponsorships & Transfer Listings ---
        const acc = accountByClub.get(club.id);
        let plannedSponsorIncome = 0;
        let plannedEliteGrant = 0;

        if (acc && aiProfile === 'ELITE') {
          const grant = computeEliteSeasonalBudgetGrant(acc.balanceCash);
          if (grant > 0) {
            plannedEliteGrant = grant;
            eliteBudgetGrantsToPersist.push({
              clubId: club.id,
              accountId: acc.id,
              amount: grant,
            });
          }
        }

        if (acc && (activeSponsorCountByClub.get(club.id) || 0) === 0 && sponsorsCatalog.length > 0) {
          const profile = sponsorshipProfile(club.reputation, financeLevel);
          const pickedSponsors = selectSponsors(sponsorsCatalog, tierConfig.sponsorCount, profile.appeal, random);
          for (const sponsor of pickedSponsors) {
            const amount = Math.min(tierConfig.sponsorCap, rollSponsorshipAmount(profile.appeal, random));
            plannedSponsorIncome += amount;
            sponsorshipsToCreate.push({
              club_id: club.id,
              sponsor_id: sponsor.id,
              season_id: nextSeason.id,
              start_date: startDate,
              end_date: seasonEndDate,
              amount,
              currency_id: currencyId,
              status: 'ACTIVE',
            });
          }
        }

        if (acc) {
          const promotedSet = new Set<bigint>(plan.promoteToFirstTeamIds);
          const releasedSet = new Set<bigint>(plan.releaseOverflowYouthIds);
          const distressCandidates: AiDistressPlayerCandidate[] = [];
          for (const p of roster) {
            if (releasedSet.has(p.id)) continue;
            const meta = distressMetaByPlayer.get(p.id);
            distressCandidates.push({
              id: p.id,
              ovr: p.ovr,
              marketValue: meta?.marketValue ?? 0,
              squadType: promotedSet.has(p.id) ? 'FIRST_TEAM' : p.squadType,
              isGoalkeeper: p.isGoalkeeper,
              isTransferListed: meta?.isTransferListed ?? false,
            });
          }
          const projectedBalance = acc.balanceCash + plannedSponsorIncome + plannedEliteGrant;
          const distressPlan = planAiFinancialDistressListings(tier, projectedBalance, distressCandidates);
          const listedIdsForClub = new Set<bigint>();
          if (distressPlan.inDistress && distressPlan.toList.length > 0) {
            summary.aiDistressClubsCount++;
            for (const item of distressPlan.toList) {
              distressListingsToPersist.push(item);
              listedIdsForClub.add(item.playerId);
            }
          }

          // Elite AI end-of-season sell-off for low-rating or low-appearance First Team players
          // Excludes freshly graduated U21 academy players (promotedSet) and high-potential youth prospects.
          const eliteSellOffIds = new Set<bigint>();
          if (aiProfile === 'ELITE' && completedSeason) {
            const sellOffCandidates: EliteSellOffCandidate[] = [];
            for (const p of roster) {
              if (releasedSet.has(p.id) || promotedSet.has(p.id)) continue;
              if (p.age <= ELITE_AI_MAX_YOUTH_AGE && p.potential >= ELITE_AI_MIN_YOUTH_POTENTIAL) continue;
              const meta = distressMetaByPlayer.get(p.id);
              const stat = elitePlayerStatsMap.get(p.id);
              sellOffCandidates.push({
                id: p.id,
                age: p.age,
                ovr: p.ovr,
                potential: p.potential,
                marketValue: meta?.marketValue ?? 0,
                squadType: p.squadType,
                isGoalkeeper: p.isGoalkeeper,
                isOnActiveLoan: eliteActiveLoanPlayerIds.has(p.id),
                isTransferListed: meta?.isTransferListed ?? false,
                appearances: stat?.appearances ?? 0,
                averageRating: stat?.averageRating ?? 0,
              });
            }
            const sellOffDecisions = planEliteEndOfSeasonSellOff(sellOffCandidates);
            for (const decision of sellOffDecisions) {
              eliteSellOffIds.add(decision.playerId);
              if (!listedIdsForClub.has(decision.playerId)) {
                distressListingsToPersist.push({
                  playerId: decision.playerId,
                  askingPrice: decision.askingPrice,
                });
                listedIdsForClub.add(decision.playerId);
                summary.aiEliteSellOffListedCount++;
              }
            }
          }

          // SELLING_CLUB proactive end-of-season profit-taking listings (age 21-25 peak assets at 115-130% value)
          if (aiProfile === 'SELLING_CLUB') {
            const profitCandidates: SellingClubProfitCandidate[] = [];
            for (const p of roster) {
              if (releasedSet.has(p.id) || promotedSet.has(p.id)) continue;
              const meta = distressMetaByPlayer.get(p.id);
              profitCandidates.push({
                id: p.id,
                age: p.age,
                ovr: p.ovr,
                potential: p.potential,
                marketValue: meta?.marketValue ?? 0,
                squadType: p.squadType,
                isGoalkeeper: p.isGoalkeeper,
                isOnActiveLoan: eliteActiveLoanPlayerIds.has(p.id),
                isTransferListed: meta?.isTransferListed ?? false,
              });
            }
            const profitDecisions = planSellingClubProfitListings(profitCandidates, tier);
            for (const decision of profitDecisions) {
              eliteSellOffIds.add(decision.playerId);
              if (!listedIdsForClub.has(decision.playerId)) {
                distressListingsToPersist.push({
                  playerId: decision.playerId,
                  askingPrice: decision.askingPrice,
                });
                listedIdsForClub.add(decision.playerId);
                summary.aiEliteSellOffListedCount++;
              }
            }
          }

          if (distressPlan.toDelistIds.length > 0) {
            for (const pid of distressPlan.toDelistIds) {
              if (!eliteSellOffIds.has(pid)) {
                distressDelistPlayerIds.push(pid);
              }
            }
          }
        }
      }

      // === Persist batch mutations ===
      if (overflowReleaseIds.length > 0) {
        for (const chunk of this.chunkArray(overflowReleaseIds, SQL_CHUNK_SIZE)) {
          await this.prisma.players.updateMany({
            where: { id: { in: chunk } },
            data: { current_club_id: null, squad_number: null },
          });
          await this.prisma.player_contracts.updateMany({
            where: { player_id: { in: chunk }, status: 'ACTIVE' },
            data: { status: 'EXPIRED', end_date: startDate },
          });
          if (typeof this.prisma.player_status?.updateMany === 'function') {
            await this.prisma.player_status.updateMany({
              where: { player_id: { in: chunk } },
              data: { is_transfer_listed: false, is_loan_listed: false, asking_price: null },
            });
          }
          if (typeof this.prisma.club_tactic_positions?.updateMany === 'function') {
            await this.prisma.club_tactic_positions.updateMany({
              where: { player_id: { in: chunk } },
              data: { player_id: null },
            });
          }
        }
        summary.aiReleasedOverflowYouthCount += overflowReleaseIds.length;
      }

      if (promoteUpdates.length > 0) {
        await this.runWithConcurrency(promoteUpdates, CREATE_CONCURRENCY, async (item) => {
          await this.prisma.players.update({
            where: { id: item.playerId },
            data: { squad_type: 'FIRST_TEAM', squad_number: item.squadNumber },
          });
        });
        for (const chunk of this.chunkArray(promoteUpdates.map((p) => p.playerId), SQL_CHUNK_SIZE)) {
          await this.prisma.player_contracts.updateMany({
            where: { player_id: { in: chunk }, status: 'ACTIVE', squad_role: 'ACADEMY' },
            data: { squad_role: 'ROTATION' },
          });
        }
        summary.aiPromotedYouthCount += promoteUpdates.length;
      }

      if (freeAgentPlayerSignings.length > 0) {
        await this.runWithConcurrency(freeAgentPlayerSignings, CREATE_CONCURRENCY, async (signing) => {
          await this.prisma.players.update({
            where: { id: signing.playerId },
            data: {
              current_club_id: signing.clubId,
              squad_type: 'FIRST_TEAM',
              squad_number: signing.squadNumber,
            },
          });
        });

        const freePlayerIds = freeAgentPlayerSignings.map((s) => s.playerId);
        if (typeof this.prisma.player_status?.updateMany === 'function') {
          for (const chunk of this.chunkArray(freePlayerIds, SQL_CHUNK_SIZE)) {
            await this.prisma.player_status.updateMany({
              where: { player_id: { in: chunk } },
              data: { is_transfer_listed: false, is_loan_listed: false, asking_price: null },
            });
          }
        }
        if (typeof this.prisma.player_contracts?.createMany === 'function') {
          const contractRows: Prisma.player_contractsCreateManyInput[] = freeAgentPlayerSignings.map((s) => ({
            player_id: s.playerId,
            club_id: s.clubId,
            start_season_id: BigInt(nextSeason.season_number),
            start_season_day: 1,
            end_season_id: BigInt(nextSeason.season_number + s.durationSeasons - 1),
            end_season_day: seasonDays,
            start_date: startDate,
            end_date: computeContractEndDate(startDate, s.durationSeasons, seasonDays),
            salary: s.salary,
            salary_currency_id: currencyId,
            squad_role: 'ROTATION',
            status: 'ACTIVE',
            is_loan_contract: false,
          }));
          for (const chunk of this.chunkArray(contractRows, SQL_CHUNK_SIZE)) {
            await this.prisma.player_contracts.createMany({ data: chunk });
          }
        }
        if (typeof this.prisma.transfer_offers?.updateMany === 'function') {
          for (const chunk of this.chunkArray(freePlayerIds, SQL_CHUNK_SIZE)) {
            await this.prisma.transfer_offers.updateMany({
              where: { player_id: { in: chunk }, status: 'PENDING' },
              data: { status: 'REJECTED' },
            });
          }
        }
        if (typeof this.prisma.player_statistics?.createMany === 'function') {
          const existingStatKeys = new Set<string>();
          if (typeof this.prisma.player_statistics?.findMany === 'function') {
            for (const chunk of this.chunkArray(freePlayerIds, SQL_CHUNK_SIZE)) {
              const existingStats = await this.prisma.player_statistics.findMany({
                where: { player_id: { in: chunk }, season_id: nextSeason.id },
                select: { player_id: true, club_id: true },
              });
              for (const row of existingStats) {
                existingStatKeys.add(`${row.player_id.toString()}:${row.club_id.toString()}`);
              }
            }
          }
          const statRows: Prisma.player_statisticsCreateManyInput[] = freeAgentPlayerSignings
            .filter((s) => !existingStatKeys.has(`${s.playerId.toString()}:${s.clubId.toString()}`))
            .map((s) => ({
              player_id: s.playerId,
              club_id: s.clubId,
              season_id: nextSeason.id,
            }));
          for (const chunk of this.chunkArray(statRows, SQL_CHUNK_SIZE)) {
            await this.prisma.player_statistics.createMany({ data: chunk });
          }
        }
        summary.aiSignedFreeAgentPlayersCount += freeAgentPlayerSignings.length;
      }

      if (generatedPlayerTasks.length > 0) {
        await this.runWithConcurrency(generatedPlayerTasks, CREATE_CONCURRENCY, async (task) => {
          const { spec } = task;
          const tactics = playerTacticsForCreate(spec.tactics, playStyles as PlayStyle[], spec.positionCode);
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
              trained_club_id: task.squadType === 'YOUTH_U21' ? task.clubId : null,
              squad_type: task.squadType,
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
                  start_season_id: BigInt(nextSeason.season_number),
                  start_season_day: 1,
                  end_season_id: BigInt(nextSeason.season_number + task.durationSeasons - 1),
                  end_season_day: seasonDays,
                  start_date: startDate,
                  end_date: computeContractEndDate(startDate, task.durationSeasons, seasonDays),
                  salary: spec.weeklyWage,
                  salary_currency_id: currencyId,
                  squad_role: task.squadRole,
                  status: 'ACTIVE',
                  is_loan_contract: false,
                },
              },
              player_statistics: {
                create: { club_id: task.clubId, season_id: nextSeason.id },
              },
            },
          });
          if (task.squadType === 'YOUTH_U21') summary.aiGeneratedYouthRegensCount++;
          else summary.aiGeneratedSeniorPlayersCount++;
        });
      }

      if (freeAgentStaffOffersToCreate.length > 0 && canSendStaffOffers) {
        for (const chunk of this.chunkArray(freeAgentStaffOffersToCreate, SQL_CHUNK_SIZE)) {
          const created = await this.prisma.staff_offers.createMany({ data: chunk });
          summary.aiStaffOffersSentCount += created.count;
        }
      }

      if (freeAgentStaffContractsToCreate.length > 0 && typeof this.prisma.staff_contracts?.createMany === 'function') {
        for (const chunk of this.chunkArray(freeAgentStaffContractsToCreate, SQL_CHUNK_SIZE)) {
          await this.prisma.staff_contracts.createMany({ data: chunk });
        }
        summary.aiHiredFreeAgentStaffCount += freeAgentStaffContractsToCreate.length;
      }

      if (generatedStaffTasks.length > 0 && typeof this.prisma.staff?.create === 'function') {
        await this.runWithConcurrency(generatedStaffTasks, CREATE_CONCURRENCY, async (task) => {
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
                  start_season_id: BigInt(nextSeason.season_number),
                  start_season_day: 1,
                  end_season_id: BigInt(nextSeason.season_number + task.durationSeasons - 1),
                  end_season_day: seasonDays,
                  start_date: startDate,
                  end_date: computeContractEndDate(startDate, task.durationSeasons, seasonDays),
                  salary: spec.weeklyWage,
                  salary_currency_id: currencyId,
                  status: 'ACTIVE',
                },
              },
            },
          });
          summary.aiGeneratedStaffCount++;
        });
      }

      if (eliteBudgetGrantsToPersist.length > 0 && typeof this.prisma.financial_accounts?.update === 'function') {
        const grantKeys = eliteBudgetGrantsToPersist.map(
          (g) => `AI_ELITE_SEASON_GRANT_${g.clubId.toString()}_${nextSeason.id.toString()}`,
        );
        const existingGrantKeys = new Set<string>();
        if (typeof this.prisma.financial_transactions?.findMany === 'function') {
          for (const chunk of this.chunkArray(grantKeys, SQL_CHUNK_SIZE)) {
            const rows = await this.prisma.financial_transactions.findMany({
              where: { idempotency_key: { in: chunk } },
              select: { idempotency_key: true },
            });
            for (const row of rows) {
              if (row.idempotency_key) existingGrantKeys.add(row.idempotency_key);
            }
          }
        }

        const pendingGrants = eliteBudgetGrantsToPersist.filter(
          (g) => !existingGrantKeys.has(`AI_ELITE_SEASON_GRANT_${g.clubId.toString()}_${nextSeason.id.toString()}`),
        );
        if (pendingGrants.length > 0) {
          await this.runWithConcurrency(pendingGrants, CREATE_CONCURRENCY, async (grant) => {
            const idempotencyKey = `AI_ELITE_SEASON_GRANT_${grant.clubId.toString()}_${nextSeason.id.toString()}`;
            const applyGrant = async (tx: any) => {
              if (typeof tx.financial_transactions?.create === 'function') {
                await tx.financial_transactions.create({
                  data: {
                    club_id: grant.clubId,
                    financial_account_id: grant.accountId,
                    type: 'OWNER_INJECTION',
                    category: 'OWNER_INJECTION',
                    amount: grant.amount,
                    currency_type: 'CASH',
                    reference_type: 'SEASON_ELITE_GRANT',
                    reference_id: nextSeason.id,
                    description: 'Bơm ngân sách đầu mùa giải cho CLB Elite AI (+100M, trần 500M)',
                    season_id: nextSeason.id,
                    season_day: 1,
                    transaction_date: startDate,
                    idempotency_key: idempotencyKey,
                  },
                });
              }
              await tx.financial_accounts.update({
                where: { id: grant.accountId },
                data: { balance_cash: { increment: grant.amount } },
              });
            };
            try {
              if (typeof this.prisma.$transaction === 'function') {
                await this.prisma.$transaction((tx) => applyGrant(tx));
              } else {
                await applyGrant(this.prisma);
              }
              summary.aiEliteBudgetGrantsCount++;
            } catch (error: any) {
              if (error?.code === 'P2002') {
                return;
              }
              throw error;
            }
          });
        }
      }

      if (distressListingsToPersist.length > 0) {
        if (typeof this.prisma.player_status?.upsert === 'function') {
          await this.runWithConcurrency(distressListingsToPersist, CREATE_CONCURRENCY, async (item) => {
            await this.prisma.player_status.upsert({
              where: { player_id: item.playerId },
              create: {
                player_id: item.playerId,
                is_transfer_listed: true,
                is_loan_listed: false,
                asking_price: item.askingPrice,
              },
              update: {
                is_transfer_listed: true,
                is_loan_listed: false,
                asking_price: item.askingPrice,
              },
            });
          });
          summary.aiDistressListedPlayersCount += distressListingsToPersist.length;
        } else if (typeof this.prisma.player_status?.updateMany === 'function') {
          await this.runWithConcurrency(distressListingsToPersist, CREATE_CONCURRENCY, async (item) => {
            await this.prisma.player_status.updateMany({
              where: { player_id: item.playerId },
              data: {
                is_transfer_listed: true,
                is_loan_listed: false,
                asking_price: item.askingPrice,
              },
            });
          });
          summary.aiDistressListedPlayersCount += distressListingsToPersist.length;
        }
      }

      if (distressDelistPlayerIds.length > 0 && typeof this.prisma.player_status?.updateMany === 'function') {
        for (const chunk of this.chunkArray(distressDelistPlayerIds, SQL_CHUNK_SIZE)) {
          await this.prisma.player_status.updateMany({
            where: { player_id: { in: chunk } },
            data: { is_transfer_listed: false, asking_price: null },
          });
        }
        summary.aiDistressDelistedPlayersCount += distressDelistPlayerIds.length;
      }

      if (
        sponsorshipsToCreate.length > 0 &&
        typeof this.prisma.$transaction === 'function' &&
        typeof this.prisma.club_sponsorships?.findMany === 'function' &&
        typeof this.prisma.club_sponsorships?.createMany === 'function'
      ) {
        const sponsorClubIds = Array.from(new Set<bigint>(
          sponsorshipsToCreate.map((row) => BigInt(row.club_id)),
        )).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        const accountIds = Array.from(
          new Set(
            sponsorClubIds
              .map((clubId) => accountByClub.get(clubId)?.id)
              .filter((id): id is bigint => id !== undefined),
          ),
        );
        const sponsorResult = await this.prisma.$transaction(async (tx) => {
          if (typeof tx.$queryRaw === 'function' && sponsorClubIds.length > 0) {
            const clubSql = Prisma.join(sponsorClubIds.map((id) => Prisma.sql`${id}`));
            await tx.$queryRaw(Prisma.sql`SELECT id FROM clubs WHERE id IN (${clubSql}) ORDER BY id FOR UPDATE`);
          }
          if (typeof tx.$queryRaw === 'function' && accountIds.length > 0) {
            const accountSql = Prisma.join(accountIds.map((id) => Prisma.sql`${id}`));
            await tx.$queryRaw(Prisma.sql`SELECT id FROM financial_accounts WHERE id IN (${accountSql}) ORDER BY id FOR UPDATE`);
          }

          const existingSponsorships = sponsorClubIds.length > 0
            ? await tx.club_sponsorships.findMany({
                where: { club_id: { in: sponsorClubIds }, season_id: nextSeason.id },
                select: { club_id: true, sponsor_id: true },
              })
            : [];
          const sponsorshipKey = (clubId: bigint, sponsorId: bigint) => `${clubId.toString()}:${sponsorId.toString()}`;
          const existingKeys = new Set(existingSponsorships.map((row) => sponsorshipKey(BigInt(row.club_id), BigInt(row.sponsor_id))));
          const rowsToCreate = sponsorshipsToCreate.filter(
            (row) => !existingKeys.has(sponsorshipKey(BigInt(row.club_id), BigInt(row.sponsor_id))),
          );

          let insertedCount = 0;
          for (const chunk of this.chunkArray(rowsToCreate, SQL_CHUNK_SIZE)) {
            const created = await tx.club_sponsorships.createMany({ data: chunk, skipDuplicates: true });
            insertedCount += created.count;
          }
          if (insertedCount !== rowsToCreate.length) {
            throw new Error('Sponsorship rows changed during season maintenance; retry the transaction');
          }

          const newKeys = new Set(rowsToCreate.map((row) => sponsorshipKey(BigInt(row.club_id), BigInt(row.sponsor_id))));
          const insertedRows = rowsToCreate.length > 0
            ? (await tx.club_sponsorships.findMany({
                where: { club_id: { in: sponsorClubIds }, season_id: nextSeason.id },
                select: { id: true, club_id: true, sponsor_id: true, amount: true },
              })).filter((row) => newKeys.has(sponsorshipKey(BigInt(row.club_id), BigInt(row.sponsor_id))))
            : [];
          if (insertedRows.length !== rowsToCreate.length) {
            throw new Error('Could not verify inserted sponsorship rows; retry the transaction');
          }

          const accountIdByClub = new Map<bigint, bigint>();
          for (const [clubId, account] of accountByClub.entries()) accountIdByClub.set(clubId, account.id);
          const sponsorshipCashByAccount = new Map<bigint, number>();
          const financialRows: Prisma.financial_transactionsCreateManyInput[] = [];
          for (const row of insertedRows) {
            const accountId = accountIdByClub.get(BigInt(row.club_id));
            if (!accountId) throw new Error(`Missing financial account for sponsored club ${row.club_id}`);
            const amount = Number(row.amount);
            sponsorshipCashByAccount.set(accountId, (sponsorshipCashByAccount.get(accountId) || 0) + amount);
            financialRows.push({
              club_id: row.club_id,
              financial_account_id: accountId,
              type: 'SPONSORSHIP',
              category: 'SPONSORSHIP',
              amount,
              currency_type: 'CASH',
              reference_type: 'CLUB_SPONSORSHIP',
              reference_id: row.id,
              description: 'Thu nhập tài trợ mùa giải của CLB AI',
              season_id: nextSeason.id,
              season_day: 1,
              transaction_date: startDate,
              idempotency_key: `AI_SPONSORSHIP_${row.id.toString()}`,
            });
          }

          const cashEntries = Array.from(sponsorshipCashByAccount.entries()).filter(([, delta]) => delta > 0);
          if (cashEntries.length > 0 && typeof tx.$executeRaw === 'function') {
            for (const chunk of this.chunkArray(cashEntries, SQL_CHUNK_SIZE)) {
              const deltaCases = Prisma.join(
                chunk.map(([accountId, delta]) => Prisma.sql`WHEN ${accountId} THEN ${delta}`),
                ' ',
              );
              const ids = Prisma.join(chunk.map(([accountId]) => Prisma.sql`${accountId}`));
              await tx.$executeRaw(Prisma.sql`
                UPDATE financial_accounts
                SET balance_cash = balance_cash + CASE id ${deltaCases} ELSE 0 END
                WHERE id IN (${ids})
              `);
            }
          } else {
            for (const [accountId, delta] of cashEntries) {
              await tx.financial_accounts.update({ where: { id: accountId }, data: { balance_cash: { increment: delta } } });
            }
          }

          for (const chunk of this.chunkArray(financialRows, SQL_CHUNK_SIZE)) {
            await tx.financial_transactions.createMany({ data: chunk, skipDuplicates: true });
          }
          return { insertedCount };
        }, { timeout: 120000, isolationLevel: 'ReadCommitted' });
        summary.aiSponsorshipsCreatedCount += sponsorResult.insertedCount;
      }
    }

    this.logger.log(
      `[maintainUnownedClubsForNewSeason] World ${worldId} S${nextSeason.season_number}: clubs=${summary.clubsProcessed}, promotedYouth=${summary.aiPromotedYouthCount}, overflowReleased=${summary.aiReleasedOverflowYouthCount}, signedFA=${summary.aiSignedFreeAgentPlayersCount}, genSenior=${summary.aiGeneratedSeniorPlayersCount}, genYouthRegens=${summary.aiGeneratedYouthRegensCount}, staffOffersSent=${summary.aiStaffOffersSentCount}, hiredFAStaff=${summary.aiHiredFreeAgentStaffCount}, genStaff=${summary.aiGeneratedStaffCount}, sponsors=${summary.aiSponsorshipsCreatedCount}, distressClubs=${summary.aiDistressClubsCount}, distressListed=${summary.aiDistressListedPlayersCount}, distressDelisted=${summary.aiDistressDelistedPlayersCount}`,
    );

    return summary;
  }

  /**
   * Mid-season financial distress refresh (triggered when entering Day 18 transfer window):
   * Lists top-value sellable players for AI clubs that fell below `minCashReserve` during Days 1–17,
   * and delists players for AI clubs whose balance recovered.
   */
  async refreshAiFinancialDistressListings(
    worldId: bigint,
    countryId?: string,
  ): Promise<{ clubsChecked: number; distressClubsCount: number; listedCount: number; delistedCount: number }> {
    const result = { clubsChecked: 0, distressClubsCount: 0, listedCount: 0, delistedCount: 0 };
    if (
      typeof this.prisma.clubs?.findMany !== 'function' ||
      typeof this.prisma.players?.findMany !== 'function'
    ) {
      return result;
    }

    const countryFilterId = parseOptionalPositiveBigInt(countryId, 'ID quốc gia') ?? null;
    const unownedClubs = await this.prisma.clubs.findMany({
      where: {
        world_id: worldId,
        owner_user_id: null,
        ...(countryFilterId ? { country_id: countryFilterId } : {}),
      },
      select: {
        id: true,
        ai_profile: true,
        competitions: { select: { tier: true } },
        financial_accounts: { select: { balance_cash: true }, orderBy: { id: 'asc' }, take: 1 },
      },
      orderBy: { id: 'asc' },
    });
    if (unownedClubs.length === 0) return result;
    result.clubsChecked = unownedClubs.length;

    for (const clubBatch of this.chunkArray(unownedClubs, CLUB_BATCH_SIZE)) {
      const batchClubIds = clubBatch.map((c) => c.id);
      const batchPlayers = await this.prisma.players.findMany({
        where: { current_club_id: { in: batchClubIds } },
        select: {
          id: true,
          current_club_id: true,
          ovr: true,
          market_value: true,
          squad_type: true,
          player_status: { select: { is_transfer_listed: true } },
          player_positions: { select: { is_preferred: true, positions: { select: { code: true } } } },
        },
      });

      const candidatesByClub = new Map<bigint, AiDistressPlayerCandidate[]>();
      for (const p of batchPlayers as any[]) {
        if (!p.current_club_id) continue;
        const posCode =
          p.player_positions?.find((pos: any) => pos.is_preferred)?.positions?.code ||
          p.player_positions?.[0]?.positions?.code ||
          'CM';
        const list = candidatesByClub.get(p.current_club_id) || [];
        list.push({
          id: p.id,
          ovr: p.ovr,
          marketValue: Number(p.market_value || 0),
          squadType: p.squad_type,
          isGoalkeeper: classifyPositionCategory(posCode) === 'GK',
          isTransferListed: Boolean(p.player_status?.is_transfer_listed),
        });
        candidatesByClub.set(p.current_club_id, list);
      }

      const toList: AiDistressListingDecision[] = [];
      const toDelist: bigint[] = [];

      for (const club of clubBatch) {
        const balance = club.financial_accounts?.[0]?.balance_cash;
        if (balance == null) continue;
        const tier = normalizeClubTier(club.competitions?.tier);
        const plan = planAiFinancialDistressListings(
          tier,
          Number(balance),
          candidatesByClub.get(club.id) || [],
        );
        if (plan.inDistress && plan.toList.length > 0) {
          result.distressClubsCount++;
          toList.push(...plan.toList);
        }
        // Không gỡ nhầm danh sách thanh lý / rao bán chốt lời của CLB ELITE hoặc SELLING_CLUB ở kỳ quét distress giữa mùa
        if (
          plan.toDelistIds.length > 0 &&
          !getAiProfileConfig((club as any).ai_profile).preserveListingsOnDistressRefresh
        ) {
          toDelist.push(...plan.toDelistIds);
        }
      }

      if (toList.length > 0 && typeof this.prisma.player_status?.upsert === 'function') {
        await this.runWithConcurrency(toList, CREATE_CONCURRENCY, async (item) => {
          await this.prisma.player_status.upsert({
            where: { player_id: item.playerId },
            create: {
              player_id: item.playerId,
              is_transfer_listed: true,
              is_loan_listed: false,
              asking_price: item.askingPrice,
            },
            update: {
              is_transfer_listed: true,
              is_loan_listed: false,
              asking_price: item.askingPrice,
            },
          });
        });
        result.listedCount += toList.length;
      }

      if (toDelist.length > 0 && typeof this.prisma.player_status?.updateMany === 'function') {
        for (const chunk of this.chunkArray(toDelist, SQL_CHUNK_SIZE)) {
          await this.prisma.player_status.updateMany({
            where: { player_id: { in: chunk } },
            data: { is_transfer_listed: false, asking_price: null },
          });
        }
        result.delistedCount += toDelist.length;
      }
    }

    if (result.listedCount > 0 || result.delistedCount > 0) {
      this.logger.log(
        `[refreshAiFinancialDistressListings] World ${worldId}: distressClubs=${result.distressClubsCount}, listed=${result.listedCount}, delisted=${result.delistedCount}`,
      );
    }
    return result;
  }

  /**
   * Step 6.1 of Season Transition (runs right after `age = age + 1`):
   * Applies end-of-season attribute decline for ALL active players (both human & AI clubs):
   * 1. Veterans (outfield >= 30, GK >= 33) decline in physical/technical attributes scaled by `professionalism`.
   * 2. Any player who played >= 8 matches in `completedSeasonId` with weighted `average_rating < 6.0`
   *    suffers poor-season attribute drops.
   */
  async applySeasonalAttributeDecline(
    worldId: bigint,
    completedSeasonId: bigint,
    random: () => number = Math.random,
  ): Promise<{
    playersChecked: number;
    agingDeclinedCount: number;
    poorSeasonDeclinedCount: number;
    totalAttributeDrops: number;
  }> {
    const summary = {
      playersChecked: 0,
      agingDeclinedCount: 0,
      poorSeasonDeclinedCount: 0,
      totalAttributeDrops: 0,
    };

    if (
      typeof this.prisma.players?.findMany !== 'function' ||
      typeof this.prisma.player_attributes?.update !== 'function'
    ) {
      return summary;
    }

    // 1. Aggregate completed-season poor-season candidates in SQL (bounded memory, no >65k bind params)
    const seasonStatsByPlayer = new Map<
      bigint,
      { appearances: number; ratingSum: number }
    >();
    const poorSeasonPlayerIds: bigint[] = [];

    if (typeof (this.prisma as any).$queryRaw === 'function') {
      const poorRows = await this.prisma.$queryRaw<
        Array<{ player_id: bigint; total_apps: number | bigint; weighted_rating_sum: number }>
      >(Prisma.sql`
        SELECT
          ps.player_id,
          SUM(ps.appearances) AS total_apps,
          SUM(ps.average_rating * ps.appearances) AS weighted_rating_sum
        FROM player_statistics ps
        INNER JOIN players p ON p.id = ps.player_id
        WHERE ps.season_id = ${completedSeasonId}
          AND ps.appearances > 0
          AND ps.average_rating > 0
          AND p.world_id = ${worldId}
        GROUP BY ps.player_id
        HAVING SUM(ps.appearances) >= ${POOR_SEASON_MIN_APPEARANCES}
          AND (SUM(ps.average_rating * ps.appearances) / SUM(ps.appearances)) < ${POOR_SEASON_RATING_THRESHOLD}
      `);
      for (const row of poorRows) {
        const pid = BigInt(row.player_id);
        const apps = Number(row.total_apps) || 0;
        const sum = Number(row.weighted_rating_sum) || 0;
        if (apps >= POOR_SEASON_MIN_APPEARANCES && sum > 0) {
          seasonStatsByPlayer.set(pid, { appearances: apps, ratingSum: sum });
          poorSeasonPlayerIds.push(pid);
        }
      }
    } else if (typeof this.prisma.player_statistics?.findMany === 'function') {
      const statRows = await this.prisma.player_statistics.findMany({
        where: {
          season_id: completedSeasonId,
          appearances: { gt: 0 },
          players: { world_id: worldId },
        },
        select: {
          player_id: true,
          appearances: true,
          average_rating: true,
        },
      });
      for (const row of statRows) {
        const apps = Math.max(0, Number(row.appearances) || 0);
        const avg = Number(row.average_rating) || 0;
        if (apps <= 0 || avg <= 0) continue;
        const agg = seasonStatsByPlayer.get(row.player_id) || { appearances: 0, ratingSum: 0 };
        agg.appearances += apps;
        agg.ratingSum += avg * apps;
        seasonStatsByPlayer.set(row.player_id, agg);
      }
      for (const [playerId, agg] of seasonStatsByPlayer.entries()) {
        const weightedAvg = agg.appearances > 0 ? agg.ratingSum / agg.appearances : 0;
        if (
          agg.appearances >= POOR_SEASON_MIN_APPEARANCES &&
          weightedAvg > 0 &&
          weightedAvg < POOR_SEASON_RATING_THRESHOLD
        ) {
          poorSeasonPlayerIds.push(playerId);
        }
      }
    }

    // 2. Collect unique non-retired candidate IDs safely (aging >=30 + chunked poor-season IDs to avoid ER_PS_MANY_PARAM)
    const candidateIdSet = new Set<bigint>();
    const agingCandidateRows = await this.prisma.players.findMany({
      where: {
        world_id: worldId,
        is_retired: false,
        age: { gte: 30 },
        player_contracts: { none: { status: 'RETIRED' } },
      },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    for (const row of agingCandidateRows) candidateIdSet.add(row.id);

    const remainingPoorIds = poorSeasonPlayerIds.filter((id) => !candidateIdSet.has(id));
    for (const idChunk of this.chunkArray(remainingPoorIds, SQL_CHUNK_SIZE)) {
      const activePoorRows = await this.prisma.players.findMany({
        where: {
          id: { in: idChunk },
          world_id: worldId,
          is_retired: false,
          player_contracts: { none: { status: 'RETIRED' } },
        },
        select: { id: true },
      });
      for (const row of activePoorRows) candidateIdSet.add(row.id);
    }

    if (candidateIdSet.size === 0) return summary;
    const allCandidateIds = Array.from(candidateIdSet).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    summary.playersChecked = allCandidateIds.length;
    for (const idChunk of this.chunkArray(allCandidateIds, CLUB_BATCH_SIZE)) {
      const players = await this.prisma.players.findMany({
        where: { id: { in: idChunk } },
        select: {
          id: true,
          age: true,
          ovr: true,
          player_attributes: true,
          player_mentality: { select: { professionalism: true, determination: true } },
          player_positions: {
            select: {
              is_preferred: true,
              positions: {
                select: {
                  code: true,
                  position_attributes: {
                    select: {
                      attribute_id: true,
                      multiplier: true,
                      is_key: true,
                      attributes: { select: { code: true } },
                    },
                  },
                },
              },
            },
          },
        },
      });

      const attrUpdates: Array<{ playerId: bigint; data: Record<string, number>; newOvr: number | null }> = [];

      for (const p of players) {
        if (!p.player_attributes) continue;
        const preferredPos =
          p.player_positions?.find((pos) => pos.is_preferred) || p.player_positions?.[0];
        const weights = preferredPos?.positions?.position_attributes ?? [];
        const posCode = preferredPos?.positions?.code || 'CM';
        const agg = seasonStatsByPlayer.get(p.id);
        const appearances = agg?.appearances ?? 0;
        const averageRating = appearances > 0 ? agg!.ratingSum / appearances : 0;

        const plan = planEndOfSeasonAttributeDecline(
          {
            age: p.age,
            ovr: p.ovr,
            positionCode: posCode,
            professionalism: p.player_mentality?.professionalism,
            determination: p.player_mentality?.determination,
            appearances,
            averageRating,
            attributes: p.player_attributes as unknown as Record<string, any>,
            positionWeights: weights,
          },
          random,
        );

        if (plan.drops.length === 0) continue;
        if (plan.hadAgingDecline) summary.agingDeclinedCount++;
        if (plan.hadPoorSeasonDecline) summary.poorSeasonDeclinedCount++;
        summary.totalAttributeDrops += plan.drops.length;
        attrUpdates.push({
          playerId: p.id,
          data: plan.updatedAttributes,
          newOvr: plan.ovrAfter < plan.ovrBefore ? plan.ovrAfter : null,
        });
      }

      if (attrUpdates.length > 0) {
        await this.runWithConcurrency(attrUpdates, CREATE_CONCURRENCY, async (item) => {
          await this.prisma.player_attributes.update({
            where: { player_id: item.playerId },
            data: item.data,
          });
          if (item.newOvr !== null && typeof this.prisma.players?.update === 'function') {
            await this.prisma.players.update({
              where: { id: item.playerId },
              data: { ovr: item.newOvr },
            });
          }
        });
      }
    }

    if (summary.totalAttributeDrops > 0) {
      this.logger.log(
        `[applySeasonalAttributeDecline] World ${worldId} S${completedSeasonId}: checked=${summary.playersChecked}, agingDeclined=${summary.agingDeclinedCount}, poorSeasonDeclined=${summary.poorSeasonDeclinedCount}, totalDrops=${summary.totalAttributeDrops}`,
      );
    }

    return summary;
  }
}
