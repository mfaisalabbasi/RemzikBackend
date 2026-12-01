import { AuditController } from './audit.controller';

describe('AuditController', () => {
  let controller: AuditController;
  let mockAuditService: any;

  beforeEach(() => {
    mockAuditService = {
      findRecent: jest.fn().mockResolvedValue([{ id: 'recent-1' }]),
      findAll: jest.fn().mockResolvedValue([{ id: 'all-1' }]),
      findByTarget: jest.fn().mockResolvedValue([{ id: 'target-1' }]),
    };

    controller = new AuditController(mockAuditService);
  });

  it('delegates getRecentLogs to auditService.findRecent', async () => {
    const res = await controller.getRecentLogs();
    expect(mockAuditService.findRecent).toHaveBeenCalled();
    expect(res).toEqual([{ id: 'recent-1' }]);
  });

  it('delegates getLogs with optional action query param to auditService.findAll', async () => {
    const action: any = 'APPROVE_ASSET';
    const res = await controller.getLogs(action);
    expect(mockAuditService.findAll).toHaveBeenCalledWith(action);
    expect(res).toEqual([{ id: 'all-1' }]);
  });

  it('delegates getLogsByTarget with targetId to auditService.findByTarget', async () => {
    const res = await controller.getLogsByTarget('target-123');
    expect(mockAuditService.findByTarget).toHaveBeenCalledWith('target-123');
    expect(res).toEqual([{ id: 'target-1' }]);
  });
});
