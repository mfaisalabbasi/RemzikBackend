import {
  Injectable,
  UnauthorizedException,
  BadRequestException,
  ConflictException,
  InternalServerErrorException,
  Logger,
  Inject,
  forwardRef,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, EntityManager } from 'typeorm';
import { JwtService } from '@nestjs/jwt';
import type { Response } from 'express';
import * as bcrypt from 'bcrypt';
import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import * as nodemailer from 'nodemailer';
import { ethers } from 'ethers';

import { User } from './user.entity';
import { CreateUserDto } from './dto/create-user.dto';
import { RegisterWithKycDto } from './dto/register-with-kyc.dto';
import { ChangePasswordDto } from './dto/change-password.dto';

import { UserRole } from './enums/user-role.enum';
import { KycProfile } from '../kyc/kyc.entity';
import { KycStatus } from '../kyc/enums/kyc-status.enum';

import { PartnerService } from '../partner/partner.service';
import { InvestorService } from '../investor/investor.service';
import { StorageService } from '../storage/storage.service';
import { WalletService } from '../wallet/wallet.service';
import { WalletProvisionService } from '../auth/wallet-provision.service';
import { NotificationOrchestrator } from 'src/notifications/notifications.orchestrator';

interface KycUploadFiles {
  idDocument?: Express.Multer.File[];
  addressProof?: Express.Multer.File[];
}

export interface AuthUserPayload {
  id: string;
  name: string;
  email: string;
  phone: string;
  role: UserRole;
  walletAddress?: string;
  isVerified?: boolean;
}

export interface AuthResponse {
  accessToken: string;
  message: string;
  user: AuthUserPayload;
}

export interface SyncWalletResponse {
  message: string;
  walletAddress: string;
  privyUserId?: string;
}

const POST_COMMIT_TIMEOUT_MS = 5000;

@Injectable()
export class UserService {
  private readonly logger = new Logger(UserService.name);

  constructor(
    @InjectRepository(User) private readonly userRepo: Repository<User>,
    private readonly jwtService: JwtService,
    private readonly dataSource: DataSource,
    private readonly partnerService: PartnerService,
    private readonly investorService: InvestorService,
    private readonly storageService: StorageService,
    private readonly notificationOrchestrator: NotificationOrchestrator,
    private readonly walletService: WalletService,
    @Inject(forwardRef(() => WalletProvisionService))
    private readonly walletProvisionService: WalletProvisionService,
  ) {}

  private formatError(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  private extractPgErrorCode(err: unknown): string | undefined {
    if (typeof err === 'object' && err !== null && 'code' in err) {
      return String((err as { code?: unknown }).code ?? '');
    }
    return undefined;
  }

  private buildAuthToken(user: User): string {
    return this.jwtService.sign({
      userId: user.id,
      sub: user.id,
      role: user.role,
      isActive: user.isActive,
    });
  }

  private setAuthCookie(res: Response, token: string): void {
    res.cookie('accessToken', token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      path: '/',
      maxAge: 1000 * 60 * 60 * 24,
    });
  }

