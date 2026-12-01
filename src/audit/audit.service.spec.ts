import { AuditService } from './audit.service';

describe('AuditService', () => {
  let service: AuditService;
  let mockAuditRepo: any;
  let mockTxAuditRepo: any;
  let mockEntityManager: any;

  beforeEach(() => {
    mockAuditRepo = {
      create: jest.fn((data) => ({ id: 'log-1', ...data })),
      save: jest.fn(async (entity) => ({
        id: 'log-1',
        createdAt: new Date('2026-12-01T00:00:00Z'),
        ...entity,
      })),
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(null),
    };

    mockTxAuditRepo = {
      create: jest.fn((data) => ({ id: 'tx-log-1', ...data })),
      save: jest.fn(async (entity) => ({
        id: 'tx-log-1',
        createdAt: new Date('2026-12-01T00:00:00Z'),
        ...entity,
      })),
    };

    mockEntityManager = {
      getRepository: jest.fn(() => mockTxAuditRepo),
    };

    service = new AuditService(mockAuditRepo);
  });

  describe('log', () => {
    it('creates and saves an audit log using auditRepo when no transaction manager is passed', async () => {
      const payload: any = {
        adminId: 'admin-1',
        targetId: 'target-1',
        action: 'APPROVE_ASSET',
        reason: 'Verified title deed',
        txHash: '0xabc123',
      };

      const result = await service.log(payload);

      expect(mockAuditRepo.create).toHaveBeenCalledWith(payload);
      expect(mockAuditRepo.save).toHaveBeenCalled();
      expect(mockEntityManager.getRepository).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        id: 'log-1',
        adminId: 'admin-1',
        targetId: 'target-1',
        txHash: '0xabc123',
      });
    });

    it('uses transaction manager repository when EntityManager is supplied', async () => {
      const payload: any = {
        adminId: 'admin-2',
        targetId: 'target-2',
        action: 'FREEZE_ASSET',
      };

      const result = await service.log(payload, mockEntityManager);

      expect(mockEntityManager.getRepository).toHaveBeenCalled();
      expect(mockTxAuditRepo.create).toHaveBeenCalledWith(payload);
      expect(mockTxAuditRepo.save).toHaveBeenCalled();
      expect(mockAuditRepo.save).not.toHaveBeenCalled();
      expect(result.id).toBe('tx-log-1');
    });
  });

  describe('findRecent', () => {
    it('fetches up to 5 most recent audit logs ordered by createdAt DESC', async () => {
      const logs = [{ id: '1' }, { id: '2' }];
      mockAuditRepo.find.mockResolvedValueOnce(logs);

      const result = await service.findRecent();

      expect(mockAuditRepo.find).toHaveBeenCalledWith({
        order: { createdAt: 'DESC' },
        take: 5,
      });
      expect(result).toEqual(logs);
    });
  });

  describe('findAll', () => {
    it('returns all logs ordered by createdAt DESC when action is omitted', async () => {
      await service.findAll();

      expect(mockAuditRepo.find).toHaveBeenCalledWith({
        where: {},
        order: { createdAt: 'DESC' },
      });
    });

    it('filters logs by action when action is provided', async () => {
      const action: any = 'REJECT_ASSET';
      await service.findAll(action);

      expect(mockAuditRepo.find).toHaveBeenCalledWith({
        where: { action },
        order: { createdAt: 'DESC' },
      });
    });
  });

  describe('findLatest', () => {
    it('returns the single newest audit log or null', async () => {
      const latest = { id: 'latest-1' };
      mockAuditRepo.findOne.mockResolvedValueOnce(latest);

      const result = await service.findLatest();

      expect(mockAuditRepo.findOne).toHaveBeenCalledWith({
        where: {},
        order: { createdAt: 'DESC' },
      });
      expect(result).toEqual(latest);
    });
  });

  describe('findByTarget', () => {
    it('queries logs matching targetId ordered by createdAt DESC', async () => {
      const targetLogs = [{ id: 't-1', targetId: 'asset-99' }];
      mockAuditRepo.find.mockResolvedValueOnce(targetLogs);

      const result = await service.findByTarget('asset-99');

      expect(mockAuditRepo.find).toHaveBeenCalledWith({
        where: { targetId: 'asset-99' },
        order: { createdAt: 'DESC' },
      });
      expect(result).toEqual(targetLogs);
    });
  });
});
