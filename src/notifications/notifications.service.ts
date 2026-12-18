import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { FindOptionsWhere, Repository } from 'typeorm';
import { Notification } from './entities/notification.entity';
import { Broadcast } from '../broadcast/broadcast.entity';
import { BroadcastTarget } from '../broadcast/enums/broadcast-target.enum';

export type NotificationFeedItem =
  | Notification
  | (Broadcast & {
      id: string;
      isBroadcast: true;
      read: boolean;
    });

@Injectable()
export class NotificationsService {
  constructor(
    @InjectRepository(Notification)
    private readonly repo: Repository<Notification>,
    @InjectRepository(Broadcast)
    private readonly broadcastRepo: Repository<Broadcast>,
  ) {}

  async create(data: Partial<Notification>): Promise<Notification> {
    const notification = this.repo.create({ ...data, read: false });
    return this.repo.save(notification);
  }

  async getByUser(
    userId: string,
    role?: string,
  ): Promise<NotificationFeedItem[]> {
    const privates = await this.repo.find({
      where: { userId },
      order: { createdAt: 'DESC' },
    });

    const targetRole = role?.toUpperCase();
    const broadcastConditions: FindOptionsWhere<Broadcast>[] = [
      { target: BroadcastTarget.ALL },
      { target: BroadcastTarget.TARGETED, adminId: userId },
    ];

    if (targetRole?.includes('INVESTOR')) {
      broadcastConditions.push({ target: BroadcastTarget.INVESTORS });
    }
    if (targetRole?.includes('PARTNER')) {
      broadcastConditions.push({ target: BroadcastTarget.PARTNERS });
    }

    const broadcasts = await this.broadcastRepo.find({
      where: broadcastConditions,
      order: { createdAt: 'DESC' },
      take: 30,
    });

    const mappedBroadcasts: NotificationFeedItem[] = broadcasts.map((b) => ({
      ...b,
      id: `bcast-${b.id}`,
      isBroadcast: true,
      read: false,
    }));

    return [...privates, ...mappedBroadcasts].sort(
      (a, b) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );
  }

  async markAsRead(id: string, userId: string): Promise<{ success: boolean }> {
    if (id.startsWith('bcast-')) {
      return { success: true };
    }

    const result = await this.repo.update({ id, userId }, { read: true });
    if (result.affected === 0) {
      throw new NotFoundException(`Notification ${id} not found`);
    }
    return { success: true };
  }
}
