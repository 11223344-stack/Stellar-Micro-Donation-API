'use strict';
const { bestEffort } = require('../utils/bestEffort');

/**
 * HorizonPool — round-robin pool of Horizon.Server instances for StellarService.
 *
 * Provides fault isolation: if one instance fails it is removed from rotation
 * for a configurable cooldown period, then re-admitted after a lightweight health check.
 * 
 * Supports automatic failover to fallback endpoints when the primary becomes unhealthy.
 */

const StellarSdk = require('./stellar/sdk.js');
const log = require('../utils/log');
const {
  horizonPoolAcquireDuration,
  recordHorizonPoolStatus,
  recordHorizonPoolCooldownEvent,
  recordHorizonPoolRecoveryEvent,
} = require('../utils/metrics');

const DEFAULT_POOL_SIZE = 3;
const MAX_POOL_SIZE = 10;
const DEFAULT_COOLDOWN_MS = 30_000;
const DEFAULT_FAILOVER_THRESHOLD = 3;
const DEFAULT_RETRY_AFTER_SECONDS = 30;

/**
 * Endpoint classes used to decide how a Horizon failure is surfaced.
 *  - read:    balance / sync / query paths
 *  - submit:  transaction submission paths (may be queued)
 *  - verify:  transaction verification paths
 */
const ENDPOINT_CLASSES = Object.freeze({
  READ: 'read',
  SUBMIT: 'submit',
  VERIFY: 'verify',
});

/**
 * Classify a Horizon error into a stable failure kind.
 * @param {Error & {response?: {status?: number}, status?: number}} err
 * @returns {'timeout'|'rate_limited'|'unavailable'|'unknown'}
 */
function classifyHorizonError(err) {
  if (!err) return 'unknown';
  const status = err.status || (err.response && err.response.status);
  const code = err.code || err.name || '';
  const message = String(err.message || '');

  if (
    code === 'ETIMEDOUT' ||
    code === 'ECONNABORTED' ||
    /timeout|timed out/i.test(message)
  ) {
    return 'timeout';
  }
  if (status === 429 || /rate.?limit/i.test(message)) {
    return 'rate_limited';
  }
  if (status >= 500 && status <= 599) {
    return 'unavailable';
  }
  return 'unknown';
}

/**
 * Build a 503 error carrying a Retry-After header value.
 * @param {string} message
 * @param {number} retryAfterSeconds
 * @returns {Error & {status: number, retryAfter: number, headers: Object}}
 */
function buildServiceUnavailableError(message, retryAfterSeconds) {
  const retryAfter = Math.max(1, parseInt(retryAfterSeconds, 10) || DEFAULT_RETRY_AFTER_SECONDS);
  const err = new Error(message);
  err.status = 503;
  err.retryAfter = retryAfter;
  err.headers = { 'Retry-After': String(retryAfter) };
  return err;
}

class HorizonPool {
  /**
   * @param {string} horizonUrl - Primary Horizon server base URL
   * @param {Object} [opts]
   * @param {number} [opts.size=3]        - Pool size (capped at 10)
   * @param {number} [opts.cooldownMs=30000] - Unhealthy member cooldown in ms
   * @param {Function} [opts.createHttpClient] - Factory for the HTTP client passed to each Server
   * @param {string[]} [opts.fallbackUrls=[]] - Fallback Horizon URLs for automatic failover
   * @param {number} [opts.failoverThreshold=3] - Consecutive failures before failover
   * @param {number} [opts.recoveryCooldownMs=60000] - Cooldown before switching back to primary
   */
  constructor(horizonUrl, opts = {}) {
    this.primaryUrl = horizonUrl;
    this.fallbackUrls = opts.fallbackUrls || [];
    this.allEndpoints = [this.primaryUrl, ...this.fallbackUrls];
    this.activeEndpointIndex = 0;
    this.failoverThreshold = parseInt(opts.failoverThreshold || DEFAULT_FAILOVER_THRESHOLD, 10);
    this.recoveryCooldownMs = parseInt(opts.recoveryCooldownMs || 60000, 10);
    
    this.size = Math.min(
      Math.max(1, parseInt(opts.size || DEFAULT_POOL_SIZE, 10)),
      MAX_POOL_SIZE
    );
    this.cooldownMs = parseInt(opts.cooldownMs || DEFAULT_COOLDOWN_MS, 10);
    this._createHttpClient = opts.createHttpClient || (() => undefined);
    this.retryAfterSeconds = parseInt(opts.retryAfterSeconds || DEFAULT_RETRY_AFTER_SECONDS, 10);
    this._circuitBreaker = opts.circuitBreaker || null;
    this._queuedDonationHandler = opts.queuedDonationHandler || null;

    // Pool state
    this._members = [];       // { server, healthy, unhealthyAt, url }
    this._index = 0;          // round-robin cursor
    
    // Failover tracking per endpoint
    this._endpointHealth = this.allEndpoints.map(url => ({
      url,
      consecutiveFailures: 0,
      lastFailureAt: null,
      lastSuccessAt: null,
      isPrimary: url === this.primaryUrl,
    }));

    this._init();
    recordHorizonPoolStatus(this.getStatus());
  }

