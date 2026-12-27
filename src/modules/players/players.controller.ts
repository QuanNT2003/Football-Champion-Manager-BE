import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Param,
  Put,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { PlayersService } from './players.service';
import { JwtAuthGuard } from '@/common/guards/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '@/common/guards/optional-jwt-auth.guard';
import { CurrentUser, AuthUser } from '@/common/decorators/current-user.decorator';
import { parseOptionalPositiveBigInt, parsePositiveBigInt } from '@/common/pipes/parse-bigint.pipe';
import { PlayerEditService } from './player-edit.service';
import { EditPlayerDto } from './dto/edit-player.dto';

import { UpdateListingDto, QueryPlayerDto, MoveSquadDto } from './dto';

@ApiTags('Cầu Thủ & Đội Hình')
@Controller('players')
export class PlayersController {
  constructor(private readonly playersService: PlayersService, private readonly playerEditService: PlayerEditService) {}

  @Get(':id/edit-options')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Lấy thông tin chỉnh sửa cầu thủ và số áo trong cùng đội' })
  getEditOptions(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.playerEditService.getOptions(parsePositiveBigInt(user.id, 'ID người dùng'), parsePositiveBigInt(id, 'ID cầu thủ'));
  }

  @Put(':id/profile')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Đổi số áo miễn phí, chân thuận/chiều cao/cân nặng 50 Gold mỗi mục' })
  editProfile(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: EditPlayerDto) {
    return this.playerEditService.update(parsePositiveBigInt(user.id, 'ID người dùng'), parsePositiveBigInt(id, 'ID cầu thủ'), body);
  }

  @Get()
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOperation({ summary: 'Tìm kiếm cầu thủ với phân trang và bộ lọc' })
  @ApiQuery({ name: 'page', required: false, example: 1 })
  @ApiQuery({ name: 'limit', required: false, example: 20 })
  @ApiQuery({ name: 'search', required: false, example: 'Lionel' })
  @ApiQuery({ name: 'clubId', required: false })
  @ApiQuery({ name: 'nationalityId', required: false })
  @ApiQuery({ name: 'squadType', required: false, example: 'FIRST_TEAM' })
  @ApiQuery({ name: 'worldId', required: false })
  async getPlayers(@Query() query: QueryPlayerDto, @Query('worldId') worldId?: string) {
    return this.playersService.getPlayers(
      query.page || 1,
      query.limit || 20,
      query.search,
      query.clubId,
      query.nationalityId,
      query.squadType,
      parseOptionalPositiveBigInt(worldId, 'ID thế giới') ?? 1n,
    );
  }

  @Get('club/:clubId/squad')
  @ApiOperation({ summary: 'Lấy toàn bộ danh sách đội hình của một CLB' })
  @ApiQuery({ name: 'squadType', required: false, enum: ['FIRST_TEAM', 'RESERVES', 'YOUTH_U19', 'YOUTH_U21'] })
  async getClubSquad(
    @Param('clubId') clubId: string,
    @Query('squadType') squadType?: string,
  ) {
    return this.playersService.getClubSquad(parsePositiveBigInt(clubId, 'ID CLB'), squadType);
  }

  @Get('play-styles')
  @ApiOperation({ summary: 'Danh mục phong cách theo ID, lọc theo vị trí' })
  @ApiQuery({ name: 'positionId', required: false, description: 'ID từ bảng positions' })
  getPlayStyles(@Query('positionId') positionId?: string) {
    return this.playersService.getPlayStyles(positionId);
  }

  @Get(':id')
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOperation({ summary: 'Lấy chi tiết hồ sơ, chỉ số, hợp đồng và tình trạng cầu thủ' })
  @ApiQuery({ name: 'viewerClubId', required: false, description: 'Tương thích client cũ; quyền xem nội bộ được xác định từ JWT đã xác thực' })
  async getPlayerById(
    @Param('id') id: string,
    @Query('viewerClubId') _viewerClubId?: string,
    @CurrentUser() user?: AuthUser,
  ) {
    return this.playersService.getPlayerById(
      parsePositiveBigInt(id, 'ID cầu thủ'),
      user?.clubId ? parsePositiveBigInt(user.clubId, 'ID CLB') : undefined,
    );
  }

  @Put(':id/transfer-listing')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Đổi trạng thái rao bán / cho mượn và giá yêu cầu của cầu thủ' })
  async updateTransferListing(
    @Request() req: any,
    @Param('id') id: string,
    @Body() body: UpdateListingDto,
  ) {
    const userClubId = parseOptionalPositiveBigInt(req.user?.clubId, 'ID CLB');
    if (!userClubId) {
      throw new ForbiddenException('Bạn cần quản lý một CLB để niêm yết cầu thủ');
    }
    return this.playersService.updateTransferListing(
      parsePositiveBigInt(id, 'ID cầu thủ'),
      body.isTransferListed,
      body.isLoanListed,
      body.askingPrice,
      userClubId,
    );
  }

  @Put(':id/squad')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Chuyển cầu thủ lên đội 1 hoặc xuống đội trẻ và tự fill số áo còn trống' })
  async updatePlayerSquad(
    @Request() req: any,
    @Param('id') id: string,
    @Body() body: MoveSquadDto,
  ) {
    const userClubId = parseOptionalPositiveBigInt(req.user?.clubId, 'ID CLB');
    if (!userClubId) {
      throw new ForbiddenException('Bạn cần quản lý một CLB để điều chuyển đội hình');
    }
    return this.playersService.updatePlayerSquad(
      parsePositiveBigInt(id, 'ID cầu thủ'),
      body.squadType,
      body.squadNumber,
      userClubId,
    );
  }
}

