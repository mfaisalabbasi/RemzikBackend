import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

@Entity('chain_reconciliation_findings')
export class ChainReconciliationFinding {
  @PrimaryGeneratedColumn()
  id: number;

  @Index()
  @Column({ type: 'int' })
  chainId: number;

  @Index()
  @Column({ type: 'varchar', length: 64 })
  category: string;

  @Index()
  @Column({ type: 'varchar', length: 128 })
  subjectKey: string;

  @Column({ type: 'varchar', length: 78, nullable: true })
  web2Value: string | null;

  @Column({ type: 'varchar', length: 78, nullable: true })
  web3Value: string | null;

  @Column({ type: 'varchar', length: 78, nullable: true })
  deltaRaw: string | null;

  @Index()
  @Column({ type: 'varchar', length: 32, default: 'OPEN' })
  status: string;

  @Column({ type: 'varchar', length: 66, nullable: true })
  txHash: string | null;

  @Column({ type: 'text', nullable: true })
  notes: string | null;

  @Column({ type: 'timestamptz' })
  comparedAt: Date;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
