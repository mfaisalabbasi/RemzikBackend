import {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
} from '@aws-sdk/client-s3';
import { v4 as uuid } from 'uuid';

jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn(() => ({
    send: jest.fn().mockResolvedValue({}),
  })),
  PutObjectCommand: jest.fn((input) => ({ input })),
  DeleteObjectCommand: jest.fn((input) => ({ input })),
}));

jest.mock('uuid', () => ({
  v4: jest.fn(() => 'fixed-uuid-1234'),
}));

import { StorageService } from './storage.service';

describe('StorageService', () => {
  let service: StorageService;
  let mockS3Send: jest.Mock;
  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = {
      ...originalEnv,
      AWS_S3_BUCKET: 'remzik-test-bucket',
      AWS_REGION: 'me-south-1',
      AWS_ACCESS_KEY_ID: 'test-key-id',
      AWS_SECRET_ACCESS_KEY: 'test-secret-key',
    };

    service = new StorageService();
    const s3Instance = (S3Client as jest.Mock).mock.results[0].value;
    mockS3Send = s3Instance.send as jest.Mock;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('initializes S3Client with AWS region and credentials from environment', () => {
    expect(S3Client).toHaveBeenCalledWith({
      region: 'me-south-1',
      credentials: {
        accessKeyId: 'test-key-id',
        secretAccessKey: 'test-secret-key',
      },
    });
  });

  describe('uploadFile', () => {
    it('uploads file with uuid-prefixed key and returns public S3 HTTPS URL', async () => {
      const file: any = {
        originalname: 'cr-document.pdf',
        mimetype: 'application/pdf',
        buffer: Buffer.from('pdf-bytes'),
      };

      const url = await service.uploadFile(file, 'partners/cr');

      expect(uuid).toHaveBeenCalledTimes(1);
      expect(PutObjectCommand).toHaveBeenCalledWith({
        Bucket: 'remzik-test-bucket',
        Key: 'partners/cr/fixed-uuid-1234-cr-document.pdf',
        Body: file.buffer,
        ContentType: 'application/pdf',
      });
      expect(mockS3Send).toHaveBeenCalledTimes(1);
      expect(url).toBe(
        'https://remzik-test-bucket.s3.me-south-1.amazonaws.com/partners/cr/fixed-uuid-1234-cr-document.pdf',
      );
    });
  });

  describe('deleteFile', () => {
    it('skips deletion when fileUrl is empty, "pending", or malformed', async () => {
      await service.deleteFile('');
      await service.deleteFile('pending');
      await service.deleteFile('https://example.com/no-s3-host/file.png');

      expect(DeleteObjectCommand).not.toHaveBeenCalled();
      expect(mockS3Send).not.toHaveBeenCalled();
    });

    it('extracts S3 object key from URL and sends DeleteObjectCommand', async () => {
      const fileUrl =
        'https://remzik-test-bucket.s3.me-south-1.amazonaws.com/kyc/id-documents/abc-id.png';

      await service.deleteFile(fileUrl);

      expect(DeleteObjectCommand).toHaveBeenCalledWith({
        Bucket: 'remzik-test-bucket',
        Key: 'kyc/id-documents/abc-id.png',
      });
      expect(mockS3Send).toHaveBeenCalledTimes(1);
    });

    it('swallows S3 delete errors without throwing', async () => {
      mockS3Send.mockRejectedValueOnce(new Error('AccessDenied'));
      const errorSpy = jest
        .spyOn(console, 'error')
        .mockImplementation(() => {});

      await expect(
        service.deleteFile(
          'https://remzik-test-bucket.s3.me-south-1.amazonaws.com/kyc/id/doc.png',
        ),
      ).resolves.toBeUndefined();

      expect(errorSpy).toHaveBeenCalled();
      errorSpy.mockRestore();
    });
  });
});
