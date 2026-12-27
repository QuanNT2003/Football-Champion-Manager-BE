import { ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import * as crypto from 'crypto';

function safeSecretEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Protects administrative / simulation / cron-trigger endpoints.
 * Grants access when:
 * 1. Request provides a valid `X-Admin-Secret` header matching `process.env.ADMIN_API_SECRET` (timing-safe), OR
 * 2. Request carries a valid JWT belonging to an ACTIVE user whose DB role is `ADMIN`.
 */
@Injectable()
export class AdminAuthGuard extends AuthGuard('jwt') {
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const configuredSecret = (process.env.ADMIN_API_SECRET || '').trim();
    const rawHeader = req?.headers?.['x-admin-secret'];
    const providedSecret = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;

    if (configuredSecret && typeof providedSecret === 'string' && safeSecretEqual(providedSecret.trim(), configuredSecret)) {
      req.user = req.user ?? {
        id: '0',
        username: 'system_admin_key',
        email: 'admin@system.local',
        role: 'ADMIN',
        clubId: null,
        clubName: null,
      };
      return true;
    }

    const authenticated = await super.canActivate(context);
    if (!authenticated) return false;

    const user = req?.user;
    if (!user) {
      throw new UnauthorizedException('Vui lòng đăng nhập bằng tài khoản quản trị viên');
    }
    if (user.role !== 'ADMIN') {
      throw new ForbiddenException('Chỉ quản trị viên (ADMIN) mới có quyền thực hiện thao tác này');
    }
    return true;
  }

  handleRequest<TUser = any>(err: any, user: any): TUser {
    if (err || !user) {
      throw err || new UnauthorizedException('Vui lòng đăng nhập bằng tài khoản quản trị viên');
    }
    return user;
  }
}
