const { bestEffort } = require('../utils/bestEffort');
/**
 * Recurring Donation Scheduler - Background Service
 *
 * RESPONSIBILITY: Lifecycle and wiring of automated recurring donation execution
 * OWNER: Backend Team
 * DEPENDENCIES: StellarService, leaderElection, timerRegistry, services/recurring/*
 *
 * The scheduler is a thin loop that wires timers (via timerRegistry) to the
 * modules that do the work (#2203):
 *  - recurring/scheduleMath.js     pure next-run, backoff, idempotency, clock-jump maths
 *  - recurring/schedulerTick.js    leader check, due-schedule polling, housekeeping jobs
 *  - recurring/scheduleExecutor.js one schedule: payment, retry, persistent failure
 *  - recurring/executionLog.js     recurring_donation_logs reads and writes
 *  - recurring/drain.js            bounded wait for in-flight executions at shutdown
 *
 * Public methods stay on this class so callers and tests can override them;
 * the extracted modules call back through the instance.
 */

const { readEnv } = require('../config/env');
const log = require('../utils/log');
const { withBackgroundContext, withAsyncContext, getCorrelationSummary } = require('../utils/correlation');
const timerRegistry = require('../utils/timerRegistry');
const leaderElection = require('../utils/leaderElection');
const { computeNextRun, computeBackoff } = require('./recurring/scheduleMath');
const { runTick, LEASE_NAME } = require('./recurring/schedulerTick');
const executor = require('./recurring/scheduleExecutor');
const executionLog = require('./recurring/executionLog');
const { waitForDrain } = require('./recurring/drain');

const LOG_TAG = 'RECURRING_SCHEDULER';
const TIMER_LABEL = 'recurring-donation-scheduler';

function clearIntervalHandle(handle) {
  if (!handle) return;
  if (typeof handle.clear === 'function') handle.clear();
  else clearInterval(handle); // eslint-disable-line local/no-bare-timers
}

/** Accept (stellar, opts) as well as (stellar, networkStatusService, opts). */
function looksLikeOptions(arg) {
  return Boolean(arg) && typeof arg === 'object' && typeof arg.isHealthy !== 'function'
    && ('lockTtlMs' in arg || 'lockTtl' in arg || 'leaderElection' in arg);
}

class RecurringDonationScheduler {
  /**
   * @param {Object} stellarService - StellarService or MockStellarService instance
   * @param {Object} [networkStatusService] - Optional NetworkStatusService for health checks
   * @param {Object} [options] - { leaderElection, lockTtlMs, lockTtl, checkInterval }
   */
  constructor(stellarService, networkStatusService = null, options = {}) {
    if (!stellarService) {
      throw new Error('stellarService is required');
    }
    this.stellarService = stellarService;

    const opts = looksLikeOptions(networkStatusService) ? networkStatusService : options;
    this.networkStatusService = looksLikeOptions(networkStatusService) ? null : networkStatusService;

    this.intervalId = null;
    this.isRunning = false;

    /** Leader election utility instance */
    this.leaderElection = opts.leaderElection || leaderElection;
    /** Lock TTL in milliseconds for leader election (default: 90 seconds) */
    this.lockTtlMs = opts.lockTtlMs || (opts.lockTtl ? opts.lockTtl * 1000 : null) || readEnv('SCHEDULER_LOCK_TTL_MS') || 90_000;
    /** How often the scheduler polls for due donations (ms) */
    this.checkInterval = opts.checkInterval || 60_000;

    // Backup configuration (default: daily)
    this.backupInterval = readEnv('BACKUP_INTERVAL_MS') || 24 * 60 * 60 * 1000;
    this.lastBackupAt = 0;

    // Retry configuration
    this.maxRetries = 3;
    this.initialBackoffMs = 1_000;
    this.maxBackoffMs = 30_000;
    this.backoffMultiplier = 2;

    /** In-progress schedule IDs – prevents concurrent duplicate execution */
    this.executingSchedules = new Set();
    /** Last tick: ISO timestamp, duration (ms), and number of failed schedules */
    this.lastTickAt = null;
    this.lastTickDurationMs = null;
    this.lastTickFailedSchedules = 0;
  }

  // ── Lifecycle ────────────────────────────────────────────────────────────

  /** @private Start the polling interval through the timer registry. */
  _startInterval() {
    this.intervalId = timerRegistry.createInterval(() => this.processSchedules(), this.checkInterval, TIMER_LABEL);
    if (typeof this.intervalId.unref === 'function') this.intervalId.unref();
  }

  /** @private Stop the polling interval. */
  _stopInterval() {
    clearIntervalHandle(this.intervalId);
    this.intervalId = null;
  }

  /**
   * Start the scheduler. Runs immediately, then at every checkInterval.
   * @returns {void}
   */
  start() {
    if (this.isRunning) return;
    this.isRunning = true;

    this.processSchedules();
    this._startInterval();

    const { correlationId, traceId } = getCorrelationSummary();
    log.info(LOG_TAG, 'Scheduler started', { checkIntervalSeconds: this.checkInterval / 1000, correlationId, traceId });
  }

