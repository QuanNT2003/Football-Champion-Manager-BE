import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Param,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { TransfersService } from './transfers.service';
import { JwtAuthGuard } from '@/common/guards/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '@/common/guards/optional-jwt-auth.guard';
import { CurrentUser, AuthUser } from '@/common/decorators/current-user.decorator';
import {
  parseOptionalPositiveBigInt,
  parsePositiveBigInt as parseUint64BigInt,
} from '@/common/pipes/parse-bigint.pipe';
import {
  MakeOfferDto,
  RespondOfferDto,
  CancelOfferDto,
  MakeStaffOfferDto,
  HireStaffDto,
} from './dto';

function parseOptionalNumber(val: any): number | undefined {
  if (val === undefined || val === null || val === '') return undefined;
  const num = Number(val);
  return isNaN(num) ? undefined : num;
}

function parseOptionalBoolean(val: unknown): boolean | undefined {
  if (val === undefined || val === null || val === '') return undefined;
  if (typeof val === 'boolean') return val;
  const normalized = String(val).trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  return undefined;
}

const parsePositiveBigInt = (value: unknown, label: string): bigint => {
  try {
    return parseUint64BigInt(value, label);
  } catch {
    throw new BadRequestException({
      code: 'INVALID_ENTITY_ID',
      message: `${label} không hợp lệ`,
      params: { label },
    });
  }
};

function requireAuthClubId(user: AuthUser | undefined, actionText: string): bigint {
  const clubId = parseOptionalPositiveBigInt(user?.clubId, 'ID CLB');
  if (!clubId) {
    throw new ForbiddenException(`Bạn cần quản lý một CLB để ${actionText}`);
  }
  return clubId;
}

@ApiTags('Thị Trường Chuyển Nhượng')
@Controller('transfers')
export class TransfersController {
  constructor(private readonly transfersService: TransfersService) {}

  @Get('filter-options')
  @ApiOperation({ summary: 'Lấy danh sách các tùy chọn lọc (Quốc gia, 40 Kỹ năng thuộc 4 nhóm)' })
  async getFilterOptions() {
    return this.transfersService.getFilterOptions();
  }

  @Get('market')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Xem danh sách cầu thủ trên thị trường chuyển nhượng/cho mượn/tự do' })
  @ApiQuery({ name: 'page', required: false, example: 1 })
  @ApiQuery({ name: 'limit', required: false, example: 20 })
  @ApiQuery({ name: 'status', required: false, enum: ['ALL', 'FREE', 'LOAN', 'TRANSFER'] })
  @ApiQuery({ name: 'isLoan', required: false, type: Boolean })
  @ApiQuery({ name: 'minPrice', required: false })
  @ApiQuery({ name: 'maxPrice', required: false })
  @ApiQuery({ name: 'minAge', required: false })
  @ApiQuery({ name: 'maxAge', required: false })
  @ApiQuery({ name: 'nationalityId', required: false })
  @ApiQuery({ name: 'minOvr', required: false })
  @ApiQuery({ name: 'maxOvr', required: false })
  @ApiQuery({ name: 'attributes', required: false, description: 'JSON string of { attributeId: minValue }' })
  @ApiQuery({ name: 'search', required: false })
  @ApiQuery({ name: 'position', required: false })
  @ApiQuery({ name: 'styleId', required: false })
  async getMarket(
    @CurrentUser() user: AuthUser,
    @Query('page') page: number = 1,
    @Query('limit') limit: number = 20,
    @Query('status') status?: 'ALL' | 'FREE' | 'LOAN' | 'TRANSFER',
    @Query('isLoan') isLoan?: unknown,
    @Query('minPrice') minPrice?: any,
    @Query('maxPrice') maxPrice?: any,
    @Query('minAge') minAge?: any,
    @Query('maxAge') maxAge?: any,
    @Query('nationalityId') nationalityId?: string,
    @Query('minOvr') minOvr?: any,
    @Query('maxOvr') maxOvr?: any,
    @Query('attributes') attributes?: string,
    @Query('search') search?: string,
    @Query('position') position?: string,
    @Query('styleId') styleId?: any,
  ) {
    const authClubId = requireAuthClubId(user, 'xem thị trường chuyển nhượng');

    return this.transfersService.getMarket({
      page: parseOptionalNumber(page) || 1,
      limit: parseOptionalNumber(limit) || 20,
      status,
      isLoan: parseOptionalBoolean(isLoan),
      minPrice: parseOptionalNumber(minPrice),
      maxPrice: parseOptionalNumber(maxPrice),
      minAge: parseOptionalNumber(minAge),
      maxAge: parseOptionalNumber(maxAge),
      nationalityId: nationalityId && nationalityId !== '' ? nationalityId : undefined,
      minOvr: parseOptionalNumber(minOvr),
      maxOvr: parseOptionalNumber(maxOvr),
      attributes,
      search: search && search.trim() ? search.trim() : undefined,
      position: position && position !== 'ALL' ? position : undefined,
      styleId: parseOptionalNumber(styleId),
    }, authClubId);
  }

