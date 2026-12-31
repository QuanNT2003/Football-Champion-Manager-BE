import { Prisma } from '@prisma/client';
import { paySeasonPrize, purgePreviousSeasonFinances } from '../finances/season-finances';
import { competitionPlayerStatistics } from './competition-player-statistics';
import { consolidatePlayerStatistics } from '../players/player-statistics';
import { isFinishedMatch, singleMatchWinner, twoLegWinner } from '../matches/match-result.rules';
import {
  CUP_KICKOFF_SLOTS, LEAGUE_KICKOFF_SLOTS, YOUTH_KICKOFF_SLOTS,
  getMatchScheduleFromLocalSlot, formatKickoffTime,
} from '@/common/match-schedule';
import { isStrictFinalRoundOrStage, SeasonTrophiesService } from './season-trophies.service';
import { ReputationService } from './reputation.service';
import { AiClubMaintenanceService } from './ai-club-maintenance.service';
import { AiStaffLifecycleService } from './ai-staff-lifecycle.service';
import { AiPlayerRecruitmentService } from './ai-player-recruitment.service';
import { RetirementService } from './retirement.service';
import {
  buildCompetitionHistorySummary,
  buildStandingsQualificationRules,
  CompetitionSeasonHistoryItem,
  ContinentalSlotsInfo,
  selectDefaultRoundNo,
} from './competition-standings-rules';
import {
  buildCompetitionPrizeRules,
  CompetitionPrizeRowKey,
  DbCompetitionPrizeLike,
  DbCountryPrizeModifierLike,
  loadCompetitionPrizeRulesFromDb,
  resolvePrizeAmountForRank,
  resolvePrizeAmountForStage,
} from './competition-prize-rules';
import { AcademyService } from '../academy/academy.service';
import { BadRequestException, ConflictException, Injectable, NotFoundException, OnModuleInit, Optional, Logger } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { GenerateFixturesDto } from './dto/generate-fixtures.dto';
import { InitializeSeasonDto } from './dto/initialize-season.dto';
import { ProcessSeasonTransitionDto } from './dto/process-season-transition.dto';
import { ContinentalCoefficientService } from './continental-coefficient.service';
import { parseOptionalPositiveBigInt, parsePositiveBigInt } from '@/common/pipes/parse-bigint.pipe';

@Injectable()
export class CompetitionsService implements OnModuleInit {
  private readonly logger = new Logger(CompetitionsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly continentalCoefficientService: ContinentalCoefficientService,
    private readonly seasonTrophiesService: SeasonTrophiesService,
    private readonly academyService: AcademyService,
    @Optional() private readonly aiClubMaintenanceService?: AiClubMaintenanceService,
    @Optional() private readonly aiStaffLifecycleService?: AiStaffLifecycleService,
    @Optional() private readonly aiPlayerRecruitmentService?: AiPlayerRecruitmentService,
    @Optional() private readonly retirementService?: RetirementService,
    @Optional() private readonly reputationService?: ReputationService,
  ) {}

  private getReputationService(): ReputationService {
    return this.reputationService ?? new ReputationService(this.prisma);
  }

  private getRetirementService(): RetirementService {
    return this.retirementService ?? new RetirementService(this.prisma);
  }

  private getAiClubMaintenanceService(): AiClubMaintenanceService {
    return this.aiClubMaintenanceService ?? new AiClubMaintenanceService(this.prisma, this.getRetirementService());
  }

  private getAiStaffLifecycleService(): AiStaffLifecycleService {
    return this.aiStaffLifecycleService ?? new AiStaffLifecycleService(this.prisma);
  }

  private getAiPlayerRecruitmentService(): AiPlayerRecruitmentService {
    return this.aiPlayerRecruitmentService ?? new AiPlayerRecruitmentService(this.prisma);
  }

  async onModuleInit() {
    try {
      const activeSeason = await this.prisma.seasons.findFirst({
        where: { status: 'ACTIVE' },
        orderBy: { season_number: 'desc' },
      });
      if (activeSeason) {
        await this.ensurePlayerStatisticsForSeason(activeSeason.id);
      }
    } catch (err) {
      this.logger.warn('[CompetitionsService.onModuleInit] Lỗi khởi tạo player_statistics:', err);
    }
  }


  private readonly leagueLocalKickoffSlots = LEAGUE_KICKOFF_SLOTS;
  private readonly cupLocalKickoffSlots = CUP_KICKOFF_SLOTS;
  private readonly youthLocalKickoffSlots = YOUTH_KICKOFF_SLOTS;
  // 34 match days: First half Day 3-19 (17 days), Mid-season break Day 20-21, Second half Day 22-38 (17 days)
  // 30 match days (Season 36 days): First half Day 3-17 (15 days), Mid-season break Day 18-19, Second half Day 20-34 (15 days)
  private readonly leagueSeasonDays = [
    3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17,
    20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34,
  ];
  private readonly cupBusySeasonDays = new Set([3, 5, 6, 7, 11, 17, 23, 29, 35]);

  async getCountries(search?: string) {
    const where: any = {};
    if (search && search.trim()) {
      where.name = { contains: search.trim() };
    }
    const countries = await this.prisma.countries.findMany({
      where,
      include: {
        confederations_countries_confederation_idToconfederations: {
          select: { code: true, name: true },
        },
      },
      orderBy: { name: 'asc' },
    });

    return countries.map((c) => ({
      id: c.id.toString(),
      name: c.name,
      code: c.code,
      flag_url: c.flag_url,
      confederation: c.confederations_countries_confederation_idToconfederations
        ? {
            code: c.confederations_countries_confederation_idToconfederations.code,
            name: c.confederations_countries_confederation_idToconfederations.name,
          }
        : null,
    }));
  }

    async getCompetitions(countryId?: string, tier?: number) {
    const where: any = {};
    if (tier) where.tier = Number(tier);

    let country: any = null;
    let confed: any = null;

    if (countryId) {
      country = await this.prisma.countries.findUnique({
        where: { id: BigInt(countryId) },
      });
      if (country?.confederation_id) {
        confed = await this.prisma.confederations.findUnique({
          where: { id: country.confederation_id },
        });
      }
    }

    const domesticCompSeasons = country
      ? await this.prisma.competition_seasons.findMany({
          where: { country_id: country.id },
          orderBy: { id: 'desc' },
          select: { competition_id: true, name: true },
        })
      : [];

    const continentalCompSeasons = confed
      ? await this.prisma.competition_seasons.findMany({
          where: { confederation_id: confed.id },
          orderBy: { id: 'desc' },
          select: { competition_id: true, name: true },
        })
      : [];

    const compSeasonNameMap = new Map<string, string>();
    for (const cs of continentalCompSeasons) {
      if (!compSeasonNameMap.has(cs.competition_id.toString())) {
        compSeasonNameMap.set(cs.competition_id.toString(), cs.name);
      }
    }
    for (const cs of domesticCompSeasons) {
      compSeasonNameMap.set(cs.competition_id.toString(), cs.name);
    }

    const comps = await this.prisma.competitions.findMany({
      where,
      orderBy: [{ id: 'asc' }],
    });

    return comps.map((comp) => {
      const isDomestic = comp.scope === 'DOMESTIC';
      const isContinental = comp.scope === 'CONTINENTAL' || comp.scope === 'REGIONAL';
      const isInternational = comp.scope === 'INTERNATIONAL';

      const dbSavedName = compSeasonNameMap.get(comp.id.toString()) || comp.name;
      const displayName = dbSavedName;
      const groupLabel = isDomestic
        ? (country ? country.name : 'Domestic')
        : isContinental
        ? (confed ? confed.name : 'Continental')
        : 'International';
      const regionName = country?.name || confed?.name || 'Global';

      let formatType: 'LEAGUE' | 'KNOCKOUT' | 'GROUP_KNOCKOUT' = 'LEAGUE';
      let formatLabel = 'Round-Robin';
      if (comp.competition_type === 'DOMESTIC_LEAGUE') {
        formatType = 'LEAGUE';
        formatLabel = 'Round-Robin (League)';
      } else if (
        comp.competition_type === 'DOMESTIC_CUP' ||
        comp.competition_type === 'DOMESTIC_SUPER_CUP' ||
        comp.competition_type?.endsWith('_CUP')
      ) {
        formatType = 'KNOCKOUT';
        formatLabel = comp.competition_type === 'DOMESTIC_SUPER_CUP'
          ? 'Super Cup (Single Match)'
          : 'Single Elimination (Knockout)';
      } else if (
        comp.competition_type === 'DOMESTIC_YOUTH_CUP' ||
        comp.competition_type === 'INVITATIONAL_YOUTH_CUP' ||
        comp.competition_type?.startsWith('CONTINENTAL_CLUB') ||
        comp.competition_type?.startsWith('WORLD') ||
        comp.competition_type?.startsWith('CONTINENTAL_NATIONAL')
      ) {
        formatType = 'GROUP_KNOCKOUT';
        formatLabel = comp.competition_type === 'DOMESTIC_YOUTH_CUP'
          ? 'Youth Cup (Group Stage & Knockout)'
          : 'Group Stage & Knockout';
      }

      return {
        id: comp.id.toString(),
        code: comp.code,
        name: dbSavedName,
        displayName,
        groupLabel,
        regionName,
        scope: comp.scope,
        tier: comp.tier,
        competition_type: comp.competition_type,
        format_type: comp.format_type,
        formatType,
        formatLabel,
        total_teams: comp.total_teams,
        country_id: country ? country.id.toString() : null,
        confederation_id: confed ? confed.id.toString() : null,
        country: country
          ? {
              id: country.id.toString(),
              name: country.name,
              code: country.code,
              flag_url: country.flag_url,
            }
          : null,
        confederation: confed
          ? {
              id: confed.id.toString(),
              name: confed.name,
              code: confed.code,
            }
          : null,
      };
    });
  }

  /**
   * Lấy cấu trúc Menu phân cấp cho Navbar / LeftDock / Dropdown:
   * 1. Quốc nội: League (kèm 4 tiers), Cúp QG, Siêu Cúp, Cúp Trẻ
   * 2. Châu Lục CLB: C1, C2, C3 của confederation
   * 3. Quốc Tế: World Cup, Cúp ĐTQG Châu Lục
   */
  async getCompetitionsMenu(countryId?: string) {
    let effectiveCountryId = countryId ? BigInt(countryId) : null;
    let country: any = null;
    if (effectiveCountryId) {
      country = await this.prisma.countries.findUnique({
        where: { id: effectiveCountryId },
      });
    }
    if (!country) {
      country = await this.prisma.countries.findFirst({
        orderBy: { id: 'asc' },
      });
      if (country) effectiveCountryId = country.id;
    }

    let confed: any = null;
    if (country?.confederation_id) {
      confed = await this.prisma.confederations.findUnique({
        where: { id: country.confederation_id },
      });
    }

    // 1. Domestic seasons: lọc chính xác theo country_id
    const domesticCompSeasons = effectiveCountryId
      ? await this.prisma.competition_seasons.findMany({
          where: { country_id: effectiveCountryId },
          orderBy: { id: 'desc' },
          select: { competition_id: true, name: true },
        })
      : [];

    // 2. Continental seasons: lọc theo confederation_id
    const continentalCompSeasons = confed
      ? await this.prisma.competition_seasons.findMany({
          where: { confederation_id: confed.id },
          orderBy: { id: 'desc' },
          select: { competition_id: true, name: true },
        })
      : [];

    const csMap = new Map<string, string>();
    for (const cs of continentalCompSeasons) {
      if (!csMap.has(cs.competition_id.toString())) {
        csMap.set(cs.competition_id.toString(), cs.name);
      }
    }
    // Ghi đè domestic lên trên để ưu tiên tuyệt đối giải quốc nội của đúng nước đó
    for (const cs of domesticCompSeasons) {
      csMap.set(cs.competition_id.toString(), cs.name);
    }

    const allComps = await this.prisma.competitions.findMany({
      orderBy: { id: 'asc' },
    });

    // 1. Domestic League Tiers (1..4)
    const leagueTiers = allComps
      .filter((c) => c.scope === 'DOMESTIC' && c.competition_type === 'DOMESTIC_LEAGUE' && c.tier && c.tier > 0)
      .map((c) => ({
        id: c.id.toString(),
        tier: c.tier,
        name: csMap.get(c.id.toString()) || c.name,
        code: c.code,
      }));

    // Cúp Quốc Gia, Siêu Cúp, Cúp Trẻ U21
    const natCup = allComps.find((c) => c.competition_type === 'DOMESTIC_CUP');
    const superCup = allComps.find((c) => c.competition_type === 'DOMESTIC_SUPER_CUP');
    const youthCup = allComps.find((c) => c.competition_type === 'DOMESTIC_YOUTH_CUP');

    // 2. Continental Club Cups (C1, C2, C3)
    const continentalCups = allComps
      .filter((c) => c.competition_type?.startsWith('CONTINENTAL_CLUB'))
      .map((c) => ({
        id: c.id.toString(),
        name: csMap.get(c.id.toString()) || c.name,
        code: c.code,
        competition_type: c.competition_type,
        confederation_code: confed?.code || 'UEFA',
      }));

    // 3. International / National Teams (World Cup, ĐTQG)
    const internationalComps = allComps
      .filter((c) => c.scope === 'INTERNATIONAL' || c.competition_type === 'CONTINENTAL_NATIONAL')
      .map((c) => ({
        id: c.id.toString(),
        name: csMap.get(c.id.toString()) || c.name,
        code: c.code,
        competition_type: c.competition_type,
      }));

    return {
      country: country ? { id: country.id.toString(), name: country.name, code: country.code, flag_url: country.flag_url } : null,
      confederation: confed ? { id: confed.id.toString(), name: confed.name, code: confed.code } : null,
      domestic: {
        league: {
          currentCompId: leagueTiers[0]?.id || '1',
          name: leagueTiers[0]?.name?.replace(/\s+1$/, '') || `${country?.name || ''} League`,
          tiers: leagueTiers,
        },
        nationalCup: natCup ? { id: natCup.id.toString(), name: csMap.get(natCup.id.toString()) || natCup.name, type: natCup.competition_type } : null,
        superCup: superCup ? { id: superCup.id.toString(), name: csMap.get(superCup.id.toString()) || superCup.name, type: superCup.competition_type } : null,
        youthCup: youthCup ? { id: youthCup.id.toString(), name: csMap.get(youthCup.id.toString()) || youthCup.name, type: youthCup.competition_type } : null,
      },
      continental: continentalCups,
      international: internationalComps,
    };
  }

  async getCompetitionById(id: bigint) {
    const comp = await this.prisma.competitions.findUnique({
      where: { id },
      include: {
        countries: true,
        competition_seasons: {
          orderBy: { id: 'desc' },
          take: 1,
        },
      },
    });

    if (!comp) {
      throw new NotFoundException('Không tìm thấy giải đấu');
    }

    return comp;
  }

  async getStandings(competitionId: bigint, seasonId?: bigint, countryId?: string, groupId?: string) {
    const comp = await this.prisma.competitions.findUnique({
      where: { id: competitionId },
    });

    const isDomestic = comp?.scope === 'DOMESTIC';
    const isContinental = comp?.scope === 'CONTINENTAL' || comp?.scope === 'REGIONAL';

    // 1. Find active competition_season
    const whereCs: any = {
      competition_id: competitionId,
      ...(seasonId ? { season_id: seasonId } : {}),
    };
    if (isDomestic && countryId) {
      whereCs.country_id = BigInt(countryId);
    } else if (isContinental && countryId) {
      const country = await this.prisma.countries.findUnique({
        where: { id: BigInt(countryId) },
        select: { confederation_id: true },
      });
      if (country?.confederation_id) {
        whereCs.confederation_id = country.confederation_id;
      }
    }

    let compSeason = await this.prisma.competition_seasons.findFirst({
      where: whereCs,
      orderBy: { id: 'desc' },
      include: {
        competition_season_qualification_rules: {
          include: {
            competition_qualification_rules: true,
          },
        },
        competition_stages: {
          include: {
            stage_groups: {
              orderBy: { order_no: 'asc' },
              include: {
                stage_standings: {
                  include: {
                    clubs: {
                      select: { id: true, name: true, short_name: true, logo_url: true },
                    },
                  },
                  orderBy: [{ points: 'desc' }, { goal_difference: 'desc' }, { goals_for: 'desc' }],
                },
              },
            },
            stage_standings: {
              include: {
                clubs: {
                  select: { id: true, name: true, short_name: true, logo_url: true },
                },
              },
              orderBy: [{ points: 'desc' }, { goal_difference: 'desc' }, { goals_for: 'desc' }],
            },
          },
        },
      },
    });

    // If not found with country_id (for domestic), fallback to finding any matching season
    if (!compSeason && !seasonId && !isContinental) {
      compSeason = await this.prisma.competition_seasons.findFirst({
        where: { competition_id: competitionId },
        orderBy: { id: 'desc' },
        include: {
          competition_season_qualification_rules: {
            include: {
              competition_qualification_rules: true,
            },
          },
          competition_stages: {
            include: {
              stage_groups: {
                orderBy: { order_no: 'asc' },
                include: {
                  stage_standings: {
                    include: {
                      clubs: {
                        select: { id: true, name: true, short_name: true, logo_url: true },
                      },
                    },
                    orderBy: [{ points: 'desc' }, { goal_difference: 'desc' }, { goals_for: 'desc' }],
                  },
                },
              },
              stage_standings: {
                include: {
                  clubs: {
                    select: { id: true, name: true, short_name: true, logo_url: true },
                  },
                },
                orderBy: [{ points: 'desc' }, { goal_difference: 'desc' }, { goals_for: 'desc' }],
              },
            },
          },
        },
      });
    }

    const stage = compSeason?.competition_stages?.[0];
    const standings = stage?.stage_standings || [];

    let formatType: 'LEAGUE' | 'KNOCKOUT' | 'GROUP_KNOCKOUT' = 'LEAGUE';
    let formatLabel = 'Round-Robin';
    if (comp?.competition_type === 'DOMESTIC_LEAGUE') {
      formatType = 'LEAGUE';
      formatLabel = 'Round-Robin (League)';
    } else if (
      comp?.competition_type === 'DOMESTIC_CUP' ||
      comp?.competition_type === 'DOMESTIC_SUPER_CUP' ||
      comp?.competition_type?.endsWith('_CUP')
    ) {
      formatType = 'KNOCKOUT';
      formatLabel = comp?.competition_type === 'DOMESTIC_SUPER_CUP'
        ? 'Super Cup (Single Match)'
        : 'Single Elimination (Knockout)';
    } else if (
      comp?.competition_type === 'DOMESTIC_YOUTH_CUP' ||
      comp?.competition_type === 'INVITATIONAL_YOUTH_CUP' ||
      comp?.competition_type?.startsWith('CONTINENTAL_CLUB') ||
      comp?.competition_type?.startsWith('WORLD') ||
      comp?.competition_type?.startsWith('CONTINENTAL_NATIONAL')
    ) {
      formatType = 'GROUP_KNOCKOUT';
      formatLabel = comp?.competition_type === 'DOMESTIC_YOUTH_CUP'
        ? 'Youth Cup (Group Stage & Knockout)'
        : 'Group Stage & Knockout';
    }

    // Extract groups if competition has multiple groups (e.g. Continental Cup Group Stage: Group A to H)
    const rawGroups = stage?.stage_groups || [];
    const groups = rawGroups
      .map((g) => ({
        id: g.id.toString(),
        name: g.name,
        orderNo: g.order_no,
        standings: (g.stage_standings || []).map((s, idx) => ({
          id: s.id.toString(),
          position: idx + 1,
          club: s.clubs
            ? {
                id: s.clubs.id.toString(),
                name: s.clubs.name,
                short_name: s.clubs.short_name,
                logo_url: s.clubs.logo_url,
              }
            : null,
          played: s.played,
          wins: s.wins,
          draws: s.draws,
          losses: s.losses,
          goals_for: s.goals_for,
          goals_against: s.goals_against,
          goal_difference: s.goal_difference,
          points: s.points,
        })),
      }))
      .filter((g) => g.standings.length > 0);

    // Resolve dynamic qualification / promotion / relegation rules for this competition & country
    const effectiveCountryId = compSeason?.country_id ?? (countryId ? BigInt(countryId) : null);
    let continentalSlots: ContinentalSlotsInfo | null = null;
    if (isDomestic && comp?.tier === 1 && effectiveCountryId) {
      try {
        continentalSlots = await this.getContinentalSlotsByCountry(effectiveCountryId);
      } catch {
        continentalSlots = null;
      }
    }
    const dbRules = ((compSeason as any)?.competition_season_qualification_rules || [])
      .map((item: any) => item.competition_qualification_rules)
      .filter(Boolean);

    const activeGroup = groupId ? groups.find((g) => g.id === groupId) : groups[0];
    const teamCountForRules =
      activeGroup?.standings?.length ||
      standings.length ||
      comp?.total_teams ||
      16;

    const qualificationRules = buildStandingsQualificationRules({
      competitionType: comp?.competition_type,
      formatType,
      tier: comp?.tier ?? null,
      teamCount: teamCountForRules,
      continentalSlots,
      dbRules,
    });

    const qualificationMeta = {
      tier: comp?.tier ?? null,
      teamCount: teamCountForRules,
      countryRank: continentalSlots?.rank ?? null,
      confedCode: continentalSlots?.confedCode ?? null,
      slots: continentalSlots
        ? { c1: continentalSlots.c1, c2: continentalSlots.c2, c3: continentalSlots.c3 }
        : null,
    };

    if (standings.length > 0 || groups.length > 0) {
      return {
        competitionId: competitionId.toString(),
        seasonId: compSeason?.season_id?.toString() ?? null,
        stageName: stage?.name || 'Group Stage',
        formatType,
        formatLabel,
        qualificationRules,
        qualificationMeta,
        groups: groups.length > 0 ? groups : undefined,
        standings: standings.map((s, idx) => ({
          id: s.id.toString(),
          position: idx + 1,
          club: s.clubs
            ? {
                id: s.clubs.id.toString(),
                name: s.clubs.name,
                short_name: s.clubs.short_name,
                logo_url: s.clubs.logo_url,
              }
            : null,
          played: s.played,
          wins: s.wins,
          draws: s.draws,
          losses: s.losses,
          goals_for: s.goals_for,
          goals_against: s.goals_against,
          goal_difference: s.goal_difference,
          points: s.points,
        })),
      };
    }

    // Nếu giải đấu không tổ chức hoặc chưa có dữ liệu bảng điểm trong mùa này:
    return {
      competitionId: competitionId.toString(),
      seasonId: compSeason?.season_id?.toString() ?? null,
      stageName: stage?.name || 'Upcoming',
      formatType,
      formatLabel,
      qualificationRules,
      qualificationMeta,
      groups: undefined,
      standings: [],
    };
  }

  /**
   * Lấy lịch thi đấu theo vòng (mặc định trả về vòng hiện tại dựa theo server_timeline / vòng chưa đá gần nhất).
   */
  async getCompetitionFixtures(
    competitionId: bigint,
    options?: { seasonId?: bigint; countryId?: string; groupId?: string; roundNo?: number },
  ) {
    const comp = await this.prisma.competitions.findUnique({ where: { id: competitionId } });
    const isDomestic = comp?.scope === 'DOMESTIC';
    const isContinental = comp?.scope === 'CONTINENTAL' || comp?.scope === 'REGIONAL';

    const whereCs: any = {
      competition_id: competitionId,
      ...(options?.seasonId ? { season_id: options.seasonId } : {}),
    };
    if (isDomestic && options?.countryId) {
      whereCs.country_id = BigInt(options.countryId);
    } else if (isContinental && options?.countryId) {
      const country = await this.prisma.countries.findUnique({
        where: { id: BigInt(options.countryId) },
        select: { confederation_id: true },
      });
      if (country?.confederation_id) {
        whereCs.confederation_id = country.confederation_id;
      }
    }

    let compSeason = await this.prisma.competition_seasons.findFirst({
      where: whereCs,
      orderBy: { id: 'desc' },
      include: {
        seasons: { select: { id: true, world_id: true, season_number: true, name: true } },
        competition_stages: {
          orderBy: { order_no: 'asc' },
          include: {
            stage_rounds: { orderBy: [{ round_season_day: 'asc' }, { round_no: 'asc' }] },
          },
        },
      },
    });
    if (!compSeason && !options?.seasonId && !isContinental) {
      compSeason = await this.prisma.competition_seasons.findFirst({
        where: { competition_id: competitionId },
        orderBy: { id: 'desc' },
        include: {
          seasons: { select: { id: true, world_id: true, season_number: true, name: true } },
          competition_stages: {
            orderBy: { order_no: 'asc' },
            include: {
              stage_rounds: { orderBy: [{ round_season_day: 'asc' }, { round_no: 'asc' }] },
            },
          },
        },
      });
    }

    if (!compSeason) {
      return {
        competitionId: competitionId.toString(),
        seasonId: null,
        seasonNumber: null,
        currentSeasonDay: null,
        currentRoundNo: null,
        selectedRoundNo: null,
        rounds: [],
        matches: [],
      };
    }

    const timeline =
      typeof this.prisma.server_timeline?.findUnique === 'function' && compSeason.seasons?.world_id
        ? await this.prisma.server_timeline.findUnique({
            where: { world_id: compSeason.seasons.world_id },
            select: { season_day: true },
          })
        : null;
    const currentSeasonDay = timeline?.season_day ?? null;

    const matchBaseWhere: any = {
      competition_season_id: compSeason.id,
      ...(options?.groupId ? { group_id: BigInt(options.groupId) } : {}),
    };

    // Load lightweight match round/status index to compute accurate round list & counts
    const matchIndex = await this.prisma.matches.findMany({
      where: matchBaseWhere,
      select: {
        id: true,
        round_id: true,
        season_day: true,
        status: true,
        stage_rounds: { select: { id: true, round_no: true, name: true, round_season_day: true } },
        competition_stages: { select: { name: true, stage_type: true, order_no: true } },
      },
      orderBy: [{ season_day: 'asc' }, { id: 'asc' }],
    });

    // Build sequential round list (unique by stage+round_no or round_id, ordered chronologically)
    const roundMap = new Map<
      string,
      {
        key: string;
        id: string;
        roundIds: bigint[];
        roundNo: number;
        rawRoundNo: number;
        name: string;
        seasonDay: number;
        stageName: string;
        stageType: string;
        stageOrder: number;
        matchCount: number;
        finishedCount: number;
      }
    >();

    for (const m of matchIndex) {
      const stageOrder = m.competition_stages?.order_no ?? 1;
      const stageName = m.competition_stages?.name || 'Regular Season';
      const stageType = m.competition_stages?.stage_type || 'LEAGUE';
      const rawRoundNo = m.stage_rounds?.round_no ?? 1;
      const roundName = m.stage_rounds?.name || `Round ${rawRoundNo}`;
      const seasonDay = m.stage_rounds?.round_season_day ?? m.season_day ?? 1;
      const key = `${stageOrder}:${rawRoundNo}:${roundName}`;

      let entry = roundMap.get(key);
      if (!entry) {
        entry = {
          key,
          id: m.stage_rounds?.id?.toString() || key,
          roundIds: [],
          roundNo: rawRoundNo,
          rawRoundNo,
          name: roundName,
          seasonDay,
          stageName,
          stageType,
          stageOrder,
          matchCount: 0,
          finishedCount: 0,
        };
        roundMap.set(key, entry);
      }
      if (m.round_id && !entry.roundIds.includes(m.round_id)) {
        entry.roundIds.push(m.round_id);
      }
      entry.matchCount++;
      if (isFinishedMatch(m as any)) {
        entry.finishedCount++;
      }
    }

    const sortedRounds = Array.from(roundMap.values()).sort(
      (a, b) => a.stageOrder - b.stageOrder || a.seasonDay - b.seasonDay || a.rawRoundNo - b.rawRoundNo,
    );
    // Assign unique sequential display/query round numbers (1..N) across multi-stage cups
    const hasDuplicateRawNo = new Set(sortedRounds.map((r) => r.rawRoundNo)).size !== sortedRounds.length;
    sortedRounds.forEach((r, idx) => {
      if (hasDuplicateRawNo) r.roundNo = idx + 1;
    });

    const currentRoundNo = selectDefaultRoundNo(sortedRounds, currentSeasonDay);
    const requestedRound =
      options?.roundNo != null && sortedRounds.some((r) => r.roundNo === options.roundNo)
        ? options.roundNo
        : currentRoundNo;
    const selectedRoundEntry = sortedRounds.find((r) => r.roundNo === requestedRound) || null;

    let roundMatches: any[] = [];
    if (selectedRoundEntry) {
      const roundMatchWhere: any = {
        ...matchBaseWhere,
        ...(selectedRoundEntry.roundIds.length > 0
          ? { round_id: { in: selectedRoundEntry.roundIds } }
          : { season_day: selectedRoundEntry.seasonDay }),
      };

      const rows = await this.prisma.matches.findMany({
        where: roundMatchWhere,
        include: {
          clubs_matches_home_club_idToclubs: {
            select: { id: true, name: true, short_name: true, logo_url: true },
          },
          clubs_matches_away_club_idToclubs: {
            select: { id: true, name: true, short_name: true, logo_url: true },
          },
          stadiums: { select: { id: true, name: true } },
          stage_groups: { select: { id: true, name: true } },
          stage_rounds: { select: { round_no: true, name: true } },
          competition_stages: { select: { name: true } },
        },
        orderBy: [{ match_date: 'asc' }, { kickoff_time: 'asc' }, { id: 'asc' }],
      });

      roundMatches = rows.map((m) => ({
        id: m.id.toString(),
        seasonDay: m.season_day,
        matchDate: m.match_date instanceof Date ? m.match_date.toISOString().slice(0, 10) : String(m.match_date || ''),
        kickoffTime: m.kickoff_time instanceof Date ? formatKickoffTime(m.kickoff_time) : String(m.kickoff_time || '20:00:00'),
        status: m.status,
        roundNo: selectedRoundEntry.roundNo,
        roundName: m.stage_rounds?.name || selectedRoundEntry.name,
        stageName: m.competition_stages?.name || selectedRoundEntry.stageName,
        groupId: m.group_id?.toString() ?? null,
        groupName: m.stage_groups?.name ?? null,
        homeScore: m.home_score,
        awayScore: m.away_score,
        homePenaltyScore: m.home_penalty_score,
        awayPenaltyScore: m.away_penalty_score,
        resultType: m.result_type,
        homeClub: m.clubs_matches_home_club_idToclubs
          ? {
              id: m.clubs_matches_home_club_idToclubs.id.toString(),
              name: m.clubs_matches_home_club_idToclubs.name,
              short_name: m.clubs_matches_home_club_idToclubs.short_name,
              logo_url: m.clubs_matches_home_club_idToclubs.logo_url,
            }
          : null,
        awayClub: m.clubs_matches_away_club_idToclubs
          ? {
              id: m.clubs_matches_away_club_idToclubs.id.toString(),
              name: m.clubs_matches_away_club_idToclubs.name,
              short_name: m.clubs_matches_away_club_idToclubs.short_name,
              logo_url: m.clubs_matches_away_club_idToclubs.logo_url,
            }
          : null,
        stadium: m.stadiums
          ? { id: m.stadiums.id.toString(), name: m.stadiums.name }
          : null,
      }));
    }

    return {
      competitionId: competitionId.toString(),
      seasonId: compSeason.season_id.toString(),
      seasonNumber: compSeason.seasons?.season_number ?? null,
      currentSeasonDay,
      currentRoundNo,
      selectedRoundNo: requestedRound,
      rounds: sortedRounds.map((r) => ({
        id: r.id,
        roundNo: r.roundNo,
        name: r.name,
        seasonDay: r.seasonDay,
        stageName: r.stageName,
        stageType: r.stageType,
        matchCount: r.matchCount,
        finishedCount: r.finishedCount,
      })),
      matches: roundMatches,
    };
  }

