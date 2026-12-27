import { ApiProperty } from '@nestjs/swagger';
import { IsEmail, IsNotEmpty, IsString, MinLength, MaxLength, IsOptional } from 'class-validator';

export class RegisterDto {
  @ApiProperty({ example: 'manager_quan', description: 'Tên đăng nhập của HLV' })
  @IsString()
  @IsNotEmpty()
  @MinLength(3)
  @MaxLength(100)
  username: string;

  @ApiProperty({ example: 'quan@footballchampion.com', description: 'Email tài khoản' })
  @IsEmail()
  @IsNotEmpty()
  @MaxLength(255)
  email: string;

  @ApiProperty({ example: 'Pass123456@', description: 'Mật khẩu' })
  @IsString()
  @IsNotEmpty()
  @MinLength(6)
  @MaxLength(72)
  password: string;
}

export class LoginDto {
  @ApiProperty({ example: 'manager_quan', description: 'Tên đăng nhập hoặc email' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  usernameOrEmail: string;

  @ApiProperty({ example: 'Pass123456@', description: 'Mật khẩu' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(72)
  password: string;
}

export class GoogleLoginDto {
  @ApiProperty({ description: 'Google ID token từ Google Identity Services' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(12000)
  credential: string;

  @ApiProperty({ description: 'Nonce nhận từ GET /auth/google/config' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  nonce: string;

  @ApiProperty({ required: false, description: 'Mật khẩu tài khoản game hiện tại khi liên kết email đã đăng ký' })
  @IsOptional()
  @IsString()
  @MaxLength(256)
  localPassword?: string;
}