  @Post('offers')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Gửi lời đề nghị mua hoặc mượn cầu thủ' })
  async makeOffer(
    @CurrentUser() user: AuthUser,
    @Body() dto: MakeOfferDto,
  ) {
    const authClubId = requireAuthClubId(user, 'tham gia chuyển nhượng');
    return this.transfersService.makeOffer(authClubId, dto);
  }

  @Get('offers/club/:clubId/player/:playerId')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Lấy đề nghị chuyển nhượng gần nhất của CLB cho cầu thủ' })
  async getPlayerOffer(
    @CurrentUser() user: AuthUser,
    @Param('clubId') clubId: string,
    @Param('playerId') playerId: string,
  ) {
    const targetClubId = parsePositiveBigInt(clubId, 'ID CLB');
    if (user.role !== 'ADMIN' && user.clubId !== targetClubId.toString()) {
      throw new ForbiddenException('Bạn chỉ có thể xem đề nghị chuyển nhượng của CLB mình');
    }
    return this.transfersService.getPlayerOffer(targetClubId, parsePositiveBigInt(playerId, 'ID cầu thủ'));
  }

  @Get('offers/club/:clubId')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Lấy danh sách các đề nghị chuyển nhượng đến và đi của CLB' })
  async getOffersForClub(@CurrentUser() user: AuthUser, @Param('clubId') clubId: string) {
    const targetClubId = parsePositiveBigInt(clubId, 'ID CLB');
    if (user.role !== 'ADMIN' && user.clubId !== targetClubId.toString()) {
      throw new ForbiddenException('Bạn chỉ có thể xem danh sách đề nghị của CLB mình');
    }
    return this.transfersService.getOffersForClub(targetClubId);
  }

  @Get('club/:clubId/offers')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Lấy danh sách các đề nghị chuyển nhượng đến và đi của CLB (alias)' })
  async getClubOffersAlias(@CurrentUser() user: AuthUser, @Param('clubId') clubId: string) {
    return this.getOffersForClub(user, clubId);
  }

  @Put('offers/:id/cancel')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Hủy lời đề nghị chuyển nhượng đã gửi (PUT)' })
  async cancelOffer(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body?: CancelOfferDto,
  ) {
    const offerId = parsePositiveBigInt(id, 'ID đề nghị chuyển nhượng');
    const authClubId = requireAuthClubId(user, 'hủy lời đề nghị chuyển nhượng');
    const requestedClubId =
      parseOptionalPositiveBigInt(body?.club_id, 'ID CLB') ??
      parseOptionalPositiveBigInt(body?.clubId, 'ID CLB');
    if (requestedClubId && requestedClubId !== authClubId) {
      throw new ForbiddenException('Bạn chỉ có quyền hủy lời đề nghị thuộc CLB của mình');
    }
    return this.transfersService.cancelOffer(offerId, authClubId);
  }

  @Post('offers/:id/cancel')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Hủy lời đề nghị chuyển nhượng đã gửi (POST alias)' })
  async cancelOfferPost(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body?: CancelOfferDto,
  ) {
    return this.cancelOffer(user, id, body);
  }

  @Put('offers/:id/respond')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Chấp nhận hoặc từ chối đề nghị chuyển nhượng (PUT)' })
  async respondOffer(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() dto: RespondOfferDto,
  ) {
    const offerId = parsePositiveBigInt(id, 'ID đề nghị chuyển nhượng');
    const authClubId = requireAuthClubId(user, 'quyết định đề nghị chuyển nhượng');
    const requestedClubId = parseOptionalPositiveBigInt(dto.club_id, 'ID CLB');
    if (requestedClubId && requestedClubId !== authClubId) {
      throw new ForbiddenException('Bạn chỉ có quyền quyết định đề nghị thuộc CLB của mình');
    }
    return this.transfersService.respondOffer(offerId, authClubId, dto.response);
  }

