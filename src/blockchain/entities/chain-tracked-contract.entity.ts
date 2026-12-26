import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  Unique,
  UpdateDateColumn,
} from 'typeorm';

@Entity('chain_tracked_contracts')
@Unique('UQ_chain_tracked_contract', ['chainId', 'address'])
export class ChainTrackedContract {
  @PrimaryGeneratedColumn()
  id: number;

  @Index()
  @Column({ type: 'int' })
  chainId: number;

  @Index()
  @Column({ type: 'varchar', length: 42 })
  address: string;

  @Index()
  @Column({ type: 'varchar', length: 64 })
  contractType: string;

  @Column({ type: 'varchar', length: 128, default: 'SmartContract' })
  label: string;

  @Column({ type: 'varchar', length: 32, default: 'env' })
  source: string;

  @Index()
  @Column({ type: 'varchar', length: 64, nullable: true })
  assetId: string | null;

  @Column({ type: 'varchar', length: 180, nullable: true })
  assetTitle: string | null;

  @Index()
  @Column({ type: 'varchar', length: 64, nullable: true })
  productId: string | null;

  @Column({ type: 'varchar', length: 180, nullable: true })
  productName: string | null;

  @Column({ type: 'bigint', nullable: true })
  deploymentBlock: string | null;

  @Column({ type: 'boolean', default: true })
  isActive: boolean;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
