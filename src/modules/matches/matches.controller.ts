import {
  Controller,
  Get,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { MatchesService } from './matches.service';
import { AdminAuthGuard } from '@/common/guards/admin-auth.guard';
import {
  parseBoundedInt,
  parseOptionalPositiveBigInt,
  parsePositiveBigInt,
} from '@/common/pipes/parse-bigint.pipe';
import { QueryMatchDto } from './dto';

@ApiTags('Trận Đấu & Match Engine')
@Controller('matches')
export class MatchesController {
  constructor(private readonly matchesService: MatchesService) {}

  @Get()
  @ApiOperation({ summary: 'Lấy danh sách lịch thi đấu & kết quả' })
  async getMatches(@Query() query: QueryMatchDto) {
    return this.matchesService.getMatches(
      parseBoundedInt(query.page, 1, 1, 100000),
      parseBoundedInt(query.limit, 20, 1, 100),
      parseOptionalPositiveBigInt(query.clubId, 'ID CLB')?.toString(),
      parseOptionalPositiveBigInt(query.seasonId, 'ID mùa giải')?.toString(),
      query.seasonDay !== undefined ? parseBoundedInt(query.seasonDay, 1, 1, 100) : undefined,
      query.status,
    );
  }

  @Get(':id')
  @ApiOperation({ summary: 'Lấy chi tiết trận đấu, diễn biến sự kiện, tỷ số và doanh thu vé' })
  async getMatchById(@Param('id') id: string) {
    return this.matchesService.getMatchById(parsePositiveBigInt(id, 'ID trận đấu'));
  }

  @Post(':id/simulate')
  @UseGuards(AdminAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: '[ADMIN] Kích hoạt bộ mô phỏng trận đấu (Match Simulation Engine)' })
  async simulateMatch(@Param('id') id: string) {
    return this.matchesService.simulate(parsePositiveBigInt(id, 'ID trận đấu'));
  }
}
