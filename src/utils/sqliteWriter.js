/**
 * SQLite single-writer coordination (Issue #1959)
 *
 * SQLite allows exactly one writer at a time, even in WAL mode. When several
 * pooled connections issue writes concurrently they contend for the database
 * lock and eventually fail with SQLITE_BUSY. This module provides the pieces
 * that serialise writes through one dedicated connection:
 *
 *   - WriterQueue:      FIFO mutex around the writer connection, with queue-depth
 *                       and wait-time statistics.
 *   - isWriteStatement: classifies SQL so reads stay on the read pool.
 *   - txStorage:        AsyncLocalStorage holding the connection of the transaction
 *                       currently running, so statements issued from inside a
 *                       transaction callback join it instead of waiting on the
 *                       lock that the transaction already holds (no deadlock).
 *
 * The connection itself is owned by src/utils/database.js.
 */

'use strict';

const { AsyncLocalStorage } = require('async_hooks');
const fs = require('fs');
const path = require('path');

const txStorage = new AsyncLocalStorage();

// Statements that never modify the database. Everything else is treated as a
// write and goes through the writer connection.
const READ_ONLY_STATEMENT = /^\s*(SELECT|EXPLAIN)\b/i;
const WRITE_KEYWORD = /\b(INSERT|UPDATE|DELETE|REPLACE)\b/i;

/**
 * @param {string} sql
 * @returns {boolean} true when the statement may modify the database.
 */
function isWriteStatement(sql) {
  const text = String(sql || '').trim();
  if (/^WITH\b/i.test(text)) return WRITE_KEYWORD.test(text);
  if (/^PRAGMA\b/i.test(text)) return text.includes('=');
  if (READ_ONLY_STATEMENT.test(text)) return false;
  // DML, DDL and transaction control (BEGIN/COMMIT/ROLLBACK/SAVEPOINT) are writes.
  return true;
}

/**
 * FIFO mutex around the single writer connection.
 */
class WriterQueue {
  constructor() {
    this._tail = Promise.resolve();
    this._waiting = 0;
    this._acquisitions = 0;
    this._totalWaitMs = 0;
    this._maxWaitMs = 0;
    this._maxDepth = 0;
    this._onWait = null;
  }

  /**
   * Wait for the writer slot. Resolves to a lease whose release() must be called
   * exactly once (extra calls are ignored).
   *
   * @returns {Promise<{release: function(): void}>}
   */
  acquire() {
    const enqueuedAt = process.hrtime.bigint();
    this._waiting += 1;
    this._maxDepth = Math.max(this._maxDepth, this._waiting);

    let releaseGate;
    const gate = new Promise((resolve) => { releaseGate = resolve; });
    const previous = this._tail;
    this._tail = previous.then(() => gate);

    return previous.then(() => {
      this._waiting -= 1;
      const waitMs = Number(process.hrtime.bigint() - enqueuedAt) / 1e6;
      this._acquisitions += 1;
      this._totalWaitMs += waitMs;
      this._maxWaitMs = Math.max(this._maxWaitMs, waitMs);
      if (this._onWait) {
        try { this._onWait(waitMs / 1000); } catch (_) { /* metrics must never break writes */ }
      }

      let released = false;
      return {
        release: () => {
          if (released) return;
          released = true;
          releaseGate();
        },
      };
    });
  }

  /**
   * @returns {{queueDepth: number, maxQueueDepth: number, acquisitions: number,
   *            avgWaitMs: number, maxWaitMs: number}}
   */
  getStats() {
    return {
      queueDepth: this._waiting,
      maxQueueDepth: this._maxDepth,
      acquisitions: this._acquisitions,
      avgWaitMs: this._acquisitions ? this._totalWaitMs / this._acquisitions : 0,
      maxWaitMs: this._maxWaitMs,
    };
  }

  /** Test helper: forget accumulated statistics (does not affect waiters). */
  resetStats() {
    this._acquisitions = 0;
    this._totalWaitMs = 0;
    this._maxWaitMs = 0;
    this._maxDepth = this._waiting;
  }
}

const writerQueue = new WriterQueue();

/**
 * @param {function(number): void} observer - Called with each wait in seconds.
 */
function setWaitObserver(observer) {
  writerQueue._onWait = observer;
}

/**
 * @returns {{db: object}|undefined} The transaction context of the current async flow.
 */
function currentTransaction() {
  return txStorage.getStore();
}

