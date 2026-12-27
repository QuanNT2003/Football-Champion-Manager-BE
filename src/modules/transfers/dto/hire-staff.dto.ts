import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsNotEmpty, IsOptional, IsString, Matches } from 'class-validator';

export class HireStaffDto {
  @ApiPropertyOptional({ description: 'ID CLB tuyển dụng (luôn lấy theo JWT đã xác thực)', example: '1' })
  @IsOptional()
  @IsString()
  @Matches(/^[1-9]\d{0,19}$/, { message: 'ID CLB không hợp lệ' })
  clubId?: string;

  @ApiProperty({ description: 'ID nhân viên tự do được tuyển dụng', example: '12' })
  @IsNotEmpty()
  @IsString()
  @Matches(/^[1-9]\d{0,19}$/, { message: 'ID nhân sự không hợp lệ' })
  staffId: string;
}
