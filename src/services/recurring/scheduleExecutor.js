'use strict';

/**
 * Recurring donation schedule executor (#2203).
 *
 * RESPONSIBILITY: Process one due schedule: payment, persistence, retry, failure handling
 * OWNER: Backend Team
 * DEPENDENCIES: Database, WebhookService, metrics, correlation, graphql pubsub
 *
 * Each function takes the scheduler instance as its first argument and calls
 * collaborators back through it (scheduler.executeSchedule, scheduler.sleep,
 * scheduler.logExecution, ...). That keeps the scheduler's public methods the
 * single seam that callers and tests override.
 */

const Database = require('../../utils/database');
const WebhookService = require('../WebhookService');
const { SCHEDULE_STATUS } = require('../../constants');
const log = require('../../utils/log');
const { toStroops } = require('../../utils/money');
const {
  recurringDonationsExecutedTotal,
  recurringDonationsExecutionDuration,
  recurringDonationsSuspendedTotal,
} = require('../../utils/metrics');
const { withAsyncContext, getCorrelationSummary } = require('../../utils/correlation');
const { buildIdempotencyKey } = require('./scheduleMath');

const LOG_TAG = 'RECURRING_SCHEDULER';

/**
 * Execute a schedule with up to scheduler.maxRetries attempts and exponential backoff.
 * Calls scheduler.handlePersistentFailure when every attempt fails, then applies
 * any cancellation requested while the schedule was in flight.
 *
 * @param {Object} scheduler - RecurringDonationScheduler instance
 * @param {Object} schedule  - Schedule row from the database
 * @returns {Promise<void>}
 */
async function executeWithRetry(scheduler, schedule) {
  return withAsyncContext('execute_schedule_with_retry', async () => {
    if (scheduler.executingSchedules.has(schedule.id)) return;
    scheduler.executingSchedules.add(schedule.id);

    let lastError = null;
    try {
      for (let attempt = 1; attempt <= scheduler.maxRetries; attempt++) {
        try {
          await scheduler.executeSchedule(schedule);
          return;
        } catch (err) {
          lastError = err;
          log.warn(LOG_TAG, 'Schedule execution attempt failed', {
            scheduleId: schedule.id,
            attempt,
            maxRetries: scheduler.maxRetries,
            error: err.message,
          });

          if (attempt < scheduler.maxRetries) {
            const delay = scheduler.calculateBackoff(attempt);
            log.debug(LOG_TAG, `Retrying schedule in ${delay}ms (attempt ${attempt}/${scheduler.maxRetries})`, {
              scheduleId: schedule.id,
            });
            await scheduler.sleep(delay);
          }
        }
      }

      await scheduler.handlePersistentFailure(schedule, lastError);
    } finally {
      scheduler.executingSchedules.delete(schedule.id);
      await applyDeferredCancellation(schedule.id);
    }
  }, { scheduleId: schedule.id });
}

/**
 * Finalize a cancellation requested while the schedule was executing (#778).
 * @param {number} scheduleId
 * @returns {Promise<void>}
 */
async function applyDeferredCancellation(scheduleId) {
  try {
    const current = await Database.get('SELECT status FROM recurring_donations WHERE id = ?', [scheduleId]);
    if (current && current.status === 'pending_cancellation') {
      await Database.run('UPDATE recurring_donations SET status = ? WHERE id = ?', ['cancelled', scheduleId]);
      log.info(LOG_TAG, 'Deferred cancellation applied after execution', { scheduleId });
    }
  } catch (cancelErr) {
    log.error(LOG_TAG, 'Failed to apply deferred cancellation', { scheduleId, error: cancelErr.message });
  }
}

/**
 * Execute one recurring donation cycle:
 *  1. Skip the payment if this cycle's idempotency key was already recorded
 *  2. Send payment via Stellar and record the transaction (integer stroops)
 *  3. Advance nextExecutionDate, increment executionCount, reset failureCount
 *  4. Mark completed when maxExecutions is reached
 *  5. Publish the GraphQL subscription event and write the execution log
 *
 * @param {Object} scheduler - RecurringDonationScheduler instance
 * @param {Object} schedule  - Schedule row
 * @returns {Promise<void>}
 * @throws {Error} on Stellar or DB failure (triggers retry)
 */