  /**
   * Pause the scheduler (stops executing ticks) without stopping the server process.
   * @returns {void}
   */
  pause() {
    if (!this.isRunning) return;
    this._stopInterval();
    const { correlationId, traceId } = getCorrelationSummary();
    log.info(LOG_TAG, 'Scheduler paused', { correlationId, traceId });
  }

  /**
   * Resume a paused scheduler.
   * @returns {void}
   */
  resume() {
    if (!this.isRunning || this.intervalId) return;
    this.processSchedules();
    this._startInterval();
    const { correlationId, traceId } = getCorrelationSummary();
    log.info(LOG_TAG, 'Scheduler resumed', { correlationId, traceId });
  }

  /** @returns {boolean} Whether the scheduler is running but paused */
  isPaused() {
    return this.isRunning && !this.intervalId;
  }

  /** @returns {Object} Detailed scheduler status */
  getDetailedStatus() {
    const { correlationId, traceId } = getCorrelationSummary();
    return {
      isRunning: this.isRunning,
      isPaused: this.isPaused(),
      lastTickAt: this.lastTickAt,
      lastTickDurationMs: this.lastTickDurationMs,
      lastTickFailedSchedules: this.lastTickFailedSchedules,
      activeScheduleCount: this.executingSchedules.size,
      nextTickAt: this.isRunning && this.intervalId
        ? new Date(Date.now() + this.checkInterval).toISOString()
        : null,
      checkIntervalMs: this.checkInterval,
      correlationId,
      traceId,
    };
  }

  /**
   * Stop the scheduler immediately. In-flight executions are not awaited;
   * use stopGracefully() for that.
   * @returns {void}
   */
  stop() {
    if (!this.isRunning) return;

    return withBackgroundContext('scheduler_stop', () => {
      this._stopInterval();
      this.isRunning = false;

      const { correlationId, traceId } = getCorrelationSummary();
      log.info(LOG_TAG, 'Scheduler stopped', { correlationId, traceId });
      this.leaderElection.releaseLease(LEASE_NAME).catch(bestEffort('src/services/RecurringDonationScheduler.js:stop'));
    });
  }

  /**
   * Gracefully stop the scheduler, waiting for any in-progress executions to complete.
   *
   * - Clears the polling interval immediately so no new executions are started.
   * - Waits up to `timeoutMs` for all in-progress executions to finish.
   * - Executions still running after the timeout are logged and recorded with
   *   status 'interrupted' for manual review.
   *
   * @param {number} [timeoutMs=30000] - Max wait time in ms
   * @returns {Promise<{waited: number, interrupted: number}>}
   */
  async stopGracefully(timeoutMs = 30000) {
    if (!this.isRunning && this.executingSchedules.size === 0) return { waited: 0, interrupted: 0 };

    this._stopInterval();
    this.isRunning = false;

    const { correlationId, traceId } = getCorrelationSummary();
    const inProgressCount = this.executingSchedules.size;

    if (inProgressCount === 0) {
      log.info(LOG_TAG, 'Scheduler stopped gracefully', { waited: 0, interrupted: 0, correlationId, traceId });
      return { waited: 0, interrupted: 0 };
    }

    log.info(LOG_TAG, 'Waiting for in-progress executions to complete', {
      inProgress: inProgressCount,
      timeoutMs,
      correlationId,
      traceId,
    });

    await waitForDrain(this.executingSchedules, timeoutMs);

    const interrupted = this.executingSchedules.size;
    const waited = inProgressCount - interrupted;

    if (interrupted > 0) {
      const interruptedIds = [...this.executingSchedules];
      log.error(LOG_TAG, 'Shutdown timeout reached — executions interrupted', {
        interrupted,
        interruptedScheduleIds: interruptedIds,
        correlationId,
        traceId,
      });
      await executionLog.markInterrupted(interruptedIds);
    }

    log.info(LOG_TAG, 'Scheduler stopped gracefully', { waited, interrupted, correlationId, traceId });
    await this.leaderElection.releaseLease(LEASE_NAME).catch(bestEffort('src/services/RecurringDonationScheduler.js:stopGracefully'));

    return { waited, interrupted };
  }

  // ── Processing (delegates to services/recurring/*) ───────────────────────

  /**
   * Run one tick: execute all due schedules, then housekeeping jobs.
   * @returns {Promise<void>}
   */
  async processSchedules() {
    return runTick(this);
  }

  /**
   * Execute a schedule with retries and exponential backoff.
   * @param {Object} schedule - Schedule row from the database
   * @returns {Promise<void>}
   */
  async executeScheduleWithRetry(schedule) {
    return executor.executeWithRetry(this, schedule);
  }

