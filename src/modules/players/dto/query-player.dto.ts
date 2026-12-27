import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsInt, IsOptional, IsString, Matches, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';

export class QueryPlayerDto {
  @ApiPropertyOptional({ example: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @ApiPropertyOptional({ example: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 20;

  @ApiPropertyOptional({ description: 'Từ khóa tìm kiếm theo tên cầu thủ' })
  @IsOptional()
  @IsString()
  search?: string;

  @ApiPropertyOptional({ description: 'Lọc theo ID CLB chủ quản' })
  @IsOptional()
  @IsString()
  @Matches(/^[1-9]\d{0,19}$/)
  clubId?: string;

  @ApiPropertyOptional({ description: 'Lọc theo ID quốc tịch' })
  @IsOptional()
  @IsString()
  @Matches(/^[1-9]\d{0,19}$/)
  nationalityId?: string;

  @ApiPropertyOptional({ description: 'Loại đội hình (FIRST_TEAM, RESERVES, YOUTH_U19, YOUTH_U21)' })
  @IsOptional()
  @IsIn(['FIRST_TEAM', 'RESERVES', 'YOUTH_U19', 'YOUTH_U21'])
  squadType?: string;
}
