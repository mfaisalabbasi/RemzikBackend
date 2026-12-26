import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  Index,
} from 'typeorm';

@Entity('chain_events_log')
@Index(['txHash', 'logIndex'], { unique: true })
export class ChainEventLog {
  @PrimaryGeneratedColumn()
  id: number;

  @Index()
  @Column({ type: 'int', nullable: true })
  chainId: number | null;

  @Index()
  @Column()
  txHash: string;

  @Column({ type: 'int', default: 0 })
  logIndex: number;

  @Index()
  @Column()
  eventName: string;

  @Column({ default: 'SmartContract' })
  contractName: string;

  @Column({ type: 'varchar', length: 66, nullable: true })
  blockHash: string | null;

  @Column('jsonb')
  eventData: any;

  @Index()
  @Column({
    type: 'varchar',
    nullable: true,
    transformer: {
      to: (value: number | string) => (value != null ? String(value) : null),
      from: (value: string | null) => (value != null ? Number(value) : null),
    },
  })
  blockNumber: number;

  @CreateDateColumn()
  createdAt: Date;
}
