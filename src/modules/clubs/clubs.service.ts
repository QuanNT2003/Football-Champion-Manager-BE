import { matchScorers, scorerEventsQuery } from '../matches/match-report';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { formatKickoffTime } from '@/common/match-schedule';
import { parseBoundedInt, parseOptionalPositiveBigInt, parsePositiveBigInt } from '@/common/pipes/parse-bigint.pipe';
import { FACILITY_UPGRADE_ACTIVE, FACILITY_UPGRADE_DAYS, STADIUM_CAPACITY_INCREMENT, STADIUM_UPGRADE_COST, assertConstructionSlot, facilityUpgradeDetails, stadiumUpgradeDetails, upgradeTiming } from '@/common/facility-upgrades';
import { FIRST_TEAM_SQUAD_LIMIT, getClubAcademyLevel, youthSquadLimit } from '../players/squad-limits';

@Injectable()
export class ClubsService {
  constructor(private readonly prisma: PrismaService) {}

  async getClubs(page: number = 1, limit: number = 20, search?: string, countryId?: string, worldId?: bigint) {
    const p = parseBoundedInt(page, 1, 1, 10_000);
    const l = parseBoundedInt(limit, 20, 1, 100);
    const skip = (p - 1) * l;
    const where: any = {};

    if (worldId) {
      where.world_id = worldId;
    }
    if (search) {
      where.name = { contains: search };
    }
    const parsedCountryId = parseOptionalPositiveBigInt(countryId, 'ID quốc gia');
    if (parsedCountryId) {
      where.country_id = parsedCountryId;
    }

    const [total, clubs] = await Promise.all([
      this.prisma.clubs.count({ where }),
      this.prisma.clubs.findMany({
        where,
        skip,
        take: l,
        orderBy: { reputation: 'desc' },
        include: {
          countries: { select: { id: true, name: true, flag_url: true } },
          cities: { select: { id: true, name: true } },
          stadiums: { select: { id: true, name: true, capacity: true } },
          users: { select: { id: true, username: true } },
        },
      }),
    ]);

    return {
      total,
      page: p,
      limit: l,
      totalPages: Math.ceil(total / l),
      items: clubs.map((c) => ({
        id: c.id.toString(),
        name: c.name,
        short_name: c.short_name,
        country: c.countries?.name,
        countryFlag: c.countries?.flag_url,
        city: c.cities?.name,
        stadium: c.stadiums?.[0] ? {
          id: c.stadiums[0].id.toString(),
          name: c.stadiums[0].name,
          capacity: c.stadiums[0].capacity,
        } : null,
        reputation: c.reputation,
        ranking_points: c.ranking_points,
        manager: c.users ? { id: c.users.id.toString(), username: c.users.username } : null,
        isAiManaged: !c.owner_user_id,
        logo_url: c.logo_url,
      })),
    };
  }

  async getClubById(clubId: bigint, viewerUserId?: bigint, isAdmin = false) {
    const club = await this.prisma.clubs.findUnique({
      where: { id: clubId },
      include: {
        countries: {
          include: {
            confederations_countries_confederation_idToconfederations: true,
          },
        },
        cities: true,
        stadiums: { orderBy: { id: 'asc' } },
        users: { select: { id: true, username: true, avatar_url: true } },
        competitions: true,
        financial_accounts: { orderBy: { id: 'asc' }, take: 1 },
        facilities: {
          include: {
            facility_types: true,
            facility_levels: true,
          },
        },
      },
    });

    if (!club) {
      throw new NotFoundException('Không tìm thấy câu lạc bộ');
    }

    const canViewFinances = isAdmin || (viewerUserId != null && club.owner_user_id === viewerUserId);

    const squad = await this.prisma.players.findMany({
      where: { current_club_id: clubId },
      select: { ovr: true, reputation: true, potential: true },
    });
    const squadCount = squad.length;
    const avgOvr = squadCount > 0
      ? Math.round((squad.reduce((sum, p) => sum + (p.ovr && p.ovr > 0 ? p.ovr : (p.potential || 50)), 0) / squadCount) * 10) / 10
      : 50.0;

    const trophiesCount = await this.prisma.club_trophies.count({ where: { club_id: clubId } });
    const fin = club.financial_accounts?.[0] || null;
    const confed = club.countries?.confederations_countries_confederation_idToconfederations;
    const upgradeDetails = await facilityUpgradeDetails(this.prisma, club.facilities);
    const stadiumUpgrade = club.stadiums[0] ? await stadiumUpgradeDetails(this.prisma, club.stadiums[0]) : null;

    return {
      id: club.id.toString(),
      name: club.name,
      short_name: club.short_name,
      founded_year: club.founded_year || 1990,
      reputation: club.reputation,
      ranking_points: club.ranking_points,
      world_rank: club.world_rank,
      logo_url: club.logo_url,
      home_kit_url: club.home_kit_url,
      away_kit_url: club.away_kit_url,
      third_kit_url: club.third_kit_url,
      country_id: club.country_id ? club.country_id.toString() : null,
      current_competition_id: club.current_competition_id ? club.current_competition_id.toString() : null,
      current_competition: club.competitions ? {
        id: club.competitions.id.toString(),
        name: club.competitions.name,
        code: club.competitions.code,
        tier: club.competitions.tier,
        competition_type: club.competitions.competition_type,
      } : null,
      country: club.countries?.name || null,
      country_code: club.countries?.code || 'VN',
      confederation: confed ? {
        id: confed.id.toString(),
        name: confed.name,
        code: confed.code,
      } : null,
      country_detail: club.countries ? {
        id: club.countries.id.toString(),
        name: club.countries.name,
        code: club.countries.code,
        flag_url: club.countries.flag_url,
        confederation_id: club.countries.confederation_id ? club.countries.confederation_id.toString() : null,
        confederation: confed ? {
          id: confed.id.toString(),
          name: confed.name,
          code: confed.code,
        } : null,
      } : null,
      city: club.cities?.name || 'Trụ sở chính',
      stadium: club.stadiums?.[0] ? {
        id: club.stadiums[0].id.toString(),
        name: club.stadiums[0].name,
        capacity: club.stadiums[0].capacity,
        condition: Number(club.stadiums[0].condition) || 100,
        image_url: club.stadiums[0].image_url || null,
        ...stadiumUpgrade,
      } : null,
      manager: club.users ? {
        id: club.users.id.toString(),
        username: club.users.username,
        avatar_url: club.users.avatar_url,
      } : null,
      isAiManaged: !club.owner_user_id,
      finances: canViewFinances && fin ? {
        cash: fin.balance_cash,
        gold: fin.balance_gold,
      } : null,
      squadCount,
      trophiesCount,
      avgOvr,
      facilities: club.facilities.map((f) => ({
        id: f.id.toString(),
        name: f.facility_types?.name,
        code: f.facility_types?.code,
        current_level: f.facility_levels?.level || 1,
        status: f.status,
        ...upgradeDetails.get(f.id),
      })),
    };
  }

  async getMyClub(userId: bigint) {
    const club = await this.prisma.clubs.findFirst({
      where: { owner_user_id: userId },
      orderBy: { id: 'asc' },
    });

    if (!club) {
      return null;
    }

    return this.getClubById(club.id, userId, false);
  }

