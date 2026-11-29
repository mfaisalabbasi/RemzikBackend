import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  JoinColumn,
  Index,
  CreateDateColumn,
  UpdateDateColumn,
} from 'typeorm';
import { InvestorProfile } from '../investor/investor.entity';
import { Asset } from '../asset/asset.entity';
import { InvestmentProduct } from '../asset/investment-product.entity';

@Entity('ownerships')
@Index(['investorId', 'assetId', 'productId'])
export class Ownership {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /**
   * Who owns
   */
  @ManyToOne(() => InvestorProfile, { nullable: false })
  @JoinColumn({ name: 'investorId' })
  investor: InvestorProfile;

  @Index()
  @Column()
  investorId: string;

  /**
   * What asset
   */
  @ManyToOne(() => Asset, { nullable: false })
  @JoinColumn({ name: 'assetId' })
  asset: Asset;

  @Index()
  @Column()
  assetId: string;

  /**
   * Specific tranche / investment product (nullable for legacy asset-level rows)
   */
  @ManyToOne(() => InvestmentProduct, {
    onDelete: 'SET NULL',
    nullable: true,
  })
  @JoinColumn({ name: 'productId' })
  product?: InvestmentProduct | null;

  @Index()
  @Column({ type: 'varchar', nullable: true })
  productId: string | null;

  /**
   * Number of shares owned
   */
  @Column('decimal', { precision: 15, scale: 4, default: 0 })
  shares: number;

  /**
   * Number of units available for trading/sale
   */
  @Column('decimal', { precision: 15, scale: 4, default: 0 })
  units: number;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
