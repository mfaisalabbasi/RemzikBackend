import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
  JoinColumn,
} from 'typeorm';
import { InvestorProfile } from '../../investor/investor.entity';
import { Asset } from '../../asset/asset.entity';
import { InvestmentProduct } from '../../asset/investment-product.entity';
import { TradeStatus } from './enums/trade-status.enum';
import { SecondaryMarketListing } from '../listing/listing.entity';

export enum SettlementMode {
  OFF_CHAIN = 'OFF_CHAIN',
  ON_CHAIN = 'ON_CHAIN',
}

@Entity('trades')
@Index(['txHash'], { unique: true, where: '"txHash" IS NOT NULL' })
@Index('UQ_trades_buyer_idempotency', ['buyerId', 'idempotencyKey'], {
  unique: true,
  where: '"idempotencyKey" IS NOT NULL',
})
export class Trade {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid', nullable: true })
  buyerId?: string | null;

  @ManyToOne(() => InvestorProfile, { nullable: true })
  @JoinColumn({ name: 'buyerId' })
  @Index()
  buyer: InvestorProfile;

  @ManyToOne(() => InvestorProfile, { nullable: false })
  @Index()
  seller: InvestorProfile;

  @ManyToOne(() => Asset, { nullable: false })
  @Index()
  asset: Asset;

  @ManyToOne(() => InvestmentProduct, {
    onDelete: 'SET NULL',
    nullable: true,
  })
  @JoinColumn({ name: 'productId' })
  product?: InvestmentProduct | null;

  @Index()
  @Column({ type: 'varchar', nullable: true })
  productId: string | null;

  @Column('int')
  units: number;

  @Column('decimal', { precision: 18, scale: 4 })
  pricePerUnit: number;

  @Column('decimal', { precision: 18, scale: 4 })
  totalPrice: number;

  @Column({
    type: 'enum',
    enum: TradeStatus,
    default: TradeStatus.PENDING,
  })
  status: TradeStatus;

  @Column()
  listingId: string;

  @ManyToOne(() => SecondaryMarketListing)
  @JoinColumn({ name: 'listingId' })
  listing: SecondaryMarketListing;

  @Column({ type: 'timestamp', nullable: true })
  executedAt: Date;

  @Column({ type: 'varchar', nullable: true })
  txHash: string | null;

  @Column({ type: 'varchar', length: 128, nullable: true })
  idempotencyKey?: string | null;

  @Column({
    type: 'enum',
    enum: SettlementMode,
    default: SettlementMode.OFF_CHAIN,
  })
  settlementMode: SettlementMode;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
