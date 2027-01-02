import { matchSquadType, nextClubMatch } from './discipline-scope';
import { Injectable, NotFoundException, ForbiddenException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { parseBoundedInt, parseOptionalPositiveBigInt } from '@/common/pipes/parse-bigint.pipe';
import { squadAgeLimit } from './squad-eligibility';
import { playerAvailability, playerAvailabilityInclude } from './player-availability';
import { mergePlayerStatistics } from './player-statistics';
import { loadYellowCards, yellowCardMatchScopes } from './player-yellow-cards';
import { naturalPosition, validPlayerStyles, styleFitsPosition } from '@/common/player-play-styles';
import {
  firstTeamLimitError,
  getClubSquadCapacity,
  getNextAvailableSquadNumber,
  squadCapacityGroup,
  squadTypesForNumberPool,
  youthTeamLimitError,
} from './squad-limits';
import { evaluatePlayerWageFromDb } from '@/common/wage-valuation';

/**
 * Tính OVR động 100% từ CSDL:
 * SUM(value * multiplier) / SUM(multiplier), rounded to the nearest integer.
 * Zero-weight attributes do not contribute; is_key is a UI highlight, not a filter.
 * Flat attributes need the catalogue code from position_attributes.attributes.
 * Fall back to an unweighted average only if no usable position weights exist.
 */
export function calculateDynamicOvr(
  playerAttributes: any,
  positionAttributes: {
    attribute_id: bigint | number; multiplier?: any; is_key?: boolean;
    attributes?: { code: string }; code?: string;
  }[]
): number {
  if (!playerAttributes) return 50;

  const isLegacyArray = Array.isArray(playerAttributes);
  const entries: [string, number][] = isLegacyArray
    ? playerAttributes.filter(a => a.attribute_id != null && a.value != null)
      .map(a => [String(a.attribute_id), Number(a.value)])
    : Object.entries(playerAttributes).filter(([key, value]) => key !== 'player_id' && value != null)
      .map(([key, value]) => [key.toLowerCase(), Number(value)]);
  const values = new Map(entries.filter(([, value]) => Number.isFinite(value)));
  if (!values.size) return 50;

  let weightedTotal = 0;
  let totalWeight = 0;
  for (const config of positionAttributes) {
    const key = isLegacyArray ? String(config.attribute_id)
      : (config.attributes?.code ?? config.code ?? '').toLowerCase();
    const value = values.get(key);
    const weight = Number(config.multiplier ?? 1);
    if (value === undefined || !Number.isFinite(weight) || weight <= 0) continue;
    weightedTotal += value * weight;
    totalWeight += weight;
  }
  if (totalWeight > 0) return Math.round(weightedTotal / totalWeight);
  return Math.round([...values.values()].reduce((sum, value) => sum + value, 0) / values.size);
}

@Injectable()
export class PlayersService {
  private positionWeightsCache: Array<{
    code: string;
    position_attributes: Array<{
      attribute_id: bigint;
      multiplier: any;
      attributes: { code: string };
    }>;
  }> | null = null;

  constructor(private readonly prisma: PrismaService) {}

  private async getPositionWeightsCatalogue() {
    if (!this.positionWeightsCache) {
      this.positionWeightsCache = await this.prisma.positions.findMany({
        select: {
          code: true,
          position_attributes: {
            select: { attribute_id: true, multiplier: true, attributes: { select: { code: true } } },
          },
        },
      });
    }
    return this.positionWeightsCache;
  }

  async getPlayStyles(positionId?: string) {
    if (positionId !== undefined && !/^[1-9]\d*$/.test(positionId)) throw new BadRequestException('ID vị trí không hợp lệ');
    const position = positionId ? await this.prisma.positions.findUnique({ where: { id: BigInt(positionId) } }) : null;
    if (positionId && !position) throw new NotFoundException('Vị trí không tồn tại');
    const styles = await this.prisma.play_styles.findMany({ orderBy: { id: 'asc' } });
    return position ? styles.filter(style => styleFitsPosition(style, position.code)) : styles;
  }

  async getPlayers(
    page: number = 1,
    limit: number = 20,
    search?: string,
    clubId?: string,
    nationalityId?: string,
    squadType?: string,
    worldId?: bigint,
  ) {
    const p = parseBoundedInt(page, 1, 1, 10_000);
    const l = parseBoundedInt(limit, 20, 1, 100);
    const skip = (p - 1) * l;
    const where: any = { is_retired: false };

    if (worldId) {
      where.world_id = worldId;
    }
    if (search) {
      where.OR = [
        { first_name: { contains: search } },
        { last_name: { contains: search } },
      ];
    }
    const parsedClubId = parseOptionalPositiveBigInt(clubId, 'ID CLB');
    if (parsedClubId) {
      where.current_club_id = parsedClubId;
    }
    const parsedNatId = parseOptionalPositiveBigInt(nationalityId, 'ID quốc tịch');
    if (parsedNatId) {
      where.nationality_id = parsedNatId;
    }
    if (squadType) {
      if (!['FIRST_TEAM', 'RESERVES', 'YOUTH_U19', 'YOUTH_U21'].includes(squadType)) {
        throw new BadRequestException('Loại đội hình (squadType) không hợp lệ');
      }
      where.squad_type = squadType;
    }

    const [total, players] = await Promise.all([
      this.prisma.players.count({ where }),
      this.prisma.players.findMany({
        where,
        skip,
        take: l,
        orderBy: { reputation: 'desc' },
        include: {
          countries_players_nationality_idTocountries: { select: { name: true, flag_url: true } },
          clubs_players_current_club_idToclubs: { select: { id: true, name: true, logo_url: true } },
          player_status: true,
          player_positions: {
            include: {
              positions: true,
            },
          },
          player_contracts: {
            where: { status: 'ACTIVE', is_loan_contract: true },
            include: {
              clubs_player_contracts_parent_club_idToclubs: { select: { id: true, name: true, logo_url: true } },
            },
            take: 1,
          },
        },
      }),
    ]);

    return {
      total,
      page: p,
      limit: l,
      totalPages: Math.ceil(total / l),
      items: players.map((p) => {

        const primaryPos = p.player_positions.find((pos) => pos.is_preferred) || p.player_positions[0];
        const activeLoan = (p as any).player_contracts?.[0];
        const isOnLoan = Boolean(activeLoan);

        return {
          id: p.id.toString(),
          name: `${p.first_name} ${p.last_name}`.trim(),
          first_name: p.first_name,
          last_name: p.last_name,
          age: p.age,
          reputation: p.reputation,
          potential: p.potential,
          market_value: p.market_value,
          squad_type: p.squad_type,
          squad_number: p.squad_number,
          is_retired: Boolean((p as any).is_retired),
          photo_url: p.photo_url,
          is_on_loan: isOnLoan,
          parent_club: activeLoan?.clubs_player_contracts_parent_club_idToclubs ? {
            id: activeLoan.clubs_player_contracts_parent_club_idToclubs.id.toString(),
            name: activeLoan.clubs_player_contracts_parent_club_idToclubs.name,
            logo_url: activeLoan.clubs_player_contracts_parent_club_idToclubs.logo_url,
          } : null,
          nationality: p.countries_players_nationality_idTocountries?.name,
          nationalityFlag: p.countries_players_nationality_idTocountries?.flag_url,
          club: p.clubs_players_current_club_idToclubs ? {
            id: p.clubs_players_current_club_idToclubs.id.toString(),
            name: p.clubs_players_current_club_idToclubs.name,
            logo_url: p.clubs_players_current_club_idToclubs.logo_url,
          } : null,
          position: primaryPos?.positions ? {
            code: primaryPos.positions.code,
            name: primaryPos.positions.name,
          } : null,
          status: p.player_status ? {
            condition: p.player_status.condition,
            fitness: p.player_status.fitness,
            form: p.player_status.form,
            morale: p.player_status.morale,
            is_injured: Boolean(p.player_status.is_injured),
            is_suspended: Boolean(p.player_status.is_suspended),
            is_transfer_listed: Boolean(p.player_status.is_transfer_listed),
            is_loan_listed: Boolean(p.player_status.is_loan_listed),
            asking_price: p.player_status.asking_price,
          } : null,
        };
      }),
    };
  }

  async getPlayerById(playerId: bigint, viewerClubId?: bigint) {
    const basicPlayer = await this.prisma.players.findUnique({
      where: { id: playerId },
      select: { current_club_id: true },
    });

    if (!basicPlayer) {
      throw new NotFoundException('Không tìm thấy cầu thủ');
    }

    // Kiểm tra xem cầu thủ có đang trong hợp đồng cho mượn hay không
    const activeLoan = await this.prisma.player_contracts.findFirst({
      where: {
        player_id: playerId,
        status: 'ACTIVE',
        is_loan_contract: true,
      },
      include: {
        clubs_player_contracts_parent_club_idToclubs: true,
        clubs_player_contracts_club_idToclubs: true,
      },
      orderBy: { id: 'desc' },
    });

    const isCurrentClub = Boolean(
      viewerClubId &&
      basicPlayer.current_club_id &&
      BigInt(basicPlayer.current_club_id) === BigInt(viewerClubId),
    );

    const isParentClub = Boolean(
      viewerClubId &&
      activeLoan?.parent_club_id &&
      BigInt(activeLoan.parent_club_id) === BigInt(viewerClubId),
    );

    const isOwner = isCurrentClub || isParentClub;
    const now = new Date();
    const scoutReport = !isOwner && viewerClubId ? await this.prisma.scouting_reports.findFirst({
      where: { player_id: playerId, expires_at: { gt: now }, scouting_assignments: { club_id: viewerClubId, status: 'COMPLETED' } },
      orderBy: { expires_at: 'desc' }, select: { expires_at: true },
    }) : null;
    const canViewConfidential = isOwner || Boolean(scoutReport);

    const player: any = await this.prisma.players.findUnique({
      where: { id: playerId },
      include: {
        countries_players_nationality_idTocountries: true,
        clubs_players_current_club_idToclubs: {
          include: {
            countries: true,
            stadiums: true,
          }
        },
        ...playerAvailabilityInclude,
        player_positions: {
          include: {
            positions: {
              include: {
                position_attributes: {
                  include: { attributes: true },
                  orderBy: { order_no: 'asc' },
                }
              }
            }
          },
        },
        player_mentality: true,
        player_tactics: { include: { primary_play_style: true, secondary_play_style: true } },
        player_attributes: true,
        match_players: {
          include: {
            matches: {
              include: {
                clubs_matches_home_club_idToclubs: true,
                clubs_matches_away_club_idToclubs: true,
              }
            }
          },
          orderBy: { id: 'desc' },
          take: 50,
        },
        player_statistics: {
          include: {
            seasons: true,
            clubs: true,
          },
          orderBy: { season_id: 'desc' },
        },
        transfers: {
          include: {
            clubs_transfers_from_club_idToclubs: true,
            clubs_transfers_to_club_idToclubs: true,
            seasons: true,
          },
          orderBy: { transfer_date: 'desc' },
        },
        // Internal details require ownership or a current scouting report.
        ...(canViewConfidential
          ? {
              player_contracts: {
                where: {
                  status: 'ACTIVE',
                  ...(isCurrentClub && activeLoan
                    ? { id: activeLoan.id }
                    : isOwner && viewerClubId
                      ? { club_id: viewerClubId }
                      : {}),
                },
                include: {
                  clubs_player_contracts_club_idToclubs: true,
                  clubs_player_contracts_parent_club_idToclubs: true,
                },
                orderBy: { id: 'desc' },
                take: 1,
              },
              player_attribute_history: {
                include: { attributes: true },
                orderBy: { created_at: 'asc' },
              },
            }
          : {}),
      },
    });

    if (!player) {
      throw new NotFoundException('Không tìm thấy cầu thủ');
    }


    const timeline = await this.prisma.server_timeline.findUnique({ where: { world_id: player.world_id } });
    const yellowCards = await loadYellowCards(this.prisma, [playerId], timeline?.season_id ? [{ season_id: timeline.season_id }] : []);
    const availability = playerAvailability(player, undefined, yellowCards.get(playerId));
    const activeInjury = (player.injuries || []).filter((inj: any) =>
      ['ACTIVE', 'RECOVERING'].includes(inj.status) && inj.days_remaining > 0,
    ).sort((a: any, b: any) => b.days_remaining - a.days_remaining)[0];
    const injuryHistory = canViewConfidential ? await this.prisma.injuries.findMany({
      where: { player_id: playerId }, include: { injury_types: true },
      orderBy: [{ start_date: 'desc' }, { id: 'desc' }], take: 20,
    }) : [];

    // Positions & position_attributes mapping from DB
    const primaryPos = player.player_positions.find((pos) => pos.is_preferred) || player.player_positions[0];
    const isGK = primaryPos?.positions?.code === 'GK';

    // Build key attributes map from position_attributes table
    const posAttributes = primaryPos?.positions?.position_attributes || [];
    const keyAttrMap = new Map<string, { is_key: boolean; multiplier: number; order_no: number }>();
    for (const pa of posAttributes) {
      keyAttrMap.set(pa.attribute_id.toString(), {
        is_key: Boolean(pa.is_key),
        multiplier: Number(pa.multiplier),
        order_no: pa.order_no,
      });
    }

    // History is reset at the player's world season transition. Sum actual
    // changes so a decrease followed by recovery does not inflate growth.
    const growthMap = new Map<string, number>();
    for (const history of player.player_attribute_history || []) {
      const key = history.attribute_id.toString();
      growthMap.set(key, (growthMap.get(key) ?? 0) + history.new_value - history.old_value);
    }

    // Map 40 attributes from player_attributes table in DB
    const metaAttributes = await this.prisma.attributes.findMany({ orderBy: { id: 'asc' } });
    const pAttrs = (player.player_attributes as any) || {};
    const allAttributes = metaAttributes.map((attr) => {
      const colName = attr.code.toLowerCase();
      const val = pAttrs[colName] ?? 50;
      const keyInfo = keyAttrMap.get(attr.id.toString()) || { is_key: false, multiplier: 1.0, order_no: 0 };
      const growthDiff = growthMap.get(attr.id.toString());
      const growthStr = growthDiff ? (growthDiff > 0 ? `+${growthDiff}` : `${growthDiff}`) : null;

      return {
        id: attr.id.toString(),
        code: attr.code,
        name: attr.name,
        category: attr.category,
        description: attr.description,
        value: val,
        potential_value: val,
        growth: growthStr,
        is_key: keyInfo.is_key,
        multiplier: keyInfo.multiplier,
        order_no: keyInfo.order_no,
      };
    });

    // Categorized attributes strictly matching qkaito_football_champion_seed_data.sql
    const physicalAttrs = allAttributes.filter((a) => a.category === 'PHYSICAL');
    const technicalAttrs = allAttributes.filter((a) => a.category === 'TECHNICAL');
    const mentalAttrs = allAttributes.filter((a) => a.category === 'MENTAL');
    const goalkeepingAttrs = allAttributes.filter((a) => a.category === 'GOALKEEPING');

    // 10 Key Attributes for this player's position (is_key = true, ordered by order_no)
    const keyAttributes = allAttributes
      .filter((a) => a.is_key)
      .sort((a, b) => a.order_no - b.order_no);

    // If key attributes are available, split into 2 columns of 5 attributes each
    const leftColumnKey = keyAttributes.slice(0, Math.ceil(keyAttributes.length / 2));
    const rightColumnKey = keyAttributes.slice(Math.ceil(keyAttributes.length / 2));

    // Use OVR directly from player table if present, fallback to calculateDynamicOvr
    const ovr = player.ovr != null && player.ovr > 0 ? player.ovr : calculateDynamicOvr(player.player_attributes, posAttributes);

    // Total of key skills and total of all skills
    const totalKeySkills = keyAttributes.reduce((acc, a) => acc + a.value, 0);
    const totalAllSkills = allAttributes.reduce((acc, a) => acc + a.value, 0);

    // Progress chart: strictly from player_attribute_history if available in DB
    const qualityProgress: { age: number; season: string; quality: number }[] = [];
    if (player.player_attribute_history && player.player_attribute_history.length > 0) {
      player.player_attribute_history.forEach((h, idx) => {
        qualityProgress.push({
          age: Math.max(14, (player.age || 20) - idx),
          season: `Lần ${idx + 1}`,
          quality: h.new_value,
        });
      });
    }

    // --- TAB 2: CURRENT SEASON MATCHES (100% PURE DB) ---
    const matchesList = (player.match_players || []).map((mp: any, index) => {
      const m = mp.matches;
      const playedClubId = mp.match_lineups?.club_id ?? player.current_club_id;
      const isHome = m?.home_club_id === playedClubId;
      const opponentClub = isHome
        ? m?.clubs_matches_away_club_idToclubs
        : m?.clubs_matches_home_club_idToclubs;
      const homeScore = m?.home_score ?? 0;
      const awayScore = m?.away_score ?? 0;
      let outcome: 'WIN' | 'DRAW' | 'LOSS' = 'DRAW';
      if (isHome) {
        if (homeScore > awayScore) outcome = 'WIN';
        else if (homeScore < awayScore) outcome = 'LOSS';
      } else {
        if (awayScore > homeScore) outcome = 'WIN';
        else if (awayScore < homeScore) outcome = 'LOSS';
      }

      return {
        day: m?.season_day || (index + 1),
        opponent: opponentClub?.name || 'Đối thủ',
        opponent_logo: opponentClub?.logo_url || null,
        result: `${homeScore} - ${awayScore}`,
        outcome,
        minutes: mp.minutes || 0,
        saves_or_tackles: isGK ? 0 : 0,
        key_ass: `${mp.assists || 0}/${mp.assists || 0}`,
        shot_goal: `${(mp.goals || 0)}/${mp.goals || 0}`,
        rating: Number(mp.rating) || 0,
      };
    });

    // --- TAB 3: CAREER STATISTICS (100% PURE DB THEO BẢNG player_statistics) ---
    const seasonStatistics = mergePlayerStatistics(player.player_statistics || []);
    const careerSeasons = seasonStatistics.map((ps) => {
      const yellow = ps.yellow_cards || 0;
      const red = ps.red_cards || 0;
      const avgRating = Number(Number(ps.average_rating || 0).toFixed(2));
      return {
        season: ps.seasons?.name || `Mùa ${ps.season_id}`,
        team: ps.clubs?.name || 'CLB',
        matches: ps.appearances || 0,
        minutes: ps.minutes || 0,
        clean_sheets: ps.clean_sheets || 0,
        goals: ps.goals || 0,
        assists: ps.assists || 0,
        yellow_cards: yellow,
        red_cards: red,
        cards: `${yellow}/${red}`,
        motm: ps.motm || 0,
        rating: avgRating,
        avg_quality: avgRating,
      };
    });

    const totalMatches = careerSeasons.reduce((acc, s) => acc + s.matches, 0);
    const totalMinutes = careerSeasons.reduce((acc, s) => acc + s.minutes, 0);
    const totalCleanSheets = careerSeasons.reduce((acc, s) => acc + s.clean_sheets, 0);
    const totalGoals = careerSeasons.reduce((acc, s) => acc + s.goals, 0);
    const totalAssists = careerSeasons.reduce((acc, s) => acc + s.assists, 0);
    const totalYellow = careerSeasons.reduce((acc, s) => acc + s.yellow_cards, 0);
    const totalRed = careerSeasons.reduce((acc, s) => acc + s.red_cards, 0);
    const totalMotm = careerSeasons.reduce((acc, s) => acc + s.motm, 0);
    const careerRating = totalMatches > 0
      ? Number((seasonStatistics.reduce((acc, s) => acc + s.average_rating * s.appearances, 0) / totalMatches).toFixed(2))
      : 0;

    // Server timeline for contract & season comparison
    const currentSeasonNumber = timeline?.season_number || 1;

    // --- TAB 4: TRANSFERS HISTORY (100% PURE DB) ---
    const formatTransferFee = (fee: any) => {
      const num = Number(fee || 0);
      if (num <= 0) return 'Miễn phí';
      if (num < 1000) return `€${Math.round(num).toLocaleString('vi-VN')}`;
      if (num < 1000000) {
        const valK = num / 1000;
        const formattedK = valK % 1 === 0 ? valK.toString() : valK.toFixed(1).replace(/\.0$/, '');
        return `€${formattedK}K`;
      }
      const valM = num / 1000000;
      const formattedM = (valM >= 10 ? valM.toFixed(1) : valM.toFixed(2)).replace(/\.?0+$/, '');
      return `€${formattedM}M`;
    };

    const transfersHistory = (player.transfers || []).map((t: any) => {
      // Show ra số season thôi không thêm từ mùa vào
      const seasonNum = t.seasons?.season_number ?? (t.season_id ? Number(t.season_id) : currentSeasonNumber);
      const rawFee = Number(t.transfer_fee || 0);

      return {
        id: t.id ? t.id.toString() : undefined,
        from_team: t.clubs_transfers_from_club_idToclubs?.name || 'Tự do',
        to_team: t.clubs_transfers_to_club_idToclubs?.name || 'CLB Hiện Tại',
        season: String(seasonNum),
        season_id: t.season_id ? t.season_id.toString() : '1',
        date: t.transfer_date ? new Date(t.transfer_date).toLocaleDateString('vi-VN', { timeZone: 'UTC' }) : '',
        avg_quality: Number(Number(ovr).toFixed(1)),
        transfer_fee: rawFee,
        bid_value: formatTransferFee(rawFee),
        type: t.is_loan ? 'LOAN' : 'PERMANENT',
      };
    });

    // --- TAB 5: INJURIES HISTORY (100% PURE DB - CHỈ KHI LÀ CLB CHỦ QUẢN) ---
    const injuriesHistory = canViewConfidential && injuryHistory
      ? injuryHistory.map((inj: any) => ({
          id: inj.id.toString(),
          injury_name: inj.injury_types?.name || 'Chấn thương',
          category: inj.injury_types?.category || 'MUSCLE',
          severity: inj.severity || 'MILD',
          days_missed: inj.days_injured || 0,
          days_remaining: inj.days_remaining || 0,
          season: inj.start_season_id ? `Mùa ${inj.start_season_id}` : 'Mùa 1',
          start_date: inj.start_date ? new Date(inj.start_date).toLocaleDateString('vi-VN', { timeZone: 'UTC' }) : '',
          status: inj.status || (inj.days_remaining > 0 ? 'ACTIVE' : 'RECOVERED'),
        }))
      : [];

    // Discipline from DB
    const isSuspended = availability.is_suspended;
    const yellowCount = availability.yellow_cards.reduce((total, cards) => total + cards.count, 0);
    let disciplineLabel = 'Clean';
    let disciplineStatus: 'CLEAN' | 'WARNING' | 'SUSPENDED' = 'CLEAN';
    if (isSuspended) {
      disciplineLabel = '🟥 Đang bị treo giò';
      disciplineStatus = 'SUSPENDED';
    } else if (yellowCount > 0) {
      disciplineLabel = `🟨 ${yellowCount} thẻ vàng`;
      disciplineStatus = 'WARNING';
    }

    // Weekly wages from contract DB (chỉ hiển thị chi tiết khi là CLB chủ quản)
    const activeContract = canViewConfidential && player.player_contracts ? player.player_contracts[0] : null;
    const contractSalary = activeContract?.salary ? Number(activeContract.salary) : 0;
    const weeklyWagesStr = canViewConfidential
      ? (contractSalary > 0 
          ? (contractSalary >= 1000000 
              ? `€ ${(contractSalary / 1000000).toFixed(1)}M` 
              : contractSalary >= 1000 
                ? `€ ${(contractSalary / 1000).toFixed(contractSalary % 1000 === 0 ? 0 : 1)}K` 
                : `€ ${contractSalary}`)
          : 'Chưa ký HĐ')
      : 'Bảo mật';
    const worthStr = player.market_value ? `€ ${(Number(player.market_value) / 1000000).toFixed(2)}M` : '€ 0.0M';

    const contractEndSeason = activeContract?.end_season_id ? Number(activeContract.end_season_id) : currentSeasonNumber;
    const remainingSeasons = activeContract ? Math.max(0, contractEndSeason - currentSeasonNumber) : 0;
    const wageValuation = await evaluatePlayerWageFromDb(this.prisma, playerId, {
      isFreeAgent: !player.current_club_id,
      isRenewal: isOwner,
      currentContractSalary: canViewConfidential && activeContract ? Number(activeContract.salary) : null,
    });

    // Condition & Fitness from player_status DB
    const staminaCondition = player.player_status?.condition ?? 100;
    const fatiguePct = Math.max(0, 100 - staminaCondition);
    const experiencePct = Math.min(100, Math.max(0, ((player.age || 18) - 16) * 5));

    return {
      id: player.id.toString(),
      is_own_club: isOwner,
      can_view_confidential: canViewConfidential,
      scouting_expires_at: scoutReport?.expires_at.toISOString() ?? null,
      server_time: now.toISOString(),
      name: `${player.first_name} ${player.last_name}`.trim(),
      first_name: player.first_name,
      last_name: player.last_name,
      age: player.age,
      birth_season: player.birth_season,
      birth_season_day: player.birth_season_day,
      birthday_text: player.birth_season_day ? `Ngày ${player.birth_season_day}` : '',
      date_of_birth: null,
      height: player.height ? `${player.height}cm` : '-',
      weight: player.weight ? `${player.weight}kg` : '-',
      preferred_foot: player.preferred_foot || 'Right',
      reputation: player.reputation,
      potential: player.potential || 1,
      market_value: player.market_value,
      worth_display: worthStr,
      weekly_wage: canViewConfidential ? contractSalary : null,
      weekly_wages_display: weeklyWagesStr,
      estimated_wage: wageValuation?.recommendedWage ?? null,
      min_acceptable_wage: wageValuation?.minAcceptableWage ?? null,
      wage_valuation: wageValuation,
      squad_type: player.squad_type,
      squad_number: player.squad_number || '-',
      photo_url: player.photo_url,
      discipline: {
        status: disciplineStatus,
        label: disciplineLabel,
        yellow_cards: yellowCount,
        is_suspended: isSuspended,
      },
      fatigue: {
        condition: staminaCondition,
        percentage: fatiguePct,
        label: `${staminaCondition}% Thể Lực`,
      },
      experience: {
        points: (player as any).experience ?? 0,
        percentage: experiencePct,
        label: `${(player as any).experience ?? 0} EXP`,
      },
      experience_points: (player as any).experience ?? 0,
      average_quality: Number(ovr),
      overall_rating: Number(ovr),
      ovr: Number(ovr),
      nationality: player.countries_players_nationality_idTocountries?.name || null,
      nationality_detail: player.countries_players_nationality_idTocountries ? {
        id: player.countries_players_nationality_idTocountries.id.toString(),
        name: player.countries_players_nationality_idTocountries.name,
        code: player.countries_players_nationality_idTocountries.code,
        flag_url: player.countries_players_nationality_idTocountries.flag_url,
      } : null,
      club: player.clubs_players_current_club_idToclubs ? {
        id: player.clubs_players_current_club_idToclubs.id.toString(),
        name: player.clubs_players_current_club_idToclubs.name,
        logo_url: player.clubs_players_current_club_idToclubs.logo_url,
        country: player.clubs_players_current_club_idToclubs.countries?.name || null,
        country_flag: player.clubs_players_current_club_idToclubs.countries?.flag_url || null,
      } : null,
      contract: canViewConfidential && activeContract ? {
        id: activeContract.id.toString(),
        club_id: activeContract.club_id.toString(),
        club_name: activeContract.clubs_player_contracts_club_idToclubs?.name || player.clubs_players_current_club_idToclubs?.name || null,
        club_logo: activeContract.clubs_player_contracts_club_idToclubs?.logo_url || player.clubs_players_current_club_idToclubs?.logo_url || null,
        parent_club_id: activeContract.parent_club_id ? activeContract.parent_club_id.toString() : null,
        parent_club_name: activeContract.clubs_player_contracts_parent_club_idToclubs?.name || null,
        parent_club_logo: activeContract.clubs_player_contracts_parent_club_idToclubs?.logo_url || null,
        salary: Number(activeContract.salary),
        weekly_wage: Number(activeContract.salary),
        squad_role: activeContract.squad_role || 'Đội 1 (First Team)',
        status: activeContract.status || 'ACTIVE',
        start_date: activeContract.start_date,
        end_date: activeContract.end_date,
        start_season_id: Number(activeContract.start_season_id || 1),
        start_season_day: activeContract.start_season_day || 1,
        end_season_id: contractEndSeason,
        end_season_day: activeContract.end_season_day || 36,
        signing_bonus: Number(activeContract.signing_bonus || 0),
        release_clause: Number(activeContract.release_clause || 0),
        is_loan_contract: Boolean(activeContract.is_loan_contract),
        current_season: currentSeasonNumber,
        remaining_seasons: remainingSeasons,
      } : null,
      is_on_loan: Boolean(activeLoan),
      on_loan: activeLoan ? {
        is_loan: true,
        borrowing_club_id: activeLoan.club_id.toString(),
        borrowing_club_name: activeLoan.clubs_player_contracts_club_idToclubs?.name || null,
        borrowing_club_logo: activeLoan.clubs_player_contracts_club_idToclubs?.logo_url || null,
        parent_club_id: activeLoan.parent_club_id ? activeLoan.parent_club_id.toString() : null,
        parent_club_name: activeLoan.clubs_player_contracts_parent_club_idToclubs?.name || null,
        parent_club_logo: activeLoan.clubs_player_contracts_parent_club_idToclubs?.logo_url || null,
        end_season_id: Number(activeLoan.end_season_id || 1),
      } : null,
      positions: player.player_positions.map((pp: any) => ({
        code: pp.positions.code,
        name: pp.positions.name,
        is_preferred: Boolean(pp.is_preferred),
        ability: pp.ability,
      })),
      primary_position: primaryPos?.positions ? {
        code: primaryPos.positions.code,
        name: primaryPos.positions.name,
      } : null,
      status: {
        ...availability,
        ...(canViewConfidential ? {} : { active_injuries: [], injury_days_remaining: 0 }),
        condition: player.player_status?.condition,
        fitness: player.player_status?.fitness,
        form: player.player_status?.form,
        morale: player.player_status?.morale,
        ...(canViewConfidential ? {
          fatigue: player.player_status?.fatigue,
          match_sharpness: player.player_status?.match_sharpness,
          happiness: player.player_status?.happiness,
          is_on_national_duty: Boolean(player.player_status?.is_on_national_duty),
        } : {}),
        is_transfer_listed: Boolean(player.player_status?.is_transfer_listed),
        is_loan_listed: Boolean(player.player_status?.is_loan_listed),
        asking_price: player.player_status?.asking_price,
      },
      active_injury: canViewConfidential && activeInjury ? {
        id: String(activeInjury.id),
        injury_type: activeInjury.injury_types?.name || 'Chấn thương',
        injury_code: activeInjury.injury_types?.code,
        severity: activeInjury.severity,
        days_remaining: activeInjury.days_remaining,
        expected_return_date: activeInjury.expected_return_date,
      } : null,
      play_styles: validPlayerStyles(player.player_tactics, naturalPosition(player.player_positions) || ''),
      mentality: player.player_mentality || null,
      tactics: player.player_tactics ? Object.fromEntries(Object.entries(player.player_tactics)
        .filter(([key]) => key !== 'primary_play_style' && key !== 'secondary_play_style')) : null,

      // 5 TABS DATA (100% PURE DATABASE ACCORDING TO SEED DATA)
      skills: {
        growth_season: currentSeasonNumber,
        // Default 2-column view of Key Attributes according to player's position
        left_column: leftColumnKey,
        right_column: rightColumnKey,
        key_attributes: keyAttributes,
        all_attributes: allAttributes,
        categories: {
          physical: physicalAttrs,
          technical: technicalAttrs,
          mental: mentalAttrs,
          goalkeeping: goalkeepingAttrs,
        },
        total_skills: totalKeySkills,
        total_all_skills: totalAllSkills,
        average_quality: Number(ovr),
        quality_progress: qualityProgress,
      },
      matches: {
        total: matchesList.length,
        missed: 0,
        missed_pct: '0%',
        list: matchesList,
      },
      statistics: {
        career_totals: {
          matches: totalMatches,
          minutes: totalMinutes,
          clean_sheets: totalCleanSheets,
          goals: totalGoals,
          assists: totalAssists,
          cards: `${totalYellow}/${totalRed}`,
          motm: totalMotm,
          rating: careerRating,
        },
        seasons: careerSeasons,
      },
      transfers: {
        history: transfersHistory,
        potential_upgrades: [],
      },
      injuries_tab: {
        current: canViewConfidential && activeInjury ? {
          injury_type: activeInjury.injury_types?.name || 'Chấn thương',
          severity: activeInjury.severity,
          days_remaining: activeInjury.days_remaining,
        } : null,
        history: injuriesHistory,
      },
    };
  }

  async getClubSquad(clubId: bigint, squadType?: string) {
    const where: any = { current_club_id: clubId };
    if (squadType) {
      if (!['FIRST_TEAM', 'RESERVES', 'YOUTH_U19', 'YOUTH_U21'].includes(squadType)) {
        throw new BadRequestException('Loại đội hình (squadType) không hợp lệ');
      }
      where.squad_type = squadType;
    }

    const squad = await this.prisma.players.findMany({
      where,
      orderBy: [{ squad_type: 'asc' }, { squad_number: 'asc' }],
      include: {
        countries_players_nationality_idTocountries: { select: { name: true, flag_url: true } },
        ...playerAvailabilityInclude,
        player_attributes: true,
        player_positions: {
          include: {
            positions: {
              include: {
                position_attributes: {
                  select: { attribute_id: true, multiplier: true, is_key: true, order_no: true, attributes: { select: { code: true } } },
                },
              },
            },
          },
        },
      },
    });

    const [allPositions, contexts] = await Promise.all([
      this.getPositionWeightsCatalogue(),
      Promise.all([...new Set(squad.map(p => matchSquadType(p.squad_type)))].map(async type =>
        [type, await nextClubMatch(this.prisma, clubId, type)] as const,
      )).then(entries => new Map(entries)),
    ]);
    const yellowCards = await loadYellowCards(this.prisma, squad.map(p => p.id), yellowCardMatchScopes([...contexts.values()]));
    return squad.map((p) => {

      const primaryPos = p.player_positions.find((pos) => pos.is_preferred) || p.player_positions[0];
      const primaryCode = primaryPos?.positions?.code?.trim().toUpperCase() || null;
      const posAttrs = primaryPos?.positions?.position_attributes || [];
      const ovr = p.ovr != null && p.ovr > 0 ? p.ovr : calculateDynamicOvr(p.player_attributes, posAttrs);
      const positionOvrMap: Record<string, number> = {};
      if (p.player_attributes) {
        for (const posDef of allPositions) {
          const normalizedCode = posDef.code?.trim().toUpperCase();
          if (!normalizedCode) continue;
          positionOvrMap[normalizedCode] =
            normalizedCode === primaryCode
              ? ovr
              : calculateDynamicOvr(p.player_attributes, posDef.position_attributes || []);
        }
      }

      return {
        id: p.id.toString(),
        name: `${p.first_name} ${p.last_name}`.trim(),
        squad_number: p.squad_number,
        squad_type: p.squad_type,
        age: p.age,
        reputation: p.reputation,
        potential: p.potential,
        experience: (p as any).experience ?? 0,
        market_value: p.market_value,
        photo_url: p.photo_url,
        position: primaryPos?.positions ? {
          code: primaryPos.positions.code,
          name: primaryPos.positions.name,
        } : null,
        player_positions: p.player_positions
          .filter((pp) => pp.positions?.code)
          .map((pp) => ({
            position_code: pp.positions.code,
            is_preferred: Boolean(pp.is_preferred),
            ability: pp.ability ?? (pp.is_preferred ? 100 : 75),
            position: {
              code: pp.positions.code,
              name: pp.positions.name,
            },
          })),
        position_ovr_map: positionOvrMap,
        nationality: p.countries_players_nationality_idTocountries?.name,
        nationalityFlag: p.countries_players_nationality_idTocountries?.flag_url,
        status: {
          ...playerAvailability(p, contexts.get(matchSquadType(p.squad_type)) || null, yellowCards.get(p.id)),
          condition: p.player_status?.condition,
          fitness: p.player_status?.fitness,
          form: p.player_status?.form,
          morale: p.player_status?.morale,
          is_transfer_listed: Boolean(p.player_status?.is_transfer_listed),
          is_loan_listed: Boolean(p.player_status?.is_loan_listed),
        },
        overall_rating: ovr,
        ovr: ovr,
      };
    });
  }

  async updateTransferListing(
    playerId: bigint,
    isTransferListed: boolean,
    isLoanListed: boolean,
    askingPrice: number | undefined,
    userClubId: bigint,
  ) {
    const player = await this.prisma.players.findUnique({
      where: { id: playerId },
    });

    if (!player) {
      throw new NotFoundException('Không tìm thấy cầu thủ');
    }

    if (!player.current_club_id || player.current_club_id !== userClubId) {
      throw new ForbiddenException('Bạn chỉ có quyền niêm yết chuyển nhượng cầu thủ thuộc CLB của mình');
    }

    // Không cho phép CLB mượn niêm yết cầu thủ đang mượn
    const activeLoan = await this.prisma.player_contracts.findFirst({
      where: {
        player_id: playerId,
        status: 'ACTIVE',
        is_loan_contract: true,
      },
    });
    if (activeLoan) {
      throw new ForbiddenException('Cầu thủ đang trong hợp đồng cho mượn, không thể niêm yết bán hoặc cho mượn lại.');
    }

    const status = await this.prisma.player_status.upsert({
      where: { player_id: playerId },
      update: {
        is_transfer_listed: isTransferListed,
        is_loan_listed: isLoanListed,
        ...(askingPrice !== undefined ? { asking_price: askingPrice } : {}),
      },
      create: {
        player_id: playerId,
        is_transfer_listed: isTransferListed,
        is_loan_listed: isLoanListed,
        asking_price: askingPrice || 0,
      },
    });

    return {
      message: 'Cập nhật trạng thái niêm yết chuyển nhượng thành công',
      status: {
        is_transfer_listed: Boolean(status.is_transfer_listed),
        is_loan_listed: Boolean(status.is_loan_listed),
        asking_price: status.asking_price,
      },
    };
  }

  /**
   * Điều chuyển cầu thủ giữa Đội Một và Đội Trẻ, kiểm tra trần quân số và tự động gán số áo còn trống (1..99)
   */
  async updatePlayerSquad(
    playerId: bigint,
    targetSquadType: 'FIRST_TEAM' | 'YOUTH_U21' | 'RESERVES' | 'YOUTH_U19',
    desiredSquadNumber: number | undefined,
    userClubId: bigint,
  ) {
    const initial = await this.prisma.players.findUnique({
      where: { id: playerId },
      select: { id: true, current_club_id: true },
    });

    if (!initial) {
      throw new NotFoundException('Không tìm thấy cầu thủ');
    }

    if (!initial.current_club_id) {
      throw new BadRequestException('Cầu thủ tự do không thuộc biên chế CLB nào');
    }

    if (initial.current_club_id !== userClubId) {
      throw new ForbiddenException('Bạn chỉ có quyền điều chuyển cầu thủ thuộc CLB của mình');
    }

    if (targetSquadType === 'RESERVES') {
      throw new BadRequestException('Hệ thống chỉ hỗ trợ điều chuyển giữa Đội Một và Đội Trẻ');
    }

    const clubId = initial.current_club_id;
    const execute = async (tx: any) => {
      if (typeof tx.$queryRaw === 'function') {
        await tx.$queryRaw`SELECT id FROM clubs WHERE id = ${clubId} FOR UPDATE`;
      }

      const player = await tx.players.findUnique({
        where: { id: playerId },
        include: { player_status: true },
      });

      if (!player) {
        throw new NotFoundException('Không tìm thấy cầu thủ');
      }
      if (!player.current_club_id || player.current_club_id !== clubId) {
        throw new BadRequestException('CLB chủ quản của cầu thủ vừa thay đổi. Vui lòng tải lại.');
      }

      const previousSquadType = player.squad_type;
      const previousGroup = squadCapacityGroup(previousSquadType);
      const targetGroup = squadCapacityGroup(targetSquadType);

      const ageLimit = squadAgeLimit(targetSquadType);
      if (ageLimit != null && typeof player.age === 'number' && player.age > ageLimit) {
        throw new BadRequestException(
          `Cầu thủ ${player.age} tuổi vượt quá giới hạn độ tuổi (${ageLimit}) của ${targetSquadType}`,
        );
      }

      if (previousGroup !== targetGroup) {
        const capacity = await getClubSquadCapacity(tx, clubId, playerId);
        if (capacity) {
          if (targetGroup === 'FIRST_TEAM' && capacity.firstTeamCount >= capacity.firstTeamLimit) {
            throw new BadRequestException(
              firstTeamLimitError(capacity.firstTeamCount, capacity.firstTeamLimit),
            );
          }
          if (targetGroup === 'YOUTH' && capacity.youthCount >= capacity.youthLimit) {
            throw new BadRequestException(
              youthTeamLimitError(capacity.youthCount, capacity.youthLimit, capacity.academyLevel),
            );
          }
        }
      }

      const numberPool = new Set(squadTypesForNumberPool(targetSquadType));
      const clubPlayers = await tx.players.findMany({
        where: { current_club_id: clubId },
        select: {
          id: true,
          first_name: true,
          last_name: true,
          squad_type: true,
          squad_number: true,
        },
      });
      const existingSquadPlayers = clubPlayers.filter((p: any) => {
        if (p.id === playerId) return false;
        const effectiveType = p.squad_type || 'FIRST_TEAM';
        return numberPool.has(effectiveType) && p.squad_number !== null && p.squad_number !== undefined;
      });

      const usedNumbers = new Set<number>(
        existingSquadPlayers
          .map((p: any) => Number(p.squad_number))
          .filter((num: number) => num > 0),
      );

      let assignedSquadNumber: number;

      if (desiredSquadNumber !== undefined && desiredSquadNumber !== null && desiredSquadNumber > 0) {
        if (desiredSquadNumber < 1 || desiredSquadNumber > 99) {
          throw new BadRequestException('Số áo phải từ 1 đến 99');
        }
        if (usedNumbers.has(desiredSquadNumber)) {
          const conflictPlayer = existingSquadPlayers.find(
            (p: any) => Number(p.squad_number) === desiredSquadNumber,
          );
          const conflictName = conflictPlayer
            ? `${conflictPlayer.first_name} ${conflictPlayer.last_name}`.trim()
            : 'cầu thủ khác';
          throw new BadRequestException(
            `Số áo #${desiredSquadNumber} đã có ${conflictName} sử dụng trong ${targetSquadType === 'FIRST_TEAM' ? 'Đội Một' : 'Đội Trẻ'}`,
          );
        }
        assignedSquadNumber = desiredSquadNumber;
      } else {
        assignedSquadNumber = await getNextAvailableSquadNumber(tx, clubId, targetSquadType, playerId);
      }

      const updatedPlayer = await tx.players.update({
        where: { id: playerId },
        data: {
          squad_type: targetSquadType,
          squad_number: assignedSquadNumber,
        },
      });

      // Nếu chuyển từ Đội Một sang Đội Trẻ: rút cầu thủ khỏi đội hình thi đấu chính (Starting / Bench) của Đội Một nếu có
      if (previousSquadType === 'FIRST_TEAM' && targetSquadType !== 'FIRST_TEAM') {
        const firstTeamTactics = await tx.club_tactics.findMany({
          where: {
            club_id: clubId,
            squad_type: 'FIRST_TEAM',
          },
          select: { id: true },
        });
        if (firstTeamTactics.length > 0) {
          await tx.club_tactic_positions.updateMany({
            where: {
              tactic_id: { in: firstTeamTactics.map((t: any) => t.id) },
              player_id: playerId,
            },
            data: {
              player_id: null,
            },
          });
        }
      } else if (previousSquadType !== 'FIRST_TEAM' && targetSquadType === 'FIRST_TEAM') {
        // Tương tự nếu chuyển từ Đội Trẻ lên Đội Một: rút khỏi tactic của đội trẻ
        const youthTactics = await tx.club_tactics.findMany({
          where: {
            club_id: clubId,
            squad_type: { in: ['YOUTH_U19', 'YOUTH_U21'] },
          },
          select: { id: true },
        });
        if (youthTactics.length > 0) {
          await tx.club_tactic_positions.updateMany({
            where: {
              tactic_id: { in: youthTactics.map((t: any) => t.id) },
              player_id: playerId,
            },
            data: {
              player_id: null,
            },
          });
        }
      }

      const squadName = targetSquadType === 'FIRST_TEAM' ? 'Đội Một' : 'Đội Trẻ U21';

      return {
        success: true,
        message: `Đã chuyển ${player.first_name} ${player.last_name} sang ${squadName} thành công với số áo #${assignedSquadNumber}!`,
        player: {
          id: updatedPlayer.id.toString(),
          squad_type: updatedPlayer.squad_type,
          squad_number: updatedPlayer.squad_number,
        },
      };
    };

    return typeof this.prisma.$transaction === 'function'
      ? this.prisma.$transaction(execute)
      : execute(this.prisma);
  }
}
