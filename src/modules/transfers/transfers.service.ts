import { Injectable, BadRequestException, ForbiddenException, Logger, NotFoundException, Optional } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { PlayerValuationService } from '../players/player-valuation.service';
import { staff_contracts_role, staff_contracts_squad_type, staff_role_attributes_staff_type, staff_staff_type } from '@prisma/client';
import { calculateDynamicOvr } from '../players/players.service';
import {
  checkTransferOfferCapacity,
  getClubSquadCapacity,
  getNextAvailableSquadNumber,
  incomingSquadBlockedError,
  resolveIncomingSquad,
} from '../players/squad-limits';
import {
  buildStaffRoleWages,
  evaluatePlayerWageFromDb,
  evaluateStaffWageFromDb,
} from '@/common/wage-valuation';
import { parseOptionalPositiveBigInt, parsePositiveBigInt } from '@/common/pipes/parse-bigint.pipe';
import { expandPositionFilterCodes } from '@/common/position-filter';

import { getAiTierConfig, MAX_MARKET_PLAYER_AGE, MAX_MARKET_STAFF_AGE } from '../competitions/ai-club-maintenance.rules';
import { applyReputationDelta, computeStaffSackedReputationDelta } from '../competitions/reputation.rules';
import { GetMarketFilterDto } from './dto';

const MAX_WAGE_AMOUNT = 100_000_000;
const MAX_TRANSFER_FEE_AMOUNT = 2_000_000_000;

const defaultStaffRoles: Record<staff_staff_type, staff_contracts_role> = {
  COACH: 'HEAD_COACH',
  SCOUT: 'SCOUT',
  PHYSIO: 'PHYSIO',
  DIRECTOR: 'YOUTH_DIRECTOR',
};
const staffContractRoles = new Set<string>(Object.values(staff_contracts_role));
// These positions are single-seat roles within each club and squad.
const isSingleSeatStaffRole = (role: staff_contracts_role) =>
  role.startsWith('HEAD_') || role.endsWith('_DIRECTOR');
const staffRoleSquadType = (role: staff_contracts_role): staff_contracts_squad_type =>
  role === 'HEAD_COACH_YOUTH' || role === 'ASSISTANT_COACH_YOUTH' ? 'YOUTH_U21' : 'FIRST_TEAM';

export const PLAYER_ATTR_COL_MAP: Record<string, string> = {
  '1': 'pac', 'pac': 'pac',
  '2': 'acc', 'acc': 'acc',
  '3': 'sta', 'sta': 'sta',
  '4': 'str', 'str': 'str',
  '5': 'agi', 'agi': 'agi',
  '6': 'bal', 'bal': 'bal',
  '7': 'jum', 'jum': 'jum',
  '11': 'fin', 'fin': 'fin',
  '12': 'dri', 'dri': 'dri',
  '13': 'pas', 'pas': 'pas',
  '14': 'tec', 'tec': 'tec',
  '15': 'fir', 'fir': 'fir',
  '16': 'hea', 'hea': 'hea',
  '17': 'tac', 'tac': 'tac',
  '18': 'mar', 'mar': 'mar',
  '19': 'cro', 'cro': 'cro',
  '20': 'lsh', 'lsh': 'lsh',
  '21': 'dec', 'dec': 'dec',
  '22': 'vis', 'vis': 'vis',
  '23': 'cmp', 'cmp': 'cmp',
  '25': 'otb', 'otb': 'otb',
  '26': 'pos', 'pos': 'pos',
  '27': 'wor', 'wor': 'wor',
  '31': 'gk_ref', 'ref': 'gk_ref', 'gk_ref': 'gk_ref',
  '32': 'gk_han', 'han': 'gk_han', 'gk_han': 'gk_han',
  '33': 'gk_aer', 'aer': 'gk_aer', 'gk_aer': 'gk_aer',
  '35': 'gk_ooo', 'ooo': 'gk_ooo', 'gk_ooo': 'gk_ooo',
  '36': 'gk_kic', 'kic': 'gk_kic', 'gk_kic': 'gk_kic',
};

export const STAFF_ATTR_COL_MAP: Record<string, string> = {
  '1': 'attacking', 'attacking': 'attacking',
  '2': 'defending', 'defending': 'defending',
  '3': 'tactical', 'tactical': 'tactical',
  '4': 'technical', 'technical': 'technical',
  '5': 'fitness', 'fitness': 'fitness',
  '6': 'gk_stopping', 'gk_stopping': 'gk_stopping',
  '7': 'youth_dev', 'youth_dev': 'youth_dev',
  '8': 'man_management', 'man_management': 'man_management',
  '9': 'motivating', 'motivating': 'motivating',
  '10': 'discipline', 'discipline': 'discipline',
  '11': 'determination', 'determination': 'determination',
  '12': 'adaptability', 'adaptability': 'adaptability',
  '13': 'judge_ability', 'judge_ability': 'judge_ability',
  '14': 'judge_potential', 'judge_potential': 'judge_potential',
  '15': 'tac_knowledge', 'tac_knowledge': 'tac_knowledge',
  '16': 'scout_network', 'scout_network': 'scout_network',
  '17': 'physiotherapy', 'physiotherapy': 'physiotherapy',
  '18': 'sports_science', 'sports_science': 'sports_science',
  '19': 'injury_prevent', 'injury_prevent': 'injury_prevent',
  '20': 'rehabilitation', 'rehabilitation': 'rehabilitation',
};

@Injectable()
export class TransfersService {
  private readonly logger = new Logger(TransfersService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly playerValuationService?: PlayerValuationService,
  ) {}

  async getFilterOptions() {
    const [countries, attributes, staffAttributes, formations, playStyles] = await Promise.all([
      this.prisma.countries.findMany({
        select: { id: true, code: true, name: true, flag_url: true },
        orderBy: { name: 'asc' },
      }),
      this.prisma.attributes.findMany({
        select: { id: true, code: true, name: true, category: true },
        orderBy: { id: 'asc' },
      }),
      this.prisma.staff_attribute_types.findMany({
        select: { id: true, code: true, name: true, category: true, description: true },
        orderBy: { id: 'asc' },
      }),
      this.prisma.formations.findMany({
        select: { id: true, code: true, name: true },
        orderBy: { name: 'asc' },
      }),
      typeof (this.prisma as any).play_styles?.findMany === 'function'
        ? this.prisma.play_styles.findMany({
            select: { id: true, code: true, name: true, name_vi: true },
            orderBy: { id: 'asc' },
          })
        : Promise.resolve([]),
    ]);

    return {
      countries: countries.map((c) => ({
        id: c.id.toString(),
        code: c.code,
        name: c.name,
        flag_url: c.flag_url,
      })),
      attributes: attributes.map((a) => ({
        id: a.id.toString(),
        code: a.code,
        name: a.name,
        category: a.category,
      })),
      staffAttributes: staffAttributes.map((sa) => ({
        id: sa.id.toString(),
        code: sa.code,
        name: sa.name,
        category: sa.category,
        description: sa.description,
      })),
      formations: formations.map((f) => ({
        id: f.id.toString(),
        code: f.code,
        name: f.name,
      })),
      playStyles: playStyles.map((ps) => ({
        id: Number(ps.id),
        code: ps.code,
        name: ps.name,
        name_vi: ps.name_vi,
      })),
    };
  }

  async getMarket(params: GetMarketFilterDto, clubId: bigint) {
    const club = await this.prisma.clubs.findUnique({
      where: { id: clubId },
      select: { world_id: true },
    });
    if (!club) throw new NotFoundException('Không tìm thấy CLB');

    const p = Math.max(1, Math.trunc(Number(params.page) || 1));
    const l = Math.min(100, Math.max(1, Math.trunc(Number(params.limit) || 20)));
    const skip = (p - 1) * l;

    // Only search active (non-retired) players in the manager's world.
    // Note: RetirementService always sets `players.is_retired = true` alongside RETIRED contracts,
    // so avoiding a correlated `player_contracts: { none: { status: 'RETIRED' } }` subquery prevents
    // scanning millions of contract rows on every market page load.
    const where: any = {
      world_id: club.world_id,
      is_retired: false,
    };

    const emptyMarketResponse = () => ({
      total: 0,
      page: p,
      limit: l,
      totalPages: 0,
      items: [],
    });

    const MAX_MARKET_IN_CLAUSE = 5_000;
    const worldActivePlayerScope = {
      players: {
        world_id: club.world_id,
        is_retired: false,
      },
    };

    // 1. Lọc theo Tình trạng (status) — pre-resolve listed IDs scoped to `club.world_id` via
    //    `idx_player_status_transfer` with a strict IN-clause cap so MySQL never hits ER_PS_MANY_PARAM.
    if (params.status === 'FREE') {
      where.current_club_id = null;
    } else if (params.status === 'LOAN' || (!params.status && params.isLoan === true) || (params.status === 'ALL' && params.isLoan === true)) {
      const loanRows = await this.prisma.player_status.findMany({
        where: {
          ...worldActivePlayerScope,
          OR: [
            { is_transfer_listed: true, is_loan_listed: true },
            { is_transfer_listed: false, is_loan_listed: true },
          ],
        },
        select: { player_id: true },
        take: MAX_MARKET_IN_CLAUSE + 1,
      });
      if (loanRows.length === 0) return emptyMarketResponse();
      if (loanRows.length <= MAX_MARKET_IN_CLAUSE) {
        where.id = { in: loanRows.map((r) => r.player_id) };
      } else {
        where.player_status = { is_loan_listed: true };
      }
    } else if (params.status === 'TRANSFER') {
      const listedRows = await this.prisma.player_status.findMany({
        where: {
          ...worldActivePlayerScope,
          is_transfer_listed: true,
        },
        select: { player_id: true },
        take: MAX_MARKET_IN_CLAUSE + 1,
      });
      if (listedRows.length === 0) return emptyMarketResponse();
      if (listedRows.length <= MAX_MARKET_IN_CLAUSE) {
        where.id = { in: listedRows.map((r) => r.player_id) };
      } else {
        where.player_status = { is_transfer_listed: true };
      }
    } else {
      // Mặc định 'ALL': cầu thủ niêm yết bán, mượn hoặc tự do trong world (chạy song song 2 index scan có giới hạn)
      const [listedRows, freeAgentRows] = await Promise.all([
        this.prisma.player_status.findMany({
          where: {
            ...worldActivePlayerScope,
            OR: [
              { is_transfer_listed: true },
              { is_transfer_listed: false, is_loan_listed: true },
            ],
          },
          select: { player_id: true },
          take: MAX_MARKET_IN_CLAUSE + 1,
        }),
        this.prisma.players.findMany({
          where: {
            world_id: club.world_id,
            current_club_id: null,
            is_retired: false,
          },
          select: { id: true },
          take: MAX_MARKET_IN_CLAUSE + 1,
        }),
      ]);

      if (listedRows.length === 0 && freeAgentRows.length === 0) return emptyMarketResponse();

      const listedBounded = listedRows.length <= MAX_MARKET_IN_CLAUSE;
      const freeBounded = freeAgentRows.length <= MAX_MARKET_IN_CLAUSE;

      if (listedBounded && freeBounded) {
        const candidateIds = Array.from(
          new Set<bigint>([
            ...listedRows.map((r) => r.player_id),
            ...freeAgentRows.map((r) => r.id),
          ]),
        );
        where.id = { in: candidateIds };
      } else if (listedBounded && listedRows.length > 0) {
        where.OR = [
          { id: { in: listedRows.map((r) => r.player_id) } },
          { current_club_id: null },
        ];
      } else if (listedRows.length === 0) {
        where.current_club_id = null;
      } else {
        where.OR = [
          { player_status: { is_transfer_listed: true } },
          { player_status: { is_loan_listed: true } },
          { current_club_id: null },
        ];
      }
    }

    // 2. Lọc theo Tuổi (Age) — gộp luôn trần MAX_MARKET_PLAYER_AGE
    const hasMinAge = params.minAge != null && !isNaN(Number(params.minAge));
    const hasMaxAge = params.maxAge != null && !isNaN(Number(params.maxAge));
    const effectiveMaxAge = hasMaxAge
      ? Math.min(Number(params.maxAge), MAX_MARKET_PLAYER_AGE)
      : MAX_MARKET_PLAYER_AGE;
    where.age = {
      ...(hasMinAge ? { gte: Number(params.minAge) } : {}),
      lte: effectiveMaxAge,
    };

    // 3. Lọc theo Giá (Price)
    const hasMinPrice = params.minPrice != null && !isNaN(Number(params.minPrice));
    const hasMaxPrice = params.maxPrice != null && !isNaN(Number(params.maxPrice));
    if (hasMinPrice || hasMaxPrice) {
      where.market_value = {
        ...(hasMinPrice ? { gte: Number(params.minPrice) } : {}),
        ...(hasMaxPrice ? { lte: Number(params.maxPrice) } : {}),
      };
    }

    // 4. Lọc theo Quốc tịch (Nationality)
    if (params.nationalityId && params.nationalityId !== '' && params.nationalityId !== 'null' && params.nationalityId !== 'undefined') {
      const parsedNatId = parseOptionalPositiveBigInt(params.nationalityId, 'ID quốc tịch');
      if (parsedNatId) {
        where.nationality_id = parsedNatId;
      }
    }

    // 5. Lọc theo OVR (Lấy trực tiếp từ trường players.ovr trong bảng players)
    const hasMinOvr = params.minOvr != null && !isNaN(Number(params.minOvr));
    const hasMaxOvr = params.maxOvr != null && !isNaN(Number(params.maxOvr));
    if (hasMinOvr || hasMaxOvr) {
      const minOvr = hasMinOvr ? Number(params.minOvr) : 0;
      const maxOvr = hasMaxOvr ? Number(params.maxOvr) : 99;
      where.ovr = {
        gte: minOvr,
        lte: maxOvr,
      };
    }

    // 5.5. Lọc theo Phong cách thi đấu (Playing Style: primary_style_id hoặc secondary_style_id)
    if (params.styleId != null) {
      const parsedStyleId = Math.trunc(Number(params.styleId));
      if (!Number.isInteger(parsedStyleId) || parsedStyleId < 1 || parsedStyleId > 2_147_483_647) {
        return emptyMarketResponse();
      }
      where.player_tactics = {
        is: {
          OR: [
            { primary_style_id: parsedStyleId },
            { secondary_style_id: parsedStyleId },
          ],
        },
      };
    }

    // 6. Lọc theo Kỹ năng (Attributes - 40 chỉ số FM)
    if (params.attributes) {
      try {
        const parsed = typeof params.attributes === 'string' ? JSON.parse(params.attributes) : params.attributes;
        if (parsed && typeof parsed === 'object') {
          const pAttrWhere: Record<string, any> = {};
          for (const [key, minVal] of Object.entries(parsed)) {
            const val = Number(minVal);
            const col = PLAYER_ATTR_COL_MAP[String(key).toLowerCase()];
            if (col && !isNaN(val) && val > 0) {
              pAttrWhere[col] = { gte: val };
            }
          }
          if (Object.keys(pAttrWhere).length > 0) {
            where.player_attributes = {
              ...(where.player_attributes || {}),
              ...pAttrWhere,
            };
          }
        }
      } catch (e) {
        this.logger.warn(`Lỗi phân giải attributes filter: ${(e as Error)?.message || e}`);
      }
    }

    // 7. Tìm kiếm theo tên / quốc gia
    if (params.search) {
      where.AND = [
        ...(where.AND || []),
        {
          OR: [
            { first_name: { contains: params.search } },
            { last_name: { contains: params.search } },
            { countries_players_nationality_idTocountries: { name: { contains: params.search } } },
          ],
        },
      ];
    }

    // 8. Lọc theo Vị trí chính (is_preferred = true; hỗ trợ chọn nhiều vị trí phân tách bằng dấu phẩy, vd: 'ST,LW,RW')
    if (params.position && params.position !== 'ALL') {
      const positionCodes = expandPositionFilterCodes(params.position);
      if (positionCodes.length > 0) {
        const posRecords = await this.prisma.positions.findMany({
          where: { code: { in: positionCodes } },
          select: { id: true },
        });
        const positionIds = posRecords.map((p) => p.id);

        where.player_positions = {
          some: {
            position_id: { in: positionIds },
            is_preferred: true,
          },
        };
      }
    }

    const [total, list] = await Promise.all([
      this.prisma.players.count({ where }),
      this.prisma.players.findMany({
        where,
        skip,
        take: l,
        select: {
          id: true,
          first_name: true,
          last_name: true,
          age: true,
          reputation: true,
          potential: true,
          ovr: true,
          market_value: true,
          photo_url: true,
          current_club_id: true,
          nationality_id: true,
          player_status: {
            select: {
              is_transfer_listed: true,
              is_loan_listed: true,
              asking_price: true,
            },
          },
          clubs_players_current_club_idToclubs: {
            select: { id: true, name: true, logo_url: true },
          },
          countries_players_nationality_idTocountries: {
            select: { id: true, name: true, flag_url: true },
          },
          player_positions: {
            select: {
              is_preferred: true,
              positions: {
                select: { code: true },
              },
            },
          },
          player_attributes: true,
        },
        orderBy: [{ market_value: 'desc' }, { id: 'asc' }],
      }),
    ]);

    return {
      total,
      page: p,
      limit: l,
      totalPages: Math.ceil(total / l),
      items: list.map((p) => {
        const primaryPos = p.player_positions.find((pos) => pos.is_preferred) || p.player_positions[0];
        const computedOvr = p.ovr != null && p.ovr > 0
          ? p.ovr
          : Math.round(Math.min(99, Math.max(55, (p.reputation || 6000) / 100)));
        const playerName = p.first_name || p.last_name ? `${p.first_name || ''} ${p.last_name || ''}`.trim() : 'Player';
        const clubObj = p.clubs_players_current_club_idToclubs ? {
          id: p.clubs_players_current_club_idToclubs.id.toString(),
          name: p.clubs_players_current_club_idToclubs.name,
          logo_url: p.clubs_players_current_club_idToclubs.logo_url,
        } : null;

        let playerAttrsObj: any = null;
        if (p.player_attributes) {
          const { player_id, ...rest } = p.player_attributes;
          playerAttrsObj = rest;
        }

        return {
          id: p.id.toString(),
          playerId: p.id.toString(),
          name: playerName,
          common_name: playerName,
          first_name: p.first_name,
          last_name: p.last_name,
          age: p.age,
          reputation: p.reputation,
          potential: p.potential || 82,
          potential_rating: p.potential || 82,
          overall_rating: computedOvr,
          ovr: computedOvr,
          market_value: p.market_value ? Number(p.market_value) : 2500000,
          asking_price: p.player_status?.asking_price ? Number(p.player_status.asking_price) : (p.market_value ? Number(p.market_value) : 2500000),
          is_loan_listed: p.player_status?.is_loan_listed || false,
          is_transfer_listed: p.player_status?.is_transfer_listed || false,
          is_free_agent: !p.current_club_id,
          position: primaryPos?.positions?.code || 'MID',
          currentClub: clubObj,
          club: clubObj,
          nationality: p.countries_players_nationality_idTocountries?.name || 'International',
          nationality_id: p.nationality_id ? p.nationality_id.toString() : null,
          photo_url: p.photo_url || '/assets/players/default.png',
          attributes: playerAttrsObj,
          player_attributes: playerAttrsObj,
        };
      }),
    };
  }

