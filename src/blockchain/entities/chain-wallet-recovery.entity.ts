import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  Unique,
} from 'typeorm';

@Entity('chain_wallet_recoveries')
@Unique('UQ_chain_recovery_log', ['chainId', 'txHash', 'logIndex'])
export class ChainWalletRecovery {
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
  oldWallet: string;

  @Index()
  @Column({ type: 'varchar', length: 42 })
  newWallet: string;

  @Column({ type: 'numeric', precision: 78, scale: 0 })
  amountRaw: string;

  @Index()
  @Column({ type: 'bigint' })
  blockNumber: string;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;
}
