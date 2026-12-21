import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  JoinColumn,
  CreateDateColumn,
  Index,
} from 'typeorm';
import { Asset } from 'src/asset/asset.entity';
import { InvestmentProduct } from 'src/asset/investment-product.entity';
import { InvestorProfile } from 'src/investor/investor.entity';
import { PayoutStatus } from './enums/payout-status.enum';

export enum DistributionMode {
  OFF_CHAIN = 'OFF_CHAIN',
  ON_CHAIN = 'ON_CHAIN',
}

@Entity('distributions')
@Index(['batchId', 'investor'], { unique: true })
@Index('UQ_distributions_claim_tx_hash_not_null', ['claimTxHash'], {
  unique: true,
  where: '"claimTxHash" IS NOT NULL',
})
@Index(['asset', 'productId'])
export class Distribution {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => Asset, { nullable: false })
  asset!: Asset;

  @ManyToOne(() => InvestmentProduct, {
    onDelete: 'SET NULL',
    nullable: true,
  })
  @JoinColumn({ name: 'productId' })
  product?: InvestmentProduct | null;

  @Index()
  @Column({ type: 'varchar', nullable: true })
  productId!: string | null;

  @ManyToOne(() => InvestorProfile, { nullable: false })
  investor!: InvestorProfile;

  @Column('decimal', { precision: 18, scale: 2 })
  amount!: number;

  @Column()
  period!: string;

  @Column({ type: 'enum', enum: PayoutStatus, default: PayoutStatus.PENDING })
  status!: PayoutStatus;

  @Column({
    type: 'enum',
    enum: DistributionMode,
    default: DistributionMode.OFF_CHAIN,
  })
  distributionMode!: DistributionMode;

  @Column({ type: 'jsonb', nullable: true })
  merkleProof!: string[];

  @Column({ type: 'varchar', nullable: true })
  claimTxHash!: string | null;

  @Column({ type: 'timestamp', nullable: true })
  claimedAt!: Date | null;

  @Column({ nullable: true })
  batchId!: string;

  @CreateDateColumn()
  createdAt!: Date;
}
