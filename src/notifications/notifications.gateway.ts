import {
  WebSocketGateway,
  WebSocketServer,
  OnGatewayConnection,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { Logger } from '@nestjs/common';
import type { Notification } from './entities/notification.entity';

@WebSocketGateway({ cors: { origin: '*', credentials: true } })
export class NotificationsGateway implements OnGatewayConnection {
  @WebSocketServer() server!: Server;
  private readonly logger = new Logger(NotificationsGateway.name);

  handleConnection(client: Socket): void {
    const rawUserId = client.handshake.query.userId;
    const userId = typeof rawUserId === 'string' ? rawUserId : undefined;
    if (userId) {
      client.join(`user_${userId}`);
      this.logger.debug(`Client joined room: user_${userId}`);
    }
  }

  sendNotification(
    userId: string,
    notification: Notification | Record<string, unknown>,
  ): void {
    this.server.to(`user_${userId}`).emit('new_notification', notification);
  }
}