  async makeOffer(
    fromClubId: bigint,
    dto: {
      player_id: string;
      to_club_id?: string;
      offer_amount?: number;
      is_loan?: boolean;
      proposed_wage?: number;
      contract_years?: number;
    },
  ) {
    if (!dto.player_id || dto.player_id === 'undefined' || dto.player_id === 'null') {
      throw new BadRequestException('Thiếu thông tin player_id của cầu thủ');
    }

    const playerId = parsePositiveBigInt(dto.player_id, 'ID cầu thủ');

    const player = await this.prisma.players.findUnique({
      where: { id: playerId },
      include: { player_status: true },
    });

    if (!player) {
      throw new NotFoundException('Không tìm thấy cầu thủ');
    }

    const playerRetiredFlag = Boolean((player as any).is_retired);
    const playerRetiredByAge = typeof (player as any).age === 'number' && Number((player as any).age) > MAX_MARKET_PLAYER_AGE;
    const retiredPlayerContract =
      !playerRetiredFlag && !playerRetiredByAge && typeof this.prisma.player_contracts?.findFirst === 'function'
        ? await this.prisma.player_contracts.findFirst({ where: { player_id: playerId, status: 'RETIRED' } })
        : null;
    if (playerRetiredFlag || playerRetiredByAge || (retiredPlayerContract && (retiredPlayerContract as any).status === 'RETIRED')) {
      throw new BadRequestException({
        code: 'PLAYER_RETIRED',
        message: 'Cầu thủ này đã giải nghệ và không thể tham gia chuyển nhượng.',
      });
    }

    const isFreeAgent = player.current_club_id === null;
    let toClubId: bigint | null = null;
    if (dto.to_club_id && dto.to_club_id !== 'undefined' && dto.to_club_id !== 'null' && dto.to_club_id !== '') {
      try {
        toClubId = BigInt(dto.to_club_id);
      } catch {
        toClubId = null;
      }
    }

    if (!toClubId && player.current_club_id) {
      toClubId = player.current_club_id;
    }

    if (isFreeAgent) {
      toClubId = null;
      if (dto.is_loan) throw new BadRequestException('Không thể mượn cầu thủ tự do');
    } else if (toClubId !== player.current_club_id) {
      throw new BadRequestException('CLB chủ quản của cầu thủ đã thay đổi');
    }

    if (toClubId === fromClubId) {
      throw new BadRequestException('Bạn không thể gửi đề nghị mua cầu thủ thuộc chính CLB của mình');
    }

    // Không cho phép gửi đề nghị khi cầu thủ đang thi đấu theo diện mượn
    const activeLoan = await this.prisma.player_contracts.findFirst({
      where: {
        player_id: playerId,
        status: 'ACTIVE',
        is_loan_contract: true,
      },
    });
    if (activeLoan) {
      throw new BadRequestException('Cầu thủ đang trong thời gian thi đấu cho mượn tại CLB khác. Không thể gửi đề nghị lúc này.');
    }

    const buyerAccount = await this.prisma.financial_accounts.findFirst({
      where: { club_id: fromClubId },
    });

    const isLoan = Boolean(dto.is_loan);
    const finalOfferAmount = isLoan || isFreeAgent ? 0 : Number(dto.offer_amount || 0);
    if (!Number.isFinite(finalOfferAmount) || finalOfferAmount < 0 || finalOfferAmount > MAX_TRANSFER_FEE_AMOUNT) {
      throw new BadRequestException('Phí chuyển nhượng đề nghị không hợp lệ');
    }

    if (!buyerAccount || Number(buyerAccount.balance_cash) < finalOfferAmount) {
      throw new BadRequestException('Ngân sách tiền mặt của CLB không đủ để gửi lời đề nghị này');
    }

    // Ràng buộc quy định thị trường chuyển nhượng:
    if (!isLoan && !isFreeAgent) {
      const askingPrice = player.player_status?.asking_price
        ? Number(player.player_status.asking_price)
        : 0;
      const marketVal = player.market_value
        ? Number(player.market_value)
        : 2500000;

      if (askingPrice > 0 && finalOfferAmount < askingPrice) {
        throw new BadRequestException(
          `Mức giá đề nghị (€${finalOfferAmount.toLocaleString()}) không được thấp hơn mức phí tối thiểu do CLB chủ quản yêu cầu (€${askingPrice.toLocaleString()})`
        );
      }

      const minAllowed = Math.round(marketVal * 0.5);
      if (askingPrice <= 0 && finalOfferAmount < minAllowed) {
        throw new BadRequestException(
          `Mức giá đề nghị (€${finalOfferAmount.toLocaleString()}) không được thấp hơn 50% giá trị thị trường của cầu thủ (Tối thiểu €${minAllowed.toLocaleString()})`
        );
      }
    }

    const initialTimeline = await this.prisma.server_timeline.findUnique({ where: { world_id: player.world_id } });
    const buyer = await this.prisma.clubs.findUnique({ where: { id: fromClubId }, select: { world_id: true } });
    if (!buyer || buyer.world_id !== player.world_id) {
      throw new BadRequestException('CLB và cầu thủ phải thuộc cùng thế giới');
    }
    if (!initialTimeline) {
      throw new BadRequestException('Thế giới chưa có mùa giải đang hoạt động');
    }
    if (!initialTimeline.is_transfer_window_open) {
      throw new BadRequestException('Thị trường chuyển nhượng đang đóng cửa');
    }
    if (dto.proposed_wage != null) {
      const parsedWage = Number(dto.proposed_wage);
      if (!Number.isFinite(parsedWage) || parsedWage < 0 || parsedWage > MAX_WAGE_AMOUNT) {
        throw new BadRequestException('Mức lương đề nghị không hợp lệ');
      }
    }
    if (isFreeAgent && dto.proposed_wage != null && Number(dto.proposed_wage) <= 0) {
      throw new BadRequestException('Mức lương phải lớn hơn 0');
    }
    const playerWage = await evaluatePlayerWageFromDb(this.prisma, playerId, {
      isFreeAgent,
      isRenewal: false,
    });
    const finalProposedWage =
      dto.proposed_wage != null && Number(dto.proposed_wage) > 0
        ? Number(dto.proposed_wage)
        : (playerWage?.recommendedWage ?? (isFreeAgent ? 1000 : 0));
    if (!isLoan && playerWage && finalProposedWage < playerWage.minAcceptableWage) {
      throw new BadRequestException({
        code: 'PLAYER_WAGE_TOO_LOW',
        message: `Mức lương đề nghị (€${finalProposedWage.toLocaleString()}/tuần) thấp hơn mức tối thiểu cầu thủ yêu cầu (€${playerWage.minAcceptableWage.toLocaleString()}/tuần, đề xuất €${playerWage.recommendedWage.toLocaleString()}/tuần).`,
        params: {
          proposed: finalProposedWage,
          minWage: playerWage.minAcceptableWage,
          recommendedWage: playerWage.recommendedWage,
        },
      });
    }
    const offer = await this.prisma.$transaction(async (tx) => {
      if (typeof tx.$queryRaw === 'function') {
        await tx.$queryRaw`SELECT id FROM seasons WHERE id = ${initialTimeline.season_id} FOR UPDATE`;
        await tx.$queryRaw`SELECT id FROM server_timeline WHERE world_id = ${player.world_id} FOR UPDATE`;
        const lockClubs = [fromClubId, toClubId]
          .filter((id): id is bigint => id !== null && id !== undefined)
          .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        for (const clubId of lockClubs) {
          await tx.$queryRaw`SELECT id FROM clubs WHERE id = ${clubId} FOR UPDATE`;
        }
        await tx.$queryRaw`SELECT id FROM players WHERE id = ${playerId} FOR UPDATE`;
      }

      const currentTimeline = await tx.server_timeline.findUnique({
        where: { world_id: player.world_id },
        include: { seasons: true },
      });
      if (!currentTimeline || currentTimeline.season_id !== initialTimeline.season_id) {
        throw new BadRequestException('Mùa giải vừa thay đổi. Vui lòng tải lại thị trường chuyển nhượng.');
      }
      if (currentTimeline.seasons.status !== 'ACTIVE' || currentTimeline.seasons.world_id !== player.world_id) {
        throw new BadRequestException('Mùa giải hiện tại đã kết thúc');
      }
      if (!currentTimeline.is_transfer_window_open || !currentTimeline.seasons.is_transfer_window_open) {
        throw new BadRequestException('Thị trường chuyển nhượng đang đóng cửa');
      }

      const currentPlayer = await tx.players.findUnique({
        where: { id: playerId },
        select: { world_id: true, current_club_id: true, age: true },
      });
      if (!currentPlayer || currentPlayer.world_id !== player.world_id || currentPlayer.current_club_id !== toClubId) {
        throw new BadRequestException('CLB chủ quản của cầu thủ đã thay đổi');
      }
      const capacityError = await checkTransferOfferCapacity(tx, fromClubId, currentPlayer.age, playerId);
      if (capacityError) throw new BadRequestException(capacityError);

      return tx.transfer_offers.create({
        data: {
          player_id: playerId,
          from_club_id: fromClubId,
          to_club_id: toClubId,
          transfer_type: 'DOMESTIC',
          offer_amount: finalOfferAmount,
          currency_type: 'CASH',
          status: 'PENDING',
          is_loan: isLoan,
          proposed_wage: finalProposedWage,
          contract_years: Math.min(5, Math.max(1, Math.trunc(Number(dto.contract_years) || 3))),
          season_number: currentTimeline.season_number,
          season_day: currentTimeline.season_day,
        },
      });
    }, { timeout: 120000, isolationLevel: 'ReadCommitted' });

    return {
      message: isLoan
        ? 'Đã gửi đề nghị mượn cầu thủ thành công!'
        : 'Đã gửi đề nghị chuyển nhượng thành công!',
      offerId: offer.id.toString(),
    };
  }

  async getPlayerOffer(clubId: bigint, playerId: bigint) {
    const offer = await this.prisma.transfer_offers.findFirst({
      where: {
        from_club_id: clubId,
        player_id: playerId,
      },
      orderBy: { created_at: 'desc' },
      include: {
        clubs_transfer_offers_to_club_idToclubs: { select: { id: true, name: true, logo_url: true } },
      },
    });

    if (!offer) return null;

    return {
      id: offer.id.toString(),
      player_id: offer.player_id.toString(),
      from_club_id: offer.from_club_id.toString(),
      to_club_id: offer.to_club_id?.toString() ?? null,
      offer_amount: Number(offer.offer_amount),
      proposed_wage: Number((offer as any).proposed_wage || 0),
      contract_years: Number((offer as any).contract_years || 3),
      is_loan: Boolean(offer.is_loan),
      status: offer.status,
      created_at: offer.created_at,
      to_club: offer.clubs_transfer_offers_to_club_idToclubs ? {
        id: offer.clubs_transfer_offers_to_club_idToclubs.id.toString(),
        name: offer.clubs_transfer_offers_to_club_idToclubs.name,
        logo_url: offer.clubs_transfer_offers_to_club_idToclubs.logo_url,
      } : null,
    };
  }

  async cancelOffer(offerId: bigint, clubId: bigint) {
    const result = await this.prisma.transfer_offers.updateMany({
      where: { id: offerId, from_club_id: clubId, status: 'PENDING' },
      data: { status: 'CANCELLED' },
    });
    if (!result.count) {
      const offer = await this.prisma.transfer_offers.findUnique({
        where: { id: offerId },
        select: { from_club_id: true, status: true },
      });
      if (!offer) throw new NotFoundException('Không tìm thấy lời đề nghị chuyển nhượng');
      if (offer.from_club_id !== clubId) throw new ForbiddenException('Bạn không có quyền hủy lời đề nghị này');
      throw new BadRequestException(`Không thể hủy đề nghị vì trạng thái hiện tại là ${offer.status}`);
    }

    return { message: 'Đã hủy lời đề nghị chuyển nhượng thành công!' };
  }

