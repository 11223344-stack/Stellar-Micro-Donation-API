/**
 * IP-based Abuse Detection and Auto-Blocking Service
 *
 * Unified abuse-detection service with pluggable detectors (rate, pattern,
 * velocity, anomaly). Detector state is backed by the shared rate-limit
 * store (Redis when configured) so counters are shared across instances.
 *
 * Tracks suspicious patterns per IP, auto-blocks repeat offenders.
 * Blocks are persisted in the shared `blocked_ips` table (migration 065) and
 * read through a short per-instance TTL cache (ABUSE_BLOCKLIST_CACHE_TTL_MS),
 * so a block created on one replica takes effect on every replica within the
 * TTL (#2211). A legacy JSON blocklist, if present, is imported once on first
 * start and renamed to `*.migrated`.
 * Admin API for management
 *
 * Threshold: 10 suspicious events in 1 hour → auto-block 24h
 */

const fs = require('fs');
const path = require('path');
const log = require('../utils/log');
const { v4: uuidv4 } = require('uuid');
const timerRegistry = require('../utils/timerRegistry');
const { readEnv } = require('../config/env');
const Database = require('../utils/database');
const { getRateLimitStore } = require('./rateLimitStores');

/**
 * Default location of the legacy JSON blocklist: `<repo>/data/blockedIps.json`.
 * From src/services/ the repository root is two levels up (#2210).
 */
const DEFAULT_LEGACY_BLOCKLIST_PATH = path.join(__dirname, '..', '..', 'data', 'blockedIps.json');

/**
 * Where releases before #2210 wrote the file by mistake (three levels up, i.e.
 * outside the repository; `/data/blockedIps.json` in the Docker image). Still
 * checked on first start so blocks written there are not lost.
 */
const PRE_2210_LEGACY_BLOCKLIST_PATH = path.join(__dirname, '..', '..', '..', 'data', 'blockedIps.json');

/**
 * Resolve the legacy JSON blocklist path: ABUSE_DB_PATH when set, otherwise
 * the repository's data directory.
 * @returns {string} absolute path
 */
function resolveLegacyBlocklistPath() {
  const configured = readEnv('ABUSE_DB_PATH');
  return configured ? path.resolve(configured) : DEFAULT_LEGACY_BLOCKLIST_PATH;
}

function isTestEnv() {
  return process.env.NODE_ENV === 'test' || process.env.NODE_ENV === 'testing';
}

/** Map a blocked_ips row to the in-memory block shape used by callers. */
function rowToBlock(row) {
  return {
    id: row.id,
    ip: row.ip,
    reason: row.reason,
    blockedAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
    createdBy: row.created_by,
  };
}

/**
 * Pluggable detector contract:
 *   { name, evaluate(context) -> { suspicious: boolean, reason?: string } }
 *
 * Detectors keep no per-instance state; counters live in the shared
 * rate-limit store so all pods observe the same values.
 */
class RateDetector {
  constructor(service) {
    this.service = service;
    this.name = 'rate';
  }

  async evaluate({ ip }) {
    if (!ip) return { suspicious: false };
    const key = `abuse:rate:${ip}`;
    const count = await this.service.incrementCounter(key, this.service.config.windowMs);
    return {
      suspicious: count >= this.service.config.suspiciousThreshold,
      reason: 'suspicious_threshold_exceeded'
    };
  }
}

class PatternDetector {
  constructor(service) {
    this.service = service;
    this.name = 'pattern';
  }

  async evaluate({ ip, pattern }) {
    if (!ip || !pattern) return { suspicious: false };
    const key = `abuse:pattern:${ip}:${pattern}`;
    const count = await this.service.incrementCounter(key, this.service.config.windowMs);
    return {
      suspicious: count >= this.service.config.patternThreshold,
      reason: `suspicious_pattern:${pattern}`
    };
  }
}

class VelocityDetector {
  constructor(service) {
    this.service = service;
    this.name = 'velocity';
  }

