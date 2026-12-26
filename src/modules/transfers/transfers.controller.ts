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
import { CurrentUser, AuthUser } from '@/common/decorators/current-user.decorator';
import {
  MakeOfferDto,
  RespondOfferDto,
  CancelOfferDto,
  MakeStaffOfferDto,
  HireStaffDto,
  GetMarketFilterDto,
} from './dto';

function parseOptionalNumber(val: any): number | undefined {
  if (val === undefined || val === null || val === '') return undefined;
  const num = Number(val);
  return isNaN(num) ? undefined : num;
}

const parsePositiveBigInt = (value: unknown, label: string): bigint => {
  const raw = typeof value === 'bigint' ? value.toString() : String(value ?? '').trim();
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new BadRequestException({
      code: 'INVALID_ENTITY_ID',
      message: `${label} không hợp lệ`,
      params: { label },
    });
  }
  return BigInt(raw);
};

const parseOptionalPositiveBigInt = (value: unknown, label: string): bigint | undefined => {
  if (value === undefined || value === null || String(value).trim() === '') return undefined;
  return parsePositiveBigInt(value, label);
};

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
  async getMarket(
    @CurrentUser() user: AuthUser,
    @Query('page') page: number = 1,
    @Query('limit') limit: number = 20,
    @Query('status') status?: 'ALL' | 'FREE' | 'LOAN' | 'TRANSFER',
    @Query('isLoan') isLoan?: boolean,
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
  ) {
    if (!user.clubId) {
      throw new BadRequestException('Bạn cần quản lý một CLB để xem thị trường chuyển nhượng');
    }

    return this.transfersService.getMarket({
      page: parseOptionalNumber(page) || 1,
      limit: parseOptionalNumber(limit) || 20,
      status,
      isLoan: isLoan !== undefined ? Boolean(isLoan) : undefined,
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
    }, BigInt(user.clubId));
  }

  @Post('offers')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Gửi lời đề nghị mua hoặc mượn cầu thủ' })
  async makeOffer(
    @CurrentUser() user: AuthUser,
    @Body() dto: MakeOfferDto,
  ) {
    if (!user.clubId) {
      throw new Error('Bạn cần quản lý một CLB để tham gia chuyển nhượng');
    }
    return this.transfersService.makeOffer(BigInt(user.clubId), dto);
  }

  @Get('offers/club/:clubId/player/:playerId')
  @ApiOperation({ summary: 'Lấy đề nghị chuyển nhượng gần nhất của CLB cho cầu thủ' })
  async getPlayerOffer(
    @Param('clubId') clubId: string,
    @Param('playerId') playerId: string,
  ) {
    return this.transfersService.getPlayerOffer(BigInt(clubId), BigInt(playerId));
  }

  @Get('offers/club/:clubId')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Lấy danh sách các đề nghị chuyển nhượng đến và đi của CLB' })
  async getOffersForClub(@Param('clubId') clubId: string) {
    return this.transfersService.getOffersForClub(BigInt(clubId));
  }

  @Get('club/:clubId/offers')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Lấy danh sách các đề nghị chuyển nhượng đến và đi của CLB (alias)' })
  async getClubOffersAlias(@Param('clubId') clubId: string) {
    return this.transfersService.getOffersForClub(BigInt(clubId));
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
    const clubId =
      parseOptionalPositiveBigInt(body?.club_id, 'ID CLB') ??
      parseOptionalPositiveBigInt(body?.clubId, 'ID CLB') ??
      parseOptionalPositiveBigInt(user?.clubId, 'ID CLB');
    return this.transfersService.cancelOffer(offerId, clubId);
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
    const clubId =
      parseOptionalPositiveBigInt(dto.club_id, 'ID CLB') ??
      parseOptionalPositiveBigInt(user?.clubId, 'ID CLB');
    if (!clubId) {
      throw new BadRequestException('Thiếu thông tin CLB quyết định đề nghị (club_id)');
    }
    return this.transfersService.respondOffer(offerId, clubId, dto.response);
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
  async getStaffMarket(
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
    });
  }

  @Post('hire-staff')
  @ApiOperation({ summary: 'Ký hợp đồng tuyển dụng nhân viên tự do cho CLB' })
  async hireStaff(
    @Body() body: HireStaffDto,
  ) {
    return this.transfersService.hireStaff(BigInt(body.clubId), BigInt(body.staffId));
  }

  @Get('staff/:id')
  @ApiOperation({ summary: 'Lấy chi tiết hồ sơ & chỉ số năng lực của nhân sự' })
  @ApiQuery({ name: 'clubId', required: false, description: 'ID CLB của người dùng để check đề nghị hiện tại' })
  async getStaffDetail(
    @Param('id') id: string,
    @Query('clubId') clubId?: string,
  ) {
    return this.transfersService.getStaffDetail(BigInt(id), clubId ? BigInt(clubId) : undefined);
  }

  @Post('staff-offers')
  @ApiOperation({ summary: 'Gửi hoặc cập nhật lời đề nghị tuyển mộ nhân sự' })
  async makeStaffOffer(@Body() body: MakeStaffOfferDto) {
    return this.transfersService.makeStaffOffer({
      staff_id: body.staff_id,
      club_id: body.club_id,
      role_offered: body.role_offered,
      proposed_wage: body.proposed_wage !== undefined ? Number(body.proposed_wage) : undefined,
      contract_years: body.contract_years !== undefined ? Number(body.contract_years) : undefined,
      signing_bonus: body.signing_bonus !== undefined ? Number(body.signing_bonus) : undefined,
      compensation_fee: body.compensation_fee !== undefined ? Number(body.compensation_fee) : undefined,
    });
  }

  @Get('staff-offers/club/:clubId')
  @ApiOperation({ summary: 'Lấy danh sách các đề nghị tuyển mộ staff của CLB' })
  async getStaffOffers(@Param('clubId') clubId: string) {
    return this.transfersService.getStaffOffers(BigInt(clubId));
  }

  @Get('club/:clubId/staff-transfers')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Lấy đề nghị và lịch sử chuyển nhượng nhân sự theo chiều đến và đi' })
  async getClubStaffTransfers(@CurrentUser() user: AuthUser, @Param('clubId') clubId: string) {
    if (user.clubId !== clubId) {
      throw new ForbiddenException('Bạn chỉ có thể xem chuyển nhượng nhân sự của CLB mình');
    }
    return this.transfersService.getClubStaffTransfers(BigInt(clubId));
  }

  @Put('staff-offers/:id/cancel')
  @ApiOperation({ summary: 'Hủy lời đề nghị tuyển mộ nhân sự' })
  async cancelStaffOffer(
    @Param('id') id: string,
    @Body() body: CancelOfferDto,
  ) {
    const offerId = parsePositiveBigInt(id, 'ID đề nghị tuyển mộ');
    const targetClubId = body?.club_id || body?.clubId;
    return this.transfersService.cancelStaffOffer(
      offerId,
      parseOptionalPositiveBigInt(targetClubId, 'ID CLB'),
    );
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
    const authClubId = parseOptionalPositiveBigInt(user?.clubId, 'ID CLB');
    const requestedClubId = parseOptionalPositiveBigInt(dto.club_id, 'ID CLB');
    if (authClubId && requestedClubId && authClubId !== requestedClubId) {
      throw new ForbiddenException('Bạn chỉ có quyền quyết định đề nghị thuộc CLB của mình');
    }
    const sellerClubId = authClubId ?? requestedClubId;
    if (!sellerClubId) {
      throw new BadRequestException('Thiếu thông tin CLB quyết định đề nghị (club_id)');
    }
    return this.transfersService.respondStaffOffer(offerId, sellerClubId, dto.response);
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
    return this.transfersService.getClubStaff(BigInt(clubId));
  }

  @Post('players/:id/renew-contract')
  @ApiOperation({ summary: 'Gia hạn hợp đồng cầu thủ' })
  async renewPlayerContract(
    @Param('id') id: string,
    @Body() body: { additional_seasons: number; proposed_wage: number; club_id?: string },
  ) {
    return this.transfersService.renewPlayerContract(BigInt(id), body);
  }

  @Post('players/:id/terminate-contract')
  @ApiOperation({ summary: 'Kết thúc hợp đồng / sa thải cầu thủ' })
  async terminatePlayerContract(
    @Param('id') id: string,
    @Body() body: { club_id?: string },
  ) {
    return this.transfersService.terminatePlayerContract(BigInt(id), body?.club_id);
  }

  @Post('staff/:id/renew-contract')
  @ApiOperation({ summary: 'Gia hạn hợp đồng nhân viên' })
  async renewStaffContract(
    @Param('id') id: string,
    @Body() body: { additional_seasons: number; proposed_wage: number; club_id?: string },
  ) {
    return this.transfersService.renewStaffContract(BigInt(id), body);
  }

  @Post('staff/:id/terminate-contract')
  @ApiOperation({ summary: 'Kết thúc hợp đồng / sa thải nhân viên' })
  async terminateStaffContract(
    @Param('id') id: string,
    @Body() body: { club_id?: string },
  ) {
    return this.transfersService.terminateStaffContract(BigInt(id), body?.club_id);
  }

  @Post('staff/:id/change-role')
  @ApiOperation({ summary: 'Ký hợp đồng mới để thay đổi vai trò nhân viên' })
  async changeStaffRole(
    @Param('id') id: string,
    @Body() body: { role: string; proposed_wage?: number; contract_years?: number; club_id?: string },
  ) {
    return this.transfersService.changeStaffRole(BigInt(id), body);
  }
}
