import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { applyLicenseGains, AttributeWeight, defaultWeights, nextCourse, STAFF_ATTRIBUTES, StaffAttribute } from './staff-license.rules';

type Tx = Prisma.TransactionClient;

@Injectable()
export class StaffLicenseService {
  constructor(private readonly prisma: PrismaService) {}

  private async ownedClub(userId: bigint, clubId: bigint) {
    const club = await this.prisma.clubs.findUnique({ where: { id: clubId } });
    if (!club) throw new NotFoundException('Không tìm thấy CLB');
    if (club.owner_user_id !== userId) throw new ForbiddenException('Bạn không quản lý CLB này');
    return club;
  }

  private async lockTimeline(tx: Tx, worldId: bigint) {
    await tx.$queryRaw`SELECT id FROM server_timeline WHERE world_id = ${worldId} FOR UPDATE`;
    const timeline = await tx.server_timeline.findUnique({ where: { world_id: worldId } });
    if (!timeline) throw new BadRequestException('Thế giới chưa có lịch game');
    return timeline;
  }

  async getCourses(userId: bigint, clubId: bigint) {
    const club = await this.ownedClub(userId, clubId);
    const timeline = await this.prisma.server_timeline.findUnique({ where: { world_id: club.world_id } });
    if (!timeline) throw new BadRequestException('Thế giới chưa có lịch game');

    const [contracts, courses] = await Promise.all([
      this.prisma.staff_contracts.findMany({
        where: { club_id: clubId, status: 'ACTIVE', staff: { id: { gt: 0n } } },
        select: { staff: { select: { id: true, coaching_license: true, ovr: true, potential: true } } },
      }),
      this.prisma.staff_license_courses.findMany({ where: { club_id: clubId }, orderBy: { id: 'desc' }, distinct: ['staff_id'] }),
    ]);
    const staff = [...new Map(contracts.map(({ staff: person }) => [person.id.toString(), {
      staffId: person.id.toString(), next: nextCourse(person.coaching_license),
      atPotential: person.ovr >= person.potential,
    }])).values()];
    return {
      worldDay: timeline.world_day,
      staff,
      courses: courses.map(course => ({
        id: course.id.toString(), staffId: course.staff_id.toString(), from: course.from_license,
        to: course.to_license, startDay: course.start_world_day, endDay: course.end_world_day,
        status: course.status, completedDay: course.completed_world_day, results: course.results,
      })),
    };
  }

  async start(userId: bigint, clubId: bigint, staffId: bigint) {
    const club = await this.ownedClub(userId, clubId);
    const initialTimeline = await this.prisma.server_timeline.findUnique({ where: { world_id: club.world_id } });
    if (initialTimeline) {
      const hasDueForStaff = await this.prisma.staff_license_courses.findFirst({
        where: { staff_id: staffId, status: 'IN_PROGRESS', end_world_day: { lte: initialTimeline.world_day } },
        select: { id: true },
      });
      if (hasDueForStaff) {
        await this.processDue(club.world_id);
      }
    }
    return this.prisma.$transaction(async tx => {
      const timeline = await this.lockTimeline(tx, club.world_id);
      const lockedClub = await tx.clubs.findUnique({ where: { id: clubId }, select: { id: true, owner_user_id: true, world_id: true } });
      if (!lockedClub || lockedClub.owner_user_id !== userId) throw new ForbiddenException('Bạn không quản lý CLB này');
      await tx.$queryRaw`SELECT id FROM staff WHERE id = ${staffId} FOR UPDATE`;
      const contract = await tx.staff_contracts.findFirst({
        where: { club_id: clubId, staff_id: staffId, status: 'ACTIVE' }, include: { staff: true },
      });
      if (!contract || contract.staff.world_id !== club.world_id) throw new NotFoundException('Nhân sự không thuộc CLB');
      const next = nextCourse(contract.staff.coaching_license);
      if (!next) throw new BadRequestException('Nhân sự đã đạt bằng cao nhất');
      const active = await tx.staff_license_courses.findFirst({ where: { staff_id: staffId, status: 'IN_PROGRESS' } });
      if (active) {
        const originalContract = await tx.staff_contracts.findFirst({
          where: { club_id: active.club_id, staff_id: staffId, status: 'ACTIVE' }, select: { id: true },
        });
        if (originalContract) throw new ConflictException('Nhân sự đang tham gia khóa tập huấn');
        await tx.staff_license_courses.update({ where: { id: active.id }, data: { status: 'CANCELLED', completed_world_day: timeline.world_day } });
      }
      const account = await tx.financial_accounts.findFirst({ where: { club_id: clubId }, orderBy: { id: 'asc' } });
      if (!account) throw new BadRequestException('Không tìm thấy tài khoản tài chính CLB');
      const charged = await tx.financial_accounts.updateMany({
        where: { id: account.id, balance_cash: { gte: next.cost } }, data: { balance_cash: { decrement: next.cost } },
      });
      if (charged.count !== 1) throw new BadRequestException({
        code: 'INSUFFICIENT_CASH', message: 'CLB không đủ CASH để đóng phí tập huấn.',
      });
      const course = await tx.staff_license_courses.create({ data: {
        staff_id: staffId, club_id: clubId, from_license: contract.staff.coaching_license, to_license: next.target,
        start_world_day: timeline.world_day, end_world_day: timeline.world_day + next.days,
      } });
      await tx.financial_transactions.create({ data: {
        club_id: clubId, financial_account_id: account.id, type: 'STAFF_LICENSE_COURSE', category: 'STAFF_TRAINING',
        amount: next.cost, currency_type: 'CASH', reference_type: 'STAFF_LICENSE_COURSE', reference_id: course.id,
        description: `Tập huấn nâng bằng nhân sự lên ${next.target}`, season_id: timeline.season_id,
        season_day: timeline.season_day, transaction_date: new Date(), idempotency_key: `STAFF_LICENSE_COURSE_${course.id}`,
      } });
      return { id: course.id.toString(), to: course.to_license, endDay: course.end_world_day, cost: next.cost };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 20000 });
  }

