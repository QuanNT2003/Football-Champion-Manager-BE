import { CanActivate, ExecutionContext, HttpException, HttpStatus, Injectable } from '@nestjs/common';

interface BucketEntry {
  count: number;
  resetAt: number;
}

/**
 * Lightweight sliding-window IP rate limiter for sensitive authentication endpoints
 * (`/auth/login`, `/auth/register`, `/auth/google`) to mitigate brute-force and stuffing attacks.
 */
@Injectable()
export class AuthRateLimitGuard implements CanActivate {
  private readonly buckets = new Map<string, BucketEntry>();
  private readonly windowMs = Math.max(1000, Number(process.env.AUTH_RATE_LIMIT_WINDOW_MS) || 60_000);
  private readonly maxRequests = Math.max(5, Number(process.env.AUTH_RATE_LIMIT_MAX) || 25);

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    const now = Date.now();
    if (this.buckets.size > 5000) {
      for (const [k, v] of this.buckets.entries()) {
        if (v.resetAt <= now) this.buckets.delete(k);
      }
    }

    // Express only uses X-Forwarded-For for req.ip when proxy trust is configured.
    // Do not trust that client-controlled header directly or callers can rotate IP keys.
    const rawIp = req?.ip || req?.socket?.remoteAddress || 'unknown';
    const key = `${req?.route?.path || req?.url || 'auth'}:${String(rawIp).trim()}`;

    const entry = this.buckets.get(key);
    if (!entry || entry.resetAt <= now) {
      this.buckets.set(key, { count: 1, resetAt: now + this.windowMs });
      return true;
    }

    entry.count += 1;
    if (entry.count > this.maxRequests) {
      throw new HttpException(
        'Quá nhiều yêu cầu xác thực trong thời gian ngắn. Vui lòng thử lại sau ít phút.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    return true;
  }
}
