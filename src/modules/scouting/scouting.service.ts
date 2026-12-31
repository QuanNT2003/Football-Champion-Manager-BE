import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { parsePositiveBigInt } from '../../common/pipes/parse-bigint.pipe';
import { extractIndividualPositionCodes } from '../../common/position-filter';
import { coachPositionPresets } from '../tactics/coach-tactic-preset';
import { normalizeFilters, preferenceScope, recruitmentNeeds, REPORT_ACCESS_MS, scoutQuality, scoutingRules, searchScope } from './scouting.rules';

const scoutRoles = ['SCOUT', 'SCOUT_DIRECTOR'] as const;
const playerInclude = {
  countries_players_nationality_idTocountries: true,
  clubs_players_current_club_idToclubs: { select: { id: true, name: true, logo_url: true } },
  player_positions: { include: { positions: true } }, player_status: true,
} satisfies Prisma.playersInclude;

@Injectable()
export class ScoutingService implements OnApplicationBootstrap {
  private readonly logger = new Logger(ScoutingService.name);
  private running = false;
  constructor(private readonly prisma: PrismaService) {}

  onApplicationBootstrap() { void this.process(); }

  @Cron(CronExpression.EVERY_MINUTE)
  async process() {
    if (this.running) return;
    this.running = true;
    try {
      const jobs = await this.prisma.scouting_assignments.findMany({ where: { status: 'IN_PROGRESS', end_date: { lte: new Date() } }, select: { club_id: true }, distinct: ['club_id'] });
      for (const job of jobs) {
        try { await this.prisma.$transaction(async tx => {
          await tx.$queryRaw`SELECT id FROM clubs WHERE id = ${job.club_id} FOR UPDATE`;
          await this.completeDue(tx, job.club_id, new Date());
        }, { timeout: 30000 }); } catch (error) { this.logger.error(`Không thể chốt tuyển trạch CLB ${job.club_id}`, error); }
      }
    } catch (error) { this.logger.error('Không thể kiểm tra tuyển trạch; kiểm tra migration scouting', error); }
    finally { this.running = false; }
  }

  private async context(tx: Prisma.TransactionClient, userId: bigint, clubId: bigint) {
    await tx.$queryRaw`SELECT id FROM clubs WHERE id = ${clubId} FOR UPDATE`;
    const club = await tx.clubs.findUnique({ where: { id: clubId }, include: {
      facilities: { where: { facility_types: { code: 'DATA_ANALYTICS' } }, include: { facility_levels: true } },
    } });
    if (!club || club.owner_user_id !== userId) throw new ForbiddenException('Bạn không quản lý CLB này');
    return { club, rules: scoutingRules(club.facilities[0]?.facility_levels.level ?? 1) };
  }

  private async scouts(tx: Prisma.TransactionClient, clubId: bigint) {
    const contracts = await tx.staff_contracts.findMany({ where: { club_id: clubId, status: 'ACTIVE', role: { in: [...scoutRoles] }, staff: { id: { gt: 0n } } }, include: { staff: { include: { staff_attributes: true } } }, orderBy: { id: 'desc' } });
    return [...new Map(contracts.map(c => [c.staff_id, { id: c.staff_id.toString(), name: c.staff.name, role: c.role, ...scoutQuality(c.staff.staff_attributes) }])).values()];
  }

  private async recommendations(tx: Prisma.TransactionClient, clubId: bigint) {
    const coach = await tx.staff_contracts.findFirst({ where: { club_id: clubId, status: 'ACTIVE', role: 'HEAD_COACH', squad_type: 'FIRST_TEAM', staff: { id: { gt: 0n } } }, include: { staff: {
      include: { preferred_formation: true, secondary_formation: true },
    } }, orderBy: { id: 'desc' } });
    if (!coach) return { coach: null, formation: null, needs: [] };
    const tactic = await tx.club_tactics.findFirst({ where: { club_id: clubId, squad_type: 'FIRST_TEAM' }, include: { formations: true } });
    const formationId = tactic?.formation_id ?? coach.staff.preferred_formation_id ?? coach.staff.secondary_formation_id;
    if (!formationId) return { coach: coach.staff.name, formation: null, needs: [] };
    const [slots, roster] = await Promise.all([
      tx.formation_positions.findMany({ where: { formation_id: formationId }, include: { positions: true }, orderBy: [{ order_no: 'asc' }, { id: 'asc' }] }),
      tx.players.findMany({ where: { current_club_id: clubId, squad_type: 'FIRST_TEAM' }, select: { ovr: true, player_positions: { select: { is_preferred: true, positions: { select: { code: true } } } } } }),
    ]);
    const positions = coachPositionPresets(slots, coach.staff.tactical_style || 'BALANCED');
    const roleSuggestions = new Map<string, string[]>();
    slots.forEach((slot, index) => {
      const preset = positions[index];
      if (!preset) return;
      const list = roleSuggestions.get(slot.positions.code) ?? [];
      if (!list.includes(preset.role)) list.push(preset.role);
      roleSuggestions.set(slot.positions.code, list);
    });
    return {
      coach: coach.staff.name,
      formation: tactic?.formations.code ?? coach.staff.preferred_formation?.code ?? coach.staff.secondary_formation?.code ?? null,
      needs: recruitmentNeeds(slots, roster).map(need => ({ ...need, roleSuggestions: roleSuggestions.get(need.position) ?? [] })),
    };
  }

