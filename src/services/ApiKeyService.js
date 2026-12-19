'use strict';

/**
 * API Key Service - Business Logic Layer (#2205)
 *
 * RESPONSIBILITY: API key lifecycle — create, list, rotate, deprecate, update,
 *   extend, revoke, clean up, bulk-rotate — plus the per-key TOTP, tier and
 *   usage lookups. Owns input rules (scopes, roles, rotation windows, expiry
 *   limits) and writes the audit trail for every mutation.
 * OWNER: Security Team
 * DEPENDENCIES: API keys model, AuditLogService, TOTPService, scope validator
 *
 * Route handlers in src/routes/apiKeys.js only parse the request, call one
 * method here and shape the response. Expected failures (not found, revoked,
 * bad TOTP) are thrown as ApiKeyServiceError, which carries the HTTP status,
 * error code and any response headers the route should send.
 *
 * Every method that writes an audit entry takes an `actor` context:
 *   { userId, requestId, ipAddress }
 * Build it from a request with ApiKeyService.actorFromRequest(req).
 */

const apiKeysModel = require('../models/apiKeys');
const db = require('../utils/database');
const AuditLogService = require('./AuditLogService');
const TOTPService = require('./TOTPService');
const { ValidationError } = require('../utils/errors');
const { validateInteger } = require('../utils/validationHelpers');
const { validateScopes } = require('../utils/scopeValidator');
const { readEnv } = require('../config/env');

/** Default grace period (days) a rotated key stays valid. */
const DEFAULT_ROTATION_GRACE_DAYS = 30;
/** Largest expiry extension accepted in one request. */
const MAX_EXTENSION_DAYS = 365;
/** Default retention for revoked/expired keys before cleanup deletes them. */
const DEFAULT_CLEANUP_RETENTION_DAYS = 90;
/** Default window (hours) old keys stay valid after a bulk rotation. */
const DEFAULT_BULK_DEPRECATION_HOURS = 24;

/** Roles an API key can be created with. */
const API_KEY_ROLES = Object.freeze(['admin', 'user', 'signer', 'metrics', 'guest']);

const NEW_KEY_WARNING = 'Store this key securely. It will not be shown again.';

/**
 * Expected, user-facing failure of an API key operation.
 * Routes turn it into `{ success: false, error: { code, message } }`.
 */
class ApiKeyServiceError extends Error {
  /**
   * @param {string} code - Machine-readable error code
   * @param {string} message - Human-readable message
   * @param {number} status - HTTP status the route should send
   * @param {Object<string,string>} [headers] - Response headers to set
   */
  constructor(code, message, status, headers = {}) {
    super(message);
    this.name = 'ApiKeyServiceError';
    this.code = code;
    this.status = status;
    this.headers = headers;
  }
}

const notFound = (message = 'API key not found') => new ApiKeyServiceError('NOT_FOUND', message, 404);
const invalidTotp = (message) => new ApiKeyServiceError('INVALID_TOTP', message, 401, { 'X-TOTP-Required': 'true' });

/**
 * Build the audit actor context from an Express request.
 * @param {import('express').Request} req
 * @returns {{ userId: *, requestId: *, ipAddress: * }}
 */
function actorFromRequest(req) {
  return {
    userId: req.user && req.user.id,
    requestId: req.id,
    ipAddress: req.ip,
  };
}

/**
 * Write one API-key-management audit entry.
 * @param {Object} actor - { userId, requestId, ipAddress }
 * @param {Object} entry - { action, severity?, resource, details }
 */
async function audit(actor, { action, severity, resource, details }) {
  await AuditLogService.log({
    category: AuditLogService.CATEGORY.API_KEY_MANAGEMENT,
    action,
    severity: severity || AuditLogService.SEVERITY.HIGH,
    result: 'SUCCESS',
    userId: actor.userId,
    requestId: actor.requestId,
    ipAddress: actor.ipAddress,
    resource,
    details,
  });
}

/**
 * Validate a key id from a path parameter.
 * @param {*} id
 * @returns {number}
 * @throws {ValidationError}
 */
function parseKeyId(id) {
  const result = validateInteger(id, { min: 1 });
  if (!result.valid) {
    throw new ValidationError(`Invalid key ID: ${result.error}`);
  }
  return result.value;
}

/**
 * Validate the creation payload and return the normalised scopes.
 * @returns {string[]} Normalised scopes
 * @throws {ValidationError}
 */