  _init() {
    const activeUrl = this.allEndpoints[this.activeEndpointIndex];
    for (let i = 0; i < this.size; i++) {
      this._members.push({
        server: new StellarSdk.Horizon.Server(activeUrl, {
          httpClient: this._createHttpClient(),
        }),
        healthy: true,
        unhealthyAt: null,
        url: activeUrl,
      });
    }
  }

  /**
   * Return the next healthy server instance using round-robin.
   * If all members are unhealthy, attempt to recover any that have cooled down,
   * then return the first recoverable one; as a last resort return any member.
   *
   * @returns {import('@stellar/stellar-sdk').Horizon.Server}
   */
  getServer() {
    const endTimer = horizonPoolAcquireDuration.startTimer();
    try {
      this._tryRecover();
      this._checkFailover();

      const healthyMembers = this._members.filter(m => m.healthy);
      if (healthyMembers.length === 0) {
        // All unhealthy — return first member as emergency fallback
        if (this._members.length === 0) {
          throw new Error('HorizonPool has no available members');
        }
        return this._members[0].server;
      }

      // Round-robin over healthy members
      this._index = (this._index + 1) % healthyMembers.length;
      return healthyMembers[this._index % healthyMembers.length].server;
    } finally {
      endTimer();
    }
  }

  /**
   * Acquire a server for a single operation. Unlike getServer(), this never
   * silently returns an unhealthy member: if no healthy member is available it
   * throws so callers can abort before performing any local state writes.
   *
   * The returned server is only a handle; no local state is mutated here beyond
   * pool bookkeeping (round-robin cursor / cooldown recovery).
   *
   * @returns {import('stellar-sdk').Horizon.Server}
   * @throws {Error} when no healthy pool member is available
   */
  acquire() {
    const endTimer = horizonPoolAcquireDuration.startTimer();
    try {
      this._tryRecover();
      this._checkFailover();

      const healthyMembers = this._members.filter(m => m.healthy);
      if (healthyMembers.length === 0) {
        throw new Error('HorizonPool has no healthy members available');
      }

      this._index = (this._index + 1) % healthyMembers.length;
      return healthyMembers[this._index % healthyMembers.length].server;
    } finally {
      endTimer();
    }
  }

  /**
   * Mark the given server as unhealthy (remove from rotation for cooldownMs).
   * Also tracks consecutive failures for failover logic.
   * @param {import('@stellar/stellar-sdk').Horizon.Server} server
   */
  markUnhealthy(server) {
    const member = this._members.find(m => m.server === server);
    if (!member) return;

    // Track endpoint failures for failover even if the member was already
    // unhealthy, so repeated failures on the same endpoint are counted.
    const endpoint = this._endpointHealth[this.activeEndpointIndex];
    endpoint.consecutiveFailures += 1;
    endpoint.lastFailureAt = Date.now();

    if (member.healthy) {
      member.healthy = false;
      member.unhealthyAt = Date.now();

      recordHorizonPoolCooldownEvent();
      recordHorizonPoolStatus(this.getStatus());
      log.warn('HORIZON_POOL', 'Pool member marked unhealthy', {
        url: member.url,
        consecutiveFailures: endpoint.consecutiveFailures,
        healthy: this.healthyCount,
        total: this.size,
      });
    }
  }

