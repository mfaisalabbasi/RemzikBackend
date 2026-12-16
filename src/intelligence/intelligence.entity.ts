import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
} from 'typeorm';
import { IntelligenceType } from './enums/intelligence-type.enum';
import { IntelligencePillar } from './enums/intelligence-pillar.enum';
import { IntelligenceStatus } from './enums/intelligence-status.enum';

@Entity('intelligence_posts')
export class IntelligencePost {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index({ unique: true })
  @Column({ type: 'varchar', length: 220 })
  slug: string;

  @Column({ type: 'varchar', length: 255 })
  title: string;

  @Column({ type: 'varchar', length: 255, nullable: true })
  subtitle: string | null;

  @Index()
  @Column({
    type: 'enum',
    enum: IntelligenceType,
    default: IntelligenceType.INSIGHT,
  })
  type: IntelligenceType;

  @Index()
  @Column({
    type: 'enum',
    enum: IntelligencePillar,
    default: IntelligencePillar.REAL_ESTATE,
  })
  pillar: IntelligencePillar;

  @Index()
  @Column({
    type: 'enum',
    enum: IntelligenceStatus,
    default: IntelligenceStatus.DRAFT,
  })
  status: IntelligenceStatus;

  @Column({ type: 'text' })
  summary: string;

  @Column({ type: 'text' })
  content: string;

  @Column({ type: 'varchar', length: 500, nullable: true })
  coverImageUrl: string | null;

  @Column({ type: 'varchar', length: 500, nullable: true })
  mediaUrl: string | null; // YouTube embed/video URL or PDF report URL

  @Column({ type: 'varchar', length: 255, nullable: true })
  guestName: string | null; // For INTERVIEW (Remzik Conversations)

  @Column({ type: 'varchar', length: 255, nullable: true })
  guestRole: string | null; // e.g., "Managing Director, Riyadh Asset Management"

  @Column({ type: 'varchar', length: 100, nullable: true })
  readingTimeOrDuration: string | null; // e.g., "12 min read" or "18:40"

  @Column({ type: 'boolean', default: false })
  isFeatured: boolean;

  @Column({ type: 'timestamp', nullable: true })
  publishedAt: Date | null;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