  async getOffersForClub(clubId: bigint) {
    const playerInclude = {
      select: {
        id: true,
        first_name: true,
        last_name: true,
        age: true,
        photo_url: true,
        market_value: true,
        reputation: true,
        ovr: true,
        current_club_id: true,
        player_positions: {
          include: {
            positions: {
              select: { id: true, code: true, name: true, category: true },
            },
          },
        },
        countries_players_nationality_idTocountries: {
          select: { name: true, flag_url: true, code: true },
        },
      },
    };

    const [incomingRaw, outgoingRaw] = await Promise.all([
      this.prisma.transfer_offers.findMany({
        where: { to_club_id: clubId },
        include: {
          players: playerInclude,
          clubs_transfer_offers_from_club_idToclubs: { select: { id: true, name: true, logo_url: true } },
          clubs_transfer_offers_to_club_idToclubs: { select: { id: true, name: true, logo_url: true } },
        },
        orderBy: { created_at: 'desc' },
      }),
      this.prisma.transfer_offers.findMany({
        where: { from_club_id: clubId },
        include: {
          players: playerInclude,
          clubs_transfer_offers_from_club_idToclubs: { select: { id: true, name: true, logo_url: true } },
          clubs_transfer_offers_to_club_idToclubs: { select: { id: true, name: true, logo_url: true } },
        },
        orderBy: { created_at: 'desc' },
      }),
    ]);

    const formatOffer = (o: (typeof incomingRaw)[number]) => {
      const p = o.players;
      const position = p?.player_positions.find(pos => pos.is_preferred) ?? p?.player_positions[0];
      return {
        id: o.id.toString(),
        player_id: o.player_id.toString(),
        from_club_id: o.from_club_id.toString(),
        to_club_id: o.to_club_id?.toString() ?? null,
        transfer_type: o.transfer_type,
        offer_amount: Number(o.offer_amount),
        proposed_wage: Number(o.proposed_wage || 0),
        contract_years: Number(o.contract_years || 3),
        currency_type: o.currency_type,
        status: o.status,
        created_at: o.created_at,
        season_number: o.season_number,
        season_day: o.season_day,
        is_loan: Boolean(o.is_loan),
        player: p ? {
          id: p.id.toString(),
          first_name: p.first_name,
          last_name: p.last_name,
          common_name: `${p.first_name} ${p.last_name}`.trim(),
          age: p.age,
          reputation: p.reputation,
          ovr: p.ovr || p.reputation || 70,
          club_id: p.current_club_id?.toString(),
          photo_url: p.photo_url,
          market_value: Number(p.market_value),
          position: position?.positions.code || 'ST',
          nationality: p.countries_players_nationality_idTocountries?.name || '',
          flag_url: p.countries_players_nationality_idTocountries?.flag_url || null,
        } : null,
        buyer_club: o.clubs_transfer_offers_from_club_idToclubs ? {
          id: o.clubs_transfer_offers_from_club_idToclubs.id.toString(),
          name: o.clubs_transfer_offers_from_club_idToclubs.name,
          logo_url: o.clubs_transfer_offers_from_club_idToclubs.logo_url,
        } : null,
        seller_club: o.clubs_transfer_offers_to_club_idToclubs ? {
          id: o.clubs_transfer_offers_to_club_idToclubs.id.toString(),
          name: o.clubs_transfer_offers_to_club_idToclubs.name,
          logo_url: o.clubs_transfer_offers_to_club_idToclubs.logo_url,
        } : null,
        from_club: o.clubs_transfer_offers_from_club_idToclubs ? {
          id: o.clubs_transfer_offers_from_club_idToclubs.id.toString(),
          name: o.clubs_transfer_offers_from_club_idToclubs.name,
          logo_url: o.clubs_transfer_offers_from_club_idToclubs.logo_url,
        } : null,
        to_club: o.clubs_transfer_offers_to_club_idToclubs ? {
          id: o.clubs_transfer_offers_to_club_idToclubs.id.toString(),
          name: o.clubs_transfer_offers_to_club_idToclubs.name,
          logo_url: o.clubs_transfer_offers_to_club_idToclubs.logo_url,
        } : null,
      };
    };

    return {
      incoming: incomingRaw.map(formatOffer),
      outgoing: outgoingRaw.map(formatOffer),
    };
  }

  async respondOffer(offerId: bigint, clubId: bigint, response: 'ACCEPTED' | 'REJECTED') {
    const offer = await this.prisma.transfer_offers.findUnique({
      where: { id: offerId },
      include: {
        players: true,
        clubs_transfer_offers_from_club_idToclubs: { include: { financial_accounts: true } },
        clubs_transfer_offers_to_club_idToclubs: { include: { financial_accounts: true } },
      },
    });

    if (!offer) {
      throw new NotFoundException('Không tìm thấy lời đề nghị chuyển nhượng');
    }

    if (offer.to_club_id !== clubId) {
      throw new BadRequestException('Bạn không có quyền quyết định lời đề nghị này');
    }

    if (offer.status !== 'PENDING') {
      throw new BadRequestException('Lời đề nghị này đã được xử lý trước đó');
    }

    // 1. Trường hợp TỪ CHỐI (REJECTED): Lưu trạng thái REJECTED để CLB đối tác biết kết quả trong suốt mùa giải (sang mùa sau mới xóa)
    if (response === 'REJECTED') {
      const rejected = await this.prisma.transfer_offers.updateMany({
        where: { id: offerId, to_club_id: clubId, status: 'PENDING' },
        data: { status: 'REJECTED' },
      });
      if (!rejected.count) throw new BadRequestException('Lời đề nghị này đã được xử lý trước đó');
      return { message: 'Đã từ chối lời đề nghị chuyển nhượng' };
    }

    // 2. Trường hợp ĐỒNG Ý (ACCEPTED): Thực thi toàn bộ quy trình chuyển nhượng / cho mượn
    if (Boolean((offer.players as any)?.is_retired)) {
      throw new BadRequestException({
        code: 'PLAYER_RETIRED',
        message: 'Cầu thủ này đã giải nghệ và không thể tham gia chuyển nhượng.',
      });
    }
    const isLoan = Boolean(offer.is_loan);
    const amount = isLoan ? 0 : Number(offer.offer_amount);
    const buyerClub = offer.clubs_transfer_offers_from_club_idToclubs;
    const sellerClub = offer.clubs_transfer_offers_to_club_idToclubs;

    // Lấy thông tin mùa giải & timeline hiện tại
    const initialTimeline = await this.prisma.server_timeline.findUnique({ where: { world_id: offer.players.world_id } });
    if (!initialTimeline) {
      throw new BadRequestException('Thế giới chưa có mùa giải đang hoạt động');
    }
    if (!initialTimeline.is_transfer_window_open) {
      throw new BadRequestException('Thị trường chuyển nhượng đang đóng cửa');
    }

    // Lấy đơn vị tiền tệ CASH chuẩn
    const defaultCurrency =
      (await this.prisma.currencies.findFirst({ where: { is_active: true, code: 'CASH' } })) ||
      (await this.prisma.currencies.findFirst({ where: { is_active: true } })) ||
      (await this.prisma.currencies.findFirst());
    const currencyId = defaultCurrency ? defaultCurrency.id : BigInt(1);

    const playerName = `${offer.players?.first_name || ''} ${offer.players?.last_name || ''}`.trim() || 'Cầu thủ';

    await this.prisma.$transaction(async (tx) => {
      if (typeof tx.$queryRaw === 'function') {
        await tx.$queryRaw`SELECT id FROM seasons WHERE id = ${initialTimeline.season_id} FOR UPDATE`;
        await tx.$queryRaw`SELECT id FROM server_timeline WHERE world_id = ${offer.players.world_id} FOR UPDATE`;
        const lockClubs = [offer.from_club_id, offer.to_club_id]
          .filter((id): id is bigint => id !== null && id !== undefined)
          .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        for (const cid of lockClubs) {
          await tx.$queryRaw`SELECT id FROM clubs WHERE id = ${cid} FOR UPDATE`;
        }
        await tx.$queryRaw`SELECT id FROM players WHERE id = ${offer.player_id} FOR UPDATE`;
      }

      const timeline = await tx.server_timeline.findUnique({
        where: { world_id: offer.players.world_id },
        include: { seasons: true },
      });
      if (!timeline || timeline.season_id !== initialTimeline.season_id) {
        throw new BadRequestException('Mùa giải vừa thay đổi. Không thể xử lý lời đề nghị cũ.');
      }
      if (timeline.seasons.status !== 'ACTIVE' || timeline.seasons.world_id !== offer.players.world_id) {
        throw new BadRequestException('Mùa giải hiện tại đã kết thúc');
      }
      if (!timeline.is_transfer_window_open || !timeline.seasons.is_transfer_window_open) {
        throw new BadRequestException('Thị trường chuyển nhượng đang đóng cửa');
      }

      const seasonId = timeline.season_id;
      const seasonNumber = Number(timeline.season_number || 1);
      const seasonDay = timeline.season_day || 1;
      const seasonDays = Number(timeline.total_season_days || 36);

      // Claim offer atomically to prevent concurrent double-accept race conditions
      if (typeof tx.transfer_offers?.updateMany === 'function') {
        const claimed = await tx.transfer_offers.updateMany({
          where: { id: offerId, status: 'PENDING' },
          data: { status: 'ACCEPTED' },
        });
        if (!claimed.count) {
          throw new BadRequestException('Lời đề nghị này đã được xử lý trước đó');
        }
      }

      const freshPlayer =
        typeof tx.players?.findUnique === 'function'
          ? await tx.players.findUnique({
              where: { id: offer.player_id },
              select: { id: true, current_club_id: true, age: true, first_name: true, last_name: true, photo_url: true },
            })
          : offer.players;
      if (!freshPlayer || freshPlayer.current_club_id !== offer.to_club_id) {
        throw new BadRequestException('Cầu thủ không còn thuộc CLB chủ quản để hoàn tất thương vụ');
      }

      // P0 guard: never allow a borrowing club to sell or sub-loan a player with an ACTIVE loan contract
      if (typeof tx.player_contracts?.findFirst === 'function') {
        const activeLoan = await tx.player_contracts.findFirst({
          where: { player_id: offer.player_id, status: 'ACTIVE', is_loan_contract: true },
          select: { id: true },
        });
        if (activeLoan) {
          throw new BadRequestException('Cầu thủ đang thi đấu theo diện cho mượn nên không thể chuyển nhượng từ CLB mượn');
        }
      }

      const buyerCapacity = await getClubSquadCapacity(tx, offer.from_club_id, offer.player_id);
      const isUnownedAiBuyer = buyerClub != null && (buyerClub as any).owner_user_id === null;
      const targetSquad = buyerCapacity
        ? (!isLoan && isUnownedAiBuyer && buyerCapacity.firstTeamCount < buyerCapacity.firstTeamLimit
            ? 'FIRST_TEAM'
            : resolveIncomingSquad(buyerCapacity, freshPlayer?.age ?? offer.players?.age, false))
        : 'FIRST_TEAM';
      if (!targetSquad) {
        throw new BadRequestException(
          incomingSquadBlockedError(buyerCapacity!, freshPlayer?.age ?? offer.players?.age, buyerClub?.name || undefined, 0, true),
        );
      }

      const buyerFin =
        typeof tx.financial_accounts?.findFirst === 'function'
          ? await tx.financial_accounts.findFirst({ where: { club_id: offer.from_club_id }, orderBy: { id: 'asc' } })
          : buyerClub?.financial_accounts?.[0];
      const sellerFin =
        typeof tx.financial_accounts?.findFirst === 'function' && offer.to_club_id
          ? await tx.financial_accounts.findFirst({ where: { club_id: offer.to_club_id }, orderBy: { id: 'asc' } })
          : sellerClub?.financial_accounts?.[0];

      if (!buyerFin || !sellerFin) {
        throw new BadRequestException('Tài khoản tài chính của một trong hai CLB không tồn tại');
      }

      // BƯỚC 1: Xử lý giao dịch tài chính an toàn chống âm tiền / double-spend
      if (amount > 0) {
        if (typeof tx.financial_accounts?.updateMany === 'function') {
          const debit = await tx.financial_accounts.updateMany({
            where: { id: buyerFin.id, balance_cash: { gte: amount } },
            data: { balance_cash: { decrement: amount } },
          });
          if (!debit.count) {
            throw new BadRequestException('CLB mua không còn đủ số dư ngân sách để hoàn tất thương vụ');
          }
        } else {
          if (Number(buyerFin.balance_cash) < amount) {
            throw new BadRequestException('CLB mua không còn đủ số dư ngân sách để hoàn tất thương vụ');
          }
          await tx.financial_accounts.update({
            where: { id: buyerFin.id },
            data: { balance_cash: { decrement: amount } },
          });
        }

        await tx.financial_accounts.update({
          where: { id: sellerFin.id },
          data: { balance_cash: { increment: amount } },
        });
      }

      // BƯỚC 2: Tạo bản ghi lịch sử chuyển nhượng chính thức (transfers)
      const transferRecord = await tx.transfers.create({
        data: {
          player_id: offer.player_id,
          from_club_id: offer.to_club_id,
          to_club_id: offer.from_club_id,
          transfer_type: offer.transfer_type || 'DOMESTIC',
          transfer_fee: amount,
          currency_type: 'CASH',
          transfer_date: new Date(),
          is_loan: isLoan,
          loan_end_date: isLoan ? offer.loan_end_date : null,
          season_id: seasonId,
          season_day: timeline?.season_day,
        },
      });

      // Ghi sổ nhật ký kế toán (financial_transactions)
      if (amount > 0) {
        // Log bên mua (EXPENSE)
        await tx.financial_transactions.create({
          data: {
            club_id: offer.from_club_id,
            financial_account_id: buyerFin.id,
            type: 'EXPENSE',
            category: 'TRANSFER_FEE',
            amount: amount,
            currency_type: 'CASH',
            reference_type: 'transfers',
            reference_id: transferRecord.id,
            description: `Chi phí chuyển nhượng mua cầu thủ ${playerName}`,
            season_id: seasonId,
            season_day: seasonDay,
            transaction_date: new Date(),
          },
        });

        // Log bên bán (INCOME)
        await tx.financial_transactions.create({
          data: {
            club_id: offer.to_club_id,
            financial_account_id: sellerFin.id,
            type: 'INCOME',
            category: 'TRANSFER_FEE',
            amount: amount,
            currency_type: 'CASH',
            reference_type: 'transfers',
            reference_id: transferRecord.id,
            description: `Thu về phí chuyển nhượng bán cầu thủ ${playerName}`,
            season_id: seasonId,
            season_day: seasonDay,
            transaction_date: new Date(),
          },
        });
      }

      // BƯỚC 3: Cập nhật CLB hiện tại của cầu thủ -> Xếp vào Đội Một / Đội Trẻ còn chỗ & gán số áo còn trống
      const assignedSquadNumber = await getNextAvailableSquadNumber(tx, offer.from_club_id, targetSquad, offer.player_id);
      await tx.players.update({
        where: { id: offer.player_id },
        data: { 
          current_club_id: offer.from_club_id,
          squad_type: targetSquad,
          squad_number: assignedSquadNumber,
        },
      });

      // BƯỚC 4: Gỡ cầu thủ khỏi danh sách rao bán / cho mượn
      await tx.player_status.upsert({
        where: { player_id: offer.player_id },
        update: {
          is_transfer_listed: false,
          is_loan_listed: false,
          asking_price: null,
        },
        create: {
          player_id: offer.player_id,
          is_transfer_listed: false,
          is_loan_listed: false,
        },
      });

      // BƯỚC 4.5: Nếu CLB bán là CLB AI đang rao bán cứu quỹ và quỹ đã bù đủ mức an toàn -> tự gỡ rao bán các cầu thủ còn lại
      if (
        !isLoan &&
        amount > 0 &&
        offer.to_club_id &&
        typeof tx.clubs?.findUnique === 'function' &&
        typeof tx.player_status?.updateMany === 'function'
      ) {
        const sellerClubMeta = await tx.clubs.findUnique({
          where: { id: offer.to_club_id },
          select: { owner_user_id: true, competitions: { select: { tier: true } } },
        });
        if (sellerClubMeta && sellerClubMeta.owner_user_id === null) {
          const preSaleBalance = Number(sellerFin?.balance_cash ?? 0);
          const sellerUpdatedBalance = preSaleBalance + amount;
          const minReserve = getAiTierConfig(sellerClubMeta.competitions?.tier).minCashReserve;
          // Chỉ gỡ rao bán cứu quỹ khi CLB thực sự chuyển từ khủng hoảng (< minReserve) sang an toàn (>= minReserve),
          // tránh xóa nhầm danh sách thanh lý cuối mùa của các CLB Elite AI vốn luôn có quỹ cao hơn minReserve.
          if (preSaleBalance < minReserve && sellerUpdatedBalance >= minReserve) {
            await tx.player_status.updateMany({
              where: {
                is_transfer_listed: true,
                players: { current_club_id: offer.to_club_id },
              },
              data: { is_transfer_listed: false, asking_price: null },
            });
          }
        }
      }

      // BƯỚC 5: Gỡ cầu thủ khỏi đội hình chiến thuật của CLB cũ (nếu có)
      const oldClubTactics = await tx.club_tactics.findMany({
        where: { club_id: offer.to_club_id },
        select: { id: true },
      });
      if (oldClubTactics.length > 0) {
        const tacticIds = oldClubTactics.map((t) => t.id);
        await tx.club_tactic_positions.updateMany({
          where: {
            tactic_id: { in: tacticIds },
            player_id: offer.player_id,
          },
          data: {
            player_id: null,
          },
        });
      }

      // BƯỚC 6: Xử lý Hợp đồng cầu thủ (player_contracts)
      const fallbackWage = offer.proposed_wage && Number(offer.proposed_wage) > 0
        ? Number(offer.proposed_wage)
        : ((await evaluatePlayerWageFromDb(tx, offer.player_id, { isFreeAgent: !offer.to_club_id }))?.recommendedWage ?? 1000);
      const proposedWage = Math.min(MAX_WAGE_AMOUNT, Math.max(1, fallbackWage));
      const contractYears = Math.min(5, Math.max(1, Number(offer.contract_years || 3)));

      const currentContractStartDate = timeline?.real_date
        ? new Date(timeline.real_date)
        : this.calculateGameDate(seasonNumber, seasonDay, seasonDays);

      if (isLoan) {
        // Hợp đồng cho mượn: tạo mới hợp đồng mượn với parent_club_id là CLB cũ
        await tx.player_contracts.create({
          data: {
            player_id: offer.player_id,
            club_id: offer.from_club_id,
            parent_club_id: offer.to_club_id,
            salary: proposedWage,
            salary_currency_id: currencyId,
            start_date: currentContractStartDate,
            end_date: this.calculateGameDate(seasonNumber, seasonDays, seasonDays),
            status: 'ACTIVE',
            is_loan_contract: true,
            start_season_id: BigInt(seasonNumber),
            start_season_day: seasonDay,
            end_season_id: BigInt(seasonNumber),
            end_season_day: seasonDays,
          },
        });
      } else {
        // Hợp đồng mua đứt: Đóng các hợp đồng cũ
        await tx.player_contracts.updateMany({
          where: {
            player_id: offer.player_id,
            status: 'ACTIVE',
          },
          data: {
            status: 'TERMINATED',
            end_date: currentContractStartDate,
          },
        });

        // Tạo hợp đồng mới với CLB mua
        const newContractEndSeason = seasonNumber + contractYears;
        await tx.player_contracts.create({
          data: {
            player_id: offer.player_id,
            club_id: offer.from_club_id,
            salary: proposedWage,
            salary_currency_id: currencyId,
            start_date: currentContractStartDate,
            end_date: this.calculateGameDate(newContractEndSeason, seasonDays, seasonDays),
            status: 'ACTIVE',
            is_loan_contract: false,
            start_season_id: BigInt(seasonNumber),
            start_season_day: seasonDay,
            end_season_id: BigInt(newContractEndSeason),
            end_season_day: seasonDays,
          },
        });
      }

      // BƯỚC 7: Cập nhật lịch sử CLB của cầu thủ (player_club_history)
      await tx.player_club_history.updateMany({
        where: {
          player_id: offer.player_id,
          club_id: offer.to_club_id,
          end_date: null,
        },
        data: {
          end_date: new Date(),
        },
      });

      await tx.player_club_history.create({
        data: {
          player_id: offer.player_id,
          club_id: offer.from_club_id,
          start_date: new Date(),
          transfer_id: transferRecord.id,
          appearances: 0,
          goals: 0,
          assists: 0,
        },
      });

      // BƯỚC 7.5: Tạo / Đảm bảo bản ghi player_statistics cho CLB mới trong mùa hiện tại
      const currentSeasonId = seasonId;
      const existingStat = await tx.player_statistics.findFirst({
        where: {
          player_id: offer.player_id,
          club_id: offer.from_club_id,
          season_id: currentSeasonId,
        },
      });

      if (!existingStat) {
        await tx.player_statistics.create({
          data: {
            player_id: offer.player_id,
            club_id: offer.from_club_id,
            season_id: currentSeasonId,
            appearances: 0,
            starts: 0,
            substitute_appearances: 0,
            minutes: 0,
            goals: 0,
            assists: 0,
            clean_sheets: 0,
            yellow_cards: 0,
            red_cards: 0,
            average_rating: 0.0,
            motm: 0,
          },
        });
      }

      // BƯỚC 7.6: Lưu tin tức CLB (club_news) cho cả 2 bên (CLB mua/mượn và CLB bán/cho mượn)
      const buyerClubName = buyerClub?.name || 'CLB';
      const sellerClubName = sellerClub?.name || 'CLB';
      const playerPhoto = offer.players?.photo_url || null;
      const formattedFee = amount > 0 ? `€${amount.toLocaleString()}` : 'miễn phí';

      if (isLoan) {
        // Tin tức cho CLB mượn (offer.from_club_id)
        await tx.club_news.create({
          data: {
            club_id: offer.from_club_id,
            season_id: currentSeasonId,
            news_type: 'TRANSFER',
            title: `Bản Hợp Đồng Mượn: Chào mừng ${playerName}!`,
            thumbnail_url: playerPhoto,
            content: `CLB ${buyerClubName} đã chính thức mượn thành công cầu thủ ${playerName} từ ${sellerClubName} đến hết mùa giải. Cầu thủ sẽ hội quân cùng ${targetSquad === 'FIRST_TEAM' ? 'Đội Một' : 'Đội Trẻ'} và sẵn sàng thi đấu.`,
            published_at: currentContractStartDate,
          },
        });

        // Tin tức cho CLB cho mượn (offer.to_club_id)
        await tx.club_news.create({
          data: {
            club_id: offer.to_club_id,
            season_id: currentSeasonId,
            news_type: 'TRANSFER',
            title: `Cho Mượn Cầu Thủ: ${playerName} gia nhập ${buyerClubName}`,
            thumbnail_url: playerPhoto,
            content: `Cầu thủ ${playerName} đã hoàn tất thủ tục chuyển sang thi đấu cho ${buyerClubName} theo dạng cho mượn đến hết mùa giải nhằm tích lũy thêm kinh nghiệm thi đấu.`,
            published_at: currentContractStartDate,
          },
        });
      } else {
        // Tin tức cho CLB mua (offer.from_club_id)
        await tx.club_news.create({
          data: {
            club_id: offer.from_club_id,
            season_id: currentSeasonId,
            news_type: 'TRANSFER',
            title: `Tân Binh Mới: ${buyerClubName} chiêu mộ thành công ${playerName}!`,
            thumbnail_url: playerPhoto,
            content: `CLB ${buyerClubName} vui mừng thông báo đã hoàn tất thương vụ chuyển nhượng chiêu mộ ${playerName} từ ${sellerClubName} với mức phí ${formattedFee}. Hợp đồng có thời hạn ${contractYears} mùa giải.`,
            published_at: currentContractStartDate,
          },
        });

        // Tin tức cho CLB bán (offer.to_club_id)
        await tx.club_news.create({
          data: {
            club_id: offer.to_club_id,
            season_id: currentSeasonId,
            news_type: 'TRANSFER',
            title: `Thông Báo Chuyển Nhượng: Chia tay ${playerName}`,
            thumbnail_url: playerPhoto,
            content: `CLB ${sellerClubName} gửi lời cảm ơn và lời chúc may mắn nhất đến ${playerName} sau khi cầu thủ chính thức cập bến ${buyerClubName} với mức phí chuyển nhượng ${formattedFee}.`,
            published_at: currentContractStartDate,
          },
        });
      }

      // BƯỚC 8: Đảm bảo trạng thái đề nghị này là ACCEPTED (cho mock không hỗ trợ updateMany)
      if (typeof tx.transfer_offers?.updateMany !== 'function') {
        await tx.transfer_offers.update({
          where: { id: offerId },
          data: { status: 'ACCEPTED' },
        });
      }

      // BƯỚC 9: Tự động chuyển trạng thái REJECTED cho tất cả các lời đề nghị PENDING khác của cầu thủ này
      await tx.transfer_offers.updateMany({
        where: {
          player_id: offer.player_id,
          status: 'PENDING',
          id: { not: offerId },
        },
        data: { status: 'REJECTED' },
      });
    });

    if (!isLoan && this.playerValuationService) {
      try {
        await this.playerValuationService.revaluePlayer(offer.player_id, { mode: 'EVENT' });
      } catch (err) {
        this.logger.warn(`[acceptTransferOffer] Không thể định giá lại cầu thủ #${offer.player_id} sau chuyển nhượng:`, err);
      }
    }

    return {
      message: isLoan
        ? `Đã chấp thuận cho mượn cầu thủ ${playerName} thành công!`
        : `Thương vụ chuyển nhượng mua đứt cầu thủ ${playerName} đã hoàn tất thành công!`,
    };
  }