  private async runWithTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
    label: string,
  ): Promise<T | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => {
            this.logger.warn(
              `[${label}] Timed out after ${timeoutMs}ms; continuing in background.`,
            );
            resolve(null);
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async provisionPrivyWalletSafe(userId: string): Promise<void> {
    try {
      await this.walletProvisionService.provisionMobileWallet(userId);
    } catch (err: unknown) {
      this.logger.warn(
        `[WalletProvision] Deferred/failed during auth for user ${userId}: ${this.formatError(err)}`,
      );
    }
  }

  private schedulePostRegistrationTasks(
    userId: string,
    notificationPayload: {
      title: string;
      message: string;
      timestamp: Date;
    },
    walletPromise?: Promise<void>,
  ): void {
    const task = async () => {
      if (walletPromise) {
        await walletPromise;
      }
      try {
        await this.notificationOrchestrator.buildAndSave(
          userId,
          'user.registered',
          notificationPayload,
        );
      } catch (err: unknown) {
        this.logger.error(
          `Failed to send registration notification: ${this.formatError(err)}`,
        );
      }
    };

    void task();
  }

  async registerWithKyc(
    dto: RegisterWithKycDto,
    files: KycUploadFiles,
    res: Response,
  ): Promise<AuthResponse> {
    const email = dto.email.trim().toLowerCase();
    const phone = dto.phone.trim();

    if (dto.role === UserRole.ADMIN) {
      throw new BadRequestException('Unauthorized role selection.');
    }

    const existing = await this.userRepo.findOne({
      where: [{ email }, { phone }],
    });
    if (existing) {
      throw new ConflictException('Email or Phone number already exists');
    }

    let idDocumentUrl: string | null = null;
    let addressProofUrl: string | null = null;

    try {
      if (files?.idDocument?.[0]) {
        idDocumentUrl = await this.storageService.uploadFile(
          files.idDocument[0],
          'kyc/ids',
        );
      }
      if (files?.addressProof?.[0]) {
        addressProofUrl = await this.storageService.uploadFile(
          files.addressProof[0],
          'kyc/address',
        );
      }
    } catch (error: unknown) {
      this.logger.error(`S3 Upload Failed: ${this.formatError(error)}`);
      throw new InternalServerErrorException('Failed to upload KYC documents.');
    }

    const hashedPassword = await bcrypt.hash(dto.password, 10);
    let savedUserId: string | null = null;

    try {
      const result: AuthResponse = await this.dataSource.transaction(
        async (manager: EntityManager) => {
          const user = manager.create(User, {
            email,
            name: dto.name.trim(),
            phone,
            password: hashedPassword,
            role: dto.role ?? UserRole.INVESTOR,
          });
          const savedUser = await manager.save(user);
          savedUserId = savedUser.id;

          await this.walletService.getOrCreateWallet(savedUser.id, manager);

          if (savedUser.role === UserRole.PARTNER) {
            await this.partnerService.createProfile(
              savedUser.id,
              { companyName: 'Remzic Partner' },
              manager,
            );
          } else if (savedUser.role === UserRole.INVESTOR) {
            await this.investorService.createProfile(savedUser.id, manager);
          }

          const kyc = new KycProfile();
          kyc.fullName = dto.fullName;
          kyc.dob = dto.dob;
          kyc.idDocumentUrl = idDocumentUrl ?? '';
          kyc.addressProofUrl = addressProofUrl ?? '';
          kyc.status = KycStatus.PENDING;
          kyc.user = savedUser;

          await manager.save(kyc);

          const token = this.buildAuthToken(savedUser);
          this.setAuthCookie(res, token);

          return {
            accessToken: token,
            message: 'Account and KYC submitted successfully',
            user: {
              id: savedUser.id,
              name: savedUser.name,
              email: savedUser.email,
              phone: savedUser.phone,
              role: savedUser.role,
              walletAddress: savedUser.walletAddress,
              isVerified: savedUser.isVerified,
            },
          };
        },
      );

      if (savedUserId) {
        const walletProvisionPromise =
          this.provisionPrivyWalletSafe(savedUserId);
        await this.runWithTimeout(
          walletProvisionPromise,
          POST_COMMIT_TIMEOUT_MS,
          'PrivyWalletProvision',
        );

        const refreshedUser = await this.userRepo.findOne({
          where: { id: savedUserId },
        });
        if (refreshedUser?.walletAddress) {
          result.user.walletAddress = refreshedUser.walletAddress;
        }

        this.schedulePostRegistrationTasks(
          savedUserId,
          {
            title: 'Account Registered & KYC Submitted',
            message:
              'Your account has been created and your verification documents are under review.',
            timestamp: new Date(),
          },
          walletProvisionPromise,
        );
      }

      return result;
    } catch (error: unknown) {
      this.logger.error(
        `Transaction Failed, cleaning up storage: ${this.formatError(error)}`,
      );

      const cleanupTasks: Promise<void>[] = [];
      if (idDocumentUrl) {
        cleanupTasks.push(this.storageService.deleteFile(idDocumentUrl));
      }
      if (addressProofUrl) {
        cleanupTasks.push(this.storageService.deleteFile(addressProofUrl));
      }

      await Promise.all(cleanupTasks);

      if (
        error instanceof BadRequestException ||
        error instanceof ConflictException
      ) {
        throw error;
      }
      if (this.extractPgErrorCode(error) === '23505') {
        throw new ConflictException('Email or Phone number already exists');
      }
      throw new InternalServerErrorException(
        'Registration failed. Storage cleaned up.',
      );
    }
  }

  async validateUser(email: string, password: string): Promise<User> {
    const normalizedEmail = email.trim().toLowerCase();
    const user = await this.userRepo.findOne({
      where: { email: normalizedEmail },
      relations: ['kyc'],
    });

    if (!user) throw new UnauthorizedException('Invalid credentials');
    if (user.isActive === false) {
      throw new UnauthorizedException('Account is deactivated.');
    }
    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) throw new UnauthorizedException('Invalid credentials');

    return user;
  }

  async register(dto: CreateUserDto, res: Response): Promise<AuthResponse> {
    const email = dto.email.trim().toLowerCase();
    const phone = dto.phone.trim();

    if (dto.role === UserRole.ADMIN) {
      throw new BadRequestException('Unauthorized role selection.');
    }

    const existing = await this.userRepo.findOne({
      where: [{ email }, { phone }],
    });
    if (existing) {
      throw new ConflictException('Email or Phone number already exists');
    }

    const hashedPassword = await bcrypt.hash(dto.password, 10);

    try {
      const savedUser = await this.dataSource.transaction(async (manager) => {
        const user = manager.create(User, {
          ...dto,
          email,
          name: dto.name.trim(),
          phone,
          password: hashedPassword,
          role: dto.role ?? UserRole.INVESTOR,
        });
        const saved = await manager.save(user);

        await this.walletService.getOrCreateWallet(saved.id, manager);

        if (saved.role === UserRole.PARTNER) {
          await this.partnerService.createProfile(
            saved.id,
            { companyName: 'Remzik Partner' },
            manager,
          );
        } else if (saved.role === UserRole.INVESTOR) {
          await this.investorService.createProfile(saved.id, manager);
        }

        return saved;
      });

      const token = this.buildAuthToken(savedUser);
      this.setAuthCookie(res, token);

      const walletProvisionPromise = this.provisionPrivyWalletSafe(
        savedUser.id,
      );
      await this.runWithTimeout(
        walletProvisionPromise,
        POST_COMMIT_TIMEOUT_MS,
        'PrivyWalletProvision',
      );

      const refreshedUser = await this.userRepo.findOne({
        where: { id: savedUser.id },
      });

      this.schedulePostRegistrationTasks(
        savedUser.id,
        {
          title: 'Welcome to Remzik!',
          message: 'Your account has been created successfully.',
          timestamp: new Date(),
        },
        walletProvisionPromise,
      );

      return {
        accessToken: token,
        message: 'User created successfully',
        user: {
          id: savedUser.id,
          name: savedUser.name,
          email: savedUser.email,
          phone: savedUser.phone,
          role: savedUser.role,
          walletAddress:
            refreshedUser?.walletAddress ?? savedUser.walletAddress,
        },
      };
    } catch (error: unknown) {
      if (
        error instanceof BadRequestException ||
        error instanceof ConflictException
      ) {
        throw error;
      }
      if (this.extractPgErrorCode(error) === '23505') {
        throw new ConflictException('Email or Phone number already exists');
      }
      throw new InternalServerErrorException('Registration failed.');
    }
  }

  async getMe(userId: string): Promise<User | null> {
    return this.userRepo.findOne({
      where: { id: userId },
      relations: ['kyc'],
    });
  }

  async syncWalletAddress(
    userId: string,
    walletAddress: string,
    privyUserId?: string,
  ): Promise<SyncWalletResponse> {
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) {
      throw new UnauthorizedException('User profile no longer exists');
    }

    if (!ethers.isAddress(walletAddress)) {
      throw new BadRequestException('Invalid wallet address.');
    }

    const formattedAddress = ethers.getAddress(walletAddress);

    const existingWalletOwner = await this.userRepo.findOne({
      where: { walletAddress: formattedAddress },
    });

    if (existingWalletOwner && existingWalletOwner.id !== userId) {
      throw new ConflictException(
        'This wallet address is already linked to another account',
      );
    }

    if (
      user.walletAddress &&
      ethers.getAddress(user.walletAddress) !== formattedAddress
    ) {
      const lockedAddress = ethers.getAddress(user.walletAddress);
      if (privyUserId) {
        user.privyUserId = privyUserId;
        await this.userRepo.save(user);
      }
      return {
        message:
          'Cryptographic wallet already anchored to profile; preserving active address',
        walletAddress: lockedAddress,
        privyUserId: user.privyUserId,
      };
    }

    user.walletAddress = formattedAddress;
    if (privyUserId) {
      user.privyUserId = privyUserId;
    }

    await this.userRepo.save(user);

    try {
      await this.notificationOrchestrator.buildAndSave(
        userId,
        'user.wallet_linked',
        {
          title: 'Wallet Connected',
          message:
            'Your cryptographic wallet has been successfully anchored to your profile.',
          walletAddress: formattedAddress,
          timestamp: new Date(),
        },
      );
    } catch (err: unknown) {
      this.logger.error(
        `Failed to send wallet link notification: ${this.formatError(err)}`,
      );
    }

    return {
      message:
        'Cryptographic wallet and Privy identity anchored to profile successfully',
      walletAddress: user.walletAddress,
      privyUserId: user.privyUserId,
    };
  }

  async updateFcmToken(
    userId: string,
    fcmToken: string,
  ): Promise<{ message: string }> {
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) {
      throw new UnauthorizedException('User profile no longer exists');
    }

    user.fcmToken = fcmToken;
    await this.userRepo.save(user);

    return {
      message: 'FCM token updated successfully',
    };
  }

  async changePassword(
    userId: string,
    dto: ChangePasswordDto,
  ): Promise<{ success: boolean; message: string }> {
    if (!userId) {
      throw new UnauthorizedException('Authenticated user not found.');
    }

    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) {
      throw new UnauthorizedException('User profile no longer exists');
    }

    const isMatch = await bcrypt.compare(dto.oldPassword, user.password);
    if (!isMatch) {
      throw new BadRequestException('Incorrect current password');
    }

    if (dto.oldPassword === dto.newPassword) {
      throw new BadRequestException(
        'New password must be different from the current password',
      );
    }

    user.password = await bcrypt.hash(dto.newPassword, 10);
    await this.userRepo.save(user);

    try {
      await this.notificationOrchestrator.buildAndSave(
        userId,
        'auth.password_changed',
        {
          title: 'Master Password Updated',
          message: 'Your account master password was changed successfully.',
          timestamp: new Date(),
        },
      );
    } catch (err: unknown) {
      this.logger.error(
        `Failed to send password change notification: ${this.formatError(err)}`,
      );
    }

    return {
      success: true,
      message: 'Password updated successfully',
    };
  }

  async forgotPassword(
    email: string,
  ): Promise<{ success: boolean; message: string }> {
    const formattedEmail = email.trim().toLowerCase();
    const user = await this.userRepo.findOne({
      where: { email: formattedEmail },
    });

    if (!user) {
      return {
        success: true,
        message: 'If an account exists, a reset code has been sent.',
      };
    }

    const resetToken = randomInt(100000, 1000000).toString();
    const hashedToken = createHash('sha256').update(resetToken).digest('hex');

    user.resetPasswordToken = hashedToken;
    user.resetPasswordExpires = new Date(Date.now() + 15 * 60 * 1000);

    await this.userRepo.save(user);

    try {
      await this.notificationOrchestrator.buildAndSave(
        user.id,
        'auth.forgot_password',
        {
          title: 'Password Reset Code',
          message: `Your verification code for password reset is: ${resetToken}`,
          resetCode: resetToken,
          timestamp: new Date(),
        },
      );
    } catch (err: unknown) {
      this.logger.error(
        `Failed to send reset code notification: ${this.formatError(err)}`,
      );
    }

    if (process.env.SMTP_USER && process.env.SMTP_PASS) {
      try {
        const port = Number(process.env.SMTP_PORT) || 465;
        const transporter = nodemailer.createTransport({
          host: process.env.SMTP_HOST || 'smtp.gmail.com',
          port,
          secure: port === 465,
          auth: {
            user: process.env.SMTP_USER,
            pass: process.env.SMTP_PASS,
          },
        });

        await transporter.sendMail({
          from: `"Remzic " <${process.env.SMTP_USER}>`,
          to: user.email,
          subject: 'Your Password Reset Verification Code',
          text: `Your password reset code is: ${resetToken}. It will expire in 15 minutes.`,
          html: `
            <div style="font-family: Arial, sans-serif; padding: 20px; background-color: #020B07; color: #F0FDF4; border-radius: 10px;">
              <h2 style="color: #34D399;">Password Reset Verification</h2>
              <p>You requested to reset your password. Use the verification code below:</p>
              <div style="font-size: 28px; font-weight: bold; letter-spacing: 4px; color: #34D399; margin: 20px 0;">
                ${resetToken}
              </div>
              <p style="color: #94A3B8; font-size: 12px;">This code will expire in 15 minutes. If you did not request this, please ignore this email.</p>
            </div>
          `,
        });
        this.logger.log(`Password reset email dispatched to ${user.email}`);
      } catch (mailErr: unknown) {
        this.logger.error(
          `Failed to dispatch SMTP email: ${this.formatError(mailErr)}`,
        );
      }
    } else if (process.env.NODE_ENV !== 'production') {
      this.logger.warn(
        `[DEVELOPMENT MODE] SMTP credentials not found in env. Raw Reset Code for ${user.email}: ${resetToken}`,
      );
    }

    return {
      success: true,
      message: 'If an account exists, a reset code has been sent.',
    };
  }

  async resetPassword(
    email: string,
    token: string,
    newPassword: string,
  ): Promise<{ success: boolean; message: string }> {
    const formattedEmail = email.trim().toLowerCase();
    const hashedToken = createHash('sha256').update(token.trim()).digest('hex');

    const user = await this.userRepo.findOne({
      where: { email: formattedEmail },
    });

    if (!user) {
      throw new BadRequestException('Invalid email or verification code.');
    }

    const storedToken = user.resetPasswordToken || '';
    const storedBuf = Buffer.from(storedToken, 'utf8');
    const candidateBuf = Buffer.from(hashedToken, 'utf8');
    const tokensMatch =
      storedBuf.length > 0 &&
      storedBuf.length === candidateBuf.length &&
      timingSafeEqual(storedBuf, candidateBuf);

    if (
      !tokensMatch ||
      !user.resetPasswordExpires ||
      user.resetPasswordExpires < new Date()
    ) {
      throw new BadRequestException('Invalid or expired verification code.');
    }

    user.password = await bcrypt.hash(newPassword, 10);
    user.resetPasswordToken = undefined;
    user.resetPasswordExpires = undefined;

    await this.userRepo.save(user);

    try {
      await this.notificationOrchestrator.buildAndSave(
        user.id,
        'auth.password_reset_success',
        {
          title: 'Password Reset Successful',
          message: 'Your account password was updated successfully.',
          timestamp: new Date(),
        },
      );
    } catch (err: unknown) {
      this.logger.error(
        `Failed to send reset confirmation: ${this.formatError(err)}`,
      );
    }

    return {
      success: true,
      message: 'Password reset successfully.',
    };
  }
}
