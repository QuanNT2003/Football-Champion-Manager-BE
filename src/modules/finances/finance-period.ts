import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

export async function ownedFinanceContext(tx: Prisma.TransactionClient, userId: bigint, clubId: bigint) {
  const club = await tx.clubs.findUnique({ where: { id: clubId } });
  if (!club) throw new NotFoundException('Không tìm thấy CLB');
  if (club.owner_user_id !== userId) throw new ForbiddenException('Bạn không có quyền quản lý tài chính CLB này');
  const season = await tx.seasons.findFirst({ where: { world_id: club.world_id, status: 'ACTIVE' }, orderBy: { season_number: 'desc' } });
  if (!season) throw new BadRequestException('Không có mùa giải đang hoạt động');
  const account = await tx.financial_accounts.findFirst({ where: { club_id: clubId }, orderBy: { id: 'asc' } });
  if (!account) throw new NotFoundException('Không tìm thấy tài khoản tài chính');
  return { club, season, account };
}

export async function currentFinancialPeriod(tx: Prisma.TransactionClient, clubId: bigint) {
  const club = await tx.clubs.findUnique({ where: { id: clubId }, select: { world_id: true } });
  if (!club) throw new NotFoundException('Không tìm thấy CLB');
  const season = await tx.seasons.findFirst({ where: { world_id: club.world_id, status: 'ACTIVE' }, orderBy: { season_number: 'desc' } });
  if (!season) throw new BadRequestException('Không có mùa giải đang hoạt động');
  return { season_id: season.id, season_day: season.current_day };
}