  async getStaffMarket(
    pageOrParams: number | any = 1,
    limitParam: number = 20,
    roleParam?: string,
    searchParam?: string,
  ) {
    let params: any = {};
    if (typeof pageOrParams === 'object' && pageOrParams !== null) {
      params = pageOrParams;
    } else {
      params = {
        page: Number(pageOrParams) || 1,
        limit: limitParam,
        role: roleParam,
        search: searchParam,
      };
    }

    const p = Math.max(1, Math.trunc(Number(params.page) || 1));
    const l = Math.min(100, Math.max(1, Math.trunc(Number(params.limit) || 20)));
    const skip = (p - 1) * l;

    let worldIdFilter: bigint | undefined = params.worldId ? BigInt(params.worldId) : undefined;
    if (!worldIdFilter && params.viewerClubId && typeof this.prisma.clubs?.findUnique === 'function') {
      const viewerClub = await this.prisma.clubs.findUnique({
        where: { id: BigInt(params.viewerClubId) },
        select: { world_id: true },
      });
      if (viewerClub?.world_id) worldIdFilter = viewerClub.world_id;
    }

    // Chỉ lấy staff đang tự do không có câu lạc bộ (không có hợp đồng ACTIVE và chưa giải nghệ)
    const where: any = {
      ...(worldIdFilter ? { world_id: worldIdFilter } : {}),
      is_retired: false,
      AND: [
        { age: { lte: MAX_MARKET_STAFF_AGE } },
        { staff_contracts: { none: { status: { in: ['ACTIVE', 'RETIRED'] } } } },
      ],
    };

    if (params.role && params.role !== 'ALL') {
      const r = String(params.role).toUpperCase();
      if (['COACH', 'SCOUT', 'PHYSIO', 'DIRECTOR'].includes(r)) {
        where.staff_type = r;
      } else if (['HEAD_COACH', 'ASSISTANT_COACH', 'HEAD_COACH_YOUTH', 'ASSISTANT_COACH_YOUTH', 'FITNESS_COACH', 'GOALKEEPING_COACH'].includes(r)) {
        where.staff_type = 'COACH';
      } else if (r.includes('SCOUT')) {
        where.staff_type = r.includes('DIRECTOR') ? 'DIRECTOR' : 'SCOUT';
      } else if (r.includes('PHYSIO')) {
        where.staff_type = r.includes('DIRECTOR') ? 'DIRECTOR' : 'PHYSIO';
      } else if (r.includes('DIRECTOR')) {
        where.staff_type = 'DIRECTOR';
      }
    }

    if (params.license && params.license !== 'ALL') {
      where.coaching_license = params.license;
    }

    if (params.tacticalStyle && params.tacticalStyle !== 'ALL') {
      where.tactical_style = params.tacticalStyle;
    }

    if (params.formationId && String(params.formationId).trim()) {
      try {
        where.preferred_formation_id = BigInt(params.formationId);
      } catch (e) {}
    }

    if (params.nationalityId && String(params.nationalityId).trim()) {
      try {
        where.nationality_id = BigInt(params.nationalityId);
      } catch (e) {}
    }

    const hasMinAge = params.minAge != null && !isNaN(Number(params.minAge));
    const hasMaxAge = params.maxAge != null && !isNaN(Number(params.maxAge));
    if (hasMinAge || hasMaxAge) {
      where.age = {
        ...(hasMinAge ? { gte: Number(params.minAge) } : {}),
        ...(hasMaxAge ? { lte: Number(params.maxAge) } : {}),
      };
    }

    const hasMinOvr = params.minOvr != null && !isNaN(Number(params.minOvr));
    const hasMaxOvr = params.maxOvr != null && !isNaN(Number(params.maxOvr));
    if (hasMinOvr || hasMaxOvr) {
      where.ovr = {
        ...(hasMinOvr ? { gte: Number(params.minOvr) } : {}),
        ...(hasMaxOvr ? { lte: Number(params.maxOvr) } : {}),
      };
    }

    if (params.attributes) {
      try {
        const parsed = typeof params.attributes === 'string' ? JSON.parse(params.attributes) : params.attributes;
        if (parsed && typeof parsed === 'object') {
          const sAttrWhere: Record<string, any> = {};
          for (const [key, minVal] of Object.entries(parsed)) {
            const val = Number(minVal);
            const col = STAFF_ATTR_COL_MAP[String(key).toLowerCase()];
            if (col && !isNaN(val) && val > 0) {
              sAttrWhere[col] = { gte: val };
            }
          }
          if (Object.keys(sAttrWhere).length > 0) {
            where.staff_attributes = {
              ...(where.staff_attributes || {}),
              ...sAttrWhere,
            };
          }
        }
      } catch (e) {
        this.logger.warn(`Lỗi phân giải staff attributes filter: ${(e as Error)?.message || e}`);
      }
    }

    if (params.search && String(params.search).trim()) {
      const s = String(params.search).trim();
      where.AND = [
        ...(where.AND || []),
        {
          OR: [
            { name: { contains: s } },
            { countries: { name: { contains: s } } },
          ],
        },
      ];
    }

    const [total, list] = await Promise.all([
      this.prisma.staff.count({ where }),
      this.prisma.staff.findMany({
        where,
        skip,
        take: l,
        include: {
          countries: { select: { name: true, code: true, flag_url: true } },
          preferred_formation: { select: { id: true, name: true, code: true } },
          staff_attributes: true,
        },
        orderBy: { reputation: 'desc' },
      }),
    ]);

    return {
      total,
      page: p,
      limit: l,
      totalPages: Math.ceil(total / l),
      items: list.map((s) => {
        const estimatedWage = Math.round((s.reputation || 5000) * 1.8);
        let staffAttrsObj: any = null;
        if (s.staff_attributes) {
          const { staff_id, ...rest } = s.staff_attributes;
          staffAttrsObj = rest;
        }

        return {
          id: s.id.toString(),
          name: s.name || 'Staff',
          staffType: s.staff_type,
          coachingLicense: s.coaching_license,
          tacticalStyle: s.tactical_style,
          reputation: s.reputation,
          ovr: s.ovr || 60,
          overall_rating: s.ovr || 60,
          age: s.age || 40,
          birth_season_day: s.birth_season_day || 1,
          nationality: s.countries?.name || 'International',
          countryCode: s.countries?.code || 'INT',
          preferredFormation: s.preferred_formation ? {
            id: s.preferred_formation.id.toString(),
            name: s.preferred_formation.name,
            code: s.preferred_formation.code,
          } : null,
          currentClub: null, // Hoàn toàn là Free Agent
          wage: estimatedWage,
          signingFee: Math.round(estimatedWage * 12),
          photoUrl: s.photo_url || '/assets/staff/default.png',
          attributes: staffAttrsObj,
          staff_attributes: staffAttrsObj,
        };
      }),
    };
  }