  @Post('offers/:id/respond')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Chấp nhận hoặc từ chối đề nghị chuyển nhượng (POST alias)' })
  async respondOfferPost(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() dto: RespondOfferDto,
  ) {
    return this.respondOffer(user, id, dto);
  }

  @Get('staff-market')
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOperation({ summary: 'Xem danh sách nhân viên tự do trên thị trường (HLV, Trợ lý, Thể lực...)' })
  @ApiQuery({ name: 'page', required: false, example: 1 })
  @ApiQuery({ name: 'limit', required: false, example: 20 })
  @ApiQuery({ name: 'role', required: false, example: 'HEAD_COACH' })
  @ApiQuery({ name: 'search', required: false })
  @ApiQuery({ name: 'license', required: false })
  @ApiQuery({ name: 'tacticalStyle', required: false })
  @ApiQuery({ name: 'formationId', required: false })
  @ApiQuery({ name: 'nationalityId', required: false })
  @ApiQuery({ name: 'minAge', required: false })
  @ApiQuery({ name: 'maxAge', required: false })
  @ApiQuery({ name: 'minOvr', required: false })
  @ApiQuery({ name: 'maxOvr', required: false })
  @ApiQuery({ name: 'attributes', required: false })
  @ApiQuery({ name: 'worldId', required: false })
  async getStaffMarket(
    @CurrentUser() user?: AuthUser,
    @Query('page') page?: any,
    @Query('limit') limit?: any,
    @Query('role') role?: string,
    @Query('search') search?: string,
    @Query('license') license?: string,
    @Query('tacticalStyle') tacticalStyle?: string,
    @Query('formationId') formationId?: string,
    @Query('nationalityId') nationalityId?: string,
    @Query('minAge') minAge?: any,
    @Query('maxAge') maxAge?: any,
    @Query('minOvr') minOvr?: any,
    @Query('maxOvr') maxOvr?: any,
    @Query('attributes') attributes?: string,
    @Query('worldId') worldId?: string,
  ) {
    return this.transfersService.getStaffMarket({
      page: parseOptionalNumber(page) || 1,
      limit: parseOptionalNumber(limit) || 20,
      role: role && role !== 'ALL' && role.trim() ? role.trim() : undefined,
      search: search && search.trim() ? search.trim() : undefined,
      license: license && license !== 'ALL' && license.trim() ? license.trim() : undefined,
      tacticalStyle: tacticalStyle && tacticalStyle !== 'ALL' && tacticalStyle.trim() ? tacticalStyle.trim() : undefined,
      formationId: formationId && formationId.trim() ? formationId.trim() : undefined,
      nationalityId: nationalityId && nationalityId.trim() ? nationalityId.trim() : undefined,
      minAge: parseOptionalNumber(minAge),
      maxAge: parseOptionalNumber(maxAge),
      minOvr: parseOptionalNumber(minOvr),
      maxOvr: parseOptionalNumber(maxOvr),
      attributes: attributes && attributes.trim() ? attributes.trim() : undefined,
      worldId: parseOptionalPositiveBigInt(worldId, 'ID thế giới') ?? 1n,
      viewerClubId: parseOptionalPositiveBigInt(user?.clubId, 'ID CLB'),
    });
  }

  @Post('hire-staff')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Ký hợp đồng tuyển dụng nhân viên tự do cho CLB của bạn' })
  async hireStaff(
    @CurrentUser() user: AuthUser,
    @Body() body: HireStaffDto,
  ) {
    const authClubId = requireAuthClubId(user, 'tuyển dụng nhân sự');
    const requestedClubId = parseOptionalPositiveBigInt(body?.clubId, 'ID CLB');
    if (requestedClubId && requestedClubId !== authClubId) {
      throw new ForbiddenException('Bạn chỉ có thể tuyển dụng nhân sự cho CLB của mình');
    }
    return this.transfersService.hireStaff(authClubId, parsePositiveBigInt(body.staffId, 'ID nhân sự'));
  }

  @Get('staff/:id')
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOperation({ summary: 'Lấy chi tiết hồ sơ & chỉ số năng lực của nhân sự' })
  async getStaffDetail(
    @Param('id') id: string,
    @CurrentUser() user?: AuthUser,
    @Query('worldId') worldId?: string,
  ) {
    const authClubId = parseOptionalPositiveBigInt(user?.clubId, 'ID CLB');
    return this.transfersService.getStaffDetail(
      parsePositiveBigInt(id, 'ID nhân sự'),
      authClubId,
      parseOptionalPositiveBigInt(worldId, 'ID thế giới') ?? 1n,
      user?.role === 'ADMIN',
    );
  }

