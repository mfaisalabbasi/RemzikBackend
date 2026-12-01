import {
  BadRequestException,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { ethers } from 'ethers';

jest.mock('./recovery.entity', () => ({
  RecoveryRequestEntity: class RecoveryRequestEntity {},
  RecoveryStatus: {
    PENDING_DOCUMENTS: 'PENDING_DOCUMENTS',
    UNDER_REVIEW: 'UNDER_REVIEW',
    APPROVED: 'APPROVED',
    PROCESSING_BLOCKCHAIN: 'PROCESSING_BLOCKCHAIN',
    COMPLETED: 'COMPLETED',
    REJECTED: 'REJECTED',
  },
}));

jest.mock('../user/user.entity', () => ({
  User: class User {},
}));

jest.mock('../blockchain/blockchain.service', () => ({
  BlockchainService: class BlockchainService {},
}));

jest.mock('../storage/storage.service', () => ({
  StorageService: class StorageService {},
}));

jest.mock('../ownership/ownership.entity', () => ({
  Ownership: class Ownership {},
}));

jest.mock('src/notifications/notifications.orchestrator', () => ({
  NotificationOrchestrator: class NotificationOrchestrator {},
}));

import { RecoveryService } from './recovery.service';
import { RecoveryStatus } from './recovery.entity';
import { Ownership } from '../ownership/ownership.entity';

describe('RecoveryService', () => {
  let service: RecoveryService;
  let mockRecoveryRepo: any;
  let mockUserRepo: any;
  let mockBlockchainService: any;
  let mockStorageService: any;
  let mockNotificationOrchestrator: any;
  let mockInvestorProfileRepo: any;
  let mockOwnershipRepo: any;

  const oldWallet = '0x1111111111111111111111111111111111111111';
  const newWallet = '0x2222222222222222222222222222222222222222';
  const tokenAddress = '0x4444444444444444444444444444444444444444';
  const txHash =
    '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

  beforeEach(() => {
    jest.clearAllMocks();

    mockRecoveryRepo = {
      create: jest.fn((d) => ({ ...d })),
      save: jest.fn(async (r) => ({ id: r.id || 'rec-1', ...r })),
      findOne: jest.fn(),
      find: jest.fn().mockResolvedValue([]),
    };

    mockInvestorProfileRepo = {
      findOne: jest.fn(),
    };

    mockOwnershipRepo = {
      find: jest.fn(),
    };

    mockUserRepo = {
      findOne: jest.fn(),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      manager: {
        getRepository: jest.fn((entity: any) => {
          if (entity === 'InvestorProfile') return mockInvestorProfileRepo;
          if (entity === Ownership) return mockOwnershipRepo;
          return mockInvestorProfileRepo;
        }),
      },
    };

    mockBlockchainService = {
      generateEmbeddedWalletForUser: jest.fn().mockResolvedValue(newWallet),
      ensureWalletWhitelisted: jest.fn().mockResolvedValue(undefined),
      getAssetTokenBalance: jest.fn().mockResolvedValue('500000'),
      executeWalletRecovery: jest.fn().mockResolvedValue(txHash),
    };

    mockStorageService = {
      uploadFile: jest.fn(),
    };

    mockNotificationOrchestrator = {
      buildAndSave: jest.fn().mockResolvedValue(undefined),
    };

    service = new RecoveryService(
      mockRecoveryRepo,
      mockUserRepo,
      mockBlockchainService,
      mockStorageService,
      mockNotificationOrchestrator,
    );
  });

  describe('createRequest', () => {
    it('throws BadRequestException when neither user wallet nor dto.oldWallet is present', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: 'u-1',
        walletAddress: null,
      });

      await expect(
        service.createRequest('u-1', { oldWallet: '', newWallet: '' } as any),
      ).rejects.toThrow(/No active wallet found/);
    });

    it('creates PENDING_DOCUMENTS request, normalizes dummy newWallet to empty string, and notifies user', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: 'u-1',
        walletAddress: oldWallet,
      });

      const created = await service.createRequest('u-1', {
        newWallet: 'dummy',
        reason: 'Lost phone',
      } as any);

      expect(created.status).toBe(RecoveryStatus.PENDING_DOCUMENTS);
      expect(created.oldWallet).toBe(oldWallet);
      expect(created.newWallet).toBe('');
      expect(created.reason).toBe('Lost phone');
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'u-1',
        'recovery.created',
        expect.objectContaining({ requestId: 'rec-1' }),
      );
    });
  });

  describe('approveAndExecute', () => {
    it('throws NotFoundException when recovery request does not exist', async () => {
      mockRecoveryRepo.findOne.mockResolvedValueOnce(null);

      await expect(
        service.approveAndExecute('missing-req', tokenAddress, '100'),
      ).rejects.toThrow(NotFoundException);
    });

    it('rejects requests that are already COMPLETED or REJECTED', async () => {
      mockRecoveryRepo.findOne.mockResolvedValueOnce({
        id: 'rec-1',
        userId: 'u-1',
        status: RecoveryStatus.COMPLETED,
      });

      await expect(
        service.approveAndExecute('rec-1', tokenAddress, '100'),
      ).rejects.toThrow(/already processed or rejected/);
    });

    it('provisions embedded wallet when newWallet is empty, whitelists, executes recovery, updates user wallet, and marks COMPLETED', async () => {
      const reqEntity: any = {
        id: 'rec-1',
        userId: 'u-1',
        oldWallet,
        newWallet: '',
        status: RecoveryStatus.UNDER_REVIEW,
      };
      mockRecoveryRepo.findOne.mockResolvedValueOnce(reqEntity);
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: 'u-1',
        privyUserId: 'privy-did-123',
      });

      const result = await service.approveAndExecute(
        'rec-1',
        tokenAddress,
        '250000',
      );

      expect(
        mockBlockchainService.generateEmbeddedWalletForUser,
      ).toHaveBeenCalledWith('privy-did-123');
      expect(
        mockBlockchainService.ensureWalletWhitelisted,
      ).toHaveBeenCalledWith(newWallet);
      expect(mockBlockchainService.executeWalletRecovery).toHaveBeenCalledWith(
        tokenAddress,
        oldWallet,
        newWallet,
        '250000',
      );
      expect(mockUserRepo.update).toHaveBeenCalledWith(
        { id: 'u-1' },
        { walletAddress: newWallet },
      );
      expect(result.status).toBe(RecoveryStatus.COMPLETED);
      expect(result.txHash).toBe(txHash);
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'u-1',
        'recovery.completed',
        expect.objectContaining({ requestId: 'rec-1' }),
      );
    });

    it('scans investor ownership token balances when tokenAddress is ZeroAddress or default placeholder', async () => {
      const reqEntity: any = {
        id: 'rec-2',
        userId: 'u-2',
        oldWallet,
        newWallet,
        status: RecoveryStatus.APPROVED,
      };
      mockRecoveryRepo.findOne.mockResolvedValueOnce(reqEntity);
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: 'u-2',
        privyUserId: 'privy-did-456',
      });
      mockInvestorProfileRepo.findOne.mockResolvedValueOnce({ id: 'inv-2' });
      mockOwnershipRepo.find.mockResolvedValueOnce([
        {
          asset: { tokenAddress },
        },
      ]);
      mockBlockchainService.getAssetTokenBalance.mockResolvedValueOnce('900');

      const result = await service.approveAndExecute(
        'rec-2',
        ethers.ZeroAddress,
        '0',
      );

      expect(mockBlockchainService.getAssetTokenBalance).toHaveBeenCalledWith(
        tokenAddress,
        oldWallet,
      );
      expect(mockBlockchainService.executeWalletRecovery).toHaveBeenCalledWith(
        tokenAddress,
        oldWallet,
        newWallet,
        '900',
      );
      expect(result.status).toBe(RecoveryStatus.COMPLETED);
    });

    it('marks request REJECTED, sends recovery.failed notification, and throws BadRequestException on chain failure', async () => {
      const reqEntity: any = {
        id: 'rec-3',
        userId: 'u-3',
        oldWallet,
        newWallet,
        status: RecoveryStatus.APPROVED,
      };
      mockRecoveryRepo.findOne.mockResolvedValueOnce(reqEntity);
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: 'u-3',
        privyUserId: 'privy-did-789',
      });
      mockBlockchainService.executeWalletRecovery.mockRejectedValueOnce(
        new Error('RPC revert'),
      );

      await expect(
        service.approveAndExecute('rec-3', tokenAddress, '100'),
      ).rejects.toThrow(/On-chain recovery execution failed: RPC revert/);

      expect(reqEntity.status).toBe(RecoveryStatus.REJECTED);
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'u-3',
        'recovery.failed',
        expect.objectContaining({ requestId: 'rec-3' }),
      );
    });
  });

  describe('submitVerification, getRequestsByUser, and getAllRequestsForAdmin', () => {
    it('throws NotFoundException on submitVerification when request is missing for user', async () => {
      mockRecoveryRepo.findOne.mockResolvedValueOnce(null);

      await expect(
        service.submitVerification('u-1', {
          requestId: 'missing',
          documentType: 'PASSPORT',
        }),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws InternalServerErrorException when S3 upload fails', async () => {
      mockRecoveryRepo.findOne.mockResolvedValueOnce({
        id: 'rec-1',
        userId: 'u-1',
      });
      mockStorageService.uploadFile.mockRejectedValueOnce(new Error('S3 down'));

      await expect(
        service.submitVerification('u-1', {
          requestId: 'rec-1',
          documentType: 'NATIONAL_ID',
          documentFile: { originalname: 'id.jpg' } as any,
        }),
      ).rejects.toThrow(InternalServerErrorException);
    });

    it('uploads document and selfie, sets UNDER_REVIEW, saves URLs, and sends recovery.submitted notification', async () => {
      const reqEntity: any = {
        id: 'rec-1',
        userId: 'u-1',
        status: RecoveryStatus.PENDING_DOCUMENTS,
        documentUrls: [],
      };
      mockRecoveryRepo.findOne.mockResolvedValueOnce(reqEntity);
      mockStorageService.uploadFile
        .mockResolvedValueOnce('https://s3.example.com/recovery/doc.pdf')
        .mockResolvedValueOnce('https://s3.example.com/recovery/selfie.jpg');

      const res = await service.submitVerification('u-1', {
        requestId: 'rec-1',
        documentType: 'NATIONAL_ID',
        documentFile: { originalname: 'doc.pdf' } as any,
        selfieFile: { originalname: 'selfie.jpg' } as any,
      });

      expect(res).toEqual({
        success: true,
        message:
          'Verification package successfully processed and submitted for review.',
        status: RecoveryStatus.UNDER_REVIEW,
      });
      expect(reqEntity.documentUrls).toEqual([
        'https://s3.example.com/recovery/doc.pdf',
        'https://s3.example.com/recovery/selfie.jpg',
      ]);
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'u-1',
        'recovery.submitted',
        expect.objectContaining({ requestId: 'rec-1' }),
      );
    });

    it('enriches admin requests with user and investorProfileId', async () => {
      mockRecoveryRepo.find.mockResolvedValueOnce([
        { id: 'rec-1', userId: 'u-1', status: RecoveryStatus.UNDER_REVIEW },
      ]);
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: 'u-1',
        name: 'Muhammad Faisal',
        email: 'faisal@remzik.io',
      });
      mockInvestorProfileRepo.findOne.mockResolvedValueOnce({
        id: 'inv-prof-9',
      });

      const rows = await service.getAllRequestsForAdmin();

      expect(rows).toEqual([
        expect.objectContaining({
          id: 'rec-1',
          investorProfileId: 'inv-prof-9',
          user: {
            id: 'u-1',
            name: 'Muhammad Faisal',
            email: 'faisal@remzik.io',
          },
        }),
      ]);
    });
  });
});
