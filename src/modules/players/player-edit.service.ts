import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Prisma, players_squad_type } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { EditPlayerDto } from './dto/edit-player.dto';
import { currentFinancialPeriod } from '../finances/finance-period';

const FIELD_COST = 50;
const YOUTH_SQUADS: players_squad_type[] = ['YOUTH_U19', 'YOUTH_U21'];
const squadGroup = (type: players_squad_type) => YOUTH_SQUADS.includes(type) ? YOUTH_SQUADS : [type];
const editablePlayer = (player: any) => ({
  id: player.id.toString(), club_id: player.current_club_id.toString(),
  squad_type: player.squad_type, squad_number: player.squad_number,
  preferred_foot: player.preferred_foot, height: Number(player.height), weight: Number(player.weight),
});

@Injectable()
export class PlayerEditService {
  constructor(private readonly prisma: PrismaService) {}

  async getOptions(userId: bigint, playerId: bigint) {
    const player = await this.prisma.players.findUnique({ where: { id: playerId } });
    if (!player) throw new NotFoundException('Không tìm thấy cầu thủ');
    if (!player.current_club_id) throw new ForbiddenException('Cầu thủ không thuộc CLB của bạn');
    const club = await this.prisma.clubs.findUnique({ where: { id: player.current_club_id }, select: { owner_user_id: true } });
    if (!club || club.owner_user_id !== userId) throw new ForbiddenException('Bạn chỉ được chỉnh sửa cầu thủ thuộc CLB của mình');
    const [teammates, account] = await Promise.all([
      this.prisma.players.findMany({
        where: { current_club_id: player.current_club_id, squad_type: { in: squadGroup(player.squad_type) } },
        select: { id: true, first_name: true, last_name: true, squad_number: true },
        orderBy: [{ squad_number: 'asc' }, { id: 'asc' }],
      }),
      this.prisma.financial_accounts.findFirst({ where: { club_id: player.current_club_id } }),
    ]);
    return {
      player: editablePlayer(player), gold: account?.balance_gold ?? 0,
      costs: { squadNumber: 0, preferredFoot: FIELD_COST, height: FIELD_COST, weight: FIELD_COST },
      teammates: teammates.map(teammate => ({
        id: teammate.id.toString(), name: `${teammate.first_name} ${teammate.last_name}`.trim(), squad_number: teammate.squad_number,
      })),
    };
  }

