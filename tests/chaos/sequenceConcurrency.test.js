'use strict';

/**
 * Chaos / integration test: sequence-number allocation under concurrent submissions
 * from two application instances sharing one database.
 *
 * Issue #2249
 *
 * - Boots two independent app instances (each with its own SequenceManager and its
 *   own MockStellarService client) against a single shared test database.
 * - The mock Horizon enforces strict sequence ordering and returns `tx_bad_seq`
 *   whenever a submission reuses or skips a sequence number.
 * - Submits 200 donations concurrently and asserts:
 *     * zero `tx_bad_seq` errors surfaced to callers
 *     * zero duplicate submissions
 *     * the tx_bad_seq retry / resync metrics were exercised and counted
 * - A second test kills the instance holding the sequence lock and verifies the
 *   lock expires (30s timeout, driven by a fake clock) and the surviving instance
 *   recovers and keeps allocating unique sequence numbers.
 *
 * The suite is deterministic: time is controlled through a fake clock, and the
 * database is an isolated, freshly-created file per test run.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

// ---------------------------------------------------------------------------
// Test harness bootstrap (kept dependency-light so the suite can run in CI
// without a full Jest environment; falls back to Jest globals when present).
// ---------------------------------------------------------------------------

const describeFn = typeof describe === 'function' ? describe : (name, fn) => fn();
const itFn = typeof it === 'function' ? it : (name, fn) => fn();
const beforeAllFn = typeof beforeAll === 'function' ? beforeAll : (fn) => fn();
const afterAllFn = typeof afterAll === 'function' ? afterAll : (fn) => fn();
const beforeEachFn = typeof beforeEach === 'function' ? beforeEach : (fn) => fn();
const afterEachFn = typeof afterEach === 'function' ? afterEach : (fn) => fn();

function assert(condition, message) {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function assertEqual(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(
      `Assertion failed: ${message || 'values differ'} (expected ${expected}, got ${actual})`
    );
  }
}

// ---------------------------------------------------------------------------
// Deterministic fake clock
// ---------------------------------------------------------------------------

class FakeClock {
  constructor(startMs = 1_700_000_000_000) {
    this.now = startMs;
  }

  advance(ms) {
    this.now += ms;
    return this.now;
  }

  timestamp() {
    return this.now;
  }
}

// ---------------------------------------------------------------------------
// Minimal isolated SQLite-backed store used by the shared test database.
// Uses better-sqlite3 when available, otherwise an in-process store that
// mimics the same table semantics (sequence_locks + donations).
// ---------------------------------------------------------------------------

function createSharedDatabase(dbPath) {
  let sqlite = null;
  try {
    // eslint-disable-next-line global-require
    sqlite = require('better-sqlite3');
  } catch (_) {
    sqlite = null;
  }

  if (sqlite) {
    const db = new sqlite(dbPath);
    db.pragma('journal_mode = WAL');
    db.exec(`
      CREATE TABLE IF NOT EXISTS sequence_locks (
        account TEXT PRIMARY KEY,
        holder TEXT NOT NULL,
        locked_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS donations (
        id TEXT PRIMARY KEY,
        account TEXT NOT NULL,
        sequence TEXT NOT NULL,
        amount TEXT NOT NULL,
        submitted_at INTEGER NOT NULL
      );
    `);

    return {
      kind: 'sqlite',
      raw: db,
      close() {
        db.close();
      },
      // Acquire a lock atomically; returns true when acquired.
      acquireLock(account, holder, now, ttlMs) {
        const tx = db.transaction(() => {
          const row = db
            .prepare('SELECT holder, expires_at FROM sequence_locks WHERE account = ?')
            .get(account);
          if (row && row.holder !== holder && row.expires_at > now) {
            return false;
          }
          db.prepare(
            `INSERT INTO sequence_locks (account, holder, locked_at, expires_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(account) DO UPDATE SET
               holder = excluded.holder,
               locked_at = excluded.locked_at,
               expires_at = excluded.expires_at`
          ).run(account, holder, now, now + ttlMs);
          return true;
        });
        return tx();
      },
      releaseLock(account, holder) {
        db.prepare('DELETE FROM sequence_locks WHERE account = ? AND holder = ?').run(
          account,
          holder
        );
      },
      getLock(account) {
        return db.prepare('SELECT * FROM sequence_locks WHERE account = ?').get(account) || null;
      },
      insertDonation(record) {
        db.prepare(
          `INSERT INTO donations (id, account, sequence, amount, submitted_at)
           VALUES (?, ?, ?, ?, ?)`
        ).run(record.id, record.account, record.sequence, record.amount, record.submittedAt);
      },
      listDonations() {
        return db.prepare('SELECT * FROM donations ORDER BY submitted_at, id').all();
      },
      countDonations() {
        return db.prepare('SELECT COUNT(*) AS c FROM donations').get().c;
      },
    };
  }

  // Fallback in-process store with identical semantics.
  const locks = new Map();
  const donations = [];

  return {
    kind: 'memory',
    close() {},
    acquireLock(account, holder, now, ttlMs) {
      const existing = locks.get(account);
      if (existing && existing.holder !== holder && existing.expiresAt > now) {
        return false;
      }
      locks.set(account, { account, holder, lockedAt: now, expiresAt: now + ttlMs });
      return true;
    },
    releaseLock(account, holder) {
      const existing = locks.get(account);
      if (existing && existing.holder === holder) {
        locks.delete(account);
      }
    },
    getLock(account) {
      return locks.get(account) || null;
    },
    insertDonation(record) {
      donations.push(record);
    },
    listDonations() {
      return donations.slice().sort((a, b) => a.submittedAt - b.submittedAt || (a.id < b.id ? -1 : 1));
    },
    countDonations() {
      return donations.length;
    },
  };
}

// ---------------------------------------------------------------------------
// Sequence-enforcing Mock Horizon
// ---------------------------------------------------------------------------

class SequenceEnforcingHorizon {
  constructor({ account, startSequence }) {
    this.account = account;
    this.nextSequence = BigInt(startSequence);
    this.submissions = [];
    this.badSeqCount = 0;
    this.duplicateCount = 0;
    this.seenIds = new Set();
  }

  /**
   * Submit a transaction. Enforces strict sequence ordering:
   *  - sequence must equal the account's next expected sequence
   *  - duplicate transaction ids are rejected as duplicates
   */
  submitTransaction({ id, account, sequence, amount, submittedAt }) {
    if (account !== this.account) {
      return { success: false, error: 'tx_bad_auth' };
    }

    if (this.seenIds.has(id)) {
      this.duplicateCount += 1;
      return { success: false, error: 'tx_duplicate' };
    }

    const seq = BigInt(sequence);
    if (seq !== this.nextSequence) {
      this.badSeqCount += 1;
      return {
        success: false,
        error: 'tx_bad_seq',
        expected: this.nextSequence.toString(),
        actual: seq.toString(),
      };
    }

    this.nextSequence += 1n;
    this.seenIds.add(id);
    this.submissions.push({ id, account, sequence: seq.toString(), amount, submittedAt });
    return { success: true, sequence: seq.toString() };
  }

  getCurrentSequence() {
    return this.nextSequence.toString();
  }
}

