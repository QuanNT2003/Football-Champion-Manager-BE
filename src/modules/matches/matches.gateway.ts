import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  MessageBody,
  ConnectedSocket,
  OnGatewayConnection,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from '@/prisma/prisma.service';
import { parsePositiveBigInt } from '@/common/pipes/parse-bigint.pipe';

const MAX_ROOMS_PER_SOCKET = 10;

function resolveWsCorsOrigin(): string[] | boolean {
  const configured = (process.env.CORS_ORIGIN || '')
    .split(',')
    .map((o) => o.trim())
    .filter((o) => Boolean(o) && o !== '*');
  if (configured.length > 0) return configured;
  if (process.env.NODE_ENV === 'production') return false;
  return [
    'http://localhost:3000',
    'http://localhost:5173',
    'http://localhost:5174',
    'http://127.0.0.1:3000',
    'http://127.0.0.1:5173',
    'http://127.0.0.1:5174',
  ];
}

@WebSocketGateway({
  cors: { origin: resolveWsCorsOrigin(), credentials: true },
  namespace: 'matches',
})
export class MatchesGateway implements OnGatewayConnection {
  private readonly logger = new Logger(MatchesGateway.name);

  @WebSocketServer()
  server: Server;

  constructor(
    private readonly jwtService: JwtService,
    private readonly prisma: PrismaService,
  ) {}

  async handleConnection(client: Socket) {
    try {
      const authHeader = client.handshake.headers?.authorization;
      const bearerToken =
        typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
          ? authHeader.slice(7).trim()
          : undefined;
      const rawToken =
        (typeof client.handshake.auth?.token === 'string' && client.handshake.auth.token.trim()) ||
        bearerToken;

      if (!rawToken) {
        client.emit('error', { message: 'Yêu cầu xác thực để kết nối trận đấu trực tiếp' });
        client.disconnect(true);
        return;
      }

      const payload = await this.jwtService.verifyAsync<{ sub?: string }>(rawToken);
      if (!payload?.sub) {
        client.disconnect(true);
        return;
      }

      const userId = parsePositiveBigInt(payload.sub, 'ID người dùng');
      const user = await this.prisma.users.findUnique({
        where: { id: userId },
        select: { id: true, username: true, role: true, status: true },
      });

      if (!user || user.status !== 'ACTIVE') {
        client.disconnect(true);
        return;
      }

      client.data.user = {
        id: user.id.toString(),
        username: user.username,
        role: user.role === 'ADMIN' ? 'ADMIN' : 'USER',
      };
    } catch {
      client.emit('error', { message: 'Phiên đăng nhập WebSocket không hợp lệ hoặc đã hết hạn' });
      client.disconnect(true);
    }
  }

  @SubscribeMessage('joinMatch')
  handleJoinMatch(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { matchId?: string },
  ) {
    if (!client.data?.user) {
      return { event: 'error', message: 'Unauthorized' };
    }
    let matchId: bigint;
    try {
      matchId = parsePositiveBigInt(data?.matchId, 'ID trận đấu');
    } catch {
      return { event: 'error', message: 'ID trận đấu không hợp lệ' };
    }

    const joinedMatchRooms = [...client.rooms].filter((r) => r.startsWith('match_'));
    const room = `match_${matchId.toString()}`;
    if (!joinedMatchRooms.includes(room) && joinedMatchRooms.length >= MAX_ROOMS_PER_SOCKET) {
      return { event: 'error', message: 'Đã vượt quá số phòng trận đấu tối đa trên mỗi kết nối' };
    }

    client.join(room);
    this.logger.log(`Client ${client.id} joined room ${room}`);
    return { event: 'joined', room };
  }
}
