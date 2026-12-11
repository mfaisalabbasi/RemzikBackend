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

export type GovernanceProposalStatus =
  | 'PENDING'
  | 'ACTIVE'
  | 'EXECUTED'
  | 'LIQUIDATED';

@Entity('governance_proposals')
export class GovernanceProposal {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Index()
  @Column()
  proposalId!: number;

  @Column()
  description!: string;

  @Column({
    type: 'varchar',
    default: 'PENDING',
  })
  status!: GovernanceProposalStatus;

  @Column({ type: 'varchar', nullable: true })
  txHash?: string | null;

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
