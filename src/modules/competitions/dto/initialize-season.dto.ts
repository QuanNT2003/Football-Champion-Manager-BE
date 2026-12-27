import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean, IsInt, IsOptional, IsString, Matches, Max, Min } from 'class-validator';

const POSITIVE_ID_REGEX = /^[1-9]\d{0,19}$/;

export class InitializeSeasonDto {
  @ApiProperty({ description: 'ID World (mặc định 1)', example: '1', required: false })
  @IsOptional()
  @IsString()
  @Matches(POSITIVE_ID_REGEX, { message: 'worldId phải là số nguyên dương hợp lệ' })
  worldId?: string;

  @ApiProperty({ description: 'Số mùa giải tiếp theo cần tạo (nếu để trống sẽ tự động lấy Season hiện tại + 1)', example: 2, required: false })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(10000)
  seasonNumber?: number;

  @ApiProperty({ description: 'Có tự động sinh toàn bộ lịch thi đấu (Fixtures) cho mùa mới không', example: true, required: false })
  @IsOptional()
  @IsBoolean()
  autoGenerateFixtures?: boolean;

  @ApiProperty({ description: 'ID quốc gia cụ thể (nếu chỉ muốn khởi tạo giải cho 1 nước)', example: '1', required: false })
  @IsOptional()
  @IsString()
  @Matches(POSITIVE_ID_REGEX, { message: 'countryId phải là số nguyên dương hợp lệ' })
  countryId?: string;
}
