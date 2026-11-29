import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  OneToMany,
  Index,
} from 'typeorm';
import { OrganizationVerificationStatus } from '../enums/organization.enums';
import { OrganizationMember } from './organization-member.entity';

@Entity('organizations')
export class Organization {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', length: 200 })
  legalName: string;

  @Column({ type: 'varchar', length: 200, nullable: true })
  tradingName: string | null;

  @Index()
  @Column({ type: 'varchar', length: 16, default: 'SA' })
  jurisdiction: string;

  @Column({ type: 'varchar', length: 8, default: 'SAR' })
  defaultCurrency: string;

  @Column({ type: 'varchar', length: 120, nullable: true })
  registrationNumber: string | null;

  @Column({ type: 'varchar', length: 120, nullable: true })
  taxIdentifier: string | null;

  @Column({ type: 'text', nullable: true })
  registeredAddress: string | null;

  @Index()
  @Column({ type: 'uuid', nullable: true })
  legacyPartnerId: string | null;

  @Column({
    type: 'enum',
    enum: OrganizationVerificationStatus,
    default: OrganizationVerificationStatus.UNVERIFIED,
  })
  verificationStatus: OrganizationVerificationStatus;

  @OneToMany(() => OrganizationMember, (member) => member.organization)
  members: OrganizationMember[];

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