  async evaluate({ ip }) {
    if (!ip) return { suspicious: false };
    const key = `abuse:velocity:${ip}`;
    const count = await this.service.incrementCounter(key, this.service.config.velocityWindowMs);
    return {
      suspicious: count >= this.service.config.velocityThreshold,
      reason: 'velocity_threshold_exceeded'
    };
  }
}

class AnomalyDetector {
  constructor(service) {
    this.service = service;
    this.name = 'anomaly';
  }

  async evaluate({ ip, anomalyScore }) {
    if (!ip || typeof anomalyScore !== 'number') return { suspicious: false };
    return {
      suspicious: anomalyScore >= this.service.config.anomalyThreshold,
      reason: 'anomaly_threshold_exceeded'
    };
  }
}

class AbuseDetectionService {
  /**
   * @param {object} [options]
   * @param {boolean} [options.persist] Read/write the `blocked_ips` table.
   *   Defaults to true outside the test environment.
   * @param {number} [options.cacheTtlMs] Blocklist cache TTL in ms.
   * @param {string[]} [options.legacyPaths] Legacy JSON files to import once.
   */
  constructor(options = {}) {
    this.blockedIps = [];
    this.persist = options.persist !== undefined ? Boolean(options.persist) : !isTestEnv();
    const ttl = options.cacheTtlMs !== undefined
      ? options.cacheTtlMs
      : readEnv('ABUSE_BLOCKLIST_CACHE_TTL_MS');
    this.cacheTtlMs = Number.isFinite(ttl) && ttl >= 0 ? ttl : 10000;
    this.legacyPaths = options.legacyPaths
      || [...new Set([resolveLegacyBlocklistPath(), PRE_2210_LEGACY_BLOCKLIST_PATH])];

    this.lastRefreshAt = 0;
    this.refreshPromise = null;
    this.legacyImportPromise = null;
    this.pendingWrites = new Set();
    this.writeSeq = 0;

    this.config = {
      suspiciousThreshold: parseInt(process.env.ABUSE_SUSPICIOUS_THRESHOLD) || 10,
      windowMs: parseInt(process.env.ABUSE_WINDOW_MS) || 3600000, // 1h
      blockDurationMs: parseInt(process.env.ABUSE_BLOCK_DURATION_MS) || 86400000, // 24h
      cleanupInterval: 300000, // 5min
      patternThreshold: parseInt(process.env.ABUSE_PATTERN_THRESHOLD) || 5,
      velocityThreshold: parseInt(process.env.ABUSE_VELOCITY_THRESHOLD) || 30,
      velocityWindowMs: parseInt(process.env.ABUSE_VELOCITY_WINDOW_MS) || 60000, // 1min
      anomalyThreshold: parseFloat(process.env.ABUSE_ANOMALY_THRESHOLD) || 0.8
    };

    // Pluggable detectors — one service, many strategies.
    this.detectors = [
      new RateDetector(this),
      new PatternDetector(this),
      new VelocityDetector(this),
      new AnomalyDetector(this)
    ];
    this.trackedIPs = new Set();
    this.failureTracking = new Set();
    this.suspiciousIPs = new Set();

    this.startCleanup();
    log.info('ABUSE_DETECTION', 'Service initialized', {
      ...this.config,
      persist: this.persist,
      cacheTtlMs: this.cacheTtlMs,
    });
  }

  /**
   * Increment a counter in the shared rate-limit store (services/rateLimitStores).
   * Abuse detection only observes, so a store error is logged and treated as
   * "not suspicious" (fail-open) rather than failing the request.
   */
  async incrementCounter(key, windowMs) {
    try {
      return await getRateLimitStore().increment(key, windowMs);
    } catch (error) {
      log.error('ABUSE_DETECTION', 'Rate limit store error; counter skipped (fail-open)', {
        key,
        error: error.message,
      });
      return 0;
    }
  }

  // ── Persistence (blocked_ips table) ────────────────────────────────────────

