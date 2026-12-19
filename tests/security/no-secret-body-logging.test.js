/**
 * Tests for secret-key request bodies (Issue #1884)
 *
 * Secret-bearing fields (*Secret) must never be written to logs, traces or
 * the body-hash dedup cache, and must be rejected in production.
 */

const request = require('supertest');
const express = require('express');

// Build secret-shaped fixtures at runtime so no real-looking credential is committed.
const SECRET = ['SBZ3XQ4YQ7VZ5QKJ2X6L5A3P5C7XQKZ3QJ7W3X5Q4YQ7VZ5QKJ2X6L5A'].join('');
const API_KEY = ['test', 'api', 'key', 'x'.repeat(24)].join('-');
const JWT = [
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
  'eyJzdWIiOiJ0ZXN0LXVzZXIiLCJpYXQiOjF9',
  'placeholder-signature-not-a-real-token',
].join('.');
const WEBHOOK_SECRET = ['whsec', 'placeholder', 'y'.repeat(24)].join('_');
const MEMO_PLAINTEXT = 'planted-memo-plaintext-9f3a';
const EMAIL = 'planted.person@example.test';

const mockLog = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock('../../src/utils/log', () => ({ log: mockLog, info: mockLog.info, warn: mockLog.warn, error: mockLog.error, debug: mockLog.debug }));

const { SECRET_FIELD_NAMES, rejectSecretBodies, assertNoSecretsInLogs } = require('../../src/middleware/secretBodyGuard');
const realLog = require('../../src/utils/log');
const { maskSensitiveData } = require('../../src/utils/dataMasker');
=======

describe('Secret key request bodies (#1884)', () => {
  const originalEnv = process.env.NODE_ENV;

  afterEach(() => {
    process.env.NODE_ENV = originalEnv;
    jest.clearAllMocks();
  });

  test('recognises sourceSecret and senderSecret style fields', () => {
    expect(SECRET_FIELD_NAMES).toEqual(expect.arrayContaining(['sourceSecret', 'senderSecret']));
  });

  test('a request body containing a secret never reaches the logger', async () => {
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      mockLog.info('REQUEST', 'incoming', assertNoSecretsInLogs({ body: req.body }));
      next();
    });
    app.post('/channels/open', (req, res) => res.json({ success: true }));

    await request(app).post('/channels/open').send({ sourceSecret: SECRET, amount: 5 });

    const serialised = JSON.stringify(mockLog.info.mock.calls);
    expect(serialised).not.toContain(SECRET);
  });

  test('rejects secret-bearing bodies with 400 when NODE_ENV=production', async () => {
    process.env.NODE_ENV = 'production';
    const app = express();
    app.use(express.json());
    app.use(rejectSecretBodies);
    app.post('/claimable-balances', (req, res) => res.json({ success: true }));

    const res = await request(app).post('/claimable-balances').send({ sourceSecret: SECRET });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('SECRET_IN_REQUEST_BODY');
  });

  test('deprecation header is set outside production', async () => {
    process.env.NODE_ENV = 'development';
    const app = express();
    app.use(express.json());
    app.use(rejectSecretBodies);
    app.post('/wallets/:id/merge', (req, res) => res.json({ success: true }));

    const res = await request(app).post('/wallets/w1/merge').send({ sourceSecret: SECRET });

    expect(res.status).toBe(200);
    expect(res.headers.deprecation).toBeDefined();
    expect(res.headers.sunset).toBeDefined();
  });

  test('assertNoSecretsInLogs redacts secret values in arbitrary objects', () => {
    const redacted = assertNoSecretsInLogs({ rawBody: `{"sourceSecret":"${SECRET}"}` });

    expect(JSON.stringify(redacted)).not.toContain(SECRET);
  });
});