  /**
   * Re-admit members whose cooldown has elapsed, after a lightweight health check.
   * @private
   */
  _tryRecover() {
    const now = Date.now();
    for (const member of this._members) {
      if (!member.healthy && member.unhealthyAt !== null &&
          now - member.unhealthyAt >= this.cooldownMs) {
        // Re-admit optimistically; demote again if the health check fails.
        // The health check is fire-and-forget and must not throw into callers.
        member.healthy = true;
        member.unhealthyAt = null;

        // Reset consecutive failures on successful recovery
        const endpoint = this._endpointHealth[this.activeEndpointIndex];
        endpoint.consecutiveFailures = 0;
        endpoint.lastSuccessAt = now;

        recordHorizonPoolRecoveryEvent();
        recordHorizonPoolStatus(this.getStatus());
        log.info('HORIZON_POOL', 'Pool member re-admitted after cooldown', {
          url: member.url,
        });

        this._healthCheck(member).catch(bestEffort('src/services/HorizonPool.js:197'));
      }
    }
  }

  /**
   * Check if failover is needed based on consecutive failures.
   * Switches to the next available fallback endpoint if threshold is exceeded.
   * @private
   */
  _checkFailover() {
    if (this.fallbackUrls.length === 0) return;

    const currentEndpoint = this._endpointHealth[this.activeEndpointIndex];
    
    // Check if we should failover to a fallback
    if (currentEndpoint.consecutiveFailures >= this.failoverThreshold) {
      // Find next healthy endpoint
      for (let i = 1; i < this.allEndpoints.length; i++) {
        const nextIndex = (this.activeEndpointIndex + i) % this.allEndpoints.length;
        const nextEndpoint = this._endpointHealth[nextIndex];
        
        // Skip if this endpoint also has recent failures
        if (nextEndpoint.consecutiveFailures > 0 && 
            nextEndpoint.lastFailureAt && 
            Date.now() - nextEndpoint.lastFailureAt < this.cooldownMs) {
          continue;
        }
        
        this._switchToEndpoint(nextIndex);
        return;
      }
    }
    
    // Check if we should recover back to primary
    if (!currentEndpoint.isPrimary) {
      const primaryEndpoint = this._endpointHealth[0];
      const timeSinceLastFailure = primaryEndpoint.lastFailureAt 
        ? Date.now() - primaryEndpoint.lastFailureAt 
        : Infinity;
      
      if (primaryEndpoint.consecutiveFailures === 0 && 
          timeSinceLastFailure >= this.recoveryCooldownMs) {
        this._switchToEndpoint(0);
      }
    }
  }

  /**
   * Switch the pool to use a different endpoint URL.
   * Recreates all pool members with the new URL.
   * @private
   * @param {number} endpointIndex
   */
  _switchToEndpoint(endpointIndex) {
    const previousUrl = this.allEndpoints[this.activeEndpointIndex];
    const newUrl = this.allEndpoints[endpointIndex];
    
    if (previousUrl === newUrl) return;
    
    this.activeEndpointIndex = endpointIndex;
    const isPrimary = this._endpointHealth[endpointIndex].isPrimary;
    
    log.warn('HORIZON_POOL', `${isPrimary ? 'Recovering to primary' : 'Failing over to fallback'} endpoint`, {
      from: previousUrl,
      to: newUrl,
      isPrimary,
    });
    
    // Recreate pool members with new URL
    this._members = [];
    for (let i = 0; i < this.size; i++) {
      this._members.push({
        server: new StellarSdk.Horizon.Server(newUrl, {
          httpClient: this._createHttpClient(),
        }),
        healthy: true,
        unhealthyAt: null,
        url: newUrl,
      });
    }
    
    this._index = 0;
    recordHorizonPoolStatus(this.getStatus());
  }

