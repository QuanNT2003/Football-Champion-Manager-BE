import {
  Body,
  Controller,
  Get,
  Header,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthService } from './auth.service';
import { RegisterDto, LoginDto, GoogleLoginDto } from './dto/auth.dto';
import { GoogleAuthService } from './google-auth.service';
import { JwtAuthGuard } from '@/common/guards/jwt-auth.guard';
import { AuthRateLimitGuard } from '@/common/guards/rate-limit.guard';
import { CurrentUser, AuthUser } from '@/common/decorators/current-user.decorator';

@ApiTags('Auth & HLV')
@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService, private readonly googleAuth: GoogleAuthService) {}

  @Get('google/config')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Client ID công khai và nonce ngắn hạn cho nút Google' })
  googleConfig() { return this.googleAuth.getConfig(); }

  @Post('google')
  @UseGuards(AuthRateLimitGuard)
  @ApiOperation({ summary: 'Đăng nhập, đăng ký hoặc liên kết tài khoản bằng Google ID token' })
  googleLogin(@Body() dto: GoogleLoginDto) { return this.googleAuth.login(dto); }

  @Post('register')
  @UseGuards(AuthRateLimitGuard)
  @ApiOperation({ summary: 'Đăng ký tài khoản Huấn Luyện Viên mới' })
  async register(@Body() dto: RegisterDto) {
    return this.authService.register(dto);
  }

  @Post('login')
  @UseGuards(AuthRateLimitGuard)
  @ApiOperation({ summary: 'Đăng nhập và nhận JWT token' })
  async login(@Body() dto: LoginDto) {
    return this.authService.login(dto);
  }

  @Get('me')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Lấy thông tin tài khoản và CLB đang quản lý' })
  async getProfile(@CurrentUser() user: AuthUser) {
    return this.authService.getProfile(BigInt(user.id));
  }
}
