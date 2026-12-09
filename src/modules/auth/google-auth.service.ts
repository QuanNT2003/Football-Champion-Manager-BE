import { ConflictException, Injectable, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { OAuth2Client, TokenPayload } from 'google-auth-library';
import { randomBytes, randomUUID } from 'node:crypto';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '@/prisma/prisma.service';
import { AuthService } from './auth.service';
import { GoogleLoginDto } from './dto/auth.dto';

@Injectable()
export class GoogleTokenVerifier {
  private readonly client = new OAuth2Client();

  async verify(credential: string, audience: string) {
    // The Google library validates signature, issuer, audience and expiry using cached signing keys.
    const ticket = await this.client.verifyIdToken({ idToken: credential, audience });
    return ticket.getPayload();
  }
}

@Injectable()
export class GoogleAuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
    private readonly config: ConfigService,
    private readonly jwt: JwtService,
    private readonly verifier: GoogleTokenVerifier,
  ) {}

  getConfig() {
    const clientId = this.clientId();
    return {
      clientId,
      nonce: this.jwt.sign({ purpose: 'google-sign-in', challenge: randomUUID() }, { expiresIn: '10m' }),
    };
  }

  private clientId() {
    const value = this.config.get<string>('GOOGLE_CLIENT_ID')?.trim();
    if (!value) throw new ServiceUnavailableException({ code: 'GOOGLE_NOT_CONFIGURED', message: 'Đăng nhập Google chưa được cấu hình' });
    return value;
  }

  async login(dto: GoogleLoginDto) {
    const audience = this.clientId();
    let identity: TokenPayload;
    try {
      const challenge = this.jwt.verify(dto.nonce);
      if (challenge.purpose !== 'google-sign-in' || !challenge.challenge) throw new Error('Invalid challenge');
      identity = await this.verifier.verify(dto.credential, audience);
      if (!identity?.sub || identity.sub.length > 255 || identity.nonce !== dto.nonce || identity.email_verified !== true || !identity.email || identity.email.length > 255) {
        throw new Error('Invalid identity');
      }
    } catch {
      throw new UnauthorizedException({ code: 'GOOGLE_INVALID_CREDENTIAL', message: 'Phiên xác thực Google không hợp lệ hoặc đã hết hạn' });
    }

    const email = identity.email.trim().toLowerCase();
    const profile = {
      display_name: identity.name?.trim().slice(0, 255) || null,
      avatar_url: this.avatarUrl(identity.picture),
    };
    // Unique subject/email/username indexes arbitrate concurrent sign-ups and linking requests.
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const linked = await this.prisma.users.findUnique({ where: { google_sub: identity.sub } });
        if (linked) {
          this.assertActive(linked);
          const user = await this.prisma.users.update({ where: { id: linked.id }, data: profile });
          return this.auth.createSession(user);
        }

        const existing = await this.prisma.users.findUnique({ where: { email } });
        if (existing) {
          this.assertActive(existing);
          if (existing.google_sub) {
            throw new ConflictException({ code: 'GOOGLE_ACCOUNT_CONFLICT', message: 'Email đã được liên kết với tài khoản Google khác' });
          }
          // Email equality alone is never sufficient to take over a local account.
          if (!dto.localPassword) {
            throw new ConflictException({ code: 'GOOGLE_ACCOUNT_LINK_REQUIRED', message: 'Nhập mật khẩu tài khoản game hiện tại để liên kết Google' });
          }
          if (!existing.password_hash || !await bcrypt.compare(dto.localPassword, existing.password_hash)) {
            throw new UnauthorizedException({ code: 'GOOGLE_LINK_PASSWORD_INVALID', message: 'Mật khẩu tài khoản game không chính xác' });
          }
          const result = await this.prisma.users.updateMany({
            where: { id: existing.id, google_sub: null, password_hash: existing.password_hash, status: 'ACTIVE' },
            data: { google_sub: identity.sub, ...profile },
          });
          if (!result.count) continue;
          return this.auth.createSession({ ...existing, google_sub: identity.sub, ...profile });
        }

        const base = (identity.name || email.split('@')[0]).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 70) || 'coach';
        const user = await this.prisma.users.create({ data: {
          username: `${base}_${randomBytes(6).toString('hex')}`, email, google_sub: identity.sub,
          password_hash: null, ...profile, status: 'ACTIVE',
        } });
        return this.auth.createSession(user);
      } catch (error) {
        if (error?.code !== 'P2002') throw error;
      }
    }
    throw new ConflictException({ code: 'GOOGLE_RETRY', message: 'Tài khoản đang được cập nhật, vui lòng thử lại' });
  }

  private assertActive(user: { status: string }) {
    if (user.status !== 'ACTIVE') throw new UnauthorizedException({ code: 'AUTH_ACCOUNT_INACTIVE', message: 'Tài khoản hiện không hoạt động' });
  }

  private avatarUrl(value?: string) {
    try {
      const url = new URL(value || '');
      return url.protocol === 'https:' && url.href.length <= 255 ? url.href : null;
    } catch { return null; }
  }
}
