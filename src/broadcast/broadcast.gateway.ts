import {
  WebSocketGateway,
  WebSocketServer,
  OnGatewayConnection,
  OnGatewayDisconnect,
} from '@nestjs/websockets';
import { Logger } from '@nestjs/common';
import { Server, Socket } from 'socket.io';
import { BroadcastTarget } from './enums/broadcast-target.enum';

export interface BroadcastEmitInput {
  id: string;
  title: string;
  message: string;
  target: BroadcastTarget | string;
  createdAt?: Date | string;
  isBroadcast?: boolean;
}

@WebSocketGateway({
  cors: { origin: '*' },
  namespace: 'notifications',
})
export class BroadcastGateway
  implements OnGatewayConnection, OnGatewayDisconnect
{
  private readonly logger = new Logger(BroadcastGateway.name);

  @WebSocketServer()
  server!: Server;

  handleConnection(client: Socket) {
    const rawRole = client.handshake.query.role;
    const rawUserId = client.handshake.query.userId;
    const role = typeof rawRole === 'string' ? rawRole : undefined;
    const userId = typeof rawUserId === 'string' ? rawUserId : undefined;

    if (userId && userId !== 'undefined') {
      const privateRoom = `user-${userId}`;
      void client.join(privateRoom);
      this.logger.log(
        `Client ${client.id} joined private room: ${privateRoom}`,
      );
    }

    if (role && role !== 'undefined') {
      const room = role.toLowerCase().trim().replace(/s$/, '');
      void client.join(room);
      this.logger.log(
        `Client ${client.id} (Role: ${role}) joined room: ${room}`,
      );
    } else {
      this.logger.log(`Client ${client.id} connected without a valid role.`);
    }
  }

  handleDisconnect(client: Socket) {
    this.logger.log(`Client disconnected: ${client.id}`);
  }

  emitNewBroadcast(payload: BroadcastEmitInput) {
    const enhancedPayload = {
      ...payload,
      id: payload.id,
      isBroadcast: true,
      createdAt: new Date().toISOString(),
    };

    const targetStr = String(payload.target);
    if (targetStr === String(BroadcastTarget.ALL)) {
      this.server.emit('broadcast:general', enhancedPayload);
    } else {
      const room = targetStr.toLowerCase().trim().replace(/s$/, '');
      this.server.to(room).emit('broadcast:targeted', enhancedPayload);
      this.logger.log(`Targeted broadcast sent to room: ${room}`);
    }
  }
}
