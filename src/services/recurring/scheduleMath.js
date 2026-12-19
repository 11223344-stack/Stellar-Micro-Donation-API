'use strict';

/**
 * Recurring donation schedule maths (#2203).
 *
 * RESPONSIBILITY: Pure date and backoff calculations for the recurring scheduler
 * OWNER: Backend Team
 * DEPENDENCIES: constants
 *
 * Every function here is pure: no I/O, no timers, no module state. The only
 * source of non-determinism (jitter) is injectable so tests can pin it.
 */

const { DONATION_FREQUENCIES } = require('../../constants');

/** Default retry/backoff settings used by the scheduler. */
const DEFAULT_BACKOFF = Object.freeze({
  initialBackoffMs: 1_000,
  maxBackoffMs: 30_000,
  backoffMultiplier: 2,
  jitterRatio: 0.1,
});

/**
 * Last day of a month in UTC.
 * @param {number} year
 * @param {number} month - 0-indexed month
 * @returns {number}
 */
function lastDayOfMonthUtc(year, month) {
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
}

/**
 * Calculate the next execution date for a schedule.
 * Uses UTC arithmetic to avoid DST issues. Monthly and quarterly schedules use
 * calendar-aware addition: if the day does not exist in the target month, the
 * last day of that month is used.
 *
 * @param {Date}   currentDate          - Reference date (usually now)
 * @param {string} frequency            - daily | weekly | biweekly | monthly | quarterly | custom
 * @param {number} [customIntervalDays] - Required when frequency === 'custom' (1-365)
 * @returns {Date} Next execution date in UTC
 * @throws {Error} for unknown frequency or invalid customIntervalDays
 */
function computeNextRun(currentDate, frequency, customIntervalDays) {
  const utcDate = new Date(currentDate.toISOString());
  const year = utcDate.getUTCFullYear();
  const month = utcDate.getUTCMonth();
  const day = utcDate.getUTCDate();

  let nextYear = year;
  let nextMonth = month;
  let nextDay = day;

  switch ((frequency || '').toLowerCase()) {
    case DONATION_FREQUENCIES.DAILY:
      nextDay += 1;
      break;
    case DONATION_FREQUENCIES.WEEKLY:
      nextDay += 7;
      break;
    case 'biweekly':
    case DONATION_FREQUENCIES.BIWEEKLY:
      nextDay += 14;
      break;
    case DONATION_FREQUENCIES.MONTHLY:
    case 'quarterly':
    case DONATION_FREQUENCIES.QUARTERLY: {
      const isMonthly = (frequency || '').toLowerCase() === DONATION_FREQUENCIES.MONTHLY;
      nextMonth += isMonthly ? 1 : 3;
      while (nextMonth > 11) {
        nextMonth -= 12;
        nextYear += 1;
      }
      nextDay = Math.min(day, lastDayOfMonthUtc(nextYear, nextMonth));
      break;
    }
    case DONATION_FREQUENCIES.CUSTOM: {
      const days = parseInt(customIntervalDays, 10);
      if (!days || days < 1 || days > 365) {
        throw new Error('customIntervalDays must be an integer between 1 and 365 for custom frequency');
      }
      nextDay += days;
      break;
    }
    default:
      throw new Error(`Invalid frequency: ${frequency}`);
  }

  return new Date(Date.UTC(
    nextYear,
    nextMonth,
    nextDay,
    utcDate.getUTCHours(),
    utcDate.getUTCMinutes(),
    utcDate.getUTCSeconds(),
    utcDate.getUTCMilliseconds()
  ));
}

/**
 * Exponential backoff with ±jitterRatio jitter (default ±10 %), capped at maxBackoffMs.
 *
 * @param {number} attempt - 1-indexed attempt number
 * @param {Object} [options]
 * @param {number} [options.initialBackoffMs=1000]
 * @param {number} [options.maxBackoffMs=30000]
 * @param {number} [options.backoffMultiplier=2]
 * @param {number} [options.jitterRatio=0.1]
 * @param {Function} [random=Math.random] - Returns a number in [0, 1)
 * @returns {number} Delay in milliseconds
 */
function computeBackoff(attempt, options = {}, random = Math.random) {
  const {
    initialBackoffMs = DEFAULT_BACKOFF.initialBackoffMs,
    maxBackoffMs = DEFAULT_BACKOFF.maxBackoffMs,
    backoffMultiplier = DEFAULT_BACKOFF.backoffMultiplier,
    jitterRatio = DEFAULT_BACKOFF.jitterRatio,
  } = options;
  const base = Math.min(initialBackoffMs * Math.pow(backoffMultiplier, attempt - 1), maxBackoffMs);
  const jitter = base * (random() * 2 * jitterRatio - jitterRatio);
  return Math.floor(base + jitter);
}

/**
 * Idempotency key for one execution cycle of a schedule. Keyed on the
 * scheduled date (not "now") so retries within a cycle reuse the same key.
 *
 * @param {Object} schedule - Schedule row ({ id, nextExecutionDate })
 * @param {Date}   [now=new Date()]
 * @returns {string}
 */
function buildIdempotencyKey(schedule, now = new Date()) {
  const reference = schedule.nextExecutionDate ? new Date(schedule.nextExecutionDate) : now;
  return `recurring-${schedule.id}-${reference.toISOString().split('T')[0]}`;
}

/**
 * Whether the gap between two ticks deviates enough from the expected interval
 * to indicate a clock jump (NTP correction, DST, VM pause).
 *
 * @param {string|null} lastTickAt - ISO timestamp of the previous tick
 * @param {number} nowMs           - Current tick start (epoch ms)
 * @param {number} expectedMs      - Configured check interval
 * @param {number} [thresholdMs=90000]
 * @returns {null|{expectedIntervalMs:number, actualIntervalMs:number, deviationMs:number}}
 */
function detectClockJump(lastTickAt, nowMs, expectedMs, thresholdMs = 90_000) {
  if (!lastTickAt) return null;
  const actual = nowMs - new Date(lastTickAt).getTime();
  const deviation = Math.abs(actual - expectedMs);
  if (deviation <= thresholdMs) return null;
  return { expectedIntervalMs: expectedMs, actualIntervalMs: actual, deviationMs: deviation };
}

module.exports = {
  DEFAULT_BACKOFF,
  computeNextRun,
  computeBackoff,
  buildIdempotencyKey,
  detectClockJump,
  lastDayOfMonthUtc,
};