function validateCreateInput({ name, role, expiresInDays, scopes }) {
  if (typeof name !== 'string' || name.trim() === '') {
    throw new ValidationError('Name must be a non-empty string');
  }

  if (!API_KEY_ROLES.includes(role)) {
    throw new ValidationError(`Invalid role: must be one of ${API_KEY_ROLES.join(', ')}`);
  }

  if (expiresInDays !== undefined) {
    const expiresValidation = validateInteger(expiresInDays, { min: 1 });
    if (!expiresValidation.valid) {
      throw new ValidationError(`Invalid expiresInDays: ${expiresValidation.error}`);
    }
  }

  const scopeValidation = validateScopes(scopes || []);
  if (!scopeValidation.valid) {
    // 'INVALID_SCOPES' has no i18n entry, so the specific message reaches the client.
    throw new ValidationError(
      `Invalid scopes: ${scopeValidation.errors.join('; ')}`,
      scopeValidation.errors,
      'INVALID_SCOPES'
    );
  }
  return scopeValidation.scopes;
}

/**
 * Create an API key.
 * @param {Object} input - { name, role, expiresInDays, metadata, rateLimit, rateLimitWindowSeconds, allowedIps, scopes }
 * @param {Object} actor
 * @returns {Promise<Object>} Public view of the new key, including the raw key (shown once)
 */
async function createKey(input, actor) {
  const {
    name, role = 'user', expiresInDays, metadata, rateLimit, rateLimitWindowSeconds, allowedIps, scopes,
  } = input;

  const normalisedScopes = validateCreateInput({ name, role, expiresInDays, scopes });
  const trimmedName = name.trim();

  const keyInfo = await apiKeysModel.createApiKey({
    name: trimmedName,
    role,
    expiresInDays,
    createdBy: actor.userId,
    metadata: metadata || {},
    rateLimit: rateLimit || null,
    rateLimitWindowSeconds: rateLimitWindowSeconds || null,
    allowedIps: allowedIps || null,
    scopes: normalisedScopes,
  });

  await audit(actor, {
    action: AuditLogService.ACTION.API_KEY_CREATED,
    resource: `/api/v1/api-keys/${keyInfo.id}`,
    details: {
      keyId: keyInfo.id,
      keyName: trimmedName,
      role,
      scopesCount: normalisedScopes.length,
      scopes: normalisedScopes,
      expiresInDays,
      createdBy: actor.userId,
    },
  });

  return {
    id: keyInfo.id,
    key: keyInfo.key, // Only returned once!
    keyPrefix: keyInfo.keyPrefix,
    name: keyInfo.name,
    role: keyInfo.role,
    scopes: keyInfo.scopes,
    status: keyInfo.status,
    createdAt: keyInfo.createdAt,
    expiresAt: keyInfo.expiresAt,
    rateLimit: keyInfo.rateLimit,
    rateLimitWindowSeconds: keyInfo.rateLimitWindowSeconds,
    warning: NEW_KEY_WARNING,
  };
}

/**
 * List API keys, optionally filtered by status and role.
 * @param {{ status?: string, role?: string }} query
 * @param {Object} actor
 * @returns {Promise<Object[]>}
 */
async function listKeys({ status, role } = {}, actor) {
  const filters = {};
  if (status) filters.status = status;
  if (role) filters.role = role;

  const keys = await apiKeysModel.listApiKeys(filters);

  await audit(actor, {
    action: AuditLogService.ACTION.API_KEY_LISTED,
    severity: AuditLogService.SEVERITY.MEDIUM,
    resource: '/api/v1/api-keys',
    details: { filters, resultCount: keys.length },
  });

  return keys;
}

/**
 * Rotate a key: create a replacement and deprecate the old key for a grace period.
 * @param {*} id
 * @param {{ gracePeriodDays?: number }} options
 * @param {Object} actor
 * @returns {Promise<Object>}
 * @throws {ApiKeyServiceError} 404 when the key is missing or revoked
 */
async function rotateKey(id, { gracePeriodDays } = {}, actor) {
  const keyId = parseKeyId(id);
  const graceDays = gracePeriodDays ?? DEFAULT_ROTATION_GRACE_DAYS;

  const result = await apiKeysModel.rotateApiKey(keyId, { gracePeriodDays: graceDays });
  if (!result) {
    throw notFound('API key not found or already revoked');
  }

  await audit(actor, {
    action: AuditLogService.ACTION.API_KEY_CREATED,
    resource: `/api/v1/api-keys/${keyId}/rotate`,
    details: {
      oldKeyId: result.oldKeyId,
      newKeyId: result.newKey.id,
      gracePeriodDays: graceDays,
      autoRevokeAt: result.autoRevokeAt,
      rotatedBy: actor.userId,
    },
  });

  return {
    newKey: {
      id: result.newKey.id,
      key: result.newKey.key,
      keyPrefix: result.newKey.keyPrefix,
      name: result.newKey.name,
      role: result.newKey.role,
      status: result.newKey.status,
      createdAt: result.newKey.createdAt,
      warning: NEW_KEY_WARNING,
    },
    oldKeyId: result.oldKeyId,
    deprecatedAt: result.deprecatedAt,
    gracePeriodDays: result.gracePeriodDays,
    autoRevokeAt: result.autoRevokeAt,
  };
}