  /**
   * Lightweight health check — hits the root endpoint (GET /).
   * @private
   * @param {{ server: import('@stellar/stellar-sdk').Horizon.Server }} member
   */
  async _healthCheck(member) {
    try {
      await member.server.fetchTimebounds(10);
      return true;
    } catch {
      this.markUnhealthy(member.server);
      return false;
    }
  }

  /**
   * Centralised Horizon error mapping.
   *
   * Translates timeout / 429 / 5xx failures from Horizon into a consistent
   * outcome per endpoint class:
   *  - read:    throws a 503 error with a Retry-After header
   *  - verify:  throws a 503 error with a Retry-After header
   *  - submit:  queues the donation (when a queuedDonationHandler is wired)
   *             and returns { queued: true, ... }; otherwise throws 503.
   *
   * @param {Error} err - error thrown by Horizon
   * @param {Object} ctx
   * @param {'read'|'submit'|'verify'} [ctx.endpointClass='read']
   * @param {Object} [ctx.donation] - donation payload for submit queueing
   * @param {import('@stellar/stellar-sdk').Horizon.Server} [ctx.server] - server to mark unhealthy
   * @returns {{ queued: boolean, kind: string, retryAfter?: number, id?: string }}
   * @throws {Error} 503 error with Retry-After for non-queueable failures
   */
  handleHorizonError(err, ctx = {}) {
    const endpointClass = ctx.endpointClass || ENDPOINT_CLASSES.READ;
    const kind = classifyHorizonError(err);

    if (ctx.server) {
      this.markUnhealthy(ctx.server);
    }

    if (kind === 'unknown') {
      throw err;
    }

    const retryAfter = this.retryAfterSeconds;

    if (endpointClass === ENDPOINT_CLASSES.SUBMIT && this._queuedDonationHandler) {
      const queued = this._queuedDonationHandler.enqueue(ctx.donation || {}, {
        reason: kind,
        retryAfter,
      });
      log.warn('HORIZON_POOL', 'Horizon submit failure — donation queued', {
        kind,
        retryAfter,
        id: queued && queued.id,
      });
      return { queued: true, kind, retryAfter, id: queued && queued.id };
    }

    const message =
      kind === 'rate_limited'
        ? 'Horizon is rate limiting requests; retry later'
        : kind === 'timeout'
          ? 'Horizon request timed out; retry later'
          : 'Horizon is unavailable; retry later';

    log.warn('HORIZON_POOL', 'Horizon failure mapped to 503', {
      kind,
      endpointClass,
      retryAfter,
    });

    throw buildServiceUnavailableError(message, retryAfter);
  }

  get healthyCount() {
    return this._members.filter(m => m.healthy).length;
  }

  get unhealthyCount() {
    return this._members.filter(m => !m.healthy).length;
  }

  /**
   * Pool status shape for health endpoint.
   * @returns {{ size: number, healthy: number, unhealthy: number, activeEndpoint: string, endpoints: Array }}
   */
  getStatus() {
    const breakerState = this._circuitBreaker
      ? (typeof this._circuitBreaker.getState === 'function'
          ? this._circuitBreaker.getState()
          : this._circuitBreaker.state || null)
      : null;

    return {
      size: this.size,
      healthy: this.healthyCount,
      unhealthy: this.unhealthyCount,
      activeEndpoint: this.allEndpoints[this.activeEndpointIndex],
      circuitBreaker: breakerState,
      endpoints: this._endpointHealth.map(e => ({
        url: e.url,
        isPrimary: e.isPrimary,
        consecutiveFailures: e.consecutiveFailures,
        lastFailureAt: e.lastFailureAt ? new Date(e.lastFailureAt).toISOString() : null,
        lastSuccessAt: e.lastSuccessAt ? new Date(e.lastSuccessAt).toISOString() : null,
      })),
    };
  }
}

HorizonPool.ENDPOINT_CLASSES = ENDPOINT_CLASSES;
HorizonPool.classifyHorizonError = classifyHorizonError;
HorizonPool.buildServiceUnavailableError = buildServiceUnavailableError;

module.exports = HorizonPool;
