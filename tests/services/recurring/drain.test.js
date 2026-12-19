'use strict';
/**
 * Unit tests: services/recurring/drain (#2203)
 * Verifies the shutdown drain uses the timer registry and honours its deadline.
 */

const { waitForDrain } = require('../../../src/services/recurring/drain');
const { TimerRegistry } = require('../../../src/utils/timerRegistry');

describe('waitForDrain', () => {
  let timers;

  beforeEach(() => {
    jest.useFakeTimers();
    timers = new TimerRegistry();
  });

  afterEach(() => {
    timers.clearAll();
    jest.useRealTimers();
  });

  it('resolves immediately when nothing is in flight', async () => {
    await expect(waitForDrain(new Set(), 1000, { timers })).resolves.toEqual({ timedOut: false, remaining: 0 });
    expect(timers.size).toBe(0);
  });

  it('resolves once the in-flight set empties and clears its timer', async () => {
    const inFlight = new Set([1, 2]);
    const done = waitForDrain(inFlight, 5000, { timers, pollMs: 100 });
    expect(timers.size).toBe(1);

    inFlight.clear();
    jest.advanceTimersByTime(100);

    await expect(done).resolves.toEqual({ timedOut: false, remaining: 0 });
    expect(timers.size).toBe(0);
  });

  it('times out with the remaining count after the deadline', async () => {
    let now = 0;
    const inFlight = new Set([1]);
    const done = waitForDrain(inFlight, 300, { timers, pollMs: 100, now: () => now });

    now = 300;
    jest.advanceTimersByTime(100);

    await expect(done).resolves.toEqual({ timedOut: true, remaining: 1 });
    expect(timers.size).toBe(0);
  });

  it('labels its timer so shutdown diagnostics can identify it', () => {
    waitForDrain(new Set([1]), 1000, { timers });
    expect(timers.clearByLabel('recurring-scheduler-drain')).toBe(1);
  });
});
