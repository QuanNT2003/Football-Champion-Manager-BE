import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { GAME_TIME_ZONE } from '@/common/match-schedule';
import { TransfersService } from './transfers.service';
import {
  getClubSquadCapacity,
  getNextAvailableSquadNumber,
  resolveIncomingSquad,
} from '../players/squad-limits';
import {
  calculateStaffWageValuation,
  evaluatePlayerWageFromDb,
  evaluateStaffWageFromDb,
} from '@/common/wage-valuation';
import {
  MAX_MARKET_PLAYER_AGE,
  MAX_MARKET_STAFF_AGE,
} from '../competitions/ai-club-maintenance.rules';

/** Runs once daily at end of day (23:30 UTC), matching the pre-midnight player offer evaluation pass. */
export const FREE_AGENT_SETTLE_CRON = '0 30 11,23 * * *';

const MAX_SETTLE_WAGE = 100_000_000;
const isSingleSeatStaffRole = (role: string) => role.startsWith('HEAD_') || role.endsWith('_DIRECTOR');

@Injectable()
export class FreeAgentTransfersService {
  private readonly logger = new Logger(FreeAgentTransfersService.name);
  private running = false;

  constructor(
    @Optional() private readonly transfers?: TransfersService,
    @Optional() private readonly prisma?: PrismaService,
  ) {}

  /**
   * End-of-day cron (23:30 UTC) settling pending Free Agent player & staff auctions across all active worlds
   * before 00:00 UTC `advanceDay` closes the transfer window.
   */
  @Cron(FREE_AGENT_SETTLE_CRON, {
    name: 'daily-free-agent-settle',
    timeZone: GAME_TIME_ZONE,
  })
  async runEndOfDayCron() {
    if (this.running || !this.prisma) return;
    this.running = true;

    try {
      const timelines = await this.prisma.server_timeline.findMany({
        where: { is_paused: false },
        select: { world_id: true, season_id: true },
      });
      if (timelines.length === 0) return;

      const activeSeasons = await this.prisma.seasons.findMany({
        where: {
          id: { in: timelines.map((t) => t.season_id) },
          status: 'ACTIVE',
        },
        select: { id: true },
      });
      const activeSeasonIds = new Set(activeSeasons.map((s) => s.id.toString()));

      for (const timeline of timelines) {
        if (!activeSeasonIds.has(timeline.season_id.toString())) continue;
        try {
          await this.settleWorldInShortTransactions(timeline.world_id);
        } catch (error) {
          this.logger.error(`Không thể chốt đấu giá Free Agent ở thế giới ${timeline.world_id}`, error);
        }
      }
    } catch (error) {
      this.logger.error('Lỗi cron chốt đấu giá Free Agent cuối ngày', error);
    } finally {
      this.running = false;
    }
  }

  /**
   * End-of-day cron settlement: runs each Free Agent player & staff in its own short transaction
   * (15s timeout, row-level lock on player/staff + club only) so hundreds of bids never hit the
   * 120s interactive transaction limit (P2028) or hold a world-wide seasons lock blocking matches.
   */
  private async settleWorldInShortTransactions(worldId: bigint) {
    const db = this.prisma as unknown as Prisma.TransactionClient;
    const ctx = await this.prepareSettlementContext(db, worldId);
    if (!ctx) return;

    await this.rejectStaleFreeAgentOffers(db, worldId, ctx.timeline.is_transfer_window_open);

    const players = ctx.timeline.is_transfer_window_open
      ? await this.prisma.players.findMany({
          where: {
            world_id: worldId,
            current_club_id: null,
            transfer_offers: { some: { status: 'PENDING', to_club_id: null, is_loan: false } },
          },
          select: { id: true },
          orderBy: { id: 'asc' },
        })
      : [];

    for (const { id } of players) {
      try {
        await this.prisma.$transaction(
          async (tx) => {
            await this.settleSinglePlayer(tx, worldId, id, ctx);
          },
          { timeout: 15000, isolationLevel: 'ReadCommitted' },
        );
      } catch (err) {
        this.logger.warn(`Không thể chốt đấu giá Free Agent cầu thủ ${id} (world ${worldId}):`, err);
      }
    }

    const staffMembers = await this.prisma.staff.findMany({
      where: {
        world_id: worldId,
        staff_contracts: { none: { status: 'ACTIVE' } },
        staff_offers: { some: { status: 'PENDING', current_club_id: null } },
      },
      select: { id: true },
      orderBy: { id: 'asc' },
    });

    for (const { id } of staffMembers) {
      try {
        await this.prisma.$transaction(
          async (tx) => {
            await this.settleSingleStaff(tx, worldId, id, ctx);
          },
          { timeout: 15000, isolationLevel: 'ReadCommitted' },
        );
      } catch (err) {
        this.logger.warn(`Không thể chốt đấu giá Free Agent nhân sự ${id} (world ${worldId}):`, err);
      }
    }
  }