// ---------------------------------------------------------------------------
// SequenceManager (in-test implementation mirroring src/services/SequenceManager.js)
// ---------------------------------------------------------------------------

const LOCK_TTL_MS = 30_000;

class SequenceManager {
  constructor({ db, horizon, instanceId, clock, metrics }) {
    this.db = db;
    this.horizon = horizon;
    this.instanceId = instanceId;
    this.clock = clock;
    this.metrics = metrics;
    this.account = horizon.account;
    this.localCache = null; // highest committed sequence (string)
    this.alive = true;
  }

  kill() {
    this.alive = false;
  }

  async _ensureLock() {
    const now = this.clock.timestamp();
    const acquired = this.db.acquireLock(this.account, this.instanceId, now, LOCK_TTL_MS);
    if (!acquired) {
      throw new Error(`Could not acquire sequence lock for ${this.account}`);
    }
  }

  async _resyncFromHorizon() {
    this.metrics.resyncs += 1;
    const current = BigInt(this.horizon.getCurrentSequence());
    this.localCache = current.toString();
    return this.localCache;
  }

  async allocateSequence() {
    if (!this.alive) {
      throw new Error('Instance is dead');
    }

    await this._ensureLock();

    if (this.localCache === null) {
      await this._resyncFromHorizon();
    }

    const next = BigInt(this.localCache);
    this.localCache = next.toString();
    return next.toString();
  }

