import {
  Controller,
  Post,
  Body,
  Get,
  Param,
  Delete,
  Headers,
  UseGuards,
  BadRequestException,
} from '@nestjs/common';
import { ListingService } from './listing.service';
import { CreateListingDto } from './dto/create-listing.dto';
import { CurrentUser } from 'src/auth/decorators/current-user.decorator';
import { JwtAuthGuard } from 'src/auth/guards/jwt.gaurd';
import { RolesGuard } from 'src/auth/guards/roles.guard';
import { Roles } from 'src/auth/decorators/roles.decorator';
import { KycGuard } from 'src/auth/guards/kyc.guard';
import { UserRole } from 'src/user/enums/user-role.enum';

@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('secondary-market/listings')
export class ListingController {
  constructor(private readonly listingService: ListingService) {}

  @Post('prepare')
  @UseGuards(KycGuard)
  @Roles(UserRole.INVESTOR)
  async prepare(
    @CurrentUser('userId') userId: string,
    @Body() dto: CreateListingDto,
    @Headers('idempotency-key') idempotencyKeyHeader?: string,
  ) {
    if (!userId) throw new BadRequestException('User session required');
    const idempotencyKey =
      idempotencyKeyHeader?.trim() || dto.idempotencyKey?.trim() || undefined;
    return await this.listingService.prepareListing(userId, {
      ...dto,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });
  }

  @Post('confirm')
  @UseGuards(KycGuard)
  @Roles(UserRole.INVESTOR)
  async confirm(
    @CurrentUser('userId') userId: string,
    @Body('listingId') listingId: string,
    @Body('txHash') txHash?: string,
  ) {
    if (!userId) throw new BadRequestException('User session required');
    if (!listingId) throw new BadRequestException('listingId is required');
    return await this.listingService.confirmListing(listingId, userId, txHash);
  }

  @Get('asset/:assetId')
  async getByAsset(@Param('assetId') assetId: string) {
    return this.listingService.getActiveListingsByAsset(assetId);
  }

  @Get('my-listings')
  @Roles(UserRole.INVESTOR)
  async getMyListings(@CurrentUser('userId') userId: string) {
    return this.listingService.getListingsBySeller(userId);
  }

  @Get('all')
  async getAllActive() {
    return this.listingService.getAllActiveListings();
  }

  @Get(':id')
  async getOne(@Param('id') id: string) {
    return this.listingService.getListingById(id);
  }

  @Delete(':id')
  @UseGuards(KycGuard)
  @Roles(UserRole.INVESTOR)
  async cancel(
    @CurrentUser('userId') userId: string,
    @Param('id') listingId: string,
  ) {
    await this.listingService.cancelListing(listingId, userId);
    return { success: true };
  }
}