  async update(userId: bigint, playerId: bigint, input: EditPlayerDto) {
    this.validate(input);
    const initial = await this.prisma.players.findUnique({ where: { id: playerId } });
    if (!initial) throw new NotFoundException('Không tìm thấy cầu thủ');
    const clubId = initial.current_club_id;
    if (!clubId) throw new ForbiddenException('Cầu thủ không thuộc CLB của bạn');
    return this.prisma.$transaction(async tx => {
      // Serialize edits in this club, including exchanges between two shirt owners.
      const owned = await tx.$queryRaw<{ id: bigint }[]>`
        SELECT id FROM clubs WHERE id = ${clubId} AND owner_user_id = ${userId} FOR UPDATE
      `;
      if (!owned.length) throw new ForbiddenException('Bạn chỉ được chỉnh sửa cầu thủ thuộc CLB của mình');
      await tx.$queryRaw`SELECT id FROM players WHERE current_club_id = ${clubId} ORDER BY id FOR UPDATE`;
      // Locking reads above avoid a stale repeatable-read snapshot while a prior edit commits.
      const [player] = await tx.$queryRaw<any[]>`SELECT * FROM players WHERE id = ${playerId} FOR UPDATE`;
      if (!player || player.current_club_id !== clubId) throw new ConflictException('Cầu thủ đã chuyển CLB. Vui lòng tải lại');

      const data: Prisma.playersUpdateInput = {};
      const paidFields: string[] = [];
      if (input.preferredFoot !== undefined && input.preferredFoot !== player.preferred_foot) {
        data.preferred_foot = input.preferredFoot; paidFields.push('preferred_foot');
      }
      for (const field of ['height', 'weight'] as const) {
        if (input[field] !== undefined && input[field] !== Number(player[field])) {
          data[field] = input[field]; paidFields.push(field);
        }
      }
      const cost = paidFields.length * FIELD_COST;
      let swappedPlayer: { id: string; squad_number: number | null } | null = null;
      if (input.squadNumber !== undefined && input.squadNumber !== player.squad_number) {
        // All candidate rows are already locked; use current reads for repeatable-read safety.
        const group = squadGroup(player.squad_type);
        const teammates = await tx.$queryRaw<any[]>`
          SELECT id, squad_number FROM players
          WHERE current_club_id = ${clubId} AND squad_type IN (${Prisma.join(group)})
            AND id <> ${playerId} AND squad_number = ${input.squadNumber} FOR UPDATE
        `;
        if (teammates.length > 1) throw new ConflictException('Có nhiều cầu thủ cùng số áo này. Vui lòng kiểm tra đội hình');
        const owner = teammates[0];
        if (owner) {
          await tx.players.update({ where: { id: owner.id }, data: { squad_number: player.squad_number } });
          swappedPlayer = { id: owner.id.toString(), squad_number: player.squad_number };
        }
        data.squad_number = input.squadNumber;
      }

      const account = await tx.financial_accounts.findFirst({ where: { club_id: clubId } });
      if (cost > 0) {
        if (!account) throw new BadRequestException('CLB không có tài khoản Gold');
        const debit = await tx.financial_accounts.updateMany({
          where: { id: account.id, balance_gold: { gte: cost } },
          data: { balance_gold: { decrement: cost } },
        });
        if (debit.count !== 1) throw new BadRequestException(`Không đủ Gold. Cần ${cost} Gold`);
        const period = await currentFinancialPeriod(tx, clubId);
        await tx.financial_transactions.create({ data: {
          ...period,
          club_id: clubId, financial_account_id: account.id,
          type: 'EXPENSE', category: 'PLAYER_EDIT', amount: -cost, currency_type: 'GOLD',
          reference_type: 'PLAYER', reference_id: playerId,
          description: `Chỉnh sửa ${player.first_name} ${player.last_name}: ${paidFields.map(field => ({ preferred_foot: 'chân thuận', height: 'chiều cao', weight: 'cân nặng' })[field]).join(', ')} (${cost} Gold)`,
          transaction_date: new Date(), idempotency_key: `PLAYER_EDIT_${randomUUID()}`,
        } });
      }
      const updated = Object.keys(data).length
        ? await tx.players.update({ where: { id: playerId }, data }) : player;
      const balance = await tx.financial_accounts.findFirst({ where: { club_id: clubId } });
      return { player: editablePlayer(updated), swappedPlayer, goldSpent: cost, gold: balance?.balance_gold ?? 0 };
    });
  }

  private validate(input: EditPlayerDto) {
    if (!input || typeof input !== 'object') throw new BadRequestException('Dữ liệu chỉnh sửa không hợp lệ');
    if (input.squadNumber !== undefined && (!Number.isInteger(input.squadNumber) || input.squadNumber < 1 || input.squadNumber > 99)) {
      throw new BadRequestException('Số áo phải từ 1 đến 99');
    }
    if (input.preferredFoot !== undefined && !['LEFT', 'RIGHT', 'BOTH'].includes(input.preferredFoot)) {
      throw new BadRequestException('Chân thuận không hợp lệ');
    }
    for (const field of ['height', 'weight'] as const) {
      const value = input[field];
      if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value < 1 || value > 999.99 || Math.abs(value * 100 - Math.round(value * 100)) > 1e-8)) {
        throw new BadRequestException('Chiều cao/cân nặng phải từ 1 đến 999.99, tối đa hai chữ số thập phân');
      }
    }
  }
}