  /** Track an in-flight write so refreshes wait for it. */
  trackWrite(promise) {
    this.writeSeq += 1;
    const tracked = promise
      .catch((error) => {
        log.error('ABUSE_DETECTION', 'Failed to persist blocklist change', { error: error.message });
      })
      .finally(() => this.pendingWrites.delete(tracked));
    this.pendingWrites.add(tracked);
    return tracked;
  }

  /** Resolve once every in-flight blocklist write has settled. */
  async flushWrites() {
    while (this.pendingWrites.size > 0) {
      await Promise.allSettled([...this.pendingWrites]);
    }
  }

  isCacheStale() {
    return Date.now() - this.lastRefreshAt >= this.cacheTtlMs;
  }

  /**
   * Reload active blocks from the database into the in-memory cache when the
   * cache is older than the TTL (or always, with force). Concurrent callers
   * share one query. On a database error the cached entries are kept.
   *
   * @param {{ force?: boolean }} [opts]
   * @returns {Promise<object[]>} the cached active blocks
   */
  async refreshBlocklist({ force = false } = {}) {
    if (!this.persist) return this.blockedIps;
    if (!force && !this.isCacheStale()) return this.blockedIps;
    if (this.refreshPromise) return this.refreshPromise;

    this.refreshPromise = (async () => {
      try {
        await this.importLegacyBlocklist();
        await this.flushWrites();
        const seqAtStart = this.writeSeq;
        const rows = await Database.query(
          `SELECT id, ip, reason, created_at, expires_at, created_by
             FROM blocked_ips
            WHERE expires_at > ?`,
          [Date.now()]
        );
        if (this.writeSeq === seqAtStart) {
          this.blockedIps = rows.map(rowToBlock);
          this.lastRefreshAt = Date.now();
        } else {
          // A local block/unblock raced the read; keep the local view and
          // reload on the next call.
          this.lastRefreshAt = 0;
        }
      } catch (error) {
        log.error('ABUSE_DETECTION', 'Failed to refresh blocklist; serving cached entries', {
          error: error.message,
        });
        // Back off for one TTL so a database outage is not queried per request.
        this.lastRefreshAt = Date.now();
      } finally {
        this.refreshPromise = null;
      }
      return this.blockedIps;
    })();
    return this.refreshPromise;
  }

  /**
   * One-time import of a legacy JSON blocklist into `blocked_ips`. Active
   * entries are inserted (INSERT OR IGNORE, so concurrent instances do not
   * duplicate them) and the file is renamed to `<file>.migrated`.
   * Runs at most once per process.
   */
  importLegacyBlocklist() {
    if (!this.persist) return Promise.resolve(0);
    if (!this.legacyImportPromise) {
      this.legacyImportPromise = (async () => {
        let imported = 0;
        for (const file of this.legacyPaths) {
          imported += await this.importLegacyFile(file);
        }
        return imported;
      })();
    }
    return this.legacyImportPromise;
  }

