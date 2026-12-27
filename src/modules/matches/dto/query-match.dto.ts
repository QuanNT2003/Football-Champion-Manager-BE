import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsInt, IsOptional, IsString, Matches, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';

export class QueryMatchDto {
  @ApiPropertyOptional({ example: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100000)
  page?: number = 1;

  @ApiPropertyOptional({ example: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 20;

  @ApiPropertyOptional({ description: 'Lọc các trận của một CLB' })
  @IsOptional()
  @IsString()
  @Matches(/^[1-9]\d{0,19}$/, { message: 'clubId không hợp lệ' })
  clubId?: string;

  @ApiPropertyOptional({ description: 'Lọc theo mùa giải' })
  @IsOptional()
  @IsString()
  @Matches(/^[1-9]\d{0,19}$/, { message: 'seasonId không hợp lệ' })
  seasonId?: string;

  @ApiPropertyOptional({ description: 'Lọc theo ngày thi đấu của mùa (1 - 40)' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  seasonDay?: number;

  @ApiPropertyOptional({ description: 'Trạng thái trận đấu (SCHEDULED, PLAYING, FINISHED, COMPLETED)', enum: ['SCHEDULED', 'PLAYING', 'FINISHED', 'COMPLETED'] })
  @IsOptional()
  @IsString()
  @IsIn(['SCHEDULED', 'PLAYING', 'FINISHED', 'COMPLETED'])
  status?: string;
}