  async hireStaff(clubId: bigint, staffId: bigint) {
    const [staff, club] = await Promise.all([
      this.prisma.staff.findUnique({
        where: { id: staffId },
        include: {
          staff_contracts: {
            where: { status: { in: ['ACTIVE', 'RETIRED'] } },
            select: { id: true, club_id: true, status: true },
          },
        },
      }),
      this.prisma.clubs.findUnique({
        where: { id: clubId },
        select: { id: true, world_id: true },
      }),
    ]);
    if (!staff) {
      throw new NotFoundException('Không tìm thấy thông tin nhân viên');
    }
    if (!club) {
      throw new NotFoundException('Không tìm thấy CLB');
    }
    if (club.world_id !== staff.world_id) {
      throw new BadRequestException('CLB và nhân sự phải thuộc cùng thế giới');
    }
    const isRetired =
      Boolean((staff as any).is_retired) ||
      (typeof staff.age === 'number' && staff.age > MAX_MARKET_STAFF_AGE) ||
      staff.staff_contracts.some((c) => c.status === 'RETIRED');
    if (isRetired) {
      throw new BadRequestException({
        code: 'STAFF_RETIRED',
        message: 'Nhân sự này đã giải nghệ và không thể tuyển dụng.',
      });
    }
    const activeElsewhere = staff.staff_contracts.find((c) => c.status === 'ACTIVE' && c.club_id !== clubId);
    if (activeElsewhere) {
      throw new BadRequestException('Nhân sự đang thuộc biên chế CLB khác; vui lòng gửi lời đề nghị kèm phí bồi thường');
    }

    const timeline = await this.prisma.server_timeline.findUnique({ where: { world_id: staff.world_id } });
    const currentSeason = Number(timeline?.season_number || 1);
    const currentDay = timeline?.season_day || 1;
    const seasonDays = Number(timeline?.total_season_days || 36);
    const startDate = timeline?.real_date
      ? new Date(timeline.real_date)
      : this.calculateGameDate(currentSeason, currentDay, seasonDays);
    const endSeason = currentSeason + 2;
    const endDate = this.calculateGameDate(endSeason, seasonDays, seasonDays);

    const role = defaultStaffRoles[staff.staff_type];
    const valuation = await evaluateStaffWageFromDb(this.prisma, staffId, {
      roleOffered: role,
      isFreeAgent: true,
      isRenewal: false,
    });
    const weeklyWage = valuation?.recommendedWage ?? Math.round((staff.reputation || 5000) * 1.8);
    const defaultCurrency =
      (await this.prisma.currencies.findFirst({ where: { is_active: true, code: 'CASH' } })) ||
      (await this.prisma.currencies.findFirst({ where: { is_active: true } })) ||
      (await this.prisma.currencies.findFirst());
    const currencyId = defaultCurrency ? defaultCurrency.id : 1n;

    const newContract = await this.prisma.$transaction(async tx => {
      if (typeof tx.$queryRaw === 'function') {
        await tx.$queryRaw`SELECT id FROM staff WHERE id = ${staffId} FOR UPDATE`;
        await tx.$queryRaw`SELECT id FROM clubs WHERE id = ${clubId} FOR UPDATE`;
      }
      const existingContract = await tx.staff_contracts.findFirst({
        where: { staff_id: staffId, club_id: clubId, status: 'ACTIVE' },
        select: { id: true, staff_id: true, club_id: true, role: true, squad_type: true, salary: true, status: true },
      });
      if (existingContract) return existingContract;

      const employedElsewhere = await tx.staff_contracts.findFirst({
        where: { staff_id: staffId, status: 'ACTIVE', club_id: { not: clubId } },
        select: { id: true },
      });
      if (employedElsewhere) {
        throw new BadRequestException('Nhân sự đã ký hợp đồng với một CLB khác');
      }

      if (isSingleSeatStaffRole(role)) {
        await tx.staff_contracts.updateMany({
          where: { status: 'ACTIVE', club_id: clubId, role, squad_type: 'FIRST_TEAM' },
          data: {
            status: 'TERMINATED',
            end_date: startDate,
            departure_season_number: timeline?.season_number,
            departure_season_day: timeline?.season_day,
          },
        });
      }

      await tx.staff_offers.updateMany({
        where: { staff_id: staffId, status: 'PENDING' },
        data: { status: 'CANCELLED', updated_at: new Date() },
      });

      return tx.staff_contracts.create({
        data: {
          staff_id: staffId,
          club_id: clubId,
          role,
          squad_type: 'FIRST_TEAM',
          start_season_id: BigInt(currentSeason),
          start_season_day: currentDay,
          end_season_id: BigInt(endSeason),
          end_season_day: seasonDays,
          start_date: startDate,
          end_date: endDate,
          salary: weeklyWage,
          salary_currency_id: currencyId,
          status: 'ACTIVE',
        },
        select: { id: true, staff_id: true, club_id: true, role: true, squad_type: true, salary: true, status: true },
      });
    }, { isolationLevel: 'Serializable' });

    return {
      message: `Ký hợp đồng thành công với ${staff.name} (${staff.staff_type})!`,
      contract: {
        id: newContract.id.toString(),
        staff_id: newContract.staff_id.toString(),
        club_id: newContract.club_id.toString(),
        role: newContract.role,
        squad_type: newContract.squad_type,
        salary: Number(newContract.salary),
        status: newContract.status,
      },
    };
  }

  async getStaffDetail(staffId: bigint, clubId?: bigint, worldId = 1n, isAdmin = false) {
    const staff = await this.prisma.staff.findUnique({
      where: { id: staffId },
      include: {
        countries: { select: { id: true, name: true, code: true, flag_url: true } },
        preferred_formation: { select: { id: true, name: true, code: true } },
        secondary_formation: { select: { id: true, name: true, code: true } },
        staff_contracts: {
          include: {
            clubs: {
              select: { id: true, name: true, logo_url: true },
            },
          },
          orderBy: [{ start_date: 'desc' }, { id: 'desc' }],
        },
      },
    });

    if (!staff) {
      throw new NotFoundException('Không tìm thấy thông tin nhân viên');
    }
    if (staff.world_id !== worldId) {
      throw new NotFoundException('Không tìm thấy thông tin nhân viên trong thế giới này');
    }

    const roleType = this.mapStaffTypeToRoleAttributeType(staff.staff_type);

    const [staffAttrs, roleAttributes, staffAttrTypes] = await Promise.all([
      this.prisma.staff_attributes.findUnique({
        where: { staff_id: staffId },
      }),
      this.prisma.staff_role_attributes.findMany({
        where: { staff_type: roleType },
      }),
      this.prisma.staff_attribute_types.findMany({
        orderBy: { id: 'asc' },
      }),
    ]);

    const roleAttrMap = new Map<string, { multiplier: number; is_key: boolean }>();
    roleAttributes.forEach((ra) => {
      roleAttrMap.set(ra.attribute_type_id.toString(), {
        multiplier: Number(ra.multiplier),
        is_key: Boolean(ra.is_key),
      });
    });

    const sAttrs = (staffAttrs as any) || {};
    const attributes = staffAttrTypes.map((type) => {
      const colName = type.code.toLowerCase();
      const val = sAttrs[colName] ?? 50;
      const roleConfig = roleAttrMap.get(type.id.toString());
      return {
        id: type.id.toString(),
        code: type.code,
        name: type.name,
        category: type.category || 'COACHING',
        description: type.description || '',
        value: val,
        is_key: roleConfig?.is_key ?? false,
        multiplier: roleConfig?.multiplier ?? 1.0,
      };
    });

    const groupedAttributes = {
      coaching: attributes.filter((a) => a.category === 'COACHING'),
      mental: attributes.filter((a) => a.category === 'MENTAL'),
      scouting: attributes.filter((a) => a.category === 'SCOUTING'),
      medical: attributes.filter((a) => a.category === 'MEDICAL'),
    };

    const timeline = await this.prisma.server_timeline.findUnique({ where: { world_id: staff.world_id } });
    const currentSeasonNumber = timeline?.season_number || 1;

    const currentContract = staff.staff_contracts
      .filter((c) => c.status === 'ACTIVE')
      .sort((a, b) => Number(b.id - a.id))[0] || null;
    const canViewContractDetails = Boolean(isAdmin || (clubId && currentContract?.club_id === clubId));
    const contractEndSeason = currentContract?.end_season_id ? Number(currentContract.end_season_id) : currentSeasonNumber;
    const remainingSeasons = currentContract ? Math.max(0, contractEndSeason - currentSeasonNumber) : 0;

    const contractHistory = staff.staff_contracts.map((c) => ({
      id: c.id.toString(),
      club: c.clubs
        ? {
            id: c.clubs.id.toString(),
            name: c.clubs.name,
            logo_url: c.clubs.logo_url,
          }
        : null,
      role: (c as any).role || staff.staff_type,
      squadType: c.squad_type,
      salary: Number(c.salary),
      startDate: c.start_date,
      endDate: c.end_date,
      status: c.status,
    }));

    let existingOffer: any = null;
    if (clubId) {
      existingOffer = await this.prisma.staff_offers.findFirst({
        where: {
          staff_id: staffId,
          club_id: clubId,
          status: 'PENDING',
        },
      });
    }

    const isOwnStaff = Boolean(clubId && currentContract && currentContract.club_id === clubId);
    const staffValuation = await evaluateStaffWageFromDb(this.prisma, staffId, {
      roleOffered: existingOffer?.role_offered || currentContract?.role || staff.staff_type,
      isFreeAgent: !currentContract,
      isRenewal: isOwnStaff,
      currentContractSalary: currentContract ? Number(currentContract.salary) : null,
    });
    const estimatedWage = staffValuation?.recommendedWage ?? Math.round((staff.reputation || 5000) * 1.8);
    const minAcceptableWage = staffValuation?.minAcceptableWage ?? Math.round(estimatedWage * 0.8);
    const roleWages = staffValuation ? buildStaffRoleWages(staffValuation.baseInput) : null;

    return {
      id: staff.id.toString(),
      name: staff.name || 'Staff',
      staffType: staff.staff_type,
      coachingLicense: staff.coaching_license,
      tacticalStyle: staff.tactical_style,
      reputation: staff.reputation,
      ovr: staff.ovr || 60,
      overall_rating: staff.ovr || 60,
      age: staff.age || 40,
      birth_season_day: staff.birth_season_day || 1,
      potential: (staff as any).potential ?? Math.round(40 + ((staff.reputation || 3000) / 10000) * 45),
      photoUrl: staff.photo_url,
      nationality: staff.countries
        ? {
            id: staff.countries.id.toString(),
            name: staff.countries.name,
            code: staff.countries.code,
            flag_url: staff.countries.flag_url,
          }
        : null,
      preferredFormation: staff.preferred_formation
        ? {
            id: staff.preferred_formation.id.toString(),
            name: staff.preferred_formation.name,
            code: staff.preferred_formation.code,
          }
        : null,
      secondaryFormation: staff.secondary_formation
        ? {
            id: staff.secondary_formation.id.toString(),
            name: staff.secondary_formation.name,
            code: staff.secondary_formation.code,
          }
        : null,
      estimatedWage,
      minAcceptableWage,
      wageValuation: staffValuation
        ? {
            recommendedWage: staffValuation.recommendedWage,
            minAcceptableWage: staffValuation.minAcceptableWage,
            breakdown: staffValuation.breakdown,
          }
        : null,
      roleWages,
      attributes,
      groupedAttributes,
      currentContract: currentContract
        ? {
            club: currentContract.clubs
              ? {
                  id: currentContract.clubs.id.toString(),
                  name: currentContract.clubs.name,
                  logo_url: currentContract.clubs.logo_url,
                }
              : null,
            role: currentContract.role || staff.staff_type,
            squad_type: currentContract.squad_type || 'FIRST_TEAM',
            status: currentContract.status,
            ...(canViewContractDetails ? {
              id: currentContract.id.toString(),
              salary: Number(currentContract.salary),
              weekly_wage: Number(currentContract.salary),
              startDate: currentContract.start_date,
              endDate: currentContract.end_date,
              start_season_id: Number(currentContract.start_season_id || 1),
              start_season_day: currentContract.start_season_day || 1,
              end_season_id: contractEndSeason,
              end_season_day: currentContract.end_season_day || 36,
              current_season: currentSeasonNumber,
              remaining_seasons: remainingSeasons,
            } : {}),
          }
        : null,
      contractHistory: canViewContractDetails ? contractHistory : [],
      existingOffer: existingOffer
        ? {
            id: existingOffer.id.toString(),
            role_offered: existingOffer.role_offered,
            proposed_wage: Number(existingOffer.proposed_wage),
            contract_years: existingOffer.contract_years,
            signing_bonus: Number(existingOffer.signing_bonus),
            compensation_fee: Number(existingOffer.compensation_fee || 0),
            status: existingOffer.status,
            createdAt: existingOffer.created_at,
          }
        : null,
    };
  }

