import {
  Controller,
  Post,
  Body,
  Get,
  UseGuards,
  BadRequestException,
  Param,
} from '@nestjs/common';
import { DisputeService } from './dispute.service';
import { CreateDisputeDto } from './dto/create-dispute.dto';
import { JwtAuthGuard } from 'src/auth/guards/jwt.gaurd';
import { RolesGuard } from 'src/auth/guards/roles.guard';
import { Roles } from 'src/auth/decorators/roles.decorator';
import { UserRole } from 'src/user/enums/user-role.enum';
import { CurrentUser } from 'src/auth/decorators/current-user.decorator';
import { ResolveDisputeDto } from './dto/resolve-dispute.dto';

@UseGuards(JwtAuthGuard)
@Controller('disputes')
export class DisputeController {
  constructor(private readonly disputeService: DisputeService) {}

  @Post()
  async create(
    @CurrentUser('userId') userId: string,
    @Body() dto: CreateDisputeDto,
  ) {
    if (!userId) throw new BadRequestException('Invalid user session');
    return await this.disputeService.createDispute(userId, dto);
  }

  @Get()
  async findAll(@CurrentUser('userId') userId: string) {
    return await this.disputeService.getUserDisputes(userId);
  }

  @Get('my-disputes')
  async getUserDisputes(@CurrentUser('userId') userId: string) {
    return await this.disputeService.getUserDisputes(userId);
  }

  @Get('admin/all')
  @UseGuards(RolesGuard)
  @Roles(UserRole.ADMIN)
  async getAllDisputes() {
    return await this.disputeService.getAllDisputes();
  }

  @Post(':id/resolve')
  @UseGuards(RolesGuard)
  @Roles(UserRole.ADMIN)
  async resolve(
    @Param('id') id: string,
    @CurrentUser('userId') adminId: string,
    @Body() dto: ResolveDisputeDto,
  ) {
    return await this.disputeService.resolveDispute(id, adminId, dto);
  }
}
