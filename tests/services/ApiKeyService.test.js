'use strict';

/**
 * Unit tests for ApiKeyService (#2205): create, rotate, revoke and scope
 * checks, plus the error contract the routes rely on.
 */

jest.mock('../../src/models/apiKeys', () => ({
  createApiKey: jest.fn(),
  listApiKeys: jest.fn(),
  rotateApiKey: jest.fn(),
  deprecateApiKey: jest.fn(),
  revokeApiKey: jest.fn(),
  updateApiKey: jest.fn(),
  extendApiKey: jest.fn(),
  cleanupOldKeys: jest.fn(),
  getExpirationNotices: jest.fn(),
  initializeApiKeysTable: jest.fn(),
}));

jest.mock('../../src/utils/database', () => ({
  get: jest.fn(),
  query: jest.fn(),
}));

jest.mock('../../src/services/AuditLogService', () => ({
  log: jest.fn().mockResolvedValue(undefined),
  flush: jest.fn().mockResolvedValue(undefined),
  CATEGORY: { API_KEY_MANAGEMENT: 'API_KEY_MANAGEMENT' },
  ACTION: {
    API_KEY_CREATED: 'API_KEY_CREATED',
    API_KEY_LISTED: 'API_KEY_LISTED',
    API_KEY_DEPRECATED: 'API_KEY_DEPRECATED',
    API_KEY_REVOKED: 'API_KEY_REVOKED',
    API_KEY_EXTENDED: 'API_KEY_EXTENDED',
  },
  SEVERITY: { MEDIUM: 'MEDIUM', HIGH: 'HIGH', CRITICAL: 'CRITICAL' },
}));

jest.mock('../../src/services/TOTPService', () => ({
  verify: jest.fn(),
  verifyBackupCode: jest.fn(),
  isTotpEnabled: jest.fn(),
  enable: jest.fn(),
  disable: jest.fn(),
  generateSecret: jest.fn(),
}));

const apiKeysModel = require('../../src/models/apiKeys');
const db = require('../../src/utils/database');
const AuditLogService = require('../../src/services/AuditLogService');
const TOTPService = require('../../src/services/TOTPService');
const { ValidationError } = require('../../src/utils/errors');
const ApiKeyService = require('../../src/services/ApiKeyService');

const { ApiKeyServiceError } = ApiKeyService;
const actor = { userId: 7, requestId: 'req-1', ipAddress: '127.0.0.1' };

const createdKey = {
  id: 11,
  key: 'sk_live_raw',
  keyPrefix: 'sk_live',
  name: 'ci-bot',
  role: 'user',
  scopes: ['donations:read'],
  status: 'active',
  createdAt: 1,
  expiresAt: null,
  rateLimit: null,
  rateLimitWindowSeconds: null,
};

async function expectServiceError(promise, { code, status }) {
  await expect(promise).rejects.toBeInstanceOf(ApiKeyServiceError);
  await promise.catch((err) => {
    expect(err.code).toBe(code);
    expect(err.status).toBe(status);
  });
}

