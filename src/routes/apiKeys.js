/**
 * API Keys Routes - API Endpoint Layer
 *
 * RESPONSIBILITY: HTTP request handling for API key management operations
 * OWNER: Security Team
 * DEPENDENCIES: ApiKeyService, middleware (auth, RBAC, schema validation)
 *
 * Admin-only endpoints for API key lifecycle management including creation, listing,
 * rotation, deprecation, and revocation. Handlers only parse the request, call
 * ApiKeyService and shape the response; business rules, persistence and audit
 * logging live in src/services/ApiKeyService.js (#2205).
 */

const express = require('express');
const router = express.Router();
const ApiKeyService = require('../services/ApiKeyService');
const { requireAdmin } = require('../middleware/rbac');
const asyncHandler = require('../utils/asyncHandler');
const { payloadSizeLimiter, ENDPOINT_LIMITS } = require('../middleware/payloadSizeLimiter');
const { validateSchema } = require('../middleware/schemaValidation');
const { API_KEY_STATUS } = require('../constants');

const { ApiKeyServiceError } = ApiKeyService;
const ROLES = ApiKeyService.API_KEY_ROLES;

// ─── Request schemas ──────────────────────────────────────────────────────────

const apiKeyCreateSchema = validateSchema({
  body: {
    fields: {
      name: { type: 'string', required: true, trim: true, minLength: 1, maxLength: 255 },
      role: { type: 'string', required: false, enum: ROLES },
      expiresInDays: { type: 'integer', required: false, min: 1 },
      metadata: { type: 'object', required: false, nullable: true },
      rateLimit: { type: 'integer', required: false, min: 1 },
      rateLimitWindowSeconds: { type: 'integer', required: false, min: 1 },
      allowedIps: { type: 'array', required: false, nullable: true },
      scopes: { types: ['array', 'string', 'object', 'boolean', 'number'], required: false, nullable: true },
    },
  },
});

const apiKeyListQuerySchema = validateSchema({
  query: {
    fields: {
      status: { type: 'string', required: false, enum: Object.values(API_KEY_STATUS) },
      role: { type: 'string', required: false, enum: ROLES },
    },
  },
});

const apiKeyIdParamSchema = validateSchema({
  params: { fields: { id: { type: 'integerString', required: true } } },
});

const apiKeyCleanupSchema = validateSchema({
  body: { fields: { retentionDays: { type: 'integer', required: false, min: 1 } } },
});

const apiKeyRotateSchema = validateSchema({
  body: { fields: { gracePeriodDays: { type: 'integer', required: false, min: 1 } } },
});

const apiKeyExtendSchema = validateSchema({
  body: { fields: { days: { type: 'integer', required: true, min: 1 } } },
});

const bulkRotateSchema = validateSchema({
  body: { fields: { deprecationWindowHours: { type: 'integer', required: false, min: 1, max: 720 } } },
});

const adminBody = payloadSizeLimiter(ENDPOINT_LIMITS.admin);

/**
 * Wrap a handler: passes the audit actor, turns ApiKeyServiceError into its
 * `{ success: false, error: { code, message } }` response and forwards any
 * other error to the error middleware.
 * @param {(req, res, actor) => Promise<void>} handler
 */
function handle(handler) {
  return asyncHandler(async (req, res, next) => {
    try {
      await handler(req, res, ApiKeyService.actorFromRequest(req));
    } catch (error) {
      if (error instanceof ApiKeyServiceError) {
        res.set(error.headers);
        return res.status(error.status).json({
          success: false,
          error: { code: error.code, message: error.message },
        });
      }
      next(error);
    }
  });
}

// ─── Lifecycle ────────────────────────────────────────────────────────────────

/**
 * POST /api/v1/api-keys
 * Create a new API key (admin only). Body may include a 'scopes' array.
 */
router.post('/', requireAdmin(), apiKeyCreateSchema, adminBody, handle(async (req, res, actor) => {
  const data = await ApiKeyService.createKey(req.body, actor);
  res.status(201).json({ success: true, data });
}));

/**
 * GET /api/v1/api-keys
 * List all API keys (admin only)
 */
router.get('/', requireAdmin(), apiKeyListQuerySchema, handle(async (req, res, actor) => {
  const data = await ApiKeyService.listKeys(req.query, actor);
  res.json({ success: true, data });
}));

/**
 * POST /api/v1/api-keys/:id/rotate
 * Atomically rotate an API key: creates a new key and deprecates the old one (admin only)
 */
router.post('/:id/rotate', requireAdmin(), apiKeyIdParamSchema, apiKeyRotateSchema, adminBody, handle(async (req, res, actor) => {
  const data = await ApiKeyService.rotateKey(req.params.id, { gracePeriodDays: req.body.gracePeriodDays }, actor);
  res.status(201).json({ success: true, data });
}));

/**
 * POST /api/v1/api-keys/:id/deprecate
 * Deprecate an API key (admin only)
 */
router.post('/:id/deprecate', requireAdmin(), apiKeyIdParamSchema, adminBody, handle(async (req, res, actor) => {
  await ApiKeyService.deprecateKey(req.params.id, actor);
  res.json({ success: true, message: 'API key deprecated successfully' });
}));

/**
 * PATCH /api/v1/api-keys/:id
 * Update mutable fields on an API key, e.g. allowedIps (admin only)
 */
