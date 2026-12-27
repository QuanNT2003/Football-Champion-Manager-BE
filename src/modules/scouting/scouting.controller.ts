import { Body, Controller, Get, Param, Post, Query, UseGuards, BadRequestException } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser, AuthUser } from '../../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { parsePositiveBigInt } from '../../common/pipes/parse-bigint.pipe';
import { ScoutingService } from './scouting.service';

@ApiTags('Tuyển trạch')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('scouting/club/:clubId')
export class ScoutingController {
  constructor(private readonly service: ScoutingService) {}
  private id(value: string) {
    return parsePositiveBigInt(value, 'ID CLB');
  }
  @Get()
  overview(@CurrentUser() user: AuthUser, @Param('clubId') clubId: string, @Query('page') page = '1') {
    const number = Number(page);
    if (!Number.isSafeInteger(number) || number < 1 || number > 100000) throw new BadRequestException('Trang không hợp lệ');
    return this.service.overview(BigInt(user.id), this.id(clubId), number);
  }
  @Post('assignments')
  start(@CurrentUser() user: AuthUser, @Param('clubId') clubId: string, @Body() body: { staffId?: string; filters?: unknown }) {
    return this.service.start(BigInt(user.id), this.id(clubId), body);
  }
}
