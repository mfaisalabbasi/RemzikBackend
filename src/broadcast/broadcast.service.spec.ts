import { InternalServerErrorException } from '@nestjs/common';

jest.mock('./broadcast.entity', () => ({
  Broadcast: class Broadcast {},
}));

jest.mock('./broadcast.gateway', () => ({
  BroadcastGateway: class BroadcastGateway {},
}));

jest.mock('./enums/broadcast-target.enum', () => ({
  BroadcastTarget: {
    ALL: 'ALL',
    INVESTORS: 'INVESTORS',
    PARTNERS: 'PARTNERS',
    TARGETED: 'TARGETED',
  },
}));

jest.mock('../notifications/firebase.provider', () => ({
  FirebaseProvider: class FirebaseProvider {},
}));

jest.mock('src/user/user.entity', () => ({
  User: class User {},
}));

import { Not } from 'typeorm';
import { BroadcastService } from './broadcast.service';
import { BroadcastTarget } from './enums/broadcast-target.enum';

describe('BroadcastService', () => {
  let service: BroadcastService;
  let mockBroadcastRepo: any;
  let mockGateway: any;
  let mockFirebaseProvider: any;
  let mockMessagingSend: jest.Mock;
  let mockUserRepo: any;

  const createdAt = new Date('2026-12-01T00:00:00Z');

  beforeEach(() => {
    jest.clearAllMocks();

    mockBroadcastRepo = {
      create: jest.fn((data) => ({ ...data })),
      save: jest.fn(async (entity) => ({
        id: 'bcast-101',
        createdAt,
        ...entity,
      })),
      find: jest.fn().mockResolvedValue([]),
    };

    mockGateway = {
      emitNewBroadcast: jest.fn(),
      server: {
        to: jest.fn().mockReturnThis(),
        emit: jest.fn(),
      },
    };

    mockMessagingSend = jest
      .fn()
      .mockResolvedValue('projects/remzik/messages/1');
    mockFirebaseProvider = {
      getMessaging: jest.fn(() => ({
        send: mockMessagingSend,
      })),
    };

    mockUserRepo = {
      findOne: jest.fn().mockResolvedValue(null),
    };

    service = new BroadcastService(
      mockBroadcastRepo,
      mockGateway,
      mockFirebaseProvider,
      mockUserRepo,
    );
  });

  describe('create', () => {
    it('persists a broadcast and emits it via gateway', async () => {
      const dto: any = {
        title: 'Maintenance Notice',
        message: 'Scheduled RPC upgrade tonight.',
        target: BroadcastTarget.ALL,
      };

      const saved = await service.create(dto, 'admin-1');

      expect(mockBroadcastRepo.create).toHaveBeenCalledWith({
        ...dto,
        adminId: 'admin-1',
      });
      expect(mockBroadcastRepo.save).toHaveBeenCalled();
      expect(mockGateway.emitNewBroadcast).toHaveBeenCalledWith({
        id: 'bcast-bcast-101',
        title: 'Maintenance Notice',
        message: 'Scheduled RPC upgrade tonight.',
        target: BroadcastTarget.ALL,
        createdAt,
        isBroadcast: true,
      });
      expect(saved.id).toBe('bcast-101');
    });

    it('throws InternalServerErrorException if saving fails', async () => {
      mockBroadcastRepo.save.mockRejectedValueOnce(new Error('DB write error'));

      await expect(
        service.create(
          { title: 'T', message: 'M', target: BroadcastTarget.ALL } as any,
          'admin-1',
        ),
      ).rejects.toThrow(InternalServerErrorException);
    });
  });

  describe('sendTargeted', () => {
    it('saves TARGETED broadcast, emits WebSocket notification, and sends FCM push when user has fcmToken', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: 'user-7',
        fcmToken: 'fcm-device-token-abc',
      });

      const res = await service.sendTargeted(
        'user-7',
        'Yield Credited',
        'Your Q4 distribution is ready.',
        'yield.paid',
      );

      expect(res).toEqual({ success: true, id: 'bcast-101' });
      expect(mockBroadcastRepo.create).toHaveBeenCalledWith({
        title: 'Yield Credited',
        message: 'Your Q4 distribution is ready.',
        target: BroadcastTarget.TARGETED,
        adminId: 'user-7',
      });
      expect(mockGateway.server.to).toHaveBeenCalledWith('user-user-7');
      expect(mockGateway.server.emit).toHaveBeenCalledWith(
        'new_notification',
        expect.objectContaining({
          id: 'direct-bcast-101',
          title: 'Yield Credited',
          type: 'yield.paid',
          isBroadcast: false,
        }),
      );
      expect(mockMessagingSend).toHaveBeenCalledWith(
        expect.objectContaining({
          token: 'fcm-device-token-abc',
          notification: {
            title: 'Yield Credited',
            body: 'Your Q4 distribution is ready.',
          },
          data: expect.objectContaining({
            type: 'yield.paid',
            notificationId: 'direct-bcast-101',
          }),
        }),
      );
    });

    it('still succeeds if FCM delivery throws an error', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: 'user-7',
        fcmToken: 'bad-token',
      });
      mockMessagingSend.mockRejectedValueOnce(new Error('FCM quota exceeded'));

      const res = await service.sendTargeted('user-7', 'Alert', 'Body', 'info');

      expect(res).toEqual({ success: true, id: 'bcast-101' });
    });
  });

  describe('getRecent', () => {
    it('returns ALL + own TARGETED + INVESTORS conditions for an investor user', async () => {
      await service.getRecent(10, 'user-1', 'INVESTOR');

      expect(mockBroadcastRepo.find).toHaveBeenCalledWith({
        where: [
          { target: BroadcastTarget.ALL },
          { target: BroadcastTarget.TARGETED, adminId: 'user-1' },
          { target: BroadcastTarget.INVESTORS },
        ],
        order: { createdAt: 'DESC' },
        take: 10,
      });
    });

    it('returns ALL + own TARGETED + PARTNERS conditions for a partner user', async () => {
      await service.getRecent(15, 'user-2', 'PARTNER');

      expect(mockBroadcastRepo.find).toHaveBeenCalledWith({
        where: [
          { target: BroadcastTarget.ALL },
          { target: BroadcastTarget.TARGETED, adminId: 'user-2' },
          { target: BroadcastTarget.PARTNERS },
        ],
        order: { createdAt: 'DESC' },
        take: 15,
      });
    });

    it('excludes TARGETED broadcasts when userId is omitted (admin feed)', async () => {
      await service.getRecent(20);

      expect(mockBroadcastRepo.find).toHaveBeenCalledWith({
        where: {
          target: Not(BroadcastTarget.TARGETED),
        },
        order: { createdAt: 'DESC' },
        take: 20,
      });
    });
  });
});
