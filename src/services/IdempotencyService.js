/**
 * Idempotency Service - Request Deduplication Layer
 * 
 * RESPONSIBILITY: Ensures donation requests are processed exactly once
 * OWNER: Backend Team
 * DEPENDENCIES: Database, crypto
 * 
 * Prevents duplicate transaction execution using idempotency keys and request hashing.
 * Stores cached responses for duplicate requests with automatic TTL-based cleanup.
 */

const crypto = require('crypto');
const Database = require('../utils/database');
const MemoEncryptionService = require('./MemoEncryptionService');

// Fields that must never be persisted in plaintext in the idempotency cache.
const SENSITIVE_FIELDS = new Set([
  'memo',
  'memoText',
  'encryptedMemo',
  'donorName',
  'donorEmail',
  'donorPhone',
  'donorAddress',
  'name',
  'email',
  'phone',
  'address',
  'street',
  'city',
  'state',
  'zip',
  'postalCode',
  'transaction',
  'transactionDetails',
  'transactionHash',
  'rawTransaction',
  'xdr',
  'envelopeXdr',
  'resultXdr'
]);

class IdempotencyService {
  constructor() {
    this.DEFAULT_TTL = 24 * 60 * 60 * 1000; // 24 hours in milliseconds
  }

  /**
   * Minimise a response before persisting it: strip sensitive fields
   * (memos, donor PII, raw transaction details) and keep only what is
   * needed to replay the response (status, resource id, minimal body).
   * @param {*} response - Response object to cache
   * @returns {Object} Minimised response
   */
  minimiseResponse(response) {
    if (response === null || typeof response !== 'object') {
      return { body: response };
    }

    const minimise = (value) => {
      if (Array.isArray(value)) {
        return value.map(minimise);
      }
      if (value && typeof value === 'object') {
        const out = {};
        for (const [key, val] of Object.entries(value)) {
          if (SENSITIVE_FIELDS.has(key)) {
            // Replace sensitive values with a non-reversible reference marker
            out[key] = '[redacted]';
          } else {
            out[key] = minimise(val);
          }
        }
        return out;
      }
      return value;
    };

    const minimised = minimise(response);

    // Ensure status and resource id are retained for replay
    const result = { ...minimised };
    if (result.status === undefined && response.status !== undefined) {
      result.status = response.status;
    }
    if (result.id === undefined && response.id !== undefined) {
      result.id = response.id;
    }
    return result;
  }

  /**
   * Encrypt a minimised response for storage.
   * @param {Object} response
   * @returns {string} Encrypted payload string
   */
  encryptResponse(response) {
    const minimised = this.minimiseResponse(response);
    const json = JSON.stringify(minimised);
    return MemoEncryptionService.encryptSensitivePayload(json);
  }

  /**
   * Decrypt a stored response, falling back to legacy plaintext JSON rows.
   * @param {string} stored
   * @returns {Object} Parsed response
   */
  decryptResponse(stored) {
    if (stored === null || stored === undefined || stored === '') {
      return {};
    }
    try {
      const decrypted = MemoEncryptionService.decryptSensitivePayload(stored);
      return JSON.parse(decrypted);
    } catch (err) {
      // Legacy plaintext row (or already-decrypted JSON)
      try {
        return JSON.parse(stored);
      } catch (parseErr) {
        return {};
      }
    }
  }

  /**
   * Generate hash from request data for duplicate detection
   * @param {Object} requestData - Request body data
   * @returns {string} SHA-256 hash of request
   */
  generateRequestHash(requestData) {
    const normalized = JSON.stringify(requestData, Object.keys(requestData).sort());
    return crypto.createHash('sha256').update(normalized).digest('hex');
  }

  /**
   * Atomically reserve an idempotency slot for the first request with this key.
   * Uses INSERT OR IGNORE so exactly one concurrent request wins the slot;
   * others must poll/retry or return 409.
   *
   * @param {string} idempotencyKey
   * @param {string} requestHash
   * @param {number|null} apiKeyId
   * @returns {Promise<boolean>} true when this call won the reservation
   */
  async reserve(idempotencyKey, requestHash, apiKeyId = null) {
    const expiresAt = new Date(Date.now() + this.DEFAULT_TTL).toISOString();
    const result = await Database.run(
      `INSERT OR IGNORE INTO idempotency_keys
       (apiKeyId, idempotencyKey, requestHash, response, status, createdAt, expiresAt)
       VALUES (?, ?, ?, '', 'pending', CURRENT_TIMESTAMP, ?)`,
      [apiKeyId, idempotencyKey, requestHash, expiresAt]
    );
    return (result.changes || 0) === 1;
  }