describe('ApiKeyService', () => {
  const originalTwoFactor = process.env.REQUIRE_ADMIN_2FA;

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.REQUIRE_ADMIN_2FA;
  });

  afterAll(() => {
    if (originalTwoFactor === undefined) delete process.env.REQUIRE_ADMIN_2FA;
    else process.env.REQUIRE_ADMIN_2FA = originalTwoFactor;
  });

  describe('actorFromRequest', () => {
    test('maps the request to an audit actor', () => {
      expect(ApiKeyService.actorFromRequest({ user: { id: 3 }, id: 'r', ip: '::1' }))
        .toEqual({ userId: 3, requestId: 'r', ipAddress: '::1' });
    });
  });

  describe('createKey', () => {
    test('creates the key with trimmed name and normalised scopes, and audits it', async () => {
      apiKeysModel.createApiKey.mockResolvedValue(createdKey);

      const result = await ApiKeyService.createKey(
        { name: '  ci-bot  ', scopes: [' donations:read '], rateLimit: 5 },
        actor
      );

      expect(apiKeysModel.createApiKey).toHaveBeenCalledWith(expect.objectContaining({
        name: 'ci-bot',
        role: 'user',
        createdBy: 7,
        metadata: {},
        rateLimit: 5,
        rateLimitWindowSeconds: null,
        allowedIps: null,
        scopes: ['donations:read'],
      }));
      expect(result.key).toBe('sk_live_raw');
      expect(result.warning).toMatch(/will not be shown again/);
      expect(AuditLogService.log).toHaveBeenCalledWith(expect.objectContaining({
        action: 'API_KEY_CREATED',
        userId: 7,
        resource: '/api/v1/api-keys/11',
        details: expect.objectContaining({ keyName: 'ci-bot', scopesCount: 1 }),
      }));
    });

    test('rejects an empty name', async () => {
      await expect(ApiKeyService.createKey({ name: '   ' }, actor)).rejects.toBeInstanceOf(ValidationError);
      expect(apiKeysModel.createApiKey).not.toHaveBeenCalled();
    });

    test('rejects an unknown role', async () => {
      await expect(ApiKeyService.createKey({ name: 'x', role: 'superuser' }, actor))
        .rejects.toBeInstanceOf(ValidationError);
      expect(apiKeysModel.createApiKey).not.toHaveBeenCalled();
    });

    test('rejects a non-positive expiresInDays', async () => {
      await expect(ApiKeyService.createKey({ name: 'x', expiresInDays: 0 }, actor))
        .rejects.toThrow(/Invalid expiresInDays/);
    });
  });

  describe('scope checks', () => {
    test('rejects an unknown scope with INVALID_SCOPES and lists the problem', async () => {
      const promise = ApiKeyService.createKey({ name: 'x', scopes: ['donations:read', 'nope:nothing'] }, actor);
      await expect(promise).rejects.toBeInstanceOf(ValidationError);
      await promise.catch((err) => {
        expect(err.message).toMatch(/Invalid scopes: .*nope:nothing/);
      });
      expect(apiKeysModel.createApiKey).not.toHaveBeenCalled();
    });

    test('rejects duplicate scopes', async () => {
      await expect(ApiKeyService.createKey({ name: 'x', scopes: ['stats:read', 'stats:read'] }, actor))
        .rejects.toThrow(/Duplicate scope/);
    });

    test('rejects scopes that are not an array', async () => {
      await expect(ApiKeyService.createKey({ name: 'x', scopes: 'stats:read' }, actor))
        .rejects.toThrow(/Scopes must be an array/);
    });

    test('treats missing scopes as an empty list', async () => {
      apiKeysModel.createApiKey.mockResolvedValue({ ...createdKey, scopes: [] });
      await ApiKeyService.createKey({ name: 'x' }, actor);
      expect(apiKeysModel.createApiKey).toHaveBeenCalledWith(expect.objectContaining({ scopes: [] }));
    });
  });

  describe('rotateKey', () => {
    const rotation = {
      oldKeyId: 11,
      newKey: { id: 12, key: 'sk_new', keyPrefix: 'sk', name: 'ci-bot', role: 'user', status: 'active', createdAt: 2 },
      deprecatedAt: 2,
      gracePeriodDays: 30,
      autoRevokeAt: 3,
    };

    test('uses the default 30-day grace period and audits old/new ids', async () => {
      apiKeysModel.rotateApiKey.mockResolvedValue(rotation);

      const result = await ApiKeyService.rotateKey('11', {}, actor);

      expect(apiKeysModel.rotateApiKey).toHaveBeenCalledWith(11, { gracePeriodDays: 30 });
      expect(result.newKey.key).toBe('sk_new');
      expect(result.oldKeyId).toBe(11);
      expect(AuditLogService.log).toHaveBeenCalledWith(expect.objectContaining({
        resource: '/api/v1/api-keys/11/rotate',
        details: expect.objectContaining({ oldKeyId: 11, newKeyId: 12, gracePeriodDays: 30, rotatedBy: 7 }),
      }));
    });

    test('passes a custom grace period through', async () => {
      apiKeysModel.rotateApiKey.mockResolvedValue(rotation);
      await ApiKeyService.rotateKey(11, { gracePeriodDays: 3 }, actor);
      expect(apiKeysModel.rotateApiKey).toHaveBeenCalledWith(11, { gracePeriodDays: 3 });
    });

    test('throws 404 when the key is missing or revoked', async () => {
      apiKeysModel.rotateApiKey.mockResolvedValue(null);
      await expectServiceError(ApiKeyService.rotateKey(99, {}, actor), { code: 'NOT_FOUND', status: 404 });
      expect(AuditLogService.log).not.toHaveBeenCalled();
    });

    test('rejects an invalid id', async () => {
      await expect(ApiKeyService.rotateKey('abc', {}, actor)).rejects.toThrow(/Invalid key ID/);
      expect(apiKeysModel.rotateApiKey).not.toHaveBeenCalled();
    });
  });

  describe('revokeKey', () => {
    test('revokes and audits', async () => {
      apiKeysModel.revokeApiKey.mockResolvedValue(true);
      await ApiKeyService.revokeKey('5', actor);
      expect(apiKeysModel.revokeApiKey).toHaveBeenCalledWith(5);
      expect(AuditLogService.log).toHaveBeenCalledWith(expect.objectContaining({
        action: 'API_KEY_REVOKED',
        details: { keyId: 5, revokedBy: 7 },
      }));
    });

    test('throws 404 when the key does not exist', async () => {
      apiKeysModel.revokeApiKey.mockResolvedValue(false);
      await expectServiceError(ApiKeyService.revokeKey(5, actor), { code: 'NOT_FOUND', status: 404 });
    });
  });

  describe('extendKey', () => {
    test('rejects more than 365 days without touching the model', async () => {
      await expectServiceError(ApiKeyService.extendKey(1, 366, actor), { code: 'EXTENSION_TOO_LONG', status: 400 });
      expect(apiKeysModel.extendApiKey).not.toHaveBeenCalled();
    });

    test('maps a revoked key to 409', async () => {
      apiKeysModel.extendApiKey.mockRejectedValue(Object.assign(new Error('revoked'), { code: 'KEY_REVOKED' }));
      await expectServiceError(ApiKeyService.extendKey(1, 10, actor), { code: 'KEY_REVOKED', status: 409 });
    });

    test('returns old and new expiry and flushes the audit log', async () => {
      apiKeysModel.extendApiKey.mockResolvedValue({ oldExpiresAt: 1, newExpiresAt: 2 });
      await expect(ApiKeyService.extendKey(1, 10, actor))
        .resolves.toEqual({ keyId: 1, days: 10, oldExpiresAt: 1, newExpiresAt: 2 });
      expect(AuditLogService.flush).toHaveBeenCalled();
    });
  });

  describe('cleanupKeys', () => {
    test('rejects a non-positive retention', async () => {
      await expect(ApiKeyService.cleanupKeys(0, actor)).rejects.toBeInstanceOf(ValidationError);
    });

    test('returns the deleted count', async () => {
      apiKeysModel.cleanupOldKeys.mockResolvedValue(4);
      await expect(ApiKeyService.cleanupKeys(30, actor)).resolves.toEqual({ deletedCount: 4, retentionDays: 30 });
    });
  });

  describe('rotateAllKeys', () => {
    test('requires a TOTP code when REQUIRE_ADMIN_2FA is on', async () => {
      process.env.REQUIRE_ADMIN_2FA = 'true';
      await expectServiceError(ApiKeyService.rotateAllKeys({}, actor), { code: 'TOTP_REQUIRED', status: 401 });
      expect(db.query).not.toHaveBeenCalled();
    });

    test('rejects an invalid TOTP code when REQUIRE_ADMIN_2FA is on', async () => {
      process.env.REQUIRE_ADMIN_2FA = 'true';
      TOTPService.verify.mockResolvedValue(false);
      await expectServiceError(ApiKeyService.rotateAllKeys({ totpCode: '000000' }, actor), { code: 'INVALID_TOTP', status: 401 });
    });

    test('rotates every active key with a grace period rounded up to whole days', async () => {
      db.query.mockResolvedValue([{ id: 1 }, { id: 2 }]);
      apiKeysModel.rotateApiKey
        .mockResolvedValueOnce({ newKey: { id: 10, key: 'k10' } })
        .mockResolvedValueOnce(null);

      const result = await ApiKeyService.rotateAllKeys({ deprecationWindowHours: 25 }, actor);

      expect(apiKeysModel.rotateApiKey).toHaveBeenCalledWith(1, { gracePeriodDays: 2 });
      expect(result).toEqual({ rotated: 1, mapping: [{ oldKeyId: 1, newKeyId: 10, newKeyValue: 'k10' }] });
      const auditDetails = AuditLogService.log.mock.calls[0][0].details;
      expect(JSON.stringify(auditDetails)).not.toContain('k10');
    });

    test('returns an empty result when nothing is active', async () => {
      db.query.mockResolvedValue([]);
      await expect(ApiKeyService.rotateAllKeys({}, actor)).resolves.toEqual({ rotated: 0, mapping: [] });
      expect(AuditLogService.log).not.toHaveBeenCalled();
    });
  });

  describe('TOTP', () => {
    test('verifyTotp requires a code', async () => {
      await expectServiceError(ApiKeyService.verifyTotp(1, undefined, actor), { code: 'VALIDATION_ERROR', status: 400 });
    });

    test('verifyTotp rejects a bad code with the X-TOTP-Required header', async () => {
      TOTPService.isTotpEnabled.mockResolvedValue(true);
      TOTPService.verify.mockResolvedValue(false);
      TOTPService.verifyBackupCode.mockResolvedValue(false);
      const promise = ApiKeyService.verifyTotp(1, '123456', actor);
      await expectServiceError(promise, { code: 'INVALID_TOTP', status: 401 });
      await promise.catch((err) => expect(err.headers).toEqual({ 'X-TOTP-Required': 'true' }));
    });

    test('verifyTotp activates TOTP on first use', async () => {
      TOTPService.isTotpEnabled.mockResolvedValue(false);
      TOTPService.enable.mockResolvedValue({ enabled: true });
      await expect(ApiKeyService.verifyTotp(1, 123456, actor))
        .resolves.toEqual({ alreadyEnabled: false, data: { enabled: true } });
      expect(TOTPService.enable).toHaveBeenCalledWith(1, '123456');
    });

    test('setupTotp throws 404 for an unknown key', async () => {
      db.get.mockResolvedValue(undefined);
      await expectServiceError(ApiKeyService.setupTotp(1, actor), { code: 'NOT_FOUND', status: 404 });
    });
  });

  describe('getTier', () => {
    test('defaults the tier to free', async () => {
      db.get.mockResolvedValue({ id: 1, name: 'a', tier: null });
      await expect(ApiKeyService.getTier('1')).resolves.toEqual({ id: 1, name: 'a', tier: 'free' });
    });
  });
});
