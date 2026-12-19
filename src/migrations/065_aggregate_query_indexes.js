'use strict';

/**
 * Migration 065: Composite indexes for aggregate and list endpoints (#2247)
 *
 * Covers the queries that showed full-table scans under EXPLAIN QUERY PLAN
 * on a seeded database:
 *
 * 1. donations_store(timestamp, deleted_at)
 *    StatsService.getDonorStats / getRecipientStats filter:
 *      WHERE timestamp >= ? AND timestamp < ? AND deleted_at IS NULL
 *    Without this index SQLite scans the entire table then filters.
 *
 * 2. audit_logs(timestamp DESC, id DESC)
 *    AuditLogService list endpoint default sort:
 *      ORDER BY timestamp DESC, id DESC
 *    The existing idx_audit_logs_timestamp is a single-column ASC index;
 *    it cannot satisfy a DESC sort on (timestamp, id) without a temp B-tree.
 *
 * 3. audit_logs(category, timestamp DESC, id DESC)
 *    AuditLogService category-filtered list:
 *      WHERE category = ? ... ORDER BY timestamp DESC, id DESC
 *
 * Verify with (replace <table> and <query> as appropriate):
 *   EXPLAIN QUERY PLAN
 *   SELECT * FROM donations_store
 *   WHERE timestamp >= '2024-01-01' AND timestamp < '2025-01-01'
 *     AND deleted_at IS NULL;
 *   -- Expected: SEARCH donations_store USING INDEX idx_donations_store_timestamp_deleted
 *
 *   EXPLAIN QUERY PLAN
 *   SELECT * FROM audit_logs ORDER BY timestamp DESC, id DESC LIMIT 50;
 *   -- Expected: SCAN audit_logs USING INDEX idx_audit_logs_timestamp_desc_id_desc
 *
 *   EXPLAIN QUERY PLAN
 *   SELECT * FROM audit_logs WHERE category = 'auth'
 *   ORDER BY timestamp DESC, id DESC LIMIT 50;
 *   -- Expected: SEARCH audit_logs USING INDEX idx_audit_logs_category_timestamp_id
 */
exports.name = '065_aggregate_query_indexes';

exports.up = async (db) => {
  // Covers StatsService time-range aggregate scans with soft-delete filter.
  await db.run(`
    CREATE INDEX IF NOT EXISTS idx_donations_store_timestamp_deleted
    ON donations_store(timestamp, deleted_at)
  `);

  // Covers the audit log default list sort (timestamp DESC, id DESC).
  await db.run(`
    CREATE INDEX IF NOT EXISTS idx_audit_logs_timestamp_desc_id_desc
    ON audit_logs(timestamp DESC, id DESC)
  `);

  // Covers category-filtered audit log list queries sorted by timestamp DESC, id DESC.
  await db.run(`
    CREATE INDEX IF NOT EXISTS idx_audit_logs_category_timestamp_id
    ON audit_logs(category, timestamp DESC, id DESC)
  `);
};

exports.down = async (db) => {
  await db.run('DROP INDEX IF EXISTS idx_donations_store_timestamp_deleted');
  await db.run('DROP INDEX IF EXISTS idx_audit_logs_timestamp_desc_id_desc');
  await db.run('DROP INDEX IF EXISTS idx_audit_logs_category_timestamp_id');
};
