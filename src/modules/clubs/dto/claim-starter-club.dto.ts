import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsNotEmpty, IsString, Matches, Max, Min } from 'class-validator';

export class ClaimStarterClubDto {
  @ApiProperty({ description: 'ID của Quốc gia đã chọn', example: '1' })
  @IsNotEmpty()
  @IsString()
  @Matches(/^[1-9]\d{0,19}$/, { message: 'ID quốc gia không hợp lệ' })
  countryId: string;

  @ApiProperty({ description: 'Tier giải đấu khởi nghiệp (3 hoặc 4)', example: 3 })
  @IsNotEmpty()
  @Type(() => Number)
  @IsInt()
  @Min(3)
  @Max(4)
  tier: number;
}