/**
 * Mark a key deprecated.
 * @throws {ApiKeyServiceError} 404 when missing or already deprecated
 */
async function deprecateKey(id, actor) {
  const keyId = parseKeyId(id);
  const success = await apiKeysModel.deprecateApiKey(keyId);
  if (!success) {
    throw notFound('API key not found or already deprecated');
  }

  await audit(actor, {
    action: AuditLogService.ACTION.API_KEY_DEPRECATED,
    resource: `/api/v1/api-keys/${keyId}`,
    details: { keyId, deprecatedBy: actor.userId },
  });
}

/**
 * Update mutable fields (currently allowedIps).
 * @throws {ApiKeyServiceError} 404 when missing
 */
async function updateKey(id, { allowedIps } = {}, actor) {
  const keyId = parseKeyId(id);
  const updates = {};
  if (allowedIps !== undefined) updates.allowed_ips = allowedIps;

  const updated = await apiKeysModel.updateApiKey(keyId, updates);
  if (!updated) {
    throw notFound();
  }

  await audit(actor, {
    action: 'API_KEY_UPDATED',
    resource: `/api/v1/api-keys/${keyId}`,
    details: { keyId, updatedFields: Object.keys(updates), updatedBy: actor.userId },
  });
}

/**
 * Extend a key's expiry by `days`, counted from its current expiresAt.
 * @returns {Promise<{ keyId: number, days: number, oldExpiresAt: *, newExpiresAt: * }>}
 * @throws {ApiKeyServiceError} 400 over the limit, 409 when revoked, 404 when missing
 */
async function extendKey(id, days, actor) {
  const keyId = parseKeyId(id);
  if (days > MAX_EXTENSION_DAYS) {
    throw new ApiKeyServiceError('EXTENSION_TOO_LONG', `Maximum extension is ${MAX_EXTENSION_DAYS} days per request`, 400);
  }

  let result;
  try {
    result = await apiKeysModel.extendApiKey(keyId, days);
  } catch (err) {
    if (err.code === 'KEY_REVOKED') {
      throw new ApiKeyServiceError('KEY_REVOKED', 'Cannot extend a revoked key', 409);
    }
    throw err;
  }
  if (!result) {
    throw notFound();
  }

  await audit(actor, {
    action: AuditLogService.ACTION.API_KEY_EXTENDED,
    resource: `/api/v1/api-keys/${keyId}`,
    details: {
      keyId,
      days,
      oldExpiresAt: result.oldExpiresAt,
      newExpiresAt: result.newExpiresAt,
      extendedBy: actor.userId,
    },
  });
  await AuditLogService.flush();

  return { keyId, days, oldExpiresAt: result.oldExpiresAt, newExpiresAt: result.newExpiresAt };
}

/**
 * Revoke a key immediately.
 * @throws {ApiKeyServiceError} 404 when missing
 */
async function revokeKey(id, actor) {
  const keyId = parseKeyId(id);
  const success = await apiKeysModel.revokeApiKey(keyId);
  if (!success) {
    throw notFound();
  }

  await audit(actor, {
    action: AuditLogService.ACTION.API_KEY_REVOKED,
    resource: `/api/v1/api-keys/${keyId}`,
    details: { keyId, revokedBy: actor.userId },
  });
}

/**
 * Delete expired and revoked keys older than `retentionDays`.
 * @returns {Promise<{ deletedCount: number, retentionDays: number }>}
 */
async function cleanupKeys(retentionDays = DEFAULT_CLEANUP_RETENTION_DAYS, actor) {
  if (typeof retentionDays !== 'number' || retentionDays < 1) {
    throw new ValidationError('retentionDays must be a positive number');
  }

  const deletedCount = await apiKeysModel.cleanupOldKeys(retentionDays);

  await audit(actor, {
    action: 'API_KEY_CLEANUP',
    resource: '/api/v1/api-keys/cleanup',
    details: { retentionDays, deletedCount, performedBy: actor.userId },
  });

  return { deletedCount, retentionDays };
}