  @Post('staff-offers')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Gửi hoặc cập nhật lời đề nghị tuyển mộ nhân sự' })
  async makeStaffOffer(@CurrentUser() user: AuthUser, @Body() body: MakeStaffOfferDto) {
    const authClubId = requireAuthClubId(user, 'gửi lời đề nghị tuyển mộ nhân sự');
    const requestedClubId = parseOptionalPositiveBigInt(body.club_id, 'ID CLB');
    if (requestedClubId && requestedClubId !== authClubId) {
      throw new ForbiddenException('Bạn chỉ có quyền gửi đề nghị nhân sự từ CLB của mình');
    }
    return this.transfersService.makeStaffOffer({
      staff_id: body.staff_id,
      club_id: authClubId.toString(),
      role_offered: body.role_offered,
      proposed_wage: body.proposed_wage !== undefined ? Number(body.proposed_wage) : undefined,
      contract_years: body.contract_years !== undefined ? Number(body.contract_years) : undefined,
      signing_bonus: body.signing_bonus !== undefined ? Number(body.signing_bonus) : undefined,
      compensation_fee: body.compensation_fee !== undefined ? Number(body.compensation_fee) : undefined,
    });
  }

  @Get('staff-offers/club/:clubId')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Lấy danh sách các đề nghị tuyển mộ staff của CLB' })
  async getStaffOffers(@CurrentUser() user: AuthUser, @Param('clubId') clubId: string) {
    const targetClubId = parsePositiveBigInt(clubId, 'ID CLB');
    if (user.role !== 'ADMIN' && user.clubId !== targetClubId.toString()) {
      throw new ForbiddenException('Bạn chỉ có thể xem đề nghị tuyển mộ nhân sự của CLB mình');
    }
    return this.transfersService.getStaffOffers(targetClubId);
  }

  @Get('club/:clubId/staff-transfers')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Lấy đề nghị và lịch sử chuyển nhượng nhân sự theo chiều đến và đi' })
  async getClubStaffTransfers(@CurrentUser() user: AuthUser, @Param('clubId') clubId: string) {
    const targetClubId = parsePositiveBigInt(clubId, 'ID CLB');
    if (user.role !== 'ADMIN' && user.clubId !== targetClubId.toString()) {
      throw new ForbiddenException('Bạn chỉ có thể xem chuyển nhượng nhân sự của CLB mình');
    }
    return this.transfersService.getClubStaffTransfers(targetClubId);
  }

  @Put('staff-offers/:id/cancel')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Hủy lời đề nghị tuyển mộ nhân sự' })
  async cancelStaffOffer(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body?: CancelOfferDto,
  ) {
    const offerId = parsePositiveBigInt(id, 'ID đề nghị tuyển mộ');
    const authClubId = requireAuthClubId(user, 'hủy lời đề nghị tuyển mộ nhân sự');
    const requestedClubId = parseOptionalPositiveBigInt(body?.club_id || body?.clubId, 'ID CLB');
    if (requestedClubId && requestedClubId !== authClubId) {
      throw new ForbiddenException('Bạn chỉ có quyền hủy lời đề nghị thuộc CLB của mình');
    }
    return this.transfersService.cancelStaffOffer(offerId, authClubId);
  }

  @Put('staff-offers/:id/respond')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Chấp nhận hoặc từ chối lời đề nghị chiêu mộ nhân sự của CLB (PUT)' })
  async respondStaffOffer(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() dto: RespondOfferDto,
  ) {
    const offerId = parsePositiveBigInt(id, 'ID đề nghị tuyển mộ');
    const authClubId = requireAuthClubId(user, 'quyết định đề nghị tuyển mộ nhân sự');
    const requestedClubId = parseOptionalPositiveBigInt(dto.club_id, 'ID CLB');
    if (requestedClubId && requestedClubId !== authClubId) {
      throw new ForbiddenException('Bạn chỉ có quyền quyết định đề nghị thuộc CLB của mình');
    }
    return this.transfersService.respondStaffOffer(offerId, authClubId, dto.response);
  }

  @Post('staff-offers/:id/respond')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Chấp nhận hoặc từ chối lời đề nghị chiêu mộ nhân sự của CLB (POST alias)' })
  async respondStaffOfferPost(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() dto: RespondOfferDto,
  ) {
    return this.respondStaffOffer(user, id, dto);
  }

