import { Controller, Get, NotFoundException, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { IndividualAwardsService } from './individual-awards.service';
import { JwtAuthGuard } from '@/common/guards/jwt-auth.guard';
import { AdminAuthGuard } from '@/common/guards/admin-auth.guard';
import { CurrentUser, AuthUser } from '@/common/decorators/current-user.decorator';
import {
  parseOptionalPositiveBigInt,
  parsePositiveBigInt,
} from '@/common/pipes/parse-bigint.pipe';
import { PrismaService } from '@/prisma/prisma.service';

@ApiTags('Giải Thưởng Cá Nhân')
@Controller('awards')
export class AwardsController {
  constructor(
    private readonly awardsService: IndividualAwardsService,
    private readonly prisma: PrismaService,
  ) {}

  @Get('catalog')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Lấy danh sách bộ lọc giải thưởng toàn cầu và Đội hình tiêu biểu' })
  getCatalog() {
    return this.awardsService.getCatalog();
  }

  @Get('world-xi')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Lấy Đội hình tiêu biểu FIFPro World XI (mùa hiện tại hoặc mùa lịch sử)' })
  @ApiQuery({ name: 'seasonId', required: false })
  @ApiQuery({ name: 'worldId', required: false })
  async getWorldXi(
    @CurrentUser() user: AuthUser,
    @Query('seasonId') seasonId?: string,
    @Query('worldId') worldId?: string,
  ) {
    const resolvedWorldId = await this.awardsService.resolveWorldId(
      user,
      parseOptionalPositiveBigInt(worldId, 'ID thế giới'),
    );
    const parsedSeasonId = parseOptionalPositiveBigInt(seasonId, 'ID mùa giải');
    return this.awardsService.getWorldXi(resolvedWorldId, parsedSeasonId);
  }

  @Get('competition-history')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Lấy lịch sử Top 1 (Ghi bàn, Kiến tạo, Best Player) theo mùa của 1 giải đấu' })
  @ApiQuery({ name: 'competitionId', required: false })
  @ApiQuery({ name: 'countryId', required: false })
  @ApiQuery({ name: 'competitionName', required: false })
  @ApiQuery({ name: 'worldId', required: false })
  async getCompetitionHistory(
    @CurrentUser() user: AuthUser,
    @Query('competitionId') competitionId?: string,
    @Query('countryId') countryId?: string,
    @Query('competitionName') competitionName?: string,
    @Query('worldId') worldId?: string,
  ) {
    const resolvedWorldId = await this.awardsService.resolveWorldId(
      user,
      parseOptionalPositiveBigInt(worldId, 'ID thế giới'),
    );
    const boundedCompetitionName = competitionName ? competitionName.trim().slice(0, 150) : undefined;
    return this.awardsService.getCompetitionAwardsHistory(resolvedWorldId, {
      competitionId: parseOptionalPositiveBigInt(competitionId, 'ID giải đấu'),
      countryId: parseOptionalPositiveBigInt(countryId, 'ID quốc gia'),
      competitionName: boundedCompetitionName,
    });
  }

  @Get(':code/overview')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Lấy Top 3 mùa hiện tại và bảng lịch sử Top 1/2/3 theo mùa của 1 giải thưởng toàn cầu' })
  @ApiQuery({ name: 'worldId', required: false })
  async getAwardOverview(
    @CurrentUser() user: AuthUser,
    @Param('code') code: string,
    @Query('worldId') worldId?: string,
  ) {
    const resolvedWorldId = await this.awardsService.resolveWorldId(
      user,
      parseOptionalPositiveBigInt(worldId, 'ID thế giới'),
    );
    return this.awardsService.getAwardOverview(resolvedWorldId, code);
  }

  @Post('seasons/:seasonId/recalculate')
  @UseGuards(AdminAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: '[ADMIN] Tính toán lại và ghi nhận giải thưởng cá nhân cho một mùa giải đã hoàn tất' })
  async recalculateSeasonAwards(@Param('seasonId') seasonId: string) {
    const parsedSeasonId = parsePositiveBigInt(seasonId, 'ID mùa giải');
    const season = await this.prisma.seasons.findUnique({ where: { id: parsedSeasonId } });
    if (!season) {
      throw new NotFoundException(`Không tìm thấy mùa giải #${seasonId}`);
    }
    return this.awardsService.processSeasonAwards(season.world_id, season, {
      replaceExisting: true,
    });
  }
}