/**
 * Rotate every active or deprecated, unexpired, unrevoked key.
 * When REQUIRE_ADMIN_2FA is on, `totpCode` must be valid for the acting admin.
 * @param {{ deprecationWindowHours?: number, totpCode?: string }} options
 * @param {Object} actor
 * @returns {Promise<{ rotated: number, mapping: Array<{ oldKeyId, newKeyId, newKeyValue }> }>}
 */
async function rotateAllKeys({ deprecationWindowHours = DEFAULT_BULK_DEPRECATION_HOURS, totpCode } = {}, actor) {
  const gracePeriodDays = Math.ceil(deprecationWindowHours / 24);

  if (readEnv('REQUIRE_ADMIN_2FA')) {
    if (!totpCode) {
      throw new ApiKeyServiceError('TOTP_REQUIRED', 'X-TOTP-Code header required', 401);
    }
    const isValid = await TOTPService.verify(actor.userId, totpCode);
    if (!isValid) {
      throw new ApiKeyServiceError('INVALID_TOTP', 'Invalid TOTP code', 401);
    }
  }

  const activeKeys = await db.query(
    `SELECT id FROM api_keys
     WHERE status IN ('active', 'deprecated')
     AND revoked_at IS NULL
     AND (expires_at IS NULL OR expires_at > ?)`,
    [Date.now()]
  );

  if (activeKeys.length === 0) {
    return { rotated: 0, mapping: [] };
  }

  const mapping = [];
  for (const { id: oldKeyId } of activeKeys) {
    const result = await apiKeysModel.rotateApiKey(oldKeyId, { gracePeriodDays });
    if (result) {
      mapping.push({ oldKeyId, newKeyId: result.newKey.id, newKeyValue: result.newKey.key });
    }
  }

  await audit(actor, {
    action: 'BULK_KEY_ROTATION',
    severity: AuditLogService.SEVERITY.CRITICAL,
    resource: '/api/v1/admin/keys/rotate-all',
    details: {
      rotatedCount: mapping.length,
      deprecationWindowHours,
      gracePeriodDays,
      mapping: mapping.map((m) => ({ oldKeyId: m.oldKeyId, newKeyId: m.newKeyId })),
    },
  });

  return { rotated: mapping.length, mapping };
}

// ─── TOTP ─────────────────────────────────────────────────────────────────────

/**
 * Generate a (not yet active) TOTP secret for a key.
 * @throws {ApiKeyServiceError} 404 when missing
 */
async function setupTotp(id, actor) {
  const keyId = parseKeyId(id);
  await apiKeysModel.initializeApiKeysTable();
  const row = await db.get('SELECT name FROM api_keys WHERE id = ?', [keyId]);
  if (!row) {
    throw notFound();
  }

  const result = await TOTPService.generateSecret(keyId, row.name);

  await audit(actor, {
    action: 'TOTP_SETUP_INITIATED',
    resource: `/api/v1/api-keys/${keyId}/totp/setup`,
    details: { keyId, initiatedBy: actor.userId },
  });

  return {
    secret: result.secret,
    qrCodeDataUrl: result.qrCodeDataUrl,
    otpauthUrl: result.otpauthUrl,
    backupCodes: result.backupCodes,
    warning: 'Store backup codes securely. They will not be shown again.',
    instructions: 'Scan the QR code with your authenticator app, then call POST /totp/verify with a valid code to activate TOTP.',
  };
}

function requireCode(code, message) {
  if (!code) {
    throw new ApiKeyServiceError('VALIDATION_ERROR', message, 400);
  }
  return String(code);
}

/**
 * Verify a TOTP (or backup) code. Activates TOTP on first successful use.
 * @returns {Promise<{ alreadyEnabled: boolean, data: Object }>}
 *   alreadyEnabled → the route sets X-TOTP-Required on the response.
 * @throws {ApiKeyServiceError} 400 without a code, 401 for a bad code
 */
async function verifyTotp(id, code, actor) {
  const keyId = parseKeyId(id);
  const value = requireCode(code, 'code is required');

  if (await TOTPService.isTotpEnabled(keyId)) {
    const totpValid = await TOTPService.verify(keyId, value);
    const backupValid = !totpValid && await TOTPService.verifyBackupCode(keyId, value);
    if (!totpValid && !backupValid) {
      throw invalidTotp('Invalid or expired TOTP code');
    }
    return { alreadyEnabled: true, data: { verified: true, usedBackupCode: backupValid } };
  }

  const result = await TOTPService.enable(keyId, value);
  if (!result.enabled) {
    throw invalidTotp(result.reason || 'Invalid TOTP code');
  }

  await audit(actor, {
    action: 'TOTP_ENABLED',
    resource: `/api/v1/api-keys/${keyId}/totp/verify`,
    details: { keyId, enabledBy: actor.userId },
  });

  return { alreadyEnabled: false, data: { enabled: true } };
}

