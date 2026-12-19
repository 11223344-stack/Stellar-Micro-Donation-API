'use strict';

/**
 * One tick of the recurring donation scheduler (#2203).
 *
 * RESPONSIBILITY: Leader check, due-schedule polling and periodic housekeeping jobs
 * OWNER: Backend Team
 * DEPENDENCIES: Database, leaderElection (via scheduler), metrics, ApiKeyExpirationNotifier
 */

const Database = require('../../utils/database');
const ApiKeyExpirationNotifier = require('../ApiKeyExpirationNotifier');
const { SCHEDULE_STATUS } = require('../../constants');
const log = require('../../utils/log');
const { revokeExpiredDeprecatedKeys } = require('../../models/apiKeys');
const {
  recurringDonationsDueTotal,
  recurringDonationsActiveCount,
  recurringDonationsSkippedTotal,
} = require('../../utils/metrics');
const { getCorrelationSummary } = require('../../utils/correlation');
const { detectClockJump } = require('./scheduleMath');

const LOG_TAG = 'RECURRING_SCHEDULER';
const LEASE_NAME = 'recurring_donation_scheduler';
const DAY_MS = 24 * 60 * 60 * 1000;

const DUE_SCHEDULES_SQL = `SELECT
    rd.id,
    rd.donorId,
    rd.recipientId,
    rd.amount,
    rd.frequency,
    rd.nextExecutionDate,
    rd.executionCount,
    rd.lastExecutionDate,
    rd.maxExecutions,
    rd.customIntervalDays,
    rd.webhookUrl,
    rd.failureCount,
    donor.publicKey as donorPublicKey,
    recipient.publicKey as recipientPublicKey
   FROM recurring_donations rd
   JOIN users donor ON rd.donorId = donor.id
   JOIN users recipient ON rd.recipientId = recipient.id
   WHERE rd.status = ?
   AND rd.nextExecutionDate <= ?`;

/**
 * Whether this instance may run the tick: it must hold the cluster lease and
 * the Stellar network must be healthy. Records a skip metric otherwise.
 *
 * @param {Object} scheduler
 * @returns {Promise<boolean>}
 */
async function canRunTick(scheduler) {
  const isLeader = await scheduler.leaderElection.acquireLease(LEASE_NAME, scheduler.lockTtlMs);
  if (!isLeader) {
    log.info(LOG_TAG, 'Instance is in standby — skipping tick', {
      instanceId: scheduler.leaderElection.instanceId,
    });
    recurringDonationsSkippedTotal.inc({ reason: 'not_leader' }, 1);
    return false;
  }

  if (scheduler.networkStatusService && !scheduler.networkStatusService.isHealthy()) {
    log.warn(LOG_TAG, 'Scheduler tick skipped: Stellar network is degraded. due donations will be retried on next tick.');
    recurringDonationsSkippedTotal.inc({ reason: 'network_degraded' }, 1);
    return false;
  }
  return true;
}

/**
 * Execute every due schedule not already in flight.
 * @param {Object} scheduler
 * @param {{correlationId:string, traceId:string}} ctx
 * @returns {Promise<number>} Number of schedules whose execution rejected
 */
async function executeDueSchedules(scheduler, { correlationId, traceId }) {
  const dueSchedules = await Database.query(DUE_SCHEDULES_SQL, [SCHEDULE_STATUS.ACTIVE, new Date().toISOString()]);
  if (dueSchedules.length === 0) return 0;

  log.info(LOG_TAG, 'Found due schedules for execution', { count: dueSchedules.length, correlationId, traceId });
  recurringDonationsDueTotal.inc(dueSchedules.length);

  const toExecute = dueSchedules.filter(s => !scheduler.executingSchedules.has(s.id));
  const skippedCount = dueSchedules.length - toExecute.length;
  if (skippedCount > 0) {
    recurringDonationsSkippedTotal.inc({ reason: 'in_progress' }, skippedCount);
    log.warn(LOG_TAG, 'Skipped in-progress schedules', { skippedCount, correlationId, traceId });
  }

  const results = await Promise.allSettled(toExecute.map(schedule => scheduler.executeScheduleWithRetry(schedule)));
  return results.filter(r => r.status === 'rejected').length;
}

