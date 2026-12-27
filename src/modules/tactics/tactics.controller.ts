import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Param,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { TacticsService } from './tactics.service';
import { JwtAuthGuard } from '@/common/guards/jwt-auth.guard';
import { AuthUser, CurrentUser } from '@/common/decorators/current-user.decorator';
import { parsePositiveBigInt } from '@/common/pipes/parse-bigint.pipe';
import { TacticPositionDto, TacticSubstituteDto, UpdateTacticDto } from './dto/update-tactic.dto';

export { TacticPositionDto, TacticSubstituteDto, UpdateTacticDto };

const VALID_SQUAD_TYPES = new Set(['FIRST_TEAM', 'RESERVES', 'YOUTH_U19', 'YOUTH_U21']);

function validateSquadType(value?: string): string {
  const squadType = value || 'FIRST_TEAM';
  if (!VALID_SQUAD_TYPES.has(squadType)) {
    throw new BadRequestException('Tuyến đội bóng (squad_type) không hợp lệ');
  }
  return squadType;
}

@ApiTags('Chiến Thuật & Sơ Đồ Thi Đấu')
@Controller('tactics')
export class TacticsController {
  constructor(private readonly tacticsService: TacticsService) {}

  @Get('formations')
  @ApiOperation({ summary: 'Lấy danh sách các sơ đồ đội hình mẫu (4-3-3, 4-2-3-1, 3-5-2...)' })
  async getFormations() {
    return this.tacticsService.getFormations();
  }

  @Get('instructions')
  @ApiOperation({ summary: 'Lấy từ điển chỉ đạo chiến thuật' })
  async getInstructions() {
    return this.tacticsService.getTacticalInstructions();
  }

  @Get('club/:clubId')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Lấy chiến thuật hiện tại và đội hình theo tuyến đội (Đội 1 / U21) của CLB' })
  @ApiQuery({ name: 'squad_type', required: false, enum: ['FIRST_TEAM', 'RESERVES', 'YOUTH_U19', 'YOUTH_U21'] })
  async getClubTactic(
    @CurrentUser() user: AuthUser,
    @Param('clubId') clubId: string,
    @Query('squad_type') squadType?: string,
  ) {
    const targetClubId = parsePositiveBigInt(clubId, 'ID CLB');
    if (user.role !== 'ADMIN' && user.clubId !== targetClubId.toString()) {
      throw new ForbiddenException('Bạn chỉ có thể xem sơ đồ chiến thuật của CLB mình');
    }
    return this.tacticsService.getClubTactic(targetClubId, validateSquadType(squadType));
  }

  @Put('club/:clubId')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Cập nhật chiến thuật, phong cách chơi và vị trí ra sân' })
  @ApiQuery({ name: 'squad_type', required: false, enum: ['FIRST_TEAM', 'RESERVES', 'YOUTH_U19', 'YOUTH_U21'] })
  async updateClubTactic(
    @CurrentUser() user: AuthUser,
    @Param('clubId') clubId: string,
    @Body() dto: UpdateTacticDto,
    @Query('squad_type') squadType?: string,
  ) {
    const targetClubId = parsePositiveBigInt(clubId, 'ID CLB');
    if (user.role !== 'ADMIN' && user.clubId !== targetClubId.toString()) {
      throw new ForbiddenException('Bạn chỉ có thể chỉnh sửa chiến thuật của CLB mình');
    }
    const finalSquadType = validateSquadType(squadType || dto.squadType);
    return this.tacticsService.updateClubTactic(targetClubId, dto, finalSquadType);
  }
}
