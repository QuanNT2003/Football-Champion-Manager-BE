import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { ClubsService } from './clubs.service';
import { JwtAuthGuard } from '@/common/guards/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '@/common/guards/optional-jwt-auth.guard';
import { CurrentUser, AuthUser } from '@/common/decorators/current-user.decorator';
import { parseOptionalPositiveBigInt, parsePositiveBigInt } from '@/common/pipes/parse-bigint.pipe';
import { ClaimStarterClubDto } from './dto/claim-starter-club.dto';

@ApiTags('Câu Lạc Bộ & Sân Vận Động')
@Controller('clubs')
export class ClubsController {
  constructor(private readonly clubsService: ClubsService) {}

  @Get()
  @ApiOperation({ summary: 'Lấy danh sách CLB với phân trang, tìm kiếm' })
  @ApiQuery({ name: 'page', required: false, example: 1 })
  @ApiQuery({ name: 'limit', required: false, example: 20 })
  @ApiQuery({ name: 'search', required: false, example: 'Rosario' })
  @ApiQuery({ name: 'countryId', required: false })
  @ApiQuery({ name: 'worldId', required: false })
  async getClubs(
    @Query('page') page: number = 1,
    @Query('limit') limit: number = 20,
    @Query('search') search?: string,
    @Query('countryId') countryId?: string,
    @Query('worldId') worldId?: string,
  ) {
    return this.clubsService.getClubs(
      Number(page),
      Number(limit),
      search,
      countryId,
      parseOptionalPositiveBigInt(worldId, 'ID thế giới') ?? 1n,
    );
  }

  @Get('my-club')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Lấy thông tin chi tiết CLB mà HLV đang quản lý' })
  async getMyClub(@CurrentUser() user: AuthUser) {
    return this.clubsService.getMyClub(parsePositiveBigInt(user.id, 'ID người dùng'));
  }

  @Get('starter/countries')
  @ApiOperation({ summary: 'Lấy danh sách Quốc gia có CLB khởi nghiệp (Tier 3, 4)' })
  @ApiQuery({ name: 'search', required: false, example: 'Vietnam' })
  @ApiQuery({ name: 'worldId', required: false })
  async getStarterCountries(
    @Query('search') search?: string,
    @Query('worldId') worldId?: string,
  ) {
    return this.clubsService.getStarterCountries(search, parseOptionalPositiveBigInt(worldId, 'ID thế giới') ?? 1n);
  }

  @Get('starter/tiers')
  @ApiOperation({ summary: 'Lấy các Tier khởi nghiệp (3, 4) kèm số lượng CLB trống theo Quốc gia' })
  @ApiQuery({ name: 'countryId', required: true, example: '1' })
  @ApiQuery({ name: 'worldId', required: false })
  async getStarterTiers(
    @Query('countryId') countryId: string,
    @Query('worldId') worldId?: string,
  ) {
    parsePositiveBigInt(countryId, 'ID quốc gia');
    return this.clubsService.getStarterTiers(countryId, parseOptionalPositiveBigInt(worldId, 'ID thế giới') ?? 1n);
  }

  @Post('starter/claim-random')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Gán ngẫu nhiên một CLB chưa có chủ trong Quốc gia & Tier đã chọn' })
  async claimRandomStarterClub(
    @CurrentUser() user: AuthUser,
    @Body() dto: ClaimStarterClubDto,
  ) {
    return this.clubsService.claimRandomStarterClub(
      parsePositiveBigInt(user.id, 'ID người dùng'),
      dto.countryId,
      Number(dto.tier),
    );
  }

  @Get(':id/dashboard')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Lấy dữ liệu tổng quan cho trang Dashboard của CLB (chỉ chủ CLB hoặc Admin)' })
  async getClubDashboard(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.clubsService.getClubDashboard(
      parsePositiveBigInt(id, 'ID CLB'),
      parsePositiveBigInt(user.id, 'ID người dùng'),
      user.role === 'ADMIN',
    );
  }

  @Get(':id/trophies')
  @ApiOperation({ summary: 'Lấy danh sách cúp và danh hiệu phòng truyền thống của CLB' })
  async getClubTrophies(@Param('id') id: string) {
    return this.clubsService.getClubTrophies(parsePositiveBigInt(id, 'ID CLB'));
  }

  @Get(':id/news')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Lấy danh sách tin tức nội bộ câu lạc bộ (chỉ chủ CLB hoặc Admin)' })
  @ApiQuery({ name: 'page', required: false, example: 1 })
  @ApiQuery({ name: 'limit', required: false, example: 20 })
  @ApiQuery({ name: 'newsType', required: false, example: 'TRANSFER' })
  @ApiQuery({ name: 'search', required: false })
  @ApiQuery({ name: 'readStatus', required: false, enum: ['all', 'read', 'unread'] })
  async getClubNews(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Query('page') page: number = 1,
    @Query('limit') limit: number = 20,
    @Query('newsType') newsType?: string,
    @Query('search') search?: string,
    @Query('readStatus') readStatus: string = 'all',
  ) {
    return this.clubsService.getClubNews(
      parsePositiveBigInt(id, 'ID CLB'),
      Number(page),
      Number(limit),
      newsType,
      search,
      readStatus,
      parsePositiveBigInt(user.id, 'ID người dùng'),
      user.role === 'ADMIN',
    );
  }

