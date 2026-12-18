import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ethers } from 'ethers';
import { User } from '../../../user/user.entity';

interface UserWithOptionalFreeze extends User {
  isFrozen?: boolean;
}

@Injectable()
export class IdentityEventHandler {
  private readonly logger = new Logger(IdentityEventHandler.name);

  constructor(private readonly dataSource: DataSource) {}

  private formatError(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  private normalizeWallet(address: string): string {
    try {
      return ethers.getAddress(address.trim());
    } catch {
      return address.trim().toLowerCase();
    }
  }

  private async findUserByWallet(walletAddress: string): Promise<User | null> {
    const userRepository = this.dataSource.getRepository(User);
    const normalized = this.normalizeWallet(walletAddress);

    return userRepository
      .createQueryBuilder('user')
      .where('LOWER(user.walletAddress) = LOWER(:wallet)', {
        wallet: normalized,
      })
      .getOne();
  }

  async handleIdentityUpdated(
    investorWallet: string,
    isVerified: boolean,
    txHash: string,
  ): Promise<void> {
    const userRepository = this.dataSource.getRepository(User);

    try {
      const user = await this.findUserByWallet(investorWallet);

      if (!user) {
        this.logger.warn(
          `IdentityUpdated event received for unknown wallet ${investorWallet} (Tx: ${txHash}). Skipping DB sync.`,
        );
        return;
      }

      if (user.isVerified === isVerified) {
        return;
      }

      user.isVerified = isVerified;
      await userRepository.save(user);

      this.logger.log(
        `Synced IdentityUpdated for wallet ${user.walletAddress || investorWallet} -> isVerified: ${isVerified} (Tx: ${txHash})`,
      );
    } catch (error: unknown) {
      const stack = error instanceof Error ? error.stack : undefined;
      this.logger.error(
        `Failed to handle IdentityUpdated event for wallet ${investorWallet}: ${this.formatError(error)}`,
        stack,
      );
    }
  }

  async handleIdentityFreezeToggled(
    investorWallet: string,
    isFrozen: boolean,
    txHash: string,
  ): Promise<void> {
    const userRepository = this.dataSource.getRepository(User);

    try {
      const user = (await this.findUserByWallet(
        investorWallet,
      )) as UserWithOptionalFreeze | null;

      if (!user) {
        this.logger.warn(
          `IdentityFreezeToggled event received for unknown wallet ${investorWallet} (Tx: ${txHash}). Skipping DB sync.`,
        );
        return;
      }

      if ('isFrozen' in user && user.isFrozen !== isFrozen) {
        user.isFrozen = isFrozen;
        await userRepository.save(user);
        this.logger.log(
          `Synced IdentityFreezeToggled for wallet ${user.walletAddress || investorWallet} -> isFrozen: ${isFrozen} (Tx: ${txHash})`,
        );
      }
    } catch (error: unknown) {
      const stack = error instanceof Error ? error.stack : undefined;
      this.logger.error(
        `Failed to handle IdentityFreezeToggled event for wallet ${investorWallet}: ${this.formatError(error)}`,
        stack,
      );
    }
  }
}