  async getStarterCountries(search?: string, worldId?: bigint) {
    const s = search && search.trim() ? `%${search.trim()}%` : '%';
    const worldClause = worldId ? Prisma.sql`AND cl.world_id = ${worldId}` : Prisma.empty;
    const countries: any[] = await this.prisma.$queryRaw(Prisma.sql`
      SELECT c.id, c.name, c.code, c.flag_url, COUNT(DISTINCT cl.id) as unclaimed_clubs
      FROM countries c
      JOIN clubs cl ON cl.country_id = c.id
      JOIN competitions comp ON cl.current_competition_id = comp.id
      WHERE comp.tier IN (3, 4) AND cl.owner_user_id IS NULL ${worldClause} AND c.name LIKE ${s}
      GROUP BY c.id, c.name, c.code, c.flag_url
      ORDER BY c.name ASC
    `);

    return countries.map((c) => ({
      id: c.id.toString(),
      name: c.name,
      code: c.code,
      flag_url: c.flag_url,
      unclaimed_clubs: Number(c.unclaimed_clubs),
    }));
  }

  async getStarterTiers(countryId: string, worldId?: bigint) {
    const cId = parsePositiveBigInt(countryId, 'ID quốc gia');
    const worldClause = worldId ? Prisma.sql`AND cl.world_id = ${worldId}` : Prisma.empty;
    const tiers: any[] = await this.prisma.$queryRaw(Prisma.sql`
      SELECT comp.tier, comp.name as competition_name, COUNT(cl.id) as unclaimed_count
      FROM competitions comp
      JOIN clubs cl ON cl.current_competition_id = comp.id
      WHERE cl.country_id = ${cId} AND comp.tier IN (3, 4) AND cl.owner_user_id IS NULL ${worldClause}
      GROUP BY comp.tier, comp.name
      ORDER BY comp.tier ASC
    `);

    return tiers.map((t) => ({
      tier: Number(t.tier),
      competition_name: t.competition_name,
      unclaimed_count: Number(t.unclaimed_count),
    }));
  }

