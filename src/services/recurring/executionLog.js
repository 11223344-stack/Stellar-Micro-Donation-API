'use strict';

/**
 * Recurring donation execution log (#2203).
 *
 * RESPONSIBILITY: Read and write rows in recurring_donation_logs
 * OWNER: Backend Team
 * DEPENDENCIES: Database, correlation
 */

const Database = require('../../utils/database');
const log = require('../../utils/log');
const { withAsyncContext, getCorrelationSummary } = require('../../utils/correlation');

const LOG_TAG = 'RECURRING_SCHEDULER';

/**
 * Write an execution record. Failures are logged, never thrown, so logging
 * cannot turn a successful payment into a retried one.
 *
 * @param {number} scheduleId
 * @param {'SUCCESS'|'FAILED'} status
 * @param {string|null} [transactionHash=null]
 * @param {string|null} [errorMessage=null]
 * @param {number} [attemptNumber=1]
 * @returns {Promise<void>}
 */
async function logExecution(scheduleId, status, transactionHash = null, errorMessage = null, attemptNumber = 1) {
  return withAsyncContext('log_execution', async () => {
    const { correlationId, traceId } = getCorrelationSummary();
    try {
      await Database.run(
        `CREATE TABLE IF NOT EXISTS recurring_donation_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          scheduleId INTEGER NOT NULL,
          status TEXT NOT NULL,
          transactionHash TEXT,
          errorMessage TEXT,
          attemptNumber INTEGER DEFAULT 1,
          timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
          correlationId TEXT,
          traceId TEXT,
          FOREIGN KEY (scheduleId) REFERENCES recurring_donations(id)
        )`
      );

      await Database.run(
        `INSERT INTO recurring_donation_logs
           (scheduleId, status, transactionHash, errorMessage, attemptNumber, timestamp, correlationId, traceId)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          scheduleId,
          status,
          transactionHash,
          errorMessage,
          attemptNumber,
          new Date().toISOString(),
          correlationId,
          traceId,
        ]
      );
    } catch (err) {
      log.error(LOG_TAG, 'Failed to write execution log', { error: err.message, scheduleId });
    }
  }, { scheduleId, status });
}

/**
 * Mark executions cut off by shutdown as 'interrupted' for manual review.
 * @param {Array<number>} scheduleIds
 * @returns {Promise<void>}
 */
async function markInterrupted(scheduleIds) {
  for (const scheduleId of scheduleIds) {
    try {
      await Database.run(
        `INSERT INTO recurring_donation_logs
           (scheduleId, status, errorMessage, timestamp)
         VALUES (?, 'interrupted', 'Execution interrupted by server shutdown', ?)`,
        [scheduleId, new Date().toISOString()]
      );
    } catch (dbErr) {
      log.error(LOG_TAG, 'Failed to mark interrupted execution', { scheduleId, error: dbErr.message });
    }
  }
}

/**
 * Execution history for one schedule, newest first.
 * @param {number} scheduleId
 * @param {number} [limit=20]
 * @returns {Promise<Array>}
 */
async function getExecutionLogs(scheduleId, limit = 20) {
  try {
    return await Database.query(
      `SELECT * FROM recurring_donation_logs
       WHERE scheduleId = ?
       ORDER BY timestamp DESC
       LIMIT ?`,
      [scheduleId, limit]
    );
  } catch (err) {
    log.error(LOG_TAG, 'Failed to get execution logs', { error: err.message });
    return [];
  }
}

/**
 * Recent failures across all schedules, newest first.
 * @param {number} [limit=20]
 * @returns {Promise<Array>}
 */
async function getRecentFailures(limit = 20) {
  return withAsyncContext('get_recent_failures', async () => {
    try {
      return await Database.query(
        `SELECT rdl.*, rd.amount, rd.frequency
         FROM recurring_donation_logs rdl
         JOIN recurring_donations rd ON rdl.scheduleId = rd.id
         WHERE rdl.status = 'FAILED'
         ORDER BY rdl.timestamp DESC
         LIMIT ?`,
        [limit]
      );
    } catch (err) {
      log.error(LOG_TAG, 'Failed to get recent failures', { error: err.message });
      return [];
    }
  }, { limit });
}

module.exports = { logExecution, markInterrupted, getExecutionLogs, getRecentFailures };