  /**
   * Check whether a key is currently in-flight (status = pending).
   * @param {string} idempotencyKey
   * @param {number|null} apiKeyId
   * @returns {Promise<boolean>}
   */
  async isPending(idempotencyKey, apiKeyId = null) {
    let query = `SELECT 1 FROM idempotency_keys
                 WHERE idempotencyKey = ? AND status = 'pending'
                 AND datetime(expiresAt) > datetime('now')`;
    const params = [idempotencyKey];
    if (apiKeyId !== null) {
      query += ' AND apiKeyId = ?';
      params.push(apiKeyId);
    } else {
      query += ' AND apiKeyId IS NULL';
    }
    const row = await Database.get(query, params);
    return !!row;
  }

  /**
   * Mark a reserved slot as completed and store the response.
   * @param {string} idempotencyKey
   * @param {Object} response
   * @param {number|null} apiKeyId
   * @param {number|null} userId
   * @returns {Promise<void>}
   */
  async complete(idempotencyKey, response, apiKeyId = null, userId = null) {
    const encrypted = this.encryptResponse(response);
    await Database.run(
      `UPDATE idempotency_keys
       SET response = ?, status = 'completed', userId = ?
       WHERE idempotencyKey = ?
         AND (apiKeyId = ? OR (apiKeyId IS NULL AND ? IS NULL))`,
      [encrypted, userId, idempotencyKey, apiKeyId, apiKeyId]
    );
  }

  /**
   * Store idempotency record (Issue #891: scoped by apiKeyId).
   * Prefer reserve() + complete() for atomic in-flight protection;
   * this method is kept for backward compatibility with handlers that
   * store the response after the operation.
   * @param {string} idempotencyKey - Client-provided unique key
   * @param {string} requestHash - Hash of request data
   * @param {Object} response - Response to cache
   * @param {number} userId - User ID making the request
   * @param {number} apiKeyId - API key ID (for scoping, Issue #891)
   * @returns {Promise<void>}
   */
  async store(idempotencyKey, requestHash, response, userId = null, apiKeyId = null) {
    const expiresAt = new Date(Date.now() + this.DEFAULT_TTL).toISOString();
    const encrypted = this.encryptResponse(response);

    await Database.run(
      `INSERT OR REPLACE INTO idempotency_keys
       (apiKeyId, idempotencyKey, requestHash, response, status, userId, createdAt, expiresAt)
       VALUES (?, ?, ?, ?, 'completed', ?, CURRENT_TIMESTAMP, ?)`,
      [apiKeyId, idempotencyKey, requestHash, encrypted, userId, expiresAt]
    );
  }

  /**
   * Check if idempotency key exists and return cached response (Issue #891: scoped by apiKeyId)
   * @param {string} idempotencyKey - Client-provided unique key
   * @param {number} apiKeyId - API key ID (for scoping, Issue #891)
   * @returns {Promise<Object|null>} Cached response or null if not found
   */
  async get(idempotencyKey, apiKeyId = null) {
    let query = `SELECT * FROM idempotency_keys
       WHERE idempotencyKey = ?
       AND status = 'completed'
       AND datetime(expiresAt) > datetime('now')`;
    const params = [idempotencyKey];

    // Issue #891: Scope by apiKeyId if provided
    if (apiKeyId !== null) {
      query += ' AND apiKeyId = ?';
      params.push(apiKeyId);
    } else {
      query += ' AND apiKeyId IS NULL';
    }

    const record = await Database.get(query, params);

    if (!record) {
      return null;
    }

    return {
      response: this.decryptResponse(record.response),
      requestHash: record.requestHash,
      createdAt: record.createdAt,
      isIdempotent: true
    };
  }

