import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
} from '@nestjs/common';
import { IntelligenceService } from './intelligence.service';
import { CreateIntelligenceDto } from './dto/create-intelligence.dto';
import { UpdateIntelligenceDto } from './dto/update-intelligence.dto';
import { QueryIntelligenceDto } from './dto/query-intelligence.dto';
import { SubscribeNewsletterDto } from './dto/subscribe-newsletter.dto';
import { JwtAuthGuard } from 'src/auth/guards/jwt.gaurd';
import { RolesGuard } from 'src/auth/guards/roles.guard';
import { Roles } from 'src/auth/decorators/roles.decorator';
import { UserRole } from 'src/user/enums/user-role.enum';

@Controller('intelligence')
export class IntelligenceController {
  constructor(private readonly intelligenceService: IntelligenceService) {}

  // --- PUBLIC ROUTES ---

  @Get()
  findAllPublished(@Query() query: QueryIntelligenceDto) {
    return this.intelligenceService.findAllPublished(query);
  }

  @Post('newsletter/subscribe')
  subscribe(@Body() dto: SubscribeNewsletterDto) {
    return this.intelligenceService.subscribeNewsletter(dto);
  }

  // --- ADMIN ROUTES (Protected) ---

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @Get('admin/all')
  findAllAdmin(@Query() query: QueryIntelligenceDto) {
    return this.intelligenceService.findAllAdmin(query);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @Get('admin/subscribers')
  getSubscribers() {
    return this.intelligenceService.getSubscribers();
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @Get('admin/:id')
  findOneAdmin(@Param('id') id: string) {
    return this.intelligenceService.findOneAdmin(id);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @Post('admin')
  create(@Body() dto: CreateIntelligenceDto) {
    return this.intelligenceService.create(dto);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @Patch('admin/:id')
  update(@Param('id') id: string, @Body() dto: UpdateIntelligenceDto) {
    return this.intelligenceService.update(id, dto);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @Delete('admin/:id')
  remove(@Param('id') id: string) {
    return this.intelligenceService.remove(id);
  }

  // Keep dynamic :slug route AFTER static/admin routes so "admin" is never matched as a slug
  @Get(':slug')
  findOneBySlug(@Param('slug') slug: string) {
    return this.intelligenceService.findOnePublishedBySlug(slug);
  }
}
