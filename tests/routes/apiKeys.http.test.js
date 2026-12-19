'use strict';

/**
 * Thin HTTP-layer test for routes/apiKeys.js (#2205).
 *
 * Business rules are unit-tested in tests/services/ApiKeyService.test.js.
 * Here the service is mocked so these tests only check that each route passes
 * the right inputs through and shapes the response, including how an
 * ApiKeyServiceError becomes `{ success: false, error: { code, message } }`.
 */

const request = require('supertest');
const express = require('express');

jest.mock('../../src/middleware/rbac', () => ({
  requireAdmin: () => (req, res, next) => next(),
  checkPermission: () => (req, res, next) => next(),
  attachUserRole: () => (req, res, next) => next(),
}));
jest.mock('../../src/middleware/payloadSizeLimiter', () => ({
  payloadSizeLimiter: () => (req, res, next) => next(),
  ENDPOINT_LIMITS: { admin: 1024 },
}));
jest.mock('../../src/middleware/schemaValidation', () => ({
  validateSchema: () => (req, res, next) => next(),
}));
jest.mock('../../src/services/ApiKeyService', () => {
  const actual = jest.requireActual('../../src/services/ApiKeyService');
  return {
    ApiKeyServiceError: actual.ApiKeyServiceError,
    API_KEY_ROLES: actual.API_KEY_ROLES,
    DEFAULT_CLEANUP_RETENTION_DAYS: actual.DEFAULT_CLEANUP_RETENTION_DAYS,
    actorFromRequest: actual.actorFromRequest,
    createKey: jest.fn(),
    listKeys: jest.fn(),
    rotateKey: jest.fn(),
    deprecateKey: jest.fn(),
    updateKey: jest.fn(),
    extendKey: jest.fn(),
    revokeKey: jest.fn(),
    cleanupKeys: jest.fn(),
    rotateAllKeys: jest.fn(),
    setupTotp: jest.fn(),
    verifyTotp: jest.fn(),
    disableTotp: jest.fn(),
    getExpirationNotices: jest.fn(),
    getTier: jest.fn(),
    getAnomalies: jest.fn(),
    getUsageForKey: jest.fn(),
  };
});

const ApiKeyService = require('../../src/services/ApiKeyService');
const router = require('../../src/routes/apiKeys');

const { ApiKeyServiceError } = ApiKeyService;
const actor = { userId: 1, requestId: 'req-1', ipAddress: expect.any(String) };

function buildApp({ apiKey = { id: 42 } } = {}) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.id = 'req-1';
    req.user = { id: 1, role: 'admin' };
    req.apiKey = apiKey;
    next();
  });
  app.use('/api-keys', router);
  app.use((err, req, res, next) => {
    void next;
    res.status(err.statusCode || err.status || 500).json({ success: false, error: { message: err.message } });
  });
  return app;
}

describe('routes/apiKeys HTTP layer (#2205)', () => {
  beforeEach(() => jest.clearAllMocks());

  test('POST / creates a key and returns 201', async () => {
    ApiKeyService.createKey.mockResolvedValue({ id: 5, key: 'raw' });
    const res = await request(buildApp()).post('/api-keys').send({ name: 'bot', scopes: ['stats:read'] });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ success: true, data: { id: 5, key: 'raw' } });
    expect(ApiKeyService.createKey).toHaveBeenCalledWith({ name: 'bot', scopes: ['stats:read'] }, actor);
  });

  test('GET / lists keys with the query filters', async () => {
    ApiKeyService.listKeys.mockResolvedValue([{ id: 1 }]);
    const res = await request(buildApp()).get('/api-keys?status=active');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([{ id: 1 }]);
    expect(ApiKeyService.listKeys).toHaveBeenCalledWith({ status: 'active' }, actor);
  });

  test('POST /:id/rotate passes the grace period and returns 201', async () => {
    ApiKeyService.rotateKey.mockResolvedValue({ oldKeyId: 3 });
    const res = await request(buildApp()).post('/api-keys/3/rotate').send({ gracePeriodDays: 7 });
    expect(res.status).toBe(201);
    expect(ApiKeyService.rotateKey).toHaveBeenCalledWith('3', { gracePeriodDays: 7 }, actor);
  });

  test('DELETE /:id revokes the key', async () => {
    ApiKeyService.revokeKey.mockResolvedValue();
    const res = await request(buildApp()).delete('/api-keys/3');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, message: 'API key revoked successfully' });
  });

  test('an ApiKeyServiceError becomes its status and error body', async () => {
    ApiKeyService.revokeKey.mockRejectedValue(new ApiKeyServiceError('NOT_FOUND', 'API key not found', 404));
    const res = await request(buildApp()).delete('/api-keys/999');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ success: false, error: { code: 'NOT_FOUND', message: 'API key not found' } });
  });

  test('error headers are sent (X-TOTP-Required on a bad TOTP code)', async () => {
    ApiKeyService.disableTotp.mockRejectedValue(
      new ApiKeyServiceError('INVALID_TOTP', 'Invalid code', 401, { 'X-TOTP-Required': 'true' })
    );
    const res = await request(buildApp()).delete('/api-keys/3/totp').send({ code: '1' });
    expect(res.status).toBe(401);
    expect(res.headers['x-totp-required']).toBe('true');
  });

  test('other errors reach the error middleware', async () => {
    ApiKeyService.deprecateKey.mockRejectedValue(new Error('boom'));
    const res = await request(buildApp()).post('/api-keys/3/deprecate');
    expect(res.status).toBe(500);
    expect(res.body.error.message).toBe('boom');
  });

  test('POST /cleanup defaults retentionDays to 90', async () => {
    ApiKeyService.cleanupKeys.mockResolvedValue({ deletedCount: 0, retentionDays: 90 });
    await request(buildApp()).post('/api-keys/cleanup').send({});
    expect(ApiKeyService.cleanupKeys).toHaveBeenCalledWith(90, actor);
  });

  test('POST /:id/totp/verify sets X-TOTP-Required when TOTP was already enabled', async () => {
    ApiKeyService.verifyTotp.mockResolvedValue({ alreadyEnabled: true, data: { verified: true, usedBackupCode: false } });
    const res = await request(buildApp()).post('/api-keys/3/totp/verify').send({ code: '123456' });
    expect(res.status).toBe(200);
    expect(res.headers['x-totp-required']).toBe('true');
    expect(res.body.data).toEqual({ verified: true, usedBackupCode: false });
  });

  test('POST /rotate-all forwards the X-TOTP-Code header and flattens the result', async () => {
    ApiKeyService.rotateAllKeys.mockResolvedValue({ rotated: 0, mapping: [] });
    const res = await request(buildApp()).post('/api-keys/rotate-all').set('X-TOTP-Code', '654321').send({});
    expect(res.body).toEqual({ success: true, rotated: 0, mapping: [] });
    expect(ApiKeyService.rotateAllKeys).toHaveBeenCalledWith({ deprecationWindowHours: undefined, totpCode: '654321' }, actor);
  });

  test('GET /me/usage returns 401 without an API key', async () => {
    const res = await request(buildApp({ apiKey: null })).get('/api-keys/me/usage');
    expect(res.status).toBe(401);
    expect(ApiKeyService.getUsageForKey).not.toHaveBeenCalled();
  });

  test('GET /me/usage returns the usage summary', async () => {
    ApiKeyService.getUsageForKey.mockReturnValue({ keyId: 42 });
    const res = await request(buildApp()).get('/api-keys/me/usage');
    expect(res.body).toEqual({ success: true, data: { keyId: 42 } });
  });
});