async function executeOnce(scheduler, schedule) {
  return withAsyncContext('execute_schedule', async () => {
    const { correlationId, traceId } = getCorrelationSummary();
    const endTimer = recurringDonationsExecutionDuration.startTimer();

    try {
      const idempotencyKey = buildIdempotencyKey(schedule);
      const existing = await Database.get(
        'SELECT id FROM transactions WHERE memo = ? AND senderId = ? AND receiverId = ?',
        [idempotencyKey, schedule.donorId, schedule.recipientId]
      );

      let txResult;
      if (existing) {
        log.info(LOG_TAG, 'Idempotency key already used — skipping Stellar payment', {
          scheduleId: schedule.id,
          idempotencyKey,
          correlationId,
          traceId,
        });
        txResult = { hash: null };
      } else {
        txResult = await scheduler.stellarService.sendPayment(
          schedule.donorPublicKey,
          schedule.recipientPublicKey,
          schedule.amount,
          `Recurring donation (Schedule #${schedule.id})`
        );
        await Database.run(
          `INSERT INTO transactions (senderId, receiverId, amount, memo, timestamp)
           VALUES (?, ?, ?, ?, ?)`,
          [
            schedule.donorId,
            schedule.recipientId,
            toStroops(schedule.amount).toString(),
            idempotencyKey,
            new Date().toISOString(),
          ]
        );
      }

      const nextDate = scheduler.calculateNextExecutionDate(new Date(), schedule.frequency, schedule.customIntervalDays);
      const newCount = (schedule.executionCount || 0) + 1;
      const maxReached = schedule.maxExecutions && newCount >= schedule.maxExecutions;
      const newStatus = maxReached ? SCHEDULE_STATUS.COMPLETED : SCHEDULE_STATUS.ACTIVE;

      await Database.run(
        `UPDATE recurring_donations
         SET lastExecutionDate = ?,
             nextExecutionDate = ?,
             executionCount    = ?,
             failureCount      = 0,
             lastFailureReason = NULL,
             status            = ?
         WHERE id = ?`,
        [new Date().toISOString(), nextDate.toISOString(), newCount, newStatus, schedule.id]
      );

      log.info(LOG_TAG, 'Donation executed successfully', {
        scheduleId: schedule.id,
        txHash: txResult.hash,
        nextExecution: nextDate.toISOString(),
        executionCount: newCount,
        status: newStatus,
        correlationId,
        traceId,
      });

      recurringDonationsExecutedTotal.inc({ status: 'success' });
      endTimer();

      const pubsub = require('../../graphql/pubsub');
      pubsub.publish(pubsub.TOPICS.RECURRING_DONATION_EXECUTED, {
        scheduleId: schedule.id,
        donor: schedule.donorPublicKey,
        recipient: schedule.recipientPublicKey,
        amount: schedule.amount,
        txHash: txResult.hash,
        executionCount: newCount,
        timestamp: new Date().toISOString(),
      });

      await scheduler.logExecution(schedule.id, 'SUCCESS', txResult.hash, null, 1);
    } catch (error) {
      recurringDonationsExecutedTotal.inc({ status: 'failure' });
      endTimer();
      await scheduler.logExecution(schedule.id, 'FAILED', null, error.message, 1);
      throw error;
    }
  }, { scheduleId: schedule.id });
}

/**
 * Called when all retry attempts for a schedule have failed.
 * Increments failureCount, persists the last error, and fires a webhook.
 *
 * @param {Object} scheduler - RecurringDonationScheduler instance
 * @param {Object} schedule  - Schedule row
 * @param {Error}  error     - Last error from the final retry attempt
 * @returns {Promise<void>}
 */
async function handlePersistentFailure(scheduler, schedule, error) {
  return withAsyncContext('handle_persistent_failure', async () => {
    const { correlationId, traceId } = getCorrelationSummary();
    const newFailureCount = (schedule.failureCount || 0) + 1;

    log.error(LOG_TAG, 'All retries exhausted for schedule', {
      scheduleId: schedule.id,
      failureCount: newFailureCount,
      error: error.message,
      correlationId,
      traceId,
    });

    recurringDonationsSuspendedTotal.inc();

    try {
      await Database.run(
        `UPDATE recurring_donations
         SET failureCount = ?, lastFailureReason = ?
         WHERE id = ?`,
        [newFailureCount, error.message, schedule.id]
      );
    } catch (dbErr) {
      log.error(LOG_TAG, 'Failed to update failure count', { error: dbErr.message });
    }

    await scheduler.logExecution(schedule.id, 'FAILED', null, error.message, scheduler.maxRetries);

    if (!schedule.webhookUrl) return;

    const result = await WebhookService.sendFailureNotification(schedule.webhookUrl, {
      scheduleId: schedule.id,
      donorPublicKey: schedule.donorPublicKey,
      recipientPublicKey: schedule.recipientPublicKey,
      amount: String(schedule.amount),
      frequency: schedule.frequency,
      errorMessage: error.message,
      failureCount: newFailureCount,
      timestamp: new Date().toISOString(),
    });

    log.info(LOG_TAG, 'Webhook notification result', {
      scheduleId: schedule.id,
      delivered: result.delivered,
      statusCode: result.statusCode,
      error: result.error,
    });
  }, { scheduleId: schedule.id });
}

module.exports = {
  executeWithRetry,
  executeOnce,
  handlePersistentFailure,
  applyDeferredCancellation,
};
