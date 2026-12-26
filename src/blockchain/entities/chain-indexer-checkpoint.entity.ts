import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  Unique,
  UpdateDateColumn,
} from 'typeorm';

@Entity('chain_indexer_checkpoints')
@Unique('UQ_chain_checkpoint_chain_scope', ['chainId', 'scopeKey'])
export class ChainIndexerCheckpoint {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ type: 'int' })
  chainId: number;

  @Column({ type: 'varchar', length: 64, default: 'global' })
  scopeKey: string;

  @Column({ type: 'bigint', default: '0' })
  lastIndexedBlock: string;

  @Column({ type: 'bigint', default: '0' })
  lastObservedBlock: string;

  @Column({ type: 'varchar', length: 66, nullable: true })
  lastBlockHash: string | null;

  @Column({ type: 'varchar', length: 32, default: 'IDLE' })
  status: string;

  @Column({ type: 'text', nullable: true })
  lastError: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  lastRunAt: Date | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