  async makeStaffOffer(data: {
    staff_id: string;
    club_id: string;
    role_offered?: string;
    proposed_wage?: number;
    contract_years?: number;
    signing_bonus?: number;
    compensation_fee?: number;
  }) {
    const staffId = parsePositiveBigInt(data.staff_id, 'ID nhân sự');
    const clubId = parsePositiveBigInt(data.club_id, 'ID CLB');

    const staff = await this.prisma.staff.findUnique({
      where: { id: staffId },
      include: {
        staff_contracts: {
          where: { status: 'ACTIVE' },
        },
      },
    });

    if (!staff) {
      throw new NotFoundException('Không tìm thấy thông tin nhân viên');
    }

    const staffRetiredFlag = Boolean((staff as any).is_retired);
    const staffRetiredByAge = typeof (staff as any).age === 'number' && Number((staff as any).age) > MAX_MARKET_STAFF_AGE;
    const retiredStaffContract =
      !staffRetiredFlag && !staffRetiredByAge && typeof this.prisma.staff_contracts?.findFirst === 'function'
        ? await this.prisma.staff_contracts.findFirst({ where: { staff_id: staffId, status: 'RETIRED' } })
        : null;
    if (staffRetiredFlag || staffRetiredByAge || (retiredStaffContract && (retiredStaffContract as any).status === 'RETIRED')) {
      throw new BadRequestException({
        code: 'STAFF_RETIRED',
        message: 'Nhân sự này đã giải nghệ và không thể tuyển dụng.',
      });
    }

    const currentClubId = staff.staff_contracts[0]?.club_id || null;
    const club = await this.prisma.clubs.findUnique({ where: { id: clubId }, select: { world_id: true } });
    if (!club || club.world_id !== staff.world_id) {
      throw new BadRequestException('CLB và nhân sự phải thuộc cùng thế giới');
    }
    const timeline = await this.prisma.server_timeline.findUnique({ where: { world_id: staff.world_id } });
    if (currentClubId && currentClubId === clubId) {
      throw new BadRequestException('Nhân sự này đã và đang làm việc tại CLB của bạn!');
    }

    const requestedRole = data.role_offered?.trim() || staff.staff_type;
    let roleOffered: staff_contracts_role;
    // Older clients can submit a staff category as the contract role.
    if (requestedRole === 'COACH' || requestedRole === 'DIRECTOR') {
      roleOffered = defaultStaffRoles[requestedRole];
    } else if (staffContractRoles.has(requestedRole)) {
      roleOffered = requestedRole as staff_contracts_role;
    } else {
      throw new BadRequestException('Vai trò trong hợp đồng tuyển mộ không hợp lệ.');
    }

    const staffWage = await evaluateStaffWageFromDb(this.prisma, staffId, {
      roleOffered,
      isFreeAgent: !currentClubId,
      isRenewal: false,
    });
    const proposedWage =
      data.proposed_wage != null && Number(data.proposed_wage) > 0
        ? Number(data.proposed_wage)
        : (staffWage?.recommendedWage ?? Math.round((staff.reputation || 5000) * 1.8));
    const contractYears = Math.min(5, Math.max(1, Math.trunc(Number(data.contract_years) || 2)));
    const signingBonus = Math.max(0, Number(data.signing_bonus) || 0);
    const compensationFee = currentClubId ? Math.max(0, Number(data.compensation_fee) || 0) : 0;
    if (!Number.isFinite(proposedWage) || proposedWage <= 0 || proposedWage > MAX_WAGE_AMOUNT) {
      throw new BadRequestException('Mức lương đề nghị không hợp lệ');
    }
    if (!Number.isFinite(signingBonus) || signingBonus > MAX_TRANSFER_FEE_AMOUNT) {
      throw new BadRequestException('Phí lót tay không hợp lệ');
    }
    if (!Number.isFinite(compensationFee) || compensationFee > MAX_TRANSFER_FEE_AMOUNT) {
      throw new BadRequestException('Phí bồi thường không hợp lệ');
    }
    if (staffWage && proposedWage < staffWage.minAcceptableWage) {
      throw new BadRequestException({
        code: 'STAFF_WAGE_TOO_LOW',
        message: `Mức lương đề xuất (€${proposedWage.toLocaleString()}/tuần) thấp hơn mức tối thiểu nhân sự yêu cầu (€${staffWage.minAcceptableWage.toLocaleString()}/tuần, đề xuất €${staffWage.recommendedWage.toLocaleString()}/tuần).`,
        params: {
          proposed: proposedWage,
          minWage: staffWage.minAcceptableWage,
          recommendedWage: staffWage.recommendedWage,
          role: roleOffered,
        },
      });
    }

    const totalUpfrontCost = compensationFee + signingBonus;
    if (totalUpfrontCost > 0 && typeof this.prisma.financial_accounts?.findFirst === 'function') {
      const buyerAccount = await this.prisma.financial_accounts.findFirst({ where: { club_id: clubId } });
      const balanceCash = buyerAccount ? Number(buyerAccount.balance_cash) : 0;
      if (!buyerAccount || balanceCash < totalUpfrontCost) {
        throw new BadRequestException({
          code: 'STAFF_INSUFFICIENT_BUDGET',
          message: `Ngân sách tiền mặt của CLB không đủ (cần €${totalUpfrontCost.toLocaleString()}, hiện có €${balanceCash.toLocaleString()}).`,
          params: { required: totalUpfrontCost, balance: balanceCash, otherClub: 0 },
        });
      }
    }

    const existing = await this.prisma.staff_offers.findFirst({
      where: {
        staff_id: staffId,
        club_id: clubId,
        status: 'PENDING',
      },
    });

    // A pending offer reserves a single-seat head/director role so two managers
    // cannot simultaneously negotiate for the same slot.
    if (isSingleSeatStaffRole(roleOffered)) {
      const occupied = await this.prisma.staff_contracts.findFirst({
        where: { club_id: clubId, role: roleOffered, status: 'ACTIVE', staff_id: { not: staffId } },
        select: { id: true },
      });
      if (occupied) {
        throw new BadRequestException({ code: 'STAFF_ROLE_SLOT_OCCUPIED' });
      }

      const reserved = await this.prisma.staff_offers.findFirst({
        where: {
          club_id: clubId,
          role_offered: roleOffered,
          status: 'PENDING',
          staff_id: { not: staffId },
        },
        select: { id: true },
      });
      if (reserved) {
        throw new BadRequestException({ code: 'STAFF_ROLE_SLOT_RESERVED' });
      }
    }

    if (existing) {
      const updated = await this.prisma.staff_offers.update({
        where: { id: existing.id },
        data: {
          current_club_id: currentClubId,
          role_offered: roleOffered,
          proposed_wage: proposedWage,
          contract_years: contractYears,
          signing_bonus: signingBonus,
          compensation_fee: compensationFee,
          updated_at: new Date(),
        },
      });
      return {
        message: 'Đã cập nhật lại lời đề nghị tuyển mộ nhân sự!',
        offer: {
          id: updated.id.toString(),
          role_offered: updated.role_offered,
          proposed_wage: Number(updated.proposed_wage),
          contract_years: updated.contract_years,
          signing_bonus: Number(updated.signing_bonus),
          compensation_fee: Number(updated.compensation_fee || 0),
          status: updated.status,
        },
      };
    }

    const offer = await this.prisma.staff_offers.create({
      data: {
        staff_id: staffId,
        club_id: clubId,
        current_club_id: currentClubId,
        role_offered: roleOffered,
        proposed_wage: proposedWage,
        contract_years: contractYears,
        signing_bonus: signingBonus,
        compensation_fee: compensationFee,
        status: 'PENDING',
        season_number: timeline?.season_number,
        season_day: timeline?.season_day,
      },
    });

    return {
      message: 'Đã gửi lời đề nghị tuyển mộ nhân sự thành công!',
      offer: {
        id: offer.id.toString(),
        role_offered: offer.role_offered,
        proposed_wage: Number(offer.proposed_wage),
        contract_years: offer.contract_years,
        signing_bonus: Number(offer.signing_bonus),
        compensation_fee: Number(offer.compensation_fee || 0),
        status: offer.status,
      },
    };
  }

  async respondStaffOffer(offerId: bigint, sellerClubId: bigint, response: 'ACCEPTED' | 'REJECTED') {
    const offer = await this.prisma.staff_offers.findUnique({
      where: { id: offerId },
      include: {
        staff: true,
        clubs_staff_offers_club_idToclubs: { include: { financial_accounts: true } },
        clubs_staff_offers_current_club_idToclubs: { include: { financial_accounts: true } },
      },
    });

    if (!offer) {
      throw new NotFoundException('Không tìm thấy lời đề nghị tuyển mộ nhân sự');
    }

    if (!offer.current_club_id || offer.current_club_id !== sellerClubId) {
      throw new BadRequestException('Bạn không có quyền quyết định lời đề nghị nhân sự này');
    }

    if (offer.status !== 'PENDING') {
      throw new BadRequestException('Lời đề nghị này đã được xử lý trước đó');
    }

    if (response === 'REJECTED') {
      const rejected = await this.prisma.staff_offers.updateMany({
        where: { id: offerId, current_club_id: sellerClubId, status: 'PENDING' },
        data: { status: 'REJECTED', updated_at: new Date() },
      });
      if (!rejected.count) throw new BadRequestException('Lời đề nghị này đã được xử lý trước đó');
      return { message: 'Đã từ chối lời đề nghị chuyển nhượng nhân sự' };
    }

    if (Boolean((offer.staff as any)?.is_retired)) {
      throw new BadRequestException({
        code: 'STAFF_RETIRED',
        message: 'Nhân sự này đã giải nghệ và không thể tuyển dụng.',
      });
    }

    const buyerClubId = offer.club_id;
    const buyerClub = offer.clubs_staff_offers_club_idToclubs;
    const sellerClub = offer.clubs_staff_offers_current_club_idToclubs;
    const timeline = await this.prisma.server_timeline.findUnique({ where: { world_id: offer.staff.world_id } });
    if (!timeline) throw new BadRequestException('Thế giới chưa có mùa giải đang hoạt động');
    const seasonId = timeline.season_id;
    const seasonNumber = Number(timeline?.season_number || 1);
    const seasonDay = timeline?.season_day || 1;
    const seasonDays = Math.max(1, Number(timeline.total_season_days) || 36);
    const gameDate = timeline?.real_date
      ? new Date(timeline.real_date)
      : this.calculateGameDate(seasonNumber, seasonDay, seasonDays);

    const defaultCurrency =
      (await this.prisma.currencies.findFirst({ where: { is_active: true, code: 'CASH' } })) ||
      (await this.prisma.currencies.findFirst({ where: { is_active: true } })) ||
      (await this.prisma.currencies.findFirst());
    const currencyId = defaultCurrency ? defaultCurrency.id : 1n;

    const compensationFee = Math.max(0, Number(offer.compensation_fee || 0));
    const signingBonus = Math.max(0, Number(offer.signing_bonus || 0));
    const totalBuyerCost = compensationFee + signingBonus;
    const staffName = offer.staff?.name || 'Nhân sự';

    await this.prisma.$transaction(async (tx) => {
      if (typeof tx.$queryRaw === 'function') {
        await tx.$queryRaw`SELECT id FROM staff WHERE id = ${offer.staff_id} FOR UPDATE`;
        const lockClubs = [buyerClubId, sellerClubId].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        for (const cid of lockClubs) {
          await tx.$queryRaw`SELECT id FROM clubs WHERE id = ${cid} FOR UPDATE`;
        }
      }

      const freshOffer = await tx.staff_offers.findUnique({ where: { id: offerId } });
      if (!freshOffer || freshOffer.status !== 'PENDING') {
        throw new BadRequestException('Lời đề nghị này đã được xử lý trước đó');
      }

      const activeContract = await tx.staff_contracts.findFirst({
        where: { staff_id: offer.staff_id, club_id: sellerClubId, status: 'ACTIVE' },
        orderBy: { id: 'desc' },
      });
      if (!activeContract) {
        throw new BadRequestException({
          code: 'STAFF_NOT_AT_CLUB',
          message: 'Nhân sự này không còn hợp đồng hiệu lực tại CLB của bạn.',
          params: {},
        });
      }

      if (isSingleSeatStaffRole(offer.role_offered)) {
        const occupied = await tx.staff_contracts.findFirst({
          where: {
            club_id: buyerClubId,
            role: offer.role_offered,
            status: 'ACTIVE',
            staff_id: { not: offer.staff_id },
          },
          select: { id: true },
        });
        if (occupied) {
          throw new BadRequestException({
            code: 'STAFF_ROLE_SLOT_OCCUPIED',
            message: 'CLB mua đã có nhân sự đảm nhiệm vai trò này.',
            params: { club: buyerClub?.name || '', otherClub: 1 },
          });
        }
      }

      const buyerFin = await tx.financial_accounts.findFirst({ where: { club_id: buyerClubId } });
      const sellerFin = await tx.financial_accounts.findFirst({ where: { club_id: sellerClubId } });
      if ((totalBuyerCost > 0 && !buyerFin) || (compensationFee > 0 && !sellerFin)) {
        throw new BadRequestException('Tài khoản tài chính của một trong hai CLB không tồn tại');
      }

      if (totalBuyerCost > 0) {
        const debit = await tx.financial_accounts.updateMany({
          where: { id: buyerFin!.id, balance_cash: { gte: totalBuyerCost } },
          data: { balance_cash: { decrement: totalBuyerCost } },
        });
        if (!debit.count) {
          const currentBalance = Number(buyerFin!.balance_cash);
          throw new BadRequestException({
            code: 'STAFF_INSUFFICIENT_BUDGET',
            message: `${buyerClub?.name || 'CLB mua'} không còn đủ ngân sách tiền mặt để hoàn tất thương vụ (cần €${totalBuyerCost.toLocaleString()}, hiện có €${currentBalance.toLocaleString()}).`,
            params: {
              required: totalBuyerCost,
              balance: currentBalance,
              club: buyerClub?.name || '',
              otherClub: 1,
            },
          });
        }
      }

      if (compensationFee > 0) {
        await tx.financial_accounts.update({
          where: { id: sellerFin!.id },
          data: { balance_cash: { increment: compensationFee } },
        });

        await tx.financial_transactions.create({
          data: {
            club_id: buyerClubId,
            financial_account_id: buyerFin!.id,
            type: 'EXPENSE',
            category: 'TRANSFER_FEE',
            amount: compensationFee,
            currency_type: 'CASH',
            reference_type: 'staff_offers',
            reference_id: offer.id,
            description: `Phí bồi thường chiêu mộ nhân sự ${staffName} từ ${sellerClub?.name || 'CLB đối tác'}`,
            season_id: seasonId,
            season_day: seasonDay,
            transaction_date: gameDate,
          },
        });

        await tx.financial_transactions.create({
          data: {
            club_id: sellerClubId,
            financial_account_id: sellerFin!.id,
            type: 'INCOME',
            category: 'TRANSFER_FEE',
            amount: compensationFee,
            currency_type: 'CASH',
            reference_type: 'staff_offers',
            reference_id: offer.id,
            description: `Thu về phí bồi thường chuyển nhượng nhân sự ${staffName} sang ${buyerClub?.name || 'CLB đối tác'}`,
            season_id: seasonId,
            season_day: seasonDay,
            transaction_date: gameDate,
          },
        });
      }

      if (signingBonus > 0) {
        await tx.financial_transactions.create({
          data: {
            club_id: buyerClubId,
            financial_account_id: buyerFin!.id,
            type: 'EXPENSE',
            category: 'SIGNING_BONUS',
            amount: signingBonus,
            currency_type: 'CASH',
            reference_type: 'staff_offers',
            reference_id: offer.id,
            description: `Phí lót tay ký hợp đồng nhân sự ${staffName}`,
            season_id: seasonId,
            season_day: seasonDay,
            transaction_date: gameDate,
          },
        });
      }

      // Chấm dứt hợp đồng cũ tại CLB chủ quản
      await tx.staff_contracts.updateMany({
        where: { staff_id: offer.staff_id, status: 'ACTIVE' },
        data: {
          status: 'TERMINATED',
          end_date: gameDate,
          departure_season_number: seasonNumber,
          departure_season_day: seasonDay,
        },
      });

      // Tạo hợp đồng mới tại CLB mua
      const contractYears = Math.min(5, Math.max(1, offer.contract_years || 2));
      const endSeason = seasonNumber + contractYears;
      const endDate = this.calculateGameDate(endSeason, seasonDays, seasonDays);
      await tx.staff_contracts.create({
        data: {
          staff_id: offer.staff_id,
          club_id: buyerClubId,
          role: offer.role_offered,
          squad_type: staffRoleSquadType(offer.role_offered),
          salary: offer.proposed_wage,
          salary_currency_id: currencyId,
          status: 'ACTIVE',
          start_season_id: BigInt(seasonNumber),
          start_season_day: seasonDay,
          end_season_id: BigInt(endSeason),
          end_season_day: seasonDays,
          start_date: gameDate,
          end_date: endDate,
        },
      });

      await tx.staff_offers.update({
        where: { id: offerId },
        data: { status: 'ACCEPTED', updated_at: new Date() },
      });

      await tx.staff_offers.updateMany({
        where: { staff_id: offer.staff_id, status: 'PENDING', id: { not: offerId } },
        data: { status: 'REJECTED', updated_at: new Date() },
      });

      // Ghi tin tức CLB cho cả hai bên
      const buyerClubName = buyerClub?.name || 'CLB';
      const sellerClubName = sellerClub?.name || 'CLB';
      const feeText = compensationFee > 0 ? `€${compensationFee.toLocaleString()}` : 'miễn phí';
      const staffPhoto = offer.staff?.photo_url || null;

      await tx.club_news.create({
        data: {
          club_id: buyerClubId,
          season_id: seasonId,
          news_type: 'TRANSFER',
          title: `Nhân Sự Mới: ${buyerClubName} chiêu mộ ${staffName}`,
          thumbnail_url: staffPhoto,
          content: `CLB ${buyerClubName} đã hoàn tất thỏa thuận chiêu mộ ${staffName} từ ${sellerClubName} với phí bồi thường ${feeText}, hợp đồng ${contractYears} mùa giải.`,
          published_at: gameDate,
        },
      });

      await tx.club_news.create({
        data: {
          club_id: sellerClubId,
          season_id: seasonId,
          news_type: 'TRANSFER',
          title: `Chia Tay Nhân Sự: ${staffName} gia nhập ${buyerClubName}`,
          thumbnail_url: staffPhoto,
          content: `CLB ${sellerClubName} đã đồng ý để ${staffName} chuyển sang ${buyerClubName} với khoản phí bồi thường ${feeText}.`,
          published_at: gameDate,
        },
      });
    });

    return {
      success: true,
      message: `Đã hoàn tất chuyển nhượng nhân sự ${staffName} sang ${buyerClub?.name || 'CLB đối tác'}!`,
    };
  }