  async claimRandomStarterClub(userId: bigint, countryId: string, tier: number, worldId?: bigint) {
    const t = Number(tier);
    if (![3, 4].includes(t)) {
      throw new BadRequestException('Chỉ được chọn câu lạc bộ khởi nghiệp ở giải Hạng 3 hoặc 4');
    }

    const cId = parsePositiveBigInt(countryId, 'ID quốc gia');
    const country = await this.prisma.countries.findUnique({ where: { id: cId } });
    if (!country) {
      throw new NotFoundException('Không tìm thấy quốc gia đã chọn');
    }

    const chosen = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
      const existingOwnership = await tx.clubs.findFirst({
        where: { owner_user_id: userId, ...(worldId ? { world_id: worldId } : {}) },
      });
      if (existingOwnership) {
        throw new ConflictException(`Bạn đã và đang quản lý CLB '${existingOwnership.name}'.`);
      }

      const availableClubs = await tx.clubs.findMany({
        where: {
          country_id: cId,
          ...(worldId ? { world_id: worldId } : {}),
          owner_user_id: null,
          competitions: { tier: t },
        },
        select: { id: true, name: true },
        take: 200,
      });
      if (!availableClubs.length) {
        throw new NotFoundException('Đã hết câu lạc bộ còn trống ở Hạng đấu này của Quốc gia đã chọn');
      }

      const chosenClub = availableClubs[Math.floor(Math.random() * availableClubs.length)];
      await tx.$queryRaw`SELECT id FROM clubs WHERE id = ${chosenClub.id} FOR UPDATE`;
      const updated = await tx.clubs.updateMany({
        where: { id: chosenClub.id, owner_user_id: null },
        data: { owner_user_id: userId, ai_profile: 'STANDARD' },
      });
      if (updated.count === 0) {
        throw new ConflictException('Câu lạc bộ này vừa được một HLV khác nhận. Vui lòng thử lại!');
      }

      await this.resetAiClubOnUserTakeover(tx, chosenClub.id);
      return chosenClub;
    }, { isolationLevel: 'ReadCommitted' });

    const clubDetail = await this.getClubById(chosen.id, userId, false);
    return {
      message: `Chúc mừng HLV! Bạn đã chính thức tiếp quản câu lạc bộ ${chosen.name}!`,
      club: clubDetail,
    };
  }

  async claimClub(userId: bigint, clubId: bigint, isAdmin = false) {
    const claimed = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM clubs WHERE id = ${clubId} FOR UPDATE`;

      const club = await tx.clubs.findUnique({
        where: { id: clubId },
        include: {
          competitions: { select: { tier: true } },
          financial_accounts: { orderBy: { id: 'asc' }, take: 1 },
        },
      });
      if (!club) {
        throw new NotFoundException('Không tìm thấy CLB');
      }
      if (!isAdmin && ![3, 4].includes(Number(club.competitions?.tier))) {
        throw new ForbiddenException('HLV mới chỉ có thể tiếp quản câu lạc bộ khởi nghiệp ở giải Hạng 3 hoặc 4');
      }
      const existingOwnership = await tx.clubs.findFirst({
        where: { owner_user_id: userId, world_id: club.world_id },
      });
      if (existingOwnership) {
        throw new ConflictException(`Bạn đã và đang quản lý CLB '${existingOwnership.name}'.`);
      }

      const updated = await tx.clubs.updateMany({
        where: { id: clubId, owner_user_id: null },
        data: { owner_user_id: userId, ai_profile: 'STANDARD' },
      });
      if (updated.count === 0) {
        throw new ConflictException('CLB này đã được một Huấn Luyện Viên khác quản lý');
      }

      await this.resetAiClubOnUserTakeover(tx, clubId);
      return club;
    }, { isolationLevel: 'ReadCommitted' });

    return {
      message: `Chúc mừng! Bạn đã chính thức trở thành Huấn Luyện Viên trưởng của CLB ${claimed.name}!`,
      club: await this.getClubById(clubId, userId, isAdmin),
    };
  }

  /**
   * Resets any AI-managed club (STANDARD or ELITE) to a clean baseline state when taken over by a user:
   * deletes existing sponsorships & financial transaction history, resets cash to 40M and gold to 100,
   * and ensures `ai_profile` is STANDARD.
   */
  async resetAiClubOnUserTakeover(tx: any, clubId: bigint) {
    await tx.club_sponsorships.deleteMany({ where: { club_id: clubId } });
    await tx.financial_transactions.deleteMany({ where: { club_id: clubId } });

    if (typeof tx.transfer_offers?.updateMany === 'function') {
      await tx.transfer_offers.updateMany({
        where: { from_club_id: clubId, status: 'PENDING' },
        data: { status: 'CANCELLED' },
      });
    }
    if (typeof tx.staff_offers?.updateMany === 'function') {
      await tx.staff_offers.updateMany({
        where: { club_id: clubId, status: 'PENDING' },
        data: { status: 'CANCELLED' },
      });
    }

    const existingAccount = await tx.financial_accounts.findFirst({
      where: { club_id: clubId },
      select: { id: true },
    });
    if (existingAccount) {
      await tx.financial_accounts.updateMany({
        where: { club_id: clubId },
        data: {
          balance_cash: 40_000_000.0,
          balance_gold: 100,
          status: 'ACTIVE',
        },
      });
    } else {
      await tx.financial_accounts.create({
        data: {
          club_id: clubId,
          balance_cash: 40_000_000.0,
          balance_gold: 100,
          status: 'ACTIVE',
        },
      });
    }
  }

  async getFacilities(clubId: bigint) {
    const facilities = await this.prisma.facilities.findMany({
      where: { club_id: clubId },
      include: {
        facility_types: true,
        facility_levels: true,
      },
    });
    const upgrades = await facilityUpgradeDetails(this.prisma, facilities);
    return facilities.map(facility => ({ ...facility, ...upgrades.get(facility.id) }));
  }

  async upgradeStadium(userId: bigint, clubId: bigint) {
    const initial = await this.prisma.clubs.findUnique({ where: { id: clubId }, select: { world_id: true, owner_user_id: true } });
    if (!initial) throw new NotFoundException('Không tìm thấy câu lạc bộ');
    if (initial.owner_user_id !== userId) throw new ForbiddenException('Bạn không có quyền quản lý CLB này');
    return this.prisma.$transaction(async tx => {
      // Lock active season before club to match advanceDay ordering and prevent AB-BA deadlocks.
      await tx.$queryRaw`SELECT id FROM seasons WHERE world_id = ${initial.world_id} AND status = 'ACTIVE' ORDER BY season_number DESC LIMIT 1 FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM clubs WHERE id = ${clubId} FOR UPDATE`;
      const club = await tx.clubs.findUnique({ where: { id: clubId }, include: { financial_accounts: { orderBy: { id: 'asc' }, take: 1 } } });
      if (!club || club.owner_user_id !== userId) throw new ForbiddenException('Bạn không có quyền quản lý CLB này');
      const season = await tx.seasons.findFirst({ where: { world_id: club.world_id, status: 'ACTIVE' }, orderBy: { season_number: 'desc' } });
      if (!season) throw new BadRequestException('Thế giới chưa có mùa giải đang hoạt động');
      await assertConstructionSlot(tx, clubId);
      const stadium = await tx.stadiums.findFirst({ where: { club_id: clubId }, orderBy: { id: 'asc' } });
      if (!stadium) throw new NotFoundException('CLB chưa có sân vận động');
      const targetCapacity = stadium.capacity + STADIUM_CAPACITY_INCREMENT;
      if (stadium.capacity < 0 || targetCapacity > 2147483647) throw new BadRequestException('Sức chứa sân không hợp lệ');
      const fin = club.financial_accounts[0];
      const charged = fin && await tx.financial_accounts.updateMany({
        where: { id: fin.id, balance_cash: { gte: STADIUM_UPGRADE_COST } },
        data: { balance_cash: { decrement: STADIUM_UPGRADE_COST } },
      });
      if (!charged?.count) throw new BadRequestException('Không đủ ngân sách tiền mặt. Nâng sân vận động cần 10.000.000 CASH');
      const upgrade = await tx.facility_upgrades.create({ data: {
        facility_id: null, from_level_id: null, to_level_id: null,
        stadium_id: stadium.id, from_capacity: stadium.capacity, to_capacity: targetCapacity, cost: STADIUM_UPGRADE_COST,
        start_season_id: season.id, start_season_day: season.current_day,
        upgrade_days: FACILITY_UPGRADE_DAYS, days_remaining: FACILITY_UPGRADE_DAYS,
        completion_season_day: null,
        started_at: new Date(), status: FACILITY_UPGRADE_ACTIVE,
      } });
      await tx.financial_transactions.create({ data: {
        club_id: clubId, financial_account_id: fin.id, type: 'FACILITY_UPGRADE', category: 'INFRASTRUCTURE',
        amount: STADIUM_UPGRADE_COST, currency_type: 'CASH', reference_type: 'STADIUM', reference_id: stadium.id,
        description: `Mở rộng ${stadium.name}: ${stadium.capacity} → ${targetCapacity} chỗ (48 giờ)`,
        season_id: season.id, season_day: season.current_day, transaction_date: new Date(),
        idempotency_key: `STADIUM_UPGRADE_${upgrade.id}`,
      } });
      const freshFin = typeof tx.financial_accounts?.findUnique === 'function'
        ? await tx.financial_accounts.findUnique({ where: { id: fin.id }, select: { balance_cash: true } })
        : null;
      return {
        message: 'Đã khởi công mở rộng sân vận động. Hoàn tất sau 48 giờ.',
        cost: STADIUM_UPGRADE_COST, from_capacity: stadium.capacity, to_capacity: targetCapacity,
        upgrade_days: FACILITY_UPGRADE_DAYS, ...upgradeTiming(upgrade),
        remaining_cash: freshFin ? Number(freshFin.balance_cash) : Number(fin.balance_cash) - STADIUM_UPGRADE_COST,
      };
    }, { timeout: 15000, isolationLevel: 'ReadCommitted' });
  }

  async upgradeFacility(userId: bigint, clubId: bigint, facilityId: bigint) {
    const initial = await this.prisma.clubs.findUnique({ where: { id: clubId }, select: { world_id: true, owner_user_id: true } });
    if (!initial) throw new NotFoundException('Không tìm thấy câu lạc bộ');
    if (initial.owner_user_id !== userId) throw new ForbiddenException('Bạn không có quyền quản lý CLB này');

    return this.prisma.$transaction(async tx => {
      // Lock active season before club to match advanceDay ordering and prevent AB-BA deadlocks.
      await tx.$queryRaw`SELECT id FROM seasons WHERE world_id = ${initial.world_id} AND status = 'ACTIVE' ORDER BY season_number DESC LIMIT 1 FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM clubs WHERE id = ${clubId} FOR UPDATE`;
      const club = await tx.clubs.findUnique({ where: { id: clubId }, include: { financial_accounts: { orderBy: { id: 'asc' }, take: 1 } } });
      if (!club || club.owner_user_id !== userId) throw new ForbiddenException('Bạn không có quyền quản lý CLB này');
      const season = await tx.seasons.findFirst({ where: { world_id: club.world_id, status: 'ACTIVE' }, orderBy: { season_number: 'desc' } });
      if (!season) throw new BadRequestException('Thế giới chưa có mùa giải đang hoạt động');
      await assertConstructionSlot(tx, clubId);

      const facility = await tx.facilities.findUnique({ where: { id: facilityId }, include: { facility_types: true, facility_levels: true } });
      if (!facility || facility.club_id !== clubId) throw new NotFoundException('Không tìm thấy cơ sở vật chất');
      if (!['OPERATIONAL', 'ACTIVE'].includes(facility.status)) throw new BadRequestException('Công trình chưa sẵn sàng để nâng cấp');
      const nextLevel = facility.facility_levels.level + 1;
      const levelConfig = await tx.facility_levels.findFirst({ where: { facility_type_id: facility.facility_type_id, level: nextLevel } });
      if (!levelConfig) throw new BadRequestException('Cơ sở vật chất này đã đạt cấp độ tối đa');
      const costCash = Number(levelConfig.cost);
      if (!Number.isFinite(costCash) || costCash < 0) throw new BadRequestException('Chi phí nâng cấp không hợp lệ');
      const fin = club.financial_accounts[0];
      const charged = fin && await tx.financial_accounts.updateMany({
        where: { id: fin.id, balance_cash: { gte: costCash } },
        data: { balance_cash: { decrement: costCash } },
      });
      if (!charged?.count) throw new BadRequestException(`Không đủ ngân sách tiền mặt. Cần: ${costCash.toLocaleString()} CASH`);
      const upgrade = await tx.facility_upgrades.create({ data: {
        facility_id: facilityId, from_level_id: facility.facility_level_id, to_level_id: levelConfig.id,
        cost: costCash, start_season_id: season.id, start_season_day: season.current_day,
        upgrade_days: FACILITY_UPGRADE_DAYS, days_remaining: FACILITY_UPGRADE_DAYS,
        completion_season_day: null,
        started_at: new Date(), status: FACILITY_UPGRADE_ACTIVE,
      } });
      // Retain the old level and its benefits throughout construction.
      await tx.facilities.update({ where: { id: facilityId }, data: { status: 'UPGRADING' } });
      await tx.financial_transactions.create({ data: {
        club_id: clubId, financial_account_id: fin.id, type: 'FACILITY_UPGRADE', category: 'INFRASTRUCTURE',
        amount: costCash, currency_type: 'CASH', reference_type: 'FACILITY', reference_id: facilityId,
        description: `Khởi công nâng cấp ${facility.facility_types.name} lên cấp ${nextLevel} (48 giờ)`,
        season_id: season.id, season_day: season.current_day, transaction_date: new Date(),
        idempotency_key: `FACILITY_UPGRADE_${upgrade.id}`,
      } });
      const freshFin = typeof tx.financial_accounts?.findUnique === 'function'
        ? await tx.financial_accounts.findUnique({ where: { id: fin.id }, select: { balance_cash: true } })
        : null;
      return {
        message: `Đã bắt đầu nâng cấp ${facility.facility_types.name}. Hoàn tất sau 48 giờ.`,
        target_level: nextLevel, cost: costCash, upgrade_days: FACILITY_UPGRADE_DAYS,
        ...upgradeTiming(upgrade), remaining_cash: freshFin ? Number(freshFin.balance_cash) : Number(fin.balance_cash) - costCash,
      };
    }, { timeout: 15000, isolationLevel: 'ReadCommitted' });
  }

  async getClubDashboard(clubId: bigint, viewerUserId?: bigint, isAdmin = false) {
    const club = await this.prisma.clubs.findUnique({
      where: { id: clubId },
      include: {
        countries: true,
        cities: true,
        financial_accounts: { orderBy: { id: 'asc' }, take: 1 },
        stadiums: { orderBy: { id: 'asc' }, take: 1 },
      },
    });

    if (!club) {
      throw new NotFoundException('Không tìm thấy câu lạc bộ');
    }
    if (viewerUserId != null && !isAdmin && club.owner_user_id !== viewerUserId) {
      throw new ForbiddenException('Bạn không có quyền xem bảng điều khiển của CLB này');
    }

    // 1. Squad metrics (OVR, Morale, Players Count)
    const players = await this.prisma.players.findMany({
      where: { current_club_id: clubId },
      include: {
        player_status: true,
      },
    });

    const playersCount = players.length;
    const avgOvr = playersCount > 0
      ? Math.round((players.reduce((sum, p) => {
          const rating = p.ovr != null && p.ovr > 0
            ? p.ovr
            : (p.reputation ? Math.min(99, Math.max(40, p.reputation / 100)) : (p.potential || 50));
          return sum + rating;
        }, 0) / playersCount) * 10) / 10
      : 50.0;

    const avgMorale = playersCount > 0
      ? Math.round(players.reduce((sum, p) => sum + (p.player_status?.morale ?? 90), 0) / playersCount)
      : 90;

    // 2. Standing in Domestic League
    const leagueStanding = await this.prisma.stage_standings.findFirst({
      where: {
        club_id: clubId,
        competition_stages: {
          competition_seasons: {
            competitions: {
              competition_type: 'DOMESTIC_LEAGUE',
            },
          },
        },
      },
      include: {
        competition_stages: {
          include: {
            competition_seasons: {
              include: {
                competitions: true,
              },
            },
          },
        },
      },
      orderBy: { id: 'desc' },
    });

    const comp = leagueStanding?.competition_stages?.competition_seasons?.competitions;
    const compName = leagueStanding?.competition_stages?.competition_seasons?.name || comp?.name || 'Giải Hạng Nhì (Tier 3)';
    const compTier = comp?.tier ?? 3;

    // 3. Next Match
    const nextMatch = await this.prisma.matches.findFirst({
      where: {
        OR: [
          { home_club_id: clubId },
          { away_club_id: clubId },
        ],
        status: { in: ['SCHEDULED', 'NOT_STARTED', 'WAITING', ''] },
      },
      include: {
        clubs_matches_home_club_idToclubs: true,
        clubs_matches_away_club_idToclubs: true,
        competition_seasons: {
          include: {
            competitions: true,
          },
        },
      },
      orderBy: [
        { match_date: 'asc' },
        { kickoff_time: 'asc' },
        { id: 'asc' },
      ],
    });

    // 4. Last Match
    const lastMatch = await this.prisma.matches.findFirst({
      where: {
        OR: [
          { home_club_id: clubId },
          { away_club_id: clubId },
        ],
        status: { in: ['FINISHED', 'COMPLETED'] },
      },
      include: {
        match_events: scorerEventsQuery,
        clubs_matches_home_club_idToclubs: true,
        clubs_matches_away_club_idToclubs: true,
        competition_seasons: {
          include: {
            competitions: true,
          },
        },
      },
      orderBy: [
        { match_date: 'desc' },
        { id: 'desc' },
      ],
    });

    // Active season for this club's world
    const activeSeason = await this.prisma.seasons.findFirst({
      where: { world_id: club.world_id, status: 'ACTIVE' },
      orderBy: { season_number: 'desc' },
    });

    // 5. Competitions List (scoped to active season when available)
    const allStandings = await this.prisma.stage_standings.findMany({
      where: {
        club_id: clubId,
        ...(activeSeason ? { competition_stages: { competition_seasons: { season_id: activeSeason.id } } } : {}),
      },
      include: {
        competition_stages: {
          include: {
            competition_seasons: {
              include: {
                competitions: true,
              },
            },
          },
        },
      },
      orderBy: { id: 'asc' },
    });

    const competitionsList = allStandings.map((s, idx) => {
      const cs = s.competition_stages?.competition_seasons;
      const c = cs?.competitions;
      const stageName = s.competition_stages?.name || 'Knockout';
      const isLeague = c?.competition_type === 'DOMESTIC_LEAGUE';
      const isCup = c?.competition_type === 'DOMESTIC_CUP';
      return {
        id: c?.id?.toString() || (idx + 1).toString(),
        name: cs?.name || c?.name || (isLeague ? compName : 'Cúp Quốc Gia'),
        competition_type: c?.competition_type,
        tier: c?.tier,
        type: isLeague ? 'LEAGUE' : isCup ? 'CUP' : 'CONTINENTAL',
        color: isLeague ? 'gold' : isCup ? 'amber' : 'blue',
        icon: isLeague ? '🏆' : isCup ? '🥇' : '🌍',
        sub_title: isLeague ? (club.countries?.name || 'Việt Nam') : stageName,
        country_name: club.countries?.name || 'Việt Nam',
        country_code: club.countries?.code || 'VN',
        rank: isLeague ? s.position : undefined,
        points: isLeague ? s.points : undefined,
        round_label: isCup ? stageName : undefined,
        status_label: isLeague ? `Hạng ${s.position} • ${s.points} Điểm` : stageName,
      };
    });

    // Timeline context for this club's world
    const worldTimeline = await this.prisma.server_timeline.findUnique({
      where: { world_id: club.world_id },
    });

    // Trophies count
    const trophiesCount = await this.prisma.club_trophies.count({
      where: { club_id: clubId },
    });

    const fin = club.financial_accounts?.[0] || null;
    const isHomeNext = nextMatch ? nextMatch.home_club_id === clubId : true;

    const kickoffFormatted = formatKickoffTime(nextMatch?.kickoff_time, '20:00');

      // 6. Recent club news (Top 5 tin tức mới nhất của CLB)
      const recentNewsRaw = await this.prisma.club_news.findMany({
        where: { club_id: clubId },
        orderBy: { published_at: 'desc' },
        take: 5,
      });

      const recentNews = recentNewsRaw.map((n) => ({
        id: n.id.toString(),
        club_id: n.club_id.toString(),
        season_id: n.season_id ? n.season_id.toString() : null,
        news_type: n.news_type,
        title: n.title,
        thumbnail_url: n.thumbnail_url,
        content: n.content,
        published_at: n.published_at,
      }));

      return {
        club: {
          id: club.id.toString(),
          name: club.name,
          short_name: club.short_name,
          logo_url: club.logo_url,
          country: club.countries?.name || 'Việt Nam',
          country_code: club.countries?.code || 'VN',
          flag_url: club.countries?.flag_url,
          reputation: club.reputation || 3000,
          popularity: Number(((club.reputation ? Math.min(99, Math.max(10, club.reputation / 100)) : 30.0)).toFixed(1)),
          team_morale: avgMorale,
          avg_ovr: avgOvr,
          players_count: playersCount,
          cash: fin ? Number(fin.balance_cash) : 0,
          gold: fin ? Number(fin.balance_gold) : 0,
          league_rank: leagueStanding ? leagueStanding.position : 1,
          league_points: leagueStanding ? leagueStanding.points : 0,
          trophies_count: trophiesCount,
          tier_label: `Tier ${compTier}`,
          competition_name: compName,
        },
        next_match: nextMatch ? {
          id: nextMatch.id.toString(),
          competition_name: nextMatch.competition_seasons?.name || nextMatch.competition_seasons?.competitions?.name || compName,
          season_day: nextMatch.season_day,
          match_date: nextMatch.match_date,
          kickoff_time: kickoffFormatted,
          status: nextMatch.status,
          is_home: isHomeNext,
          schedule_label: `${kickoffFormatted} • Ngày ${nextMatch.season_day}`,
          opponent: isHomeNext ? {
            id: nextMatch.clubs_matches_away_club_idToclubs?.id.toString(),
            name: nextMatch.clubs_matches_away_club_idToclubs?.name || 'Đối thủ',
            short_name: nextMatch.clubs_matches_away_club_idToclubs?.short_name,
            logo_url: nextMatch.clubs_matches_away_club_idToclubs?.logo_url,
            is_home: false,
          } : {
            id: nextMatch.clubs_matches_home_club_idToclubs?.id.toString(),
            name: nextMatch.clubs_matches_home_club_idToclubs?.name || 'Đối thủ',
            short_name: nextMatch.clubs_matches_home_club_idToclubs?.short_name,
            logo_url: nextMatch.clubs_matches_home_club_idToclubs?.logo_url,
            is_home: true,
          },
          home_club: {
            id: nextMatch.clubs_matches_home_club_idToclubs?.id.toString(),
            name: nextMatch.clubs_matches_home_club_idToclubs?.name || club.name,
            logo_url: nextMatch.clubs_matches_home_club_idToclubs?.logo_url,
          },
          away_club: {
            id: nextMatch.clubs_matches_away_club_idToclubs?.id.toString(),
            name: nextMatch.clubs_matches_away_club_idToclubs?.name || 'Đối thủ',
            logo_url: nextMatch.clubs_matches_away_club_idToclubs?.logo_url,
          },
        } : null,
        last_match: lastMatch ? {
          id: lastMatch.id.toString(),
          scorers: matchScorers(lastMatch.match_events),
          competition_name: lastMatch.competition_seasons?.name || lastMatch.competition_seasons?.competitions?.name || 'VĐQG',
          home_club_id: lastMatch.home_club_id ? lastMatch.home_club_id.toString() : undefined,
          home_club_name: lastMatch.clubs_matches_home_club_idToclubs?.name || '',
          away_club_id: lastMatch.away_club_id ? lastMatch.away_club_id.toString() : undefined,
          away_club_name: lastMatch.clubs_matches_away_club_idToclubs?.name || '',
          home_score: lastMatch.home_score ?? 0,
          away_score: lastMatch.away_score ?? 0,
        } : null,
        competitions: competitionsList,
        metrics: {
          avg_ovr: avgOvr,
          players_count: playersCount,
          team_morale: avgMorale,
        },
        timeline: {
          season_number: worldTimeline?.season_number ?? activeSeason?.season_number ?? 1,
          current_day: worldTimeline?.season_day ?? activeSeason?.current_day ?? (nextMatch ? nextMatch.season_day : 1),
          total_days: worldTimeline?.total_season_days ?? activeSeason?.total_days ?? 36,
        },
        recent_news: recentNews,
      };
    }

  async getClubTrophies(clubId: bigint) {
    const trophies = await this.prisma.club_trophies.findMany({
      where: { club_id: clubId },
      include: {
        competitions: true,
        seasons: true,
      },
      orderBy: [
        { season_number: 'desc' },
        { achieved_at: 'desc' },
      ],
    });

    return trophies.map((t) => ({
      id: t.id.toString(),
      club_id: t.club_id.toString(),
      competition_id: t.competition_id.toString(),
      competition_name: t.competitions?.name || '',
      season_id: t.season_id.toString(),
      season_number: t.season_number,
      title_type: t.title_type,
      trophy_name: t.trophy_name,
      trophy_url: t.trophy_url || t.competitions?.trophy_url || null,
      rank_position: t.rank_position,
      achieved_at: t.achieved_at,
    }));
  }

  async getClubNews(
    clubId: bigint,
    page: number = 1,
    limit: number = 20,
    newsType?: string,
    search?: string,
    readStatus: string = 'all',
    viewerUserId?: bigint,
    isAdmin = false,
  ) {
    if (viewerUserId != null && !isAdmin) {
      const club = await this.prisma.clubs.findUnique({ where: { id: clubId }, select: { owner_user_id: true } });
      if (!club) throw new NotFoundException('Không tìm thấy CLB');
      if (club.owner_user_id !== viewerUserId) {
        throw new ForbiddenException('Bạn không có quyền xem thông báo nội bộ của CLB này');
      }
    }
    const requestedPage = Number.isFinite(page) ? Math.max(1, Math.floor(page)) : 1;
    const l = Number.isFinite(limit) ? Math.max(1, Math.min(100, Math.floor(limit))) : 20;
    if (!['all', 'read', 'unread'].includes(readStatus)) {
      throw new BadRequestException('readStatus must be all, read or unread');
    }

    const where: any = { club_id: clubId };
    if (readStatus === 'read') where.read_at = { not: null };
    if (readStatus === 'unread') where.read_at = null;
    if (newsType && newsType.trim()) {
      where.news_type = newsType.trim();
    }
    if (search && search.trim()) {
      where.OR = [
        { title: { contains: search.trim() } },
        { content: { contains: search.trim() } },
      ];
    }

    const [total, unreadTotal] = await Promise.all([
      this.prisma.club_news.count({ where }),
      this.prisma.club_news.count({ where: { club_id: clubId, read_at: null } }),
    ]);
    const totalPages = Math.ceil(total / l);
    const p = Math.min(requestedPage, Math.max(1, totalPages));
    const news = await this.prisma.club_news.findMany({
      where,
      skip: (p - 1) * l,
      take: l,
      orderBy: [{ published_at: 'desc' }, { id: 'desc' }],
    });

    return {
      total,
      unreadTotal,
      page: p,
      limit: l,
      totalPages,
      items: news.map((n) => ({
        id: n.id.toString(),
        club_id: n.club_id.toString(),
        season_id: n.season_id ? n.season_id.toString() : null,
        news_type: n.news_type,
        title: n.title,
        thumbnail_url: n.thumbnail_url,
        content: n.content,
        published_at: n.published_at,
        read_at: n.read_at,
        is_read: n.read_at !== null,
      })),
    };
  }

  async markClubNewsRead(userId: bigint, clubId: bigint, newsId: bigint) {
    const club = await this.prisma.clubs.findUnique({ where: { id: clubId }, select: { owner_user_id: true } });
    if (!club) throw new NotFoundException('Không tìm thấy CLB');
    if (club.owner_user_id !== userId) throw new ForbiddenException('Bạn không có quyền quản lý CLB này');
    const news = await this.prisma.club_news.findFirst({ where: { id: newsId, club_id: clubId } });
    if (!news) throw new NotFoundException('Không tìm thấy thông báo');
    // Preserve the first read time when requests are repeated or overlap.
    await this.prisma.club_news.updateMany({
      where: { id: newsId, club_id: clubId, read_at: null },
      data: { read_at: new Date() },
    });
    const updated = await this.prisma.club_news.findFirst({ where: { id: newsId, club_id: clubId } });
    if (!updated) throw new NotFoundException('Không tìm thấy thông báo');
    const unreadTotal = await this.prisma.club_news.count({ where: { club_id: clubId, read_at: null } });
    return { id: newsId.toString(), is_read: true, read_at: updated.read_at, unreadTotal };
  }

  async markAllClubNewsRead(userId: bigint, clubId: bigint) {
    const club = await this.prisma.clubs.findUnique({ where: { id: clubId }, select: { owner_user_id: true } });
    if (!club) throw new NotFoundException('Không tìm thấy CLB');
    if (club.owner_user_id !== userId) throw new ForbiddenException('Bạn không có quyền quản lý CLB này');
    const now = new Date();
    const result = await this.prisma.club_news.updateMany({
      where: { club_id: clubId, read_at: null },
      data: { read_at: now },
    });
    const unreadTotal = await this.prisma.club_news.count({ where: { club_id: clubId, read_at: null } });
    return { markedCount: result.count, read_at: now, unreadTotal };
  }

  /**
   * 1. TAB PLAYERS: Lấy danh sách cầu thủ gồm 2 list Đội 1 và Đội Trẻ
   */
  async getClubSquadDetailed(clubId: bigint) {
    const rawPlayers = await this.prisma.players.findMany({
      where: { current_club_id: clubId },
      include: {
        countries_players_nationality_idTocountries: { select: { name: true, flag_url: true } },
        player_status: true,
        player_positions: {
          include: {
            positions: true,
          },
        },
        player_contracts: {
          where: { status: 'ACTIVE', is_loan_contract: true },
          take: 1,
        },
      },
      orderBy: [
        { ovr: 'desc' },
        { reputation: 'desc' },
      ],
    });

    const formatPlayer = (p: typeof rawPlayers[0]) => {
      const primaryPos = p.player_positions.find((pos) => pos.is_preferred) || p.player_positions[0];
      const activeLoan = p.player_contracts?.[0];
      const rating = p.ovr && p.ovr > 0 ? p.ovr : (p.potential || 55);

      return {
        id: p.id.toString(),
        name: `${p.first_name} ${p.last_name}`.trim(),
        first_name: p.first_name,
        last_name: p.last_name,
        age: p.age,
        ovr: rating,
        potential: p.potential || 70,
        reputation: p.reputation,
        market_value: Number(p.market_value) || 0,
        squad_type: p.squad_type,
        squad_number: p.squad_number,
        photo_url: p.photo_url,
        is_on_loan: Boolean(activeLoan),
        nationality: p.countries_players_nationality_idTocountries?.name || 'Việt Nam',
        nationalityFlag: p.countries_players_nationality_idTocountries?.flag_url,
        position: primaryPos?.positions ? {
          code: primaryPos.positions.code,
          name: primaryPos.positions.name,
        } : { code: 'CM', name: 'Tiền vệ trung tâm' },
        status: p.player_status ? {
          condition: p.player_status.condition,
          fitness: p.player_status.fitness,
          form: p.player_status.form,
          morale: p.player_status.morale,
          is_injured: Boolean(p.player_status.is_injured),
          is_suspended: Boolean(p.player_status.is_suspended),
          is_transfer_listed: Boolean(p.player_status.is_transfer_listed),
          is_loan_listed: Boolean(p.player_status.is_loan_listed),
          asking_price: Number(p.player_status.asking_price) || 0,
        } : null,
      };
    };

    const firstTeam: any[] = [];
    const youthTeam: any[] = [];

    for (const p of rawPlayers) {
      const formatted = formatPlayer(p);
      const isYouth =
        p.squad_type === 'YOUTH_U19' ||
        p.squad_type === 'YOUTH_U21' ||
        (p.age <= 20 && p.squad_type !== 'FIRST_TEAM');
      if (isYouth) {
        youthTeam.push(formatted);
      } else {
        firstTeam.push(formatted);
      }
    }

    const academyLevel = await getClubAcademyLevel(this.prisma, clubId);

    return {
      firstTeam,
      youthTeam,
      totalPlayers: rawPlayers.length,
      firstTeamCount: firstTeam.length,
      youthTeamCount: youthTeam.length,
      firstTeamLimit: FIRST_TEAM_SQUAD_LIMIT,
      youthTeamLimit: youthSquadLimit(academyLevel),
      academyLevel,
    };
  }

  /**
   * 2. TAB MATCHES: Lấy danh sách trận đấu mùa này của CLB
   */
  async getClubMatches(clubId: bigint, seasonId?: bigint) {
    const where: any = {
      OR: [
        { home_club_id: clubId },
        { away_club_id: clubId },
      ],
    };

    if (seasonId) {
      where.season_id = seasonId;
    }

    const matches = await this.prisma.matches.findMany({
      where,
      include: {
        match_events: scorerEventsQuery,
        clubs_matches_home_club_idToclubs: {
          select: { id: true, name: true, short_name: true, logo_url: true },
        },
        clubs_matches_away_club_idToclubs: {
          select: { id: true, name: true, short_name: true, logo_url: true },
        },
        competition_seasons: {
          include: {
            competitions: {
              select: { id: true, name: true, competition_type: true, tier: true },
            },
          },
        },
        stadiums: {
          select: { id: true, name: true },
        },
      },
      orderBy: [
        { match_date: 'asc' },
        { kickoff_time: 'asc' },
        { id: 'asc' },
      ],
    });

    return matches.map((m) => {
      const isHome = m.home_club_id === clubId;
      const opponent = isHome
        ? m.clubs_matches_away_club_idToclubs
        : m.clubs_matches_home_club_idToclubs;

      let result: 'W' | 'D' | 'L' | null = null;
      if (m.status === 'FINISHED' || m.status === 'COMPLETED') {
        const homeScore = m.home_score ?? 0;
        const awayScore = m.away_score ?? 0;
        if (homeScore === awayScore) {
          result = 'D';
        } else if ((isHome && homeScore > awayScore) || (!isHome && awayScore > homeScore)) {
          result = 'W';
        } else {
          result = 'L';
        }
      }

      const kickoffTime = formatKickoffTime(m.kickoff_time, '20:00');

      return {
        id: m.id.toString(),
        season_day: m.season_day,
        match_date: m.match_date,
        kickoff_time: kickoffTime,
        status: m.status,
        is_home: isHome,
        home_team: {
          id: m.clubs_matches_home_club_idToclubs?.id.toString(),
          name: m.clubs_matches_home_club_idToclubs?.name || 'Đội nhà',
          short_name: m.clubs_matches_home_club_idToclubs?.short_name,
          logo_url: m.clubs_matches_home_club_idToclubs?.logo_url,
        },
        away_team: {
          id: m.clubs_matches_away_club_idToclubs?.id.toString(),
          name: m.clubs_matches_away_club_idToclubs?.name || 'Đội khách',
          short_name: m.clubs_matches_away_club_idToclubs?.short_name,
          logo_url: m.clubs_matches_away_club_idToclubs?.logo_url,
        },
        opponent: {
          id: opponent?.id.toString(),
          name: opponent?.name || 'Đối thủ',
          short_name: opponent?.short_name,
          logo_url: opponent?.logo_url,
        },
        home_score: m.home_score,
        away_score: m.away_score,
        scorers: matchScorers(m.match_events),
        home_penalty_score: m.home_penalty_score, away_penalty_score: m.away_penalty_score,
        result_type: m.result_type,
        result,
        competition_name: m.competition_seasons?.competitions?.name || 'VĐQG',
        competition_type: m.competition_seasons?.competitions?.competition_type || 'DOMESTIC_LEAGUE',
        stadium_name: m.stadiums?.name || 'Sân vận động',
      };
    });
  }

  /**
   * 3. TAB TRANSFERS: Lấy lịch sử chuyển nhượng liên quan đến CLB
   */
  async getClubTransfers(clubId: bigint) {
    const transfers = await this.prisma.transfers.findMany({
      where: {
        OR: [
          { from_club_id: clubId },
          { to_club_id: clubId },
        ],
      },
      include: {
        players: {
          include: {
            countries_players_nationality_idTocountries: { select: { name: true, flag_url: true } },
            player_positions: {
              include: { positions: true },
            },
          },
        },
        clubs_transfers_from_club_idToclubs: {
          select: { id: true, name: true, logo_url: true },
        },
        clubs_transfers_to_club_idToclubs: {
          select: { id: true, name: true, logo_url: true },
        },
        seasons: {
          select: { id: true, season_number: true },
        },
      },
      orderBy: [
        { transfer_date: 'desc' },
        { id: 'desc' },
      ],
    });

    // Older paid transfers recorded the matchday in their accounting entries.
    const legacyIds = transfers.filter(tr => tr.season_day == null).map(tr => tr.id);
    const legacyTransactions = legacyIds.length > 0 ? await this.prisma.financial_transactions.findMany({
      where: { club_id: clubId, reference_type: 'transfers', category: 'TRANSFER_FEE', reference_id: { in: legacyIds } },
      select: { reference_id: true, season_id: true, season_day: true },
    }) : [];
    const legacyDays = new Map(legacyTransactions.map(entry => [`${entry.reference_id}:${entry.season_id}`, entry.season_day]));

    const formatTransfer = (tr: typeof transfers[0], isArrival: boolean) => {
      const p = tr.players;
      const primaryPos = p.player_positions.find((pos) => pos.is_preferred) || p.player_positions[0];
      const otherClub = isArrival
        ? tr.clubs_transfers_from_club_idToclubs
        : tr.clubs_transfers_to_club_idToclubs;

      return {
        id: tr.id.toString(),
        transfer_type: tr.transfer_type,
        is_loan: tr.is_loan,
        transfer_fee: Number(tr.transfer_fee) || 0,
        currency_type: tr.currency_type,
        transfer_date: tr.transfer_date,
        season_number: tr.seasons?.season_number || 1,
        season_day: tr.season_day ?? legacyDays.get(`${tr.id}:${tr.season_id}`) ?? null,
        player: {
          id: p.id.toString(),
          name: `${p.first_name} ${p.last_name}`.trim(),
          age: p.age,
          ovr: p.ovr || p.potential || 55,
          photo_url: p.photo_url,
          position: primaryPos?.positions?.code || 'CM',
          nationalityFlag: p.countries_players_nationality_idTocountries?.flag_url,
        },
        other_club: {
          id: otherClub?.id.toString(),
          name: otherClub?.name || 'Tự do',
          logo_url: otherClub?.logo_url,
        },
      };
    };

    const arrivals: any[] = [];
    const departures: any[] = [];

    for (const tr of transfers) {
      if (tr.to_club_id === clubId) {
        arrivals.push(formatTransfer(tr, true));
      } else {
        departures.push(formatTransfer(tr, false));
      }
    }

    return {
      arrivals,
      departures,
      totalTransfers: transfers.length,
      totalSpend: arrivals.reduce((sum, a) => sum + (a.is_loan ? 0 : a.transfer_fee), 0),
      totalIncome: departures.reduce((sum, d) => sum + (d.is_loan ? 0 : d.transfer_fee), 0),
    };
  }

  /**
   * 4. TAB SEASON HISTORY: Danh hiệu trên đầu, thành tích các mùa giải phía dưới
   */
  async getClubSeasonHistory(clubId: bigint) {
    // A. Danh hiệu
    const trophies = await this.getClubTrophies(clubId);

    // B. Thành tích qua các mùa giải từ stage_standings
    const standings = await this.prisma.stage_standings.findMany({
      where: {
        club_id: clubId,
        competition_stages: {
          stage_type: 'LEAGUE',
        },
      },
      include: {
        competition_stages: {
          include: {
            competition_seasons: {
              include: {
                competitions: true,
                seasons: true,
              },
            },
          },
        },
      },
      orderBy: [
        { id: 'desc' },
      ],
    });

    const seasons = standings.map((s) => {
      const cs = s.competition_stages?.competition_seasons;
      const c = cs?.competitions;
      const seasonNum = cs?.seasons?.season_number || Number(cs?.season_id) || 1;
      const pos = s.position;

      let achievement = 'MID_TABLE';
      let achievementLabel = `Hạng ${pos}`;
      if (pos === 1) {
        achievement = 'CHAMPION';
        achievementLabel = '🏆 Vô Địch';
      } else if (pos <= 3) {
        achievement = 'TOP_3';
        achievementLabel = '🥉 Top 3 (Thăng hạng)';
      } else if (pos >= 15) {
        achievement = 'RELEGATED';
        achievementLabel = '⬇️ Xuống hạng';
      }

      return {
        id: s.id.toString(),
        season_id: cs?.season_id?.toString() || '1',
        season_number: seasonNum,
        competition_id: c?.id?.toString() || '1',
        competition_name: c?.name || `League Tier ${c?.tier || 1}`,
        competition_type: c?.competition_type || 'DOMESTIC_LEAGUE',
        tier: c?.tier || 1,
        position: s.position,
        played: s.played,
        wins: s.wins,
        draws: s.draws,
        losses: s.losses,
        goals_for: s.goals_for,
        goals_against: s.goals_against,
        goal_difference: s.goal_difference,
        points: s.points,
        achievement,
        achievement_label: achievementLabel,
      };
    });

    return {
      trophies,
      seasons,
      totalTrophies: trophies.length,
      championshipsCount: trophies.filter((t) => t.title_type === 'CHAMPION').length,
    };
  }

  /**
   * 5. TAB STADIUM: Thông tin sân vận động & Cơ sở vật chất CLB từ CSDL
   */
  async getClubStadium(clubId: bigint) {
    const clubExists = await this.prisma.clubs.findUnique({ where: { id: clubId }, select: { id: true } });
    if (!clubExists) {
      throw new NotFoundException('Không tìm thấy câu lạc bộ');
    }

    const stadium = await this.prisma.stadiums.findFirst({
      where: { club_id: clubId },
      orderBy: { id: 'asc' },
    });
    const stadiumUpgrade = stadium ? await stadiumUpgradeDetails(this.prisma, stadium) : null;

    const recentMatchesCount = await this.prisma.matches.count({
      where: {
        home_club_id: clubId,
        status: { in: ['FINISHED', 'COMPLETED'] },
      },
    });

    const capacity = stadium?.capacity || 25000;
    const condition = Number(stadium?.condition) || 98.5;

    // Read-only fetch of club facilities (never mutate DB on GET to prevent duplicate facilities)
    const dbFacilities = await this.prisma.facilities.findMany({
      where: { club_id: clubId },
      include: {
        facility_types: true,
        facility_levels: true,
      },
      orderBy: { facility_type_id: 'asc' },
    });

    // Helper map icons & badge colors theo mã cơ sở vật chất
    const getFacilityMeta = (code: string) => {
      switch (code) {
        case 'TRAINING_GROUND':
          return { icon: '🏋️‍♂️', badgeColor: 'emerald', effect: '+15% Tốc độ tăng trưởng chỉ số OVR' };
        case 'YOUTH_ACADEMY':
          return { icon: '🌱', badgeColor: 'green', effect: 'Tăng cơ hội xuất hiện Thần đồng tiềm năng 85+' };
        case 'MEDICAL_CENTRE':
          return { icon: '🏥', badgeColor: 'rose', effect: '-30% Thời gian điều trị chấn thương & Giảm rủi ro' };
        case 'DATA_ANALYTICS':
          return { icon: '📊', badgeColor: 'blue', effect: 'Mở khóa dữ liệu trinh sát và phân tích chiến thuật đối thủ' };
        case 'COMMERCIAL_OFFICE':
          return { icon: '🏢', badgeColor: 'amber', effect: '+25% Doanh thu bán vé, áo đấu & Hợp đồng tài trợ' };
        default:
          return { icon: '🏛️', badgeColor: 'slate', effect: 'Nâng cao chất lượng cơ sở hạ tầng CLB' };
      }
    };

    const upgradeDetails = await facilityUpgradeDetails(this.prisma, dbFacilities);
    const formattedFacilities = await Promise.all(
      dbFacilities.map(async (f) => {
        const currentLevel = f.facility_levels?.level || 1;
        const meta = getFacilityMeta(f.facility_types?.code || '');

        const upgrade = upgradeDetails.get(f.id);

        return {
          id: f.id.toString(),
          type_id: f.facility_type_id.toString(),
          code: f.facility_types?.code || 'FACILITY',
          name: f.facility_types?.name || 'Cơ sở hạ tầng',
          description: f.facility_types?.description || '',
          level: currentLevel,
          ...upgrade,
          level_name: f.facility_levels?.name || `Cấp ${currentLevel}`,
          cost: Number(f.facility_levels?.cost || 0),
          next_cost: upgrade.upgrade_cost,
          next_upgrade_days: upgrade.upgrade_cost != null ? FACILITY_UPGRADE_DAYS : null,
          status: f.status || 'OPERATIONAL',
          icon: meta.icon,
          badgeColor: meta.badgeColor,
          effect: meta.effect,
        };
      }),
    );

    return {
      id: stadium?.id ? stadium.id.toString() : '1',
      club_id: clubId.toString(),
      name: stadium?.name || 'Sân Vận Động Trung Tâm',
      ...stadiumUpgrade,
      capacity,
      condition,
      image_url: stadium?.image_url || 'https://images.unsplash.com/photo-1522778119026-d647f0596c20?auto=format&fit=crop&w=1200&q=80',
      pitch_type: 'Mặt cỏ tự nhiên lai ghép (Hybrid Grass)',
      lighting_system: 'Hệ thống đèn LED 2500 Lux chuẩn FIFA',
      stands: [
        { name: 'Khán đài A (Main Stand)', capacity: Math.round(capacity * 0.4), vipSeats: 1500, covered: true },
        { name: 'Khán đài B (Opposite Stand)', capacity: Math.round(capacity * 0.3), vipSeats: 200, covered: true },
        { name: 'Khán đài C (North Goal End)', capacity: Math.round(capacity * 0.15), vipSeats: 0, covered: false },
        { name: 'Khán đài D (South Goal End)', capacity: Math.round(capacity * 0.15), vipSeats: 0, covered: false },
      ],
      avgAttendanceThisSeason: Math.round(capacity * 0.82),
      totalMatchesHosted: recentMatchesCount,
      facilities: formattedFacilities,
    };
  }

}
