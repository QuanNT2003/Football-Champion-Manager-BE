import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean, IsInt, IsOptional, IsString, Matches, Max, Min } from 'class-validator';

const POSITIVE_ID_REGEX = /^[1-9]\d{0,19}$/;

export class ProcessSeasonTransitionDto {
  @ApiProperty({ description: 'ID World (mặc định 1)', example: '1', required: false })
  @IsOptional()
  @IsString()
  @Matches(POSITIVE_ID_REGEX, { message: 'worldId phải là số nguyên dương hợp lệ' })
  worldId?: string;

  @ApiProperty({ description: 'ID mùa giải vừa kết thúc cần xử lý (nếu trống sẽ lấy mùa ACTIVE hiện tại)', example: '1', required: false })
  @IsOptional()
  @IsString()
  @Matches(POSITIVE_ID_REGEX, { message: 'completedSeasonId phải là số nguyên dương hợp lệ' })
  completedSeasonId?: string;

  @ApiProperty({ description: 'Số mùa giải mới tiếp theo (ví dụ: 2)', example: 2, required: false })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(10000)
  newSeasonNumber?: number;

  @ApiProperty({ description: 'Có tự động tăng 1 tuổi cho toàn bộ cầu thủ không', example: true, required: false })
  @IsOptional()
  @IsBoolean()
  agePlayers?: boolean;

  @ApiProperty({ description: 'Có tự động khởi tạo mùa mới và sinh lịch đấu luôn không', example: true, required: false })
  @IsOptional()
  @IsBoolean()
  initializeNewSeason?: boolean;

  @ApiProperty({ description: 'Chỉ xử lý cho 1 quốc gia cụ thể (nếu test)', example: '114', required: false })
  @IsOptional()
  @IsString()
  @Matches(POSITIVE_ID_REGEX, { message: 'countryId phải là số nguyên dương hợp lệ' })
  countryId?: string;

  @ApiProperty({ description: 'Xử lý giải nghệ cho toàn bộ cầu thủ & nhân sự trong world (CLB user, CLB AI và tự do)', example: true, required: false })
  @IsOptional()
  @IsBoolean()
  processRetirements?: boolean;

  @ApiProperty({ description: 'Xử lý hợp đồng hết hạn, trả cầu thủ mượn, gia hạn/xả hợp đồng CLB AI', example: true, required: false })
  @IsOptional()
  @IsBoolean()
  processContracts?: boolean;

  @ApiProperty({ description: 'Xử lý xóa / đóng lịch sử án phạt thẻ mùa cũ (player_suspensions)', example: true, required: false })
  @IsOptional()
  @IsBoolean()
  processSuspensions?: boolean;

  @ApiProperty({ description: 'Phát thưởng thành tích thứ hạng cho CLB và tổng kết mục tiêu', example: true, required: false })
  @IsOptional()
  @IsBoolean()
  distributeFinances?: boolean;

  @ApiProperty({ description: 'Trao giải thưởng cá nhân Day 39 (Chiếc giày vàng, Vua kiến tạo, Găng tay vàng, Cầu thủ xuất sắc nhất)', example: true, required: false })
  @IsOptional()
  @IsBoolean()
  processAwards?: boolean;

  @ApiProperty({ description: 'Tự động duy trì CLB không có chủ (đôn U21, sinh cầu thủ trẻ mới khi hụt, bổ sung nhân sự & tài trợ cơ bản)', example: true, required: false })
  @IsOptional()
  @IsBoolean()
  maintainAiClubs?: boolean;
}