  private async prepareSettlementContext(tx: Prisma.TransactionClient, worldId: bigint) {
    const timeline = await tx.server_timeline.findUnique({ where: { world_id: worldId } });
    if (!timeline || timeline.is_paused) return null;

    const currency = await tx.currencies.findFirst({ where: { is_active: true, code: 'CASH' } });
    if (!currency) throw new Error('Không tìm thấy tiền tệ CASH cho hợp đồng tự do');
    const startDate = new Date(timeline.real_date);
    const seasonDays = Math.max(1, Number((timeline as any).total_season_days) || 36);
    const remainingDays = Math.max(0, seasonDays - timeline.season_day);
    const endDate = (years: number) =>
      new Date(startDate.getTime() + (remainingDays + years * seasonDays) * 86400000);

    return { timeline, currency, startDate, seasonDays, endDate };
  }

  private async rejectStaleFreeAgentOffers(
    tx: Prisma.TransactionClient,
    worldId: bigint,
    isTransferWindowOpen: boolean,
  ) {
    if (isTransferWindowOpen && typeof tx.transfer_offers?.updateMany === 'function') {
      await tx.transfer_offers.updateMany({
        where: {
          status: 'PENDING',
          to_club_id: null,
          is_loan: false,
          clubs_transfer_offers_from_club_idToclubs: { world_id: worldId },
          players: {
            OR: [
              { is_retired: true },
              { current_club_id: { not: null } },
              { age: { gt: MAX_MARKET_PLAYER_AGE } },
              { player_contracts: { some: { status: 'RETIRED' } } },
            ],
          },
        },
        data: { status: 'REJECTED' },
      });
    }

    if (typeof tx.staff_offers?.updateMany === 'function') {
      await tx.staff_offers.updateMany({
        where: {
          status: 'PENDING',
          current_club_id: null,
          clubs_staff_offers_club_idToclubs: { world_id: worldId },
          staff: {
            OR: [
              { is_retired: true },
              { age: { gt: MAX_MARKET_STAFF_AGE } },
              { staff_contracts: { some: { status: { in: ['ACTIVE', 'RETIRED'] } } } },
            ],
          },
        },
        data: { status: 'REJECTED', updated_at: new Date() },
      });
    }
  }

  /** Settles pending Free Agent player & staff offers for a world.
   * Safe & idempotent: called by the 23:30 UTC end-of-day cron and also as a final safety sweep inside `advanceDay`.
   */
  async settleDay(tx: Prisma.TransactionClient, worldId: bigint) {
    const ctx = await this.prepareSettlementContext(tx, worldId);
    if (!ctx) return;

    await this.rejectStaleFreeAgentOffers(tx, worldId, ctx.timeline.is_transfer_window_open);

    // Free-agent players still settle only while the player transfer window is open.
    const players = ctx.timeline.is_transfer_window_open
      ? await tx.players.findMany({
          where: {
            world_id: worldId, current_club_id: null,
            transfer_offers: { some: { status: 'PENDING', to_club_id: null, is_loan: false } },
          },
          select: { id: true }, orderBy: { id: 'asc' },
        })
      : [];
    for (const { id } of players) {
      await this.settleSinglePlayer(tx, worldId, id, ctx);
    }

    const staffMembers = await tx.staff.findMany({
      where: {
        world_id: worldId, staff_contracts: { none: { status: 'ACTIVE' } },
        staff_offers: { some: { status: 'PENDING', current_club_id: null } },
      },
      select: { id: true }, orderBy: { id: 'asc' },
    });
    for (const { id } of staffMembers) {
      await this.settleSingleStaff(tx, worldId, id, ctx);
    }
  }