/**
 * Disable TOTP for a key; requires a valid TOTP or backup code.
 * @throws {ApiKeyServiceError} 400 without a code, 401 for a bad code
 */
async function disableTotp(id, code, actor) {
  const keyId = parseKeyId(id);
  const value = requireCode(code, 'code is required to disable TOTP');

  const result = await TOTPService.disable(keyId, value);
  if (!result.disabled) {
    throw invalidTotp(result.reason || 'Invalid code');
  }

  await audit(actor, {
    action: 'TOTP_DISABLED',
    resource: `/api/v1/api-keys/${keyId}/totp`,
    details: { keyId, disabledBy: actor.userId },
  });
}

// ─── Read-only lookups ────────────────────────────────────────────────────────

/** @returns {Promise<{ keyId: number, notices: Object[] }>} */
async function getExpirationNotices(id) {
  const keyId = parseKeyId(id);
  const notices = await apiKeysModel.getExpirationNotices(keyId);
  return { keyId, notices };
}

/**
 * Subscription tier of a non-revoked key.
 * @throws {ApiKeyServiceError} 404 when missing or revoked
 */
async function getTier(id) {
  const keyId = parseInt(id, 10);
  const row = await db.get(
    'SELECT id, name, tier FROM api_keys WHERE id = ? AND status != ?',
    [keyId, 'revoked']
  );
  if (!row) {
    throw notFound();
  }
  return { id: row.id, name: row.name, tier: row.tier || 'free' };
}

/** @returns {Promise<{ keyId: string, anomalies: Object[] }>} */
async function getAnomalies(id) {
  const anomalyDetectionService = require('./AnomalyDetectionService');
  const keyId = String(id);
  const anomalies = await anomalyDetectionService.getAnomalies(keyId);
  return { keyId, anomalies };
}

/**
 * Usage, quota and rate-limit summary for the authenticated key.
 * @param {Object} apiKey - req.apiKey
 * @returns {Object}
 */
function getUsageForKey(apiKey) {
  // Lazy: the usage service is a singleton created at app start.
  const ApiKeyUsageService = require('./ApiKeyUsageService');
  const usageService = ApiKeyUsageService.instance;

  const now = Date.now();
  const startOfDay = new Date(); startOfDay.setUTCHours(0, 0, 0, 0);
  const startOfMonth = new Date(); startOfMonth.setUTCDate(1); startOfMonth.setUTCHours(0, 0, 0, 0);

  const keyIdentifier = String(apiKey.id || apiKey.key || apiKey.keyHash || 'unknown');

  let requestsToday = 0;
  let requestsThisMonth = 0;
  try {
    const todaySeries = usageService.getTimeSeries(keyIdentifier, 'day', { from: startOfDay.getTime(), to: now });
    const monthSeries = usageService.getTimeSeries(keyIdentifier, 'day', { from: startOfMonth.getTime(), to: now });
    requestsToday = todaySeries.reduce((s, b) => s + b.requests, 0);
    requestsThisMonth = monthSeries.reduce((s, b) => s + b.requests, 0);
  } catch (_) {
    // Key has no recorded usage yet — counts stay 0
  }

  const quotaLimit = apiKey.quotaLimit ?? null;
  const quotaUsed = apiKey.quotaUsed ?? null;
  const quotaRemaining = quotaLimit !== null && quotaUsed !== null ? Math.max(0, quotaLimit - quotaUsed) : null;

  return {
    keyId: apiKey.id,
    requestsToday,
    requestsThisMonth,
    quota: { limit: quotaLimit, used: quotaUsed, remaining: quotaRemaining },
    rateLimit: {
      requestsPerWindow: apiKey.rateLimit ?? null,
      windowSeconds: apiKey.rateLimitWindowSeconds ?? null,
    },
  };
}

module.exports = {
  ApiKeyServiceError,
  API_KEY_ROLES,
  actorFromRequest,
  parseKeyId,
  createKey,
  listKeys,
  rotateKey,
  deprecateKey,
  updateKey,
  extendKey,
  revokeKey,
  cleanupKeys,
  rotateAllKeys,
  setupTotp,
  verifyTotp,
  disableTotp,
  getExpirationNotices,
  getTier,
  getAnomalies,
  getUsageForKey,
  DEFAULT_ROTATION_GRACE_DAYS,
  MAX_EXTENSION_DAYS,
  DEFAULT_CLEANUP_RETENTION_DAYS,
  DEFAULT_BULK_DEPRECATION_HOURS,
};
