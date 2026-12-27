import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsNotEmpty, IsOptional, IsString, IsNumber, IsInt, Matches, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';

export class MakeStaffOfferDto {
  @ApiProperty({ description: 'ID của nhân sự cần tuyển mộ', example: '259' })
  @IsNotEmpty({ message: 'Thiếu thông tin staff_id của nhân sự' })
  @IsString()
  @Matches(/^[1-9]\d{0,19}$/, { message: 'ID nhân sự không hợp lệ' })
  staff_id: string;

  @ApiPropertyOptional({ description: 'ID CLB gửi đề nghị (luôn lấy theo JWT đã xác thực)', example: '1' })
  @IsOptional()
  @IsString()
  @Matches(/^[1-9]\d{0,19}$/, { message: 'ID CLB không hợp lệ' })
  club_id?: string;

  @ApiPropertyOptional({ description: 'Vai trò đề xuất (HEAD_COACH, ASSISTANT_COACH, v.v.)', example: 'HEAD_COACH' })
  @IsOptional()
  @IsString()
  role_offered?: string;

  @ApiPropertyOptional({ description: 'Mức lương tuần đề xuất', example: 35000 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(100_000_000)
  proposed_wage?: number;

  @ApiPropertyOptional({ description: 'Số năm hợp đồng', example: 2 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5)
  contract_years?: number;

  @ApiPropertyOptional({ description: 'Phí lót tay ký hợp đồng', example: 50000 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(10_000_000_000)
  signing_bonus?: number;

  @ApiPropertyOptional({ description: 'Phí bồi thường trả cho CLB chủ quản khi nhân sự đang có hợp đồng', example: 250000 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(10_000_000_000)
  compensation_fee?: number;
}