  /**
   * Lấy lịch sử các nhà vô địch của giải đấu qua từng mùa giải.
   * Kết hợp `club_trophies` (đã trao cúp) và `competition_seasons` đã hoàn tất (standings/chung kết)
   * để đảm bảo đầy đủ cho cả 112 quốc gia, các bảng Tier 2..4 và Cúp Châu Lục.
   */
  async getCompetitionHistory(competitionId: bigint, countryId?: string) {
    const comp = await this.prisma.competitions.findUnique({ where: { id: competitionId } });
    if (!comp) {
      return {
        competitionId: competitionId.toString(),
        competitionName: '',
        seasons: [],
        mostTitles: [],
      };
    }

    const isDomestic = comp.scope === 'DOMESTIC';
    const isContinental = comp.scope === 'CONTINENTAL' || comp.scope === 'REGIONAL';
    let confederationId: bigint | null = null;

    if (isContinental && countryId) {
      const country = await this.prisma.countries.findUnique({
        where: { id: BigInt(countryId) },
        select: { confederation_id: true },
      });
      confederationId = country?.confederation_id ?? null;
    }

    const seasonMap = new Map<string, CompetitionSeasonHistoryItem>();

    // 1. Primary source: club_trophies filtered by competition + country/confederation scope
    if (typeof this.prisma.club_trophies?.findMany === 'function') {
      const trophyWhere: any = {
        competition_id: competitionId,
        title_type: { in: ['CHAMPION', 'RUNNER_UP', 'THIRD_PLACE'] },
      };
      if (isDomestic && countryId) {
        trophyWhere.clubs = { country_id: BigInt(countryId) };
      } else if (isContinental && confederationId) {
        trophyWhere.clubs = { countries: { confederation_id: confederationId } };
      }

      const trophies = await this.prisma.club_trophies.findMany({
        where: trophyWhere,
        include: {
          clubs: { select: { id: true, name: true, short_name: true, logo_url: true } },
          seasons: { select: { id: true, name: true, season_number: true } },
        },
        orderBy: [{ season_number: 'desc' }, { rank_position: 'asc' }],
      });

      for (const tr of trophies) {
        const groupKey = (tr as any).group_id ? (tr as any).group_id.toString() : 'MAIN';
        const key = `${tr.season_id.toString()}:${groupKey}`;
        let entry = seasonMap.get(key);
        if (!entry) {
          entry = {
            seasonId: tr.season_id.toString(),
            seasonNumber: tr.seasons?.season_number ?? tr.season_number,
            seasonName: tr.seasons?.name || `Season ${tr.season_number}`,
            groupName: null,
            achievedAt: tr.achieved_at ? tr.achieved_at.toISOString() : null,
            champion: null,
            runnerUp: null,
            thirdPlace: null,
            finalScore: null,
          };
          seasonMap.set(key, entry);
        }
        const clubBrief = tr.clubs
          ? {
              id: tr.clubs.id.toString(),
              name: tr.clubs.name,
              short_name: tr.clubs.short_name,
              logo_url: tr.clubs.logo_url,
            }
          : null;
        if (tr.title_type === 'CHAMPION') entry.champion = clubBrief;
        else if (tr.title_type === 'RUNNER_UP') entry.runnerUp = clubBrief;
        else if (tr.title_type === 'THIRD_PLACE') entry.thirdPlace = clubBrief;
      }
    }

    // 2. Supplement from completed competition_seasons (covers multi-country/multi-group leagues & completed cups)
    const csWhere: any = {
      competition_id: competitionId,
      OR: [
        { is_trophies_awarded: true },
        { status: 'COMPLETED' },
        { seasons: { status: 'COMPLETED' } },
      ],
    };
    if (isDomestic && countryId) {
      csWhere.country_id = BigInt(countryId);
    } else if (isContinental && confederationId) {
      csWhere.confederation_id = confederationId;
    }

    const completedSeasons = await this.prisma.competition_seasons.findMany({
      where: csWhere,
      include: {
        seasons: { select: { id: true, name: true, season_number: true, end_date: true } },
        competition_stages: {
          orderBy: { order_no: 'asc' },
          include: {
            stage_groups: {
              orderBy: { order_no: 'asc' },
              include: {
                stage_standings: {
                  include: { clubs: { select: { id: true, name: true, short_name: true, logo_url: true } } },
                  orderBy: [{ points: 'desc' }, { goal_difference: 'desc' }, { goals_for: 'desc' }],
                  take: 3,
                },
              },
            },
            stage_standings: {
              include: { clubs: { select: { id: true, name: true, short_name: true, logo_url: true } } },
              orderBy: [{ points: 'desc' }, { goal_difference: 'desc' }, { goals_for: 'desc' }],
              take: 3,
            },
          },
        },
      },
      orderBy: { id: 'desc' },
    });

    const isLeagueComp = comp.competition_type === 'DOMESTIC_LEAGUE';
    for (const cs of completedSeasons) {
      const seasonIdStr = cs.season_id.toString();
      const seasonNumber = cs.seasons?.season_number ?? 1;
      const seasonName = cs.seasons?.name || `Season ${seasonNumber}`;
      const achievedAt = cs.seasons?.end_date ? cs.seasons.end_date.toISOString() : null;

      if (isLeagueComp) {
        const stage = cs.competition_stages?.[0];
        if (!stage) continue;
        const groupsWithStandings = (stage.stage_groups || []).filter((g) => (g.stage_standings || []).length > 0);
        const hasMultipleGroups = groupsWithStandings.length > 1;

        const buckets = hasMultipleGroups
          ? groupsWithStandings.map((g) => ({ key: `${seasonIdStr}:${g.code || g.id.toString()}`, groupName: g.name, rows: g.stage_standings }))
          : [{ key: `${seasonIdStr}:MAIN`, groupName: null as string | null, rows: groupsWithStandings[0]?.stage_standings || stage.stage_standings || [] }];

        for (const b of buckets) {
          if (!b.rows.length || seasonMap.has(b.key)) continue;
          const toBrief = (row: any) =>
            row?.clubs
              ? {
                  id: row.clubs.id.toString(),
                  name: row.clubs.name,
                  short_name: row.clubs.short_name,
                  logo_url: row.clubs.logo_url,
                  points: row.points,
                }
              : null;
          seasonMap.set(b.key, {
            seasonId: seasonIdStr,
            seasonNumber,
            seasonName,
            groupName: b.groupName,
            achievedAt,
            champion: toBrief(b.rows[0]),
            runnerUp: toBrief(b.rows[1]),
            thirdPlace: toBrief(b.rows[2]),
            finalScore: null,
          });
        }
      } else {
        const key = `${seasonIdStr}:MAIN`;
        const existing = seasonMap.get(key);
        if (existing?.champion && existing?.finalScore) continue;

        const finishedMatches = await this.prisma.matches.findMany({
          where: {
            competition_season_id: cs.id,
            status: { in: ['FINISHED', 'COMPLETED'] },
            home_score: { not: null },
            away_score: { not: null },
          },
          include: {
            stage_rounds: { select: { name: true } },
            competition_stages: { select: { name: true } },
            clubs_matches_home_club_idToclubs: { select: { id: true, name: true, short_name: true, logo_url: true } },
            clubs_matches_away_club_idToclubs: { select: { id: true, name: true, short_name: true, logo_url: true } },
          },
          orderBy: [{ season_day: 'desc' }, { kickoff_time: 'desc' }],
          take: 10,
        });

        const finalMatch =
          comp.competition_type === 'DOMESTIC_SUPER_CUP'
            ? finishedMatches[0]
            : finishedMatches.find((m) =>
                isStrictFinalRoundOrStage(m.stage_rounds?.name, m.competition_stages?.name),
              );

        if (!finalMatch || !finalMatch.home_club_id || !finalMatch.away_club_id) continue;
        const winnerId = singleMatchWinner(finalMatch as any);
        const homeBrief = finalMatch.clubs_matches_home_club_idToclubs
          ? {
              id: finalMatch.clubs_matches_home_club_idToclubs.id.toString(),
              name: finalMatch.clubs_matches_home_club_idToclubs.name,
              short_name: finalMatch.clubs_matches_home_club_idToclubs.short_name,
              logo_url: finalMatch.clubs_matches_home_club_idToclubs.logo_url,
            }
          : null;
        const awayBrief = finalMatch.clubs_matches_away_club_idToclubs
          ? {
              id: finalMatch.clubs_matches_away_club_idToclubs.id.toString(),
              name: finalMatch.clubs_matches_away_club_idToclubs.name,
              short_name: finalMatch.clubs_matches_away_club_idToclubs.short_name,
              logo_url: finalMatch.clubs_matches_away_club_idToclubs.logo_url,
            }
          : null;
        const isHomeWinner = winnerId === finalMatch.home_club_id;
        const penSuffix =
          finalMatch.home_penalty_score != null && finalMatch.away_penalty_score != null
            ? ` (pen ${finalMatch.home_penalty_score}-${finalMatch.away_penalty_score})`
            : '';
        const finalScore = `${finalMatch.home_score} - ${finalMatch.away_score}${penSuffix}`;

        if (existing) {
          existing.finalScore = finalScore;
          if (!existing.champion && winnerId) existing.champion = isHomeWinner ? homeBrief : awayBrief;
          if (!existing.runnerUp && winnerId) existing.runnerUp = isHomeWinner ? awayBrief : homeBrief;
        } else if (winnerId) {
          seasonMap.set(key, {
            seasonId: seasonIdStr,
            seasonNumber,
            seasonName,
            groupName: null,
            achievedAt: finalMatch.match_date ? finalMatch.match_date.toISOString() : achievedAt,
            champion: isHomeWinner ? homeBrief : awayBrief,
            runnerUp: isHomeWinner ? awayBrief : homeBrief,
            thirdPlace: null,
            finalScore,
          });
        }
      }
    }

    const { seasons, mostTitles } = buildCompetitionHistorySummary(Array.from(seasonMap.values()));

    const prizeRules = await loadCompetitionPrizeRulesFromDb(this.prisma, {
      competitionId: comp.id,
      competitionType: comp.competition_type,
      scope: comp.scope,
      participantType: comp.participant_type,
      tier: comp.tier,
      teamCount: comp.total_teams,
      countryId: isDomestic && countryId ? BigInt(countryId) : null,
    });

    return {
      competitionId: competitionId.toString(),
      competitionName: comp.name,
      seasons,
      mostTitles,
      prizeRules,
    };
  }

  private async resolveLeagueSeasonContext(
    competitionId: bigint,
    countryId?: string,
    groupId?: string,
  ) {
    const comp = await this.prisma.competitions.findUnique({ where: { id: competitionId } });
    if (!comp) return null;

    const isDomestic = comp.scope === 'DOMESTIC';
    const isContinental = comp.scope === 'CONTINENTAL' || comp.scope === 'REGIONAL';
    let confedId: bigint | null = null;
    if (isContinental && countryId) {
      const country = await this.prisma.countries.findUnique({
        where: { id: BigInt(countryId) },
        select: { confederation_id: true },
      });
      confedId = country?.confederation_id ?? null;
    }

    const compSeason = await this.prisma.competition_seasons.findFirst({
      where: {
        competition_id: competitionId,
        ...(countryId && isDomestic ? { country_id: BigInt(countryId) } : {}),
        ...(confedId ? { confederation_id: confedId } : {}),
      },
      orderBy: { id: 'desc' },
      include: {
        seasons: { select: { id: true, world_id: true, season_number: true, name: true } },
        competition_stages: {
          orderBy: { order_no: 'asc' },
          take: 1,
          include: {
            stage_teams: {
              where: {
                status: 'ACTIVE',
                ...(groupId ? { group_id: BigInt(groupId) } : {}),
              },
              select: { club_id: true },
            },
          },
        },
      },
    });
    if (!compSeason) return null;

    let clubIds = (compSeason.competition_stages?.[0]?.stage_teams || [])
      .map((st) => st.club_id)
      .filter((id): id is bigint => id != null);

    if (clubIds.length === 0 && isDomestic && countryId) {
      const clubs = await this.prisma.clubs.findMany({
        where: {
          world_id: compSeason.seasons.world_id,
          country_id: BigInt(countryId),
          current_competition_id: competitionId,
        },
        select: { id: true },
      });
      clubIds = clubs.map((c) => c.id);
    }

    return {
      comp,
      seasonId: compSeason.season_id,
      seasonNumber: compSeason.seasons?.season_number ?? 1,
      seasonName: compSeason.seasons?.name || `Season ${compSeason.seasons?.season_number ?? 1}`,
      clubIds,
    };
  }

  /**
   * Danh sách các thương vụ chuyển nhượng cầu thủ của các CLB trong giải ở mùa hiện tại (hỗ trợ phân trang & lọc).
   */
  async getCompetitionTransfers(
    competitionId: bigint,
    countryId?: string,
    groupId?: string,
    options?: { page?: number; limit?: number; type?: string; sort?: string },
  ) {
    const rawPage = Number(options?.page);
    const rawLimit = Number(options?.limit);
    const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1;
    const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(100, Math.floor(rawLimit)) : 20;
    const typeFilter = String(options?.type || 'ALL').toUpperCase();
    const sortBy = String(options?.sort || 'LATEST').toUpperCase();

    const ctx = await this.resolveLeagueSeasonContext(competitionId, countryId, groupId);
    if (!ctx || ctx.clubIds.length === 0) {
      return {
        competitionId: competitionId.toString(),
        seasonId: ctx?.seasonId?.toString() ?? null,
        seasonNumber: ctx?.seasonNumber ?? 1,
        totalFee: 0,
        count: 0,
        pagination: { page, limit, total: 0, totalPages: 1 },
        items: [],
      };
    }

    const clubIdSet = new Set(ctx.clubIds.map((id) => id.toString()));
    const baseWhere: Prisma.transfersWhereInput = {
      season_id: ctx.seasonId,
      OR: [
        { from_club_id: { in: ctx.clubIds } },
        { to_club_id: { in: ctx.clubIds } },
      ],
    };

    const filteredWhere: Prisma.transfersWhereInput = { ...baseWhere };
    if (typeFilter === 'LOAN') {
      filteredWhere.is_loan = true;
    } else if (typeFilter === 'PAID') {
      filteredWhere.is_loan = false;
      filteredWhere.transfer_fee = { gt: 0 };
    } else if (typeFilter === 'FREE') {
      filteredWhere.is_loan = false;
      filteredWhere.transfer_fee = { lte: 0 };
    }

    const orderBy: Prisma.transfersOrderByWithRelationInput[] =
      sortBy === 'FEE'
        ? [{ transfer_fee: 'desc' }, { season_day: 'desc' }, { id: 'desc' }]
        : [{ season_day: 'desc' }, { transfer_date: 'desc' }, { id: 'desc' }];

    const [agg, filteredTotal] = await Promise.all([
      this.prisma.transfers.aggregate({
        where: baseWhere,
        _sum: { transfer_fee: true },
        _count: { _all: true },
      }),
      typeFilter === 'ALL'
        ? Promise.resolve<number | null>(null)
        : this.prisma.transfers.count({ where: filteredWhere }),
    ]);

    const total = filteredTotal ?? agg._count._all;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, totalPages);

    const rows = await this.prisma.transfers.findMany({
      where: filteredWhere,
      include: {
        players: {
          select: {
            id: true,
            first_name: true,
            last_name: true,
            age: true,
            ovr: true,
            photo_url: true,
            player_positions: {
              where: { is_preferred: true },
              take: 1,
              include: { positions: { select: { code: true } } },
            },
          },
        },
        clubs_transfers_from_club_idToclubs: {
          select: { id: true, name: true, short_name: true, logo_url: true },
        },
        clubs_transfers_to_club_idToclubs: {
          select: { id: true, name: true, short_name: true, logo_url: true },
        },
      },
      orderBy,
      skip: (safePage - 1) * limit,
      take: limit,
    });

    const items = rows.map((tr) => {
      const fee = Number(tr.transfer_fee) || 0;
      const fromInLeague = tr.from_club_id != null && clubIdSet.has(tr.from_club_id.toString());
      const toInLeague = tr.to_club_id != null && clubIdSet.has(tr.to_club_id.toString());
      const direction: 'IN' | 'OUT' | 'INTERNAL' =
        fromInLeague && toInLeague ? 'INTERNAL' : toInLeague ? 'IN' : 'OUT';
      const playerName = tr.players
        ? `${tr.players.first_name || ''} ${tr.players.last_name || ''}`.trim() || 'Player'
        : 'Player';

      return {
        id: tr.id.toString(),
        seasonDay: tr.season_day ?? 1,
        transferDate: tr.transfer_date ? tr.transfer_date.toISOString() : null,
        isLoan: Boolean(tr.is_loan),
        isFree: !tr.is_loan && fee <= 0,
        transferFee: fee,
        direction,
        player: tr.players
          ? {
              id: tr.players.id.toString(),
              name: playerName,
              age: tr.players.age,
              ovr: tr.players.ovr,
              position: tr.players.player_positions?.[0]?.positions?.code || null,
              photo_url: tr.players.photo_url,
            }
          : null,
        fromClub: tr.clubs_transfers_from_club_idToclubs
          ? {
              id: tr.clubs_transfers_from_club_idToclubs.id.toString(),
              name: tr.clubs_transfers_from_club_idToclubs.name,
              short_name: tr.clubs_transfers_from_club_idToclubs.short_name,
              logo_url: tr.clubs_transfers_from_club_idToclubs.logo_url,
            }
          : null,
        toClub: tr.clubs_transfers_to_club_idToclubs
          ? {
              id: tr.clubs_transfers_to_club_idToclubs.id.toString(),
              name: tr.clubs_transfers_to_club_idToclubs.name,
              short_name: tr.clubs_transfers_to_club_idToclubs.short_name,
              logo_url: tr.clubs_transfers_to_club_idToclubs.logo_url,
            }
          : null,
      };
    });

