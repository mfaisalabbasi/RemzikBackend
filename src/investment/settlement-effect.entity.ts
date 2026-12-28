import { Entity, PrimaryColumn, CreateDateColumn } from 'typeorm';

@Entity('settlement_effects')
export class SettlementEffect {
  @PrimaryColumn({ name: 'effect_key', type: 'varchar', length: 255 })
  effectKey: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamp' })
  createdAt: Date;
}