  private async settleSinglePlayer(
    tx: Prisma.TransactionClient,
    worldId: bigint,
    id: bigint,
    ctx: NonNullable<Awaited<ReturnType<FreeAgentTransfersService['prepareSettlementContext']>>>,
  ) {
    const { timeline, currency, startDate, seasonDays, endDate } = ctx;
      await tx.$queryRaw`SELECT id FROM players WHERE id = ${id} FOR UPDATE`;
      const player = await tx.players.findUnique({ where: { id } });
      if (!player || player.current_club_id !== null) return;
      const playerRetiredFlag = Boolean((player as any).is_retired);
      const playerRetiredByAge = typeof (player as any).age === 'number' && Number((player as any).age) > MAX_MARKET_PLAYER_AGE;
      const retiredPlayerContract = !playerRetiredFlag && !playerRetiredByAge
        ? await tx.player_contracts.findFirst({ where: { player_id: id, status: 'RETIRED' } })
        : null;
      if (playerRetiredFlag || playerRetiredByAge || (retiredPlayerContract && retiredPlayerContract.status === 'RETIRED')) {
        await tx.transfer_offers.updateMany({
          where: { player_id: id, status: 'PENDING', to_club_id: null, is_loan: false },
          data: { status: 'REJECTED' },
        });
        return;
      }
      if (await tx.player_contracts.findFirst({ where: { player_id: id, status: 'ACTIVE' } })) return;
      const playerWage = await evaluatePlayerWageFromDb(tx, id, { isFreeAgent: true });
      const offers = await tx.transfer_offers.findMany({
        where: {
          player_id: id, status: 'PENDING', to_club_id: null, is_loan: false,
          proposed_wage: { gt: 0 },
          clubs_transfer_offers_from_club_idToclubs: { world_id: worldId },
        },
        orderBy: [
          { proposed_wage: 'desc' },
          { clubs_transfer_offers_from_club_idToclubs: { reputation: 'desc' } },
          { created_at: 'asc' }, { id: 'asc' },
        ],
      });
      const rejectedLowWageOfferIds: bigint[] = [];
      let signedOfferId: bigint | null = null;
      for (const offer of offers) {
        const offeredWage = Number(offer.proposed_wage);
        if (!Number.isFinite(offeredWage) || offeredWage <= 0 || offeredWage > MAX_SETTLE_WAGE) {
          rejectedLowWageOfferIds.push(offer.id);
          continue;
        }
        if (playerWage && offeredWage < playerWage.minAcceptableWage) {
          rejectedLowWageOfferIds.push(offer.id);
          continue;
        }
        // Lock the buyer as well to check squad capacity and allocate a unique shirt number.
        await tx.$queryRaw`SELECT id FROM clubs WHERE id = ${offer.from_club_id} FOR UPDATE`;
        const bidderClub =
          typeof tx.clubs?.findUnique === 'function'
            ? await tx.clubs.findUnique({ where: { id: offer.from_club_id }, select: { id: true, owner_user_id: true } })
            : null;
        const isUnownedAiClub = bidderClub != null && bidderClub.owner_user_id === null;
        const capacity = await getClubSquadCapacity(tx, offer.from_club_id, id);
        // Unowned AI clubs recruit Free Agents specifically to fill First Team shortages;
        // route to FIRST_TEAM when open so U21 free agents are not diverted into YOUTH_U21.
        const targetSquad = capacity
          ? (isUnownedAiClub && capacity.firstTeamCount < capacity.firstTeamLimit
              ? 'FIRST_TEAM'
              : resolveIncomingSquad(capacity, player.age, false))
          : 'FIRST_TEAM';
        if (!targetSquad) {
          rejectedLowWageOfferIds.push(offer.id);
          continue;
        }
        const accepted = await tx.transfer_offers.updateMany({
          where: { id: offer.id, status: 'PENDING' }, data: { status: 'ACCEPTED' },
        });
        if (!accepted.count) continue;
        signedOfferId = offer.id;
        const years = Math.min(5, Math.max(1, offer.contract_years || 3));
        const squadNumber = await getNextAvailableSquadNumber(tx, offer.from_club_id, targetSquad, id);
        await tx.players.update({
          where: { id },
          data: { current_club_id: offer.from_club_id, squad_type: targetSquad, squad_number: squadNumber },
        });
        await tx.player_status.upsert({
          where: { player_id: id },
          create: { player_id: id, is_transfer_listed: false, is_loan_listed: false },
          update: { is_transfer_listed: false, is_loan_listed: false, asking_price: null },
        });
        const transfer = await tx.transfers.create({
          data: {
            player_id: id, from_club_id: null, to_club_id: offer.from_club_id,
            transfer_type: offer.transfer_type, transfer_fee: 0, currency_type: 'CASH',
            transfer_date: startDate, season_id: timeline.season_id, season_day: timeline.season_day,
          },
        });
        await tx.player_contracts.create({
          data: {
            player_id: id, club_id: offer.from_club_id, salary: offer.proposed_wage,
            salary_currency_id: currency.id, status: 'ACTIVE', is_loan_contract: false,
            squad_role: targetSquad === 'YOUTH_U21' ? 'ACADEMY' : 'ROTATION',
            start_season_id: BigInt(timeline.season_number), start_season_day: timeline.season_day,
            end_season_id: BigInt(timeline.season_number + years), end_season_day: seasonDays,
            start_date: startDate, end_date: endDate(years),
          },
        });
        await tx.player_club_history.updateMany({
          where: { player_id: id, end_date: null }, data: { end_date: startDate },
        });
        await tx.player_club_history.create({
          data: { player_id: id, club_id: offer.from_club_id, start_date: startDate, transfer_id: transfer.id },
        });
        const statistics = await tx.player_statistics.findFirst({
          where: { player_id: id, club_id: offer.from_club_id, season_id: timeline.season_id },
        });
        if (!statistics) await tx.player_statistics.create({
          data: { player_id: id, club_id: offer.from_club_id, season_id: timeline.season_id },
        });
        await tx.transfer_offers.updateMany({
          where: { player_id: id, status: 'PENDING', id: { not: offer.id } }, data: { status: 'REJECTED' },
        });
        if (!isUnownedAiClub) {
          const name = `${player.first_name} ${player.last_name}`.trim();
          await tx.club_news.create({
            data: {
              club_id: offer.from_club_id, season_id: timeline.season_id, news_type: 'TRANSFER',
              title: `Tân binh tự do: ${name}`, thumbnail_url: player.photo_url,
              content: `CLB đã ký hợp đồng ${years} mùa giải với cầu thủ tự do ${name}.`, published_at: startDate,
            },
          });
        }
        break;
      }
      if (!signedOfferId && rejectedLowWageOfferIds.length > 0) {
        await tx.transfer_offers.updateMany({
          where: { id: { in: rejectedLowWageOfferIds }, status: 'PENDING' },
          data: { status: 'REJECTED' },
        });
      }
  }