  @Post(':id/news/read-all')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Đánh dấu tất cả thông báo CLB đã đọc' })
  async markAllClubNewsRead(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.clubsService.markAllClubNewsRead(
      parsePositiveBigInt(user.id, 'ID người dùng'),
      parsePositiveBigInt(id, 'ID CLB'),
    );
  }

  @Post(':id/news/:newsId/read')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Đánh dấu thông báo CLB đã đọc' })
  async markClubNewsRead(@CurrentUser() user: AuthUser, @Param('id') id: string, @Param('newsId') newsId: string) {
    return this.clubsService.markClubNewsRead(
      parsePositiveBigInt(user.id, 'ID người dùng'),
      parsePositiveBigInt(id, 'ID CLB'),
      parsePositiveBigInt(newsId, 'ID thông báo'),
    );
  }

  @Get(':id/squad-groups')
  @ApiOperation({ summary: 'Lấy danh sách cầu thủ gồm 2 list Đội 1 và Đội Trẻ' })
  async getClubSquadDetailed(@Param('id') id: string) {
    return this.clubsService.getClubSquadDetailed(parsePositiveBigInt(id, 'ID CLB'));
  }

  @Get(':id/matches')
  @ApiOperation({ summary: 'Lấy danh sách các trận đấu mùa này của CLB' })
  @ApiQuery({ name: 'seasonId', required: false })
  async getClubMatches(@Param('id') id: string, @Query('seasonId') seasonId?: string) {
    return this.clubsService.getClubMatches(
      parsePositiveBigInt(id, 'ID CLB'),
      parseOptionalPositiveBigInt(seasonId, 'ID mùa giải'),
    );
  }

  @Get(':id/transfers')
  @ApiOperation({ summary: 'Lấy lịch sử chuyển nhượng (đến & đi) của CLB' })
  async getClubTransfers(@Param('id') id: string) {
    return this.clubsService.getClubTransfers(parsePositiveBigInt(id, 'ID CLB'));
  }

  @Get(':id/season-history')
  @ApiOperation({ summary: 'Lấy lịch sử mùa giải (danh hiệu trên đầu, thành tích các mùa phía dưới)' })
  async getClubSeasonHistory(@Param('id') id: string) {
    return this.clubsService.getClubSeasonHistory(parsePositiveBigInt(id, 'ID CLB'));
  }

  @Get(':id/stadium')
  @ApiOperation({ summary: 'Lấy thông tin chi tiết sân vận động của CLB' })
  async getClubStadium(@Param('id') id: string) {
    return this.clubsService.getClubStadium(parsePositiveBigInt(id, 'ID CLB'));
  }

  @Get(':id')
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOperation({ summary: 'Lấy thông tin chi tiết một CLB theo ID' })
  async getClubById(@Param('id') id: string, @CurrentUser() user?: AuthUser) {
    return this.clubsService.getClubById(
      parsePositiveBigInt(id, 'ID CLB'),
      user?.id ? parsePositiveBigInt(user.id, 'ID người dùng') : undefined,
      user?.role === 'ADMIN',
    );
  }

  @Post(':id/claim')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Nhận quyền quản lý CLB khởi nghiệp (Tier 3/4, trừ Admin)' })
  async claimClub(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.clubsService.claimClub(
      parsePositiveBigInt(user.id, 'ID người dùng'),
      parsePositiveBigInt(id, 'ID CLB'),
      user.role === 'ADMIN',
    );
  }

  @Get(':id/facilities')
  @ApiOperation({ summary: 'Lấy danh sách cơ sở vật chất của CLB' })
  async getFacilities(@Param('id') id: string) {
    return this.clubsService.getFacilities(parsePositiveBigInt(id, 'ID CLB'));
  }

  @Post(':id/facilities/:facilityId/upgrade')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Nâng cấp cấp độ cơ sở vật chất (tiêu tốn CASH)' })
  async upgradeFacility(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('facilityId') facilityId: string,
  ) {
    return this.clubsService.upgradeFacility(
      parsePositiveBigInt(user.id, 'ID người dùng'),
      parsePositiveBigInt(id, 'ID CLB'),
      parsePositiveBigInt(facilityId, 'ID cơ sở vật chất'),
    );
  }

  @Post(':id/stadium/upgrade')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Mở rộng sân vận động thêm 5.000 chỗ, phí 10 triệu CASH, thi công đủ 48 giờ kể từ khởi công' })
  async upgradeStadium(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.clubsService.upgradeStadium(
      parsePositiveBigInt(user.id, 'ID người dùng'),
      parsePositiveBigInt(id, 'ID CLB'),
    );
  }
}
