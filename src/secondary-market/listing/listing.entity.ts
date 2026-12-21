import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
  ManyToOne,
  JoinColumn,
} from 'typeorm';
import { ListingStatus } from './enums/listing-status.enum';
import { Asset } from 'src/asset/asset.entity';
import { InvestmentProduct } from 'src/asset/investment-product.entity';

@Entity('secondary_market_listings')
@Index(['txHash'], { unique: true, where: '"txHash" IS NOT NULL' })
@Index('UQ_listings_seller_idempotency', ['sellerId', 'idempotencyKey'], {
  unique: true,
  where: '"idempotencyKey" IS NOT NULL',
})
export class SecondaryMarketListing {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index()
  @Column()
  assetId: string;

  @ManyToOne(() => Asset, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'assetId' })
  asset: Asset;

  @Index()
  @Column({ type: 'varchar', nullable: true })
  productId: string | null;

  @ManyToOne(() => InvestmentProduct, {
    onDelete: 'SET NULL',
    nullable: true,
  })
  @JoinColumn({ name: 'productId' })
  product?: InvestmentProduct | null;

  @Column({ type: 'varchar', nullable: true })
  tokenAddress: string | null;

  @Column({ type: 'varchar', nullable: true })
  txHash: string | null;

  @Column({ type: 'varchar', length: 128, nullable: true })
  idempotencyKey?: string | null;

  @Index()
  @Column()
  sellerId: string;

  @Column('decimal', { precision: 18, scale: 6 })
  unitsForSale: number;

  @Column('decimal', { precision: 18, scale: 2 })
  pricePerUnit: number;

  @Index()
  @Column({
    type: 'enum',
    enum: ListingStatus,
    default: ListingStatus.ACTIVE,
  })
  status: ListingStatus;

  @Column({ type: 'timestamp', nullable: true })
  expiresAt: Date | null;

  @Column({ type: 'varchar', default: 'PENDING' })
  blockchainStatus: string;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
