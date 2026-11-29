import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  CreateDateColumn,
  UpdateDateColumn,
  OneToMany,
  Index,
} from 'typeorm';

import { PartnerProfile } from 'src/partner/partner.entity';
import { AssetType } from './enums/asset-type.enum';
import { AssetStatus } from './enums/asset-status.enum';
import { AssetIncome } from './asset-income.entity';
import { GovernanceProposal } from 'src/governance/governance.entity';
import { InvestmentProduct } from './investment-product.entity';

const decimalTransformer = {
  to: (v: number | null | undefined) => v,
  from: (v: string | null | undefined) =>
    v === null || v === undefined ? null : parseFloat(v),
};

@Entity('assets')
export class Asset {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  /**
   * Partner who submitted the physical asset
   */
  @ManyToOne(() => PartnerProfile, (partner) => partner.assets, {
    nullable: false,
  })
  partner!: PartnerProfile;

  /**
   * Owning organization for institutional data isolation & RBAC
   */
  @Index()
  @Column({ type: 'uuid', nullable: true })
  organizationId!: string | null;

  /**
   * Physical asset category
   */
  @Column({
    type: 'enum',
    enum: AssetType,
  })
  type!: AssetType;

  /**
   * Physical property title (e.g., "Rise Tower")
   */
  @Column()
  title!: string;

  /**
   * Property overview & description
   */
  @Column('text')
  description!: string;

  /**
   * Appraised physical property valuation (Currency: Scale 2)
   */
  @Column('decimal', {
    precision: 15,
    scale: 2,
    transformer: {
      to: (v: number) => v,
      from: (v: string) => parseFloat(v),
    },
  })
  totalValue!: number;

  /**
   * Property gallery images
   */
  @Column('text', { array: true, nullable: true })
  galleryImages!: string[] | null;

  /**
   * Legal ownership / title documents
   */
  @Column('text', { array: true, nullable: true })
  legalDocuments!: string[] | null;

  /**
   * Valuation / financial diligence documents
   */
  @Column('text', { array: true, nullable: true })
  financialDocuments!: string[] | null;

  /**
   * Other supporting documents
   */
  @Column('text', { array: true, nullable: true })
  otherDocuments!: string[] | null;

  /**
   * Physical property due-diligence status
   */
  @Column({
    type: 'enum',
    enum: AssetStatus,
    default: AssetStatus.SUBMITTED,
  })
  status!: AssetStatus;

  /**
   * Admin rejection reason for property diligence
   */
  @Column({ type: 'text', nullable: true })
  rejectionReason?: string;

  /**
   * Property location
   */
  @Column({ type: 'text', nullable: true })
  location!: string | null;

  /**
   * Gross property rental income (optional property-level metric)
   */
  @Column('decimal', {
    precision: 15,
    scale: 2,
    nullable: true,
    transformer: decimalTransformer,
  })
  rentalIncome!: number | null;

  /**
   * Physical property size (e.g., sq.m / sq.ft)
   */
  @Column('decimal', {
    precision: 10,
    scale: 2,
    nullable: true,
    transformer: decimalTransformer,
  })
  assetSize!: number | null;

  @CreateDateColumn()
  createdAt!: Date;

  @UpdateDateColumn()
  updatedAt!: Date;

  /**
   * Structured tranches / offerings backed by this physical asset
   */
  @OneToMany(() => InvestmentProduct, (product) => product.asset)
  products!: InvestmentProduct[];

  /**
   * Property-level income / performance reports
   */
  @OneToMany(() => AssetIncome, (income) => income.asset)
  incomes!: AssetIncome[];

  /**
   * Governance proposals tied to this asset
   */
  @OneToMany(() => GovernanceProposal, (proposal) => proposal.asset)
  governanceProposals!: GovernanceProposal[];
}
