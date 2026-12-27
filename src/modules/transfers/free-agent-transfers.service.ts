import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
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

@Injectable()
export class FreeAgentTransfersService {
  constructor(private readonly transfers: TransfersService) {}

  /** Run inside the day-advance transaction, before changing the timeline.
   * The caller holds the season row lock, so a day is settled only once.
   */
  async settleDay(tx: Prisma.TransactionClient, worldId: bigint) {
    const timeline = await tx.server_timeline.findUnique({ where: { world_id: worldId } });
    if (!timeline || timeline.is_paused) return;

    const currency = await tx.currencies.findFirst({ where: { is_active: true, code: 'CASH' } });
    if (!currency) throw new Error('Không tìm thấy tiền tệ CASH cho hợp đồng tự do');
    const startDate = new Date(timeline.real_date);
    const endDate = (years: number) => new Date(startDate.getTime()
      + ((36 - timeline.season_day) + years * 36) * 86400000);

    // Free-agent players still settle only while the player transfer window is open.
    const players = timeline.is_transfer_window_open
      ? await tx.players.findMany({
          where: {
            world_id: worldId, current_club_id: null,
            transfer_offers: { some: { status: 'PENDING', to_club_id: null, is_loan: false } },
          },
          select: { id: true }, orderBy: { id: 'asc' },
        })
      : [];
    for (const { id } of players) {
      await tx.$queryRaw`SELECT id FROM players WHERE id = ${id} FOR UPDATE`;
      const player = await tx.players.findUnique({ where: { id } });
      if (!player || player.current_club_id !== null) continue;
      const playerRetiredByAge = typeof (player as any).age === 'number' && Number((player as any).age) > MAX_MARKET_PLAYER_AGE;
      const retiredPlayerContract = !playerRetiredByAge
        ? await tx.player_contracts.findFirst({ where: { player_id: id, status: 'RETIRED' } })
        : null;
      if (playerRetiredByAge || (retiredPlayerContract && retiredPlayerContract.status === 'RETIRED')) {
        await tx.transfer_offers.updateMany({
          where: { player_id: id, status: 'PENDING', to_club_id: null, is_loan: false },
          data: { status: 'REJECTED' },
        });
        continue;
      }
      if (await tx.player_contracts.findFirst({ where: { player_id: id, status: 'ACTIVE' } })) continue;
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
        if (playerWage && Number(offer.proposed_wage) < playerWage.minAcceptableWage) {
          rejectedLowWageOfferIds.push(offer.id);
          continue;
        }
        // Lock the buyer as well to check squad capacity and allocate a unique shirt number.
        await tx.$queryRaw`SELECT id FROM clubs WHERE id = ${offer.from_club_id} FOR UPDATE`;
        const capacity = await getClubSquadCapacity(tx, offer.from_club_id, id);
        const targetSquad = capacity
          ? resolveIncomingSquad(capacity, player.age, false)
          : 'FIRST_TEAM';
        if (!targetSquad) continue;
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
            start_season_id: BigInt(timeline.season_number), start_season_day: timeline.season_day,
            end_season_id: BigInt(timeline.season_number + years), end_season_day: 36,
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
        const name = `${player.first_name} ${player.last_name}`.trim();
        await tx.club_news.create({
          data: {
            club_id: offer.from_club_id, season_id: timeline.season_id, news_type: 'TRANSFER',
            title: `Tân binh tự do: ${name}`, thumbnail_url: player.photo_url,
            content: `CLB đã ký hợp đồng ${years} mùa giải với cầu thủ tự do ${name}.`, published_at: startDate,
          },
        });
        break;
      }
      if (!signedOfferId && rejectedLowWageOfferIds.length > 0) {
        await tx.transfer_offers.updateMany({
          where: { id: { in: rejectedLowWageOfferIds }, status: 'PENDING' },
          data: { status: 'REJECTED' },
        });
      }
    }

    const staffMembers = await tx.staff.findMany({
      where: {
        world_id: worldId, staff_contracts: { none: { status: 'ACTIVE' } },
        staff_offers: { some: { status: 'PENDING', current_club_id: null } },
      },
      select: { id: true }, orderBy: { id: 'asc' },
    });
    for (const { id } of staffMembers) {
      await tx.$queryRaw`SELECT id FROM staff WHERE id = ${id} FOR UPDATE`;
      const staffMember = typeof tx.staff?.findUnique === 'function'
        ? await tx.staff.findUnique({ where: { id } })
        : null;
      const staffRetiredByAge = typeof (staffMember as any)?.age === 'number' && Number((staffMember as any).age) > MAX_MARKET_STAFF_AGE;
      const retiredStaffContract = !staffRetiredByAge
        ? await tx.staff_contracts.findFirst({ where: { staff_id: id, status: 'RETIRED' } })
        : null;
      if (staffRetiredByAge || (retiredStaffContract && retiredStaffContract.status === 'RETIRED')) {
        await tx.staff_offers.updateMany({
          where: { staff_id: id, status: 'PENDING', current_club_id: null },
          data: { status: 'REJECTED', updated_at: new Date() },
        });
        continue;
      }
      if (await tx.staff_contracts.findFirst({ where: { staff_id: id, status: 'ACTIVE' } })) continue;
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
        if (staffWage) {
          const roleValuation = calculateStaffWageValuation({
            ...staffWage.baseInput,
            roleOffered: offer.role_offered,
          });
          if (Number(offer.proposed_wage) < roleValuation.minAcceptableWage) {
            rejectedLowWageOfferIds.push(offer.id);
            continue;
          }
        }
        await tx.$queryRaw`SELECT id FROM clubs WHERE id = ${offer.club_id} FOR UPDATE`;
        const bonus = offer.signing_bonus;
        const account = await tx.financial_accounts.findFirst({ where: { club_id: offer.club_id } });
        if (bonus.gt(0) && (!account || new Prisma.Decimal(account.balance_cash).lt(bonus))) continue;
        const accepted = await tx.staff_offers.updateMany({
          where: { id: offer.id, status: 'PENDING' }, data: { status: 'ACCEPTED', updated_at: new Date() },
        });
        if (!accepted.count) continue;
        signedOfferId = offer.id;
        if (bonus.gt(0)) {
          const paid = await tx.financial_accounts.updateMany({
            where: { id: account.id, balance_cash: { gte: bonus } },
            data: { balance_cash: { decrement: bonus } },
          });
          if (!paid.count) throw new Error('Không đủ ngân sách thanh toán phí lót tay');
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
        // Match the existing hire flow: a first-team head coach replaces the incumbent.
        if (offer.role_offered === 'HEAD_COACH') await tx.staff_contracts.updateMany({
          where: { club_id: offer.club_id, role: 'HEAD_COACH', squad_type: 'FIRST_TEAM', status: 'ACTIVE' },
          data: {
            status: 'TERMINATED', end_date: startDate,
            departure_season_number: timeline.season_number, departure_season_day: timeline.season_day,
          },
        });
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
            end_season_id: BigInt(timeline.season_number + years), end_season_day: 36,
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
}
