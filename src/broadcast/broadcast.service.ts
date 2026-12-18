import {
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { FindOptionsWhere, Not, Repository } from 'typeorm';
import { Broadcast } from './broadcast.entity';
import { CreateBroadcastDto } from './dto/create-broadcast.dto';
import { BroadcastGateway } from './broadcast.gateway';
import { BroadcastTarget } from './enums/broadcast-target.enum';
import { FirebaseProvider } from '../notifications/firebase.provider';
import { User } from 'src/user/user.entity';

@Injectable()
export class BroadcastService {
  private readonly logger = new Logger(BroadcastService.name);

  constructor(
    @InjectRepository(Broadcast)
    private readonly broadcastRepo: Repository<Broadcast>,
    private readonly gateway: BroadcastGateway,
    private readonly firebaseProvider: FirebaseProvider,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
  ) {}

  private formatError(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  async create(dto: CreateBroadcastDto, adminId: string): Promise<Broadcast> {
    try {
      const broadcast = this.broadcastRepo.create({ ...dto, adminId });
      const saved = await this.broadcastRepo.save(broadcast);

      this.gateway.emitNewBroadcast({
        id: `bcast-${saved.id}`,
        title: saved.title,
        message: saved.message,
        target: saved.target,
        createdAt: saved.createdAt,
        isBroadcast: true,
      });

      return saved;
    } catch (error: unknown) {
      const msg = this.formatError(error);
      throw new InternalServerErrorException(
        `Could not process broadcast: ${msg}`,
      );
    }
  }

  async sendTargeted(
    userId: string,
    title: string,
    message: string,
    type: string,
  ) {
    try {
      const broadcast = this.broadcastRepo.create({
        title,
        message,
        target: BroadcastTarget.TARGETED,
        adminId: userId,
      });

      const saved = await this.broadcastRepo.save(broadcast);

      if (this.gateway.server) {
        this.gateway.server.to(`user-${userId}`).emit('new_notification', {
          id: `direct-${saved.id}`,
          title: saved.title,
          message: saved.message,
          type,
          isBroadcast: false,
          createdAt: saved.createdAt,
        });
      }

      try {
        const user = await this.userRepo.findOne({ where: { id: userId } });
        if (user && user.fcmToken) {
          await this.firebaseProvider.getMessaging().send({
            token: user.fcmToken,
            notification: {
              title: saved.title,
              body: saved.message,
            },
            data: {
              type: type || 'info',
              actionUrl: '/dashboard',
              notificationId: `direct-${saved.id}`,
            },
            apns: {
              payload: {
                aps: {
                  sound: 'default',
                },
              },
            },
          });
          this.logger.log(`FCM push delivered to user ${userId}`);
        }
      } catch (fcmError: unknown) {
        this.logger.error(
          `FCM push failed for user ${userId}: ${this.formatError(fcmError)}`,
        );
      }

      return { success: true, id: saved.id };
    } catch (error: unknown) {
      const msg = this.formatError(error);
      this.logger.error(`Targeted Dispatch Error: ${msg}`);
      throw new InternalServerErrorException(
        `Could not dispatch targeted message: ${msg}`,
      );
    }
  }

  async getRecent(
    limit: number = 20,
    userId?: string,
    role?: string,
  ): Promise<Broadcast[]> {
    if (userId) {
      const conditions: FindOptionsWhere<Broadcast>[] = [
        { target: BroadcastTarget.ALL },
        { target: BroadcastTarget.TARGETED, adminId: userId },
      ];

      if (role?.toLowerCase().includes('investor')) {
        conditions.push({ target: BroadcastTarget.INVESTORS });
      }

      if (role?.toLowerCase().includes('partner')) {
        conditions.push({ target: BroadcastTarget.PARTNERS });
      }

      return this.broadcastRepo.find({
        where: conditions,
        order: { createdAt: 'DESC' },
        take: limit,
      });
    }

    return this.broadcastRepo.find({
      where: {
        target: Not(BroadcastTarget.TARGETED),
      },
      order: { createdAt: 'DESC' },
      take: limit,
    });
  }
}
