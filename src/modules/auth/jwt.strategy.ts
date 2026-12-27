import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '@/prisma/prisma.service';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    private readonly configService: ConfigService,
    private readonly prisma: PrismaService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: configService.getOrThrow<string>('JWT_SECRET'),
    });
  }

  async validate(payload: any) {
    if (payload.purpose || typeof payload.sub !== 'string' || !/^\d+$/.test(payload.sub)) {
      throw new UnauthorizedException('Phiên đăng nhập không hợp lệ');
    }
    const userId = BigInt(payload.sub);
    const user = await this.prisma.users.findUnique({
      where: { id: userId },
      select: {
        id: true,
        username: true,
        email: true,
        avatar_url: true,
        role: true,
        status: true,
        clubs: {
          select: { id: true, name: true },
          orderBy: { id: 'asc' },
          take: 1,
        },
      },
    });

    if (!user || user.status !== 'ACTIVE') {
      throw new UnauthorizedException('Tài khoản không tồn tại hoặc phiên đăng nhập đã hết hạn');
    }

    const club = user.clubs?.[0] ?? null;

    return {
      id: user.id.toString(),
      username: user.username,
      email: user.email,
      avatar_url: user.avatar_url,
      role: (user.role === 'ADMIN' ? 'ADMIN' : 'USER') as 'USER' | 'ADMIN',
      clubId: club?.id ? club.id.toString() : null,
      clubName: club?.name || null,
    };
  }
}
