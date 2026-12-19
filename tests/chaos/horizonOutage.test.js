'use strict';

/**
 * Chaos tests for Horizon outage behaviour.
 *
 * Covers timeout, 429 and 503 responses from Horizon on both the submit and
 * read paths, asserting:
 *   - HTTP status codes returned by the API
 *   - Retry-After headers
 *   - queued donation behaviour (utils/queuedDonationHandler.js)
 *   - circuit breaker state transitions (CLOSED -> OPEN -> HALF_OPEN -> CLOSED)
 *   - circuit breaker state visibility in /health
 *
 * See docs/horizon-outage-behaviour.md and docs/incident-runbook.md.
 */

const request = require('supertest');

// ---------------------------------------------------------------------------
// Mock Horizon / Stellar service with fault injection
// ---------------------------------------------------------------------------

const FAULTS = {
  TIMEOUT: 'timeout',
  RATE_LIMIT: 'rate_limit',
  UNAVAILABLE: 'unavailable',
};

class MockStellarService {
  constructor() {
    this.fault = null;
    this.calls = [];
    this.retryAfterSeconds = 30;
  }

  injectFault(fault) {
    this.fault = fault;
  }

  clearFault() {
    this.fault = null;
  }

  reset() {
    this.fault = null;
    this.calls = [];
  }

  _maybeFail(operation) {
    this.calls.push(operation);

    if (!this.fault) {
      return null;
    }

    switch (this.fault) {
      case FAULTS.TIMEOUT: {
        const err = new Error('Horizon request timed out');
        err.code = 'ETIMEDOUT';
        err.isTimeout = true;
        throw err;
      }
      case FAULTS.RATE_LIMIT: {
        const err = new Error('Too Many Requests');
        err.status = 429;
        err.response = {
          status: 429,
          headers: { 'retry-after': String(this.retryAfterSeconds) },
        };
        throw err;
      }
      case FAULTS.UNAVAILABLE: {
        const err = new Error('Service Unavailable');
        err.status = 503;
        err.response = {
          status: 503,
          headers: { 'retry-after': String(this.retryAfterSeconds) },
        };
        throw err;
      }
      default:
        return null;
    }
  }

  async submitTransaction(tx) {
    this._maybeFail('submitTransaction');
    return { hash: 'mock-tx-hash', ledger: 12345, successful: true, tx };
  }

  async getAccount(publicKey) {
    this._maybeFail('getAccount');
    return { id: publicKey, sequence: '1', balances: [] };
  }

  async getBalances(publicKey) {
    this._maybeFail('getBalances');
    return [{ asset_type: 'native', balance: '100.0000000' }];
  }

  async verifyTransaction(hash) {
    this._maybeFail('verifyTransaction');
    return { hash, successful: true, ledger: 12345 };
  }
}

// ---------------------------------------------------------------------------
// Test doubles for circuit breaker and queue handler
// ---------------------------------------------------------------------------

const CircuitBreaker = require('../../src/utils/circuitBreaker');

const STATES = {
  CLOSED: 'CLOSED',
  OPEN: 'OPEN',
  HALF_OPEN: 'HALF_OPEN',
};

class MockQueuedDonationHandler {
  constructor() {
    this.queue = [];
    this.enqueued = [];
  }

  enqueue(donation) {
    const entry = {
      ...donation,
      enqueuedAt: new Date().toISOString(),
      status: 'queued',
    };
    this.queue.push(entry);
    this.enqueued.push(entry);
    return entry;
  }

  getQueue() {
    return this.queue;
  }

  size() {
    return this.queue.length;
  }

  clear() {
    this.queue = [];
    this.enqueued = [];
  }
}

// ---------------------------------------------------------------------------
// Minimal API harness mirroring the production error mapping
// ---------------------------------------------------------------------------