  async cancelStaffOffer(offerId: bigint, clubId: bigint) {
    const result = await this.prisma.staff_offers.updateMany({
      where: { id: offerId, club_id: clubId, status: 'PENDING' },
      data: { status: 'CANCELLED' },
    });
    if (!result.count) {
      const offer = await this.prisma.staff_offers.findUnique({
        where: { id: offerId },
        select: { club_id: true, status: true },
      });
      if (!offer) throw new NotFoundException('Không tìm thấy lời đề nghị');
      if (offer.club_id !== clubId) throw new ForbiddenException('Bạn không có quyền hủy lời đề nghị này');
      throw new BadRequestException('Lời đề nghị này đã được xử lý trước đó');
    }

    return { message: 'Đã hủy lời đề nghị tuyển mộ nhân sự thành công!' };
  }

  async getStaffOffers(clubId: bigint) {
    const offers = await this.prisma.staff_offers.findMany({
      where: { club_id: clubId },
      include: {
        staff: {
          select: {
            id: true,
            name: true,
            staff_type: true,
            coaching_license: true,
            photo_url: true,
            countries: { select: { name: true, code: true, flag_url: true } },
          },
        },
      },
      orderBy: { created_at: 'desc' },
    });

    return offers.map((o) => ({
      id: o.id.toString(),
      staff_id: o.staff_id.toString(),
      staff_name: o.staff.name,
      staff_type: o.staff.staff_type,
      coaching_license: o.staff.coaching_license,
      role_offered: o.role_offered,
      proposed_wage: Number(o.proposed_wage),
      contract_years: o.contract_years,
      signing_bonus: Number(o.signing_bonus),
      status: o.status,
      created_at: o.created_at,
      country: o.staff.countries,
      photo_url: o.staff.photo_url,
    }));
  }

  async getClubStaffTransfers(clubId: bigint) {
    const staffSummary = {
      id: true,
      name: true,
      staff_type: true,
      coaching_license: true,
      age: true,
      ovr: true,
      photo_url: true,
    } as const;
    const clubSummary = { id: true, name: true } as const;
    const [pendingOffers, contracts] = await Promise.all([
      this.prisma.staff_offers.findMany({
        where: {
          status: 'PENDING',
          OR: [
            { club_id: clubId },
            { current_club_id: clubId, staff: { staff_contracts: { some: { club_id: clubId, status: 'ACTIVE' } } } },
          ],
        },
        include: {
          staff: { select: staffSummary },
          clubs_staff_offers_club_idToclubs: { select: clubSummary },
          clubs_staff_offers_current_club_idToclubs: { select: clubSummary },
        },
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      }),
      this.prisma.staff_contracts.findMany({
        where: { club_id: clubId, staff: { id: { gt: 0n } } },
        include: { staff: { select: staffSummary } },
        orderBy: [{ start_date: 'desc' }, { id: 'desc' }],
      }),
    ]);

    const formatStaff = (staff: (typeof contracts)[number]['staff']) => ({
      ...staff,
      id: staff.id.toString(),
    });
    const formatContract = (contract: (typeof contracts)[number]) => ({
      id: contract.id.toString(),
      staff: formatStaff(contract.staff),
      role: contract.role,
      wage: Number(contract.salary),
      status: contract.status,
    });

    const arrivals: ReturnType<typeof formatOffer>[] = [];
    const departures: ReturnType<typeof formatOffer>[] = [];
    function formatOffer(offer: (typeof pendingOffers)[number], club: { id: bigint; name: string } | null) {
      return {
        id: offer.id.toString(),
        staff: formatStaff(offer.staff),
        club: club ? { id: club.id.toString(), name: club.name } : null,
        role: offer.role_offered,
        wage: Number(offer.proposed_wage),
        years: offer.contract_years,
        bonus: Number(offer.signing_bonus),
        compensation: Number(offer.compensation_fee),
        date: offer.created_at,
        season_number: offer.season_number,
        season_day: offer.season_day,
      };
    }
    for (const offer of pendingOffers) {
      if (offer.club_id === clubId) {
        arrivals.push(formatOffer(offer, offer.clubs_staff_offers_current_club_idToclubs));
      } else {
        departures.push(formatOffer(offer, offer.clubs_staff_offers_club_idToclubs));
      }
    }

    return {
      arrivals: {
        offers: arrivals,
        history: contracts.map(contract => ({
          ...formatContract(contract),
          date: contract.start_date,
          season_number: Number(contract.start_season_id),
          season_day: contract.start_season_day,
        })),
      },
      departures: {
        offers: departures,
        history: contracts
          .flatMap(contract => contract.status !== 'ACTIVE' && contract.end_date ? [{
            ...formatContract(contract),
            date: contract.end_date,
            season_number: contract.departure_season_number
              ?? (contract.status === 'EXPIRED' ? Number(contract.end_season_id) : null),
            season_day: contract.departure_season_day
              ?? (contract.status === 'EXPIRED' ? contract.end_season_day : null),
          }] : [])
          .sort((a, b) => b.date.getTime() - a.date.getTime()),
      },
    };
  }


  async getClubStaff(clubId: bigint) {
    const contracts = await this.prisma.staff_contracts.findMany({
      where: {
        club_id: clubId,
        status: 'ACTIVE',
        staff: { id: { gt: 0n } },
      },
      include: {
        staff: {
          include: {
            countries: { select: { id: true, name: true, code: true, flag_url: true } },
            preferred_formation: { select: { id: true, name: true, code: true } },
            secondary_formation: { select: { id: true, name: true, code: true } },
            staff_attributes: true,
          },
        },
      },
      orderBy: {
        staff: { staff_type: 'asc' },
      },
    });

    const roleOrder: Record<string, number> = {
      HEAD_COACH: 0,
      ASSISTANT_COACH: 1,
      HEAD_COACH_YOUTH: 2,
      ASSISTANT_COACH_YOUTH: 3,
    };
    contracts.sort((a, b) =>
      (roleOrder[a.role] ?? 10) - (roleOrder[b.role] ?? 10)
      || a.role.localeCompare(b.role)
      || (a.staff.name || '').localeCompare(b.staff.name || ''),
    );

    return contracts.map((c) => {
      const s = c.staff;
      let staffAttrsObj: any = null;
      if (s.staff_attributes) {
        const { staff_id, ...rest } = s.staff_attributes;
        staffAttrsObj = rest;
      }

      return {
        id: s.id.toString(),
        contractId: c.id.toString(),
        name: s.name || 'Staff',
        staffType: s.staff_type,
        role: c.role || s.staff_type,
        coachingLicense: s.coaching_license,
        tacticalStyle: s.tactical_style,
        reputation: s.reputation,
        ovr: s.ovr || 60,
        overall_rating: s.ovr || 60,
        age: s.age || 40,
        birth_season_day: s.birth_season_day || 1,
        photoUrl: s.photo_url,
        nationality: s.countries?.name || 'Quốc tế',
        countryCode: s.countries?.code || 'INT',
        countryFlag: s.countries?.flag_url || null,
        preferredFormation: s.preferred_formation
          ? {
              id: s.preferred_formation.id.toString(),
              name: s.preferred_formation.name,
              code: s.preferred_formation.code,
            }
          : null,
        secondaryFormation: s.secondary_formation
          ? {
              id: s.secondary_formation.id.toString(),
              name: s.secondary_formation.name,
              code: s.secondary_formation.code,
            }
          : null,
        wage: Number(c.salary),
        startDate: c.start_date,
        endDate: c.end_date,
        status: c.status,
        attributes: staffAttrsObj,
        staff_attributes: staffAttrsObj,
      };
    });
  }

  async renewPlayerContract(
    playerId: bigint,
    dto: { additional_seasons: number; proposed_wage: number; club_id?: string },
  ) {
    const clubId = dto.club_id ? BigInt(dto.club_id) : undefined;
    const contract = await this.prisma.player_contracts.findFirst({
      where: {
        player_id: playerId,
        ...(clubId ? { club_id: clubId } : {}),
        status: 'ACTIVE',
      },
      orderBy: { id: 'desc' },
      include: { players: { select: { world_id: true } } },
    });

    if (!contract) {
      throw new BadRequestException('Không tìm thấy hợp đồng đang hiệu lực của cầu thủ với CLB này.');
    }

    if (contract.is_loan_contract) {
      throw new BadRequestException('Không thể gia hạn hợp đồng mượn. Cầu thủ thuộc quyền sở hữu của CLB chủ quản gốc.');
    }

    const additionalSeasons = Math.max(1, Math.min(5, Math.trunc(Number(dto.additional_seasons) || 1)));
    const newEndSeason = Number(contract.end_season_id || 1) + additionalSeasons;
    const newSalary = Number(dto.proposed_wage) > 0 ? Number(dto.proposed_wage) : Number(contract.salary);
    if (!Number.isFinite(newSalary) || newSalary <= 0 || newSalary > MAX_WAGE_AMOUNT) {
      throw new BadRequestException('Mức lương gia hạn không hợp lệ');
    }
    const playerWage = await evaluatePlayerWageFromDb(this.prisma, playerId, {
      isFreeAgent: false,
      isRenewal: true,
      currentContractSalary: Number(contract.salary),
    });
    if (playerWage && newSalary < playerWage.minAcceptableWage) {
      throw new BadRequestException({
        code: 'PLAYER_WAGE_TOO_LOW',
        message: `Mức lương gia hạn (€${newSalary.toLocaleString()}/tuần) thấp hơn mức tối thiểu cầu thủ yêu cầu (€${playerWage.minAcceptableWage.toLocaleString()}/tuần, đề xuất €${playerWage.recommendedWage.toLocaleString()}/tuần).`,
        params: {
          proposed: newSalary,
          minWage: playerWage.minAcceptableWage,
          recommendedWage: playerWage.recommendedWage,
        },
      });
    }
    const timeline = await this.prisma.server_timeline.findUnique({ where: { world_id: contract.players.world_id } });
    const seasonDays = Math.max(1, Number(timeline?.total_season_days) || 36);
    const newEndDate = contract.squad_role === 'ACADEMY' && contract.end_date
      ? new Date(contract.end_date.getTime() + additionalSeasons * seasonDays * 86400000)
      : this.calculateGameDate(newEndSeason, seasonDays, seasonDays);

    const updated = await this.prisma.player_contracts.update({
      where: { id: contract.id },
      data: {
        end_season_id: BigInt(newEndSeason),
        end_season_day: seasonDays,
        end_date: newEndDate,
        salary: newSalary,
      },
    });

    return {
      success: true,
      message: `Gia hạn hợp đồng cầu thủ thành công thêm ${additionalSeasons} mùa giải!`,
      contract: {
        id: updated.id.toString(),
        salary: Number(updated.salary),
        end_season_id: Number(updated.end_season_id),
      },
    };
  }

