import {
  Controller,
  Post,
  Patch,
  Body,
  Res,
  UseInterceptors,
  UploadedFiles,
  UseGuards,
  Req,
  Inject,
  forwardRef,
  BadRequestException,
  UnauthorizedException,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { FileFieldsInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import type { Response, Request as ExpressRequest } from 'express';
import { ethers } from 'ethers';
import { UserService } from './user.service';
import { WalletProvisionService } from '../auth/wallet-provision.service';
import { CreateUserDto } from './dto/create-user.dto';
import { RegisterWithKycDto } from './dto/register-with-kyc.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import { JwtAuthGuard } from 'src/auth/guards/jwt.gaurd';
import { SyncWalletDto } from './dto/sync-wallet.dto';
import { UpdateFcmTokenDto } from './dto/update-fcm-token.dto';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';

interface AuthenticatedRequest extends ExpressRequest {
  user?: {
    userId?: string;
    sub?: string;
  };
}

@Controller('users')
export class UserController {
  constructor(
    private readonly userService: UserService,
    @Inject(forwardRef(() => WalletProvisionService))
    private readonly walletProvisionService: WalletProvisionService,
  ) {}

  private resolveUserId(req: AuthenticatedRequest): string {
    const userId = req.user?.userId || req.user?.sub;
    if (!userId) {
      throw new UnauthorizedException('Authenticated user not found.');
    }
    return userId;
  }

  @Post('signup')
  register(
    @Body() dto: CreateUserDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.userService.register(dto, res);
  }

  @Post('register-with-kyc')
  @UseInterceptors(
    FileFieldsInterceptor(
      [
        { name: 'idDocument', maxCount: 1 },
        { name: 'addressProof', maxCount: 1 },
      ],
      {
        storage: memoryStorage(),
        limits: { fileSize: 5 * 1024 * 1024 },
      },
    ),
  )
  async registerWithKyc(
    @Body() dto: RegisterWithKycDto,
    @UploadedFiles()
    files: {
      idDocument?: Express.Multer.File[];
      addressProof?: Express.Multer.File[];
    },
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.userService.registerWithKyc(dto, files, res);
  }

  @UseGuards(JwtAuthGuard)
  @Post('sync-wallet')
  async syncWallet(
    @Body() dto: SyncWalletDto,
    @Req() req: AuthenticatedRequest,
  ) {
    const userId = this.resolveUserId(req);
    if (!dto?.walletAddress || !ethers.isAddress(dto.walletAddress)) {
      throw new BadRequestException('Invalid wallet address.');
    }
    if (!dto?.privyUserId) {
      throw new BadRequestException('Privy user ID is required.');
    }

    const result = await this.walletProvisionService.syncPrivyWallet(
      userId,
      dto.walletAddress,
      dto.privyUserId,
    );

    return {
      success: true,
      walletAddress: result.walletAddress,
      privyUserId: result.privyUserId,
    };
  }

  @UseGuards(JwtAuthGuard)
  @Post('fcm-token')
  async updateFcmToken(
    @Body() dto: UpdateFcmTokenDto,
    @Req() req: AuthenticatedRequest,
  ) {
    const userId = this.resolveUserId(req);
    return this.userService.updateFcmToken(userId, dto.fcmToken);
  }

  @UseGuards(JwtAuthGuard)
  @Patch('change-password')
  async changePassword(
    @Body() dto: ChangePasswordDto,
    @Req() req: AuthenticatedRequest,
  ) {
    const userId = this.resolveUserId(req);
    return this.userService.changePassword(userId, dto);
  }

  @Post('forgot-password')
  @HttpCode(HttpStatus.OK)
  async forgotPassword(@Body() dto: ForgotPasswordDto) {
    return this.userService.forgotPassword(dto.email);
  }

  @Post('reset-password')
  @HttpCode(HttpStatus.OK)
  async resetPassword(@Body() dto: ResetPasswordDto) {
    return this.userService.resetPassword(
      dto.email,
      dto.token,
      dto.newPassword,
    );
  }
}
