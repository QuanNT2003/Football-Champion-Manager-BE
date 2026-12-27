import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

const POSITIVE_ID_REGEX = /^[1-9]\d{0,19}$/;

export class TacticPositionDto {
  @ApiPropertyOptional({ description: 'ID vị trí trên sơ đồ', example: '1' })
  @IsString()
  @Matches(POSITIVE_ID_REGEX, { message: 'formationPositionId không hợp lệ' })
  formationPositionId: string;

  @ApiPropertyOptional({ description: 'ID cầu thủ được bố trí; null nếu vị trí trống', example: '25', nullable: true })
  @IsOptional()
  @IsString()
  @Matches(POSITIVE_ID_REGEX, { message: 'playerId không hợp lệ' })
  playerId?: string | null;

  @ApiPropertyOptional({ description: 'Vai trò chuyên biệt (Inverted Wing Back, Target Man...)', example: 'POACHER' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  role?: string;

  @ApiPropertyOptional({ description: 'Nhiệm vụ (Attack, Support, Defend)', example: 'ATTACK' })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  duty?: string;

  @ApiPropertyOptional({ type: [String], description: 'Mã chỉ dẫn cho vị trí; [] để xóa, bỏ qua để giữ nguyên' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(12)
  @IsString({ each: true })
  instructions?: string[];
}

export class TacticSubstituteDto {
  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsString()
  @Matches(POSITIVE_ID_REGEX, { message: 'playerId dự bị không hợp lệ' })
  playerId?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(9)
  orderNo?: number;
}

export class UpdateTacticDto {
  @ApiPropertyOptional({ enum: ['FIRST_TEAM', 'RESERVES', 'YOUTH_U19', 'YOUTH_U21'] })
  @IsOptional()
  @IsString()
  @IsIn(['FIRST_TEAM', 'RESERVES', 'YOUTH_U19', 'YOUTH_U21'])
  squadType?: string;

  @ApiPropertyOptional({ description: 'ID sơ đồ chiến thuật (4-3-3, 4-2-3-1...)', example: '1' })
  @IsOptional()
  @IsString()
  @Matches(POSITIVE_ID_REGEX, { message: 'formationId không hợp lệ' })
  formationId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(100)
  name?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(50)
  mentality?: string;

  @ApiPropertyOptional({ description: 'Phong cách chơi bóng', example: 'TIKI_TAKA' })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  tacticalStyle?: string;

  @ApiPropertyOptional({ description: 'Nhịp độ trận đấu (0 - 100)', example: 50 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  tempo?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(50)
  passingStyle?: string;

  @ApiPropertyOptional({ description: 'Khổ rộng đội hình (0 - 100)', example: 50 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  width?: number;

  @ApiPropertyOptional({ description: 'Cường độ áp sát pressing (0 - 100)', example: 50 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  pressingIntensity?: number;

  @ApiPropertyOptional({ description: 'Độ cao khối đội hình phòng ngự (0 - 100)', example: 50 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  defensiveLine?: number;

  @ApiPropertyOptional({ type: [TacticSubstituteDto] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(9)
  @ValidateNested({ each: true })
  @Type(() => TacticSubstituteDto)
  substitutes?: TacticSubstituteDto[];

  @ApiPropertyOptional({ description: 'Danh sách 11 vị trí ra sân', type: [TacticPositionDto] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(11)
  @ValidateNested({ each: true })
  @Type(() => TacticPositionDto)
  positions?: TacticPositionDto[];
}