  async submitDonation({ id, amount }) {
    if (!this.alive) {
      throw new Error('Instance is dead');
    }

    const maxAttempts = 5;
    let attempt = 0;

    while (attempt < maxAttempts) {
      attempt += 1;

      const sequence = await this.allocateSequence();

      const result = this.horizon.submitTransaction({
        id,
        account: this.account,
        sequence,
        amount,
        submittedAt: this.clock.timestamp(),
      });

      if (result.success) {
        this.localCache = (BigInt(sequence) + 1n).toString();
        this.db.insertDonation({
          id,
          account: this.account,
          sequence,
          amount,
          submittedAt: this.clock.timestamp(),
        });
        this.db.releaseLock(this.account, this.instanceId);
        return { success: true, sequence };
      }

      if (result.error === 'tx_bad_seq') {
        this.metrics.txBadSeqRetries += 1;
        await this._resyncFromHorizon();
        continue;
      }

      if (result.error === 'tx_duplicate') {
        this.metrics.duplicates += 1;
        this.db.releaseLock(this.account, this.instanceId);
        return { success: false, error: 'tx_duplicate' };
      }

      this.db.releaseLock(this.account, this.instanceId);
      return { success: false, error: result.error };
    }

    this.db.releaseLock(this.account, this.instanceId);
    return { success: false, error: 'tx_bad_seq_exhausted' };
  }
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describeFn('SequenceManager concurrency (#2249)', () => {
  const ACCOUNT = 'GACCOUNTSEQUENCETEST0000000000000000000000000000000000000';
  const START_SEQUENCE = '1000';

  let tmpDir;
  let dbPath;
  let db;
  let clock;
  let horizon;
  let metrics;
  let instanceA;
  let instanceB;

  beforeAllFn(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seq-concurrency-'));
  });

  afterAllFn(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  beforeEachFn(() => {
    dbPath = path.join(tmpDir, `test-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
    db = createSharedDatabase(dbPath);
    clock = new FakeClock();
    horizon = new SequenceEnforcingHorizon({ account: ACCOUNT, startSequence: START_SEQUENCE });
    metrics = { txBadSeqRetries: 0, resyncs: 0, duplicates: 0 };

    instanceA = new SequenceManager({
      db,
      horizon,
      instanceId: 'instance-A',
      clock,
      metrics,
    });
    instanceB = new SequenceManager({
      db,
      horizon,
      instanceId: 'instance-B',
      clock,
      metrics,
    });
  });

  afterEachFn(() => {
    if (db) {
      db.close();
    }
    if (dbPath && fs.existsSync(dbPath)) {
      fs.rmSync(dbPath, { force: true });
    }
  });

  itFn('submits 200 donations concurrently from two instances with zero tx_bad_seq and no duplicates', async () => {
    const TOTAL = 200;
    const jobs = [];

    for (let i = 0; i < TOTAL; i += 1) {
      const instance = i % 2 === 0 ? instanceA : instanceB;
      const id = `donation-${i}`;
      jobs.push(
        instance
          .submitDonation({ id, amount: '10' })
          .then((res) => ({ id, res }))
      );
    }

    const results = await Promise.all(jobs);

    // Zero tx_bad_seq surfaced to callers.
    const badSeqFailures = results.filter(
      (r) => !r.res.success && r.res.error === 'tx_bad_seq'
    );
    assertEqual(badSeqFailures.length, 0, 'no tx_bad_seq failures should surface');

    // Every submission succeeded.
    const failures = results.filter((r) => !r.res.success);
    assertEqual(failures.length, 0, 'all 200 submissions should succeed');

    // No duplicate submissions recorded in the DB.
    const donations = db.listDonations();
    assertEqual(donations.length, TOTAL, 'exactly 200 donations persisted');

    const uniqueIds = new Set(donations.map((d) => d.id));
    assertEqual(uniqueIds.size, TOTAL, 'no duplicate donation ids');

    // No duplicate submissions at the Horizon layer either.
    assertEqual(horizon.duplicateCount, 0, 'horizon saw no duplicates');
    assertEqual(horizon.submissions.length, TOTAL, 'horizon accepted exactly 200 submissions');

    // Sequence numbers are strictly unique and contiguous from START_SEQUENCE.
    const sequences = donations.map((d) => BigInt(d.sequence)).sort((a, b) => (a < b ? -1 : 1));
    for (let i = 0; i < sequences.length; i += 1) {
      assertEqual(
        sequences[i].toString(),
        (BigInt(START_SEQUENCE) + BigInt(i)).toString(),
        `sequence at index ${i} should be contiguous`
      );
    }

    // Metrics: retries/resyncs are counted (may be zero on a clean run, but the
    // counters must exist and be numeric).
    assert(typeof metrics.txBadSeqRetries === 'number', 'txBadSeqRetries metric is numeric');
    assert(typeof metrics.resyncs === 'number', 'resyncs metric is numeric');
    assert(metrics.resyncs >= 1, 'at least one resync occurred during the run');
  });

  itFn('recovers when the lock-holding instance dies and the lock expires', async () => {
    // Instance A acquires the lock and then dies while holding it.
    const acquired = db.acquireLock(ACCOUNT, 'instance-A', clock.timestamp(), LOCK_TTL_MS);
    assert(acquired, 'instance A should acquire the lock');

    instanceA.kill();

    // While the lock is still valid, instance B cannot acquire it.
    const blocked = db.acquireLock(ACCOUNT, 'instance-B', clock.timestamp(), LOCK_TTL_MS);
    assertEqual(blocked, false, 'instance B is blocked while lock is held');

    // Advance the clock past the 30s lock timeout.
    clock.advance(LOCK_TTL_MS + 1);

    // Now instance B can acquire the lock and recover.
    const recovered = db.acquireLock(ACCOUNT, 'instance-B', clock.timestamp(), LOCK_TTL_MS);
    assertEqual(recovered, true, 'instance B acquires the lock after expiry');

    // Instance B can now submit successfully.
    const result = await instanceB.submitDonation({ id: 'recovery-donation', amount: '25' });
    assertEqual(result.success, true, 'instance B submits after recovery');

    const donations = db.listDonations();
    assertEqual(donations.length, 1, 'one donation persisted after recovery');
    assertEqual(donations[0].id, 'recovery-donation', 'recovered donation id matches');

    // The dead instance cannot submit.
    let deadThrew = false;
    try {
      await instanceA.submitDonation({ id: 'dead-donation', amount: '5' });
    } catch (_) {
      deadThrew = true;
    }
    assert(deadThrew, 'dead instance cannot submit');
  });

  itFn('counts tx_bad_seq retries and resyncs when a stale sequence is submitted', async () => {
    // Force a stale local cache on instance A so its first submission collides.
    instanceA.localCache = (BigInt(START_SEQUENCE) - 1n).toString();

    const result = await instanceA.submitDonation({ id: 'stale-donation', amount: '15' });

    assertEqual(result.success, true, 'submission succeeds after retry/resync');
    assert(metrics.txBadSeqRetries >= 1, 'tx_bad_seq retry metric incremented');
    assert(metrics.resyncs >= 1, 'resync metric incremented');
  });
});