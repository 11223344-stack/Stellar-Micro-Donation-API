'use strict';

/**
 * Per-API-key rate limiting.
 *
 * Counts through the shared store in src/services/rateLimitStores (#1777), so
 * limits are shared across instances when RATE_LIMIT_STORE=redis.
 * Header helpers live in ./rateLimitHeaders (no import back from there).
 */

const { getRateLimitStore } = require('../services/rateLimitStores');
const { buildRateLimitHeaders, calculateRetryAfter } = require('./rateLimitHeaders');

const DEFAULT_RATE_LIMIT = 100;
const DEFAULT_WINDOW_SECONDS = 60;
const KEY_PREFIX = 'rl:apikey:';

let _storeOverride = null;
function getStore() {
  return _storeOverride || getRateLimitStore();
}

/**
 * Applies the per-key limit and then calls next() (or responds 429).
 *
 * Synchronous when the configured store is synchronous (the default in-memory
 * store), so the request continues without extra microtask hops. An async store
 * (Redis) is awaited; a store failure is forwarded to next(err).
 */
const perKeyRateLimit = (req, res, next) => {
  const keyInfo = req.apiKey;
  if (!keyInfo || keyInfo.isLegacy || !keyInfo.id) return next();

  const limit = keyInfo.rateLimitPerMinute || keyInfo.rateLimit || DEFAULT_RATE_LIMIT;
  const windowSeconds = keyInfo.rateLimitWindowSeconds || DEFAULT_WINDOW_SECONDS;

  const outcome = getStore().incrementAndCheck(KEY_PREFIX + keyInfo.id, limit, windowSeconds);
  if (outcome && typeof outcome.then === 'function') {
    return outcome.then((result) => enforceKeyLimit(result, limit, res, next), next);
  }
  return enforceKeyLimit(outcome, limit, res, next);
};

function enforceKeyLimit(result, limit, res, next) {
  // result.resetAt is epoch ms; buildRateLimitHeaders converts it to seconds
  res.set(buildRateLimitHeaders(limit, result.remaining, result.resetAt));

  if (!result.allowed) {
    const retryAfter = calculateRetryAfter(result.resetAt);
    res.set('Retry-After', retryAfter);
    return res.status(429).json({
      success: false,
      error: { code: 'RATE_LIMIT_EXCEEDED', message: 'Rate limit exceeded.', retryAfter: Number(retryAfter) },
    });
  }

  return next();
}

/** Return the legacy-key quota result, awaiting Redis when the shared store is asynchronous. */
function checkRateLimit(key, limit = DEFAULT_RATE_LIMIT, windowSeconds = DEFAULT_WINDOW_SECONDS) {
  const result = getStore().incrementAndCheck(KEY_PREFIX + key, limit, windowSeconds);
  const withLimit = ({ allowed, remaining, resetAt }) => ({ allowed, limit, remaining, resetAt });
  return result && typeof result.then === 'function' ? result.then(withLimit) : withLimit(result);
}

/** Clear in-memory counters (tests). No-op for shared stores. */
function clearStore() {
  const s = getStore();
  if (typeof s.clear === 'function') s.clear();
}

/** Override the store (tests). Pass null to go back to the shared store. */
function _setStore(store) { _storeOverride = store; }

module.exports = perKeyRateLimit;
module.exports.buildRateLimitHeaders = buildRateLimitHeaders;
module.exports.checkRateLimit = checkRateLimit;
module.exports.clearStore = clearStore;
module.exports._setStore = _setStore;
module.exports.DEFAULT_RATE_LIMIT = DEFAULT_RATE_LIMIT;
module.exports.DEFAULT_WINDOW_SECONDS = DEFAULT_WINDOW_SECONDS;
