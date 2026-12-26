import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  Unique,
} from 'typeorm';

@Entity('chain_token_transfers')
@Unique('UQ_chain_transfer_log', ['chainId', 'txHash', 'logIndex'])
export class ChainTokenTransfer {
  @PrimaryGeneratedColumn()
  id: number;

  @Index()
  @Column({ type: 'int' })
  chainId: number;

  @Index()
  @Column({ type: 'varchar', length: 66 })
  txHash: string;

  @Column({ type: 'int', default: 0 })
  logIndex: number;

  @Index()
  @Column({ type: 'varchar', length: 42 })
  tokenAddress: string;

  @Index()
  @Column({ type: 'varchar', length: 42 })
  fromAddress: string;

  @Index()
  @Column({ type: 'varchar', length: 42 })
  toAddress: string;

  @Column({ type: 'numeric', precision: 78, scale: 0 })
  amountRaw: string;

  @Index()
  @Column({ type: 'bigint' })
  blockNumber: string;

  @Column({ type: 'boolean', default: false })
  isMint: boolean;

  @Column({ type: 'boolean', default: false })
  isBurn: boolean;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;
}