  async start(userId: bigint, clubId: bigint, body: { staffId?: string; filters?: unknown }) {
    if (!body || typeof body.staffId !== 'string') throw new BadRequestException('Chọn tuyển trạch viên');
    let parsedStaffId: bigint;
    try {
      parsedStaffId = parsePositiveBigInt(body.staffId, 'ID tuyển trạch viên');
    } catch {
      throw new BadRequestException('Chọn tuyển trạch viên');
    }
    const filters = normalizeFilters(body.filters);
    return this.prisma.$transaction(async tx => {
      const { club, rules } = await this.context(tx, userId, clubId);
      const now = new Date();
      await this.completeDue(tx, clubId, now);
      if (await tx.scouting_assignments.findFirst({ where: { club_id: clubId, status: 'IN_PROGRESS' } })) throw new ConflictException('CLB đang thực hiện một đợt tuyển trạch');
      const scouts = await this.scouts(tx, clubId);
      const scout = scouts.find(s => s.id === parsedStaffId.toString());
      if (!scout) throw new BadRequestException('Tuyển trạch viên phải có hợp đồng đang hoạt động với CLB');
      if (filters.minOvr > rules.maxOvr) throw new BadRequestException('OVR yêu cầu vượt khả năng trung tâm tuyển trạch');
      if (filters.nationalityId && !await tx.countries.findUnique({ where: { id: BigInt(filters.nationalityId) } })) throw new BadRequestException('Quốc tịch không tồn tại');
      if (filters.styleId && !await tx.play_styles.findUnique({ where: { id: filters.styleId }, select: { id: true } })) throw new BadRequestException('Phong cách cầu thủ không tồn tại');
      if (filters.position && filters.position !== 'ALL') {
        const uniqueTokens = extractIndividualPositionCodes(filters.position);
        if (uniqueTokens.length > 0) {
          const foundPositions = await tx.positions.findMany({
            where: { code: { in: uniqueTokens } },
            select: { code: true },
          });
          if (foundPositions.length !== uniqueTokens.length) {
            throw new BadRequestException('Vị trí không tồn tại');
          }
        }
      }
      const assignment = await tx.scouting_assignments.create({ data: {
        club_id: club.id, staff_id: BigInt(scout.id), target_country_id: filters.nationalityId ? BigInt(filters.nationalityId) : null,
        target_position_id: null, filters: filters as unknown as Prisma.InputJsonValue, level_snapshot: rules.level,
        suitability_chance: scout.suitabilityChance, player_count: rules.playerCount,
        start_date: now, end_date: new Date(now.getTime() + rules.durationHours * 3600000), status: 'IN_PROGRESS',
      } });
      return { id: assignment.id.toString(), completesAt: assignment.end_date.toISOString() };
    }, { timeout: 30000 });
  }

  async completeDue(tx: Prisma.TransactionClient, clubId: bigint, now: Date) {
    const assignments = await tx.scouting_assignments.findMany({ where: { club_id: clubId, status: 'IN_PROGRESS', end_date: { lte: now } }, include: { clubs: { select: { world_id: true } } } });
    for (const assignment of assignments) {
      // A legacy assignment has no saved search criteria; mark completed without fabricating results so cron never spins on it.
      if (!assignment.filters) {
        await tx.scouting_assignments.update({
          where: { id: assignment.id },
          data: { status: 'COMPLETED', completed_at: assignment.end_date ?? now },
        });
        continue;
      }
      const filters = normalizeFilters(assignment.filters);
      const rules = scoutingRules(assignment.level_snapshot);
      const scope = searchScope(assignment.clubs.world_id, clubId, filters, rules);
      const preferences = preferenceScope(filters);
      const selected: bigint[] = [];
      for (let index = 0; index < assignment.player_count; index++) {
        const suitable = Math.random() * 100 < assignment.suitability_chance;
        const pick = async (matches: boolean) => {
          // With no preferences, every player in scope is suitable.
          if (!matches && !Object.keys(preferences).length) return null;
          const where: Prisma.playersWhereInput = { AND: [scope, { id: { notIn: selected } }, matches ? preferences : { NOT: preferences }] };
          const count = await tx.players.count({ where });
          if (!count) return null;
          return tx.players.findFirst({ where, skip: Math.floor(Math.random() * count), orderBy: { id: 'asc' } });
        };
        let matched = suitable;
        let player = await pick(matched);
        if (!player) { matched = !matched; player = await pick(matched); }
        if (!player) break;
        selected.push(player.id);
        await tx.scouting_reports.create({ data: {
          assignment_id: assignment.id, player_id: player.id, rating: player.ovr, potential: player.potential,
          estimated_value: player.market_value, is_suitable: matched,
          // The completion deadline, rather than cron execution, starts the 72-hour access window.
          created_at: assignment.end_date, expires_at: new Date(assignment.end_date.getTime() + REPORT_ACCESS_MS),
          report: matched ? 'MATCH' : 'PREFERENCES_NOT_MET',
        } });
      }
      await tx.scouting_assignments.update({ where: { id: assignment.id }, data: { status: 'COMPLETED', completed_at: assignment.end_date } });
    }
  }

