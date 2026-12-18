import { Injectable, OnModuleInit, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { NotificationOrchestrator } from './notifications.orchestrator';

interface InvestmentCreatedPayload {
  userId?: string;
  title?: string;
  message?: string;
  amount?: number;
  asset?: string;
  actionUrl?: string;
  [key: string]: unknown;
}

@Injectable()
export class NotificationsListener implements OnModuleInit {
  private readonly logger = new Logger(NotificationsListener.name);

  constructor(
    private readonly orchestrator: NotificationOrchestrator,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  private formatError(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  onModuleInit(): void {
    this.eventEmitter.on(
      'investment.created',
      async (payload: InvestmentCreatedPayload) => {
        const { userId, ...data } = payload;
        if (!userId) return;

        try {
          await this.orchestrator.buildAndSave(
            userId,
            'investment.created',
            data,
          );
        } catch (error: unknown) {
          this.logger.error(`Listener failed: ${this.formatError(error)}`);
        }
      },
    );
  }
}
