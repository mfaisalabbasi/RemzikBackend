import {
  Controller,
  Get,
  Param,
  Patch,
  UseGuards,
  Req,
  Query,
} from '@nestjs/common';
import type { Request as ExpressRequest } from 'express';
import {
  NotificationsService,
  type NotificationFeedItem,
} from './notifications.service';
import { JwtAuthGuard } from 'src/auth/guards/jwt.gaurd';

interface AuthenticatedRequest extends ExpressRequest {
  user: {
    userId: string;
  };
}

@Controller('notifications')
@UseGuards(JwtAuthGuard)
export class NotificationsController {
  constructor(private readonly service: NotificationsService) {}

  @Get()
  async getMyNotifications(
    @Req() req: AuthenticatedRequest,
    @Query('role') role?: string,
  ): Promise<NotificationFeedItem[]> {
    return this.service.getByUser(req.user.userId, role);
  }

  @Patch(':id/read')
  async markAsRead(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
  ): Promise<{ success: boolean }> {
    return this.service.markAsRead(id, req.user.userId);
  }
}
