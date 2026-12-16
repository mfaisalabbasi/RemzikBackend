import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { IntelligencePost } from './intelligence.entity';
import { NewsletterSubscriber } from './newsletter-subscriber.entity';
import { IntelligenceService } from './intelligence.service';
import { IntelligenceController } from './intelligence.controller';

@Module({
  imports: [TypeOrmModule.forFeature([IntelligencePost, NewsletterSubscriber])],
  controllers: [IntelligenceController],
  providers: [IntelligenceService],
  exports: [IntelligenceService],
})
export class IntelligenceModule {}
