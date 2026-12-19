'use strict';

/**
 * Shutdown drain helper for the recurring scheduler (#2203).
 *
 * RESPONSIBILITY: Wait for in-flight executions to finish, bounded by a deadline
 * OWNER: Backend Team
 * DEPENDENCIES: timerRegistry
 *
 * The poll timer goes through timerRegistry (not a raw setInterval) so a
 * shutdown-time timerRegistry.clearAll() can never leave it running.
 */

const timerRegistry = require('../../utils/timerRegistry');

/**
 * Resolve once `inFlight` is empty or `timeoutMs` has elapsed.
 *
 * @param {Set|{size:number}} inFlight - Collection of in-progress items
 * @param {number} timeoutMs           - Maximum wait
 * @param {Object} [options]
 * @param {number} [options.pollMs=100]
 * @param {Function} [options.now=Date.now]
 * @param {Object} [options.timers=timerRegistry]
 * @returns {Promise<{timedOut: boolean, remaining: number}>}
 */
function waitForDrain(inFlight, timeoutMs, options = {}) {
  const { pollMs = 100, now = Date.now, timers = timerRegistry } = options;
  const deadline = now() + timeoutMs;

  if (inFlight.size === 0) return Promise.resolve({ timedOut: false, remaining: 0 });

  return new Promise((resolve) => {
    const handle = timers.createInterval(() => {
      const drained = inFlight.size === 0;
      if (drained || now() >= deadline) {
        handle.clear();
        resolve({ timedOut: !drained, remaining: inFlight.size });
      }
    }, pollMs, 'recurring-scheduler-drain');
  });
}

module.exports = { waitForDrain };
