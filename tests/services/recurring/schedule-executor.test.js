'use strict';
/**
 * Unit tests: services/recurring/scheduleExecutor (#2203)
 * The executor calls collaborators back through the scheduler instance, so a
 * plain stub object is enough to drive it deterministically.
 */

jest.mock('../../../src/utils/database', () => ({
  get: jest.fn().mockResolvedValue(null),
  run: jest.fn().mockResolvedValue({ changes: 1 }),
  query: jest.fn().mockResolvedValue([]),
}));
jest.mock('../../../src/utils/log', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../../../src/utils/metrics', () => ({
  recurringDonationsExecutedTotal: { inc: jest.fn() },
  recurringDonationsExecutionDuration: { startTimer: jest.fn(() => jest.fn()) },
  recurringDonationsSuspendedTotal: { inc: jest.fn() },
}));
jest.mock('../../../src/utils/correlation', () => ({
  withAsyncContext: (name, fn) => fn(),
  getCorrelationSummary: () => ({ correlationId: 'c', traceId: 't' }),
}));
jest.mock('../../../src/services/WebhookService', () => ({
  sendFailureNotification: jest.fn().mockResolvedValue({ delivered: true, statusCode: 200 }),
}));

const Database = require('../../../src/utils/database');
const WebhookService = require('../../../src/services/WebhookService');
const executor = require('../../../src/services/recurring/scheduleExecutor');

function stubScheduler(overrides = {}) {
  return {
    maxRetries: 3,
    executingSchedules: new Set(),
    executeSchedule: jest.fn().mockResolvedValue(undefined),
    calculateBackoff: jest.fn(attempt => attempt * 10),
    sleep: jest.fn().mockResolvedValue(undefined),
    handlePersistentFailure: jest.fn().mockResolvedValue(undefined),
    logExecution: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe('executeWithRetry', () => {
  beforeEach(() => jest.clearAllMocks());

  it('stops after the first successful attempt', async () => {
    const scheduler = stubScheduler();
    await executor.executeWithRetry(scheduler, { id: 1 });
    expect(scheduler.executeSchedule).toHaveBeenCalledTimes(1);
    expect(scheduler.sleep).not.toHaveBeenCalled();
    expect(scheduler.executingSchedules.size).toBe(0);
  });

  it('retries with backoff, then reports a persistent failure', async () => {
    const error = new Error('horizon down');
    const scheduler = stubScheduler({ executeSchedule: jest.fn().mockRejectedValue(error) });

    await executor.executeWithRetry(scheduler, { id: 2 });

    expect(scheduler.executeSchedule).toHaveBeenCalledTimes(3);
    expect(scheduler.sleep.mock.calls).toEqual([[10], [20]]);
    expect(scheduler.handlePersistentFailure).toHaveBeenCalledWith({ id: 2 }, error);
    expect(scheduler.executingSchedules.has(2)).toBe(false);
  });

  it('skips schedules already in flight', async () => {
    const scheduler = stubScheduler();
    scheduler.executingSchedules.add(3);
    await executor.executeWithRetry(scheduler, { id: 3 });
    expect(scheduler.executeSchedule).not.toHaveBeenCalled();
  });

  it('applies a cancellation requested while executing (#778)', async () => {
    Database.get.mockResolvedValueOnce({ status: 'pending_cancellation' });
    await executor.executeWithRetry(stubScheduler(), { id: 4 });
    expect(Database.run).toHaveBeenCalledWith('UPDATE recurring_donations SET status = ? WHERE id = ?', ['cancelled', 4]);
  });
});

describe('handlePersistentFailure', () => {
  beforeEach(() => jest.clearAllMocks());

  it('increments failureCount, logs the final attempt and notifies the webhook', async () => {
    const scheduler = stubScheduler();
    const schedule = { id: 5, failureCount: 1, webhookUrl: 'https://example.test/hook', amount: 2, frequency: 'daily' };

    await executor.handlePersistentFailure(scheduler, schedule, new Error('boom'));

    expect(Database.run).toHaveBeenCalledWith(expect.stringContaining('SET failureCount = ?'), [2, 'boom', 5]);
    expect(scheduler.logExecution).toHaveBeenCalledWith(5, 'FAILED', null, 'boom', 3);
    expect(WebhookService.sendFailureNotification).toHaveBeenCalledWith(
      'https://example.test/hook',
      expect.objectContaining({ scheduleId: 5, failureCount: 2, errorMessage: 'boom', amount: '2' }),
    );
  });

  it('skips the webhook when none is configured', async () => {
    await executor.handlePersistentFailure(stubScheduler(), { id: 6 }, new Error('boom'));
    expect(WebhookService.sendFailureNotification).not.toHaveBeenCalled();
  });
});