router.patch('/:id', requireAdmin(), apiKeyIdParamSchema, adminBody, handle(async (req, res, actor) => {
  await ApiKeyService.updateKey(req.params.id, { allowedIps: req.body.allowedIps }, actor);
  res.json({ success: true, message: 'API key updated successfully' });
}));

/**
 * POST /api/v1/api-keys/:id/extend
 * Extend an API key's expiration by a given number of days (admin only).
 * Applied from the current expiresAt; max 365 days per request; revoked keys cannot be extended.
 */
router.post('/:id/extend', requireAdmin(), apiKeyIdParamSchema, apiKeyExtendSchema, adminBody, handle(async (req, res, actor) => {
  const data = await ApiKeyService.extendKey(req.params.id, req.body.days, actor);
  res.json({ success: true, data });
}));

/**
 * DELETE /api/v1/api-keys/:id
 * Revoke an API key (admin only)
 */
router.delete('/:id', requireAdmin(), apiKeyIdParamSchema, handle(async (req, res, actor) => {
  await ApiKeyService.revokeKey(req.params.id, actor);
  res.json({ success: true, message: 'API key revoked successfully' });
}));

/**
 * POST /api/v1/api-keys/cleanup
 * Clean up old expired and revoked keys (admin only)
 */
router.post('/cleanup', requireAdmin(), apiKeyCleanupSchema, adminBody, handle(async (req, res, actor) => {
  const { retentionDays = ApiKeyService.DEFAULT_CLEANUP_RETENTION_DAYS } = req.body;
  const data = await ApiKeyService.cleanupKeys(retentionDays, actor);
  res.json({ success: true, data });
}));

// ─── TOTP ─────────────────────────────────────────────────────────────────────

/**
 * POST /api-keys/:id/totp/setup
 * Generate a TOTP secret and QR code (admin only). Activate it with /totp/verify.
 */
router.post('/:id/totp/setup', requireAdmin(), apiKeyIdParamSchema, adminBody, handle(async (req, res, actor) => {
  const data = await ApiKeyService.setupTotp(req.params.id, actor);
  res.status(200).json({ success: true, data });
}));

/**
 * POST /api-keys/:id/totp/verify
 * Verify a TOTP code and activate TOTP (admin only). Also accepts a backup code
 * when TOTP is already enabled.
 */
router.post('/:id/totp/verify', requireAdmin(), apiKeyIdParamSchema, adminBody, handle(async (req, res, actor) => {
  const { alreadyEnabled, data } = await ApiKeyService.verifyTotp(req.params.id, req.body.code, actor);
  if (alreadyEnabled) res.setHeader('X-TOTP-Required', 'true');
  res.status(200).json({ success: true, data });
}));

/**
 * DELETE /api-keys/:id/totp
 * Disable TOTP for an API key (admin only). Requires a valid TOTP or backup code.
 */
router.delete('/:id/totp', requireAdmin(), apiKeyIdParamSchema, handle(async (req, res, actor) => {
  await ApiKeyService.disableTotp(req.params.id, req.body.code, actor);
  res.status(200).json({ success: true, data: { disabled: true } });
}));

// ─── Lookups ──────────────────────────────────────────────────────────────────

/**
 * GET /api-keys/:id/expiration-notices
 * List all expiration notifications sent for a given API key (admin only).
 */
router.get('/:id/expiration-notices', requireAdmin(), apiKeyIdParamSchema, handle(async (req, res) => {
  res.json({ success: true, data: await ApiKeyService.getExpirationNotices(req.params.id) });
}));

/**
 * GET /api-keys/:id/anomalies
 * Returns anomaly history for the given API key (admin only).
 */
router.get('/:id/anomalies', requireAdmin(), apiKeyIdParamSchema, handle(async (req, res) => {
  res.status(200).json({ success: true, data: await ApiKeyService.getAnomalies(req.params.id) });
}));

/**
 * GET /api-keys/:id/tier
 * Returns the subscription tier for the given API key (admin only).
 */
router.get('/:id/tier', requireAdmin(), apiKeyIdParamSchema, handle(async (req, res) => {
  res.json({ success: true, data: await ApiKeyService.getTier(req.params.id) });
}));

/**
 * GET /api-keys/me/usage
 * Usage statistics for the currently authenticated API key (any valid key).
 */
router.get('/me/usage', handle(async (req, res) => {
  if (!req.apiKey) {
    return res.status(401).json({ success: false, error: 'API key authentication required' });
  }
  res.json({ success: true, data: ApiKeyService.getUsageForKey(req.apiKey) });
}));

/**
 * POST /api/v1/admin/keys/rotate-all
 * Bulk rotate all active API keys (admin only, requires X-TOTP-Code when REQUIRE_ADMIN_2FA is on).
 * Body: deprecationWindowHours (default 24). Response: { rotated, mapping: [{ oldKeyId, newKeyId, newKeyValue }] }
 */
router.post('/rotate-all', requireAdmin(), bulkRotateSchema, adminBody, handle(async (req, res, actor) => {
  const result = await ApiKeyService.rotateAllKeys({
    deprecationWindowHours: req.body.deprecationWindowHours,
    totpCode: req.headers['x-totp-code'],
  }, actor);
  res.json({ success: true, ...result });
}));

module.exports = router;
