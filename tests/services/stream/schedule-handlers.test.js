'use strict';
/**
 * Unit tests: services/stream/scheduleHandlers (#2204)
 * Topic handlers are transport-agnostic: plain inputs in, data or StreamError out.
 */

jest.mock('../../../src/utils/database', () => ({
  get: jest.fn(),
  run: jest.fn().mockResolvedValue({ changes: 1 }),
  query: jest.fn().mockResolvedValue([]),
}));
jest.mock('../../../src/utils/log', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../../../src/services/AuditLogService', () => ({
  log: jest.fn().mockResolvedValue(undefined),
  CATEGORY: { FINANCIAL_OPERATION: 'FINANCIAL_OPERATION' },
  SEVERITY: { MEDIUM: 'MEDIUM' },
}));
jest.mock('../../../src/services/RecurringDonationScheduler', () => ({ executingSchedules: new Set() }));

const Database = require('../../../src/utils/database');
const AuditLogService = require('../../../src/services/AuditLogService');
const scheduler = require('../../../src/services/RecurringDonationScheduler');
const handlers = require('../../../src/services/stream/scheduleHandlers');
const StreamError = require('../../../src/services/stream/StreamError');

const DONOR = 'GDONOR';
const donorAuth = { user: { subject: DONOR, role: 'user', id: 9 } };
const adminAuth = { user: { role: 'admin', id: 1 } };

async function expectStreamError(promise, status) {
  await expect(promise).rejects.toBeInstanceOf(StreamError);
  await promise.catch(err => expect(err.status).toBe(status));
}

beforeEach(() => {
  jest.clearAllMocks();
  scheduler.executingSchedules.clear();
});

describe('resolveActor', () => {
  it('treats either an admin user or an admin API key as admin', () => {
    expect(handlers.resolveActor({ apiKey: { role: 'admin' } }).isAdmin).toBe(true);
    expect(handlers.resolveActor({ user: { role: 'admin' } }).isAdmin).toBe(true);
    expect(handlers.resolveActor({}).isAdmin).toBe(false);
  });
});

describe('listSchedules', () => {
  it('restricts non-admins to their own active/paused schedules, sorted by id', async () => {
    Database.query.mockResolvedValueOnce([{ id: 1, amount_stroops: 15000000n }]);

    const rows = await handlers.listSchedules({}, donorAuth);

    const [sql, params] = Database.query.mock.calls[0];
    expect(sql).toContain("WHERE donor.publicKey = ? AND rd.status IN ('active', 'paused') ORDER BY rd.id ASC");
    expect(params).toEqual([DONOR]);
    expect(rows[0]).toMatchObject({ id: 1, amountStroops: 15000000n, amount: '1.5000000' });
  });

  it('lets admins list every schedule with all=true and a status filter', async () => {
    await handlers.listSchedules({ all: 'true', status: 'cancelled', sort: 'id:desc' }, adminAuth);
    const [sql, params] = Database.query.mock.calls[0];
    expect(sql).toContain('WHERE rd.status = ? ORDER BY rd.id DESC');
    expect(params).toEqual(['cancelled']);
  });

  it('rejects unidentified non-legacy callers with 403', async () => {
    await expectStreamError(handlers.listSchedules({}, { apiKey: { role: 'user' } }), 403);
  });

  it('allows legacy keys without a subject', async () => {
    await expect(handlers.listSchedules({}, { apiKey: { isLegacy: true } })).resolves.toEqual([]);
  });

  it('rejects an unknown sort with 400', async () => {
    await expectStreamError(handlers.listSchedules({ sort: 'amount:asc' }, donorAuth), 400);
  });
});

describe('getSchedule', () => {
  it('throws 404 when the schedule does not exist', async () => {
    Database.get.mockResolvedValueOnce(undefined);
    await expectStreamError(handlers.getSchedule(1), 404);
  });
});

describe('getScheduleHistory', () => {
  it('denies access to non-owners', async () => {
    Database.get.mockResolvedValueOnce({ id: 1, donorPublicKey: 'GOTHER' });
    await expectStreamError(handlers.getScheduleHistory(1, {}, donorAuth), 403);
  });

  it('validates the status filter', async () => {
    Database.get.mockResolvedValueOnce({ id: 1, donorPublicKey: DONOR });
    await expectStreamError(handlers.getScheduleHistory(1, { status: 'weird' }, donorAuth), 400);
  });

  it('returns a page with a cursor when more rows exist', async () => {
    Database.get
      .mockResolvedValueOnce({ id: 1, donorPublicKey: DONOR })
      .mockResolvedValueOnce({ total: 3 });
    Database.query.mockResolvedValueOnce([
      { id: 3, executedAt: '2026-01-03', status: 'success' },
      { id: 2, executedAt: '2026-01-02', status: 'failed', errorMessage: 'x' },
    ]);

    const result = await handlers.getScheduleHistory(1, { limit: '1' }, donorAuth);

    expect(result.data).toEqual([
      { id: 3, executedAt: '2026-01-03', status: 'success', transactionHash: null, errorMessage: null, retryCount: 0, durationMs: 0 },
    ]);
    expect(result.pagination.hasMore).toBe(true);
    expect(result.pagination.total).toBe(3);
    expect(JSON.parse(Buffer.from(result.pagination.nextCursor, 'base64url').toString('utf8')))
      .toEqual({ id: 3, timestamp: '2026-01-03' });
  });
});

describe('cancelSchedule', () => {
  it('cancels immediately and writes an audit entry', async () => {
    Database.get.mockResolvedValueOnce({ id: 5, status: 'active', donorPublicKey: DONOR });

    const result = await handlers.cancelSchedule('5', { ...donorAuth, requestId: 'r1', ipAddress: '127.0.0.1' });

    expect(result.cancellationStatus).toBe('immediate');
    expect(Database.run).toHaveBeenCalledWith(expect.stringContaining('UPDATE recurring_donations'), ['cancelled', expect.any(String), '5']);
    expect(AuditLogService.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'SCHEDULE_CANCELLED', requestId: 'r1' }));
  });

  it('defers cancellation while the schedule is executing (#778)', async () => {
    Database.get.mockResolvedValueOnce({ id: 5, status: 'active', donorPublicKey: DONOR });
    scheduler.executingSchedules.add(5);

    const result = await handlers.cancelSchedule('5', donorAuth);

    expect(result.cancellationStatus).toBe('deferred');
    expect(Database.run).toHaveBeenCalledWith(expect.any(String), ['pending_cancellation', expect.any(String), '5']);
    expect(AuditLogService.log).not.toHaveBeenCalled();
  });

  it('only lets the owner or an admin user cancel', async () => {
    Database.get.mockResolvedValueOnce({ id: 5, status: 'active', donorPublicKey: 'GOTHER' });
    await expectStreamError(handlers.cancelSchedule('5', donorAuth), 403);
  });
});
