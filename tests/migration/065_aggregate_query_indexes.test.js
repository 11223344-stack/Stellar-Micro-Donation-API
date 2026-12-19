'use strict';

/**
 * Tests for migration 065_aggregate_query_indexes (#2247)
 *
 * Verifies:
 * - All three indexes are created (idempotent via IF NOT EXISTS)
 * - EXPLAIN QUERY PLAN confirms index usage for the relevant queries
 *   and does not report a SCAN on a large table without an index
 * - down() removes all indexes
 */

const sqlite3 = require('sqlite3').verbose();
const migration = require('../../src/migrations/065_aggregate_query_indexes');

function createDb() {
  const sqlite = new sqlite3.Database(':memory:');

  const run = (sql, params = []) =>
    new Promise((resolve, reject) =>
      sqlite.run(sql, params, function (err) {
        if (err) return reject(err);
        resolve({ lastID: this.lastID, changes: this.changes });
      })
    );

  const query = (sql, params = []) =>
    new Promise((resolve, reject) =>
      sqlite.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)))
    );

  return { run, query, _sqlite: sqlite };
}

async function createSchema(db) {
  await db.run(`
    CREATE TABLE IF NOT EXISTS donations_store (
      id TEXT PRIMARY KEY,
      donor TEXT,
      recipient TEXT,
      amount_stroops INTEGER,
      amount_text TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      idempotency_key TEXT UNIQUE,
      stellar_tx_id TEXT UNIQUE,
      timestamp TEXT NOT NULL,
      status_updated_at TEXT,
      deleted_at TEXT,
      data TEXT NOT NULL
    )
  `);

  await db.run(`
    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT NOT NULL,
      category TEXT NOT NULL,
      action TEXT NOT NULL,
      severity TEXT NOT NULL,
      result TEXT NOT NULL,
      userId TEXT,
      requestId TEXT,
      ipAddress TEXT,
      resource TEXT,
      reason TEXT,
      details TEXT,
      integrityHash TEXT NOT NULL,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
}

describe('migration 065_aggregate_query_indexes (#2247)', () => {
  let db;

  beforeEach(async () => {
    db = createDb();
    await createSchema(db);
  });

  afterEach((done) => {
    db._sqlite.close(done);
  });

  test('up() is idempotent — running twice does not throw', async () => {
    await expect(migration.up(db)).resolves.not.toThrow();
    await expect(migration.up(db)).resolves.not.toThrow();
  });

  test('creates all three indexes', async () => {
    await migration.up(db);

    const rows = await db.query(
      `SELECT name FROM sqlite_master WHERE type='index' AND name IN (?, ?, ?)`,
      [
        'idx_donations_store_timestamp_deleted',
        'idx_audit_logs_timestamp_desc_id_desc',
        'idx_audit_logs_category_timestamp_id',
      ]
    );
    const names = rows.map((r) => r.name);
    expect(names).toContain('idx_donations_store_timestamp_deleted');
    expect(names).toContain('idx_audit_logs_timestamp_desc_id_desc');
    expect(names).toContain('idx_audit_logs_category_timestamp_id');
  });

  test('EXPLAIN QUERY PLAN uses idx_donations_store_timestamp_deleted for time-range aggregate', async () => {
    await migration.up(db);

    const plan = await db.query(
      `EXPLAIN QUERY PLAN
       SELECT * FROM donations_store
       WHERE timestamp >= '2024-01-01' AND timestamp < '2025-01-01'
         AND deleted_at IS NULL`,
      []
    );
    const detail = plan.map((r) => r.detail || r.Detail || Object.values(r).join(' ')).join(' ');
    expect(detail).toMatch(/idx_donations_store_timestamp_deleted/i);
    expect(detail).not.toMatch(/\bSCAN donations_store\b(?! USING)/i);
  });

  test('EXPLAIN QUERY PLAN uses idx_audit_logs_timestamp_desc_id_desc for default list sort', async () => {
    await migration.up(db);

    const plan = await db.query(
      `EXPLAIN QUERY PLAN
       SELECT * FROM audit_logs ORDER BY timestamp DESC, id DESC LIMIT 50`,
      []
    );
    const detail = plan.map((r) => r.detail || r.Detail || Object.values(r).join(' ')).join(' ');
    expect(detail).toMatch(/idx_audit_logs_timestamp_desc_id_desc/i);
  });

  test('EXPLAIN QUERY PLAN uses idx_audit_logs_category_timestamp_id for category-filtered list', async () => {
    await migration.up(db);

    const plan = await db.query(
      `EXPLAIN QUERY PLAN
       SELECT * FROM audit_logs
       WHERE category = 'auth'
       ORDER BY timestamp DESC, id DESC LIMIT 50`,
      []
    );
    const detail = plan.map((r) => r.detail || r.Detail || Object.values(r).join(' ')).join(' ');
    expect(detail).toMatch(/idx_audit_logs_category_timestamp_id/i);
  });

  test('down() removes all indexes created by this migration', async () => {
    await migration.up(db);
    await migration.down(db);

    const rows = await db.query(
      `SELECT name FROM sqlite_master WHERE type='index' AND name IN (?, ?, ?)`,
      [
        'idx_donations_store_timestamp_deleted',
        'idx_audit_logs_timestamp_desc_id_desc',
        'idx_audit_logs_category_timestamp_id',
      ]
    );
    expect(rows).toHaveLength(0);
  });
});
