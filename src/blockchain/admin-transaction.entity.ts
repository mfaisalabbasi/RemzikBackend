import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

export enum AdminTransactionStatus {
  CREATED = 'CREATED',
  SUBMITTED = 'SUBMITTED',
  PENDING = 'PENDING',
  CONFIRMED = 'CONFIRMED',
  FAILED = 'FAILED',
  REPLACED = 'REPLACED',
  NEEDS_AUDIT = 'NEEDS_AUDIT',
}

@Entity('admin_transactions')
@Index(
  'IDX_admin_tx_operation_key',
  ['chainId', 'adminAddress', 'operationKey'],
  {
    unique: true,
  },
)
@Index('IDX_admin_tx_status_lease', ['status', 'leaseExpiresAt'])
@Index('UQ_admin_tx_active_nonce', ['chainId', 'adminAddress', 'nonce'], {
  unique: true,
  where: `"nonce" IS NOT NULL AND "status" IN ('CREATED','SUBMITTED','PENDING','CONFIRMED','NEEDS_AUDIT')`,
})
export class AdminTransaction {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'int' })
  chainId: number;

  @Column({ type: 'varchar', length: 42 })
  adminAddress: string;

  @Column({ type: 'varchar', length: 128 })
  operationType: string;

  @Column({ type: 'varchar', length: 255 })
  operationKey: string;

  @Column({ type: 'varchar', length: 42 })
  targetContract: string;

  @Column({ type: 'text' })
  encodedData: string;

  @Column({ type: 'varchar', length: 78, default: '0' })
  valueWei: string;

  @Column({ type: 'int', nullable: true })
  nonce: number | null;

  @Column({ type: 'varchar', length: 66, nullable: true })
  signedTxHash: string | null;

  @Column({ type: 'varchar', length: 66, nullable: true })
  txHash: string | null;

  @Column({ type: 'bigint', nullable: true })
  blockNumber: string | null;

  @Column({
    type: 'enum',
    enum: AdminTransactionStatus,
    enumName: 'admin_transaction_status_enum',
    default: AdminTransactionStatus.CREATED,
  })
  status: AdminTransactionStatus;

  @Column({ type: 'int', default: 0 })
  attemptCount: number;

  @Column({ type: 'bigint', default: '0' })
  leaseEpoch: string;

  @Column({ type: 'varchar', length: 128, nullable: true })
  leaseOwner: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  leaseExpiresAt: Date | null;

  @Column({ type: 'text', nullable: true })
  failureReason: string | null;

  @Column({ type: 'text', nullable: true })
  reconciliationNote: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  submittedAt: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  confirmedAt: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  lastReconciledAt: Date | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
