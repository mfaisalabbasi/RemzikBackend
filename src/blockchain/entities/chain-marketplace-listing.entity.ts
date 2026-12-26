import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  Unique,
  UpdateDateColumn,
} from 'typeorm';

@Entity('chain_marketplace_listings')
@Unique('UQ_chain_marketplace_listing', ['chainId', 'listingId'])
export class ChainMarketplaceListing {
  @PrimaryGeneratedColumn()
  id: number;

  @Index()
  @Column({ type: 'int' })
  chainId: number;

  @Index()
  @Column({ type: 'varchar', length: 128 })
  listingId: string;

  @Index()
  @Column({ type: 'varchar', length: 42, nullable: true })
  seller: string | null;

  @Index()
  @Column({ type: 'varchar', length: 42, nullable: true })
  tokenAddress: string | null;

  @Column({ type: 'varchar', length: 42, nullable: true })
  paymentToken: string | null;

  @Column({ type: 'numeric', precision: 78, scale: 0, nullable: true })
  initialAmountRaw: string | null;

  @Column({ type: 'numeric', precision: 78, scale: 0, nullable: true })
  pricePerUnitRaw: string | null;

  @Column({ type: 'varchar', length: 32, default: 'CREATED' })
  lastEventType: string;

  @Column({ type: 'varchar', length: 66, nullable: true })
  lastTxHash: string | null;

  @Column({ type: 'bigint', nullable: true })
  lastBlockNumber: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
