import {
  Controller,
  Post,
  Patch,
  Get,
  Body,
  Param,
  UploadedFile,
  UseInterceptors,
  UseGuards,
  BadRequestException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { DocumentService } from './document.service';
import { JwtAuthGuard } from 'src/auth/guards/jwt.gaurd';
import { RolesGuard } from 'src/auth/guards/roles.guard';
import { Roles } from 'src/auth/decorators/roles.decorator';
import { UserRole } from '../user/enums/user-role.enum';
import { UploadDocumentDto } from './dto/upload-document.dto';
import { ReviewDocumentDto } from './dto/review-document.dto';
import { AssetDocument } from './document.entity';

interface UploadedDocumentFile {
  path?: string;
}

@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('documents')
export class DocumentController {
  constructor(private readonly documentService: DocumentService) {}

  @Post('upload')
  @Roles(UserRole.PARTNER)
  @UseInterceptors(FileInterceptor('file'))
  upload(
    @UploadedFile() file: UploadedDocumentFile | undefined,
    @Body() dto: UploadDocumentDto,
  ): Promise<AssetDocument> {
    if (!file?.path) {
      throw new BadRequestException('Uploaded file is missing.');
    }
    return this.documentService.uploadDocument(file.path, dto);
  }

  @Patch(':id/review')
  @Roles(UserRole.ADMIN)
  review(
    @Param('id') id: string,
    @Body() dto: ReviewDocumentDto,
  ): Promise<AssetDocument> {
    return this.documentService.reviewDocument(id, dto);
  }

  @Get('asset/:assetId')
  getAssetDocs(@Param('assetId') assetId: string): Promise<AssetDocument[]> {
    return this.documentService.getAssetDocuments(assetId);
  }
}