  @Get('club/:clubId/staff')
  @ApiOperation({ summary: 'Lấy danh sách ban huấn luyện và nhân sự của CLB' })
  async getClubStaff(@Param('clubId') clubId: string) {
    return this.transfersService.getClubStaff(parsePositiveBigInt(clubId, 'ID CLB'));
  }

  @Post('players/:id/renew-contract')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Gia hạn hợp đồng cầu thủ' })
  async renewPlayerContract(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: { additional_seasons: number; proposed_wage: number; club_id?: string },
  ) {
    const authClubId = requireAuthClubId(user, 'gia hạn hợp đồng cầu thủ');
    const requestedClubId = parseOptionalPositiveBigInt(body?.club_id, 'ID CLB');
    if (requestedClubId && requestedClubId !== authClubId) {
      throw new ForbiddenException('Bạn chỉ có quyền gia hạn hợp đồng cầu thủ thuộc CLB của mình');
    }
    return this.transfersService.renewPlayerContract(parsePositiveBigInt(id, 'ID cầu thủ'), {
      additional_seasons: Number(body?.additional_seasons),
      proposed_wage: Number(body?.proposed_wage),
      club_id: authClubId.toString(),
    });
  }

  @Post('players/:id/terminate-contract')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Kết thúc hợp đồng / sa thải cầu thủ' })
  async terminatePlayerContract(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body?: { club_id?: string },
  ) {
    const authClubId = requireAuthClubId(user, 'chấm dứt hợp đồng cầu thủ');
    const requestedClubId = parseOptionalPositiveBigInt(body?.club_id, 'ID CLB');
    if (requestedClubId && requestedClubId !== authClubId) {
      throw new ForbiddenException('Bạn chỉ có quyền chấm dứt hợp đồng cầu thủ thuộc CLB của mình');
    }
    return this.transfersService.terminatePlayerContract(
      parsePositiveBigInt(id, 'ID cầu thủ'),
      authClubId,
    );
  }

  @Post('staff/:id/renew-contract')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Gia hạn hợp đồng nhân viên' })
  async renewStaffContract(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: { additional_seasons: number; proposed_wage: number; club_id?: string },
  ) {
    const authClubId = requireAuthClubId(user, 'gia hạn hợp đồng nhân sự');
    const requestedClubId = parseOptionalPositiveBigInt(body?.club_id, 'ID CLB');
    if (requestedClubId && requestedClubId !== authClubId) {
      throw new ForbiddenException('Bạn chỉ có quyền gia hạn hợp đồng nhân sự thuộc CLB của mình');
    }
    return this.transfersService.renewStaffContract(parsePositiveBigInt(id, 'ID nhân sự'), {
      additional_seasons: Number(body?.additional_seasons),
      proposed_wage: Number(body?.proposed_wage),
      club_id: authClubId.toString(),
    });
  }

  @Post('staff/:id/terminate-contract')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Kết thúc hợp đồng / sa thải nhân viên' })
  async terminateStaffContract(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body?: { club_id?: string },
  ) {
    const authClubId = requireAuthClubId(user, 'chấm dứt hợp đồng nhân sự');
    const requestedClubId = parseOptionalPositiveBigInt(body?.club_id, 'ID CLB');
    if (requestedClubId && requestedClubId !== authClubId) {
      throw new ForbiddenException('Bạn chỉ có quyền chấm dứt hợp đồng nhân sự thuộc CLB của mình');
    }
    return this.transfersService.terminateStaffContract(
      parsePositiveBigInt(id, 'ID nhân sự'),
      authClubId.toString(),
    );
  }

  @Post('staff/:id/change-role')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Ký hợp đồng mới để thay đổi vai trò nhân viên' })
  async changeStaffRole(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: { role: string; proposed_wage?: number; contract_years?: number; club_id?: string },
  ) {
    const authClubId = requireAuthClubId(user, 'đổi vai trò nhân sự');
    const requestedClubId = parseOptionalPositiveBigInt(body?.club_id, 'ID CLB');
    if (requestedClubId && requestedClubId !== authClubId) {
      throw new ForbiddenException('Bạn chỉ có quyền đổi vai trò nhân sự thuộc CLB của mình');
    }
    return this.transfersService.changeStaffRole(parsePositiveBigInt(id, 'ID nhân sự'), {
      role: body?.role,
      proposed_wage: body?.proposed_wage,
      contract_years: body?.contract_years,
      club_id: authClubId.toString(),
    });
  }
}
