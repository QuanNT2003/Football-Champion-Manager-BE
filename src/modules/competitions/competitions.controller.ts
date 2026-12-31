import { Body, Controller, Get, Optional, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { CompetitionsService } from './competitions.service';
import { AiStaffLifecycleService } from './ai-staff-lifecycle.service';
import { AiPlayerRecruitmentService } from './ai-player-recruitment.service';
import { AiMarketShoppingService } from './ai-market-shopping.service';
import { AiDailyTrainingService } from './ai-daily-training.service';
import { GenerateFixturesDto } from './dto/generate-fixtures.dto';
import { InitializeSeasonDto } from './dto/initialize-season.dto';
import { ProcessSeasonTransitionDto } from './dto/process-season-transition.dto';
import { AdminAuthGuard } from '@/common/guards/admin-auth.guard';
import {
  parseBoundedInt,
  parseOptionalPositiveBigInt,
  parsePositiveBigInt,
} from '@/common/pipes/parse-bigint.pipe';

@ApiTags('Giải Đấu & Bảng Xếp Hạng')
@Controller('competitions')
export class CompetitionsController {
  constructor(
    private readonly competitionsService: CompetitionsService,
    @Optional() private readonly aiStaffLifecycleService?: AiStaffLifecycleService,
    @Optional() private readonly aiPlayerRecruitmentService?: AiPlayerRecruitmentService,
    @Optional() private readonly aiMarketShoppingService?: AiMarketShoppingService,
    @Optional() private readonly aiDailyTrainingService?: AiDailyTrainingService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Lấy danh sách các giải đấu bóng đá' })
  @ApiQuery({ name: 'countryId', required: false })
  @ApiQuery({ name: 'tier', required: false, example: 1 })
  async getCompetitions(
    @Query('countryId') countryId?: string,
    @Query('tier') tier?: string,
  ) {
    const validatedCountryId = parseOptionalPositiveBigInt(countryId, 'ID quốc gia')?.toString();
    const parsedTier = tier !== undefined && tier !== '' ? parseBoundedInt(tier, 1, 1, 10) : undefined;
    return this.competitionsService.getCompetitions(validatedCountryId, parsedTier);
  }

  
  @Get('countries')
  @ApiOperation({ summary: 'Lấy danh sách các quốc gia tinh hoa có giải đấu' })
  @ApiQuery({ name: 'search', required: false })
  async getCountries(@Query('search') search?: string) {
    return this.competitionsService.getCountries(search);
  }

  @Get('menu')
  @ApiOperation({ summary: 'Lấy cấu trúc menu phân cấp các giải đấu (Quốc nội, Châu lục, Quốc tế)' })
  @ApiQuery({ name: 'countryId', required: false })
  async getCompetitionsMenu(@Query('countryId') countryId?: string) {
    const validatedCountryId = parseOptionalPositiveBigInt(countryId, 'ID quốc gia')?.toString();
    return this.competitionsService.getCompetitionsMenu(validatedCountryId);
  }

  @Get('confederation-rankings')
  @ApiOperation({ summary: 'Lấy bảng xếp hạng hệ số quốc gia theo châu lục và số suất dự Cúp Châu Lục (C1/C2/C3)' })
  @ApiQuery({ name: 'countryId', required: false })
  @ApiQuery({ name: 'confederationId', required: false })
  async getConfederationRankings(
    @Query('countryId') countryId?: string,
    @Query('confederationId') confederationId?: string,
  ) {
    const validatedCountryId = parseOptionalPositiveBigInt(countryId, 'ID quốc gia')?.toString();
    const validatedConfedId = parseOptionalPositiveBigInt(confederationId, 'ID liên đoàn')?.toString();
    return this.competitionsService.getConfederationRankings(validatedCountryId, validatedConfedId);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Lấy thông tin chi tiết giải đấu' })
  async getCompetitionById(@Param('id') id: string) {
    return this.competitionsService.getCompetitionById(parsePositiveBigInt(id, 'ID giải đấu'));
  }

  @Get(':id/knockout-bracket')
  @ApiOperation({ summary: 'Lấy cây nhánh đấu / các trận loại trực tiếp (Knockout Bracket)' })
  @ApiQuery({ name: 'seasonId', required: false })
  @ApiQuery({ name: 'countryId', required: false })
  async getKnockoutBracket(
    @Param('id') id: string,
    @Query('seasonId') seasonId?: string,
    @Query('countryId') countryId?: string,
  ) {
    return this.competitionsService.getKnockoutBracket(
      parsePositiveBigInt(id, 'ID giải đấu'),
      parseOptionalPositiveBigInt(seasonId, 'ID mùa giải'),
      parseOptionalPositiveBigInt(countryId, 'ID quốc gia')?.toString(),
    );
  }

  @Get(':id/standings')
  @ApiOperation({ summary: 'Lấy Bảng xếp hạng giải đấu (Standings table)' })
  @ApiQuery({ name: 'seasonId', required: false })
  @ApiQuery({ name: 'countryId', required: false })
  @ApiQuery({ name: 'groupId', required: false })
  async getStandings(
    @Param('id') id: string,
    @Query('seasonId') seasonId?: string,
    @Query('countryId') countryId?: string,
    @Query('groupId') groupId?: string,
  ) {
    return this.competitionsService.getStandings(
      parsePositiveBigInt(id, 'ID giải đấu'),
      parseOptionalPositiveBigInt(seasonId, 'ID mùa giải'),
      parseOptionalPositiveBigInt(countryId, 'ID quốc gia')?.toString(),
      parseOptionalPositiveBigInt(groupId, 'ID bảng đấu')?.toString(),
    );
  }

  @Get(':id/top-scorers')
  @ApiOperation({ summary: 'Lấy bảng xếp hạng Vua phá lưới (Top Scorers)' })
  @ApiQuery({ name: 'limit', required: false, example: 10 })
  @ApiQuery({ name: 'countryId', required: false })
  @ApiQuery({ name: 'groupId', required: false })
  async getTopScorers(
    @Param('id') id: string,
    @Query('limit') limit?: string,
    @Query('countryId') countryId?: string,
    @Query('groupId') groupId?: string,
  ) {
    return this.competitionsService.getTopScorers(
      parsePositiveBigInt(id, 'ID giải đấu'),
      parseBoundedInt(limit, 10, 1, 100),
      parseOptionalPositiveBigInt(countryId, 'ID quốc gia')?.toString(),
      parseOptionalPositiveBigInt(groupId, 'ID bảng đấu')?.toString(),
    );
  }

  @Get(':id/top-assists')
  @ApiOperation({ summary: 'Lấy bảng xếp hạng Vua kiến tạo (Top Assists)' })
  @ApiQuery({ name: 'limit', required: false, example: 10 })
  @ApiQuery({ name: 'countryId', required: false })
  @ApiQuery({ name: 'groupId', required: false })
  async getTopAssists(
    @Param('id') id: string,
    @Query('limit') limit?: string,
    @Query('countryId') countryId?: string,
    @Query('groupId') groupId?: string,
  ) {
    return this.competitionsService.getTopAssists(
      parsePositiveBigInt(id, 'ID giải đấu'),
      parseBoundedInt(limit, 10, 1, 100),
      parseOptionalPositiveBigInt(countryId, 'ID quốc gia')?.toString(),
      parseOptionalPositiveBigInt(groupId, 'ID bảng đấu')?.toString(),
    );
  }

  @Get(':id/top-players')
  @ApiOperation({ summary: 'Lấy top cầu thủ xuất sắc nhất theo điểm thi đấu trung bình' })
  @ApiQuery({ name: 'limit', required: false, example: 10 })
  @ApiQuery({ name: 'countryId', required: false })
  @ApiQuery({ name: 'groupId', required: false })
  async getTopPlayers(
    @Param('id') id: string,
    @Query('limit') limit?: string,
    @Query('countryId') countryId?: string,
    @Query('groupId') groupId?: string,
  ) {
    return this.competitionsService.getTopPlayers(
      parsePositiveBigInt(id, 'ID giải đấu'),
      parseBoundedInt(limit, 10, 1, 100),
      parseOptionalPositiveBigInt(countryId, 'ID quốc gia')?.toString(),
      parseOptionalPositiveBigInt(groupId, 'ID bảng đấu')?.toString(),
    );
  }

  @Get(':id/teams')
  @ApiOperation({ summary: 'Lấy danh sách các đội bóng tham gia giải đấu' })
  @ApiQuery({ name: 'countryId', required: false })
  @ApiQuery({ name: 'groupId', required: false })
  async getCompetitionTeams(
    @Param('id') id: string,
    @Query('countryId') countryId?: string,
    @Query('groupId') groupId?: string,
  ) {
    return this.competitionsService.getCompetitionTeams(
      parsePositiveBigInt(id, 'ID giải đấu'),
      parseOptionalPositiveBigInt(countryId, 'ID quốc gia')?.toString(),
      parseOptionalPositiveBigInt(groupId, 'ID bảng đấu')?.toString(),
    );
  }

  @Get(':id/fixtures')
  @ApiOperation({ summary: 'Lấy lịch thi đấu theo vòng của giải đấu (mặc định vòng hiện tại)' })
  @ApiQuery({ name: 'seasonId', required: false })
  @ApiQuery({ name: 'countryId', required: false })
  @ApiQuery({ name: 'groupId', required: false })
  @ApiQuery({ name: 'roundNo', required: false })
  async getCompetitionFixtures(
    @Param('id') id: string,
    @Query('seasonId') seasonId?: string,
    @Query('countryId') countryId?: string,
    @Query('groupId') groupId?: string,
    @Query('roundNo') roundNo?: string,
  ) {
    const parsedRound = roundNo != null && roundNo !== '' ? parseBoundedInt(roundNo, 1, 1, 100) : undefined;
    return this.competitionsService.getCompetitionFixtures(parsePositiveBigInt(id, 'ID giải đấu'), {
      seasonId: parseOptionalPositiveBigInt(seasonId, 'ID mùa giải'),
      countryId: parseOptionalPositiveBigInt(countryId, 'ID quốc gia')?.toString(),
      groupId: parseOptionalPositiveBigInt(groupId, 'ID bảng đấu')?.toString(),
      roundNo: parsedRound,
    });
  }

  @Get(':id/history')
  @ApiOperation({ summary: 'Lấy lịch sử các nhà vô địch của giải đấu qua từng mùa giải' })
  @ApiQuery({ name: 'countryId', required: false })
  async getCompetitionHistory(
    @Param('id') id: string,
    @Query('countryId') countryId?: string,
  ) {
    return this.competitionsService.getCompetitionHistory(
      parsePositiveBigInt(id, 'ID giải đấu'),
      parseOptionalPositiveBigInt(countryId, 'ID quốc gia')?.toString(),
    );
  }

  @Get(':id/transfers')
  @ApiOperation({ summary: 'Lấy danh sách các thương vụ chuyển nhượng cầu thủ của các CLB trong giải ở mùa hiện tại' })
  @ApiQuery({ name: 'countryId', required: false })
  @ApiQuery({ name: 'groupId', required: false })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'type', required: false, description: 'ALL | PAID | LOAN | FREE' })
  @ApiQuery({ name: 'sort', required: false, description: 'LATEST | FEE' })
  async getCompetitionTransfers(
    @Param('id') id: string,
    @Query('countryId') countryId?: string,
    @Query('groupId') groupId?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('type') type?: string,
    @Query('sort') sort?: string,
  ) {
    return this.competitionsService.getCompetitionTransfers(
      parsePositiveBigInt(id, 'ID giải đấu'),
      parseOptionalPositiveBigInt(countryId, 'ID quốc gia')?.toString(),
      parseOptionalPositiveBigInt(groupId, 'ID bảng đấu')?.toString(),
      {
        page: page ? Number(page) : undefined,
        limit: limit ? Number(limit) : undefined,
        type,
        sort,
      },
    );
  }

  @Get(':id/managers')
  @ApiOperation({ summary: 'Lấy danh sách biến động HLV trưởng (bổ nhiệm, sa thải, rời ghế) của các CLB trong giải ở mùa hiện tại' })
  @ApiQuery({ name: 'countryId', required: false })
  @ApiQuery({ name: 'groupId', required: false })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'eventType', required: false, description: 'ALL | APPOINTED | SACKED | DEPARTED' })
  async getCompetitionManagers(
    @Param('id') id: string,
    @Query('countryId') countryId?: string,
    @Query('groupId') groupId?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('eventType') eventType?: string,
  ) {
    return this.competitionsService.getCompetitionManagers(
      parsePositiveBigInt(id, 'ID giải đấu'),
      parseOptionalPositiveBigInt(countryId, 'ID quốc gia')?.toString(),
      parseOptionalPositiveBigInt(groupId, 'ID bảng đấu')?.toString(),
      {
        page: page ? Number(page) : undefined,
        limit: limit ? Number(limit) : undefined,
        eventType,
      },
    );
  }

  @Post('initialize-season')
  @UseGuards(AdminAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: '[ADMIN] Khởi tạo mùa giải mới: kích hoạt giải đấu, phân bổ CLB và sinh lịch thi đấu' })
  async initializeSeason(@Body() dto: InitializeSeasonDto) {
    return this.competitionsService.initializeNewSeason(dto);
  }

  @Post('generate-fixtures')
  @UseGuards(AdminAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: '[ADMIN] Tự động bốc thăm và sinh lịch thi đấu (Fixtures) cho các giải đấu trong mùa' })
  async generateFixtures(@Body() dto: GenerateFixturesDto) {
    return this.competitionsService.generateSeasonFixtures(dto);
  }

  @Post('process-season-transition')
  @UseGuards(AdminAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: '[ADMIN] Chuyển giao mùa giải (Season Transition): Thăng/Xuống hạng, Cúp C1/C2 Châu Lục, Lão hóa cầu thủ (+1 tuổi) và tạo mùa mới' })
  async processSeasonTransition(@Body() dto: ProcessSeasonTransitionDto) {
    return this.competitionsService.processSeasonTransition(dto);
  }


  @Post('seasons/:seasonId/award-trophies')
  @UseGuards(AdminAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: '[ADMIN] Tự động quét và trao Cúp & Danh hiệu (club_trophies) cho các CLB cuối mùa giải' })
  async awardSeasonTrophies(@Param('seasonId') seasonId: string) {
    return this.competitionsService.awardSeasonTrophies(parsePositiveBigInt(seasonId, 'ID mùa giải'));
  }


  @Post('matches/:matchId/award-cup-trophy')
  @UseGuards(AdminAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: '[ADMIN] Trao cúp tức thì cho Quán quân và Á quân sau trận Chung kết' })
  async awardCupFinalTrophyImmediate(@Param('matchId') matchId: string) {
    return this.competitionsService.awardCupFinalTrophyImmediate(parsePositiveBigInt(matchId, 'ID trận đấu'));
  }

  @Post('ai-staff-maintenance')
  @UseGuards(AdminAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: '[ADMIN] Chạy thủ công chu kỳ kiểm tra sa thải HLV AI & gửi offer bổ sung nhân sự cho CLB không có chủ' })
  @ApiQuery({ name: 'worldId', required: false, example: '1' })
  @ApiQuery({ name: 'countryId', required: false })
  async runAiStaffMaintenance(
    @Query('worldId') worldId?: string,
    @Query('countryId') countryId?: string,
  ) {
    if (!this.aiStaffLifecycleService) {
      return { skipped: true };
    }
    return this.aiStaffLifecycleService.runDailyMaintenanceForWorld(
      parseOptionalPositiveBigInt(worldId, 'ID thế giới') ?? 1n,
      { countryId: parseOptionalPositiveBigInt(countryId, 'ID quốc gia')?.toString() },
    );
  }

  @Post('ai-player-recruitment')
  @UseGuards(AdminAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: '[ADMIN] Chạy thủ công chu kỳ quét thiếu vị trí & gửi offer cầu thủ tự do cho CLB AI' })
  @ApiQuery({ name: 'worldId', required: false, example: '1' })
  @ApiQuery({ name: 'countryId', required: false })
  async runAiPlayerRecruitment(
    @Query('worldId') worldId?: string,
    @Query('countryId') countryId?: string,
  ) {
    if (!this.aiPlayerRecruitmentService) {
      return { skipped: true };
    }
    return this.aiPlayerRecruitmentService.runDailyRecruitmentForWorld(
      parseOptionalPositiveBigInt(worldId, 'ID thế giới') ?? 1n,
      { countryId: parseOptionalPositiveBigInt(countryId, 'ID quốc gia')?.toString() },
    );
  }

  @Post('ai-market-shopping')
  @UseGuards(AdminAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: '[ADMIN] Chạy thủ công chu kỳ 30p chọn 10 CLB AI tài chính ổn để tìm mua cầu thủ phù hợp sơ đồ HLV' })
  @ApiQuery({ name: 'worldId', required: false, example: '1' })
  @ApiQuery({ name: 'countryId', required: false })
  async runAiMarketShopping(
    @Query('worldId') worldId?: string,
    @Query('countryId') countryId?: string,
  ) {
    if (!this.aiMarketShoppingService) {
      return { skipped: true };
    }
    return this.aiMarketShoppingService.runShoppingTickForWorld(
      parseOptionalPositiveBigInt(worldId, 'ID thế giới') ?? 1n,
      { countryId: parseOptionalPositiveBigInt(countryId, 'ID quốc gia')?.toString() },
    );
  }

  @Post('ai-elite-training')
  @UseGuards(AdminAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: '[ADMIN] Chạy thủ công buổi tập luyện hằng ngày cho các CLB Elite AI' })
  @ApiQuery({ name: 'worldId', required: false, example: '1' })
  @ApiQuery({ name: 'countryId', required: false })
  async runAiEliteTraining(
    @Query('worldId') worldId?: string,
    @Query('countryId') countryId?: string,
  ) {
    if (!this.aiDailyTrainingService) {
      return { skipped: true };
    }
    return this.aiDailyTrainingService.runDailyTrainingForWorld(
      parseOptionalPositiveBigInt(worldId, 'ID thế giới') ?? 1n,
      { countryId: parseOptionalPositiveBigInt(countryId, 'ID quốc gia')?.toString() },
    );
  }

}