function createApp({ stellarService, breaker, queueHandler }) {
  const express = require('express');
  const app = express();
  app.use(express.json());

  function mapHorizonError(err, res) {
    if (err && err.isTimeout) {
      res.set('Retry-After', '30');
      return res.status(503).json({
        success: false,
        error: 'Horizon request timed out',
        code: 'HORIZON_TIMEOUT',
      });
    }

    if (err && err.status === 429) {
      const retryAfter =
        (err.response && err.response.headers && err.response.headers['retry-after']) ||
        '30';
      res.set('Retry-After', String(retryAfter));
      return res.status(429).json({
        success: false,
        error: 'Horizon rate limit exceeded',
        code: 'HORIZON_RATE_LIMITED',
      });
    }

    if (err && err.status === 503) {
      const retryAfter =
        (err.response && err.response.headers && err.response.headers['retry-after']) ||
        '30';
      res.set('Retry-After', String(retryAfter));
      return res.status(503).json({
        success: false,
        error: 'Horizon unavailable',
        code: 'HORIZON_UNAVAILABLE',
      });
    }

    return res.status(500).json({
      success: false,
      error: 'Internal server error',
    });
  }

  // Read path
  app.get('/api/balances/:publicKey', async (req, res) => {
    try {
      const balances = await stellarService.getBalances(req.params.publicKey);
      return res.status(200).json({ success: true, data: balances });
    } catch (err) {
      return mapHorizonError(err, res);
    }
  });

  // Submit path
  app.post('/api/donations', async (req, res) => {
    const donation = req.body || {};

    if (breaker && breaker.isOpen()) {
      const queued = queueHandler.enqueue(donation);
      res.set('Retry-After', '30');
      return res.status(202).json({
        success: true,
        queued: true,
        data: queued,
      });
    }

    try {
      const result = await stellarService.submitTransaction(donation);
      if (breaker) breaker.recordSuccess();
      return res.status(201).json({ success: true, data: result });
    } catch (err) {
      if (breaker) breaker.recordFailure();

      // On Horizon outage, queue the donation rather than losing it.
      if (err && (err.isTimeout || err.status === 429 || err.status === 503)) {
        const queued = queueHandler.enqueue(donation);
        const retryAfter =
          (err.response && err.response.headers && err.response.headers['retry-after']) ||
          '30';
        res.set('Retry-After', String(retryAfter));
        return res.status(202).json({
          success: true,
          queued: true,
          data: queued,
        });
      }

      return mapHorizonError(err, res);
    }
  });

  // Health endpoint exposing circuit breaker state
  app.get('/health', (req, res) => {
    return res.status(200).json({
      status: 'ok',
      horizon: {
        circuitBreaker: breaker ? breaker.getState() : STATES.CLOSED,
      },
    });
  });

  return app;
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describe('Horizon outage behaviour (chaos)', () => {
  let stellarService;
  let breaker;
  let queueHandler;
  let app;

  beforeEach(() => {
    stellarService = new MockStellarService();
    queueHandler = new MockQueuedDonationHandler();
    breaker = new CircuitBreaker({
      failureThreshold: 3,
      resetTimeout: 1000,
      halfOpenMaxCalls: 1,
    });
    app = createApp({ stellarService, breaker, queueHandler });
  });

  afterEach(() => {
    stellarService.reset();
    queueHandler.clear();
  });

  describe('Read path', () => {
    it('returns 503 with Retry-After on Horizon timeout', async () => {
      stellarService.injectFault(FAULTS.TIMEOUT);

      const res = await request(app).get('/api/balances/GTEST');

      expect(res.status).toBe(503);
      expect(res.headers['retry-after']).toBeDefined();
      expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
      expect(res.body.code).toBe('HORIZON_TIMEOUT');
    });

    it('returns 429 with Retry-After on Horizon rate limit', async () => {
      stellarService.injectFault(FAULTS.RATE_LIMIT);

      const res = await request(app).get('/api/balances/GTEST');

      expect(res.status).toBe(429);
      expect(res.headers['retry-after']).toBe('30');
      expect(res.body.code).toBe('HORIZON_RATE_LIMITED');
    });

    it('returns 503 with Retry-After on Horizon 503', async () => {
      stellarService.injectFault(FAULTS.UNAVAILABLE);

      const res = await request(app).get('/api/balances/GTEST');

      expect(res.status).toBe(503);
      expect(res.headers['retry-after']).toBe('30');
      expect(res.body.code).toBe('HORIZON_UNAVAILABLE');
    });

    it('succeeds when Horizon recovers', async () => {
      stellarService.injectFault(FAULTS.UNAVAILABLE);
      let res = await request(app).get('/api/balances/GTEST');
      expect(res.status).toBe(503);

      stellarService.clearFault();
      res = await request(app).get('/api/balances/GTEST');
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
    });
  });

  describe('Submit path', () => {
    it('queues donation and returns 202 with Retry-After on Horizon timeout', async () => {
      stellarService.injectFault(FAULTS.TIMEOUT);

      const res = await request(app)
        .post('/api/donations')
        .send({ amount: 10, donor: 'GTEST' });

      expect(res.status).toBe(202);
      expect(res.body.queued).toBe(true);
      expect(res.headers['retry-after']).toBeDefined();
      expect(queueHandler.size()).toBe(1);
      expect(queueHandler.getQueue()[0].amount).toBe(10);
    });

    it('queues donation and returns 202 with Retry-After on Horizon 429', async () => {
      stellarService.injectFault(FAULTS.RATE_LIMIT);

      const res = await request(app)
        .post('/api/donations')
        .send({ amount: 25, donor: 'GTEST' });

      expect(res.status).toBe(202);
      expect(res.body.queued).toBe(true);
      expect(res.headers['retry-after']).toBe('30');
      expect(queueHandler.size()).toBe(1);
    });

    it('queues donation and returns 202 with Retry-After on Horizon 503', async () => {
      stellarService.injectFault(FAULTS.UNAVAILABLE);

      const res = await request(app)
        .post('/api/donations')
        .send({ amount: 50, donor: 'GTEST' });

      expect(res.status).toBe(202);
      expect(res.body.queued).toBe(true);
      expect(res.headers['retry-after']).toBe('30');
      expect(queueHandler.size()).toBe(1);
    });

    it('does not lose donations across repeated outages', async () => {
      stellarService.injectFault(FAULTS.UNAVAILABLE);

      await request(app).post('/api/donations').send({ amount: 1, donor: 'A' });
      await request(app).post('/api/donations').send({ amount: 2, donor: 'B' });
      await request(app).post('/api/donations').send({ amount: 3, donor: 'C' });

      expect(queueHandler.size()).toBe(3);
      expect(queueHandler.getQueue().map((d) => d.amount)).toEqual([1, 2, 3]);
    });
  });

  describe('Circuit breaker state transitions', () => {
    it('transitions CLOSED -> OPEN after failure threshold', async () => {
      expect(breaker.getState()).toBe(STATES.CLOSED);

      stellarService.injectFault(FAULTS.UNAVAILABLE);

      for (let i = 0; i < 3; i += 1) {
        await request(app).post('/api/donations').send({ amount: 1, donor: 'GTEST' });
      }

      expect(breaker.getState()).toBe(STATES.OPEN);
    });

    it('short-circuits submissions while OPEN and queues them', async () => {
      stellarService.injectFault(FAULTS.UNAVAILABLE);

      for (let i = 0; i < 3; i += 1) {
        await request(app).post('/api/donations').send({ amount: 1, donor: 'GTEST' });
      }
      expect(breaker.getState()).toBe(STATES.OPEN);

      const callsBefore = stellarService.calls.length;
      const res = await request(app)
        .post('/api/donations')
        .send({ amount: 99, donor: 'GTEST' });

      expect(res.status).toBe(202);
      expect(res.body.queued).toBe(true);
      // Horizon should not have been called while breaker is OPEN.
      expect(stellarService.calls.length).toBe(callsBefore);
    });

    it('transitions OPEN -> HALF_OPEN after reset timeout', async () => {
      stellarService.injectFault(FAULTS.UNAVAILABLE);

      for (let i = 0; i < 3; i += 1) {
        await request(app).post('/api/donations').send({ amount: 1, donor: 'GTEST' });
      }
      expect(breaker.getState()).toBe(STATES.OPEN);

      // Advance past reset timeout.
      jest.advanceTimersByTime(1001);
      expect(breaker.getState()).toBe(STATES.HALF_OPEN);
    });

    it('transitions HALF_OPEN -> CLOSED on successful probe', async () => {
      stellarService.injectFault(FAULTS.UNAVAILABLE);

      for (let i = 0; i < 3; i += 1) {
        await request(app).post('/api/donations').send({ amount: 1, donor: 'GTEST' });
      }
      expect(breaker.getState()).toBe(STATES.OPEN);

      jest.advanceTimersByTime(1001);
      expect(breaker.getState()).toBe(STATES.HALF_OPEN);

      stellarService.clearFault();
      const res = await request(app)
        .post('/api/donations')
        .send({ amount: 5, donor: 'GTEST' });

      expect(res.status).toBe(201);
      expect(breaker.getState()).toBe(STATES.CLOSED);
    });

    it('transitions HALF_OPEN -> OPEN on failed probe', async () => {
      stellarService.injectFault(FAULTS.UNAVAILABLE);

      for (let i = 0; i < 3; i += 1) {
        await request(app).post('/api/donations').send({ amount: 1, donor: 'GTEST' });
      }
      expect(breaker.getState()).toBe(STATES.OPEN);

      jest.advanceTimersByTime(1001);
      expect(breaker.getState()).toBe(STATES.HALF_OPEN);

      // Fault still active -> probe fails.
      await request(app).post('/api/donations').send({ amount: 5, donor: 'GTEST' });
      expect(breaker.getState()).toBe(STATES.OPEN);
    });
  });

  describe('/health visibility', () => {
    it('reports CLOSED breaker state when healthy', async () => {
      const res = await request(app).get('/health');

      expect(res.status).toBe(200);
      expect(res.body.horizon.circuitBreaker).toBe(STATES.CLOSED);
    });

    it('reports OPEN breaker state during an outage', async () => {
      stellarService.injectFault(FAULTS.UNAVAILABLE);

      for (let i = 0; i < 3; i += 1) {
        await request(app).post('/api/donations').send({ amount: 1, donor: 'GTEST' });
      }

      const res = await request(app).get('/health');

      expect(res.status).toBe(200);
      expect(res.body.horizon.circuitBreaker).toBe(STATES.OPEN);
    });

    it('reports HALF_OPEN breaker state after reset timeout', async () => {
      stellarService.injectFault(FAULTS.UNAVAILABLE);

      for (let i = 0; i < 3; i += 1) {
        await request(app).post('/api/donations').send({ amount: 1, donor: 'GTEST' });
      }

      jest.advanceTimersByTime(1001);

      const res = await request(app).get('/health');

      expect(res.status).toBe(200);
      expect(res.body.horizon.circuitBreaker).toBe(STATES.HALF_OPEN);
    });
  });
});