/**
 * Periodic jobs piggy-backing on the scheduler tick. Each is isolated so one
 * failing job never blocks the others or the next tick.
 *
 * @param {Object} scheduler
 * @param {number} nowTs - Epoch ms of this tick
 * @returns {Promise<void>}
 */
async function runHousekeeping(scheduler, nowTs) {
  try {
    const activeResult = await Database.get(
      'SELECT COUNT(*) AS count FROM recurring_donations WHERE status = ?',
      [SCHEDULE_STATUS.ACTIVE]
    );
    recurringDonationsActiveCount.set(activeResult ? activeResult.count : 0);
  } catch (_gaugeErr) {
    // non-critical — don't let gauge failure break the scheduler
  }

  try {
    const revokedCount = await revokeExpiredDeprecatedKeys();
    if (revokedCount > 0) {
      log.info(LOG_TAG, 'Auto-revoked expired deprecated API keys', { revokedCount });
    }
  } catch (revokeError) {
    log.error(LOG_TAG, 'Failed to auto-revoke expired API keys', { error: revokeError.message });
  }

  try {
    await ApiKeyExpirationNotifier.run();
  } catch (notifyError) {
    log.error(LOG_TAG, 'API key expiry notification job failed', { error: notifyError.message });
  }

  if (!scheduler.lastCleanupAt || nowTs - scheduler.lastCleanupAt >= (scheduler.cleanupInterval || DAY_MS)) {
    scheduler.lastCleanupAt = nowTs;
    try {
      const retentionService = require('../RetentionService');
      if (retentionService && retentionService.runAll) {
        await retentionService.runAll();
      }
    } catch (retentionError) {
      log.debug(LOG_TAG, 'Retention job skipped or failed', { error: retentionError.message });
    }
  }

  if (nowTs - scheduler.lastBackupAt >= scheduler.backupInterval) {
    scheduler.lastBackupAt = nowTs;
    try {
      const BackupService = require('../BackupService');
      if (BackupService) {
        const result = await new BackupService().backup();
        log.info(LOG_TAG, 'Scheduled backup completed', { backupId: result.backupId });
      }
    } catch (backupError) {
      log.debug(LOG_TAG, 'Scheduled backup skipped or failed', { error: backupError.message });
    }
  }
}

/**
 * Run one scheduler tick and record tick statistics on the scheduler.
 * @param {Object} scheduler - RecurringDonationScheduler instance
 * @returns {Promise<void>}
 */
async function runTick(scheduler) {
  if (!scheduler.isRunning) return;
  if (!(await canRunTick(scheduler))) return;

  const { correlationId, traceId } = getCorrelationSummary();
  const tickStart = Date.now();
  let failedSchedules = 0;

  try {
    const jump = detectClockJump(scheduler.lastTickAt, tickStart, scheduler.checkInterval);
    if (jump) {
      log.warn(LOG_TAG, 'Clock jump detected', { ...jump, correlationId, traceId });
    }
    scheduler.lastTickAt = new Date(tickStart).toISOString();

    failedSchedules = await executeDueSchedules(scheduler, { correlationId, traceId });
    await runHousekeeping(scheduler, Date.now());
  } catch (outerError) {
    log.error(LOG_TAG, 'Unexpected error in processSchedules', {
      error: outerError.message,
      correlationId,
      traceId,
    });
  } finally {
    scheduler.lastTickAt = new Date().toISOString();
    scheduler.lastTickDurationMs = Date.now() - tickStart;
    scheduler.lastTickFailedSchedules = failedSchedules;
  }
}

module.exports = { runTick, canRunTick, executeDueSchedules, runHousekeeping, LEASE_NAME };
