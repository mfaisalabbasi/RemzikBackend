import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
} from '@aws-sdk/client-s3';
import { v4 as uuid } from 'uuid';

@Injectable()
export class StorageService {
  private readonly logger = new Logger(StorageService.name);
  private readonly s3: S3Client;
  private readonly bucket: string;
  private readonly region: string;

  constructor() {
    this.bucket = process.env.AWS_S3_BUCKET ?? '';
    this.region = process.env.AWS_REGION ?? '';

    this.s3 = new S3Client({
      region: this.region,
      requestHandler: {
        requestTimeout: 60000,
      } as any,
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? '',
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? '',
      },
    });
  }

  private formatError(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  async uploadFile(file: Express.Multer.File, folder: string): Promise<string> {
    if (!file?.buffer) {
      throw new BadRequestException('Uploaded file buffer is missing.');
    }

    const fileKey = `${folder}/${uuid()}-${file.originalname}`;

    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: fileKey,
        Body: file.buffer,
        ContentType: file.mimetype,
      }),
    );

    return `https://${this.bucket}.s3.${this.region}.amazonaws.com/${fileKey}`;
  }

  /**
   * Deletes a file from S3 given its full URL.
   * Institutional cleanup for orphaned KYC documents.
   */
  async deleteFile(fileUrl: string): Promise<void> {
    if (!fileUrl || fileUrl === 'pending') return;

    try {
      const urlParts = fileUrl.split('.amazonaws.com/');
      if (urlParts.length < 2) return;
      const key = urlParts[1];

      await this.s3.send(
        new DeleteObjectCommand({
          Bucket: this.bucket,
          Key: key,
        }),
      );

      this.logger.log(`Cleaned up orphaned file: ${key}`);
    } catch (error: unknown) {
      this.logger.error(
        `Failed to delete file: ${fileUrl} — ${this.formatError(error)}`,
      );
    }
  }
}
