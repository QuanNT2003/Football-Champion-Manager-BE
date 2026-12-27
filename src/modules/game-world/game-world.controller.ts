import { Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { GameWorldService } from './game-world.service';
import { AdminAuthGuard } from '@/common/guards/admin-auth.guard';
import { parsePositiveBigInt } from '@/common/pipes/parse-bigint.pipe';

@ApiTags('Game World & Timeline')
@Controller('game-worlds')
export class GameWorldController {
  constructor(private readonly gameWorldService: GameWorldService) {}

  @Get()
  @ApiOperation({ summary: 'Lấy danh sách các máy chủ / Game Worlds' })
  async getWorlds() {
    return this.gameWorldService.getWorlds();
  }

  @Get(':id/timeline')
  @ApiOperation({ summary: 'Lấy thông tin tiến độ mùa giải (Season Timeline) của World' })
  async getTimeline(@Param('id') id: string) {
    return this.gameWorldService.getCurrentTimeline(parsePositiveBigInt(id, 'ID thế giới'));
  }

  @Post(':id/advance-day')
  @UseGuards(AdminAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: '[ADMIN] Chuyển sang ngày tiếp theo của mùa giải (Advance Day loop)' })
  async advanceDay(@Param('id') id: string) {
    return this.gameWorldService.advanceDay(parsePositiveBigInt(id, 'ID thế giới'));
  }

  @Post(':id/trigger-day1-auto')
  @UseGuards(AdminAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: '[ADMIN] Kích hoạt kiểm tra tự động hóa Day 1: tự động sinh giải đấu và lịch thi đấu' })
  async triggerDay1Auto(@Param('id') id: string) {
    const worldId = parsePositiveBigInt(id, 'ID thế giới');
    await this.gameWorldService.checkAndTriggerDay1AutoGeneration(worldId);
    return { success: true, message: 'Đã hoàn tất quy trình tự động hóa Day 1 cho World ' + worldId.toString() };
  }

}