  /** Called after each game day and on demand to recover courses after a restart. */
  async processDue(worldId: bigint) {
    return this.prisma.$transaction(async tx => {
      const timeline = await this.lockTimeline(tx, worldId);
      const due = await tx.staff_license_courses.findMany({
        where: { status: 'IN_PROGRESS', end_world_day: { lte: timeline.world_day }, clubs: { world_id: worldId } },
        orderBy: [{ staff_id: 'asc' }, { id: 'asc' }],
      });
      const weightsByType = new Map<string, AttributeWeight[]>();
      for (const course of due) {
        await tx.$queryRaw`SELECT id FROM staff WHERE id = ${course.staff_id} FOR UPDATE`;
        const person = await tx.staff.findUnique({ where: { id: course.staff_id }, include: { staff_attributes: true } });
        const contract = await tx.staff_contracts.findFirst({ where: {
          staff_id: course.staff_id, club_id: course.club_id, status: 'ACTIVE',
        }, select: { id: true } });
        const next = person && nextCourse(person.coaching_license);
        if (!person || !contract || person.world_id !== worldId || person.coaching_license !== course.from_license || next?.target !== course.to_license) {
          await tx.staff_license_courses.update({ where: { id: course.id }, data: {
            status: 'CANCELLED', completed_world_day: timeline.world_day,
          } });
          continue;
        }
        let weights = weightsByType.get(person.staff_type);
        if (!weights) {
          const configured = await tx.staff_role_attributes.findMany({
            where: { staff_type: person.staff_type }, include: { staff_attribute_types: true },
          });
          weights = configured.flatMap(row => {
            const key = row.staff_attribute_types.code.toLowerCase() as StaffAttribute;
            return STAFF_ATTRIBUTES.includes(key) ? [{ key, weight: Number(row.multiplier), keyAttribute: row.is_key }] : [];
          });
          if (!weights.length) weights = defaultWeights(person.staff_type);
          weightsByType.set(person.staff_type, weights);
        }
        const gains = applyLicenseGains(person.ovr, person.potential, person.staff_attributes || {}, next.gain, weights);
        if (Object.keys(gains.updates).length) {
          await tx.staff_attributes.upsert({
            where: { staff_id: person.id }, create: { staff_id: person.id, ...gains.updates }, update: gains.updates,
          });
        }
        await tx.staff.update({ where: { id: person.id }, data: { coaching_license: course.to_license, ovr: gains.ovrAfter } });
        await tx.staff_license_courses.update({ where: { id: course.id }, data: {
          status: 'COMPLETED', completed_world_day: timeline.world_day,
          results: { ovrBefore: person.ovr, ovrAfter: gains.ovrAfter, gains: gains.changes },
        } });
      }
      return { processed: due.length };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 120000 });
  }
}