  /**
   * Execute one recurring donation cycle.
   * @param {Object} schedule - Schedule row
   * @returns {Promise<void>}
   * @throws {Error} on Stellar or DB failure (triggers retry)
   */
  async executeSchedule(schedule) {
    return executor.executeOnce(this, schedule);
  }

  /**
   * Called when all retry attempts for a schedule have failed.
   * @param {Object} schedule
   * @param {Error} error
   * @returns {Promise<void>}
   */
  async handlePersistentFailure(schedule, error) {
    return executor.handlePersistentFailure(this, schedule, error);
  }

  /**
   * Write an execution record to recurring_donation_logs.
   * @param {number} scheduleId
   * @param {'SUCCESS'|'FAILED'} status
   * @param {string|null} [transactionHash]
   * @param {string|null} [errorMessage]
   * @param {number} [attemptNumber]
   * @returns {Promise<void>}
   */
  async logExecution(scheduleId, status, transactionHash = null, errorMessage = null, attemptNumber = 1) {
    return executionLog.logExecution(scheduleId, status, transactionHash, errorMessage, attemptNumber);
  }

  // ── Date and backoff maths (delegates to recurring/scheduleMath) ─────────

  /** Calculate the next execution date based on frequency (see computeNextRun). */
  calculateNextExecutionDate(currentDate, frequency, customIntervalDays) {
    return RecurringDonationScheduler.calculateNextExecution(currentDate, frequency, customIntervalDays);
  }

  /**
   * Static form of calculateNextExecutionDate, used by RecurringDonationService
   * for both recurring APIs (#2113).
   * @param {Date}   currentDate
   * @param {string} frequency
   * @param {number} [customIntervalDays]
   * @returns {Date}
   */
  static calculateNextExecution(currentDate, frequency, customIntervalDays) {
    return computeNextRun(currentDate, frequency, customIntervalDays);
  }

  /**
   * Exponential backoff with ±10 % jitter.
   * @param {number} attempt - 1-indexed attempt number
   * @returns {number} Delay in milliseconds
   */
  calculateBackoff(attempt) {
    return computeBackoff(attempt, {
      initialBackoffMs: this.initialBackoffMs,
      maxBackoffMs: this.maxBackoffMs,
      backoffMultiplier: this.backoffMultiplier,
    });
  }

  /** @param {number} ms @returns {Promise<void>} Backoff delay via the timer registry */
  sleep(ms) {
    return new Promise(resolve => timerRegistry.createTimeout(resolve, ms, 'recurring-scheduler-backoff'));
  }

  /** @returns {Promise<boolean>} Whether the schedule ran in the last 5 minutes (duplicate guard) */
  async wasRecentlyExecuted(schedule) {
    return withAsyncContext('check_recent_execution', async () => {
      if (!schedule.lastExecutionDate) return false;
      return Date.now() - new Date(schedule.lastExecutionDate).getTime() < 5 * 60 * 1000;
    }, { scheduleId: schedule.id });
  }

  // ── Status / history helpers (used by API routes) ────────────────────────

  /** @returns {Object} Current scheduler status */
  getStatus() {
    const { correlationId, traceId } = getCorrelationSummary();
    return {
      isRunning: this.isRunning,
      checkInterval: this.checkInterval,
      maxRetries: this.maxRetries,
      executingSchedules: Array.from(this.executingSchedules),
      correlationId,
      traceId,
    };
  }

  /**
   * Scheduler health for the /health endpoint. 'unhealthy' when stopped or
   * when the last tick is older than 2x checkInterval.
   * @returns {Object}
   */
  getSchedulerHealth() {
    const stale = this.lastTickAt && Date.now() - new Date(this.lastTickAt).getTime() > this.checkInterval * 2;
    return {
      status: !this.isRunning || stale ? 'unhealthy' : 'healthy',
      isRunning: this.isRunning,
      lastTickAt: this.lastTickAt,
      lastTickDurationMs: this.lastTickDurationMs,
      pendingSchedules: this.executingSchedules.size,
      failedSchedules: this.lastTickFailedSchedules,
    };
  }

  /**
   * Execution history for a schedule.
   * @param {number} scheduleId
   * @param {number} [limit=20]
   * @returns {Promise<Array>}
   */
  async getExecutionLogs(scheduleId, limit = 20) {
    return executionLog.getExecutionLogs(scheduleId, limit);
  }

  /**
   * Recent failures across all schedules.
   * @param {number} [limit=20]
   * @returns {Promise<Array>}
   */
  async getRecentFailures(limit = 20) {
    return executionLog.getRecentFailures(limit);
  }
}

// Export a default instance (tests expect `require(...)` to return an object)
// plus the class for use with `new`.
const _dummyStellarService = { sendPayment: async () => {} };
const _instance = new RecurringDonationScheduler(_dummyStellarService);
_instance.Class = RecurringDonationScheduler;
module.exports = _instance;
module.exports.Class = RecurringDonationScheduler;
module.exports.RecurringDonationScheduler = RecurringDonationScheduler;
