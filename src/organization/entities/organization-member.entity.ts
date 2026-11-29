import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  ManyToOne,
  JoinColumn,
  Index,
} from 'typeorm';
import { User } from 'src/user/user.entity';
import { Organization } from './organization.entity';
import {
  OrganizationMemberStatus,
  OrganizationRole,
} from '../enums/organization.enums';

@Entity('organization_members')
@Index(['organizationId', 'invitedEmail'])
export class OrganizationMember {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index()
  @Column({ type: 'uuid' })
  organizationId: string;

  @ManyToOne(() => Organization, (org) => org.members, {
    onDelete: 'CASCADE',
  })
  @JoinColumn({ name: 'organizationId' })
  organization: Organization;

  @Index()
  @Column({ type: 'uuid', nullable: true })
  userId: string | null;

  @ManyToOne(() => User, { onDelete: 'SET NULL', nullable: true })
  @JoinColumn({ name: 'userId' })
  user: User | null;

  @Column({ type: 'varchar', length: 200 })
  invitedEmail: string;

  @Column({
    type: 'enum',
    enum: OrganizationRole,
    default: OrganizationRole.VIEWER,
  })
  role: OrganizationRole;

  @Column({
    type: 'enum',
    enum: OrganizationMemberStatus,
    default: OrganizationMemberStatus.INVITED,
  })
  status: OrganizationMemberStatus;

  @Column({ type: 'uuid', nullable: true })
  invitedByUserId: string | null;

  @Column({ type: 'timestamp', nullable: true })
  joinedAt: Date | null;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