  /**
   * Check if request hash matches stored hash (detect duplicate with different key)
   * Issue #891: Scoped by apiKeyId to prevent cross-tenant collisions
   * @param {string} requestHash - Hash of current request
   * @param {string} excludeKey - Idempotency key to exclude from search
   * @param {number} apiKeyId - API key ID (for scoping, Issue #891)
   * @returns {Promise<Object|null>} Matching record or null
   */
  async findByHash(requestHash, excludeKey = null, apiKeyId = null) {
    let query = `SELECT * FROM idempotency_keys
                 WHERE requestHash = ?
                 AND status = 'completed'
                 AND datetime(expiresAt) > datetime('now')`;
    const params = [requestHash];

    // Issue #891: Scope by apiKeyId
    if (apiKeyId !== null) {
      query += ' AND apiKeyId = ?';
      params.push(apiKeyId);
    } else {
      query += ' AND apiKeyId IS NULL';
    }

    if (excludeKey) {
      query += ' AND idempotencyKey != ?';
      params.push(excludeKey);
    }

    const record = await Database.get(query, params);

    if (!record) {
      return null;
    }

    return {
      idempotencyKey: record.idempotencyKey,
      response: this.decryptResponse(record.response),
      createdAt: record.createdAt,
      isDuplicate: true
    };
  }

  /**
   * Validate idempotency key format
   * @param {string} key - Idempotency key to validate
   * @returns {Object} Validation result
   */
  validateKey(key) {
    if (!key || typeof key !== 'string') {
      return {
        valid: false,
        error: 'Idempotency key must be a non-empty string'
      };
    }

    if (key.length < 16) {
      return {
        valid: false,
        error: 'Idempotency key must be at least 16 characters long'
      };
    }

    if (key.length > 255) {
      return {
        valid: false,
        error: 'Idempotency key must not exceed 255 characters'
      };
    }

    // Only allow alphanumeric characters and hyphens
    const validKeyRegex = /^[a-zA-Z0-9\-_]+$/;
    if (!validKeyRegex.test(key)) {
      return {
        valid: false,
        error: 'Idempotency key must contain only alphanumeric characters and hyphens'
      };
    }

    return { valid: true };
  }

  /**
   * Generate a new idempotency key (for client reference)
   * @returns {string} UUID-based idempotency key
   */
  generateKey() {
    return `idem_${Date.now()}_${crypto.randomBytes(16).toString('hex')}`;
  }

  /**
   * Clean up expired idempotency records
   * Should be run periodically (e.g., daily cron job)
   * @returns {Promise<number>} Number of records deleted
   */
  async cleanupExpired() {
    const result = await Database.run(
      `DELETE FROM idempotency_keys
       WHERE datetime(expiresAt) <= datetime('now')`
    );

    return result.changes || 0;
  }

  /**
   * Ensure the expiry index exists so cleanupExpired() can use it.
   * @returns {Promise<void>}
   */
  async ensureExpiryIndex() {
    await Database.run(
      `CREATE INDEX IF NOT EXISTS idx_idempotency_keys_expiresAt
       ON idempotency_keys (expiresAt)`
    );
  }

  /**
   * Purge any expired rows, including pending reservations that never completed,
   * so no cached response outlives the TTL window.
   * @returns {Promise<number>} Number of records deleted
   */
  async purgeExpired() {
    return this.cleanupExpired();
  }

  /**
   * Get statistics about idempotency usage
   * @returns {Promise<Object>} Statistics
   */
  async getStats() {
    const total = await Database.get(
      'SELECT COUNT(*) as count FROM idempotency_keys'
    );

    const active = await Database.get(
      `SELECT COUNT(*) as count FROM idempotency_keys
       WHERE datetime(expiresAt) > datetime('now')`
    );

    const expired = await Database.get(
      `SELECT COUNT(*) as count FROM idempotency_keys
       WHERE datetime(expiresAt) <= datetime('now')`
    );

    return {
      total: total.count,
      active: active.count,
      expired: expired.count
    };
  }

  /**
   * Delete idempotency record (for testing or manual cleanup)
   * @param {string} idempotencyKey - Key to delete
   * @returns {Promise<boolean>} True if deleted
   */
  async delete(idempotencyKey) {
    const result = await Database.run(
      'DELETE FROM idempotency_keys WHERE idempotencyKey = ?',
      [idempotencyKey]
    );

    return result.changes > 0;
  }
}

module.exports = new IdempotencyService();
