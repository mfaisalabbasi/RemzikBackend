import { BadRequestException, NotFoundException } from '@nestjs/common';

jest.mock('./document.entity', () => ({
  AssetDocument: class AssetDocument {},
}));

jest.mock('../asset/asset.entity', () => ({
  Asset: class Asset {},
}));

jest.mock('./enums/document-status.enum', () => ({
  DocumentStatus: {
    PENDING: 'PENDING',
    APPROVED: 'APPROVED',
    REJECTED: 'REJECTED',
  },
}));

import { DocumentService } from './document.service';
import { DocumentStatus } from './enums/document-status.enum';

describe('DocumentService', () => {
  let service: DocumentService;
  let mockDocRepo: any;
  let mockAssetRepo: any;

  beforeEach(() => {
    mockDocRepo = {
      create: jest.fn((data) => ({ ...data })),
      save: jest.fn(async (doc) => ({ id: 'doc-1', ...doc })),
      findOne: jest.fn(),
      find: jest.fn().mockResolvedValue([]),
    };

    mockAssetRepo = {
      findOne: jest.fn(),
    };

    service = new DocumentService(mockDocRepo, mockAssetRepo);
  });

  describe('uploadDocument', () => {
    it('throws NotFoundException when target asset does not exist', async () => {
      mockAssetRepo.findOne.mockResolvedValueOnce(null);

      await expect(
        service.uploadDocument('uploads/deed.pdf', {
          assetId: 'missing-asset',
          type: 'TITLE_DEED',
        } as any),
      ).rejects.toThrow(NotFoundException);
      expect(mockDocRepo.save).not.toHaveBeenCalled();
    });

    it('creates and saves a document linked to the found asset', async () => {
      const asset = { id: 'asset-1', title: 'Jeddah Tower' };
      mockAssetRepo.findOne.mockResolvedValueOnce(asset);

      const saved = await service.uploadDocument('uploads/deed.pdf', {
        assetId: 'asset-1',
        type: 'TITLE_DEED',
      } as any);

      expect(mockDocRepo.create).toHaveBeenCalledWith({
        asset,
        type: 'TITLE_DEED',
        filePath: 'uploads/deed.pdf',
      });
      expect(mockDocRepo.save).toHaveBeenCalled();
      expect(saved.id).toBe('doc-1');
    });
  });

  describe('reviewDocument', () => {
    it('throws NotFoundException when document does not exist', async () => {
      mockDocRepo.findOne.mockResolvedValueOnce(null);

      await expect(
        service.reviewDocument('missing-doc', {
          status: DocumentStatus.APPROVED,
        } as any),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws BadRequestException when document is already APPROVED', async () => {
      mockDocRepo.findOne.mockResolvedValueOnce({
        id: 'doc-1',
        status: DocumentStatus.APPROVED,
      });

      await expect(
        service.reviewDocument('doc-1', {
          status: DocumentStatus.REJECTED,
        } as any),
      ).rejects.toThrow(BadRequestException);
      expect(mockDocRepo.save).not.toHaveBeenCalled();
    });

    it('updates status and saves when document is not yet APPROVED', async () => {
      const doc: any = {
        id: 'doc-1',
        status: DocumentStatus.PENDING,
      };
      mockDocRepo.findOne.mockResolvedValueOnce(doc);

      const updated = await service.reviewDocument('doc-1', {
        status: DocumentStatus.APPROVED,
      } as any);

      expect(doc.status).toBe(DocumentStatus.APPROVED);
      expect(mockDocRepo.save).toHaveBeenCalledWith(doc);
      expect(updated.status).toBe(DocumentStatus.APPROVED);
    });
  });

  describe('getAssetDocuments', () => {
    it('queries documents by asset id', async () => {
      const docs = [{ id: 'doc-1' }, { id: 'doc-2' }];
      mockDocRepo.find.mockResolvedValueOnce(docs);

      const res = await service.getAssetDocuments('asset-1');

      expect(mockDocRepo.find).toHaveBeenCalledWith({
        where: { asset: { id: 'asset-1' } },
      });
      expect(res).toEqual(docs);
    });
  });
});
