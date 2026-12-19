'use strict';

const Cache = require('../utils/cache');
const log = require('../utils/log');
const { getPubSubAdapter } = require('./PubSubAdapter');

const CHANNEL = 'apikey.revoked';

function createApiKeyCache({ maxSize, ttlMs, adapter = getPubSubAdapter(), metric }) {
  const entries = Cache.createBounded({ maxSize, ttlMs, metric });
  let revision = 0;
  function invalidate(keyHash) {
    revision += 1;
    if (keyHash === null) entries.clear();
    else entries.delete(keyHash);
  }
  adapter.subscribe(CHANNEL, (message) => {
    if (message && (message.keyHash === null || /^[a-f0-9]{64}$/.test(message.keyHash))) {
      invalidate(message.keyHash);
    }
  });
  return {
    entries,
    ttlMs,
    get revision() { return revision; },
    invalidate,
    publishInvalidation(keyHash) {
      invalidate(keyHash);
      // The short TTL still applies if a subscriber is disconnected.
      Promise.resolve().then(() => adapter.publish(CHANNEL, { keyHash })).catch((error) => {
        log.warn('API_KEY_CACHE', 'Could not publish API key invalidation', { error: error.message });
      });
    },
  };
}

module.exports = { createApiKeyCache };