  async overview(userId: bigint, clubId: bigint, page = 1) {
    const now = new Date();
    const club = await this.prisma.clubs.findUnique({
      where: { id: clubId },
      include: {
        facilities: { where: { facility_types: { code: 'DATA_ANALYTICS' } }, include: { facility_levels: true } },
      },
    });
    if (!club || club.owner_user_id !== userId) throw new ForbiddenException('Bạn không quản lý CLB này');

    const rules = scoutingRules(club.facilities[0]?.facility_levels.level ?? 1);
    const db = this.prisma as unknown as Prisma.TransactionClient;
    const where = { scouting_assignments: { club_id: clubId } };
    const [scouts, recommendation, active, reports, total, playStyles, last] = await Promise.all([
      this.scouts(db, clubId),
      this.recommendations(db, clubId),
      this.prisma.scouting_assignments.findFirst({ where: { club_id: clubId, status: 'IN_PROGRESS' }, orderBy: { id: 'desc' }, include: { staff: true } }),
      this.prisma.scouting_reports.findMany({ where, include: { players: { include: playerInclude } }, orderBy: [{ created_at: 'desc' }, { id: 'desc' }], take: 20, skip: (page - 1) * 20 }),
      this.prisma.scouting_reports.count({ where }),
      this.prisma.play_styles.findMany({ select: { id: true, code: true, name: true, name_vi: true }, orderBy: { id: 'asc' } }),
      this.prisma.scouting_assignments.findFirst({ where: { club_id: clubId, status: 'COMPLETED' }, orderBy: { id: 'desc' }, include: { _count: { select: { scouting_reports: true } } } }),
    ]);

    return { rules, scouts, recommendation, playStyles, serverTime: now.toISOString(), page, total, totalPages: Math.ceil(total / 20),
      lastCompleted: last ? { id: last.id.toString(), count: last._count.scouting_reports, completedAt: last.completed_at?.toISOString() } : null,
      active: active ? { id: active.id.toString(), staffName: active.staff.name, startedAt: active.start_date.toISOString(), completesAt: active.end_date?.toISOString(), filters: active.filters, level: active.level_snapshot, playerCount: active.player_count, suitabilityChance: active.suitability_chance } : null,
      reports: reports.map(report => {
        const player = report.players;
        const playerClub = player.clubs_players_current_club_idToclubs;
        return { id: report.id.toString(), assignmentId: report.assignment_id.toString(), suitable: report.is_suitable,
          completedAt: report.created_at.toISOString(), expiresAt: report.expires_at?.toISOString() ?? null,
          unlocked: Boolean(report.expires_at && report.expires_at > now),
          player: { id: player.id.toString(), name: `${player.first_name} ${player.last_name}`.trim(), first_name: player.first_name, last_name: player.last_name,
            age: player.age, ovr: player.ovr, market_value: Number(player.market_value), photo_url: player.photo_url,
            club_id: player.current_club_id?.toString(), club: playerClub ? { ...playerClub, id: playerClub.id.toString() } : undefined,
            position: (() => { const p = player.player_positions.find(p => p.is_preferred)?.positions ?? player.player_positions[0]?.positions; return p ? { code: p.code, name: p.name } : null; })(),
            nationality: player.countries_players_nationality_idTocountries.name,
            player_status: player.player_status ? { is_transfer_listed: player.player_status.is_transfer_listed, is_loan_listed: player.player_status.is_loan_listed, is_injured: player.player_status.is_injured, is_suspended: player.player_status.is_suspended } : null,
          } };
      }),
    };
  }
}