  private async settleSingleStaff(
    tx: Prisma.TransactionClient,
    worldId: bigint,
    id: bigint,
    ctx: NonNullable<Awaited<ReturnType<FreeAgentTransfersService['prepareSettlementContext']>>>,
  ) {
    const { timeline, currency, startDate, seasonDays, endDate } = ctx;
      await tx.$queryRaw`SELECT id FROM staff WHERE id = ${id} FOR UPDATE`;
      const staffMember = typeof tx.staff?.findUnique === 'function'
        ? await tx.staff.findUnique({ where: { id } })
        : null;
      const staffRetiredFlag = Boolean((staffMember as any)?.is_retired);
      const staffRetiredByAge = typeof (staffMember as any)?.age === 'number' && Number((staffMember as any).age) > MAX_MARKET_STAFF_AGE;
      const retiredStaffContract = !staffRetiredFlag && !staffRetiredByAge
        ? await tx.staff_contracts.findFirst({ where: { staff_id: id, status: 'RETIRED' } })
        : null;
      if (staffRetiredFlag || staffRetiredByAge || (retiredStaffContract && retiredStaffContract.status === 'RETIRED')) {
        await tx.staff_offers.updateMany({
          where: { staff_id: id, status: 'PENDING', current_club_id: null },
          data: { status: 'REJECTED', updated_at: new Date() },
        });
        return;
      }
      if (await tx.staff_contracts.findFirst({ where: { staff_id: id, status: 'ACTIVE' } })) return;
      const staffWage = await evaluateStaffWageFromDb(tx, id, { isFreeAgent: true });
      const offers = await tx.staff_offers.findMany({
        where: {
          staff_id: id, status: 'PENDING', current_club_id: null, proposed_wage: { gt: 0 },
          clubs_staff_offers_club_idToclubs: { world_id: worldId },
        },
        orderBy: [
          { proposed_wage: 'desc' }, { clubs_staff_offers_club_idToclubs: { reputation: 'desc' } },
          { created_at: 'asc' }, { id: 'asc' },
        ],
      });
      const rejectedLowWageOfferIds: bigint[] = [];
      let signedOfferId: bigint | null = null;
      for (const offer of offers) {
        const offeredWage = Number(offer.proposed_wage);
        if (!Number.isFinite(offeredWage) || offeredWage <= 0 || offeredWage > MAX_SETTLE_WAGE) {
          rejectedLowWageOfferIds.push(offer.id);
          continue;
        }
        if (staffWage) {
          const roleValuation = calculateStaffWageValuation({
            ...staffWage.baseInput,
            roleOffered: offer.role_offered,
          });
          if (offeredWage < roleValuation.minAcceptableWage) {
            rejectedLowWageOfferIds.push(offer.id);
            continue;
          }
        }
        await tx.$queryRaw`SELECT id FROM clubs WHERE id = ${offer.club_id} FOR UPDATE`;
        const bidderClub =
          typeof tx.clubs?.findUnique === 'function'
            ? await tx.clubs.findUnique({ where: { id: offer.club_id }, select: { id: true, owner_user_id: true } })
            : null;
        const isUnownedAiClub = bidderClub != null && bidderClub.owner_user_id === null;
        // For unowned AI clubs: if the target role was already filled before settlement (e.g. youth promotion
        // or fallback hire), reject this redundant bid so AI never duplicates staff or fires a newly promoted coach.
        if (isUnownedAiClub) {
          const alreadyFilledRole = await tx.staff_contracts.findFirst({
            where: { club_id: offer.club_id, role: offer.role_offered, status: 'ACTIVE' },
            select: { id: true },
          });
          if (alreadyFilledRole) {
            await tx.staff_offers.updateMany({
              where: { id: offer.id, status: 'PENDING' },
              data: { status: 'REJECTED', updated_at: new Date() },
            });
            continue;
          }
        }
        const bonus = offer.signing_bonus;
        const account = await tx.financial_accounts.findFirst({ where: { club_id: offer.club_id }, orderBy: { id: 'asc' } });
        if (bonus.gt(0) && (!account || new Prisma.Decimal(account.balance_cash).lt(bonus))) continue;
        // Debit bonus BEFORE marking offer ACCEPTED so an insufficient balance skips gracefully without aborting the world tick
        if (bonus.gt(0)) {
          const paid = await tx.financial_accounts.updateMany({
            where: { id: account.id, balance_cash: { gte: bonus } },
            data: { balance_cash: { decrement: bonus } },
          });
          if (!paid.count) continue;
        }
        const accepted = await tx.staff_offers.updateMany({
          where: { id: offer.id, status: 'PENDING' }, data: { status: 'ACCEPTED', updated_at: new Date() },
        });
        if (!accepted.count) {
          if (bonus.gt(0)) {
            await tx.financial_accounts.update({
              where: { id: account.id },
              data: { balance_cash: { increment: bonus } },
            });
          }
          continue;
        }
        signedOfferId = offer.id;
        if (bonus.gt(0)) {
          await tx.financial_transactions.create({
            data: {
              club_id: offer.club_id, financial_account_id: account.id, type: 'EXPENSE',
              category: 'SIGNING_BONUS', amount: bonus, currency_type: 'CASH',
              reference_type: 'staff_offers', reference_id: offer.id,
              description: 'Phí lót tay ký hợp đồng nhân sự tự do',
              season_id: timeline.season_id, season_day: timeline.season_day, transaction_date: startDate,
            },
          });
        }
        // Match the existing hire flow: single-seat head coach & director roles replace the incumbent.
        if (isSingleSeatStaffRole(offer.role_offered)) {
          const singleSeatSquadType = offer.role_offered === 'HEAD_COACH_YOUTH' ? 'YOUTH_U21' : 'FIRST_TEAM';
          await tx.staff_contracts.updateMany({
            where: { club_id: offer.club_id, role: offer.role_offered, squad_type: singleSeatSquadType, status: 'ACTIVE' },
            data: {
              status: 'TERMINATED', end_date: startDate,
              departure_season_number: timeline.season_number, departure_season_day: timeline.season_day,
            },
          });
          // For unowned AI clubs: clear any interim caretaker club_tactics (safely detaching historical
          // match_lineups first!) so the newly hired head coach applies their own preferred formation & style.
          if (
            isUnownedAiClub &&
            (offer.role_offered === 'HEAD_COACH' || offer.role_offered === 'HEAD_COACH_YOUTH') &&
            typeof tx.club_tactics?.findMany === 'function' &&
            typeof tx.club_tactics?.deleteMany === 'function'
          ) {
            const staleTactics = await tx.club_tactics.findMany({
              where: { club_id: offer.club_id, squad_type: singleSeatSquadType },
              select: { id: true },
            });
            const staleTacticIds = staleTactics.map((t) => t.id);
            if (staleTacticIds.length > 0) {
              if (typeof tx.match_lineups?.updateMany === 'function') {
                await tx.match_lineups.updateMany({
                  where: { club_tactic_id: { in: staleTacticIds } },
                  data: { club_tactic_id: null },
                });
              }
              await tx.club_tactics.deleteMany({ where: { id: { in: staleTacticIds } } });
            }
          }
        }
        const years = Math.min(5, Math.max(1, offer.contract_years || 2));
        const staffSquadType =
          offer.role_offered === 'HEAD_COACH_YOUTH' || offer.role_offered === 'ASSISTANT_COACH_YOUTH'
            ? 'YOUTH_U21'
            : 'FIRST_TEAM';
        await tx.staff_contracts.create({
          data: {
            staff_id: id, club_id: offer.club_id, role: offer.role_offered, squad_type: staffSquadType,
            salary: offer.proposed_wage, salary_currency_id: currency.id, status: 'ACTIVE',
            start_season_id: BigInt(timeline.season_number), start_season_day: timeline.season_day,
            end_season_id: BigInt(timeline.season_number + years), end_season_day: seasonDays,
            start_date: startDate, end_date: endDate(years),
          },
        });
        await tx.staff_offers.updateMany({
          where: { staff_id: id, status: 'PENDING', id: { not: offer.id } },
          data: { status: 'REJECTED', updated_at: new Date() },
        });
        break;
      }
      if (!signedOfferId && rejectedLowWageOfferIds.length > 0) {
        await tx.staff_offers.updateMany({
          where: { id: { in: rejectedLowWageOfferIds }, status: 'PENDING' },
          data: { status: 'REJECTED', updated_at: new Date() },
        });
      }
  }
}