  async importLegacyFile(file) {
    let raw;
    try {
      // eslint-disable-next-line security/detect-non-literal-fs-filename
      raw = await fs.promises.readFile(file, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') {
        log.error('ABUSE_DETECTION', 'Cannot read legacy blocklist', { file, error: error.message });
      }
      return 0;
    }

    let entries;
    try {
      entries = JSON.parse(raw);
    } catch (error) {
      log.error('ABUSE_DETECTION', 'Legacy blocklist is not valid JSON; skipped', { file, error: error.message });
      return 0;
    }
    if (!Array.isArray(entries)) entries = [];

    const now = Date.now();
    let imported = 0;
    try {
      for (const entry of entries) {
        if (!entry || !entry.ip || !(Number(entry.expiresAt) > now)) continue;
        const blockedAt = Number(entry.blockedAt) || now;
        await Database.run(
          `INSERT OR IGNORE INTO blocked_ips (id, ip, reason, created_at, expires_at, created_by)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [
            entry.id || `legacy:${entry.ip}:${blockedAt}`,
            entry.ip,
            entry.reason || null,
            blockedAt,
            Number(entry.expiresAt),
            'legacy-import',
          ]
        );
        imported += 1;
      }
    } catch (error) {
      log.error('ABUSE_DETECTION', 'Failed to import legacy blocklist; will retry on next start', {
        file,
        error: error.message,
      });
      return imported;
    }

    try {
      // eslint-disable-next-line security/detect-non-literal-fs-filename
      await fs.promises.rename(file, `${file}.migrated`);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        log.warn('ABUSE_DETECTION', 'Imported legacy blocklist but could not rename it', {
          file,
          error: error.message,
        });
      }
    }
    log.info('ABUSE_DETECTION', 'Imported legacy JSON blocklist into blocked_ips', { file, imported });
    return imported;
  }

  persistBlock(block) {
    if (!this.persist) return Promise.resolve();
    return this.trackWrite(Database.run(
      `INSERT INTO blocked_ips (id, ip, reason, created_at, expires_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [block.id, block.ip, block.reason || null, block.blockedAt, block.expiresAt, block.createdBy || 'auto']
    ));
  }

  /**
   * Delete every block row for an IP.
   * @returns {Promise<number>} rows deleted
   */
  deleteBlocks(ip) {
    if (!this.persist) return Promise.resolve(0);
    let changes = 0;
    return this.trackWrite(
      Database.run('DELETE FROM blocked_ips WHERE ip = ?', [ip]).then((result) => {
        changes = (result && result.changes) || 0;
      })
    ).then(() => changes);
  }

  removeLocal(ip) {
    const beforeCount = this.blockedIps.length;
    this.blockedIps = this.blockedIps.filter(b => b.ip !== ip);
    return this.blockedIps.length < beforeCount;
  }

  /**
   * Track a suspicious event for IP.
   * Runs every pluggable detector; auto-blocks when any detector fires.
   */
  async trackSuspicious(ip, context = {}) {
    if (!ip) return false;
    // Never auto-block in test environment — tests generate expected 4xx responses
    if (process.env.NODE_ENV === 'test' || process.env.NODE_ENV === 'testing') return false;

    const ctx = { ip, ...context };

    for (const detector of this.detectors) {
      let result;
      try {
        result = await detector.evaluate(ctx);
      } catch (error) {
        log.error('ABUSE_DETECTION', `Detector ${detector.name} failed`, error);
        continue;
      }
      if (result && result.suspicious) {
        this.suspiciousIPs.add(ip);
        log.warn('ABUSE_DETECTION', 'Suspicious event tracked', {
          ip,
          detector: detector.name,
          reason: result.reason
        });
        return this.autoBlock(ip, result.reason || detector.name);
      }
    }
    return false;
  }

  async trackRequest(ip) {
    if (!ip) return false;
    this.trackedIPs.add(ip);
    return this.trackSuspicious(ip);
  }

  async trackFailure(ip, reason) {
    if (!ip) return false;
    this.failureTracking.add(ip);
    return this.trackSuspicious(ip, { pattern: reason });
  }

  async isSuspicious(ip) {
    return this.suspiciousIPs.has(ip) || this.isBlocked(ip);
  }

  getStats() {
    return {
      suspiciousIPs: this.suspiciousIPs.size,
      trackedIPs: this.trackedIPs.size,
      failureTracking: this.failureTracking.size,
      sharedStore: Boolean(getRateLimitStore())
    };
  }

  /**
   * Auto-block IP if not already blocked. The block applies to this instance
   * immediately and is written to `blocked_ips` for the other instances.
   */
  autoBlock(ip, reason, createdBy = 'auto') {
    const now = Date.now();
    const existing = this.blockedIps.find(b => b.ip === ip && b.expiresAt > now);
    if (existing) return true;

    const block = {
      id: uuidv4(),
      ip,
      reason,
      blockedAt: now,
      expiresAt: now + this.config.blockDurationMs,
      createdBy,
    };

    this.blockedIps.push(block);
    this.persistBlock(block);

    log.error('ABUSE_DETECTION', 'IP AUTO-BLOCKED', {
      ip,
      reason,
      expiresAt: new Date(block.expiresAt).toISOString()
    });

    // Alert (extend for email if nodemailer used)
    this.sendBlockAlert(ip, reason);

    return true;
  }

  /**
   * Check if IP is currently blocked, using the cached blocklist. Triggers a
   * background refresh when the cache is stale. Use isBlockedFresh() where the
   * caller can await.
   */
  isBlocked(ip) {
    if (!ip) return false;
    if (this.persist && this.isCacheStale()) {
      this.refreshBlocklist().catch(() => {});
    }
    const now = Date.now();
    return this.blockedIps.some(b => b.ip === ip && b.expiresAt > now);
  }

  /**
   * Like isBlocked(), but first reloads the blocklist when the cache is older
   * than the TTL, so blocks created on other instances apply within the TTL.
   * @returns {Promise<boolean>}
   */
  async isBlockedFresh(ip) {
    if (!ip) return false;
    await this.refreshBlocklist();
    return this.isBlocked(ip);
  }

  /**
   * Get active blocked IPs for admin (from the cache; call
   * refreshBlocklist({ force: true }) first for the shared view).
   */
  getBlocked() {
    const now = Date.now();
    return this.blockedIps
      .filter(b => b.expiresAt > now)
      .sort((a, b) => b.blockedAt - a.blockedAt);
  }

  /**
   * Unblock IP (admin), synchronously against the cache. The database delete
   * runs in the background; use removeBlock() to await it.
   */
  unblock(ip) {
    const removed = this.removeLocal(ip);
    this.deleteBlocks(ip);
    if (removed) {
      log.info('ABUSE_DETECTION', 'IP manually unblocked', { ip });
    }
    return removed;
  }

  /**
   * Unblock IP (admin) on every instance: removes it from the cache and
   * deletes its rows from `blocked_ips`.
   * @returns {Promise<boolean>} true if the IP was blocked here or in the DB
   */
  async removeBlock(ip) {
    const removed = this.removeLocal(ip);
    const deleted = await this.deleteBlocks(ip);
    const unblocked = removed || deleted > 0;
    if (unblocked) {
      log.info('ABUSE_DETECTION', 'IP manually unblocked', { ip });
    }
    return unblocked;
  }

  sendBlockAlert(ip, reason) {
    // Log alert; extend with email via nodemailer if configured
    log.error('ABUSE_ALERT', 'AUTO-BLOCK ALERT', { ip, reason });
  }

  /**
   * Drop expired blocks from the in-memory cache. Expired database rows are
   * deleted by RetentionService.runBlockedIpsRetention().
   */
  cleanup() {
    const now = Date.now();
    this.blockedIps = this.blockedIps.filter(b => b.expiresAt > now);
    log.debug('ABUSE_DETECTION', 'Cleanup complete');
  }

  startCleanup() {
    if (!isTestEnv()) {
      this.cleanupTimer = timerRegistry.createInterval(
        () => this.cleanup(),
        this.config.cleanupInterval,
        'abuse-detection-cleanup'
      );
      this.cleanupTimer.unref();
    }
  }

  stop() {
    if (this.cleanupTimer) {
      this.cleanupTimer.clear();
      this.cleanupTimer = null;
    }
  }
}

// Singleton
const abuseDetectionService = new AbuseDetectionService();

module.exports = abuseDetectionService;
module.exports.AbuseDetectionService = AbuseDetectionService;
module.exports.resolveLegacyBlocklistPath = resolveLegacyBlocklistPath;
module.exports.DEFAULT_LEGACY_BLOCKLIST_PATH = DEFAULT_LEGACY_BLOCKLIST_PATH;
module.exports.PRE_2210_LEGACY_BLOCKLIST_PATH = PRE_2210_LEGACY_BLOCKLIST_PATH;
