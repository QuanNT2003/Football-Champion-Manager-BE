import { Injectable } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';

/** Public profiles remain available; confidential access only uses a verified identity. */
@Injectable()
export class OptionalJwtAuthGuard extends AuthGuard('jwt') {
  handleRequest(_err: unknown, user: any) { return user || null; }
}