    return {
      competitionId: competitionId.toString(),
      seasonId: ctx.seasonId.toString(),
      seasonNumber: ctx.seasonNumber,
      totalFee: Number(agg._sum.transfer_fee) || 0,
      count: agg._count._all,
      pagination: {
        page: safePage,
        limit,
        total,
        totalPages,
      },
      items,
    };
  }

  /**
   * Danh sách biến động HLV trưởng (bổ nhiệm, sa thải, rời ghế) của các CLB trong giải ở mùa hiện tại (hỗ trợ phân trang & lọc).
   */
  async getCompetitionManagers(
    competitionId: bigint,
    countryId?: string,
    groupId?: string,
    options?: { page?: number; limit?: number; eventType?: string },
  ) {
    const rawPage = Number(options?.page);
    const rawLimit = Number(options?.limit);
    const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1;
    const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(100, Math.floor(rawLimit)) : 20;
    const eventFilter = String(options?.eventType || 'ALL').toUpperCase();

    const ctx = await this.resolveLeagueSeasonContext(competitionId, countryId, groupId);
    if (!ctx || ctx.clubIds.length === 0) {
      return {
        competitionId: competitionId.toString(),
        seasonId: ctx?.seasonId?.toString() ?? null,
        seasonNumber: ctx?.seasonNumber ?? 1,
        summary: { appointed: 0, sacked: 0, departed: 0 },
        pagination: { page, limit, total: 0, totalPages: 1 },
        events: [],
      };
    }

    // Note: `staff_contracts.start_season_id` stores `season_number` across the codebase (not PK `seasons.id`).
    const seasonNumberBigInt = BigInt(ctx.seasonNumber);

    const [contracts, acceptedOffers] = await Promise.all([
      this.prisma.staff_contracts.findMany({
        where: {
          club_id: { in: ctx.clubIds },
          role: 'HEAD_COACH',
          squad_type: 'FIRST_TEAM',
          OR: [
            { start_season_id: seasonNumberBigInt },
            { departure_season_number: ctx.seasonNumber },
          ],
        },
        include: {
          staff: {
            select: {
              id: true,
              name: true,
              age: true,
              reputation: true,
              coaching_license: true,
              tactical_style: true,
              photo_url: true,
              countries: { select: { name: true, code: true, flag_url: true } },
            },
          },
          clubs: {
            select: { id: true, name: true, short_name: true, logo_url: true },
          },
        },
        orderBy: { id: 'desc' },
      }),
      this.prisma.staff_offers.findMany({
        where: {
          status: 'ACCEPTED',
          role_offered: 'HEAD_COACH',
          season_number: ctx.seasonNumber,
          club_id: { in: ctx.clubIds },
        },
        orderBy: { id: 'asc' },
        select: {
          staff_id: true,
          club_id: true,
          compensation_fee: true,
          clubs_staff_offers_current_club_idToclubs: {
            select: { id: true, name: true, short_name: true, logo_url: true },
          },
        },
      }),
    ]);

    const poachByStaffAndNewClub = new Map<string, { compensationFee: number; fromClub: any }>();
    for (const offer of acceptedOffers) {
      const key = `${offer.staff_id}:${offer.club_id}`;
      poachByStaffAndNewClub.set(key, {
        compensationFee: Number(offer.compensation_fee) || 0,
        fromClub: offer.clubs_staff_offers_current_club_idToclubs
          ? {
              id: offer.clubs_staff_offers_current_club_idToclubs.id.toString(),
              name: offer.clubs_staff_offers_current_club_idToclubs.name,
              short_name: offer.clubs_staff_offers_current_club_idToclubs.short_name,
              logo_url: offer.clubs_staff_offers_current_club_idToclubs.logo_url,
            }
          : null,
      });
    }

    type ManagerEventType = 'APPOINTED' | 'SACKED' | 'DEPARTED';
    const rawEvents: Array<{
      id: string;
      contractId: bigint;
      eventPriority: number;
      eventType: ManagerEventType;
      seasonDay: number;
      status: string;
      salary: number;
      compensationFee: number;
      staff: any;
      club: any;
      fromClub: any;
    }> = [];

    let appointed = 0;
    let sacked = 0;
    let departed = 0;

    for (const c of contracts) {
      const staffBrief = c.staff
        ? {
            id: c.staff.id.toString(),
            name: c.staff.name,
            age: c.staff.age,
            reputation: c.staff.reputation,
            coachingLicense: c.staff.coaching_license,
            tacticalStyle: c.staff.tactical_style,
            photo_url: c.staff.photo_url,
            country: c.staff.countries
              ? {
                  name: c.staff.countries.name,
                  code: c.staff.countries.code,
                  flag_url: c.staff.countries.flag_url,
                }
              : null,
          }
        : null;
      const clubBrief = c.clubs
        ? {
            id: c.clubs.id.toString(),
            name: c.clubs.name,
            short_name: c.clubs.short_name,
            logo_url: c.clubs.logo_url,
          }
        : null;

      // 1. Bổ nhiệm / ký mới trong mùa hiện tại
      if (c.start_season_id === seasonNumberBigInt) {
        const poach = poachByStaffAndNewClub.get(`${c.staff_id}:${c.club_id}`);
        appointed++;
        rawEvents.push({
          id: `app-${c.id.toString()}`,
          contractId: c.id,
          eventPriority: 1,
          eventType: 'APPOINTED',
          seasonDay: c.start_season_day ?? 1,
          status: c.status,
          salary: Number(c.salary) || 0,
          compensationFee: poach?.compensationFee ?? 0,
          staff: staffBrief,
          club: clubBrief,
          fromClub: poach?.fromClub ?? null,
        });
      }

      // 2. Sa thải / rời ghế trong mùa hiện tại
      if (c.departure_season_number === ctx.seasonNumber && c.status !== 'ACTIVE') {
        const upperStatus = String(c.status || '').toUpperCase();
        const isSacked = upperStatus === 'TERMINATED' || upperStatus === 'SACKED';
        if (isSacked) sacked++;
        else departed++;
        rawEvents.push({
          id: `dep-${c.id.toString()}`,
          contractId: c.id,
          eventPriority: 2,
          eventType: isSacked ? 'SACKED' : 'DEPARTED',
          seasonDay: c.departure_season_day ?? 1,
          status: upperStatus,
          salary: Number(c.salary) || 0,
          compensationFee: 0,
          staff: staffBrief,
          club: clubBrief,
          fromClub: null,
        });
      }
    }

    rawEvents.sort((a, b) => {
      if (b.seasonDay !== a.seasonDay) return b.seasonDay - a.seasonDay;
      if (b.contractId !== a.contractId) return b.contractId > a.contractId ? 1 : -1;
      return b.eventPriority - a.eventPriority;
    });

    const filteredEvents =
      eventFilter === 'APPOINTED' || eventFilter === 'SACKED' || eventFilter === 'DEPARTED'
        ? rawEvents.filter((e) => e.eventType === eventFilter)
        : rawEvents;

    const total = filteredEvents.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, totalPages);
    const pagedEvents = filteredEvents
      .slice((safePage - 1) * limit, safePage * limit)
      .map(({ contractId: _cId, eventPriority: _ep, ...rest }) => rest);

    return {
      competitionId: competitionId.toString(),
      seasonId: ctx.seasonId.toString(),
      seasonNumber: ctx.seasonNumber,
      summary: { appointed, sacked, departed },
      pagination: {
        page: safePage,
        limit,
        total,
        totalPages,
      },
      events: pagedEvents,
    };
  }

  async getTopScorers(competitionId: bigint, limit: number = 10, countryId?: string, groupId?: string) {
    return this.getPlayerLeaderboard(competitionId, limit, countryId, groupId, 'goals');
  }

  async getTopAssists(competitionId: bigint, limit: number = 10, countryId?: string, groupId?: string) {
    return this.getPlayerLeaderboard(competitionId, limit, countryId, groupId, 'assists');
  }

  async getTopPlayers(competitionId: bigint, limit: number = 10, countryId?: string, groupId?: string) {
    return this.getPlayerLeaderboard(competitionId, limit, countryId, groupId, 'rating');
  }

  private async getPlayerLeaderboard(competitionId: bigint, limit: number, countryId: string | undefined,
    groupId: string | undefined, metric: 'goals' | 'assists' | 'rating') {
    const take = Math.min(100, Math.max(1, Math.trunc(Number(limit)) || 10));
    const competition = await this.prisma.competitions.findUnique({
      where: { id: competitionId },
    });
    if (!competition) return [];

    let confederationId: bigint | undefined;
    if (countryId && (competition.scope === 'CONTINENTAL' || competition.scope === 'REGIONAL')) {
      const country = await this.prisma.countries.findUnique({
        where: { id: BigInt(countryId) },
        select: { confederation_id: true },
      });
      if (!country?.confederation_id) return [];
      confederationId = country.confederation_id;
    }

    const compSeason = await this.prisma.competition_seasons.findFirst({
      where: {
        competition_id: competitionId,
        ...(countryId && competition.scope === 'DOMESTIC' ? { country_id: BigInt(countryId) } : {}),
        ...(confederationId ? { confederation_id: confederationId } : {}),
      },
      orderBy: { id: 'desc' },
    });
    if (!compSeason) return [];

    let clubIds: bigint[] | undefined;
    if (groupId) {
      const teams = await this.prisma.stage_teams.findMany({
        where: {
          group_id: BigInt(groupId),
          competition_stages: { competition_season_id: compSeason.id },
        },
        select: { club_id: true },
      });
      clubIds = teams.flatMap((team) => team.club_id === null ? [] : [team.club_id]);
      if (clubIds.length === 0) return [];
    }

    const totals = await competitionPlayerStatistics(this.prisma, compSeason.id, clubIds);
    const stats = totals.filter(stat => metric === 'rating' ? stat.average_rating > 0 : stat[metric] > 0)
      .sort((a, b) => {
        const difference = metric === 'rating'
          ? b.average_rating - a.average_rating || b.motm - a.motm || b.appearances - a.appearances
          : b[metric] - a[metric] || (metric === 'goals' ? b.assists - a.assists : b.goals - a.goals);
        return difference || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
      }).slice(0, take);

    return stats.map((stat, index) => ({
      rank: index + 1,
      player: {
        id: stat.players.id.toString(),
        name: `${stat.players.first_name} ${stat.players.last_name}`.trim(),
        photo_url: stat.players.photo_url,
      },
      club: stat.clubs ? {
        id: stat.clubs.id.toString(),
        name: stat.clubs.name,
        logo_url: stat.clubs.logo_url,
      } : null,
      goals: stat.goals,
      assists: stat.assists,
      appearances: stat.appearances,
      rating: Number(stat.average_rating),
      motm: stat.motm,
    }));
  }

  private mapClubToTeamDto(c: any) {
    return {
      id: c.id.toString(),
      name: c.name,
      short_name: c.short_name,
      logo_url: c.logo_url,
      city: c.cities?.name,
      country: c.countries?.name,
      stadium: c.stadiums?.[0]
        ? {
            name: c.stadiums[0].name,
            capacity: c.stadiums[0].capacity,
          }
        : null,
      reputation: c.reputation,
      manager: c.users ? { id: c.users.id.toString(), username: c.users.username } : null,
    };
  }

  async getCompetitionTeams(competitionId: bigint, countryId?: string, groupId?: string) {
    const comp = await this.prisma.competitions.findUnique({
      where: { id: competitionId },
    });
    if (!comp) return [];

    const isDomestic = comp.scope === 'DOMESTIC';
    const isContinental = comp.scope === 'CONTINENTAL' || comp.scope === 'REGIONAL';

    // 1. Tìm competition_seasons của giải đấu trong mùa hiện tại
    let confedIdForFilter: bigint | null = null;
    if (isContinental && countryId) {
      const country = await this.prisma.countries.findUnique({
        where: { id: BigInt(countryId) },
        select: { confederation_id: true },
      });
      confedIdForFilter = country?.confederation_id || null;
    }

    const compSeason = await this.prisma.competition_seasons.findFirst({
      where: {
        competition_id: competitionId,
        ...(countryId && isDomestic ? { country_id: BigInt(countryId) } : {}),
        ...(confedIdForFilter ? { confederation_id: confedIdForFilter } : {}),
      },
      orderBy: { id: 'desc' },
      include: {
        competition_stages: {
          include: {
            stage_teams: {
              where: {
                status: 'ACTIVE',
                ...(groupId ? { group_id: BigInt(groupId) } : {}),
              },
              include: {
                clubs: {
                  include: {
                    stadiums: true,
                    cities: true,
                    countries: true,
                    users: { select: { id: true, username: true } },
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!compSeason) return [];

    // 2. Lấy danh sách đội bóng thực sự đăng ký trong stage_teams (đã lọc theo groupId nếu có)
    const stageTeams = compSeason.competition_stages?.[0]?.stage_teams || [];
    if (stageTeams.length > 0) {
      return stageTeams.map((st) => this.mapClubToTeamDto(st.clubs));
    }

    // 3. Nếu là giải VĐQG (Domestic League) và chưa có stage_teams, lấy theo current_competition_id của quốc gia đó
    if (isDomestic && countryId && comp.tier && comp.tier > 0) {
      const clubs = await this.prisma.clubs.findMany({
        where: {
          country_id: BigInt(countryId),
          current_competition_id: competitionId,
        },
        include: {
          stadiums: true,
          cities: true,
          countries: true,
          users: { select: { id: true, username: true } },
        },
        orderBy: { reputation: 'desc' },
      });
      return clubs.map((c) => this.mapClubToTeamDto(c));
    }

    // Tuyệt đối không fallback bốc bừa 20 CLB
    return [];
  }

  /**
   * Thuật toán Berger Tables (Round-Robin Fixture Generator)
   * Mặc định vòng tròn 2 lượt; giải vòng tròn 1 lượt tắt doubleRoundRobin.
   */
  private generateBergerPairings(
    teamIds: bigint[],
    options: { doubleRoundRobin?: boolean } = {},
  ): Array<{ round: number; home: bigint; away: bigint }> {
    if (teamIds.length < 2) return [];

    const teams: (bigint | null)[] = [...teamIds];
    if (teams.length % 2 !== 0) {
      teams.push(null); // Dummy bye nếu số đội lẻ
    }

    const n = teams.length;
    const numRounds = n - 1;
    const pairings: Array<{ round: number; home: bigint; away: bigint }> = [];

    // 1. Lượt đi (First Leg): Sử dụng công thức Berger chính thống
    for (let r = 1; r <= numRounds; r++) {
      const roundMatches: Array<{ home: number; away: number }> = [];

      // Trận đấu có đội thứ n (Pivot match)
      if (r % 2 === 1) {
        const opp = (r + 1) / 2;
        roundMatches.push({ home: opp, away: n });
      } else {
        const opp = (r + n) / 2;
        roundMatches.push({ home: n, away: opp });
      }

      // Các cặp đấu còn lại trong vòng r
      for (let k = 1; k < n / 2; k++) {
        let t1: number;
        let t2: number;
        if (r % 2 === 1) {
          t1 = (r + 1) / 2 - k;
          t2 = (r + 1) / 2 + k;
        } else {
          t1 = (r + n) / 2 - k;
          t2 = (r + n) / 2 + k;
        }

        if (t1 < 1) t1 += n - 1;
        if (t2 > n - 1) t2 -= n - 1;

        // Phân bổ Sân Nhà / Sân Khách theo chuẩn Berger
        if ((t1 + t2) % 2 === 1) {
          if (t1 < t2) {
            roundMatches.push({ home: t1, away: t2 });
          } else {
            roundMatches.push({ home: t2, away: t1 });
          }
        } else {
          if (t1 > t2) {
            roundMatches.push({ home: t1, away: t2 });
          } else {
            roundMatches.push({ home: t2, away: t1 });
          }
        }
      }

      // Ánh xạ chỉ số (1..n) sang CLB thực tế
      for (const m of roundMatches) {
        const homeTeam = teams[m.home - 1];
        const awayTeam = teams[m.away - 1];
        if (homeTeam !== null && awayTeam !== null) {
          pairings.push({ round: r, home: homeTeam, away: awayTeam });
        }
      }
    }

    if (options.doubleRoundRobin === false) return pairings;

    // 2. Lượt về (Second Leg / Return Leg): Đảo ngược sân nhà - sân khách
    // Sử dụng thứ tự vòng xoay [2, 3, ..., numRounds, 1] giúp loại bỏ chuỗi nhiều trận cùng sân
    // Đảm bảo 100% các đội đều có lịch thi đấu xen kẽ H-A-H-A (tối đa 2 trận cùng sân)
    const leg2RoundOrder: number[] = [];
    for (let r = 2; r <= numRounds; r++) {
      leg2RoundOrder.push(r);
    }
    leg2RoundOrder.push(1);

    for (let idx = 0; idx < leg2RoundOrder.length; idx++) {
      const origRound = leg2RoundOrder[idx];
      const newRound = numRounds + idx + 1;
      const origMatches = pairings.filter((m) => m.round === origRound);
      for (const m of origMatches) {
        pairings.push({
          round: newRound,
          home: m.away, // Đảo sân cho lượt về
          away: m.home,
        });
      }
    }

    return pairings;
  }

  private getSeasonDate(season: { start_date: Date }, seasonDay: number) {
    return new Date(season.start_date.getTime() + (seasonDay - 1) * 24 * 60 * 60 * 1000);
  }

  private getLeagueRoundDays(teamCount: number, totalRounds: number): number[] {
    const baseDays = [...this.leagueSeasonDays];
    // Mỗi giải 16 đội thi đấu đúng 30 vòng khớp hoàn hảo với 30 ngày trong leagueSeasonDays
    return baseDays.slice(0, totalRounds);
  }

  private canScheduleMatch(
    teamDailyLoad: Map<string, number>,
    seasonDay: number,
    homeClubId: bigint,
    awayClubId: bigint,
  ) {
    const homeKey = `${homeClubId.toString()}:${seasonDay}`;
    const awayKey = `${awayClubId.toString()}:${seasonDay}`;
    return (teamDailyLoad.get(homeKey) || 0) < 2 && (teamDailyLoad.get(awayKey) || 0) < 2;
  }

  private reserveMatchDay(
    teamDailyLoad: Map<string, number>,
    seasonDay: number,
    homeClubId: bigint,
    awayClubId: bigint,
  ) {
    const homeKey = `${homeClubId.toString()}:${seasonDay}`;
    const awayKey = `${awayClubId.toString()}:${seasonDay}`;
    teamDailyLoad.set(homeKey, (teamDailyLoad.get(homeKey) || 0) + 1);
    teamDailyLoad.set(awayKey, (teamDailyLoad.get(awayKey) || 0) + 1);
  }

  private findSchedulableCupDay(
    preferredDays: number[],
    teamDailyLoad: Map<string, number>,
    homeClubId: bigint,
    awayClubId: bigint,
  ) {
    for (const day of preferredDays) {
      if (this.canScheduleMatch(teamDailyLoad, day, homeClubId, awayClubId)) {
        return day;
      }
    }

    for (const day of this.leagueSeasonDays) {
      if (this.canScheduleMatch(teamDailyLoad, day, homeClubId, awayClubId)) {
        return day;
      }
    }

    return preferredDays[0];
  }

  private async ensureServerTimeline(worldId: bigint, season: any) {
    return this.prisma.server_timeline.upsert({
      where: { world_id: worldId },
      update: {
        season_id: season.id,
        season_number: season.season_number,
        season_day: season.current_day || 1,
        total_season_days: season.total_days || 36,
        real_date: season.start_date,
        season_status: 'IN_PROGRESS',
        is_transfer_window_open: season.is_transfer_window_open ?? true,
        is_paused: false,
      },
      create: {
        world_id: worldId,
        season_id: season.id,
        season_number: season.season_number,
        season_day: season.current_day || 1,
        total_season_days: season.total_days || 36,
        world_day: 1,
        real_date: season.start_date,
        season_status: 'IN_PROGRESS',
        is_transfer_window_open: season.is_transfer_window_open ?? true,
        is_paused: false,
      },
    });
  }

  /**
   * Đảm bảo bản ghi player_statistics tồn tại từ đầu mùa cho toàn bộ cầu thủ có CLB trong đúng world
   */
  async ensurePlayerStatisticsForSeason(seasonId: bigint, worldId?: bigint) {
    try {
      let resolvedWorldId = worldId;
      if (!resolvedWorldId) {
        const s = await this.prisma.seasons.findUnique({
          where: { id: seasonId },
          select: { world_id: true },
        });
        resolvedWorldId = s?.world_id ?? 1n;
      }

      // Repair old per-competition rows once; keep the preseason row and its ID.
      const legacy = await this.prisma.player_statistics.findMany({
        where: { season_id: seasonId, competition_season_id: { gt: 0n } },
        distinct: ['player_id', 'season_id', 'club_id'],
        select: { player_id: true, season_id: true, club_id: true },
      });
      for (const key of legacy) {
        await this.prisma.$transaction(async tx => {
          await tx.$queryRaw`SELECT id FROM clubs WHERE id = ${key.club_id} FOR UPDATE`;
          await consolidatePlayerStatistics(tx, key);
        });
      }
      await this.prisma.$executeRaw`
        INSERT INTO player_statistics (
          player_id, season_id, club_id, 
          appearances, starts, substitute_appearances, 
          minutes, goals, assists, clean_sheets, 
          yellow_cards, red_cards, average_rating, motm
        )
        SELECT 
          p.id, ${seasonId}, p.current_club_id, 
          0, 0, 0, 
          0, 0, 0, 0, 
          0, 0, 0.0000, 0
        FROM players p
        WHERE p.world_id = ${resolvedWorldId}
          AND p.current_club_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM player_statistics ps 
            WHERE ps.player_id = p.id 
              AND ps.season_id = ${seasonId} 
              AND ps.club_id = p.current_club_id
          )
      `;
      this.logger.log(`✅ [PLAYER_STATISTICS] Đã khởi tạo/đồng bộ player_statistics mùa ${seasonId} (World ${resolvedWorldId}) cho toàn bộ cầu thủ.`);
    } catch (err) {
      this.logger.warn(`[ensurePlayerStatisticsForSeason] Lỗi khởi tạo player_statistics mùa ${seasonId}:`, err);
    }
  }

  /**
   * Tìm số áo còn trống nhỏ nhất (1..99) trong đội trẻ (Youth Squad - YOUTH_U21) của CLB
   */
  async getNextAvailableYouthSquadNumber(client: any, clubId: bigint): Promise<number> {
    const existingPlayers = await client.players.findMany({
      where: {
        current_club_id: clubId,
        squad_type: 'YOUTH_U21',
        squad_number: { not: null },
      },
      select: { squad_number: true },
    });

    const usedNumbers = new Set<number>(
      existingPlayers
        .map((p: any) => Number(p.squad_number))
        .filter((num: number) => num > 0)
    );

    for (let num = 1; num <= 99; num++) {
      if (!usedNumbers.has(num)) {
        return num;
      }
    }

    return (existingPlayers.length || 0) + 1;
  }

  private async ensureStageGroup(stageId: bigint, name = 'Main Table', code = 'MAIN', orderNo = 1) {
    const existing = await this.prisma.stage_groups.findFirst({
      where: { stage_id: stageId, code },
      orderBy: { id: 'asc' },
    });

    if (existing) return existing;

    return this.prisma.stage_groups.create({
      data: {
        stage_id: stageId,
        name,
        code,
        order_no: orderNo,
      },
    });
  }

  private async ensureStageGroupsBatch(
    stageId: bigint,
    specs: Array<{ name: string; code: string; orderNo: number }>,
  ) {
    if (specs.length === 0) return [];
    const existing = await this.prisma.stage_groups.findMany({
      where: { stage_id: stageId },
      orderBy: [{ order_no: 'asc' }, { id: 'asc' }],
    });
    const byCode = new Map(existing.map((group) => [group.code, group]));
    const missing = specs.filter((spec) => !byCode.has(spec.code));
    if (missing.length > 0) {
      await this.prisma.stage_groups.createMany({
        data: missing.map((spec) => ({
          stage_id: stageId,
          name: spec.name,
          code: spec.code,
          order_no: spec.orderNo,
        })),
      });
    }
    const groups = await this.prisma.stage_groups.findMany({
      where: { stage_id: stageId },
      orderBy: [{ order_no: 'asc' }, { id: 'asc' }],
    });
    const byFreshCode = new Map(groups.map((group) => [group.code, group]));
    return specs.map((spec) => byFreshCode.get(spec.code)).filter((group) => group !== undefined);
  }

  private async ensureStageRound(
    stageId: bigint,
    season: { start_date: Date },
    roundNo: number,
    seasonDay: number,
    name = `Round ${roundNo}`,
  ) {
    const existing = await this.prisma.stage_rounds.findFirst({
      where: { stage_id: stageId, round_no: roundNo },
      orderBy: { id: 'asc' },
    });

    if (existing) return existing;

    const roundDate = this.getSeasonDate(season, seasonDay);
    return this.prisma.stage_rounds.create({
      data: {
        stage_id: stageId,
        name,
        round_no: roundNo,
        round_season_day: seasonDay,
        start_date: roundDate,
        end_date: roundDate,
      },
    });
  }

  private async ensureStageRoundsBatch(
    stageId: bigint,
    season: { start_date: Date },
    specs: Array<{ roundNo: number; day: number; name: string }>,
  ) {
    if (specs.length === 0) return 0;
    const existing = await this.prisma.stage_rounds.findMany({
      where: { stage_id: stageId },
      select: { round_no: true },
    });
    const existingRoundNos = new Set(existing.map((round) => round.round_no));
    const missing = specs.filter((round) => !existingRoundNos.has(round.roundNo));
    for (let offset = 0; offset < missing.length; offset += 250) {
      const rows = missing.slice(offset, offset + 250).map((round) => {
        const roundDate = this.getSeasonDate(season, round.day);
        return {
          stage_id: stageId,
          name: round.name,
          round_no: round.roundNo,
          round_season_day: round.day,
          start_date: roundDate,
          end_date: roundDate,
        };
      });
      await this.prisma.stage_rounds.createMany({ data: rows });
    }
    return missing.length;
  }

  private async ensureStageParticipants(
    stageId: bigint,
    clubs: Array<{ id: bigint; country_id: bigint | null }>,
    groupId: bigint | null,
    qualificationSource: string,
  ) {
    if (clubs.length === 0) return 0;

    const teamWhere: any = { stage_id: stageId };
    const standingWhere: any = { stage_id: stageId };
    if (groupId) {
      teamWhere.group_id = groupId;
      standingWhere.group_id = groupId;
    }

    const existingTeamsCount = await this.prisma.stage_teams.count({ where: teamWhere });
    if (existingTeamsCount === 0) {
      await this.prisma.stage_teams.createMany({
        data: clubs.map((c, idx) => ({
          stage_id: stageId,
          group_id: groupId,
          club_id: c.id,
          country_id: c.country_id,
          seed: idx + 1,
          status: 'ACTIVE',
          qualification_source: qualificationSource,
        })),
      });
    }

    const existingStandingsCount = await this.prisma.stage_standings.count({ where: standingWhere });
    if (existingStandingsCount === 0) {
      await this.prisma.stage_standings.createMany({
        data: clubs.map((c, idx) => ({
          stage_id: stageId,
          group_id: groupId,
          club_id: c.id,
          country_id: c.country_id,
          played: 0,
          wins: 0,
          draws: 0,
          losses: 0,
          goals_for: 0,
          goals_against: 0,
          goal_difference: 0,
          points: 0,
          position: idx + 1,
        })),
      });
    }

    return existingTeamsCount === 0 ? clubs.length : 0;
  }

  private async ensureStageParticipantsBatch(
    stageId: bigint,
    entries: Array<{
      clubs: Array<{ id: bigint; country_id: bigint | null }>;
      groupId: bigint | null;
      qualificationSource: string;
    }>,
  ) {
    const nonEmptyEntries = entries.filter((entry) => entry.clubs.length > 0);
    if (nonEmptyEntries.length === 0) return 0;
    const [existingTeams, existingStandings] = await Promise.all([
      this.prisma.stage_teams.findMany({ where: { stage_id: stageId }, select: { group_id: true, club_id: true } }),
      this.prisma.stage_standings.findMany({ where: { stage_id: stageId }, select: { group_id: true, club_id: true } }),
    ]);
    const key = (groupId: bigint | null, clubId: bigint) => `${groupId?.toString() ?? 'null'}:${clubId.toString()}`;
    const existingTeamKeys = new Set(existingTeams
      .filter((row) => row.club_id !== null)
      .map((row) => key(row.group_id, row.club_id!)));
    const existingStandingKeys = new Set(existingStandings
      .filter((row) => row.club_id !== null)
      .map((row) => key(row.group_id, row.club_id!)));
    const teamRows: Prisma.stage_teamsCreateManyInput[] = [];
    const standingRows: Prisma.stage_standingsCreateManyInput[] = [];
    for (const entry of nonEmptyEntries) {
      const seen = new Set<string>();
      entry.clubs.forEach((club, index) => {
        const rowKey = key(entry.groupId, club.id);
        if (!seen.has(rowKey) && !existingTeamKeys.has(rowKey)) {
          teamRows.push({
            stage_id: stageId,
            group_id: entry.groupId,
            club_id: club.id,
            country_id: club.country_id,
            seed: index + 1,
            status: 'ACTIVE',
            qualification_source: entry.qualificationSource,
          });
          existingTeamKeys.add(rowKey);
        }
        if (!seen.has(rowKey) && !existingStandingKeys.has(rowKey)) {
          standingRows.push({
            stage_id: stageId,
            group_id: entry.groupId,
            club_id: club.id,
            country_id: club.country_id,
            played: 0,
            wins: 0,
            draws: 0,
            losses: 0,
            goals_for: 0,
            goals_against: 0,
            goal_difference: 0,
            points: 0,
            position: index + 1,
          });
          existingStandingKeys.add(rowKey);
        }
        seen.add(rowKey);
      });
    }
    let enrolledCount = 0;
    for (let offset = 0; offset < teamRows.length; offset += 250) {
      const result = await this.prisma.stage_teams.createMany({ data: teamRows.slice(offset, offset + 250) });
      enrolledCount += result.count;
    }
    for (let offset = 0; offset < standingRows.length; offset += 250) {
      await this.prisma.stage_standings.createMany({ data: standingRows.slice(offset, offset + 250) });
    }
    return enrolledCount;
  }

  /**
   * Sinh Lịch Thi Đấu (Fixtures) cho các giải đấu trong Mùa Giải
   */
  async generateSeasonFixtures(dto: GenerateFixturesDto) {
    // 1. Xác định Season
    let season: any = null;
    if (dto.seasonId) {
      season = await this.prisma.seasons.findUnique({ where: { id: parsePositiveBigInt(dto.seasonId, 'ID mùa giải') } });
    } else {
      season = await this.prisma.seasons.findFirst({ where: { status: 'ACTIVE' }, orderBy: { id: 'desc' } });
    }

    if (!season) {
      throw new NotFoundException('Không tìm thấy mùa giải hợp lệ để sinh lịch thi đấu');
    }

    const filterCompetitionId = parseOptionalPositiveBigInt(dto.competitionId, 'ID giải đấu');
    const filterCountryId = parseOptionalPositiveBigInt(dto.countryId, 'ID quốc gia');
    const filterCompSeasonId = parseOptionalPositiveBigInt(dto.competitionSeasonId, 'ID mùa giải đấu');

    // Pre-load map sân vận động & quốc gia cho các CLB thuộc đúng world
    const stadiums = await this.prisma.stadiums.findMany({
      where: { clubs: { world_id: season.world_id } },
      select: { id: true, club_id: true },
    });
    const stadiumMap = new Map<string, bigint>();
    stadiums.forEach((s) => stadiumMap.set(s.club_id.toString(), s.id));

    const clubCountries = await this.prisma.clubs.findMany({
      where: { world_id: season.world_id },
      select: {
        id: true,
        countries: { select: { code: true, continent: true } },
      },
    });
    const clubCountryMap = new Map<string, { code: string | null; continent: string | null } | null>();
    clubCountries.forEach((club) => clubCountryMap.set(club.id.toString(), club.countries || null));

    const BATCH_SIZE = 10000;
    let totalLeagueMatches = 0;
    let totalSuperCupMatches = 0;
    let totalCupMatches = 0;
    let totalContMatches = 0;
    let totalYouthMatches = 0;
    const teamDailyLoad = new Map<string, number>();

    const loadExistingScheduledMatches = async () => {
      const existingScheduledMatches = await this.prisma.matches.findMany({
        where: { season_id: season.id, status: 'SCHEDULED' },
        select: { season_day: true, home_club_id: true, away_club_id: true },
      });
      existingScheduledMatches.forEach((match) => {
        if (match.home_club_id && match.away_club_id) {
          this.reserveMatchDay(teamDailyLoad, match.season_day, match.home_club_id, match.away_club_id);
        }
      });
    };

    // A. NẾU YÊU CẦU REGENERATE: XÓA CÁC TRẬN SCHEDULED CŨ ĐÚNG PHẠM VI LỌC
    if (dto.regenerate) {
      const deleteWhere: any = { season_id: season.id, status: 'SCHEDULED' };
      const csFilter: any = {};
      if (filterCountryId) csFilter.country_id = filterCountryId;
      if (filterCompetitionId) csFilter.competition_id = filterCompetitionId;
      if (Object.keys(csFilter).length > 0) {
        deleteWhere.competition_seasons = csFilter;
      }
      if (filterCompSeasonId) {
        deleteWhere.competition_season_id = filterCompSeasonId;
      }
      await this.prisma.matches.deleteMany({ where: deleteWhere });
      teamDailyLoad.clear();
    }

    await loadExistingScheduledMatches();

    // =========================================================================
    // 1. FULL LỊCH GIẢI LEAGUE (TẤT CẢ TIER 1..5 Ở TẤT CẢ QUỐC GIA)
    // =========================================================================
    const whereLeagueCS: any = {
      season_id: season.id,
      competitions: { competition_type: 'DOMESTIC_LEAGUE' },
    };
    if (filterCompSeasonId) whereLeagueCS.id = filterCompSeasonId;
    if (filterCompetitionId) whereLeagueCS.competition_id = filterCompetitionId;
    if (filterCountryId) whereLeagueCS.country_id = filterCountryId;

    const leagueCompSeasons = await this.prisma.competition_seasons.findMany({
      where: whereLeagueCS,
      include: {
        competition_stages: {
          include: {
            stage_groups: { orderBy: { order_no: 'asc' } },
            stage_teams: { where: { status: 'ACTIVE' }, select: { club_id: true, group_id: true } },
          },
        },
        competitions: { select: { tier: true } },
      },
    });

    const allLeagueMatches: any[] = [];
    for (const cs of leagueCompSeasons) {
      for (const stage of cs.competition_stages) {
        const groups = (stage as any).stage_groups?.length > 0
          ? (stage as any).stage_groups
          : [await this.ensureStageGroup(stage.id)];

        for (const group of groups) {
          const clubIds = stage.stage_teams
            .filter((st: any) => !st.group_id || st.group_id === group.id)
            .map((st) => st.club_id)
            .filter((id): id is bigint => id !== null);

          if (clubIds.length < 2) continue;

          // Bỏ qua nếu đã có trận đấu rồi trong group này (trừ khi regenerate)
          if (!dto.regenerate) {
            const matchCount = await this.prisma.matches.count({
              where: { competition_season_id: cs.id, stage_id: stage.id, group_id: group.id },
            });
            if (matchCount > 0) continue;
          }

          const pairings = this.generateBergerPairings(clubIds);
          const maxRound = Math.max(...pairings.map((p) => p.round));
          const roundDays = this.getLeagueRoundDays(clubIds.length, maxRound);
          const rounds = new Map<number, any>();
          for (let roundNo = 1; roundNo <= maxRound; roundNo++) {
            const seasonDay = roundDays[roundNo - 1] || this.leagueSeasonDays[this.leagueSeasonDays.length - 1];
            const round = await this.ensureStageRound(stage.id, season, roundNo, seasonDay, `Round ${roundNo}`);
            rounds.set(roundNo, round);
          }

          for (const p of pairings) {
            const seasonDay = roundDays[p.round - 1] || this.leagueSeasonDays[this.leagueSeasonDays.length - 1];
            const matchDate = this.getSeasonDate(season, seasonDay);
            const homeId = p.home;
            const awayId = p.away;
            const sId = stadiumMap.get(homeId.toString()) || null;
            const country = clubCountryMap.get(homeId.toString());

            this.reserveMatchDay(teamDailyLoad, seasonDay, homeId, awayId);

            allLeagueMatches.push({
              competition_season_id: cs.id,
              stage_id: stage.id,
              round_id: rounds.get(p.round)?.id,
              group_id: group.id,
              season_id: season.id,
              season_day: seasonDay,
              ...getMatchScheduleFromLocalSlot(
                this.leagueLocalKickoffSlots,
                Number(homeId + awayId + BigInt(p.round)),
                country,
                matchDate,
              ),
              home_club_id: homeId,
              away_club_id: awayId,
              stadium_id: sId,
              status: 'SCHEDULED',
              match_type: 'COMPETITIVE' as any,
              result_type: 'REGULAR' as any,
            });
          }
        }
      }
    }

    if (allLeagueMatches.length > 0) {
      for (let i = 0; i < allLeagueMatches.length; i += BATCH_SIZE) {
        await this.prisma.matches.createMany({ data: allLeagueMatches.slice(i, i + BATCH_SIZE) });
      }
      totalLeagueMatches = allLeagueMatches.length;
    }

    // Danh sách quốc gia cần xử lý cúp
    const countryWhere: any = {};
    if (dto.countryId) countryWhere.id = BigInt(dto.countryId);
    const countries = await this.prisma.countries.findMany({ where: countryWhere, select: { id: true, name: true } });

    // =========================================================================
    // 2. SIÊU CÚP QUỐC GIA (DOMESTIC_SUPER_CUP - DAY 3 MỞ MÀN MÙA GIẢI)
    // =========================================================================
    if (!filterCompSeasonId && (!filterCompetitionId || filterCompetitionId === 7n)) {
      const superCupMatches: any[] = [];
      for (const c of countries) {
        const topClubs = await this.prisma.clubs.findMany({
          where: { world_id: season.world_id, country_id: c.id, current_competition_id: 1n },
          take: 2,
          orderBy: { reputation: 'desc' },
        });

        if (topClubs.length === 2) {
          let cs = await this.prisma.competition_seasons.findFirst({
            where: { competition_id: 7n, season_id: season.id, country_id: c.id },
          });
          if (!cs) {
            cs = await this.prisma.competition_seasons.create({
              data: {
                competition_id: 7n,
                season_id: season.id,
                country_id: c.id,
                name: `${c.name} Super Cup`,
                status: 'ACTIVE',
              },
            });
          }

          let stage = await this.prisma.competition_stages.findFirst({
            where: { competition_season_id: cs.id },
          });
          if (!stage) {
            stage = await this.prisma.competition_stages.create({
              data: {
                competition_season_id: cs.id,
                name: 'Super Cup Final',
                stage_type: 'KNOCKOUT',
                order_no: 1,
                status: 'ACTIVE',
              },
            });
          }

          const matchCount = await this.prisma.matches.count({ where: { competition_season_id: cs.id } });
          if (matchCount === 0 || dto.regenerate) {
            const group = await this.ensureStageGroup(stage.id);
            await this.ensureStageParticipants(stage.id, topClubs, group.id, 'Super Cup Berth');
            const seasonDay = 3; // Cố định Day 3 Siêu Cúp Quốc Gia
            const round = await this.ensureStageRound(stage.id, season, 1, seasonDay, 'Final');
            const matchDate = this.getSeasonDate(season, seasonDay);
            this.reserveMatchDay(teamDailyLoad, seasonDay, topClubs[0].id, topClubs[1].id);
            superCupMatches.push({
              competition_season_id: cs.id,
              stage_id: stage.id,
              round_id: round.id,
              group_id: group.id,
              season_id: season.id,
              season_day: seasonDay,
              ...getMatchScheduleFromLocalSlot(
                this.cupLocalKickoffSlots,
                Number(topClubs[0].id + topClubs[1].id),
                clubCountryMap.get(topClubs[0].id.toString()),
                matchDate,
              ),
              home_club_id: topClubs[0].id,
              away_club_id: topClubs[1].id,
              stadium_id: stadiumMap.get(topClubs[0].id.toString()) || null,
              status: 'SCHEDULED',
              match_type: 'COMPETITIVE' as any,
              result_type: 'REGULAR' as any,
            });
          }
        }
      }

      if (superCupMatches.length > 0) {
        await this.prisma.matches.createMany({ data: superCupMatches });
        totalSuperCupMatches = superCupMatches.length;
      }
    }

    // =========================================================================
    // 3. CÚP QUỐC GIA (DOMESTIC_CUP - VÒNG 1 KNOCKOUT - DAY 6)
    // =========================================================================
    if (!filterCompSeasonId && (!filterCompetitionId || filterCompetitionId === 6n)) {
      const cupMatches: any[] = [];
      for (const c of countries) {
        let tier4Clubs = await this.prisma.clubs.findMany({
          where: { world_id: season.world_id, country_id: c.id, current_competition_id: 4n },
          select: { id: true, name: true, country_id: true, reputation: true },
          orderBy: { id: 'asc' },
        });

        // Fallback nếu chưa gán current_competition_id: lấy 128 CLB có thứ hạng thấp nhất (hạng 113-240)
        if (tier4Clubs.length < 128) {
          tier4Clubs = await this.prisma.clubs.findMany({
            where: { world_id: season.world_id, country_id: c.id },
            skip: 112,
            take: 128,
            select: { id: true, name: true, country_id: true, reputation: true },
            orderBy: { reputation: 'desc' },
          });
        }

        if (tier4Clubs.length >= 2) {
          let cs = await this.prisma.competition_seasons.findFirst({
            where: { competition_id: 6n, season_id: season.id, country_id: c.id },
          });
          if (!cs) {
            cs = await this.prisma.competition_seasons.create({
              data: {
                competition_id: 6n,
                season_id: season.id,
                country_id: c.id,
                name: `${c.name} Cup`,
                status: 'ACTIVE',
              },
            });
          }

          let stage = await this.prisma.competition_stages.findFirst({
            where: { competition_season_id: cs.id },
          });
          if (!stage) {
            stage = await this.prisma.competition_stages.create({
              data: {
                competition_season_id: cs.id,
                name: 'National Cup (Knockout Stage)',
                stage_type: 'KNOCKOUT',
                order_no: 1,
                status: 'ACTIVE',
              },
            });
          }

          const matchCount = await this.prisma.matches.count({ where: { competition_season_id: cs.id } });
          if (matchCount === 0 || dto.regenerate) {
            const group = await this.ensureStageGroup(stage.id, 'Main Bracket', 'MAIN', 1);
            await this.ensureStageParticipants(stage.id, tier4Clubs, group.id, 'Domestic Cup Entry');

            // Khởi tạo trước 9 rounds chuẩn Master Calendar cho Cúp Quốc Gia
            const cupRoundsSpec = [
              { roundNo: 1, day: 4, name: 'Round 1 (Tier 4)' },
              { roundNo: 2, day: 7, name: 'Round 2 (+ Tier 3)' },
              { roundNo: 3, day: 10, name: 'Round 3 (+ Tier 2)' },
              { roundNo: 4, day: 13, name: 'Round 4 (+ Tier 1 - Round of 64)' },
              { roundNo: 5, day: 16, name: 'Round of 32' },
              { roundNo: 6, day: 21, name: 'Round of 16' },
              { roundNo: 7, day: 24, name: 'Quarter-finals' },
              { roundNo: 8, day: 27, name: 'Semi-finals' },
              { roundNo: 9, day: 33, name: 'Final' },
            ];
            const round1 = await this.ensureStageRound(stage.id, season, 1, 4, 'Round 1 (Tier 4)');
            for (let rIdx = 1; rIdx < cupRoundsSpec.length; rIdx++) {
              await this.ensureStageRound(stage.id, season, cupRoundsSpec[rIdx].roundNo, cupRoundsSpec[rIdx].day, cupRoundsSpec[rIdx].name);
            }

            const seasonDay = 4; // Cố định Day 4 cho Vòng 1 Cúp QG (128 CLB Tier 4 -> 64 trận)
            const matchDate = this.getSeasonDate(season, seasonDay);
            const numMatches = Math.floor(tier4Clubs.length / 2);

            for (let i = 0; i < numMatches; i++) {
              const home = tier4Clubs[i];
              const away = tier4Clubs[tier4Clubs.length - 1 - i];
              this.reserveMatchDay(teamDailyLoad, seasonDay, home.id, away.id);
              cupMatches.push({
                competition_season_id: cs.id,
                stage_id: stage.id,
                round_id: round1.id,
                group_id: group.id,
                season_id: season.id,
                season_day: seasonDay,
                ...getMatchScheduleFromLocalSlot(
                  this.cupLocalKickoffSlots,
                  i + Number(home.id + away.id),
                  clubCountryMap.get(home.id.toString()),
                  matchDate,
                ),
                home_club_id: home.id,
                away_club_id: away.id,
                stadium_id: stadiumMap.get(home.id.toString()) || null,
                status: 'SCHEDULED',
                match_type: 'COMPETITIVE' as any,
                result_type: 'REGULAR' as any,
              });
            }
          }
        }
      }

      if (cupMatches.length > 0) {
        for (let i = 0; i < cupMatches.length; i += BATCH_SIZE) {
          await this.prisma.matches.createMany({ data: cupMatches.slice(i, i + BATCH_SIZE) });
        }
        totalCupMatches = cupMatches.length;
      }
    }

    // =========================================================================
    // 4. VÒNG BẢNG CÚP CHÂU LỤC C1, C2, C3 (6 LƯỢT TRẬN VÒNG BẢNG - DAYS 5, 11, 17, 23, 29, 35)
    // =========================================================================
    if (
      !filterCountryId &&
      (!filterCompetitionId || filterCompetitionId === 8n || filterCompetitionId === 9n || filterCompetitionId === 10n)
    ) {
      // Continental Group Stage (6 matchdays): Days [5, 9, 13, 17, 23, 26]
    const contCupDays = [5, 8, 11, 14, 17, 22];
      const contMatches: any[] = [];
      const whereContinentalCS: any = {
        season_id: season.id,
        competitions: {
          competition_type: {
            in: ['CONTINENTAL_CLUB_C1', 'CONTINENTAL_CLUB_C2', 'CONTINENTAL_CLUB_C3'],
          },
        },
      };
      if (dto.competitionId) whereContinentalCS.competition_id = BigInt(dto.competitionId);
      if (dto.competitionSeasonId) whereContinentalCS.id = BigInt(dto.competitionSeasonId);

      const continentalCompSeasons = await this.prisma.competition_seasons.findMany({
        where: whereContinentalCS,
        include: {
          competition_stages: {
            include: {
              stage_groups: { orderBy: { order_no: 'asc' } },
              stage_teams: { where: { status: 'ACTIVE' }, orderBy: { seed: 'asc' } },
            },
          },
        },
      });

      for (const cs of continentalCompSeasons) {
        const stage = cs.competition_stages[0];
        if (!stage) continue;

        const matchCount = await this.prisma.matches.count({ where: { competition_season_id: cs.id } });
        if (matchCount > 0 && !dto.regenerate) continue;

        const groups = stage.stage_groups.length > 0
          ? stage.stage_groups
          : [await this.ensureStageGroup(stage.id)];

        const rounds = new Map<number, any>();
        for (let roundNo = 1; roundNo <= contCupDays.length; roundNo++) {
          const round = await this.ensureStageRound(stage.id, season, roundNo, contCupDays[roundNo - 1], `Matchday ${roundNo}`);
          rounds.set(roundNo, round);
        }

        // Đảm bảo Knockout Stage và các rounds đã được khởi tạo
        let knockoutStage: any = cs.competition_stages.find((s) => s.stage_type === 'KNOCKOUT');
        if (!knockoutStage) {
          knockoutStage = await this.prisma.competition_stages.create({
            data: {
              competition_season_id: cs.id,
              name: 'Knockout Stage',
              stage_type: 'KNOCKOUT',
              order_no: 2,
              status: 'ACTIVE',
            },
          });
        }
        const contKnockoutRoundsSpec = [
          { roundNo: 1, day: 25, name: 'Round of 16 - 1st Leg' },
          { roundNo: 2, day: 26, name: 'Round of 16 - 2nd Leg' },
          { roundNo: 3, day: 28, name: 'Quarter-finals - 1st Leg' },
          { roundNo: 4, day: 29, name: 'Quarter-finals - 2nd Leg' },
          { roundNo: 5, day: 31, name: 'Semi-finals - 1st Leg' },
          { roundNo: 6, day: 32, name: 'Semi-finals - 2nd Leg' },
          { roundNo: 7, day: 34, name: 'Continental Cup Final' },
        ];
        for (const r of contKnockoutRoundsSpec) {
          await this.ensureStageRound(knockoutStage.id, season, r.roundNo, r.day, r.name);
        }

        for (const group of groups) {
          const groupClubIds = stage.stage_teams
            .filter((st) => st.group_id === group.id)
            .map((st) => st.club_id)
            .filter((id): id is bigint => id !== null);

          if (groupClubIds.length < 2) continue;

          const pairings = this.generateBergerPairings(groupClubIds);
          for (const p of pairings) {
            const matchDay = contCupDays[p.round - 1] || contCupDays[0];
            this.reserveMatchDay(teamDailyLoad, matchDay, p.home, p.away);
            contMatches.push({
              competition_season_id: cs.id,
              stage_id: stage.id,
              round_id: rounds.get(p.round)?.id,
              group_id: group.id,
              season_id: season.id,
              season_day: matchDay,
              ...getMatchScheduleFromLocalSlot(
                this.cupLocalKickoffSlots,
                Number(p.home + p.away + BigInt(p.round)),
                clubCountryMap.get(p.home.toString()),
                this.getSeasonDate(season, matchDay),
              ),
              home_club_id: p.home,
              away_club_id: p.away,
              stadium_id: stadiumMap.get(p.home.toString()) || null,
              status: 'SCHEDULED',
              match_type: 'COMPETITIVE' as any,
              result_type: 'REGULAR' as any,
            });
          }
        }
      }

      if (contMatches.length > 0) {
        for (let i = 0; i < contMatches.length; i += BATCH_SIZE) {
          await this.prisma.matches.createMany({ data: contMatches.slice(i, i + BATCH_SIZE) });
        }
        totalContMatches = contMatches.length;
      }
    }

    // =========================================================================
    // 5. CÚP TRẺ U21 QUỐC NỘI (DOMESTIC_YOUTH_CUP - HYBRID: VÒNG BẢNG DAY 7, 12, 17)
    // =========================================================================
    if (!filterCompSeasonId && (!filterCompetitionId || filterCompetitionId === 13n)) {
      const youthMatches: any[] = [];
      const youthGroupDays = [7, 12, 17];
      const groupLetters = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];

      for (const c of countries) {
        // Lấy Top 32 CLB tham gia theo Cấp độ Học viện trẻ (Youth Academy) + Danh tiếng CLB (Reputation)
        const clubs32 = await this.getTopYouthClubsByCountry(c.id, 32);

        if (clubs32.length >= 32) {
          let cs = await this.prisma.competition_seasons.findFirst({
            where: { competition_id: 13n, season_id: season.id, country_id: c.id },
          });
          if (!cs) {
            cs = await this.prisma.competition_seasons.create({
              data: {
                competition_id: 13n,
                season_id: season.id,
                country_id: c.id,
                name: `${c.name} U21 Cup`,
                status: 'ACTIVE',
              },
            });
          }

          // Stage 1: Vòng Bảng (GROUP - 8 Bảng A..H)
          let stage = await this.prisma.competition_stages.findFirst({
            where: { competition_season_id: cs.id, stage_type: 'GROUP' },
          });
          if (!stage) {
            stage = await this.prisma.competition_stages.create({
              data: {
                competition_season_id: cs.id,
                name: 'Group Stage',
                stage_type: 'GROUP',
                order_no: 1,
                status: 'ACTIVE',
              },
            });
          }

          // Stage 2: Vòng Knockout (KNOCKOUT - Tứ kết, Bán kết, Chung kết)
          let knockoutStage = await this.prisma.competition_stages.findFirst({
            where: { competition_season_id: cs.id, stage_type: 'KNOCKOUT' },
          });
          if (!knockoutStage) {
            knockoutStage = await this.prisma.competition_stages.create({
              data: {
                competition_season_id: cs.id,
                name: 'Knockout Stage',
                stage_type: 'KNOCKOUT',
                order_no: 2,
                status: 'ACTIVE',
              },
            });
          }

          // Khởi tạo trước các rounds cho Vòng Knockout (Vòng 1/8 Day 20, Tứ kết Day 23, Bán kết Day 27, Chung kết Day 33)
          const youthKnockoutRoundsSpec = [
            { roundNo: 1, day: 20, name: 'Round of 16' },
            { roundNo: 2, day: 23, name: 'Quarter-finals' },
            { roundNo: 3, day: 27, name: 'Semi-finals' },
            { roundNo: 4, day: 33, name: 'Youth Cup Final' },
          ];
          for (const r of youthKnockoutRoundsSpec) {
            await this.ensureStageRound(knockoutStage.id, season, r.roundNo, r.day, r.name);
          }

          // Khởi tạo các rounds cho Vòng Bảng
          const groupRounds = new Map<number, any>();
          for (let rNo = 1; rNo <= youthGroupDays.length; rNo++) {
            const round = await this.ensureStageRound(
              stage.id,
              season,
              rNo,
              youthGroupDays[rNo - 1],
              `Group Stage - Matchday ${rNo}`,
            );
            groupRounds.set(rNo, round);
          }

          const matchCount = await this.prisma.matches.count({ where: { competition_season_id: cs.id } });
          if (matchCount === 0 || dto.regenerate) {
            // Phân bổ 32 đội vào 8 bảng A..H theo nhóm hạt giống cân bằng (Snake draft)
            const groupsClubs: Array<typeof clubs32> = Array.from({ length: 8 }, () => []);
            for (let i = 0; i < clubs32.length; i++) {
              const potIdx = Math.floor(i / 8);
              const posInPot = i % 8;
              const gIdx = potIdx % 2 === 0 ? posInPot : 7 - posInPot;
              groupsClubs[gIdx].push(clubs32[i]);
            }

            for (let gIdx = 0; gIdx < 8; gIdx++) {
              const letter = groupLetters[gIdx];
              const group = await this.ensureStageGroup(stage.id, `Group ${letter}`, `GROUP_${letter}`, gIdx + 1);
              await this.ensureStageParticipants(stage.id, groupsClubs[gIdx], group.id, 'Youth Cup Group Entry');

              const groupClubIds = groupsClubs[gIdx].map((cl) => cl.id);
              const pairings = this.generateBergerPairings(groupClubIds, { doubleRoundRobin: false });

              for (const p of pairings) {
                const matchDay = youthGroupDays[p.round - 1];
                const roundObj = groupRounds.get(p.round);
                if (!matchDay || !roundObj) {
                  throw new BadRequestException(`Vòng bảng U21 có lượt đấu ${p.round} ngoài lịch 3 lượt đã cấu hình`);
                }
                this.reserveMatchDay(teamDailyLoad, matchDay, p.home, p.away);
                youthMatches.push({
                  competition_season_id: cs.id,
                  stage_id: stage.id,
                  round_id: roundObj.id,
                  group_id: group.id,
                  season_id: season.id,
                  season_day: matchDay,
                  ...getMatchScheduleFromLocalSlot(
                    this.youthLocalKickoffSlots,
                    gIdx + Number(p.home + p.away + BigInt(p.round)),
                    clubCountryMap.get(p.home.toString()),
                    this.getSeasonDate(season, matchDay),
                  ),
                  home_club_id: p.home,
                  away_club_id: p.away,
                  stadium_id: stadiumMap.get(p.home.toString()) || null,
                  status: 'SCHEDULED',
                  match_type: 'COMPETITIVE' as any,
                  result_type: 'REGULAR' as any,
                });
              }
            }
          }
        }
      }

      if (youthMatches.length > 0) {
        for (let i = 0; i < youthMatches.length; i += BATCH_SIZE) {
          await this.prisma.matches.createMany({ data: youthMatches.slice(i, i + BATCH_SIZE) });
        }
        totalYouthMatches = youthMatches.length;
      }
    }

    const grandTotal = totalLeagueMatches + totalSuperCupMatches + totalCupMatches + totalContMatches + totalYouthMatches;

    return {
      message: `Sinh thành công tổng cộng ${grandTotal.toLocaleString()} trận đấu vào Day 1 cho Mùa ${season.season_number}`,
      seasonId: season.id.toString(),
      seasonNumber: season.season_number,
      breakdown: {
        leagueMatches: totalLeagueMatches,
        superCupMatches: totalSuperCupMatches,
        domesticCupMatches: totalCupMatches,
        continentalGroupStageMatches: totalContMatches,
        youthCupMatches: totalYouthMatches,
        totalMatches: grandTotal,
      },
      matchesGenerated: grandTotal,
    };
  }


  async initializeNewSeason(dto: InitializeSeasonDto, continentalQualifications: any[] = []) {
    const worldId = dto.worldId ? BigInt(dto.worldId) : 1n;

    // 1. Lấy mùa giải hiện tại
    const currentSeason = await this.prisma.seasons.findFirst({
      where: { world_id: worldId },
      orderBy: { season_number: 'desc' },
    });

    let targetSeason: any = null;

    if (!currentSeason) {
      // Tạo Season 1 đầu tiên nếu chưa có mùa nào
      targetSeason = await this.prisma.seasons.create({
        data: {
          world_id: worldId,
          name: 'Season 1',
          season_number: 1,
          total_days: 36,
          current_day: 1,
          start_date: new Date(),
          status: 'ACTIVE',
          is_transfer_window_open: true,
        },
      });
    } else if (dto.seasonNumber && dto.seasonNumber > currentSeason.season_number) {
      // Tạo season mới theo yêu cầu số mùa
      const prevDays = currentSeason.total_days || 36;
      targetSeason = await this.prisma.seasons.create({
        data: {
          world_id: worldId,
          name: `Season ${dto.seasonNumber}`,
          season_number: dto.seasonNumber,
          total_days: prevDays,
          current_day: 1,
          start_date: new Date(currentSeason.start_date.getTime() + prevDays * 24 * 60 * 60 * 1000),
          status: 'ACTIVE',
          is_transfer_window_open: true,
        },
      });
    } else {
      targetSeason = currentSeason;
    }

    await this.ensureServerTimeline(worldId, targetSeason);
    await this.academyService.initializeSeason(targetSeason.id);
    await this.ensurePlayerStatisticsForSeason(targetSeason.id, worldId);

    // 2. Phân loại giải đấu: Quốc nội (Domestic Tiers 1..5) và Châu lục (Continental C1, C2, C3)
    const domesticComps = await this.prisma.competitions.findMany({
      where: { scope: 'DOMESTIC', competition_type: 'DOMESTIC_LEAGUE', tier: { in: [1, 2, 3, 4, 5] } },
      orderBy: { tier: 'asc' },
    });

    const domesticCupComps = await this.prisma.competitions.findMany({
      where: {
        scope: 'DOMESTIC',
        competition_type: { in: ['DOMESTIC_CUP', 'DOMESTIC_SUPER_CUP', 'DOMESTIC_YOUTH_CUP'] },
      },
      orderBy: { id: 'asc' },
    });

    const continentalComps = await this.prisma.competitions.findMany({
      where: {
        scope: 'CONTINENTAL',
        competition_type: { in: ['CONTINENTAL_CLUB_C1', 'CONTINENTAL_CLUB_C2', 'CONTINENTAL_CLUB_C3'] },
      },
      orderBy: { id: 'asc' },
    });

    // Lấy danh sách các quốc gia cần khởi tạo
    const whereCountry: any = {};
    if (dto.countryId) {
      whereCountry.id = BigInt(dto.countryId);
    }
    const countries = await this.prisma.countries.findMany({
      where: whereCountry,
      select: { id: true, name: true, confederation_id: true },
    });

    let activatedCompSeasons = 0;
    let enrolledClubsCount = 0;
    const compSeasonKey = (competitionId: bigint, countryId: bigint | null, confederationId: bigint | null) =>
      `${competitionId.toString()}:${countryId?.toString() ?? 'null'}:${confederationId?.toString() ?? 'null'}`;
    const ensureCompetitionSeasonBatch = async (
      where: any,
      createRows: Prisma.competition_seasonsCreateManyInput[],
    ) => {
      if (createRows.length === 0 && (!where.competition_id?.in?.length || !where.country_id?.in?.length)) {
        return { byKey: new Map<string, any>(), createdCount: 0 };
      }
      const existingRows = await this.prisma.competition_seasons.findMany({
        where,
        orderBy: { id: 'asc' },
      });
      const existingKeys = new Set(existingRows.map((row) => compSeasonKey(row.competition_id, row.country_id, row.confederation_id)));
      const missingRows = createRows.filter(
        (row) => !existingKeys.has(compSeasonKey(BigInt(row.competition_id), row.country_id ? BigInt(row.country_id) : null, row.confederation_id ? BigInt(row.confederation_id) : null)),
      );
      for (let offset = 0; offset < missingRows.length; offset += 250) {
        await this.prisma.competition_seasons.createMany({ data: missingRows.slice(offset, offset + 250) });
      }
      const rows = missingRows.length > 0
        ? await this.prisma.competition_seasons.findMany({ where, orderBy: { id: 'asc' } })
        : existingRows;
      const byKey = new Map<string, any>();
      for (const row of rows) {
        const key = compSeasonKey(row.competition_id, row.country_id, row.confederation_id);
        if (!byKey.has(key)) byKey.set(key, row);
      }
      return { byKey, createdCount: missingRows.length };
    };

    const countryIds = countries.map((country) => country.id);
    const domesticCompSeasonRows: Prisma.competition_seasonsCreateManyInput[] = countries.flatMap((country) =>
      domesticComps.map((comp) => ({
        competition_id: comp.id,
        season_id: targetSeason.id,
        country_id: country.id,
        confederation_id: country.confederation_id,
        name: `${country.name} League ${comp.tier}`,
        status: 'ACTIVE',
      })),
    );
    const domesticCompSeasonBatch = await ensureCompetitionSeasonBatch({
      season_id: targetSeason.id,
      competition_id: { in: domesticComps.map((comp) => comp.id) },
      country_id: { in: countryIds },
    }, domesticCompSeasonRows);
    activatedCompSeasons += domesticCompSeasonBatch.createdCount;

    const domesticCupSeasonRows: Prisma.competition_seasonsCreateManyInput[] = countries.flatMap((country) =>
      domesticCupComps.map((comp) => ({
        competition_id: comp.id,
        season_id: targetSeason.id,
        country_id: country.id,
        confederation_id: country.confederation_id,
        name: comp.competition_type === 'DOMESTIC_SUPER_CUP'
          ? `${country.name} Super Cup`
          : comp.competition_type === 'DOMESTIC_YOUTH_CUP'
            ? `${country.name} U21 Cup`
            : `${country.name} Cup`,
        status: 'ACTIVE',
      })),
    );
    const domesticCupSeasonBatch = await ensureCompetitionSeasonBatch({
      season_id: targetSeason.id,
      competition_id: { in: domesticCupComps.map((comp) => comp.id) },
      country_id: { in: countryIds },
    }, domesticCupSeasonRows);
    activatedCompSeasons += domesticCupSeasonBatch.createdCount;

    // 2a. Khởi tạo giải Quốc nội cho từng quốc gia
    for (const country of countries) {
      for (const comp of domesticComps) {
        const compSeason = domesticCompSeasonBatch.byKey.get(compSeasonKey(comp.id, country.id, country.confederation_id));
        if (!compSeason) continue;

        // Tạo stage chính (Regular Season)
        let stage = await this.prisma.competition_stages.findFirst({
          where: { competition_season_id: compSeason.id },
        });
        if (!stage) {
          stage = await this.prisma.competition_stages.create({
            data: {
              competition_season_id: compSeason.id,
              name: 'Regular Season',
              stage_type: 'LEAGUE',
              order_no: 1,
              status: 'ACTIVE',
            },
          });
        }

        // Lấy danh sách CLB thuộc quốc gia này có current_competition_id = comp.id
        const clubs = await this.prisma.clubs.findMany({
          where: {
            country_id: country.id,
            current_competition_id: comp.id,
          },
          select: { id: true, country_id: true, reputation: true },
          orderBy: { reputation: 'desc' },
        });

        if (clubs.length > 0) {
          const tierGroupsCount: { [tier: number]: number } = { 1: 1, 2: 2, 3: 4, 4: 8 };
          const groupsCount = tierGroupsCount[comp.tier] || 1;
          const groupLetters = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
          const groupSpecs = Array.from({ length: groupsCount }, (_, gIdx) => ({
            name: groupsCount > 1 ? `Group ${groupLetters[gIdx]}` : 'Main Table',
            code: groupsCount > 1 ? `GROUP_${groupLetters[gIdx]}` : 'MAIN',
            orderNo: gIdx + 1,
          }));
          const stageGroups = await this.ensureStageGroupsBatch(stage.id, groupSpecs);

          // Phân bổ CLB đều vào các bảng A, B, C... (mỗi bảng 16 đội)
          const groupsClubs: Array<typeof clubs> = Array.from({ length: groupsCount }, () => []);
          for (let i = 0; i < clubs.length; i++) {
            const roundIdx = Math.floor(i / groupsCount);
            const posInRound = i % groupsCount;
            const gIdx = roundIdx % 2 === 0 ? posInRound : groupsCount - 1 - posInRound;
            groupsClubs[gIdx].push(clubs[i]);
          }

          const participantEntries: Array<{
            clubs: Array<{ id: bigint; country_id: bigint | null }>;
            groupId: bigint | null;
            qualificationSource: string;
          }> = [];
          for (let gIdx = 0; gIdx < groupsCount; gIdx++) {
            const group = stageGroups[gIdx];
            if (!group) continue;

            const thisGroupClubs = groupsClubs[gIdx];
            if (thisGroupClubs.length > 0) {
              participantEntries.push({ clubs: thisGroupClubs, groupId: group.id, qualificationSource: 'Direct Entry' });

              const pairings = this.generateBergerPairings(thisGroupClubs.map((c) => c.id));
              const maxRound = pairings.length > 0 ? Math.max(...pairings.map((p) => p.round)) : 0;
              const roundDays = this.getLeagueRoundDays(thisGroupClubs.length, maxRound);
              await this.ensureStageRoundsBatch(stage.id, targetSeason, Array.from({ length: maxRound }, (_, roundIdx) => ({
                roundNo: roundIdx + 1,
                day: roundDays[roundIdx] || this.leagueSeasonDays[this.leagueSeasonDays.length - 1],
                name: `Round ${roundIdx + 1}`,
              })));
            }
          }
          enrolledClubsCount += await this.ensureStageParticipantsBatch(stage.id, participantEntries);

          // Gán competition_season_qualification_rules bám sát theo thứ hạng châu lục của quốc gia
          await this.assignQualificationRulesForSeason(compSeason.id, comp.id, country.id, country.confederation_id, worldId);
        }
      }
    }

    // 2b. Khởi tạo Cúp Quốc nội, Siêu Cúp và Cúp Trẻ cho từng quốc gia
    for (const country of countries) {
      for (const comp of domesticCupComps) {
        const compSeason = domesticCupSeasonBatch.byKey.get(compSeasonKey(comp.id, country.id, country.confederation_id));
        if (!compSeason) continue;

        let stage = await this.prisma.competition_stages.findFirst({
          where: { competition_season_id: compSeason.id, stage_type: comp.competition_type === 'DOMESTIC_YOUTH_CUP' ? 'GROUP' : 'KNOCKOUT' },
        });

        if (!stage) {
          const stageName =
            comp.competition_type === 'DOMESTIC_SUPER_CUP'
              ? 'Super Cup Final'
              : comp.competition_type === 'DOMESTIC_YOUTH_CUP'
                ? 'Group Stage'
                : 'National Cup (Knockout Stage)';
          const stageType =
            comp.competition_type === 'DOMESTIC_YOUTH_CUP'
              ? 'GROUP'
              : 'KNOCKOUT';

          stage = await this.prisma.competition_stages.create({
            data: {
              competition_season_id: compSeason.id,
              name: stageName,
              stage_type: stageType,
              order_no: 1,
              status: 'ACTIVE',
            },
          });
        }

        const group = await this.ensureStageGroup(stage.id);
        if (comp.competition_type === 'DOMESTIC_SUPER_CUP') {
          const clubs = await this.prisma.clubs.findMany({
            where: { country_id: country.id, current_competition_id: 1n },
            take: 2,
            select: { id: true, country_id: true, reputation: true },
            orderBy: { reputation: 'desc' },
          });
          if (clubs.length > 0) {
            enrolledClubsCount += await this.ensureStageParticipants(stage.id, clubs, group.id, 'Super Cup Berth');
            await this.ensureStageRound(stage.id, targetSeason, 1, 3, 'Final');
          }
        } else if (comp.competition_type === 'DOMESTIC_YOUTH_CUP') {
          // Lấy Top 32 CLB tham gia theo Cấp độ Học viện trẻ (Youth Academy) + Danh tiếng CLB (Reputation)
          const clubs = await this.getTopYouthClubsByCountry(country.id, 32);
          if (clubs.length >= 32) {
            // Phân bổ 32 đội vào 8 bảng A..H (mỗi bảng 4 đội) theo Snake draft
            const groupLetters = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
            const groupsClubs: Array<typeof clubs> = Array.from({ length: 8 }, () => []);
            for (let i = 0; i < clubs.length; i++) {
              const potIdx = Math.floor(i / 8);
              const posInPot = i % 8;
              const gIdx = potIdx % 2 === 0 ? posInPot : 7 - posInPot;
              groupsClubs[gIdx].push(clubs[i]);
            }

            const youthGroups = await this.ensureStageGroupsBatch(stage.id, groupLetters.map((letter, index) => ({
              name: `Group ${letter}`,
              code: `GROUP_${letter}`,
              orderNo: index + 1,
            })));
            const youthParticipantEntries: Array<{
              clubs: Array<{ id: bigint; country_id: bigint | null }>;
              groupId: bigint | null;
              qualificationSource: string;
            }> = [];
            for (let gIdx = 0; gIdx < youthGroups.length; gIdx++) {
              const grp = youthGroups[gIdx];
              if (!grp) continue;
              youthParticipantEntries.push({
                clubs: groupsClubs[gIdx],
                groupId: grp.id,
                qualificationSource: 'Youth Cup Group Entry',
              });
            }
            enrolledClubsCount += await this.ensureStageParticipantsBatch(stage.id, youthParticipantEntries);

            // Tạo 3 rounds vòng bảng (Day 7, 12, 17)
            const youthGroupDays = [7, 12, 17];
            await this.ensureStageRoundsBatch(stage.id, targetSeason, youthGroupDays.map((day, index) => ({
              roundNo: index + 1,
              day,
              name: `Group Stage - Matchday ${index + 1}`,
            })));

            // Khởi tạo trước Stage 2 (Knockout Stage)
            let knockoutStage = await this.prisma.competition_stages.findFirst({
              where: { competition_season_id: compSeason.id, stage_type: 'KNOCKOUT' },
            });
            if (!knockoutStage) {
              knockoutStage = await this.prisma.competition_stages.create({
                data: {
                  competition_season_id: compSeason.id,
                  name: 'Knockout Stage',
                  stage_type: 'KNOCKOUT',
                  order_no: 2,
                  status: 'ACTIVE',
                },
              });
            }
            const youthKnockoutRoundsSpec = [
              { roundNo: 1, day: 20, name: 'Round of 16' },
              { roundNo: 2, day: 23, name: 'Quarter-finals' },
              { roundNo: 3, day: 27, name: 'Semi-finals' },
              { roundNo: 4, day: 33, name: 'Youth Cup Final' },
            ];
            await this.ensureStageRoundsBatch(knockoutStage.id, targetSeason, youthKnockoutRoundsSpec);
          }
        } else {
          // DOMESTIC_CUP: Đăng ký toàn bộ 240 CLB của quốc gia và khởi tạo đủ 9 rounds chuẩn Master Calendar
          const allClubs = await this.prisma.clubs.findMany({
            where: { country_id: country.id },
            select: { id: true, country_id: true, reputation: true },
            orderBy: { reputation: 'desc' },
          });
          if (allClubs.length > 0) {
            enrolledClubsCount += await this.ensureStageParticipants(stage.id, allClubs, group.id, 'Domestic Cup Entry');
            const cupRoundsSpec = [
              { roundNo: 1, day: 4, name: 'Round 1' },
              { roundNo: 2, day: 7, name: 'Round 2' },
              { roundNo: 3, day: 10, name: 'Round 3' },
              { roundNo: 4, day: 13, name: 'Round 4 (Round of 64)' },
              { roundNo: 5, day: 16, name: 'Round of 32' },
              { roundNo: 6, day: 21, name: 'Round of 16' },
              { roundNo: 7, day: 24, name: 'Quarter-finals' },
              { roundNo: 8, day: 27, name: 'Semi-finals' },
              { roundNo: 9, day: 33, name: 'Final' },
            ];
            await this.ensureStageRoundsBatch(stage.id, targetSeason, cupRoundsSpec);
          }
        }

        // Gán competition_season_qualification_rules cho Cúp Quốc Gia / Siêu Cúp
        await this.assignQualificationRulesForSeason(compSeason.id, comp.id, country.id, country.confederation_id, worldId);
      }
    }

    // 2c. Khởi tạo giải Châu lục (Cúp C1, Cúp C2, Cúp C3) theo từng Châu Lục (Confederations)
    const mainConfederations = await this.prisma.confederations.findMany({
      where: { id: { in: [1n, 2n, 3n, 5n] } },
      orderBy: { id: 'asc' },
    });

    for (const confed of mainConfederations) {
      // Nếu dto.countryId được truyền, chỉ khởi tạo Cúp Châu Lục của liên đoàn chứa quốc gia đó
      if (dto.countryId) {
        const ctry = countries.find((c) => c.id.toString() === dto.countryId);
        if (ctry && ctry.confederation_id !== confed.id) {
          continue;
        }
      }

      for (const comp of continentalComps) {
        const qualifiedClubIds = continentalQualifications
          .filter((q) => q.targetCompetitionId === comp.id.toString())
          .map((q) => BigInt(q.clubId));

        // Phương án B: Nếu chưa có danh sách CLB đủ điều kiện vé Châu Lục (như ở Mùa 1), không tổ chức cúp Châu Lục mùa này
        if (qualifiedClubIds.length === 0) {
          continue;
        }

        const levelName = comp.id === 8n ? 'Champions League' : comp.id === 9n ? 'Cup 2' : comp.id === 10n ? 'Cup 3' : comp.name;
        const cupName = `${confed.name} ${levelName}`;

        let compSeason = await this.prisma.competition_seasons.findFirst({
          where: {
            competition_id: comp.id,
            season_id: targetSeason.id,
            confederation_id: confed.id,
          },
        });

        if (!compSeason) {
          compSeason = await this.prisma.competition_seasons.create({
            data: {
              competition_id: comp.id,
              season_id: targetSeason.id,
              country_id: null,
              confederation_id: confed.id,
              name: cupName,
              status: 'ACTIVE',
            },
          });
          activatedCompSeasons++;
        }

        let stage = await this.prisma.competition_stages.findFirst({
          where: { competition_season_id: compSeason.id },
        });
        if (!stage) {
          stage = await this.prisma.competition_stages.create({
            data: {
              competition_season_id: compSeason.id,
              name: 'Group Stage',
              stage_type: 'GROUP',
              order_no: 1,
              status: 'ACTIVE',
            },
          });
        }

        const groupLetters = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
        const groups = await this.ensureStageGroupsBatch(stage.id, groupLetters.map((letter, index) => ({
          name: `Group ${letter}`,
          code: `GROUP_${letter}`,
          orderNo: index + 1,
        })));

        const candidateClubs = await this.prisma.clubs.findMany({
          where: {
            id: { in: qualifiedClubIds },
            countries: {
              OR: [
                { confederation_id: confed.id },
                { confederations_countries_confederation_idToconfederations: { parent_id: confed.id } },
              ],
            },
          },
          take: comp.total_teams > 0 ? comp.total_teams : 32,
          select: { id: true, country_id: true, reputation: true },
          orderBy: { reputation: 'desc' },
        });

        // Gán rule vô địch Cúp Châu Lục
        await this.assignQualificationRulesForSeason(compSeason.id, comp.id, null, confed.id, worldId);

        if (candidateClubs.length > 0) {
          // 100% 32 đội vào thẳng 8 bảng đấu (4 đội / bảng), 0 đá sơ loại
          const tournament32Clubs = candidateClubs.slice(0, 32);
          const groupSize = 4;
          const participantEntries: Array<{
            clubs: Array<{ id: bigint; country_id: bigint | null }>;
            groupId: bigint | null;
            qualificationSource: string;
          }> = [];
          for (let g = 0; g < groups.length; g++) {
            const groupClubs = tournament32Clubs.slice(g * groupSize, g * groupSize + groupSize);
            participantEntries.push({ clubs: groupClubs, groupId: groups[g].id, qualificationSource: 'Continental Berth' });
          }
          enrolledClubsCount += await this.ensureStageParticipantsBatch(stage.id, participantEntries);

          // Vòng bảng 6 lượt: Days [5, 8, 11, 14, 17, 22]
          const contGroupDays = [5, 8, 11, 14, 17, 22];
          await this.ensureStageRoundsBatch(stage.id, targetSeason, contGroupDays.map((day, index) => ({
            roundNo: index + 1,
            day,
            name: `Matchday ${index + 1}`,
          })));

          // Tạo Knockout Stage và 7 rounds loại trực tiếp chuẩn Master Calendar
          let knockoutStage = await this.prisma.competition_stages.findFirst({
            where: { competition_season_id: compSeason.id, stage_type: 'KNOCKOUT' },
          });
          if (!knockoutStage) {
            knockoutStage = await this.prisma.competition_stages.create({
              data: {
                competition_season_id: compSeason.id,
                name: 'Knockout Stage',
                stage_type: 'KNOCKOUT',
                order_no: 2,
                status: 'ACTIVE',
              },
            });
          }
          const contKnockoutRoundsSpec = [
            { roundNo: 1, day: 25, name: 'Round of 16 - 1st Leg' },
            { roundNo: 2, day: 26, name: 'Round of 16 - 2nd Leg' },
            { roundNo: 3, day: 28, name: 'Quarter-finals - 1st Leg' },
            { roundNo: 4, day: 29, name: 'Quarter-finals - 2nd Leg' },
            { roundNo: 5, day: 31, name: 'Semi-finals - 1st Leg' },
            { roundNo: 6, day: 32, name: 'Semi-finals - 2nd Leg' },
            { roundNo: 7, day: 34, name: 'Continental Cup Final' },
          ];
          await this.ensureStageRoundsBatch(knockoutStage.id, targetSeason, contKnockoutRoundsSpec);
        }
      }
    }

    // 4. Nếu bật autoGenerateFixtures, tự động sinh lịch thi đấu
    let matchesGenerated = 0;
    if (dto.autoGenerateFixtures !== false) {
      const fixtureRes = await this.generateSeasonFixtures({
        seasonId: targetSeason.id.toString(),
        countryId: dto.countryId,
      });
      matchesGenerated = fixtureRes.matchesGenerated;
    }

    return {
      message: `Khởi tạo thành công Mùa giải ${targetSeason.season_number} (${targetSeason.name})`,
      season: {
        id: targetSeason.id.toString(),
        name: targetSeason.name,
        seasonNumber: targetSeason.season_number,
        startDate: targetSeason.start_date,
        currentDay: targetSeason.current_day,
        totalDays: targetSeason.total_days,
      },
      activatedCompSeasons,
      enrolledClubsCount,
      matchesGenerated,
    };
  }

  /**
   * Xử lý chuyển giao mùa giải (Season Transition Engine):
   * 1. Quét BXH mùa vừa hoàn tất của các giải Tier 1..5
   * 2. Xử lý Thăng hạng / Xuống hạng giữa các Tier (cập nhật clubs.current_competition_id)
   * 3. Phân bổ suất tham dự Cúp C1 / C2 Châu Lục
   * 4. Lão hóa cầu thủ (age + 1) và reset thẻ phạt
   * 5. Khởi tạo Mùa giải mới & sinh lịch thi đấu
   */


  /**
   * Gán các quy tắc thăng hạng, xuống hạng, và phân bổ suất Cúp Châu Lục (competition_qualification_rules)
   * vào competition_season_qualification_rules bám sát theo thứ hạng châu lục của quốc gia.
   */
  async assignQualificationRulesForSeason(
    compSeasonId: bigint,
    competitionId: bigint,
    countryId: bigint | null,
    confedId: bigint | null,
    worldId?: bigint,
  ): Promise<number> {
    try {
      let applicableRules: any[] = [];

      if (competitionId === 1n && countryId) {
        // Giải VĐQG Tier 1: Lấy rank Hệ số giải VĐQG (LEAGUE_COEFFICIENT)
        const countryRankInfo = await this.prisma.country_rankings.findFirst({
          where: {
            country_id: countryId,
            ranking_type: 'LEAGUE_COEFFICIENT',
            ...(worldId ? { world_id: worldId } : {}),
          },
          orderBy: { ranking_date: 'desc' },
        });
        const cRank = countryRankInfo?.rank || 1;

        applicableRules = await this.prisma.competition_qualification_rules.findMany({
          where: {
            competition_id: 1n,
            country_rank_min: { lte: cRank },
            country_rank_max: { gte: cRank },
          },
        });
      } else {
        // Các giải Tier 2..5, Cúp Quốc Gia, Siêu Cúp, Cúp C1, C2, C3
        applicableRules = await this.prisma.competition_qualification_rules.findMany({
          where: {
            competition_id: competitionId,
          },
        });
      }

      for (let offset = 0; offset < applicableRules.length; offset += 250) {
        const rows = applicableRules.slice(offset, offset + 250).map((rule) => ({
          competition_season_id: compSeasonId,
          rule_id: rule.id,
        }));
        await this.prisma.competition_season_qualification_rules.createMany({ data: rows, skipDuplicates: true });
      }
      return applicableRules.length;
    } catch (err) {
      this.logger.warn(`[assignQualificationRulesForSeason] compSeasonId=${compSeasonId} error:`, err);
      return 0;
    }
  }

  /**
   * Tính toán số suất dự Cúp Châu Lục (C1/C2/C3) theo mã liên đoàn và thứ hạng quốc gia trong liên đoàn.
   */
  private computeContinentalSlotsByRank(confedCode: string, rank: number): {
    c1: number;
    c2: number;
    c3: number;
    isQualifyingC3: boolean;
  } {
    const safeRank = Math.max(1, Math.trunc(Number(rank) || 1));

    // LIÊN ĐOÀN 16 QUỐC GIA (AMERICAS: 16 QG, CAF: 16 QG): 4 nhóm hạt giống
    // 32 C1, 32 C2, 32 C3 vào thẳng Vòng Bảng (0 sơ loại)
    if (confedCode === 'AMERICAS' || confedCode === 'CONMEBOL' || confedCode === 'CAF') {
      if (safeRank <= 4) return { c1: 3, c2: 2, c3: 2, isQualifyingC3: false };
      if (safeRank <= 8) return { c1: 2, c2: 2, c3: 2, isQualifyingC3: false };
      if (safeRank <= 12) return { c1: 2, c2: 2, c3: 2, isQualifyingC3: false };
      return { c1: 1, c2: 2, c3: 2, isQualifyingC3: false };
    }

    // LIÊN ĐOÀN 32 QUỐC GIA (UEFA: 32 QG, AFC: 32 QG)
    if (safeRank <= 4) return { c1: 3, c2: 2, c3: 1, isQualifyingC3: false };
    if (safeRank <= 10) return { c1: 2, c2: 2, c3: 1, isQualifyingC3: false };
    if (safeRank <= 18) return { c1: 1, c2: 1, c3: 1, isQualifyingC3: false };
    if (safeRank <= 22) return { c1: 0, c2: 1, c3: 1, isQualifyingC3: false };
    return { c1: 0, c2: 0, c3: 1, isQualifyingC3: false };
  }

  /**
   * Lấy danh sách các liên đoàn châu lục cấp 1 (UEFA, AMERICAS, AFC, CAF) và
   * bảng xếp hạng Hệ số Quốc gia (`LEAGUE_COEFFICIENT`) kèm số suất dự C1/C2/C3 của liên đoàn đang xem.
   */
  async getConfederationRankings(countryId?: string, confederationId?: string, worldId?: bigint) {
    let resolvedWorldId = worldId;
    if (!resolvedWorldId) {
      const timeline = await this.prisma.server_timeline.findFirst({
        orderBy: { world_id: 'asc' },
        select: { world_id: true },
      });
      resolvedWorldId = timeline?.world_id ?? 1n;
    }

    const topConfeds = await this.prisma.confederations.findMany({
      where: { parent_id: null },
      orderBy: [{ reputation: 'desc' }, { id: 'asc' }],
    });

    const allConfedIds = topConfeds.map((c) => c.id);
    const confedCountries = await this.prisma.countries.findMany({
      where: { confederation_id: { in: allConfedIds } },
      select: { id: true, code: true, name: true, flag_url: true, confederation_id: true },
      orderBy: { id: 'asc' },
    });

    // Latest LEAGUE_COEFFICIENT snapshot date for this world (avoids scanning full multi-season history)
    const latestRankingDateRow = await this.prisma.country_rankings.findFirst({
      where: {
        world_id: resolvedWorldId,
        ranking_type: 'LEAGUE_COEFFICIENT',
      },
      orderBy: [{ ranking_date: 'desc' }, { id: 'desc' }],
      select: { ranking_date: true },
    });

    const rankingRows = latestRankingDateRow
      ? await this.prisma.country_rankings.findMany({
          where: {
            world_id: resolvedWorldId,
            ranking_type: 'LEAGUE_COEFFICIENT',
            ranking_date: latestRankingDateRow.ranking_date,
          },
          orderBy: [{ id: 'desc' }],
          select: { country_id: true, rank: true, previous_rank: true, points: true },
        })
      : [];
    const latestRankingByCountry = new Map<string, { rank: number; previousRank: number | null; points: number }>();
    for (const row of rankingRows) {
      const key = row.country_id.toString();
      if (!latestRankingByCountry.has(key)) {
        latestRankingByCountry.set(key, {
          rank: Number(row.rank) || 0,
          previousRank: row.previous_rank != null && Number(row.previous_rank) > 0 ? Number(row.previous_rank) : null,
          points: Number(row.points) || 0,
        });
      }
    }

    // Group countries by confederation and pick a top representative country per confederation
    const countriesByConfed = new Map<string, typeof confedCountries>();
    for (const country of confedCountries) {
      if (!country.confederation_id) continue;
      const key = country.confederation_id.toString();
      const list = countriesByConfed.get(key) || [];
      list.push(country);
      countriesByConfed.set(key, list);
    }

    const confederationsList = topConfeds
      .filter((c) => (countriesByConfed.get(c.id.toString())?.length ?? 0) > 0)
      .map((c) => {
        const list = [...(countriesByConfed.get(c.id.toString()) || [])];
        list.sort((a, b) => {
          const ra = latestRankingByCountry.get(a.id.toString());
          const rb = latestRankingByCountry.get(b.id.toString());
          const pa = ra?.points ?? -1;
          const pb = rb?.points ?? -1;
          if (pb !== pa) return pb - pa;
          const rka = ra?.rank || 9999;
          const rkb = rb?.rank || 9999;
          if (rka !== rkb) return rka - rkb;
          return a.name.localeCompare(b.name);
        });
        return {
          id: c.id.toString(),
          code: c.code,
          name: c.name,
          short_name: c.short_name || c.code,
          continent: c.continent || '',
          countryCount: list.length,
          representativeCountryId: list[0]?.id.toString() || '1',
        };
      });

    // Determine active confederation
    let activeConfedId: string | null = confederationId || null;
    if (!activeConfedId && countryId) {
      const viewingCountry = await this.prisma.countries.findUnique({
        where: { id: BigInt(countryId) },
        select: { confederation_id: true },
      });
      activeConfedId = viewingCountry?.confederation_id?.toString() ?? null;
    }
    const activeConfed =
      confederationsList.find((c) => c.id === activeConfedId) || confederationsList[0] || null;

    if (!activeConfed) {
      return {
        confederation: null,
        confederations: [],
        rankings: [],
      };
    }

    const activeCountries = [...(countriesByConfed.get(activeConfed.id) || [])];
    activeCountries.sort((a, b) => {
      const ra = latestRankingByCountry.get(a.id.toString());
      const rb = latestRankingByCountry.get(b.id.toString());
      const pa = ra?.points ?? -1;
      const pb = rb?.points ?? -1;
      if (pb !== pa) return pb - pa;
      const rka = ra?.rank || 9999;
      const rkb = rb?.rank || 9999;
      if (rka !== rkb) return rka - rkb;
      return a.name.localeCompare(b.name);
    });

    const rankings = activeCountries.map((country, idx) => {
      const confedRank = idx + 1;
      const rankingRow = latestRankingByCountry.get(country.id.toString());
      const slots = this.computeContinentalSlotsByRank(activeConfed.code, confedRank);
      return {
        confedRank,
        worldRank: rankingRow?.rank || null,
        previousRank: rankingRow?.previousRank ?? null,
        country: {
          id: country.id.toString(),
          code: country.code,
          name: country.name,
          flag_url: country.flag_url,
        },
        points: rankingRow?.points ?? 0,
        slots: {
          c1: slots.c1,
          c2: slots.c2,
          c3: slots.c3,
          total: slots.c1 + slots.c2 + slots.c3,
        },
      };
    });

    return {
      confederation: activeConfed,
      confederations: confederationsList,
      rankings,
    };
  }

  /**
   * Tính toán số suất tham dự Cúp Châu Lục (C1, C2, C3) cho từng quốc gia
   * dựa trên thứ hạng Hệ số giải VĐQG (LEAGUE_COEFFICIENT) trong liên đoàn châu lục.
   */
  async getContinentalSlotsByCountry(countryId: bigint, worldId?: bigint): Promise<{
    c1: number;
    c2: number;
    c3: number;
    isQualifyingC3: boolean;
    rank: number;
    confedCode: string;
  }> {
    const country = await this.prisma.countries.findUnique({
      where: { id: countryId },
      include: {
        confederations_countries_confederation_idToconfederations: true,
        country_rankings: {
          where: {
            ranking_type: 'LEAGUE_COEFFICIENT',
            ...(worldId ? { world_id: worldId } : {}),
          },
          orderBy: { ranking_date: 'desc' },
          take: 1,
        },
      },
    });

    const confed = country?.confederations_countries_confederation_idToconfederations;
    const confedCode = confed?.code || 'UEFA';
    const rank = country?.country_rankings?.[0]?.rank || 1;
    const slots = this.computeContinentalSlotsByRank(confedCode, rank);
    return { ...slots, rank, confedCode };
  }

  // =========================================================================
  // 1. KHÂU THĂNG HẠNG / XUỐNG HẠNG VÀ CẤP VÉ CÚP CHÂU LỤC
  // =========================================================================
  async processPromotionsAndRelegations(completedSeasonId: bigint, countryId?: string, worldId?: bigint) {
    const whereCs: any = {
      season_id: completedSeasonId,
      competitions: {
        scope: 'DOMESTIC',
        tier: { in: [1, 2, 3, 4] },
      },
    };
    if (countryId) {
      whereCs.country_id = parsePositiveBigInt(countryId, 'ID quốc gia');
    }

    const domesticCompSeasons = await this.prisma.competition_seasons.findMany({
      where: whereCs,
      include: {
        competitions: true,
        countries: true,
        competition_stages: {
          include: {
            stage_groups: {
              orderBy: { order_no: 'asc' },
              include: {
                stage_standings: {
                  include: { clubs: true },
                  orderBy: [
                    { points: 'desc' },
                    { goal_difference: 'desc' },
                    { goals_for: 'desc' },
                  ],
                },
              },
            },
            stage_standings: {
              include: { clubs: true },
              orderBy: [
                { points: 'desc' },
                { goal_difference: 'desc' },
                { goals_for: 'desc' },
              ],
            },
          },
        },
      },
      orderBy: [{ country_id: 'asc' }, { competitions: { tier: 'asc' } }],
    });

    const promotions: any[] = [];
    const relegations: any[] = [];
    const continentalQualifications: any[] = [];

    // Nhóm theo quốc gia
    const byCountry: { [countryId: string]: typeof domesticCompSeasons } = {};
    for (const cs of domesticCompSeasons) {
      const cId = cs.country_id ? cs.country_id.toString() : '0';
      if (!byCountry[cId]) byCountry[cId] = [];
      byCountry[cId].push(cs);
    }

    for (const [cId, seasonsList] of Object.entries(byCountry)) {
      const tier1 = seasonsList.find((s) => s.competitions.tier === 1);
      const tier2 = seasonsList.find((s) => s.competitions.tier === 2);
      const tier3 = seasonsList.find((s) => s.competitions.tier === 3);
      const tier4 = seasonsList.find((s) => s.competitions.tier === 4);

      // --- TIER 1: VĐQG ---
      if (tier1) {
        const standings = tier1.competition_stages?.[0]?.stage_standings || [];
        if (standings.length > 0) {
          const countryIdBigInt = BigInt(cId);
          const slots = await this.getContinentalSlotsByCountry(countryIdBigInt, worldId);

          let currentPointer = 0;
          if (slots.c1 > 0) {
            const c1Teams = standings.slice(currentPointer, currentPointer + slots.c1);
            c1Teams.forEach((s, idx) => {
              if (!s.club_id) return;
              continentalQualifications.push({
                clubId: s.club_id.toString(),
                clubName: s.clubs?.name,
                tier: 1,
                position: currentPointer + idx + 1,
                targetCompetitionId: '8',
                targetCompetitionName: 'Cúp C1 Châu Lục (Champions League)',
                countryRank: slots.rank,
                confedCode: slots.confedCode,
              });
            });
            currentPointer += slots.c1;
          }

          if (slots.c2 > 0) {
            const c2Teams = standings.slice(currentPointer, currentPointer + slots.c2);
            c2Teams.forEach((s, idx) => {
              if (!s.club_id) return;
              continentalQualifications.push({
                clubId: s.club_id.toString(),
                clubName: s.clubs?.name,
                tier: 1,
                position: currentPointer + idx + 1,
                targetCompetitionId: '9',
                targetCompetitionName: 'Cúp C2 Châu Lục',
                countryRank: slots.rank,
                confedCode: slots.confedCode,
              });
            });
            currentPointer += slots.c2;
          }

          if (slots.c3 > 0) {
            const c3Teams = standings.slice(currentPointer, currentPointer + slots.c3);
            c3Teams.forEach((s, idx) => {
              if (!s.club_id) return;
              continentalQualifications.push({
                clubId: s.club_id.toString(),
                clubName: s.clubs?.name,
                tier: 1,
                position: currentPointer + idx + 1,
                targetCompetitionId: '10',
                targetCompetitionName: slots.isQualifyingC3 ? 'Cúp C3 Châu Lục (Vòng Sơ Loại)' : 'Cúp C3 Châu Lục (Vòng Bảng)',
                isQualifying: slots.isQualifyingC3,
                countryRank: slots.rank,
                confedCode: slots.confedCode,
              });
            });
            currentPointer += slots.c3;
          }

          // 2 đội cuối bảng rớt xuống Tier 2
          const relegated = standings.length > 2 ? standings.slice(-2) : [];
          for (const s of relegated) {
            if (!s.club_id) continue;
            await this.prisma.clubs.update({
              where: { id: s.club_id },
              data: { current_competition_id: 2n },
            });
            relegations.push({
              clubId: s.club_id.toString(),
              clubName: s.clubs?.name,
              fromTier: 1,
              toTier: 2,
              position: s.position,
            });
          }
        }
      }

      const getTierGroupsStandings = (compSeason: any) => {
        const stage = compSeason?.competition_stages?.[0];
        if (!stage) return [];
        if (stage.stage_groups && stage.stage_groups.length > 0) {
          const list = stage.stage_groups.map((g: any) => g.stage_standings || []).filter((arr: any) => arr.length > 0);
          if (list.length > 0) return list;
        }
        return stage.stage_standings?.length > 0 ? [stage.stage_standings] : [];
      };

      // --- TIER 2: Hạng Nhất (2 bảng A, B) ---
      if (tier2) {
        const groupsStandings = getTierGroupsStandings(tier2);
        for (const standings of groupsStandings) {
          if (standings.length > 0) {
            // Đội Vô Địch bảng thăng hạng lên Tier 1
            const champ = standings[0];
            if (champ?.club_id) {
              await this.prisma.clubs.update({
                where: { id: champ.club_id },
                data: { current_competition_id: 1n },
              });
              promotions.push({
                clubId: champ.club_id.toString(),
                clubName: champ.clubs?.name,
                fromTier: 2,
                toTier: 1,
                position: 1,
              });
            }

            // 2 đội cuối mỗi bảng rớt xuống Tier 3
            const relegated = standings.length > 2 ? standings.slice(-2) : [];
            for (const s of relegated) {
              if (!s.club_id) continue;
              await this.prisma.clubs.update({
                where: { id: s.club_id },
                data: { current_competition_id: 3n },
              });
              relegations.push({
                clubId: s.club_id.toString(),
                clubName: s.clubs?.name,
                fromTier: 2,
                toTier: 3,
                position: s.position,
              });
            }
          }
        }
      }

      // --- TIER 3: Hạng Nhì (4 bảng A..D) ---
      if (tier3) {
        const groupsStandings = getTierGroupsStandings(tier3);
        for (const standings of groupsStandings) {
          if (standings.length > 0) {
            // Đội Vô Địch bảng thăng hạng lên Tier 2
            const champ = standings[0];
            if (champ?.club_id) {
              await this.prisma.clubs.update({
                where: { id: champ.club_id },
                data: { current_competition_id: 2n },
              });
              promotions.push({
                clubId: champ.club_id.toString(),
                clubName: champ.clubs?.name,
                fromTier: 3,
                toTier: 2,
                position: 1,
              });
            }

            // 2 đội cuối mỗi bảng rớt xuống Tier 4
            const relegated = standings.length > 2 ? standings.slice(-2) : [];
            for (const s of relegated) {
              if (!s.club_id) continue;
              await this.prisma.clubs.update({
                where: { id: s.club_id },
                data: { current_competition_id: 4n },
              });
              relegations.push({
                clubId: s.club_id.toString(),
                clubName: s.clubs?.name,
                fromTier: 3,
                toTier: 4,
                position: s.position,
              });
            }
          }
        }
      }

      // --- TIER 4: Hạng Ba (8 bảng A..H) ---
      if (tier4) {
        const groupsStandings = getTierGroupsStandings(tier4);
        for (const standings of groupsStandings) {
          if (standings.length > 0) {
            // Đội Vô Địch bảng thăng hạng lên Tier 3
            const champ = standings[0];
            if (champ?.club_id) {
              await this.prisma.clubs.update({
                where: { id: champ.club_id },
                data: { current_competition_id: 3n },
              });
              promotions.push({
                clubId: champ.club_id.toString(),
                clubName: champ.clubs?.name,
                fromTier: 4,
                toTier: 3,
                position: 1,
              });
            }

            // 2 đội cuối mỗi bảng rớt xuống phong trào / nghiệp dư
            const relegated = standings.length > 2 ? standings.slice(-2) : [];
            for (const s of relegated) {
              if (!s.club_id) continue;
              await this.prisma.clubs.update({
                where: { id: s.club_id },
                data: { current_competition_id: null },
              });
              relegations.push({
                clubId: s.club_id.toString(),
                clubName: s.clubs?.name,
                fromTier: 4,
                toTier: 0,
                position: s.position,
              });
            }
          }
        }
      }


    }

    return {
      promotions,
      relegations,
      continentalQualifications,
      domesticCompSeasons,
    };
  }

  // =========================================================================
  // 2. KHÂU GIẢI NGHỆ TOÀN WORLD & HỢP ĐỒNG CẦU THỦ / NHÂN SỰ
  // =========================================================================
  async processWorldRetirements(worldId: bigint, completedSeasonId: bigint, countryId?: string) {
    return this.getRetirementService().processWorldRetirements(worldId, completedSeasonId, countryId);
  }

  async processContractsAndRetirements(
    worldId: bigint,
    completedSeasonId: bigint,
    countryId?: string,
    options?: { skipRetirements?: boolean },
  ) {
    return this.getAiClubMaintenanceService().processContractsAndRetirements(
      worldId,
      completedSeasonId,
      countryId,
      undefined,
      options,
    );
  }

  // =========================================================================
  // 3. KHÂU XỬ LÝ LỊCH SỬ ÁN TREO GIÒ MÙA CŨ (MỤC 3 - GIỚI HẠN ĐÚNG WORLD)
  // =========================================================================
  async cleanPlayerSuspensions(completedSeasonId: bigint, worldId?: bigint) {
    let resolvedWorldId = worldId;
    if (!resolvedWorldId) {
      const s = await this.prisma.seasons.findUnique({
        where: { id: completedSeasonId },
        select: { world_id: true },
      });
      resolvedWorldId = s?.world_id ?? 1n;
    }

    // 1. Reset cờ nhanh cấm thi đấu chỉ cho cầu thủ thuộc world này
    await this.prisma.$executeRaw`
      UPDATE player_status ps
      INNER JOIN players p ON p.id = ps.player_id
      SET ps.is_suspended = 0
      WHERE p.world_id = ${resolvedWorldId}
        AND ps.is_suspended = 1
    `;

    // 2. Chuyển các án phạt cũ / đang active trong world này sang EXPIRED
    const result = await this.prisma.player_suspensions.updateMany({
      where: {
        players: { world_id: resolvedWorldId },
        OR: [
          { status: 'ACTIVE' },
          { status: 'PENDING' },
          { competition_seasons: { season_id: completedSeasonId } },
        ],
      },
      data: {
        status: 'EXPIRED',
        end_date: new Date(),
      },
    });

    return {
      expiredSuspensionsCount: result.count,
    };
  }

  // =========================================================================
  // 4. KHÂU TÀI CHÍNH, TIỀN THƯỞNG THÀNH TÍCH & MỤC TIÊU CLB (MỤC 4)
  // =========================================================================
  async distributeSeasonFinancesAndObjectives(
    completedSeason: any,
    nextSeason: any,
    domesticCompSeasons: any[],
  ) {
    const defaultCurrency =
      (await this.prisma.currencies.findFirst({ where: { is_active: true, code: 'CASH' } })) ||
      (await this.prisma.currencies.findFirst({ where: { is_active: true }, orderBy: { id: 'asc' } }));
    const currencyId = defaultCurrency?.id || 1n;

    // Preload `competition_prizes` & `country_prize_modifiers` templates for all domestic competitions
    const domesticCompIds = Array.from(new Set<bigint>(domesticCompSeasons.map((cs) => cs.competition_id)));
    const dbPrizesByCompId = new Map<string, DbCompetitionPrizeLike[]>();
    const dbModifiersByCompId = new Map<string, DbCountryPrizeModifierLike[]>();

    if (domesticCompIds.length > 0 && typeof this.prisma.competition_prizes?.findMany === 'function') {
      try {
        const templatePrizes = await this.prisma.competition_prizes.findMany({
          where: { competition_id: { in: domesticCompIds }, competition_season_id: null },
          select: { competition_id: true, prize_type: true, amount: true, rank_from: true, rank_to: true },
        });
        for (const p of templatePrizes) {
          if (p.competition_id == null) continue;
          const key = p.competition_id.toString();
          const list = dbPrizesByCompId.get(key) || [];
          list.push(p);
          dbPrizesByCompId.set(key, list);
        }
      } catch {
        // Fallback to defaults if competition_id column is not yet migrated
      }
    }

    if (domesticCompIds.length > 0 && typeof this.prisma.country_prize_modifiers?.findMany === 'function') {
      try {
        const modifiers = await this.prisma.country_prize_modifiers.findMany({
          where: { competition_id: { in: domesticCompIds } },
          select: { competition_id: true, min_rank: true, max_rank: true, multiplier: true },
        });
        for (const mod of modifiers) {
          const key = mod.competition_id.toString();
          const list = dbModifiersByCompId.get(key) || [];
          list.push(mod);
          dbModifiersByCompId.set(key, list);
        }
      } catch {
        // Fallback to defaults
      }
    }

    const countryIds = Array.from(new Set<bigint>(
      domesticCompSeasons.map((cs) => cs.country_id).filter((id): id is bigint => id !== null && id !== undefined),
    ));
    const countryRankRows = countryIds.length > 0
      ? await this.prisma.country_rankings.findMany({
          where: {
            world_id: completedSeason.world_id,
            country_id: { in: countryIds },
            ranking_type: 'LEAGUE_COEFFICIENT',
          },
          orderBy: [{ ranking_date: 'desc' }, { id: 'desc' }],
          select: { country_id: true, rank: true },
        })
      : [];
    const countryRankById = new Map<bigint, number>();
    for (const row of countryRankRows) {
      if (!countryRankById.has(row.country_id)) countryRankById.set(row.country_id, row.rank);
    }

    const prizePlans: Array<{
      clubId: bigint;
      competitionSeasonId: bigint;
      rank: number;
      amount: number;
      description: string;
    }> = [];
    const objectiveByClub = new Map<bigint, { tier: number; rank: number }>();
    for (const cs of domesticCompSeasons) {
      const tier = cs.competitions?.tier || 1;
      const stage = cs.competition_stages?.[0];
      const groupTables: any[][] =
        stage?.stage_groups && stage.stage_groups.length > 0
          ? stage.stage_groups.map((g: any) => g.stage_standings || []).filter((rows: any[]) => rows.length > 0)
          : stage?.stage_standings?.length > 0
            ? [stage.stage_standings]
            : [];
      const countryRank = cs.country_id ? countryRankById.get(cs.country_id) || 20 : 20;
      const prizeRules = buildCompetitionPrizeRules({
        competitionId: cs.competition_id,
        competitionType: cs.competitions?.competition_type,
        scope: cs.competitions?.scope,
        participantType: cs.competitions?.participant_type,
        tier,
        teamCount: cs.competitions?.total_teams || 16,
        countryRank,
        dbPrizes: dbPrizesByCompId.get(cs.competition_id.toString()),
        dbModifiers: dbModifiersByCompId.get(cs.competition_id.toString()),
      });

      for (const standings of groupTables) {
        for (let i = 0; i < standings.length; i++) {
          const s = standings[i];
          if (!s.club_id) continue;
          const rank = i + 1;
          const prizeAmount = resolvePrizeAmountForRank(prizeRules, rank);
          if (prizeAmount > 0) {
            prizePlans.push({
              clubId: s.club_id,
              competitionSeasonId: cs.id,
              rank,
              amount: prizeAmount,
              description: `Tiền thưởng Hạng ${rank} giải ${cs.name} - Mùa ${completedSeason.season_number}`,
            });
          }
          objectiveByClub.set(s.club_id, { tier, rank });
        }
      }
    }

    const batch = <T>(items: T[], size = 250): T[][] => {
      const chunks: T[][] = [];
      for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
      return chunks;
    };
    const prizeClubIds = Array.from(new Set(prizePlans.map((plan) => plan.clubId)))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const prizeCompSeasonIds = Array.from(new Set(prizePlans.map((plan) => plan.competitionSeasonId)));
    let totalPrizesDistributed = 0;
    let clubsRewardedCount = 0;

    if (prizePlans.length > 0) {
      const payoutResult = await this.prisma.$transaction(async (tx) => {
        for (const ids of batch(prizeClubIds)) {
          const idSql = Prisma.join(ids.map((id) => Prisma.sql`${id}`));
          await tx.$queryRaw(Prisma.sql`SELECT id FROM clubs WHERE id IN (${idSql}) ORDER BY id FOR UPDATE`);
        }

        const existingMarkers = await tx.club_bonuses.findMany({
          where: {
            season_id: completedSeason.id,
            club_id: { in: prizeClubIds },
            status: 'PAID',
            bonus_type: { startsWith: 'FIN_PRIZE_' },
          },
          select: { club_id: true, bonus_type: true },
        });
        const markerKeys = new Set(existingMarkers.map((row) => `${row.club_id}:${row.bonus_type}`));
        const existingLegacyTransactions = await tx.financial_transactions.findMany({
          where: {
            season_id: completedSeason.id,
            club_id: { in: prizeClubIds },
            reference_id: { in: prizeCompSeasonIds },
            reference_type: 'COMPETITION_SEASON',
            type: 'PRIZE_MONEY',
          },
          select: { club_id: true, reference_id: true },
        });
        const legacyKeys = new Set(existingLegacyTransactions.map((row) => `${row.club_id}:${row.reference_id}`));

        const markersToCreate: Prisma.club_bonusesCreateManyInput[] = [];
        const transactionsToCreate: Prisma.financial_transactionsCreateManyInput[] = [];
        const cashByClub = new Map<bigint, number>();
        const plannedMarkerKeys = new Set<string>();
        let paidAmount = 0;
        let rewardedCount = 0;
        for (const plan of prizePlans) {
          const markerKey = `${plan.clubId}:FIN_PRIZE_${plan.competitionSeasonId}`;
          if (markerKeys.has(markerKey) || plannedMarkerKeys.has(markerKey)) continue;
          plannedMarkerKeys.add(markerKey);
          markersToCreate.push({
            club_id: plan.clubId,
            season_id: completedSeason.id,
            bonus_type: `FIN_PRIZE_${plan.competitionSeasonId}`,
            condition_value: plan.rank,
            amount: plan.amount,
            currency_id: currencyId,
            status: 'PAID',
          });
          if (legacyKeys.has(`${plan.clubId}:${plan.competitionSeasonId}`)) continue;
          transactionsToCreate.push({
            club_id: plan.clubId,
            financial_account_id: 0n,
            type: 'PRIZE_MONEY',
            category: 'SEASON_REWARDS',
            amount: plan.amount,
            currency_type: 'CASH',
            reference_type: 'COMPETITION_SEASON',
            reference_id: plan.competitionSeasonId,
            season_id: completedSeason.id,
            season_day: completedSeason.total_days || 36,
            description: plan.description,
            transaction_date: new Date(),
            idempotency_key: `PRIZE_${completedSeason.id}_${plan.competitionSeasonId}_${plan.clubId}`,
          });
          cashByClub.set(plan.clubId, (cashByClub.get(plan.clubId) || 0) + plan.amount);
          paidAmount += plan.amount;
          rewardedCount++;
        }

        const existingAccounts = await tx.financial_accounts.findMany({
          where: { club_id: { in: prizeClubIds } },
          select: { id: true, club_id: true },
        });
        const accountByClub = new Map(existingAccounts.map((account) => [account.club_id, account.id]));
        const missingClubIds = prizeClubIds.filter((clubId) => !accountByClub.has(clubId));
        for (const ids of batch(missingClubIds)) {
          await tx.financial_accounts.createMany({
            data: ids.map((club_id) => ({ club_id, balance_cash: 0, balance_gold: 0, status: 'ACTIVE' })),
            skipDuplicates: true,
          });
        }
        if (missingClubIds.length > 0) {
          const refreshedAccounts = await tx.financial_accounts.findMany({
            where: { club_id: { in: missingClubIds } },
            select: { id: true, club_id: true },
          });
          for (const account of refreshedAccounts) accountByClub.set(account.club_id, account.id);
        }

        const accountDeltas = new Map<bigint, number>();
        for (const [clubId, amount] of cashByClub.entries()) {
          const accountId = accountByClub.get(clubId);
          if (!accountId) throw new Error(`Missing financial account for club ${clubId}`);
          accountDeltas.set(accountId, (accountDeltas.get(accountId) || 0) + amount);
        }
        for (const row of transactionsToCreate) {
          const accountId = accountByClub.get(row.club_id as bigint);
          if (!accountId) throw new Error(`Missing financial account for club ${row.club_id}`);
          row.financial_account_id = accountId;
        }

        const accountDeltaRows = Array.from(accountDeltas.entries());
        if (typeof tx.$executeRaw === 'function') {
          for (const rows of batch(accountDeltaRows)) {
            const deltaCases = Prisma.join(rows.map(([accountId, amount]) => Prisma.sql`WHEN ${accountId} THEN ${amount}`), ' ');
            const ids = Prisma.join(rows.map(([accountId]) => Prisma.sql`${accountId}`));
            await tx.$executeRaw(Prisma.sql`
              UPDATE financial_accounts
              SET balance_cash = balance_cash + CASE id ${deltaCases} ELSE 0 END
              WHERE id IN (${ids})
            `);
          }
        } else {
          for (const [accountId, amount] of accountDeltaRows) {
            await tx.financial_accounts.update({ where: { id: accountId }, data: { balance_cash: { increment: amount } } });
          }
        }
        for (const rows of batch(transactionsToCreate)) {
          const created = await tx.financial_transactions.createMany({ data: rows, skipDuplicates: true });
          if (created.count !== rows.length) throw new Error('Season prize ledger changed during payout; retry the transition');
        }
        for (const rows of batch(markersToCreate)) {
          await tx.club_bonuses.createMany({ data: rows });
        }
        return { paidAmount, rewardedCount };
      }, { timeout: 120000, isolationLevel: 'ReadCommitted' });
      totalPrizesDistributed += payoutResult.paidAmount;
      clubsRewardedCount += payoutResult.rewardedCount;
    }

    const objectiveClubIds = Array.from(objectiveByClub.keys());
    let objectivesProcessedCount = 0;
    if (objectiveClubIds.length > 0) {
      const oldObjectives = await this.prisma.club_objectives.findMany({
        where: { club_id: { in: objectiveClubIds }, season_id: completedSeason.id, status: 'ACTIVE' },
        select: { id: true, club_id: true, target_value: true },
      });
      const achievedIds: bigint[] = [];
      const failedIds: bigint[] = [];
      for (const objective of oldObjectives) {
        const rank = objectiveByClub.get(objective.club_id)?.rank ?? 1;
        const targetRank = Number(objective.target_value) || 1;
        (rank <= targetRank ? achievedIds : failedIds).push(objective.id);
      }
      for (const ids of batch(achievedIds)) {
        const updated = await this.prisma.club_objectives.updateMany({
          where: { id: { in: ids }, status: 'ACTIVE' }, data: { status: 'ACHIEVED' },
        });
        objectivesProcessedCount += updated.count;
      }
      for (const ids of batch(failedIds)) {
        const updated = await this.prisma.club_objectives.updateMany({
          where: { id: { in: ids }, status: 'ACTIVE' }, data: { status: 'FAILED' },
        });
        objectivesProcessedCount += updated.count;
      }

      if (nextSeason && typeof this.prisma.club_objectives?.createMany === 'function') {
        const objectiveRows: Prisma.club_objectivesCreateManyInput[] = objectiveClubIds.map((clubId) => {
          const tier = objectiveByClub.get(clubId)?.tier ?? 1;
          return {
            club_id: clubId,
            season_id: BigInt(nextSeason.id),
            objective_type: tier === 1 ? 'LEAGUE_FINISH_TOP4' : 'LEAGUE_PROMOTION',
            target_value: tier === 1 ? 4 : 2,
            reward: tier === 1 ? 5000000 : 3000000,
            status: 'ACTIVE',
          };
        });
        for (const rows of batch(objectiveRows)) {
          await this.prisma.club_objectives.createMany({ data: rows, skipDuplicates: true });
        }
      }
    }

    // Chi trả tiền thưởng Cúp Châu Lục CỐ ĐỊNH 100% (C1, C2, C3 - đọc từ competition_prizes)
    const contPrizeResult = await this.continentalCoefficientService.distributeContinentalFixedPrizes(completedSeason);
    totalPrizesDistributed += contPrizeResult.totalContinentalPrizes;
    clubsRewardedCount += contPrizeResult.clubsRewardedCount;

    // Chi trả tiền thưởng Cúp Quốc Gia, Siêu Cúp & Cúp Trẻ U21 (đọc từ competition_prizes & country_prize_modifiers)
    const cupPrizeResult = await this.distributeDomesticAndYouthCupPrizes(completedSeason, currencyId);
    totalPrizesDistributed += cupPrizeResult.totalCupPrizes;
    clubsRewardedCount += cupPrizeResult.clubsRewardedCount;

    return {
      totalPrizesDistributed,
      clubsRewardedCount,
      objectivesProcessedCount,
      continentalPrizesDistributed: contPrizeResult.totalContinentalPrizes,
      domesticAndYouthCupPrizesDistributed: cupPrizeResult.totalCupPrizes,
    };
  }

  /**
   * Trao tiền thưởng cuối mùa cho Cúp Quốc Gia (`DOMESTIC_CUP`), Siêu Cúp Quốc Gia (`DOMESTIC_SUPER_CUP`),
   * và các Cúp Trẻ U21 (`DOMESTIC_YOUTH_CUP`, `INVITATIONAL_YOUTH_CUP`) theo vòng cao nhất đạt được.
   */
  private async distributeDomesticAndYouthCupPrizes(
    completedSeason: any,
    currencyId: bigint,
  ): Promise<{ totalCupPrizes: number; clubsRewardedCount: number }> {
    let totalCupPrizes = 0;
    let clubsRewardedCount = 0;

    if (typeof this.prisma.competition_seasons?.findMany !== 'function') {
      return { totalCupPrizes, clubsRewardedCount };
    }

    const cupCompSeasons = await this.prisma.competition_seasons.findMany({
      where: {
        season_id: completedSeason.id,
        competitions: {
          competition_type: {
            in: ['DOMESTIC_CUP', 'DOMESTIC_SUPER_CUP', 'DOMESTIC_YOUTH_CUP', 'INVITATIONAL_YOUTH_CUP'],
          },
        },
      },
      include: {
        competitions: true,
        competition_stages: { select: { id: true, stage_type: true, name: true } },
      },
    });

    const classifyCupRound = (roundNameRaw?: string | null): { rank: number; key: CompetitionPrizeRowKey; label: string } | null => {
      const name = (roundNameRaw || '').toLowerCase();
      if (isStrictFinalRoundOrStage(roundNameRaw)) return { rank: 2, key: 'RUNNER_UP', label: 'Á Quân' };
      if (name.includes('semi') || name.includes('bán kết')) return { rank: 4, key: 'SEMI_FINAL', label: 'Bán Kết' };
      if (name.includes('quarter') || name.includes('tứ kết')) return { rank: 8, key: 'QUARTER_FINAL', label: 'Tứ Kết' };
      if (name.includes('16') || name.includes('1/8') || name.includes('vòng 1/8')) return { rank: 16, key: 'ROUND_16', label: 'Vòng 1/8' };
      return null;
    };

    for (const cs of cupCompSeasons) {
      const comp = cs.competitions;
      if (!comp) continue;

      const prizeRules = await loadCompetitionPrizeRulesFromDb(this.prisma, {
        competitionId: cs.competition_id,
        competitionType: comp.competition_type,
        scope: comp.scope,
        participantType: comp.participant_type,
        tier: comp.tier,
        teamCount: comp.total_teams,
        competitionSeasonId: cs.id,
        countryId: cs.country_id ?? null,
        worldId: completedSeason.world_id ?? null,
      });
      if (!prizeRules.hasPrizePool) continue;

      const bestTierByClub = new Map<string, { clubId: bigint; rank: number; prize: number; label: string }>();
      const upgradeClubTier = (clubId: bigint, rank: number, prize: number, label: string) => {
        if (prize <= 0) return;
        const key = clubId.toString();
        const prev = bestTierByClub.get(key);
        if (!prev || rank < prev.rank) {
          bestTierByClub.set(key, { clubId, rank, prize, label });
        }
      };

      const knockoutStageIds = (cs.competition_stages || [])
        .filter((st: any) => st.stage_type === 'KNOCKOUT')
        .map((st: any) => st.id);

      const matchesWhere: any = {
        competition_season_id: cs.id,
        status: { in: ['FINISHED', 'COMPLETED'] },
        home_score: { not: null },
        away_score: { not: null },
      };
      if (knockoutStageIds.length > 0 && comp.competition_type !== 'DOMESTIC_SUPER_CUP') {
        matchesWhere.stage_id = { in: knockoutStageIds };
      }

      const matches = await this.prisma.matches.findMany({
        where: matchesWhere,
        include: { stage_rounds: { select: { name: true, round_no: true } } },
      });

      const championPrize = resolvePrizeAmountForStage(prizeRules, 'CHAMPION');
      const runnerUpPrize = resolvePrizeAmountForStage(prizeRules, 'RUNNER_UP');

      for (const m of matches) {
        const rName = m.stage_rounds?.name || '';
        const isFinal =
          comp.competition_type === 'DOMESTIC_SUPER_CUP' || isStrictFinalRoundOrStage(rName);

        if (isFinal) {
          const winnerId = singleMatchWinner(m as any);
          if (m.home_club_id) {
            const isWinner = winnerId === m.home_club_id;
            upgradeClubTier(
              m.home_club_id,
              isWinner ? 1 : 2,
              isWinner ? championPrize : runnerUpPrize,
              isWinner ? 'Vô Địch' : 'Á Quân',
            );
          }
          if (m.away_club_id) {
            const isWinner = winnerId === m.away_club_id;
            upgradeClubTier(
              m.away_club_id,
              isWinner ? 1 : 2,
              isWinner ? championPrize : runnerUpPrize,
              isWinner ? 'Vô Địch' : 'Á Quân',
            );
          }
        } else {
          const tierInfo = classifyCupRound(rName);
          if (!tierInfo) continue;
          const stagePrize = resolvePrizeAmountForStage(prizeRules, tierInfo.key);
          if (m.home_club_id) upgradeClubTier(m.home_club_id, tierInfo.rank, stagePrize, tierInfo.label);
          if (m.away_club_id) upgradeClubTier(m.away_club_id, tierInfo.rank, stagePrize, tierInfo.label);
        }
      }

      const category =
        comp.competition_type === 'DOMESTIC_CUP'
          ? 'NATIONAL_CUP_PRIZE'
          : comp.competition_type === 'DOMESTIC_SUPER_CUP'
          ? 'SUPER_CUP_PRIZE'
          : 'YOUTH_CUP_PRIZE';

      for (const entry of bestTierByClub.values()) {
        const paid = await paySeasonPrize(this.prisma, {
          clubId: entry.clubId,
          seasonId: completedSeason.id,
          seasonDay: completedSeason.total_days || 36,
          competitionSeasonId: cs.id,
          amount: entry.prize,
          rank: entry.rank,
          currencyId,
          category,
          description: `Tiền thưởng ${cs.name} (${entry.label}) - Mùa ${completedSeason.season_number}`,
        });
        if (paid) {
          totalCupPrizes += entry.prize;
          clubsRewardedCount++;
        }
      }
    }

    return { totalCupPrizes, clubsRewardedCount };
  }

  // =========================================================================
  // 5. KHÂU LỄ TRAO GIẢI VINH DANH DAY 39 & THỐNG KÊ CÁ NHÂN (MỤC 5)
  // =========================================================================
  async processSeasonIndividualAwards(worldId: bigint, completedSeason: any) {
    // 1. Đảm bảo category INDIVIDUAL_SEASON
    let category = await this.prisma.award_categories.findUnique({
      where: { code: 'INDIVIDUAL_SEASON' },
    });
    if (!category) {
      category = await this.prisma.award_categories.create({
        data: {
          code: 'INDIVIDUAL_SEASON',
          name: 'Giải Thưởng Cá Nhân Mùa Giải',
          scope: 'SEASONAL',
          description: 'Các danh hiệu cá nhân xuất sắc nhất mùa giải bóng đá',
        },
      });
    }

    // Danh sách 4 danh hiệu
    const awardDefs = [
      { code: 'GOLDEN_BOOT', name: 'Chiếc Giày Vàng (Vua Phá Lưới)', sortField: 'goals' },
      { code: 'PLAYMAKER_AWARD', name: 'Vua Kiến Tạo (Chân Chuyền Xuất Sắc)', sortField: 'assists' },
      { code: 'GOLDEN_GLOVE', name: 'Găng Tay Vàng (Thủ Môn Xuất Sắc Nhất)', sortField: 'clean_sheets' },
      { code: 'PLAYER_OF_THE_SEASON', name: 'Cầu Thủ Xuất Sắc Nhất Mùa (Ballon d\'Or)', sortField: 'composite' },
    ];

    const awardsGiven: any[] = [];

    // 2. Lấy thống kê của mùa giải completedSeason (chỉ cầu thủ thực sự ra sân trong world này)
    const allStats = await this.prisma.player_statistics.findMany({
      where: {
        season_id: completedSeason.id,
        appearances: { gt: 0 },
        players: { world_id: worldId },
      },
      include: {
        players: {
          select: {
            id: true,
            first_name: true,
            last_name: true,
            player_positions: {
              select: { is_preferred: true, positions: { select: { code: true } } },
            },
          },
        },
        clubs: { select: { id: true, name: true } },
      },
    });

    if (allStats.length === 0) {
      return { awardsGiven, message: 'Chưa có dữ liệu thống kê cầu thủ cho mùa này' };
    }

    // Gom dữ liệu tổng theo player_id (tính điểm trung bình có trọng số theo số trận ra sân)
    const playerAggMap = new Map<string, {
      playerId: bigint;
      clubId: bigint | null;
      playerName: string;
      clubName: string;
      isGoalkeeper: boolean;
      goals: number;
      assists: number;
      cleanSheets: number;
      appearances: number;
      motm: number;
      ratingWeightedSum: number;
      avgRating: number;
      compositeScore: number;
    }>();

    for (const stat of allStats) {
      const pId = stat.player_id.toString();
      const ratingNum = Number(stat.average_rating) || 0;
      const apps = Math.max(0, Number(stat.appearances) || 0);
      const posList = stat.players?.player_positions || [];
      const primaryPos = posList.find((pp) => pp.is_preferred)?.positions?.code || posList[0]?.positions?.code || '';
      const isGk = primaryPos.toUpperCase() === 'GK';

      if (!playerAggMap.has(pId)) {
        playerAggMap.set(pId, {
          playerId: stat.player_id,
          clubId: stat.club_id,
          playerName: `${stat.players?.first_name || ''} ${stat.players?.last_name || ''}`.trim() || `Player #${pId}`,
          clubName: stat.clubs?.name || 'Unknown',
          isGoalkeeper: isGk,
          goals: 0,
          assists: 0,
          cleanSheets: 0,
          appearances: 0,
          motm: 0,
          ratingWeightedSum: 0,
          avgRating: 0,
          compositeScore: 0,
        });
      }
      const agg = playerAggMap.get(pId)!;
      agg.goals += stat.goals;
      agg.assists += stat.assists;
      agg.cleanSheets += stat.clean_sheets;
      agg.appearances += apps;
      agg.motm += stat.motm;
      if (ratingNum > 0 && apps > 0) {
        agg.ratingWeightedSum += ratingNum * apps;
      }
    }

    playerAggMap.forEach((agg) => {
      agg.avgRating = agg.appearances > 0 ? agg.ratingWeightedSum / agg.appearances : 0;
      agg.compositeScore = Number(
        (agg.avgRating * 10 + agg.motm * 5 + agg.goals * 2 + agg.assists).toFixed(2),
      );
    });

    const playerList = Array.from(playerAggMap.values());

    for (const def of awardDefs) {
      let award = await this.prisma.awards.findUnique({
        where: { code: def.code },
      });
      if (!award) {
        award = await this.prisma.awards.create({
          data: {
            category_id: category.id,
            code: def.code,
            name: def.name,
            frequency: 'SEASONAL',
          },
        });
      }

      // Tạo award_edition cho mùa giải này
      let edition = await this.prisma.award_editions.findFirst({
        where: { award_id: award.id, season_id: completedSeason.id },
      });
      if (!edition) {
        edition = await this.prisma.award_editions.create({
          data: {
            award_id: award.id,
            season_id: completedSeason.id,
            period_start: completedSeason.start_date || new Date(),
            period_end: new Date(),
            status: 'AWARDED',
          },
        });
      }

      let sorted = [...playerList];
      if (def.sortField === 'goals') {
        sorted = sorted.filter((p) => p.goals > 0).sort((a, b) => b.goals - a.goals || b.avgRating - a.avgRating);
      } else if (def.sortField === 'assists') {
        sorted = sorted.filter((p) => p.assists > 0).sort((a, b) => b.assists - a.assists || b.avgRating - a.avgRating);
      } else if (def.sortField === 'clean_sheets') {
        sorted = sorted
          .filter((p) => p.isGoalkeeper && p.cleanSheets > 0)
          .sort((a, b) => b.cleanSheets - a.cleanSheets || b.avgRating - a.avgRating);
      } else {
        sorted = sorted.filter((p) => p.appearances > 0).sort((a, b) => b.compositeScore - a.compositeScore);
      }

      const top3 = sorted.slice(0, 3);
      if (top3.length > 0) {
        for (let r = 0; r < top3.length; r++) {
          const candidate = top3[r];
          const rank = r + 1;
          const scoreVal =
            def.sortField === 'goals'
              ? candidate.goals
              : def.sortField === 'assists'
                ? candidate.assists
                : def.sortField === 'clean_sheets'
                  ? candidate.cleanSheets
                  : candidate.compositeScore;

          try {
            await this.prisma.player_awards.create({
              data: {
                award_edition_id: edition.id,
                player_id: candidate.playerId,
                club_id: candidate.clubId,
                rank,
                score: scoreVal,
                awarded_at: new Date(),
              },
            });

            await this.prisma.award_nominees.create({
              data: {
                award_edition_id: edition.id,
                player_id: candidate.playerId,
                club_id: candidate.clubId,
                rank,
                score: scoreVal,
              },
            });
          } catch (e) {
            // Bỏ qua nếu đã ghi nhận
          }
        }

        const winner = top3[0];
        awardsGiven.push({
          awardCode: def.code,
          awardName: def.name,
          winner: {
            playerId: winner.playerId.toString(),
            playerName: winner.playerName,
            clubName: winner.clubName,
            score:
              def.sortField === 'goals'
                ? `${winner.goals} Bàn thắng`
                : def.sortField === 'assists'
                  ? `${winner.assists} Kiến tạo`
                  : def.sortField === 'clean_sheets'
                    ? `${winner.cleanSheets} Trận sạch lưới`
                    : `${winner.compositeScore} Điểm tổng hợp`,
          },
        });
      }
    }

    return {
      awardsGiven,
      totalAwardsProcessed: awardsGiven.length,
    };
  }

  // =========================================================================
  // HÀM ĐIỀU PHỐI CHÍNH: CHUYỂN GIAO MÙA GIẢI (SEASON TRANSITION ENGINE)
  // =========================================================================
  async processSeasonTransition(dto: ProcessSeasonTransitionDto) {
    const worldId = dto.worldId ? parsePositiveBigInt(dto.worldId, 'ID thế giới') : 1n;

    // 1. Xác định mùa giải cần kết thúc
    let completedSeason: any = null;
    if (dto.completedSeasonId) {
      completedSeason = await this.prisma.seasons.findUnique({
        where: { id: parsePositiveBigInt(dto.completedSeasonId, 'ID mùa giải') },
      });
    } else {
      completedSeason = await this.prisma.seasons.findFirst({
        where: { world_id: worldId, status: 'ACTIVE' },
        orderBy: { season_number: 'desc' },
      });
    }

    if (!completedSeason) {
      throw new NotFoundException('Không tìm thấy mùa giải cần chuyển giao');
    }
    if (completedSeason.world_id !== worldId) {
      throw new BadRequestException('Mùa giải không thuộc thế giới đang chuyển giao');
    }

    // Khóa nguyên tử mùa giải (ACTIVE -> TRANSITIONING) để chống chạy trùng đồng thời (double transition)
    if (typeof this.prisma.seasons?.updateMany === 'function') {
      const claimed = await this.prisma.seasons.updateMany({
        where: { id: completedSeason.id, status: 'ACTIVE' },
        data: { status: 'TRANSITIONING' },
      });
      if (!claimed.count) {
        throw new ConflictException('Mùa giải này đang được chuyển giao hoặc đã hoàn tất trước đó');
      }
    }

    try {
      const nextSeasonNumber = dto.newSeasonNumber || (completedSeason.season_number + 1);

      // 2. Chốt sổ và cập nhật Rank Quốc Gia mới dựa trên kết quả Cúp Châu Lục mùa vừa qua (UEFA Coefficient Engine)
      let countryRankingUpdate: any = { updatedCountriesCount: 0, topCountriesByConfed: {} };
      try {
        countryRankingUpdate = await this.continentalCoefficientService.updateCountryRankingsForNewSeason(
          worldId,
          completedSeason.id,
        );
      } catch (err) {
        this.logger.warn('[processSeasonTransition] Lỗi cập nhật hệ số quốc gia:', err);
      }

      // 3. Khâu 1: Xử lý Thăng/Xuống hạng và Suất vé Cúp Châu Lục (dùng Rank mới nhất)
      const promoResult = await this.processPromotionsAndRelegations(completedSeason.id, dto.countryId, worldId);
      const { promotions, relegations, continentalQualifications, domesticCompSeasons } = promoResult;

      // 3.5. Sa thải HLV trưởng ở các CLB AI rớt hạng / sa sút nặng trước bước gia hạn hợp đồng
      let endSeasonCoachSackingResult: any = { clubsSackedCount: 0, promotedYouthCoachesCount: 0, reasons: {} };
      let endSeasonExcludedStaffByClub: Map<bigint, Set<bigint>> | undefined;
      let endSeasonAvoidStyleByClub: Map<bigint, string> | undefined;
      if (dto.maintainAiClubs !== false && domesticCompSeasons.length > 0) {
        const sackRes = await this.getAiStaffLifecycleService().processEndOfSeasonCoachSackings(
          worldId,
          completedSeason,
          domesticCompSeasons,
        );
        endSeasonExcludedStaffByClub = sackRes.excludedStaffByClub;
        endSeasonAvoidStyleByClub = sackRes.avoidStyleByClub;
        try {
          await this.getAiStaffLifecycleService().processEndOfSeasonSpecialistSackings(
            worldId,
            completedSeason,
          );
        } catch (err) {
          this.logger.warn(
            `[SeasonTransition] Lỗi đánh giá sa thải specialist KPI cuối mùa: ${(err as Error)?.message || err}`,
          );
        }
        endSeasonCoachSackingResult = {
          clubsSackedCount: sackRes.clubsSackedCount,
          promotedYouthCoachesCount: sackRes.promotedYouthCoachesCount,
          reasons: sackRes.reasons,
        };
      }

      // 3.8. Khâu giải nghệ độc lập cho TOÀN BỘ cầu thủ & nhân sự trong world (CLB user, CLB AI & Free Agents)
      let retirementResult: any = {
        retiredPlayersCount: 0,
        retiredFreeAgentPlayersCount: 0,
        retiredOwnedClubPlayersCount: 0,
        retiredPlayersConvertedToStaffCount: 0,
        retiredStaffCount: 0,
        retiredFreeAgentStaffCount: 0,
        retiredOwnedClubStaffCount: 0,
      };
      const ranStandaloneRetirements = dto.processRetirements !== false;
      if (ranStandaloneRetirements) {
        const res = await this.processWorldRetirements(worldId, completedSeason.id, dto.countryId);
        retirementResult = {
          retiredPlayersCount: res.retiredPlayersCount,
          retiredFreeAgentPlayersCount: res.retiredFreeAgentPlayersCount,
          retiredOwnedClubPlayersCount: res.retiredOwnedClubPlayersCount,
          retiredPlayersConvertedToStaffCount: res.retiredPlayersConvertedToStaffCount,
          retiredStaffCount: res.retiredStaffCount,
          retiredFreeAgentStaffCount: res.retiredFreeAgentStaffCount,
          retiredOwnedClubStaffCount: res.retiredOwnedClubStaffCount,
        };
      }

      // 4. Khâu 2: Xử lý Hợp đồng cầu thủ & nhân sự, Trả mượn, Auto-renew CLB AI (Mục 1)
      let contractResult: any = {
        expiredLoansCount: 0,
        expiredContractsCount: 0,
        retiredPlayersCount: retirementResult.retiredPlayersCount,
        retiredPlayersConvertedToStaffCount: retirementResult.retiredPlayersConvertedToStaffCount,
        ownedExpiredPlayerContracts: 0,
        ownedExpiredStaffContracts: 0,
        aiRenewedPlayerContracts: 0,
        aiReleasedOutgrownPlayers: 0,
        aiReleasedOtherPlayers: 0,
        aiRenewedStaffContracts: 0,
        retiredStaffCount: retirementResult.retiredStaffCount,
      };
      if (dto.processContracts !== false) {
        const contractsOnly = await this.processContractsAndRetirements(
          worldId,
          completedSeason.id,
          dto.countryId,
          { skipRetirements: true },
        );
        contractResult = {
          ...contractsOnly,
          retiredPlayersCount: retirementResult.retiredPlayersCount,
          retiredPlayersConvertedToStaffCount: retirementResult.retiredPlayersConvertedToStaffCount,
          retiredStaffCount: retirementResult.retiredStaffCount,
        };
      }

      // 5. Khâu 3: Xử lý Lịch sử Án treo giò (Mục 3)
      let suspensionResult: any = { expiredSuspensionsCount: 0 };
      if (dto.processSuspensions !== false) {
        suspensionResult = await this.cleanPlayerSuspensions(completedSeason.id, worldId);
      }

      // 6. Khâu 4: Lão hóa cầu thủ & nhân sự (+1 tuổi) + Suy giảm chỉ số cuối mùa (lão hóa 30+ & mùa giải tệ)
      let playersAgedCount = 0;
      let staffAgedCount = 0;
      let seasonalDeclineResult: any = {
        playersChecked: 0,
        agingDeclinedCount: 0,
        poorSeasonDeclinedCount: 0,
        totalAttributeDrops: 0,
      };
      if (dto.agePlayers !== false) {
        const updateResult = await this.prisma.$executeRaw`
          UPDATE players 
          SET age = age + 1
          WHERE world_id = ${worldId}
            AND is_retired = 0
            AND age < 45
        `;
        playersAgedCount = Number(updateResult);
        staffAgedCount = await this.getAiClubMaintenanceService().ageWorldStaff(worldId);
        try {
          seasonalDeclineResult = await this.getAiClubMaintenanceService().applySeasonalAttributeDecline(
            worldId,
            completedSeason.id,
          );
        } catch (err) {
          this.logger.warn('[processSeasonTransition] Lỗi suy giảm chỉ số cuối mùa:', err);
        }
      }

      // 6. Khâu 5: Lễ trao giải cá nhân Day 39 & Vinh danh (Mục 5)
      let awardResult: any = { awardsGiven: [], totalAwardsProcessed: 0 };
      if (dto.processAwards !== false) {
        awardResult = await this.processSeasonIndividualAwards(worldId, completedSeason);
      }

      // 6.5. Khâu Trao Cúp & Danh hiệu Tập thể cho các CLB (VĐQG, Cúp QG, Siêu Cúp, Cúp Châu Lục)
      let trophyAwardsResult: any = { newlyAwardedCount: 0, totalCompetitionsProcessed: 0 };
      try {
        trophyAwardsResult = await this.seasonTrophiesService.awardSeasonTrophies(
          completedSeason.id,
          completedSeason.season_number,
        );
      } catch (err) {
        this.logger.warn('[processSeasonTransition] Lỗi tự động trao cúp mùa giải:', err);
      }

      // 6.55. Khâu Cập nhật Độ nổi tiếng (Reputation) cuối mùa cho CLB, Cầu thủ và Staff
      let reputationResult: any = { clubsUpdated: 0, playersUpdated: 0, staffUpdated: 0 };
      try {
        reputationResult = await this.getReputationService().applyEndOfSeasonReputation(
          worldId,
          completedSeason.id,
          completedSeason.season_number,
          { playersAlreadyAged: dto.agePlayers !== false },
        );
      } catch (err) {
        this.logger.warn('[processSeasonTransition] Lỗi cập nhật reputation cuối mùa:', err);
      }

      // 6.6. Reset growth only for this world's players; other worlds may still be mid-season.
      try {
        await this.prisma.player_attribute_history.deleteMany({
          where: { players: { world_id: worldId } },
        });
      } catch (err) {
        this.logger.warn('[processSeasonTransition] Lỗi dọn dẹp player_attribute_history:', err);
      }

      // 6.7. Xóa toàn bộ các đề nghị chuyển nhượng & nhân sự REJECTED và CANCELLED của mùa cũ trong thế giới này
      try {
        await this.prisma.transfer_offers.deleteMany({
          where: {
            status: { in: ['REJECTED', 'CANCELLED'] },
            players: { world_id: worldId },
          },
        });
        if (typeof this.prisma.staff_offers?.deleteMany === 'function') {
          await this.prisma.staff_offers.deleteMany({
            where: {
              status: { in: ['REJECTED', 'CANCELLED'] },
              clubs_staff_offers_club_idToclubs: { world_id: worldId },
            },
          });
        }
        this.logger.log('🧹 [processSeasonTransition] Đã xóa toàn bộ đề nghị chuyển nhượng & nhân sự REJECTED và CANCELLED của mùa cũ khi chuyển sang mùa mới.');
      } catch (err) {
        this.logger.warn('[processSeasonTransition] Lỗi dọn dẹp transfer_offers/staff_offers mùa cũ:', err);
      }

      // 7. Đóng mùa giải cũ
      await this.prisma.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM seasons WHERE id = ${completedSeason.id} FOR UPDATE`;
        await tx.seasons.update({ where: { id: completedSeason.id }, data: { status: 'COMPLETED' } });
        await tx.club_sponsorships.updateMany({
          where: { status: { in: ['ACTIVE', 'OFFERED'] }, OR: [
            { season_id: completedSeason.id },
            { season_id: null, clubs: { world_id: worldId } },
          ] },
          data: { status: 'EXPIRED', end_date: new Date() },
        });
      });
      await this.academyService.expireSeason(completedSeason.id);

      // 8. Khởi tạo Mùa giải mới & Sinh toàn bộ lịch đấu Day 1
      let newSeasonResult: any = null;
      if (dto.initializeNewSeason !== false) {
        newSeasonResult = await this.initializeNewSeason({
          worldId: worldId.toString(),
          seasonNumber: nextSeasonNumber,
          autoGenerateFixtures: true,
          countryId: dto.countryId,
        }, continentalQualifications);

        // Cập nhật ngày thế giới tích lũy
        await this.prisma.$executeRaw`
          UPDATE server_timeline 
          SET world_day = world_day + 1,
              updated_at = UTC_TIMESTAMP()
          WHERE world_id = ${worldId}
        `;
      }

      // 9. Khâu 6: Phân phối Tài chính, Tiền thưởng thứ hạng & Mục tiêu CLB (Mục 4)
      let financeResult: any = { totalPrizesDistributed: 0, clubsRewardedCount: 0, objectivesProcessedCount: 0 };
      if (dto.distributeFinances !== false) {
        financeResult = await this.distributeSeasonFinancesAndObjectives(
          completedSeason,
          newSeasonResult ? newSeasonResult.season : null,
          domesticCompSeasons,
        );
      }

      const financeHistoryCleanup = newSeasonResult?.season?.id
        ? await purgePreviousSeasonFinances(this.prisma, worldId, BigInt(newSeasonResult.season.id)) : { count: 0 };

      // 10. Khâu 7: Duy trì CLB không có chủ (đôn U21 quá tuổi, bổ sung Đội 1, sinh cầu thủ trẻ mới khi hụt, tài trợ & nền tài chính)
      //     + gọi duy nhất AiStaffLifecycleService.ensureAiClubsStaffCoverage (truyền danh sách HLV vừa sa thải ở Step 3.5 để không đề nghị lại)
      let aiMaintenanceResult: any = null;
      if (dto.maintainAiClubs !== false && newSeasonResult?.season?.id) {
        const nextSeasonNumberVal = Number(newSeasonResult.season.seasonNumber || nextSeasonNumber);
        const nextSeasonStartDate = newSeasonResult.season.startDate ? new Date(newSeasonResult.season.startDate) : new Date();
        const nextSeasonTotalDays = Number(newSeasonResult.season.totalDays || 36);
        let baseMaintenance: any = {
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
        };
        try {
          baseMaintenance = await this.getAiClubMaintenanceService().maintainUnownedClubsForNewSeason(
            worldId,
            {
              id: BigInt(newSeasonResult.season.id),
              season_number: nextSeasonNumberVal,
              start_date: nextSeasonStartDate,
              total_days: nextSeasonTotalDays,
            },
            dto.countryId,
            Math.random,
            { skipStaffCoverage: true, skipFirstTeamRecruitment: true },
          );
        } catch (err) {
          this.logger.error('[processSeasonTransition] Lỗi maintainUnownedClubsForNewSeason:', err);
        }

        let playerRecruitment: any = { offersCreatedCount: 0, fallbackGeneratedSeniorPlayersCount: 0 };
        try {
          playerRecruitment = await this.getAiPlayerRecruitmentService().ensureAiClubsFreeAgentOffers(
            worldId,
            {
              seasonId: BigInt(newSeasonResult.season.id),
              seasonNumber: nextSeasonNumberVal,
              seasonDay: 1,
              totalDays: nextSeasonTotalDays,
              referenceDate: nextSeasonStartDate,
            },
            { countryId: dto.countryId },
          );
        } catch (err) {
          this.logger.error('[processSeasonTransition] Lỗi ensureAiClubsFreeAgentOffers:', err);
        }

        let staffCoverage: any = { offersCreatedCount: 0, fallbackGeneratedStaffCount: 0 };
        try {
          staffCoverage = await this.getAiStaffLifecycleService().ensureAiClubsStaffCoverage(
            worldId,
            {
              seasonNumber: nextSeasonNumberVal,
              seasonDay: 1,
              totalDays: nextSeasonTotalDays,
              referenceDate: nextSeasonStartDate,
            },
            {
              countryId: dto.countryId,
              excludedStaffByClub: endSeasonExcludedStaffByClub,
              avoidStyleByClub: endSeasonAvoidStyleByClub,
            },
          );
        } catch (err) {
          this.logger.error('[processSeasonTransition] Lỗi ensureAiClubsStaffCoverage:', err);
        }

        aiMaintenanceResult = {
          ...baseMaintenance,
          aiPlayerOffersSentCount: playerRecruitment.offersCreatedCount,
          aiGeneratedSeniorPlayersCount:
            baseMaintenance.aiGeneratedSeniorPlayersCount +
            playerRecruitment.fallbackGeneratedSeniorPlayersCount,
          aiPlayerRecruitment: playerRecruitment,
          aiStaffOffersSentCount: staffCoverage.offersCreatedCount,
          aiGeneratedStaffCount: staffCoverage.fallbackGeneratedStaffCount,
          aiStaffCoverage: staffCoverage,
        };
      }

      return {
        success: true,
        message: `Chuyển giao thành công từ Mùa ${completedSeason.season_number} sang Mùa ${nextSeasonNumber}`,
        completedSeason: {
          id: completedSeason.id.toString(),
          name: completedSeason.name,
          seasonNumber: completedSeason.season_number,
        },
        nextSeason: newSeasonResult ? newSeasonResult.season : null,
        summary: `Đã xử lý ${promotions.length} suất thăng hạng, ${relegations.length} suất rớt hạng, ${continentalQualifications.length} suất dự Cúp Châu Lục. Trao ${financeResult.totalPrizesDistributed.toLocaleString()} CASH tiền thưởng cho ${financeResult.clubsRewardedCount} CLB.`,
        countryRankingUpdate,
        promotions,
        relegations,
        continentalQualifications,
        playersAgedCount,
        staffAgedCount,
        retirementResult,
        seasonalDeclineResult,
        contractResult,
        suspensionResult,
        financeResult,
        financeHistoryCleanup,
        endSeasonCoachSackingResult,
        aiMaintenanceResult,
        awardResult,
        trophyAwardsResult,
        newSeasonResult,
      };
    } catch (err) {
      if (typeof this.prisma.seasons?.updateMany === 'function') {
        await this.prisma.seasons.updateMany({
          where: { id: completedSeason.id, status: 'TRANSITIONING' },
          data: { status: 'ACTIVE' },
        }).catch(() => undefined);
      }
      throw err;
    }
  }



  /**
   * Tự động kiểm tra và tiến vòng đấu loại trực tiếp (Knockout Stages) cho Cúp Quốc Gia & Cúp Châu Lục
   * Được gọi mỗi khi game world chuyển ngày (advanceDay)
   */
  async progressKnockoutStages(seasonId: bigint, currentSeasonDay: number) {
    const season = await this.prisma.seasons.findUnique({ where: { id: seasonId } });
    if (!season) return { progressedCount: 0 };

    let totalMatchesCreated = 0;
    const countries = await this.prisma.countries.findMany({ select: { id: true, name: true, code: true, continent: true } });
    const clubCountryMap = new Map<string, { code?: string | null; continent?: string | null }>();
    countries.forEach((c) => clubCountryMap.set(c.id.toString(), { code: c.code, continent: c.continent }));
    const hostClubs = await this.prisma.clubs.findMany({
      where: { world_id: season.world_id },
      select: { id: true, countries: { select: { code: true } } },
    });
    const hostCountryMap = new Map(hostClubs.map(club => [club.id.toString(), club.countries]));

    // =========================================================================
    // 1. TIẾN VÒNG CÚP QUỐC GIA (DOMESTIC_CUP - 9 VÒNG KNOCKOUT)
    // =========================================================================
    const domesticCupSeasons = await this.prisma.competition_seasons.findMany({
      where: {
        season_id: seasonId,
        competitions: { competition_type: 'DOMESTIC_CUP' },
      },
      include: {
        competition_stages: {
          include: {
            stage_rounds: { orderBy: { round_no: 'asc' } },
            stage_groups: true,
          },
        },
      },
    });

    for (const cs of domesticCupSeasons) {
      const stage = cs.competition_stages.find((s) => s.stage_type === 'KNOCKOUT') || cs.competition_stages[0];
      if (!stage || !cs.country_id) continue;
      const group = stage.stage_groups[0] || (await this.ensureStageGroup(stage.id, 'Main Bracket', 'MAIN', 1));
      const countryObj = clubCountryMap.get(cs.country_id.toString());

      // Helper lấy đội thắng của 1 trận knockout đơn
      const getMatchWinnerId = singleMatchWinner;

      // Helper tạo trận cho vòng tiếp theo
      const scheduleRoundMatches = async (targetRoundNo: number, targetDay: number, roundName: string, pairedTeams: Array<{ home: bigint; away: bigint }>) => {
        const round = await this.ensureStageRound(stage.id, season, targetRoundNo, targetDay, roundName);
        const matchDate = this.getSeasonDate(season, targetDay);
        const newMatches: any[] = [];

        for (let i = 0; i < pairedTeams.length; i++) {
          const p = pairedTeams[i];
          newMatches.push({
            competition_season_id: cs.id,
            stage_id: stage.id,
            round_id: round.id,
            group_id: group.id,
            season_id: season.id,
            season_day: targetDay,
            ...getMatchScheduleFromLocalSlot(
              this.cupLocalKickoffSlots,
              i + Number(p.home + p.away),
              countryObj,
              matchDate,
            ),
            home_club_id: p.home,
            away_club_id: p.away,
            stadium_id: null,
            status: 'SCHEDULED',
            match_type: 'COMPETITIVE' as any,
            result_type: 'REGULAR' as any,
          });
        }
        if (newMatches.length > 0) {
          await this.prisma.matches.createMany({ data: newMatches });
          totalMatchesCreated += newMatches.length;
        }
      };

      // Vòng 1 -> Vòng 2 (Sau Day 4: lấy các đội thắng V1 + 64 đội Tier 3 -> Day 7)
      if (currentSeasonDay >= 5) {
        const r2Matches = await this.prisma.matches.count({ where: { competition_season_id: cs.id, season_day: 7 } });
        if (r2Matches === 0) {
          const r1Matches = await this.prisma.matches.findMany({ where: { competition_season_id: cs.id, season_day: 4 } });
          const r1Completed = r1Matches.filter((m) => isFinishedMatch(m) && singleMatchWinner(m) !== null);
          if (r1Matches.length > 0 && r1Completed.length === r1Matches.length) {
            const winnersV1 = r1Matches.map(getMatchWinnerId).filter((id): id is bigint => id !== null);
            let tier3Clubs = await this.prisma.clubs.findMany({
              where: { world_id: season.world_id, country_id: cs.country_id, current_competition_id: 3n },
              select: { id: true },
              orderBy: { id: 'asc' },
            });
            if (tier3Clubs.length < 64) {
              tier3Clubs = await this.prisma.clubs.findMany({
                where: { world_id: season.world_id, country_id: cs.country_id },
                skip: 48,
                take: 64,
                select: { id: true },
                orderBy: { reputation: 'desc' },
              });
            }
            const pool = [...tier3Clubs.map((c) => c.id), ...winnersV1];
            const pairs: Array<{ home: bigint; away: bigint }> = [];
            for (let i = 0; i < Math.floor(pool.length / 2); i++) {
              pairs.push({ home: pool[i], away: pool[pool.length - 1 - i] });
            }
            await scheduleRoundMatches(2, 7, 'Round 2 (+ Tier 3)', pairs);
          }
        }
      }

      // Vòng 2 -> Vòng 3 (Sau Day 7: lấy các đội thắng V2 + 32 đội Tier 2 -> Day 10)
      if (currentSeasonDay >= 8) {
        const r3Matches = await this.prisma.matches.count({ where: { competition_season_id: cs.id, season_day: 10 } });
        if (r3Matches === 0) {
          const r2Matches = await this.prisma.matches.findMany({ where: { competition_season_id: cs.id, season_day: 7 } });
          const r2Completed = r2Matches.filter((m) => isFinishedMatch(m) && singleMatchWinner(m) !== null);
          if (r2Matches.length > 0 && r2Completed.length === r2Matches.length) {
            const winnersV2 = r2Matches.map(getMatchWinnerId).filter((id): id is bigint => id !== null);
            let tier2Clubs = await this.prisma.clubs.findMany({
              where: { world_id: season.world_id, country_id: cs.country_id, current_competition_id: 2n },
              select: { id: true },
              orderBy: { id: 'asc' },
            });
            if (tier2Clubs.length < 32) {
              tier2Clubs = await this.prisma.clubs.findMany({
                where: { world_id: season.world_id, country_id: cs.country_id },
                skip: 16,
                take: 32,
                select: { id: true },
                orderBy: { reputation: 'desc' },
              });
            }
            const pool = [...tier2Clubs.map((c) => c.id), ...winnersV2];
            const pairs: Array<{ home: bigint; away: bigint }> = [];
            for (let i = 0; i < Math.floor(pool.length / 2); i++) {
              pairs.push({ home: pool[i], away: pool[pool.length - 1 - i] });
            }
            await scheduleRoundMatches(3, 10, 'Round 3 (+ Tier 2)', pairs);
          }
        }
      }

      // Vòng 3 -> Vòng 4 (Sau Day 10: lấy các đội thắng V3 + 16 đội Tier 1 -> Day 13)
      if (currentSeasonDay >= 11) {
        const r4Matches = await this.prisma.matches.count({ where: { competition_season_id: cs.id, season_day: 13 } });
        if (r4Matches === 0) {
          const r3Matches = await this.prisma.matches.findMany({ where: { competition_season_id: cs.id, season_day: 10 } });
          const r3Completed = r3Matches.filter((m) => isFinishedMatch(m) && singleMatchWinner(m) !== null);
          if (r3Matches.length > 0 && r3Completed.length === r3Matches.length) {
            const winnersV3 = r3Matches.map(getMatchWinnerId).filter((id): id is bigint => id !== null);
            let tier1Clubs = await this.prisma.clubs.findMany({
              where: { world_id: season.world_id, country_id: cs.country_id, current_competition_id: 1n },
              select: { id: true },
              orderBy: { id: 'asc' },
            });
            if (tier1Clubs.length < 16) {
              tier1Clubs = await this.prisma.clubs.findMany({
                where: { world_id: season.world_id, country_id: cs.country_id },
                take: 16,
                select: { id: true },
                orderBy: { reputation: 'desc' },
              });
            }
            const pool = [...tier1Clubs.map((c) => c.id), ...winnersV3];
            const pairs: Array<{ home: bigint; away: bigint }> = [];
            for (let i = 0; i < Math.floor(pool.length / 2); i++) {
              pairs.push({ home: pool[i], away: pool[pool.length - 1 - i] });
            }
            await scheduleRoundMatches(4, 13, 'Round 4 (+ Tier 1 - Round of 64)', pairs);
          }
        }
      }

      // Vòng 4 -> Vòng 5 (Sau Day 13 -> Day 16)
      if (currentSeasonDay >= 14) {
        const r5Matches = await this.prisma.matches.count({ where: { competition_season_id: cs.id, season_day: 16 } });
        if (r5Matches === 0) {
          const r4Matches = await this.prisma.matches.findMany({ where: { competition_season_id: cs.id, season_day: 13 } });
          const r4Completed = r4Matches.filter((m) => isFinishedMatch(m) && singleMatchWinner(m) !== null);
          if (r4Matches.length > 0 && r4Completed.length === r4Matches.length) {
            const pool = r4Matches.map(getMatchWinnerId).filter((id): id is bigint => id !== null);
            const pairs: Array<{ home: bigint; away: bigint }> = [];
            for (let i = 0; i < Math.floor(pool.length / 2); i++) {
              pairs.push({ home: pool[i], away: pool[pool.length - 1 - i] });
            }
            await scheduleRoundMatches(5, 16, 'Round of 32', pairs);
          }
        }
      }

      // Vòng 5 -> Vòng 6 (Sau Day 16 -> Day 21 - Vòng 1/8)
      if (currentSeasonDay >= 17) {
        const r6Matches = await this.prisma.matches.count({ where: { competition_season_id: cs.id, season_day: 21 } });
        if (r6Matches === 0) {
          const r5Matches = await this.prisma.matches.findMany({ where: { competition_season_id: cs.id, season_day: 16 } });
          const r5Completed = r5Matches.filter((m) => isFinishedMatch(m) && singleMatchWinner(m) !== null);
          if (r5Matches.length > 0 && r5Completed.length === r5Matches.length) {
            const pool = r5Matches.map(getMatchWinnerId).filter((id): id is bigint => id !== null);
            const pairs: Array<{ home: bigint; away: bigint }> = [];
            for (let i = 0; i < Math.floor(pool.length / 2); i++) {
              pairs.push({ home: pool[i], away: pool[pool.length - 1 - i] });
            }
            await scheduleRoundMatches(6, 21, 'Round of 16', pairs);
          }
        }
      }

      // Vòng 6 -> Vòng 7 (Sau Day 21 -> Day 24 - Tứ Kết)
      if (currentSeasonDay >= 22) {
        const r7Matches = await this.prisma.matches.count({ where: { competition_season_id: cs.id, season_day: 24 } });
        if (r7Matches === 0) {
          const r6Matches = await this.prisma.matches.findMany({ where: { competition_season_id: cs.id, season_day: 21 } });
          const r6Completed = r6Matches.filter((m) => isFinishedMatch(m) && singleMatchWinner(m) !== null);
          if (r6Matches.length > 0 && r6Completed.length === r6Matches.length) {
            const pool = r6Matches.map(getMatchWinnerId).filter((id): id is bigint => id !== null);
            const pairs: Array<{ home: bigint; away: bigint }> = [];
            for (let i = 0; i < Math.floor(pool.length / 2); i++) {
              pairs.push({ home: pool[i], away: pool[pool.length - 1 - i] });
            }
            await scheduleRoundMatches(7, 24, 'Quarter-finals', pairs);
          }
        }
      }

      // Vòng 7 -> Vòng 8 (Sau Day 24 -> Day 27 - Bán Kết)
      if (currentSeasonDay >= 25) {
        const r8Matches = await this.prisma.matches.count({ where: { competition_season_id: cs.id, season_day: 27 } });
        if (r8Matches === 0) {
          const r7Matches = await this.prisma.matches.findMany({ where: { competition_season_id: cs.id, season_day: 24 } });
          const r7Completed = r7Matches.filter((m) => isFinishedMatch(m) && singleMatchWinner(m) !== null);
          if (r7Matches.length > 0 && r7Completed.length === r7Matches.length) {
            const pool = r7Matches.map(getMatchWinnerId).filter((id): id is bigint => id !== null);
            const pairs: Array<{ home: bigint; away: bigint }> = [];
            for (let i = 0; i < Math.floor(pool.length / 2); i++) {
              pairs.push({ home: pool[i], away: pool[pool.length - 1 - i] });
            }
            await scheduleRoundMatches(8, 27, 'Semi-finals', pairs);
          }
        }
      }

      // Vòng 8 -> Vòng 9 (Sau Day 27 -> Day 33 - Chung Kết)
      if (currentSeasonDay >= 28) {
        const r9Matches = await this.prisma.matches.count({ where: { competition_season_id: cs.id, season_day: 33 } });
        if (r9Matches === 0) {
          const r8Matches = await this.prisma.matches.findMany({ where: { competition_season_id: cs.id, season_day: 27 } });
          const r8Completed = r8Matches.filter((m) => isFinishedMatch(m) && singleMatchWinner(m) !== null);
          if (r8Matches.length > 0 && r8Completed.length === r8Matches.length) {
            const pool = r8Matches.map(getMatchWinnerId).filter((id): id is bigint => id !== null);
            if (pool.length >= 2) {
              const pairs = [{ home: pool[0], away: pool[1] }];
              await scheduleRoundMatches(9, 33, 'Final', pairs);
            }
          }
        }
      }
    }

    // =========================================================================
    // 2. TIẾN VÒNG CÚP CHÂU LỤC (CONTINENTAL_CLUB_C1, C2, C3)
    // =========================================================================
    const continentalCompSeasons = await this.prisma.competition_seasons.findMany({
      where: {
        season_id: seasonId,
        competitions: {
          competition_type: { in: ['CONTINENTAL_CLUB_C1', 'CONTINENTAL_CLUB_C2', 'CONTINENTAL_CLUB_C3'] },
        },
      },
      include: {
        competition_stages: {
          include: {
            stage_groups: { orderBy: { order_no: 'asc' } },
            stage_rounds: { orderBy: { round_no: 'asc' }, include: { knockout_round_rules: true } },
          },
        },
      },
    });

    for (const cs of continentalCompSeasons) {
      const groupStage = cs.competition_stages.find((s) => s.stage_type === 'GROUP');
      let knockoutStage: any = cs.competition_stages.find((s) => s.stage_type === 'KNOCKOUT');
      if (!groupStage) continue;

      if (!knockoutStage) {
        knockoutStage = await this.prisma.competition_stages.create({
          data: {
            competition_season_id: cs.id,
            name: 'Knockout Stage',
            stage_type: 'KNOCKOUT',
            order_no: 2,
            status: 'ACTIVE',
          },
        });
      }

      // Helper tính đội thắng sau 2 lượt trận
      const getWinnerOfTwoLegs = (first: any, second: any) => {
        const round = knockoutStage.stage_rounds?.find((r: any) => r.id === second.round_id);
        return twoLegWinner(first, second, round?.knockout_round_rules?.[0]?.away_goals_rule ?? false);
      };

      // Vòng Bảng -> Vòng 1/8 (Sau Day 22: Nhất và Nhì 8 bảng -> 8 cặp đấu Lượt đi Day 25, Lượt về Day 26)
      if (currentSeasonDay >= 23) {
        const r16Matches = await this.prisma.matches.count({
          where: { competition_season_id: cs.id, stage_id: knockoutStage.id, season_day: 25 },
        });
        if (r16Matches === 0) {
          const groupMatches = await this.prisma.matches.findMany({
            where: { competition_season_id: cs.id, stage_id: groupStage.id },
          });
          const allGroupCompleted = groupMatches.length > 0 && groupMatches.every((m) => isFinishedMatch(m));
          if (allGroupCompleted) {
            // Tính BXH 8 bảng
            const firstPlaces: bigint[] = [];
            const secondPlaces: bigint[] = [];

            for (const grp of groupStage.stage_groups) {
              const grpMatches = groupMatches.filter((m) => m.group_id === grp.id);
              const table = new Map<string, { clubId: bigint; pts: number; gd: number; gf: number }>();

              grpMatches.forEach((m) => {
                const hId = m.home_club_id.toString();
                const aId = m.away_club_id.toString();
                if (!table.has(hId)) table.set(hId, { clubId: m.home_club_id, pts: 0, gd: 0, gf: 0 });
                if (!table.has(aId)) table.set(aId, { clubId: m.away_club_id, pts: 0, gd: 0, gf: 0 });

                const h = table.get(hId)!;
                const a = table.get(aId)!;
                const hs = m.home_score || 0;
                const as = m.away_score || 0;
                h.gf += hs; a.gf += as;
                h.gd += (hs - as); a.gd += (as - hs);
                if (hs > as) h.pts += 3;
                else if (as > hs) a.pts += 3;
                else { h.pts += 1; a.pts += 1; }
              });

              const sorted = Array.from(table.values()).sort((x, y) => y.pts - x.pts || y.gd - x.gd || y.gf - x.gf);
              if (sorted[0]) firstPlaces.push(sorted[0].clubId);
              if (sorted[1]) secondPlaces.push(sorted[1].clubId);
            }

            if (firstPlaces.length === 8 && secondPlaces.length === 8) {
              const roundLeg1 = await this.ensureStageRound(knockoutStage.id, season, 1, 25, 'Round of 16 - 1st Leg');
              const roundLeg2 = await this.ensureStageRound(knockoutStage.id, season, 2, 26, 'Round of 16 - 2nd Leg');
              const matches16: any[] = [];

              for (let i = 0; i < 8; i++) {
                const firstTeam = firstPlaces[i];
                const secondTeam = secondPlaces[(i + 1) % 8]; // Nhất bảng này gặp Nhì bảng khác

                // Lượt đi Day 25: Sân đội nhì
                matches16.push({
                  competition_season_id: cs.id,
                  stage_id: knockoutStage.id,
                  round_id: roundLeg1.id,
                  group_id: null,
                  season_id: season.id,
                  season_day: 25,
                  ...getMatchScheduleFromLocalSlot(
                    this.cupLocalKickoffSlots,
                    i + Number(firstTeam + secondTeam),
                    hostCountryMap.get(secondTeam.toString()),
                    this.getSeasonDate(season, 25),
                  ),
                  home_club_id: secondTeam,
                  away_club_id: firstTeam,
                  stadium_id: null,
                  status: 'SCHEDULED',
                  match_type: 'COMPETITIVE' as any,
                  result_type: 'REGULAR' as any,
                });

                // Lượt về Day 26: Sân đội nhất
                matches16.push({
                  competition_season_id: cs.id,
                  stage_id: knockoutStage.id,
                  round_id: roundLeg2.id,
                  group_id: null,
                  season_id: season.id,
                  season_day: 26,
                  ...getMatchScheduleFromLocalSlot(
                    this.cupLocalKickoffSlots,
                    i + Number(firstTeam + secondTeam),
                    hostCountryMap.get(firstTeam.toString()),
                    this.getSeasonDate(season, 26),
                  ),
                  home_club_id: firstTeam,
                  away_club_id: secondTeam,
                  stadium_id: null,
                  status: 'SCHEDULED',
                  match_type: 'COMPETITIVE' as any,
                  result_type: 'REGULAR' as any,
                });
              }

              await this.prisma.matches.createMany({ data: matches16 });
              totalMatchesCreated += matches16.length;
            }
          }
        }
      }

      // Vòng 1/8 -> Tứ Kết (Sau Day 26: 8 đội thắng -> 4 cặp Lượt đi Day 28, Lượt về Day 29)
      if (currentSeasonDay >= 27) {
        const qfMatches = await this.prisma.matches.count({
          where: { competition_season_id: cs.id, stage_id: knockoutStage.id, season_day: 28 },
        });
        if (qfMatches === 0) {
          const leg1Matches = await this.prisma.matches.findMany({ where: { competition_season_id: cs.id, stage_id: knockoutStage.id, season_day: 25 } });
          const leg2Matches = await this.prisma.matches.findMany({ where: { competition_season_id: cs.id, stage_id: knockoutStage.id, season_day: 26 } });
          if (leg1Matches.length === 8 && leg2Matches.length === 8 && leg1Matches.every(isFinishedMatch) && leg2Matches.every(isFinishedMatch)) {
            const winners8: bigint[] = [];
            for (let i = 0; i < 8; i++) {
              const l1 = leg1Matches[i];
              const l2 = leg2Matches.find((m) => m.home_club_id === l1.away_club_id && m.away_club_id === l1.home_club_id);
              const winner = l2 ? getWinnerOfTwoLegs(l1, l2) : null;
              if (winner !== null) winners8.push(winner);
            }
            if (winners8.length === 8) {
              const rLeg1 = await this.ensureStageRound(knockoutStage.id, season, 3, 28, 'Quarter-finals - 1st Leg');
              const rLeg2 = await this.ensureStageRound(knockoutStage.id, season, 4, 29, 'Quarter-finals - 2nd Leg');
              const matchesQF: any[] = [];
              for (let i = 0; i < 4; i++) {
                const tA = winners8[i];
                const tB = winners8[7 - i];
                matchesQF.push({
                  competition_season_id: cs.id,
                  stage_id: knockoutStage.id,
                  round_id: rLeg1.id,
                  group_id: null,
                  season_id: season.id,
                  season_day: 28,
                  ...getMatchScheduleFromLocalSlot(
                    this.cupLocalKickoffSlots,
                    i + Number(tA + tB),
                    hostCountryMap.get(tA.toString()),
                    this.getSeasonDate(season, 28),
                  ),
                  home_club_id: tA,
                  away_club_id: tB,
                  stadium_id: null,
                  status: 'SCHEDULED',
                  match_type: 'COMPETITIVE' as any,
                  result_type: 'REGULAR' as any,
                });
                matchesQF.push({
                  competition_season_id: cs.id,
                  stage_id: knockoutStage.id,
                  round_id: rLeg2.id,
                  group_id: null,
                  season_id: season.id,
                  season_day: 29,
                  ...getMatchScheduleFromLocalSlot(
                    this.cupLocalKickoffSlots,
                    i + Number(tA + tB),
                    hostCountryMap.get(tB.toString()),
                    this.getSeasonDate(season, 29),
                  ),
                  home_club_id: tB,
                  away_club_id: tA,
                  stadium_id: null,
                  status: 'SCHEDULED',
                  match_type: 'COMPETITIVE' as any,
                  result_type: 'REGULAR' as any,
                });
              }
              await this.prisma.matches.createMany({ data: matchesQF });
              totalMatchesCreated += matchesQF.length;
            }
          }
        }
      }

      // Tứ Kết -> Bán Kết (Sau Day 29: 4 đội thắng -> 2 cặp Lượt đi Day 31, Lượt về Day 32)
      if (currentSeasonDay >= 30) {
        const sfMatches = await this.prisma.matches.count({
          where: { competition_season_id: cs.id, stage_id: knockoutStage.id, season_day: 31 },
        });
        if (sfMatches === 0) {
          const leg1Matches = await this.prisma.matches.findMany({ where: { competition_season_id: cs.id, stage_id: knockoutStage.id, season_day: 28 } });
          const leg2Matches = await this.prisma.matches.findMany({ where: { competition_season_id: cs.id, stage_id: knockoutStage.id, season_day: 29 } });
          if (leg1Matches.length === 4 && leg2Matches.length === 4 && leg1Matches.every(isFinishedMatch) && leg2Matches.every(isFinishedMatch)) {
            const winners4: bigint[] = [];
            for (let i = 0; i < 4; i++) {
              const l1 = leg1Matches[i];
              const l2 = leg2Matches.find((m) => m.home_club_id === l1.away_club_id && m.away_club_id === l1.home_club_id);
              const winner = l2 ? getWinnerOfTwoLegs(l1, l2) : null;
              if (winner !== null) winners4.push(winner);
            }
            if (winners4.length === 4) {
              const rLeg1 = await this.ensureStageRound(knockoutStage.id, season, 5, 31, 'Semi-finals - 1st Leg');
              const rLeg2 = await this.ensureStageRound(knockoutStage.id, season, 6, 32, 'Semi-finals - 2nd Leg');
              const matchesSF: any[] = [];
              for (let i = 0; i < 2; i++) {
                const tA = winners4[i];
                const tB = winners4[3 - i];
                matchesSF.push({
                  competition_season_id: cs.id,
                  stage_id: knockoutStage.id,
                  round_id: rLeg1.id,
                  group_id: null,
                  season_id: season.id,
                  season_day: 31,
                  ...getMatchScheduleFromLocalSlot(
                    this.cupLocalKickoffSlots,
                    i + Number(tA + tB),
                    hostCountryMap.get(tA.toString()),
                    this.getSeasonDate(season, 31),
                  ),
                  home_club_id: tA,
                  away_club_id: tB,
                  stadium_id: null,
                  status: 'SCHEDULED',
                  match_type: 'COMPETITIVE' as any,
                  result_type: 'REGULAR' as any,
                });
                matchesSF.push({
                  competition_season_id: cs.id,
                  stage_id: knockoutStage.id,
                  round_id: rLeg2.id,
                  group_id: null,
                  season_id: season.id,
                  season_day: 32,
                  ...getMatchScheduleFromLocalSlot(
                    this.cupLocalKickoffSlots,
                    i + Number(tA + tB),
                    hostCountryMap.get(tB.toString()),
                    this.getSeasonDate(season, 32),
                  ),
                  home_club_id: tB,
                  away_club_id: tA,
                  stadium_id: null,
                  status: 'SCHEDULED',
                  match_type: 'COMPETITIVE' as any,
                  result_type: 'REGULAR' as any,
                });
              }
              await this.prisma.matches.createMany({ data: matchesSF });
              totalMatchesCreated += matchesSF.length;
            }
          }
        }
      }

      // Bán Kết -> Chung Kết Cúp Châu Lục (Sau Day 32: 2 đội thắng -> 1 trận duy nhất Day 34)
      if (currentSeasonDay >= 33) {
        const finalMatches = await this.prisma.matches.count({
          where: { competition_season_id: cs.id, stage_id: knockoutStage.id, season_day: 34 },
        });
        if (finalMatches === 0) {
          const leg1Matches = await this.prisma.matches.findMany({ where: { competition_season_id: cs.id, stage_id: knockoutStage.id, season_day: 31 } });
          const leg2Matches = await this.prisma.matches.findMany({ where: { competition_season_id: cs.id, stage_id: knockoutStage.id, season_day: 32 } });
          if (leg1Matches.length === 2 && leg2Matches.length === 2 && leg1Matches.every(isFinishedMatch) && leg2Matches.every(isFinishedMatch)) {
            const finalists: bigint[] = [];
            for (let i = 0; i < 2; i++) {
              const l1 = leg1Matches[i];
              const l2 = leg2Matches.find((m) => m.home_club_id === l1.away_club_id && m.away_club_id === l1.home_club_id);
              const winner = l2 ? getWinnerOfTwoLegs(l1, l2) : null;
              if (winner !== null) finalists.push(winner);
            }
            if (finalists.length === 2) {
              const rFinal = await this.ensureStageRound(knockoutStage.id, season, 7, 34, 'Continental Cup Final');
              await this.prisma.matches.create({
                data: {
                  competition_season_id: cs.id,
                  stage_id: knockoutStage.id,
                  round_id: rFinal.id,
                  group_id: null,
                  season_id: season.id,
                  season_day: 34,
                  ...getMatchScheduleFromLocalSlot(
                    this.cupLocalKickoffSlots,
                    Number(finalists[0] + finalists[1]),
                    hostCountryMap.get(finalists[0].toString()),
                    this.getSeasonDate(season, 34),
                  ),
                  home_club_id: finalists[0],
                  away_club_id: finalists[1],
                  stadium_id: null,
                  status: 'SCHEDULED',
                  match_type: 'COMPETITIVE' as any,
                  result_type: 'REGULAR' as any,
                },
              });
              totalMatchesCreated += 1;
            }
          }
        }
      }
    }

    // =========================================================================
    // 3. TIẾN VÒNG CÚP TRẺ U21 QUỐC NỘI (DOMESTIC_YOUTH_CUP - HYBRID: GROUP -> KNOCKOUT)
    // =========================================================================
    const youthCompSeasons = await this.prisma.competition_seasons.findMany({
      where: {
        season_id: seasonId,
        competitions: { competition_type: 'DOMESTIC_YOUTH_CUP' },
      },
      include: {
        competition_stages: {
          include: {
            stage_groups: { orderBy: { order_no: 'asc' } },
            stage_rounds: { orderBy: { round_no: 'asc' } },
          },
        },
      },
    });

    for (const cs of youthCompSeasons) {
      const groupStage = cs.competition_stages.find((s) => s.stage_type === 'GROUP') || cs.competition_stages[0];
      let knockoutStage: any = cs.competition_stages.find((s) => s.stage_type === 'KNOCKOUT');
      if (!groupStage) continue;

      if (!knockoutStage) {
        knockoutStage = await this.prisma.competition_stages.create({
          data: {
            competition_season_id: cs.id,
            name: 'Knockout Stage',
            stage_type: 'KNOCKOUT',
            order_no: 2,
            status: 'ACTIVE',
          },
        });
      }

      const countryObj = cs.country_id ? clubCountryMap.get(cs.country_id.toString()) : undefined;

      // Helper lấy đội thắng trận Knockout đơn U21
      const getMatchWinnerId = singleMatchWinner;

      // Vòng Bảng -> Vòng 1/8 (Sau Day 17: Nhất & Nhì 8 bảng A..H -> 8 cặp Vòng 1/8 Day 20)
      if (currentSeasonDay >= 18) {
        const r16Matches = await this.prisma.matches.count({
          where: { competition_season_id: cs.id, stage_id: knockoutStage.id, season_day: 20 },
        });
        if (r16Matches === 0) {
          const groupMatches = await this.prisma.matches.findMany({
            where: { competition_season_id: cs.id, stage_id: groupStage.id },
          });
          const allGroupCompleted = groupMatches.length > 0 && groupMatches.every((m) => isFinishedMatch(m));
          if (allGroupCompleted) {
            // Lấy Nhất và Nhì 8 bảng A..H (16 đội)
            const firstPlaces: bigint[] = [];
            const secondPlaces: bigint[] = [];

            for (const grp of groupStage.stage_groups) {
              const grpMatches = groupMatches.filter((m) => m.group_id === grp.id);
              const table = new Map<string, { clubId: bigint; pts: number; gd: number; gf: number }>();

              grpMatches.forEach((m) => {
                const hId = m.home_club_id.toString();
                const aId = m.away_club_id.toString();
                if (!table.has(hId)) table.set(hId, { clubId: m.home_club_id, pts: 0, gd: 0, gf: 0 });
                if (!table.has(aId)) table.set(aId, { clubId: m.away_club_id, pts: 0, gd: 0, gf: 0 });

                const h = table.get(hId)!;
                const a = table.get(aId)!;
                const hs = m.home_score || 0;
                const as = m.away_score || 0;
                h.gf += hs; a.gf += as;
                h.gd += (hs - as); a.gd += (as - hs);
                if (hs > as) h.pts += 3;
                else if (as > hs) a.pts += 3;
                else { h.pts += 1; a.pts += 1; }
              });

              const sorted = Array.from(table.values()).sort((x, y) => y.pts - x.pts || y.gd - x.gd || y.gf - x.gf);
              if (sorted[0]) firstPlaces.push(sorted[0].clubId);
              if (sorted[1]) secondPlaces.push(sorted[1].clubId);
            }

            if (firstPlaces.length === 8 && secondPlaces.length === 8) {
              const r16 = await this.ensureStageRound(knockoutStage.id, season, 1, 20, 'Round of 16');
              const matches16: any[] = [];
              // Ghép 8 cặp Vòng 1/8: Nhất bảng này gặp Nhì bảng khác
              const pairings = [
                { home: firstPlaces[0], away: secondPlaces[1] }, // Nhất A vs Nhì B
                { home: firstPlaces[2], away: secondPlaces[3] }, // Nhất C vs Nhì D
                { home: firstPlaces[4], away: secondPlaces[5] }, // Nhất E vs Nhì F
                { home: firstPlaces[6], away: secondPlaces[7] }, // Nhất G vs Nhì H
                { home: firstPlaces[1], away: secondPlaces[0] }, // Nhất B vs Nhì A
                { home: firstPlaces[3], away: secondPlaces[2] }, // Nhất D vs Nhì C
                { home: firstPlaces[5], away: secondPlaces[4] }, // Nhất F vs Nhì E
                { home: firstPlaces[7], away: secondPlaces[6] }, // Nhất H vs Nhì G
              ];

              for (let i = 0; i < pairings.length; i++) {
                const pair = pairings[i];
                matches16.push({
                  competition_season_id: cs.id,
                  stage_id: knockoutStage.id,
                  round_id: r16.id,
                  group_id: null,
                  season_id: season.id,
                  season_day: 20,
                  ...getMatchScheduleFromLocalSlot(
                    this.youthLocalKickoffSlots,
                    i + Number(pair.home + pair.away),
                    countryObj,
                    this.getSeasonDate(season, 20),
                  ),
                  home_club_id: pair.home,
                  away_club_id: pair.away,
                  stadium_id: null,
                  status: 'SCHEDULED',
                  match_type: 'COMPETITIVE' as any,
                  result_type: 'REGULAR' as any,
                });
              }
              await this.prisma.matches.createMany({ data: matches16 });
              totalMatchesCreated += matches16.length;
            }
          }
        }
      }

      // Vòng 1/8 -> Tứ Kết (Sau Day 20: 8 đội thắng Vòng 1/8 -> 4 cặp Tứ Kết Day 23)
      if (currentSeasonDay >= 21) {
        const qfMatches = await this.prisma.matches.count({
          where: { competition_season_id: cs.id, stage_id: knockoutStage.id, season_day: 23 },
        });
        if (qfMatches === 0) {
          const r16Matches = await this.prisma.matches.findMany({
            where: { competition_season_id: cs.id, stage_id: knockoutStage.id, season_day: 20 },
            orderBy: { id: 'asc' },
          });
          if (r16Matches.length === 8 && r16Matches.every((m) => isFinishedMatch(m))) {
            const winners8 = r16Matches.map(getMatchWinnerId).filter((id): id is bigint => id !== null);
            if (winners8.length === 8) {
              const rQF = await this.ensureStageRound(knockoutStage.id, season, 2, 23, 'Quarter-finals');
              const matchesQF: any[] = [];
              // Ghép 4 cặp Tứ Kết: Thắng R16-1 vs R16-2, R16-3 vs R16-4, R16-5 vs R16-6, R16-7 vs R16-8
              for (let i = 0; i < 4; i++) {
                const home = winners8[i * 2];
                const away = winners8[i * 2 + 1];
                matchesQF.push({
                  competition_season_id: cs.id,
                  stage_id: knockoutStage.id,
                  round_id: rQF.id,
                  group_id: null,
                  season_id: season.id,
                  season_day: 23,
                  ...getMatchScheduleFromLocalSlot(
                    this.youthLocalKickoffSlots,
                    i + Number(home + away),
                    countryObj,
                    this.getSeasonDate(season, 23),
                  ),
                  home_club_id: home,
                  away_club_id: away,
                  stadium_id: null,
                  status: 'SCHEDULED',
                  match_type: 'COMPETITIVE' as any,
                  result_type: 'REGULAR' as any,
                });
              }
              await this.prisma.matches.createMany({ data: matchesQF });
              totalMatchesCreated += matchesQF.length;
            }
          }
        }
      }

      // Tứ Kết -> Bán Kết (Sau Day 23: 4 đội thắng Tứ Kết -> 2 trận Bán Kết Day 27)
      if (currentSeasonDay >= 24) {
        const sfMatches = await this.prisma.matches.count({
          where: { competition_season_id: cs.id, stage_id: knockoutStage.id, season_day: 27 },
        });
        if (sfMatches === 0) {
          const qfMatches = await this.prisma.matches.findMany({
            where: { competition_season_id: cs.id, stage_id: knockoutStage.id, season_day: 23 },
            orderBy: { id: 'asc' },
          });
          if (qfMatches.length === 4 && qfMatches.every((m) => isFinishedMatch(m))) {
            const winners4 = qfMatches.map(getMatchWinnerId).filter((id): id is bigint => id !== null);
            if (winners4.length === 4) {
              const rSF = await this.ensureStageRound(knockoutStage.id, season, 3, 27, 'Semi-finals');
              const matchesSF: any[] = [];
              // Bán kết 1: Thắng QF1 vs Thắng QF2; Bán kết 2: Thắng QF3 vs Thắng QF4
              for (let i = 0; i < 2; i++) {
                const home = winners4[i * 2];
                const away = winners4[i * 2 + 1];
                matchesSF.push({
                  competition_season_id: cs.id,
                  stage_id: knockoutStage.id,
                  round_id: rSF.id,
                  group_id: null,
                  season_id: season.id,
                  season_day: 27,
                  ...getMatchScheduleFromLocalSlot(
                    this.youthLocalKickoffSlots,
                    i + Number(home + away),
                    countryObj,
                    this.getSeasonDate(season, 27),
                  ),
                  home_club_id: home,
                  away_club_id: away,
                  stadium_id: null,
                  status: 'SCHEDULED',
                  match_type: 'COMPETITIVE' as any,
                  result_type: 'REGULAR' as any,
                });
              }
              await this.prisma.matches.createMany({ data: matchesSF });
              totalMatchesCreated += matchesSF.length;
            }
          }
        }
      }

      // Bán Kết -> Chung Kết (Sau Day 27: 2 đội thắng Bán Kết -> 1 trận Chung Kết Day 33)
      if (currentSeasonDay >= 28) {
        const finalMatches = await this.prisma.matches.count({
          where: { competition_season_id: cs.id, stage_id: knockoutStage.id, season_day: 33 },
        });
        if (finalMatches === 0) {
          const sfMatches = await this.prisma.matches.findMany({
            where: { competition_season_id: cs.id, stage_id: knockoutStage.id, season_day: 27 },
            orderBy: { id: 'asc' },
          });
          if (sfMatches.length === 2 && sfMatches.every((m) => isFinishedMatch(m))) {
            const finalists = sfMatches.map(getMatchWinnerId).filter((id): id is bigint => id !== null);
            if (finalists.length === 2) {
              const rFinal = await this.ensureStageRound(knockoutStage.id, season, 4, 33, 'Youth Cup Final');
              await this.prisma.matches.create({
                data: {
                  competition_season_id: cs.id,
                  stage_id: knockoutStage.id,
                  round_id: rFinal.id,
                  group_id: null,
                  season_id: season.id,
                  season_day: 33,
                  ...getMatchScheduleFromLocalSlot(
                    this.youthLocalKickoffSlots,
                    Number(finalists[0] + finalists[1]),
                    countryObj,
                    this.getSeasonDate(season, 33),
                  ),
                  home_club_id: finalists[0],
                  away_club_id: finalists[1],
                  stadium_id: null,
                  status: 'SCHEDULED',
                  match_type: 'COMPETITIVE' as any,
                  result_type: 'REGULAR' as any,
                },
              });
              totalMatchesCreated += 1;
            }
          }
        }
      }
    }

    return { progressedCount: totalMatchesCreated };
  }

  async getKnockoutBracket(competitionId: bigint, seasonId?: bigint, countryId?: string) {
    const comp = await this.prisma.competitions.findUnique({
      where: { id: competitionId },
      select: { id: true, name: true, competition_type: true, scope: true },
    });

    if (!comp) {
      throw new NotFoundException('Không tìm thấy giải đấu');
    }

    const isDomestic = comp.scope === 'DOMESTIC';
    const isContinental = comp.scope === 'CONTINENTAL' || comp.scope === 'REGIONAL';

    const whereCs: any = {
      competition_id: competitionId,
      ...(seasonId ? { season_id: seasonId } : {}),
    };

    if (isDomestic && countryId) {
      whereCs.country_id = BigInt(countryId);
    } else if (isContinental && countryId) {
      const country = await this.prisma.countries.findUnique({
        where: { id: BigInt(countryId) },
        select: { confederation_id: true },
      });
      if (country?.confederation_id) {
        whereCs.confederation_id = country.confederation_id;
      }
    }

    let compSeason = await this.prisma.competition_seasons.findFirst({
      where: whereCs,
      include: {
        competition_stages: {
          include: {
            stage_rounds: { orderBy: { round_no: 'asc' } },
          },
        },
      },
      orderBy: { id: 'desc' },
    });

    if (!compSeason && !seasonId && !isContinental) {
      compSeason = await this.prisma.competition_seasons.findFirst({
        where: { competition_id: competitionId },
        include: {
          competition_stages: {
            include: {
              stage_rounds: { orderBy: { round_no: 'asc' } },
            },
          },
        },
        orderBy: { id: 'desc' },
      });
    }

    if (!compSeason) {
      return {
        competitionId: competitionId.toString(),
        competitionName: comp.name,
        seasonName: 'Mùa giải mới',
        totalMatches: 0,
        rounds: [],
      };
    }

    // Chọn stage phù hợp cho Knockout:
    // Với Continental Cup: chọn stage KNOCKOUT
    // Với Domestic Cup / Super Cup: chọn stage KNOCKOUT
    const knockoutStage = compSeason.competition_stages.find((s) => s.stage_type === 'KNOCKOUT') || compSeason.competition_stages[0];

    const whereMatches: any = { competition_season_id: compSeason.id };
    if (knockoutStage) {
      whereMatches.stage_id = knockoutStage.id;
    }

    const matches = await this.prisma.matches.findMany({
      where: whereMatches,
      include: {
        stage_rounds: { include: { knockout_round_rules: true } },
        match_lineups: { select: { tactics_snapshot: true } },
        stage_groups: true,
        competition_stages: true,
        clubs_matches_home_club_idToclubs: {
          select: { id: true, name: true, short_name: true, logo_url: true },
        },
        clubs_matches_away_club_idToclubs: {
          select: { id: true, name: true, short_name: true, logo_url: true },
        },
      },
      orderBy: [{ season_day: 'asc' }, { id: 'asc' }],
    });

    const roundMap = new Map<string, { roundName: string; roundOrder: number; seasonDay: number; matches: any[] }>();

    // Chỉ hiển thị các vòng đã có trận đấu thực tế (không khởi tạo trước vòng trống hay sinh cặp đấu TBD ảo)
    for (const m of matches) {
      const stageName = m.competition_stages?.name || '';
      const roundName = m.stage_rounds?.name || stageName || `Ngày ${m.season_day}`;
      const roundKey = `${m.stage_rounds?.id || m.season_day}_${roundName}`;

      if (!roundMap.has(roundKey)) {
        roundMap.set(roundKey, {
          roundName,
          roundOrder: m.stage_rounds?.round_no ?? m.season_day,
          seasonDay: m.season_day,
          matches: [],
        });
      }

      const stored = m.match_lineups.map(l => (l.tactics_snapshot as any)?.engine).find(Boolean);
      let winnerClubId: string | null = null;
      if (isFinishedMatch(m)) {
        if (stored) winnerClubId = stored.winnerClubId || null;
        else if (comp.competition_type.startsWith('CONTINENTAL_CLUB') && m.stage_rounds?.round_no <= 6) {
          if (m.stage_rounds.round_no % 2 === 0) {
            const first = matches.find(first => first.stage_rounds?.round_no === m.stage_rounds.round_no - 1 &&
              first.home_club_id === m.away_club_id && first.away_club_id === m.home_club_id);
            winnerClubId = first ? twoLegWinner(first, m, m.stage_rounds.knockout_round_rules[0]?.away_goals_rule ?? false)?.toString() || null : null;
          }
        } else winnerClubId = singleMatchWinner(m)?.toString() || null;
      }

      roundMap.get(roundKey)!.matches.push({
        id: m.id.toString(),
        seasonDay: m.season_day,
        matchDate: m.match_date ? m.match_date.toISOString().split('T')[0] : null,
        kickoffTime: formatKickoffTime(m.kickoff_time, '10:00'),
        status: m.status,
        groupName: m.stage_groups?.name || null,
        homeClub: m.clubs_matches_home_club_idToclubs
          ? {
              id: m.clubs_matches_home_club_idToclubs.id.toString(),
              name: m.clubs_matches_home_club_idToclubs.name,
              short_name: m.clubs_matches_home_club_idToclubs.short_name,
              logo_url: m.clubs_matches_home_club_idToclubs.logo_url,
            }
          : { id: '0', name: 'Chờ xác định', short_name: 'TBD', logo_url: null },
        awayClub: m.clubs_matches_away_club_idToclubs
          ? {
              id: m.clubs_matches_away_club_idToclubs.id.toString(),
              name: m.clubs_matches_away_club_idToclubs.name,
              short_name: m.clubs_matches_away_club_idToclubs.short_name,
              logo_url: m.clubs_matches_away_club_idToclubs.logo_url,
            }
          : { id: '0', name: 'Chờ xác định', short_name: 'TBD', logo_url: null },
        homeScore: m.home_score,
        awayScore: m.away_score,
        homePenaltyScore: m.home_penalty_score,
        awayPenaltyScore: m.away_penalty_score,
        resultType: m.result_type,
        winnerClubId,
      });
    }

    const rounds = Array.from(roundMap.values()).sort((a, b) => a.seasonDay - b.seasonDay || a.roundOrder - b.roundOrder);

    return {
      competitionId: competitionId.toString(),
      competitionName: comp.name,
      seasonName: compSeason.name,
      totalMatches: matches.length,
      rounds,
    };
  }

  /**
   * Tự động quét và trao cúp mùa giải cho các CLB
   */
  async awardSeasonTrophies(seasonId: bigint) {
    return this.seasonTrophiesService.awardSeasonTrophies(seasonId);
  }


  /**
   * Tự động quét và trao cúp ngay cho các giải đấu vừa kết thúc trong ngày (ví dụ Siêu Cúp Day 3, Cúp QG, VĐQG...)
   */
  async checkAndAwardCompletedCompetitions(seasonId: bigint) {
    return this.seasonTrophiesService.checkAndAwardCompletedCompetitions(seasonId);
  }

  /**
   * Trao cúp tức thì sau trận chung kết
   */
  async awardCupFinalTrophyImmediate(matchId: bigint) {
    return this.seasonTrophiesService.awardCupFinalTrophyImmediate(matchId);
  }


  /**
   * Lấy Top 32 CLB tham gia Cúp Trẻ U21 theo Cấp độ Học Viện Trẻ (Youth Academy) + Danh Tiếng CLB (Reputation)
   */
  async getTopYouthClubsByCountry(countryId: bigint, limit: number = 32) {
    const clubs = await this.prisma.clubs.findMany({
      where: { country_id: countryId },
      select: {
        id: true,
        country_id: true,
        name: true,
        reputation: true,
        facilities: {
          where: {
            facility_types: { code: 'YOUTH_ACADEMY' },
          },
          select: {
            facility_levels: {
              select: { level: true },
            },
          },
        },
      },
    });

    const sortedClubs = clubs.sort((a, b) => {
      const levelA = a.facilities?.[0]?.facility_levels?.level || 1;
      const levelB = b.facilities?.[0]?.facility_levels?.level || 1;
      if (levelB !== levelA) {
        return levelB - levelA; // Cấp độ Học viện trẻ cao hơn xếp trước
      }
      return (b.reputation || 0) - (a.reputation || 0) || Number(a.id - b.id); // Danh tiếng cao hơn xếp trước
    });

    return sortedClubs.slice(0, limit);
  }

}