  async terminatePlayerContract(playerId: bigint, clubId: bigint) {
    const contract = await this.prisma.player_contracts.findFirst({
      where: {
        player_id: playerId,
        club_id: clubId,
        status: 'ACTIVE',
      },
      include: { players: { select: { world_id: true } } },
      orderBy: { id: 'desc' },
    });

    if (!contract) {
      throw new BadRequestException('Không tìm thấy hợp đồng hiệu lực của cầu thủ để chấm dứt.');
    }

    const timeline = contract.players?.world_id
      ? await this.prisma.server_timeline.findUnique({ where: { world_id: contract.players.world_id } })
      : null;
    const gameDate = timeline?.real_date ? new Date(timeline.real_date) : new Date();
    const currentSeasonId = timeline?.season_id ? BigInt(timeline.season_id) : 1n;

    const isLoan = Boolean(contract.is_loan_contract && contract.parent_club_id);

    await this.prisma.$transaction(async (tx) => {
      await tx.player_contracts.update({
        where: { id: contract.id },
        data: {
          status: 'TERMINATED',
          end_date: gameDate,
        },
      });

      // Gỡ cầu thủ khỏi sơ đồ chiến thuật CLB hiện tại & hủy các offer chuyển nhượng PENDING cũ
      if (typeof tx.club_tactics?.findMany === 'function') {
        const clubTactics = await tx.club_tactics.findMany({
          where: { club_id: contract.club_id },
          select: { id: true },
        });
        if (clubTactics.length > 0 && typeof tx.club_tactic_positions?.updateMany === 'function') {
          await tx.club_tactic_positions.updateMany({
            where: {
              tactic_id: { in: clubTactics.map((t) => t.id) },
              player_id: playerId,
            },
            data: { player_id: null },
          });
        }
      }
      if (typeof tx.transfer_offers?.updateMany === 'function') {
        await tx.transfer_offers.updateMany({
          where: { player_id: playerId, status: 'PENDING' },
          data: { status: 'CANCELLED' },
        });
      }

      if (isLoan && contract.parent_club_id) {
        if (typeof tx.$queryRaw === 'function') {
          await tx.$queryRaw`SELECT id FROM clubs WHERE id = ${contract.parent_club_id} FOR UPDATE`;
        }
        const returningPlayer = await tx.players.findUnique({
          where: { id: playerId },
          select: { first_name: true, last_name: true, photo_url: true, age: true },
        });
        const parentCapacity = await getClubSquadCapacity(tx, contract.parent_club_id, playerId);
        const returnSquad = parentCapacity
          ? (resolveIncomingSquad(parentCapacity, returningPlayer?.age, true) || 'FIRST_TEAM')
          : 'YOUTH_U21';
        // Trả cầu thủ về CLB chủ quản gốc -> Ưu tiên đội còn chỗ (cho phép tràn tạm nếu cả hai đều đầy)
        const assignedSquadNumber = await getNextAvailableSquadNumber(tx, contract.parent_club_id, returnSquad, playerId);
        await tx.players.update({
          where: { id: playerId },
          data: {
            current_club_id: contract.parent_club_id,
            squad_type: returnSquad,
            squad_number: assignedSquadNumber,
          },
        });

        // Kết thúc thời hạn mượn tại CLB mượn trong player_club_history
        await tx.player_club_history.updateMany({
          where: {
            player_id: playerId,
            club_id: contract.club_id,
            end_date: null,
          },
          data: {
            end_date: gameDate,
          },
        });

        // Hủy trạng thái niêm yết bán/mượn nếu có
        await tx.player_status.updateMany({
          where: { player_id: playerId },
          data: {
            is_transfer_listed: false,
            is_loan_listed: false,
          },
        });

        // Đảm bảo bản ghi player_statistics cho CLB chủ quản gốc nếu chưa có
        const existingParentStat = await tx.player_statistics.findFirst({
          where: {
            player_id: playerId,
            club_id: contract.parent_club_id,
            season_id: currentSeasonId,
          },
        });

        if (!existingParentStat) {
          await tx.player_statistics.create({
            data: {
              player_id: playerId,
              club_id: contract.parent_club_id,
              season_id: currentSeasonId,
              appearances: 0,
              starts: 0,
              substitute_appearances: 0,
              minutes: 0,
              goals: 0,
              assists: 0,
              clean_sheets: 0,
              yellow_cards: 0,
              red_cards: 0,
              average_rating: 0.0,
              motm: 0,
            },
          });
        }

        // Lưu tin tức kết thúc mượn cho cả CLB chủ quản và CLB mượn
        try {
          const parentClub = await tx.clubs.findUnique({ where: { id: contract.parent_club_id }, select: { name: true } });
          const borrowerClub = await tx.clubs.findUnique({ where: { id: contract.club_id }, select: { name: true } });
          const p = await tx.players.findUnique({ where: { id: playerId }, select: { first_name: true, last_name: true, photo_url: true } });
          const pName = `${p?.first_name || ''} ${p?.last_name || ''}`.trim() || 'Cầu thủ';

          // Tin tức cho CLB chủ quản đón cầu thủ trở về
          await tx.club_news.create({
            data: {
              club_id: contract.parent_club_id,
              season_id: currentSeasonId,
              news_type: 'TRANSFER',
              title: `Trở Lại CLB: ${pName} kết thúc hợp đồng mượn`,
              thumbnail_url: p?.photo_url || null,
              content: `Cầu thủ ${pName} đã chính thức trở lại ${parentClub?.name || 'CLB'} sau khi chấm dứt hợp đồng cho mượn trước hạn với ${borrowerClub?.name || 'đối tác'}. Cầu thủ sẽ hội quân cùng ${returnSquad === 'FIRST_TEAM' ? 'Đội Một' : 'Đội Trẻ'}.`,
              published_at: gameDate,
            },
          });

          // Tin tức cho CLB mượn chia tay cầu thủ
          await tx.club_news.create({
            data: {
              club_id: contract.club_id,
              season_id: currentSeasonId,
              news_type: 'TRANSFER',
              title: `Chấm Dứt Cho Mượn: Chia tay ${pName}`,
              thumbnail_url: p?.photo_url || null,
              content: `CLB ${borrowerClub?.name || 'CLB'} đã hoàn tất thủ tục kết thúc thời hạn mượn và gửi trả cầu thủ ${pName} về lại ${parentClub?.name || 'CLB chủ quản'}.`,
              published_at: gameDate,
            },
          });
        } catch (e) {
          // Bỏ qua nếu lỗi
        }
      } else {
        await tx.players.update({
          where: { id: playerId },
          data: {
            current_club_id: null,
            squad_number: null,
          },
        });

        await tx.player_club_history.updateMany({
          where: {
            player_id: playerId,
            club_id: contract.club_id,
            end_date: null,
          },
          data: {
            end_date: gameDate,
          },
        });

        await tx.player_status.updateMany({
          where: { player_id: playerId },
          data: {
            is_transfer_listed: false,
            is_loan_listed: false,
          },
        });

        // Lưu tin tức thanh lý hợp đồng cho CLB
        try {
          const club = await tx.clubs.findUnique({ where: { id: contract.club_id }, select: { name: true } });
          const p = await tx.players.findUnique({ where: { id: playerId }, select: { first_name: true, last_name: true, photo_url: true } });
          const pName = `${p?.first_name || ''} ${p?.last_name || ''}`.trim() || 'Cầu thủ';

          await tx.club_news.create({
            data: {
              club_id: contract.club_id,
              season_id: currentSeasonId,
              news_type: 'TRANSFER',
              title: `Thanh Lý Hợp Đồng: ${pName} rời CLB`,
              thumbnail_url: p?.photo_url || null,
              content: `CLB ${club?.name || 'CLB'} và cầu thủ ${pName} đã đạt thỏa thuận chấm dứt hợp đồng trước thời hạn. Cầu thủ chính thức trở thành cầu thủ tự do. Chúc anh gặt hái nhiều thành công trong tương lai.`,
              published_at: gameDate,
            },
          });
        } catch (e) {
          // Bỏ qua nếu lỗi
        }
      }
    });

    if (isLoan) {
      return {
        success: true,
        message: 'Đã chấm dứt hợp đồng mượn thành công. Cầu thủ đã được hoàn trả về CLB chủ quản gốc.',
      };
    }

    return {
      success: true,
      message: 'Đã kết thúc hợp đồng và sa thải cầu thủ thành công. Cầu thủ hiện là cầu thủ tự do.',
    };
  }

  async renewStaffContract(
    staffId: bigint,
    dto: { additional_seasons: number; proposed_wage: number; club_id?: string },
  ) {
    const clubId = dto.club_id ? BigInt(dto.club_id) : undefined;
    const contract = await this.prisma.staff_contracts.findFirst({
      where: {
        staff_id: staffId,
        ...(clubId ? { club_id: clubId } : {}),
        status: 'ACTIVE',
      },
      orderBy: { id: 'desc' },
      include: { staff: { select: { world_id: true } } },
    });

    if (!contract) {
      throw new BadRequestException('Không tìm thấy hợp đồng đang hiệu lực của nhân sự với CLB này.');
    }

    const additionalSeasons = Math.max(1, Math.min(5, Math.trunc(Number(dto.additional_seasons) || 1)));
    const newEndSeason = Number(contract.end_season_id || 1) + additionalSeasons;
    const newSalary = Number(dto.proposed_wage) > 0 ? Number(dto.proposed_wage) : Number(contract.salary);
    if (!Number.isFinite(newSalary) || newSalary <= 0 || newSalary > MAX_WAGE_AMOUNT) {
      throw new BadRequestException('Mức lương gia hạn nhân sự không hợp lệ');
    }
    const staffWage = await evaluateStaffWageFromDb(this.prisma, staffId, {
      roleOffered: contract.role,
      isFreeAgent: false,
      isRenewal: true,
      currentContractSalary: Number(contract.salary),
    });
    if (staffWage && newSalary < staffWage.minAcceptableWage) {
      throw new BadRequestException({
        code: 'STAFF_WAGE_TOO_LOW',
        message: `Mức lương gia hạn (€${newSalary.toLocaleString()}/tuần) thấp hơn mức tối thiểu nhân sự yêu cầu (€${staffWage.minAcceptableWage.toLocaleString()}/tuần, đề xuất €${staffWage.recommendedWage.toLocaleString()}/tuần).`,
        params: {
          proposed: newSalary,
          minWage: staffWage.minAcceptableWage,
          recommendedWage: staffWage.recommendedWage,
          role: contract.role,
        },
      });
    }
    const timeline = await this.prisma.server_timeline.findUnique({ where: { world_id: contract.staff.world_id } });
    const seasonDays = Math.max(1, Number(timeline?.total_season_days) || 36);
    const newEndDate = this.calculateGameDate(newEndSeason, seasonDays, seasonDays);

    const updated = await this.prisma.staff_contracts.update({
      where: { id: contract.id },
      data: {
        end_season_id: BigInt(newEndSeason),
        end_season_day: seasonDays,
        end_date: newEndDate,
        salary: newSalary,
      },
    });

    return {
      success: true,
      message: `Gia hạn hợp đồng nhân sự thành công thêm ${additionalSeasons} mùa giải!`,
      contract: {
        id: updated.id.toString(),
        salary: Number(updated.salary),
        end_season_id: Number(updated.end_season_id),
      },
    };
  }

  async changeStaffRole(staffId: bigint, dto: { role: string; proposed_wage?: number; contract_years?: number; club_id?: string }) {
    if (!staffContractRoles.has(dto.role)) throw new BadRequestException({ code: 'STAFF_ROLE_INVALID' });
    const role = dto.role as staff_contracts_role;
    const current = await this.prisma.staff_contracts.findFirst({
      where: { staff_id: staffId, ...(dto.club_id ? { club_id: BigInt(dto.club_id) } : {}), status: 'ACTIVE' },
      include: { staff: { select: { world_id: true } } }, orderBy: { id: 'desc' },
    });
    if (!current) throw new BadRequestException({ code: 'STAFF_ACTIVE_CONTRACT_NOT_FOUND' });
    if (current.role === role) throw new BadRequestException({ code: 'STAFF_ROLE_UNCHANGED' });
    const timeline = await this.prisma.server_timeline.findUnique({ where: { world_id: current.staff.world_id } });
    const season = Number(timeline?.season_number || 1);
    const day = timeline?.season_day || 1;
    const seasonDays = Math.max(1, Number(timeline?.total_season_days) || 36);
    const startDate = timeline?.real_date ? new Date(timeline.real_date) : this.calculateGameDate(season, day, seasonDays);
    const years = Math.max(1, Math.min(5, Math.trunc(Number(dto.contract_years) || 1)));
    const staffWage = await evaluateStaffWageFromDb(this.prisma, staffId, {
      roleOffered: role,
      isFreeAgent: false,
      isRenewal: true,
      currentContractSalary: Number(current.salary),
    });
    const hasExplicitWage = dto.proposed_wage != null && Number(dto.proposed_wage) > 0;
    const wage = hasExplicitWage
      ? Number(dto.proposed_wage)
      : Math.max(Number(current.salary), staffWage?.recommendedWage ?? 0);
    if (!Number.isFinite(wage) || wage <= 0 || wage > MAX_WAGE_AMOUNT) {
      throw new BadRequestException('Mức lương đề xuất cho vai trò mới không hợp lệ');
    }
    if (hasExplicitWage && staffWage && wage < staffWage.minAcceptableWage) {
      throw new BadRequestException({
        code: 'STAFF_WAGE_TOO_LOW',
        message: `Mức lương đề xuất cho vai trò mới (€${wage.toLocaleString()}/tuần) thấp hơn mức tối thiểu nhân sự yêu cầu (€${staffWage.minAcceptableWage.toLocaleString()}/tuần).`,
        params: {
          proposed: wage,
          minWage: staffWage.minAcceptableWage,
          recommendedWage: staffWage.recommendedWage,
          role,
        },
      });
    }
    const squadType = staffRoleSquadType(role);
    const next = await this.prisma.$transaction(async tx => {
      if (isSingleSeatStaffRole(role)) {
        const occupied = await tx.staff_contracts.findFirst({ where: { club_id: current.club_id, role, status: 'ACTIVE', staff_id: { not: staffId } } });
        if (occupied) throw new BadRequestException({ code: 'STAFF_ROLE_SLOT_OCCUPIED' });
      }
      // Repair any pre-existing duplicate ACTIVE contracts for this staff member
      // so the previous role cannot remain visible or occupy another head slot.
      await tx.staff_contracts.updateMany({
        where: { staff_id: staffId, status: 'ACTIVE' },
        data: { status: 'TERMINATED', end_date: startDate, departure_season_number: season, departure_season_day: day },
      });
      return tx.staff_contracts.create({ data: {
        staff_id: staffId, club_id: current.club_id, role, squad_type: squadType,
        start_season_id: BigInt(season), start_season_day: day,
        end_season_id: BigInt(season + years), end_season_day: seasonDays,
        start_date: startDate, end_date: this.calculateGameDate(season + years, seasonDays, seasonDays),
        salary: wage, salary_currency_id: current.salary_currency_id, status: 'ACTIVE',
      } });
    }, { isolationLevel: 'Serializable' });
    return { success: true, message: 'Đã kết thúc hợp đồng cũ và ký hợp đồng mới theo vai trò mới.', contract: { id: next.id.toString(), role: next.role, squad_type: next.squad_type, salary: Number(next.salary), start_season_id: Number(next.start_season_id), end_season_id: Number(next.end_season_id) } };
  }

  async terminateStaffContract(staffId: bigint, clubIdParam?: string) {
    const clubId = clubIdParam ? BigInt(clubIdParam) : undefined;
    const contract = await this.prisma.staff_contracts.findFirst({
      where: {
        staff_id: staffId,
        ...(clubId ? { club_id: clubId } : {}),
        status: 'ACTIVE',
      },
      orderBy: { id: 'desc' },
      include: { staff: { select: { world_id: true, reputation: true } } },
    });

    if (!contract) {
      throw new BadRequestException('Không tìm thấy hợp đồng hiệu lực của nhân sự để chấm dứt.');
    }

    const timeline = await this.prisma.server_timeline.findUnique({ where: { world_id: contract.staff.world_id } });
    const gameDate = timeline?.real_date ? new Date(timeline.real_date) : new Date();

    await this.prisma.staff_contracts.update({
      where: { id: contract.id },
      data: {
        status: 'TERMINATED',
        end_date: gameDate,
        departure_season_number: timeline?.season_number,
        departure_season_day: timeline?.season_day,
      },
    });

    const currentRep = Number(contract.staff?.reputation ?? 1000);
    const nextRep = applyReputationDelta(currentRep, computeStaffSackedReputationDelta(contract.role));
    if (nextRep !== currentRep) {
      await this.prisma.staff.update({
        where: { id: staffId },
        data: { reputation: nextRep },
      });
    }

    return {
      success: true,
      message: 'Đã sa thải / chấm dứt hợp đồng với nhân sự thành công.',
    };
  }

  private mapStaffTypeToRoleAttributeType(staffType: string): staff_role_attributes_staff_type {
    const t = (staffType || '').toUpperCase();
    if (t === 'SCOUT' || t.includes('SCOUT')) {
      if (t.includes('DIRECTOR')) return staff_role_attributes_staff_type.DIRECTOR;
      return staff_role_attributes_staff_type.SCOUT;
    }
    if (t === 'PHYSIO' || t.includes('PHYSIO')) {
      if (t.includes('DIRECTOR')) return staff_role_attributes_staff_type.DIRECTOR;
      return staff_role_attributes_staff_type.PHYSIO;
    }
    if (t.includes('DIRECTOR')) {
      return staff_role_attributes_staff_type.DIRECTOR;
    }
    return staff_role_attributes_staff_type.COACH;
  }

  private calculateGameDate(seasonNumber: number, seasonDay: number, daysPerSeason = 36): Date {
    const base = new Date(Date.UTC(2026, 7, 1)); // 2026-08-01 (Season 1 Day 1)
    const seasonLength = Math.max(1, Number(daysPerSeason) || 36);
    const offsetDays = (Math.max(1, Number(seasonNumber)) - 1) * seasonLength + (Math.max(1, Number(seasonDay)) - 1);
    return new Date(base.getTime() + offsetDays * 86400000);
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
}
