'use strict';

/**
 * Migration 065: blocked_ips
 *
 * Moves the abuse-detection IP blocklist out of a per-instance JSON file and
 * into the shared database, so a block created on one replica applies to all
 * of them (#2211). Timestamps are epoch milliseconds. Expired rows are pruned
 * by RetentionService.runBlockedIpsRetention().
 */

exports.name = '065_blocked_ips';

exports.up = async (db) => {
  await db.run(`
    CREATE TABLE IF NOT EXISTS blocked_ips (
      id         TEXT PRIMARY KEY,
      ip         TEXT NOT NULL,
      reason     TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      created_by TEXT NOT NULL DEFAULT 'auto'
    )
  `);

  await db.run(`
    CREATE INDEX IF NOT EXISTS idx_blocked_ips_ip_expires ON blocked_ips(ip, expires_at)
  `);

  await db.run(`
    CREATE INDEX IF NOT EXISTS idx_blocked_ips_expires ON blocked_ips(expires_at)
  `);
};

exports.down = async (db) => {
  await db.run('DROP INDEX IF EXISTS idx_blocked_ips_expires');
  await db.run('DROP INDEX IF EXISTS idx_blocked_ips_ip_expires');
  await db.run('DROP TABLE IF EXISTS blocked_ips');
};
