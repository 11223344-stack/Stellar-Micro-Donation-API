const express = require('express');
const crypto = require('node:crypto');
const request = require('supertest');
const { mountOpenApiDocs } = require('../../src/bootstrap/openapiDocs');
const { createCspMiddleware } = require('../../src/middleware/csp');
const { createApiKeyCache } = require('../../src/services/ApiKeyCache');
const { MemoryPubSubAdapter } = require('../../src/services/PubSubAdapter');
const Cache = require('../../src/utils/cache');
const { resetStore } = require('../../src/services/rateLimitStores');
const { checkRateLimit } = require('../../src/middleware/perKeyRateLimit');

function docsApp(mode) {
  const app = express();
  app.use(createCspMiddleware());
  mountOpenApiDocs(app, (req, res, next) => {
    if (req.get('x-api-key') === 'test') return next();
    return res.sendStatus(401);
  }, { NODE_ENV: 'production', API_DOCS_MODE: mode });
  return app;
}

test('public docs omit admin operations from JSON and Swagger assets', async () => {
  const app = docsApp(undefined);
  const response = await request(app).get('/api/openapi.json').expect(200);
  expect(Object.keys(response.body.paths).length).toBeGreaterThan(0);
  expect(Object.keys(response.body.paths).some((path) => path.split('/').includes('admin'))).toBe(false);
  expect(response.headers['content-security-policy']).not.toContain('unsafe-inline');
  const ui = await request(app).get('/api/docs/swagger-ui-init.js').expect(200);
  expect(ui.text).not.toMatch(/"\/[^"]*\badmin\//);
  expect(ui.headers['content-security-policy']).toContain('unsafe-inline');
  expect(ui.headers['content-security-policy']).not.toContain('unsafe-eval');
  const other = await request(app).get('/api/docs-other').expect(404);
  expect(other.headers['content-security-policy']).not.toContain('unsafe-inline');
});

test('authenticated and disabled exposure also applies to Swagger assets', async () => {
  const app = docsApp('authenticated');
  await request(app).get('/api/docs/swagger-ui-init.js').expect(401);
  await request(app).get('/api/openapi.json').expect(401);
  const response = await request(app).get('/api/openapi.json').set('x-api-key', 'test').expect(200);
  expect(Object.keys(response.body.paths).some((path) => path.split('/').includes('admin'))).toBe(true);
  expect(response.headers['cache-control']).toContain('no-store');
  await request(docsApp('disabled')).get('/api/openapi.json').expect(404);
  await request(docsApp('disabled')).get('/api/docs/swagger-ui-init.js').expect(404);
});

test('invalidation removes a cached key from two independent instances', async () => {
  const adapter = new MemoryPubSubAdapter();
  const first = createApiKeyCache({ adapter, maxSize: 2, ttlMs: 5000 });
  const second = createApiKeyCache({ adapter, maxSize: 2, ttlMs: 5000 });
  const hash = 'a'.repeat(64);
  first.entries.set(hash, { id: 1 });
  second.entries.set(hash, { id: 1 });
  first.publishInvalidation(hash);
  expect(first.entries.get(hash)).toBeUndefined();
  await Promise.resolve();
  expect(second.entries.get(hash)).toBeUndefined();
});

test('revocation rejects the key on a second model instance without waiting for expiry', async () => {
  const adapter = new MemoryPubSubAdapter();
  const rawKey = 'test-key-for-revocation';
  const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex');
  let status = 'active';
  const database = {
    get: jest.fn(async (sql) => sql.startsWith('SELECT key_hash')
      ? { key_hash: keyHash } : { id: 1, status, role: 'user' }),
    run: jest.fn(async (sql) => {
      if (sql.includes("SET status = 'revoked'")) status = 'revoked';
      return { changes: 1 };
    }),
  };
  jest.doMock('../../src/utils/database', () => database);
  jest.doMock('../../src/services/PubSubAdapter', () => ({ getPubSubAdapter: () => adapter }));
  try {
    let first;
    let second;
    jest.isolateModules(() => { first = require('../../src/models/apiKeys'); });
    jest.isolateModules(() => { second = require('../../src/models/apiKeys'); });
    await expect(first.validateApiKey(rawKey)).resolves.toMatchObject({ id: 1 });
    await expect(second.validateApiKey(rawKey)).resolves.toMatchObject({ id: 1 });
    expect(second.getCachedKey(keyHash)).toMatchObject({ id: 1 });
    await expect(first.revokeApiKey(1)).resolves.toBe(true);
    await expect(second.validateApiKey(rawKey)).resolves.toBeNull();
  } finally {
    jest.dontMock('../../src/utils/database');
    jest.dontMock('../../src/services/PubSubAdapter');
  }
});

test('bounded caches expire entries and evict the least recently used', () => {
  jest.useFakeTimers();
  try {
    const cache = Cache.createBounded({ maxSize: 2, ttlMs: 10 });
    cache.set('a', 1);
    cache.set('b', 2);
    expect(cache.get('a')).toBe(1);
    cache.set('c', 3);
    expect(cache.get('b')).toBeUndefined();
    expect(cache.size).toBe(2);
    jest.advanceTimersByTime(10);
    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('c')).toBeUndefined();
  } finally {
    jest.useRealTimers();
  }
});

test('legacy API-key quotas use the async shared-store decision', async () => {
  const result = { allowed: false, remaining: 0, resetAt: Date.now() + 1000 };
  const incrementAndCheck = jest.fn().mockResolvedValue(result);
  resetStore({ incrementAndCheck });
  try {
    await expect(checkRateLimit('legacy-test', 10, 60)).resolves.toEqual({ ...result, limit: 10 });
    expect(incrementAndCheck).toHaveBeenCalledWith('rl:apikey:legacy-test', 10, 60);
  } finally {
    resetStore();
  }
});
