import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  CreateDateColumn,
  UpdateDateColumn,
} from 'typeorm';
import { Asset } from './asset.entity';
import { PartnerProfile } from 'src/partner/partner.entity';
import {
  EligibilityTier,
  OfferingStatus,
  OfferingStructure,
  ReviewGateStatus,
} from './enums/investment-product.enum';

const requiredDecimalTransformer = {
  to: (v: number) => v,
  from: (v: string) => parseFloat(v),
};

const nullableDecimalTransformer = {
  to: (v: number | null | undefined) => v,
  from: (v: string | null | undefined) =>
    v === null || v === undefined ? null : parseFloat(v),
};

@Entity('investment_products')
export class InvestmentProduct {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  /**
   * Underlying physical property (e.g., Rise Tower)
   */
  @ManyToOne(() => Asset, (asset) => asset.products, {
    nullable: false,
    onDelete: 'CASCADE',
  })
  asset!: Asset;

  /**
   * Partner organization structuring this tranche
   */
  @ManyToOne(() => PartnerProfile, {
    nullable: false,
  })
  partner!: PartnerProfile;

  /**
   * Tranche / offering name (e.g., "Rise Tower — Tranche 1 (Senior Income)")
   */
  @Column()
  productName!: string;

  /**
   * Islamic finance / offering structure
   */
  @Column({
    type: 'enum',
    enum: OfferingStructure,
  })
  offeringStructure!: OfferingStructure;

  /**
   * Minimum investment ticket in platform/org currency
   */
  @Column('decimal', {
    precision: 15,
    scale: 2,
    transformer: requiredDecimalTransformer,
  })
  minimumInvestment!: number;

  /**
   * Target capital raise for this specific tranche
   */
  @Column('decimal', {
    precision: 15,
    scale: 2,
    transformer: requiredDecimalTransformer,
  })
  targetRaise!: number;

  /**
   * Tenor / duration in months
   */
  @Column('int')
  durationMonths!: number;

  /**
   * Indicative yield (% APY) for this tranche
   */
  @Column('decimal', {
    precision: 5,
    scale: 2,
    default: 0,
    transformer: requiredDecimalTransformer,
  })
  expectedYield!: number;

  /**
   * Management / platform fee disclosure (% p.a.)
   */
  @Column('decimal', {
    precision: 5,
    scale: 2,
    default: 0,
    transformer: requiredDecimalTransformer,
  })
  managementFeePercent!: number;

  /**
   * Investor eligibility tier
   */
  @Column({
    type: 'enum',
    enum: EligibilityTier,
    default: EligibilityTier.INSTITUTIONAL,
  })
  eligibilityTier!: EligibilityTier;

  /**
   * Offering terms, risk & token-rights disclosure summary
   */
  @Column('text')
  riskDisclosureSummary!: string;

  /**
   * Legal review gate status
   */
  @Column({
    type: 'enum',
    enum: ReviewGateStatus,
    default: ReviewGateStatus.PENDING_REVIEW,
  })
  legalReviewStatus!: ReviewGateStatus;

  /**
   * Islamic finance (Shariah) review gate status
   */
  @Column({
    type: 'enum',
    enum: ReviewGateStatus,
    default: ReviewGateStatus.PENDING_REVIEW,
  })
  shariahReviewStatus!: ReviewGateStatus;

  /**
   * Overall product / offering lifecycle status
   */
  @Column({
    type: 'enum',
    enum: OfferingStatus,
    default: OfferingStatus.PENDING_APPROVAL,
  })
  offeringStatus!: OfferingStatus;

  /**
   * Tranche token supply (set when structured or tokenized)
   */
  @Column('decimal', {
    precision: 20,
    scale: 4,
    nullable: true,
    transformer: nullableDecimalTransformer,
  })
  tokenSupply!: number | null;

  /**
   * Price per token/share for this tranche
   */
  @Column('decimal', {
    precision: 15,
    scale: 2,
    nullable: true,
    transformer: nullableDecimalTransformer,
  })
  unitPrice!: number | null;

  /**
   * Capital raised specifically for this tranche
   */
  @Column('decimal', {
    precision: 15,
    scale: 2,
    default: 0,
    transformer: requiredDecimalTransformer,
  })
  funded!: number;

  /**
   * Count of unique investors in this tranche
   */
  @Column('int', { default: 0 })
  investors!: number;

  /**
   * On-chain token contract address for this tranche
   */
  @Column({ type: 'varchar', nullable: true })
  tokenAddress!: string | null;

  /**
   * On-chain governance contract address for this tranche
   */
  @Column({ type: 'varchar', nullable: true })
  governanceAddress!: string | null;

  /**
   * On-chain treasury / vault proxy address for this tranche
   */
  @Column({ type: 'varchar', nullable: true })
  treasuryAddress!: string | null;

  /**
   * Blockchain ticker symbol for this tranche
   */
  @Column({ type: 'varchar', nullable: true })
  symbol!: string | null;

  /**
   * IPFS metadata hash for this tranche
   */
  @Column({ type: 'text', nullable: true })
  metadataHash!: string | null;

  @Column({ type: 'timestamp', nullable: true })
  lastPriceSync!: Date | null;

  @CreateDateColumn()
  createdAt!: Date;

  @UpdateDateColumn()
  updatedAt!: Date;
}