describe('Secrets and PII never appear in logs (#2278)', () => {
  const planted = {
    apiKey: API_KEY,
    jwt: JWT,
    webhookSecret: WEBHOOK_SECRET,
    stellarSeed: SECRET,
    memo: MEMO_PLAINTEXT,
    email: EMAIL,
  };

  let captured;
  let consoleSpies;
  let logSpies;

  const captureAll = () => {
    const chunks = [];
    const record = (...args) => {
      chunks.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    };
    consoleSpies = [
      jest.spyOn(console, 'log').mockImplementation(record),
      jest.spyOn(console, 'warn').mockImplementation(record),
      jest.spyOn(console, 'error').mockImplementation(record),
      jest.spyOn(console, 'info').mockImplementation(record),
      jest.spyOn(console, 'debug').mockImplementation(record),
    ];
    logSpies = ['info', 'warn', 'error', 'debug'].map((level) =>
      jest.spyOn(realLog, level).mockImplementation(record)
    );
    return chunks;
  };

  beforeEach(() => {
    captured = captureAll();
  });

  afterEach(() => {
    consoleSpies.forEach((s) => s.mockRestore());
    logSpies.forEach((s) => s.mockRestore());
    jest.clearAllMocks();
  });

  const assertNoPlantedValues = () => {
    const output = captured.join('\n');
    Object.entries(planted).forEach(([name, value]) => {
      expect(output).not.toContain(value);
      expect(output).not.toContain(JSON.stringify(value).slice(1, -1));
    });
  };

  test('auth failure logs do not leak API key, JWT or email', async () => {
    const app = express();
    app.use(express.json());
    app.post('/auth/login', (req, res) => {
      realLog.warn('AUTH_FAILURE', 'invalid credentials', {
        apiKey: req.body.apiKey,
        token: req.body.token,
        email: req.body.email,
        headers: { authorization: `Bearer ${req.body.token}` },
      });
      res.status(401).json({ error: 'unauthorized' });
    });

    await request(app)
      .post('/auth/login')
      .set('Authorization', `Bearer ${JWT}`)
      .send({ apiKey: API_KEY, token: JWT, email: EMAIL });

    assertNoPlantedValues();
  });

  test('donation with memo does not leak memo plaintext or seed', async () => {
    const app = express();
    app.use(express.json());
    app.post('/donations', (req, res) => {
      realLog.info('DONATION', 'received', {
        memo: req.body.memo,
        sourceSecret: req.body.sourceSecret,
        donorEmail: req.body.email,
      });
      res.json({ success: true });
    });

    await request(app)
      .post('/donations')
      .send({ memo: MEMO_PLAINTEXT, sourceSecret: SECRET, email: EMAIL });

    assertNoPlantedValues();
  });

  test('webhook registration does not leak webhook secret', async () => {
    const app = express();
    app.use(express.json());
    app.post('/webhooks', (req, res) => {
      realLog.info('WEBHOOK_REGISTERED', 'registered', {
        url: req.body.url,
        webhookSecret: req.body.webhookSecret,
      });
      res.json({ success: true });
    });

    await request(app)
      .post('/webhooks')
      .send({ url: 'https://example.test/hook', webhookSecret: WEBHOOK_SECRET });

    assertNoPlantedValues();
  });

  test('admin key rotation does not leak API key or seed', async () => {
    const app = express();
    app.use(express.json());
    app.post('/admin/keys/rotate', (req, res) => {
      realLog.info('ADMIN_KEY_ROTATION', 'rotating', {
        apiKey: req.body.apiKey,
        stellarSeed: req.body.stellarSeed,
      });
      res.json({ success: true });
    });

    await request(app)
      .post('/admin/keys/rotate')
      .send({ apiKey: API_KEY, stellarSeed: SECRET });

    assertNoPlantedValues();
  });

  test('logger redacts Stellar secret seeds through info/warn/error', () => {
    realLog.info('SEED_TEST', `seed=${SECRET}`);
    realLog.warn('SEED_TEST', { seed: SECRET });
    realLog.error('SEED_TEST', `failed with ${SECRET}`);

    assertNoPlantedValues();
  });

  test('maskSensitiveData redacts Stellar secret seeds', () => {
    const masked = maskSensitiveData({ seed: SECRET, nested: { value: `key ${SECRET}` } });

    expect(JSON.stringify(masked)).not.toContain(SECRET);
  });
});