/**
 * Run fn with `ctx` as the current transaction context.
 * @template T
 * @param {{db: object}} ctx
 * @param {function(): Promise<T>} fn
 * @returns {Promise<T>}
 */
function runInTransaction(ctx, fn) {
  return txStorage.run(ctx, fn);
}

/**
 * Run a statement against a connection, supporting both promise-based and
 * callback-based sqlite3 wrappers.
 *
 * @param {object} db
 * @param {string} sql
 * @param {Array} [params]
 * @returns {Promise<Array>} rows (for statements that return rows)
 */
function runStatement(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    if (typeof db.all === 'function') {
      const maybe = db.all(sql, params, (err, rows) => {
        if (err) return reject(err);
        resolve(rows || []);
      });
      if (maybe && typeof maybe.then === 'function') {
        maybe.then((rows) => resolve(rows || []), reject);
      }
      return;
    }
    if (typeof db.run === 'function') {
      const maybe = db.run(sql, params, function onRun(err) {
        if (err) return reject(err);
        resolve([]);
      });
      if (maybe && typeof maybe.then === 'function') {
        maybe.then(() => resolve([]), reject);
      }
      return;
    }
    reject(new Error('Writer connection does not support statement execution'));
  });
}

/**
 * Produce a consistent snapshot of the live database at `destPath` using the
 * single writer connection, then verify it with PRAGMA integrity_check.
 *
 * The snapshot is created with `VACUUM INTO`, which reads through the writer
 * connection (so WAL commits are included) and writes a compact, consistent
 * copy. The writer queue lease is held only for the snapshot itself; the
 * integrity check runs afterwards on the snapshot file.
 *
 * @param {string} destPath - Absolute path for the snapshot file (must not exist).
 * @param {object} [options]
 * @param {object} [options.db] - Writer connection; defaults to the shared one.
 * @param {function(): object} [options.getDb] - Lazy accessor for the writer connection.
 * @returns {Promise<{ok: boolean, result: string}>}
 */
async function createSnapshot(destPath, options = {}) {
  if (!destPath) throw new Error('createSnapshot requires a destination path');

  const resolveDb = () => {
    if (options.db) return options.db;
    if (typeof options.getDb === 'function') return options.getDb();
    // Lazy require avoids a circular dependency with database.js.
    const database = require('./database');
    if (typeof database.getWriterConnection === 'function') return database.getWriterConnection();
    if (typeof database.getWriterDb === 'function') return database.getWriterDb();
    if (database.writerDb) return database.writerDb;
    if (database.db) return database.db;
    throw new Error('No writer connection available for snapshot');
  };

  const lease = await writerQueue.acquire();
  try {
    const db = resolveDb();
    if (!db) throw new Error('No writer connection available for snapshot');

    // VACUUM INTO fails if the target exists; make sure it does not.
    try { fs.unlinkSync(destPath); } catch (_) { /* not present */ }

    // VACUUM INTO does not accept bound parameters in all SQLite builds, so
    // inline the path with proper escaping.
    const escaped = String(destPath).replace(/'/g, "''");
    await runStatement(db, `VACUUM INTO '${escaped}'`);
  } finally {
    lease.release();
  }

  // Verify the snapshot on its own connection so the writer is not blocked.
  const result = await verifySnapshot(destPath);
  return { ok: result === 'ok', result };
}

/**
 * Run PRAGMA integrity_check against a database file on a dedicated connection.
 *
 * @param {string} filePath
 * @returns {Promise<string>} 'ok' when healthy, otherwise the error report.
 */
function verifySnapshot(filePath) {
  return new Promise((resolve, reject) => {
    let sqlite3;
    try {
      sqlite3 = require('sqlite3');
    } catch (err) {
      return reject(err);
    }

    const db = new sqlite3.Database(filePath, sqlite3.OPEN_READONLY, (openErr) => {
      if (openErr) return reject(openErr);
      db.all('PRAGMA integrity_check', (err, rows) => {
        const finish = (value) => {
          db.close(() => resolve(value));
        };
        if (err) {
          db.close(() => reject(err));
          return;
        }
        const messages = (rows || []).map((row) => {
          const values = Object.values(row || {});
          return values.length ? String(values[0]) : '';
        }).filter(Boolean);
        finish(messages.length ? messages.join('; ') : 'ok');
      });
    });
  });
}

module.exports = {
  isWriteStatement,
  writerQueue,
  setWaitObserver,
  currentTransaction,
  runInTransaction,
  createSnapshot,
  verifySnapshot,
  getWriterStats: () => writerQueue.getStats(),
  WriterQueue,
};
