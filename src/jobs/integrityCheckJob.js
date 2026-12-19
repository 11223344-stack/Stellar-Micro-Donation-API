'use strict';

const leaderElection = require('../utils/leaderElection');
const timerRegistry = require('../utils/timerRegistry');
const metrics = require('../utils/metrics');
const { Database } = require('../db/database');
const logger = require('../utils/logger');

const JOB_NAME = 'integrityCheckJob';
const LEASE_NAME = 'integrity-check-job';
const LEASE_TTL_MS = 60 * 60 * 1000; // 1 hour
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000; // daily
const OFF_PEAK_HOUR = 3; // 03:00 local time

let timer = null;
let lease = null;
let lastRunAt = null;
let running = false;

/**
 * Compute milliseconds until the next occurrence of OFF_PEAK_HOUR.
 */
function msUntilNextRun() {
  const now = new Date();
  const next = new Date(now);
  next.setHours(OFF_PEAK_HOUR, 0, 0, 0);
  if (next.getTime() <= now.getTime()) {
    next.setDate(next.getDate() + 1);
  }
  return next.getTime() - now.getTime();
}

/**
 * Execute PRAGMA quick_check and update the sqlite_integrity_ok gauge.
 */
async function runIntegrityCheck() {
  if (running) {
    logger.warn({ job: JOB_NAME }, 'Integrity check already running, skipping');
    return;
  }

  running = true;
  try {
    const db = Database.getInstance();
    const result = await db.query('PRAGMA quick_check');

    lastRunAt = new Date();

    // PRAGMA quick_check returns a single row with a single column.
    // A healthy database returns "ok"; anything else indicates corruption.
    const rows = Array.isArray(result) ? result : (result && result.rows) || [];
    const firstRow = rows[0];
    const value = firstRow
      ? (typeof firstRow === 'object' ? Object.values(firstRow)[0] : firstRow)
      : null;

    const ok = typeof value === 'string' && value.trim().toLowerCase() === 'ok';

    if (metrics && typeof metrics.setGauge === 'function') {
      metrics.setGauge('sqlite_integrity_ok', ok ? 1 : 0);
    } else if (metrics && typeof metrics.sqliteIntegrityOk === 'function') {
      metrics.sqliteIntegrityOk.set(ok ? 1 : 0);
    }

    if (ok) {
      logger.info({ job: JOB_NAME, lastRunAt }, 'SQLite integrity check passed');
    } else {
      logger.error(
        { job: JOB_NAME, result: value, rows, lastRunAt },
        'SQLite integrity check FAILED'
      );
    }
  } catch (err) {
    lastRunAt = new Date();

    if (metrics && typeof metrics.setGauge === 'function') {
      metrics.setGauge('sqlite_integrity_ok', 0);
    } else if (metrics && typeof metrics.sqliteIntegrityOk === 'function') {
      metrics.sqliteIntegrityOk.set(0);
    }

    logger.error(
      { job: JOB_NAME, err, lastRunAt },
      'SQLite integrity check threw an error'
    );
  } finally {
    running = false;
  }
}

/**
 * Schedule the next run at the off-peak hour.
 */
function scheduleNext() {
  const delay = msUntilNextRun();
  timer = timerRegistry.createInterval(
    () => {
      runIntegrityCheck().catch((err) => {
        logger.error({ job: JOB_NAME, err }, 'Unhandled error in integrity check job');
      });
    },
    delay,
    { name: JOB_NAME, immediate: false }
  );
  if (timer && typeof timer.unref === 'function') {
    timer.unref();
  }
}

/**
 * Start the scheduled integrity check job.
 */
async function start() {
  if (timer) {
    return;
  }

  try {
    lease = await leaderElection.acquireLease(LEASE_NAME, LEASE_TTL_MS);
    if (!lease) {
      logger.info({ job: JOB_NAME }, 'Not leader, integrity check job not started');
      return;
    }
  } catch (err) {
    logger.error({ job: JOB_NAME, err }, 'Failed to acquire lease for integrity check job');
    return;
  }

  scheduleNext();
  logger.info({ job: JOB_NAME, offPeakHour: OFF_PEAK_HOUR }, 'Integrity check job started');
}

/**
 * Stop the scheduled integrity check job.
 */
function stop() {
  if (timer) {
    if (typeof timerRegistry.clear === 'function') {
      timerRegistry.clear(timer);
    } else if (typeof timer.clear === 'function') {
      timer.clear();
    } else if (typeof timer.stop === 'function') {
      timer.stop();
    }
    timer = null;
  }

  if (lease && typeof lease.release === 'function') {
    try {
      lease.release();
    } catch (err) {
      logger.warn({ job: JOB_NAME, err }, 'Failed to release integrity check lease');
    }
  }
  lease = null;
}

module.exports = {
  start,
  stop,
  runIntegrityCheck,
  getLastRunAt: () => lastRunAt,
};