import { Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { FinancesService } from './finances.service';
import { JwtAuthGuard } from '@/common/guards/jwt-auth.guard';
import { AuthUser, CurrentUser } from '@/common/decorators/current-user.decorator';
import { parsePositiveBigInt } from '@/common/pipes/parse-bigint.pipe';
import { SponsorshipsService } from './sponsorships.service';

@ApiTags('Tài Chính & Cửa Hàng Vàng')
@Controller('finances')
export class FinancesController {
  constructor(private readonly financesService: FinancesService, private readonly sponsorshipsService: SponsorshipsService) {}

  @Get('club/:clubId/sponsorships')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Xem hợp đồng tài trợ và suất ký còn lại trong mùa' })
  getSponsorships(@CurrentUser() user: AuthUser, @Param('clubId') clubId: string) {
    return this.sponsorshipsService.getSponsorships(parsePositiveBigInt(user.id, 'ID người dùng'), parsePositiveBigInt(clubId, 'ID CLB'));
  }

  @Post('club/:clubId/sponsorships/offers')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Mở lời mời tài trợ cố định theo mùa' })
  openSponsorOffers(@CurrentUser() user: AuthUser, @Param('clubId') clubId: string) {
    return this.sponsorshipsService.openOffers(parsePositiveBigInt(user.id, 'ID người dùng'), parsePositiveBigInt(clubId, 'ID CLB'));
  }

  @Post('club/:clubId/sponsorships/:offerId/sign')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Ký tài trợ và nhận CASH, tối đa 4 hợp đồng mỗi mùa' })
  signSponsor(@CurrentUser() user: AuthUser, @Param('clubId') clubId: string, @Param('offerId') offerId: string) {
    return this.sponsorshipsService.sign(
      parsePositiveBigInt(user.id, 'ID người dùng'),
      parsePositiveBigInt(clubId, 'ID CLB'),
      parsePositiveBigInt(offerId, 'ID lời mời tài trợ'),
    );
  }

  @Get('club/:clubId/balance')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Lấy số dư tài khoản CLB (Tiền CASH và Vàng GOLD)' })
  async getClubBalance(@CurrentUser() user: AuthUser, @Param('clubId') clubId: string) {
    return this.financesService.getClubBalance(parsePositiveBigInt(clubId, 'ID CLB'), parsePositiveBigInt(user.id, 'ID người dùng'));
  }

  @Get('club/:clubId/season-report')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Tổng quan tài chính và thu chi theo từng tuần của mùa hiện tại' })
  getSeasonReport(@CurrentUser() user: AuthUser, @Param('clubId') clubId: string) {
    return this.financesService.getSeasonReport(parsePositiveBigInt(user.id, 'ID người dùng'), parsePositiveBigInt(clubId, 'ID CLB'));
  }

  @Get('club/:clubId/transactions')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Xem lịch sử sổ cái giao dịch tài chính của CLB' })
  @ApiQuery({ name: 'limit', required: false, example: 50 })
  async getTransactions(
    @CurrentUser() user: AuthUser,
    @Param('clubId') clubId: string,
    @Query('limit') limit?: number,
  ) {
    return this.financesService.getTransactions(
      parsePositiveBigInt(clubId, 'ID CLB'),
      limit ? Number(limit) : 50,
      parsePositiveBigInt(user.id, 'ID người dùng'),
    );
  }

  @Get('gold-shop')
  @ApiOperation({ summary: 'Danh sách các gói quy đổi Vàng sang Tiền (Gold Exchange Shop)' })
  async getGoldShopPackages() {
    return this.financesService.getGoldShopPackages();
  }

  @Post('club/:clubId/exchange-gold/:packageId')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Thực hiện quy đổi Vàng sang Tiền qua gói quy đổi' })
  async exchangeGold(
    @CurrentUser() user: AuthUser,
    @Param('clubId') clubId: string,
    @Param('packageId') packageId: string,
  ) {
    return this.financesService.exchangeGold(
      parsePositiveBigInt(clubId, 'ID CLB'),
      parsePositiveBigInt(packageId, 'ID gói quy đổi'),
      parsePositiveBigInt(user.id, 'ID người dùng'),
    );
  }
}
