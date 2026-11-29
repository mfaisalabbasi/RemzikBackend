import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  ManyToOne,
  JoinColumn,
  CreateDateColumn,
  Index,
} from 'typeorm';
import { Asset } from '../asset/asset.entity';
import { InvestmentProduct } from '../asset/investment-product.entity';

@Entity('governance_proposals')
export class GovernanceProposal {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column()
  proposalId!: number; // Mapping to on-chain ID

  @Column()
  description!: string;

  @Column({
    type: 'varchar',
    default: 'PENDING',
  })
  status!: 'PENDING' | 'ACTIVE' | 'EXECUTED' | 'LIQUIDATED';

  @ManyToOne(() => Asset, (asset) => asset.governanceProposals)
  asset!: Asset;

  @ManyToOne(() => InvestmentProduct, {
    onDelete: 'SET NULL',
    nullable: true,
  })
  @JoinColumn({ name: 'productId' })
  product?: InvestmentProduct | null;

  @Index()
  @Column({ type: 'varchar', nullable: true })
  productId?: string | null;

  @CreateDateColumn()
  createdAt!: Date;
}
