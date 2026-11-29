import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  JoinColumn,
  CreateDateColumn,
  UpdateDateColumn,
} from 'typeorm';
import { Asset } from '../../asset/asset.entity';
import { InvestmentProduct } from '../../asset/investment-product.entity';

@Entity('asset_tokens')
export class AssetToken {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  /**
   * Underlying physical property (ManyToOne so multiple tranches per asset can be tokenized)
   */
  @ManyToOne(() => Asset, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn()
  asset!: Asset;

  /**
   * Specific investment product / tranche being tokenized
   */
  @ManyToOne(() => InvestmentProduct, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn()
  product?: InvestmentProduct | null;

  /**
   * ✅ PRECISION UPDATE: Total number of shares
   */
  @Column({ type: 'decimal', precision: 20, scale: 4, default: 0 })
  totalShares!: number;

  /**
   * Price of one share (Currency: Scale 2)
   */
  @Column('decimal', {
    precision: 15,
    scale: 2,
    transformer: {
      to: (v: number) => v,
      from: (v: string) => parseFloat(v),
    },
  })
  sharePrice!: number;

  /**
   * ✅ PRECISION UPDATE: Shares still available
   */
  @Column({ type: 'decimal', precision: 20, scale: 4, default: 0 })
  availableShares!: number;

  /**
   * ✅ TOKEN DECIMALS: Number of decimals the token uses (e.g., 18 or 6)
   */
  @Column({ type: 'int', default: 18 })
  decimals!: number;

  @CreateDateColumn()
  createdAt!: Date;

  @UpdateDateColumn()
  updatedAt!: Date;
}
