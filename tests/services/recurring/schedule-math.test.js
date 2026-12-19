'use strict';
/**
 * Unit tests: services/recurring/scheduleMath (#2203)
 * Pure functions — no mocks, no timers, no I/O.
 */

const {
  computeNextRun,
  computeBackoff,
  buildIdempotencyKey,
  detectClockJump,
  lastDayOfMonthUtc,
  DEFAULT_BACKOFF,
} = require('../../../src/services/recurring/scheduleMath');

describe('computeNextRun', () => {
  const base = new Date('2026-01-31T10:15:30.123Z');

  it.each([
    ['daily', '2026-02-01T10:15:30.123Z'],
    ['weekly', '2026-02-07T10:15:30.123Z'],
    ['biweekly', '2026-02-14T10:15:30.123Z'],
  ])('adds the fixed interval for %s', (frequency, expected) => {
    expect(computeNextRun(base, frequency).toISOString()).toBe(expected);
  });

  it('clamps monthly schedules to the last day of a shorter month', () => {
    expect(computeNextRun(base, 'monthly').toISOString()).toBe('2026-02-28T10:15:30.123Z');
  });

  it('rolls monthly schedules over the year end', () => {
    const dec = new Date('2026-12-15T00:00:00.000Z');
    expect(computeNextRun(dec, 'monthly').toISOString()).toBe('2027-01-15T00:00:00.000Z');
  });

  it('advances quarterly schedules three months with clamping and year rollover', () => {
    const nov = new Date('2026-11-30T00:00:00.000Z');
    expect(computeNextRun(nov, 'quarterly').toISOString()).toBe('2027-02-28T00:00:00.000Z');
  });

  it('is case-insensitive', () => {
    expect(computeNextRun(base, 'DAILY').toISOString()).toBe('2026-02-01T10:15:30.123Z');
  });

  it('adds customIntervalDays for custom schedules', () => {
    expect(computeNextRun(base, 'custom', 10).toISOString()).toBe('2026-02-10T10:15:30.123Z');
  });

  it.each([undefined, 0, 366, 'abc'])('rejects customIntervalDays=%p', (days) => {
    expect(() => computeNextRun(base, 'custom', days)).toThrow(/customIntervalDays/);
  });

  it('rejects unknown frequencies', () => {
    expect(() => computeNextRun(base, 'hourly')).toThrow('Invalid frequency: hourly');
  });

  it('does not mutate the input date', () => {
    const input = new Date(base);
    computeNextRun(input, 'weekly');
    expect(input.toISOString()).toBe(base.toISOString());
  });
});

describe('lastDayOfMonthUtc', () => {
  it('handles leap years', () => {
    expect(lastDayOfMonthUtc(2028, 1)).toBe(29);
    expect(lastDayOfMonthUtc(2026, 1)).toBe(28);
  });
});

describe('computeBackoff', () => {
  const noJitter = () => 0.5; // maps to zero jitter

  it('grows exponentially from the initial delay', () => {
    expect(computeBackoff(1, {}, noJitter)).toBe(DEFAULT_BACKOFF.initialBackoffMs);
    expect(computeBackoff(2, {}, noJitter)).toBe(2000);
    expect(computeBackoff(3, {}, noJitter)).toBe(4000);
  });

  it('caps at maxBackoffMs', () => {
    expect(computeBackoff(20, {}, noJitter)).toBe(DEFAULT_BACKOFF.maxBackoffMs);
  });

  it('applies at most ±10% jitter by default', () => {
    expect(computeBackoff(2, {}, () => 0)).toBe(1800);
    expect(computeBackoff(2, {}, () => 0.999999)).toBe(2199);
  });

  it('honours custom options', () => {
    expect(computeBackoff(3, { initialBackoffMs: 100, backoffMultiplier: 3, maxBackoffMs: 10_000, jitterRatio: 0 }, Math.random)).toBe(900);
  });
});

describe('buildIdempotencyKey', () => {
  it('keys on the scheduled date so retries within a cycle share a key', () => {
    const schedule = { id: 7, nextExecutionDate: '2026-03-04T23:59:00.000Z' };
    expect(buildIdempotencyKey(schedule, new Date('2026-03-05T01:00:00Z'))).toBe('recurring-7-2026-03-04');
  });

  it('falls back to the current date', () => {
    expect(buildIdempotencyKey({ id: 7 }, new Date('2026-03-05T01:00:00Z'))).toBe('recurring-7-2026-03-05');
  });
});

describe('detectClockJump', () => {
  const last = '2026-01-01T00:00:00.000Z';
  const lastMs = Date.parse(last);

  it('returns null on the first tick', () => {
    expect(detectClockJump(null, lastMs, 60_000)).toBeNull();
  });

  it('returns null within the threshold', () => {
    expect(detectClockJump(last, lastMs + 60_000 + 90_000, 60_000)).toBeNull();
  });

  it('reports deviations beyond the threshold', () => {
    expect(detectClockJump(last, lastMs + 300_000, 60_000)).toEqual({
      expectedIntervalMs: 60_000,
      actualIntervalMs: 300_000,
      deviationMs: 240_000,
    });
  });
});
