import {
  BadRequestException,
  ConflictException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from '@/prisma/prisma.service';
import { RegisterDto, LoginDto } from './dto/auth.dto';
import * as bcrypt from 'bcrypt';
import { users } from '@prisma/client';

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
  ) {}

  async register(dto: RegisterDto) {
    const username = dto.username.trim();
    const email = dto.email.trim().toLowerCase();

    const existing = await this.prisma.users.findFirst({
      where: {
        OR: [{ username }, { email }],
      },
    });

    if (existing) {
      if (existing.username === username) {
        throw new ConflictException('Tên đăng nhập đã được sử dụng');
      }
      throw new ConflictException('Email này đã được đăng ký');
    }

    const saltRounds = 10;
    const passwordHash = await bcrypt.hash(dto.password, saltRounds);

    let user: users;
    try {
      user = await this.prisma.users.create({
        data: {
          username,
          email,
          password_hash: passwordHash,
          role: 'USER',
          status: 'ACTIVE',
        },
      });
    } catch (error: any) {
      if (error?.code === 'P2002') {
        throw new ConflictException('Tên đăng nhập hoặc email đã được sử dụng');
      }
      throw error;
    }

    const token = this.generateToken(user.id, user.username);

    return {
      message: 'Đăng ký tài khoản HLV thành công!',
      accessToken: token,
      user: {
        id: user.id.toString(),
        username: user.username,
        email: user.email,
        role: user.role || 'USER',
      },
    };
  }

  async login(dto: LoginDto) {
    const rawIdentifier = dto.usernameOrEmail.trim();
    const lowerIdentifier = rawIdentifier.toLowerCase();
    const user = await this.prisma.users.findFirst({
      where: {
        OR: [
          { username: rawIdentifier },
          { email: lowerIdentifier },
        ],
      },
    });

    if (!user) {
      throw new UnauthorizedException('Tên đăng nhập hoặc mật khẩu không chính xác');
    }

    const isMatch = user.password_hash && await bcrypt.compare(dto.password, user.password_hash);
    if (!isMatch) {
      throw new UnauthorizedException('Tên đăng nhập hoặc mật khẩu không chính xác');
    }

    return this.createSession(user);
  }

  async createSession(user: users) {
    if (user.status !== 'ACTIVE') {
      throw new UnauthorizedException('Tài khoản hiện không hoạt động');
    }

    const club = await this.prisma.clubs.findFirst({
      where: { owner_user_id: user.id },
      orderBy: { id: 'asc' },
      select: { id: true, name: true, logo_url: true },
    });

    const token = this.generateToken(user.id, user.username);

    return {
      message: 'Đăng nhập thành công!',
      accessToken: token,
      user: {
        id: user.id.toString(),
        username: user.username,
        email: user.email,
        role: (user as any).role || 'USER',
        avatar_url: user.avatar_url,
        display_name: user.display_name,
        club: club ? {
          id: club.id.toString(),
          name: club.name,
          logo_url: club.logo_url,
        } : null,
      },
    };
  }

  async getProfile(userId: bigint) {
    const user = await this.prisma.users.findUnique({
      where: { id: userId },
      select: {
        id: true,
        username: true,
        email: true,
        role: true,
        avatar_url: true,
        display_name: true,
        status: true,
        created_at: true,
      },
    });

    if (!user) {
      throw new BadRequestException('Không tìm thấy người dùng');
    }

    const club = await this.prisma.clubs.findFirst({
      where: { owner_user_id: userId },
      orderBy: { id: 'asc' },
      include: {
        countries: true,
        stadiums: true,
        financial_accounts: { orderBy: { id: 'asc' }, take: 1 },
      },
    });

    const fin = club?.financial_accounts?.[0] || null;

    return {
      ...user,
      club: club ? {
        id: club.id.toString(),
        name: club.name,
        short_name: club.short_name,
        reputation: club.reputation,
        ranking_points: club.ranking_points,
        country: club.countries?.name,
        stadium: club.stadiums?.[0]?.name,
        finances: fin ? {
          cash: fin.balance_cash,
          gold: fin.balance_gold,
        } : null,
      } : null,
    };
  }

  private generateToken(userId: bigint, username: string) {
    return this.jwtService.sign({
      sub: userId.toString(),
      username,
    });
  }
}
