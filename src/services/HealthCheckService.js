/**
 * Health Check Service - Dependency Status Layer
 *
 * RESPONSIBILITY: Checks the health of all critical dependencies
 * OWNER: Backend Team
 * DEPENDENCIES: Database, StellarService, IdempotencyService, PriceOracleService
 *
 * Performs bounded-time checks against each dependency and aggregates
 * results into a structured health report used by the health endpoints.
 */

const Database = require('../utils/database');
const priceOracle = require('./PriceOracleService');
const geoBlock = require('../middleware/geoBlock');

/** Maximum time (ms) allowed for any single dependency check */
const DEPENDENCY_TIMEOUT_MS = 400;

/** How long (ms) an aggregated health result is cached to absorb probe storms */
const HEALTH_CACHE_TTL_MS = 2000;

/** Cached aggregated health result and its expiry timestamp */
let cachedHealth = null;
let cachedHealthExpiresAt = 0;

/** How long (ms) a successful signing probe result is cached */
const SIGNING_CACHE_TTL_MS = 60000;

/** How long (ms) a failed signing probe result is cached to avoid hammering KMS */
const SIGNING_FAILURE_CACHE_TTL_MS = 5000;

/** Cached signing probe result and its expiry timestamp */
let cachedSigning = null;
let cachedSigningExpiresAt = 0;

/**
 * Run a single dependency check with a hard timeout.
 *
 * @param {string} name - Human-readable dependency name (used in logs)
 * @param {Function} checkFn - Async function that resolves on success
 * @returns {Promise<{status: string, responseTime: number, error?: string}>}
 */
async function runCheck(name, checkFn) {
  const start = Date.now();
  try {
    await Promise.race([
      checkFn(),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`${name} check timed out after ${DEPENDENCY_TIMEOUT_MS}ms`)), DEPENDENCY_TIMEOUT_MS) // eslint-disable-line local/no-bare-timers
      ),
    ]);
    return { status: 'healthy', responseTime: Date.now() - start };
  } catch (err) {
    return { status: 'unhealthy', responseTime: Date.now() - start, error: err.message };
  }
}

/**
 * Check SQLite database connectivity by running a lightweight query.
 *
 * @returns {Promise<{status: string, responseTime: number, error?: string}>}
 */
async function checkDatabase() {
  const result = await runCheck('database', () => Database.get('SELECT 1 as ok'));
  return {
    ...result,
    pool: Database.getPoolMetrics(),
    performance: Database.getPerformanceMetrics(),
  };
}

/**
 * Check Stellar Horizon reachability.
 * Uses the stellarService instance to verify the network is reachable.
 * In mock mode this always resolves immediately.
 *
 * @param {Object} stellarService - StellarService or MockStellarService instance
 * @returns {Promise<{status: string, responseTime: number, network?: string, horizonUrl?: string, circuitBreaker?: Object, error?: string}>}
 */
async function checkStellar(stellarService) {
  const result = await runCheck('stellar', async () => {
    // Both real and mock services expose getNetwork() and getHorizonUrl()
    // For the real service we do a lightweight server root fetch via the SDK server object;
    // for the mock we just confirm the service is instantiated.
    if (stellarService.server && typeof stellarService.server.root === 'function') {
      await stellarService.server.root();
    }
    // MockStellarService has no .server.root — presence of getNetwork() is enough
  });

  return {
    ...result,
    network: stellarService.getNetwork ? stellarService.getNetwork() : undefined,
    environment: stellarService.getEnvironment ? stellarService.getEnvironment().name : undefined,
    horizonUrl: stellarService.getHorizonUrl ? stellarService.getHorizonUrl() : undefined,
    circuitBreaker: stellarService.circuitBreaker
      ? stellarService.circuitBreaker.getStatus()
      : undefined,
  };
}

/**
 * Check that the SQLite database is writable (the single writer is available).
 * Runs a lightweight write probe inside a transaction that is always rolled back,
 * so no persistent state is modified.
 *
 * @returns {Promise<{status: string, responseTime: number, error?: string}>}
 */
async function checkDatabaseWritable() {
  return runCheck('databaseWritable', async () => {
    if (typeof Database.run !== 'function') {
      throw new Error('Database writer unavailable');
    }
    await Database.run('BEGIN IMMEDIATE');
    try {
      await Database.run('CREATE TABLE IF NOT EXISTS _health_write_probe (id INTEGER PRIMARY KEY, checked_at TEXT)');
      await Database.run('INSERT INTO _health_write_probe (checked_at) VALUES (?)', [new Date().toISOString()]);
    } finally {
      try {
        await Database.run('ROLLBACK');
      } catch (rollbackErr) {
        // Ignore rollback errors; the probe result is what matters
      }
    }
  });
}

/**
 * Check for pending database migrations.
 * Reuses the migration runner's status logic when available.
 *
 * @returns {Promise<{status: string, responseTime: number, pending?: number, error?: string}>}
 */
async function checkMigrations() {
  const result = await runCheck('migrations', async () => {
    let migrationRunner;
    try {
      migrationRunner = require('../utils/migrationRunner');
    } catch (err) {
      // Migration runner not present — nothing to check
      return;
    }

    if (typeof migrationRunner.getPendingMigrations === 'function') {
      const pending = await migrationRunner.getPendingMigrations();
      if (Array.isArray(pending) && pending.length > 0) {
        throw new Error(`${pending.length} pending migration(s)`);
      }
      return;
    }

    if (typeof migrationRunner.getStatus === 'function') {
      const status = await migrationRunner.getStatus();
      const pending = status && (status.pending || status.pendingMigrations);
      if (Array.isArray(pending) && pending.length > 0) {
        throw new Error(`${pending.length} pending migration(s)`);
      }
      return;
    }

    if (typeof migrationRunner.hasPendingMigrations === 'function') {
      const hasPending = await migrationRunner.hasPendingMigrations();
      if (hasPending) {
        throw new Error('Pending migrations detected');
      }
    }
  });

  return result;
}

/**
 * Check that the configured signing provider (KMS or local key) can sign.
 * Performs a cached test signature. Successful results are cached for
 * SIGNING_CACHE_TTL_MS; failures are cached briefly to avoid hammering KMS.
 *
 * @returns {Promise<{status: string, responseTime: number, cached?: boolean, error?: string}>}
 */
async function checkSigningProvider() {
  const now = Date.now();
  if (cachedSigning && now < cachedSigningExpiresAt) {
    return { ...cachedSigning, cached: true };
  }

  const result = await runCheck('signing', async () => {
    let signingService;
    try {
      signingService = require('./SigningService');
    } catch (err) {
      throw new Error(`Signing provider unavailable: ${err.message}`);
    }

    if (typeof signingService.testSignature === 'function') {
      await signingService.testSignature();
      return;
    }
    if (typeof signingService.signTestTransaction === 'function') {
      await signingService.signTestTransaction();
      return;
    }
    if (typeof signingService.sign === 'function') {
      await signingService.sign('health-check-probe');
      return;
    }
    throw new Error('Signing provider does not expose a test signature method');
  });

  cachedSigning = result;
  cachedSigningExpiresAt = now + (result.status === 'healthy' ? SIGNING_CACHE_TTL_MS : SIGNING_FAILURE_CACHE_TTL_MS);

  return result;
}

/**
 * Check Horizon reachability with a bounded timeout.
 * A Horizon outage is reported as 'degraded' rather than 'unhealthy' so that
 * readiness does not fail solely because Horizon is unreachable.
 *
 * @param {Object} stellarService - StellarService or MockStellarService instance
 * @returns {Promise<{status: string, responseTime: number, error?: string}>}
 */
async function checkHorizon(stellarService) {
  const result = await runCheck('horizon', async () => {
    if (stellarService && stellarService.server && typeof stellarService.server.root === 'function') {
      await stellarService.server.root();
    }
  });

  if (result.status === 'unhealthy') {
    return { ...result, status: 'degraded' };
  }
  return result;
}

/**
 * Check idempotency service by verifying the idempotency_keys table is accessible.
 * Uses a lightweight query to avoid schema-version dependencies.
 *
 * @returns {Promise<{status: string, responseTime: number, error?: string}>}
 */
async function checkIdempotency() {
  return runCheck('idempotency', () =>
    Database.get('SELECT COUNT(*) as count FROM idempotency_keys')
  );
}

/**
 * Check network status via NetworkStatusService
 * @param {Object} networkStatusService - NetworkStatusService instance
 * @returns {Promise<{status: string, responseTime: number, networkStatus?: string, error?: string}>}
 */
async function checkNetworkStatus(networkStatusService) {
  const result = await runCheck('network', async () => {
    if (networkStatusService && typeof networkStatusService.getStatus === 'function') {
      const status = networkStatusService.getStatus();
      // Network status is informational, not critical
      return status;
    }
  });

  return {
    ...result,
    networkStatus: result.status === 'healthy' ? 'unknown' : undefined,
  };
}

/**
 * Check geo-blocking (MaxMind database) status.
 * Non-critical by default: a missing database degrades geo-blocking but does
 * not take the API down. When GEO_STRICT_MODE is enabled a missing database is
 * treated as unhealthy so the instance is pulled from traffic.
 *
 * @returns {Promise<{status: string, responseTime: number, enabled?: boolean, strictMode?: boolean, databaseLoaded?: boolean, error?: string}>}
 */
async function checkGeoBlocking() {
  const result = await runCheck('geoBlocking', async () => {
    const status = geoBlock.getGeoBlockStatus();
    if (!status.enabled) {
      return;
    }
    if (!status.databaseLoaded) {
      throw new Error('MaxMind database not found');
    }
  });

  let status = geoBlock.getGeoBlockStatus();
  if (result.status === 'unhealthy' && !status.strictMode) {
    // Fail open: geo-blocking is degraded, not fatal
    status = { ...status, status: 'degraded' };
    return { ...result, ...status, status: 'degraded' };
  }

  return { ...result, ...status };
}

/**
 * Aggregate all dependency checks and compute an overall status.
 *
 * Overall rules:
 *  - "healthy"   → all dependencies healthy
 *  - "degraded"  → some dependencies unhealthy (non-critical)
 *  - "unhealthy" → database is unhealthy (critical dependency)
 *
 * @param {Object} stellarService - StellarService or MockStellarService instance
 * @param {Object} [networkStatusService] - Optional NetworkStatusService instance
 * @param {Object} [scheduler] - Optional RecurringDonationScheduler instance
 * @param {boolean} [verbose=false] - Include detailed dependency info (admin only)
 * @returns {Promise<{status: string, dependencies: Object, timestamp: string}>}
 */
async function getFullHealth(stellarService, networkStatusService, scheduler, verbose = false) {
  // Serve a cached result when fresh to protect dependencies from probe storms
  const now = Date.now();
  if (cachedHealth && now < cachedHealthExpiresAt) {
    return cachedHealth;
  }

  // Call through module.exports so Jest spies can intercept individual checks
  const self = module.exports;
  const checks = [
    self.checkDatabase(),
    self.checkStellar(stellarService),
    self.checkIdempotency(),
    self.checkGeoBlocking(),
  ];

  if (networkStatusService) {
    checks.push(self.checkNetworkStatus(networkStatusService));
  }

  const [database, stellar, idempotency, geoBlocking, network] = await Promise.all(checks);

  const dependencies = { database, stellar, idempotency, geoBlocking };
  if (network) {
    dependencies.network = network;
  }

  // Include scheduler health if scheduler is provided
  if (scheduler && typeof scheduler.getSchedulerHealth === 'function') {
    dependencies.scheduler = scheduler.getSchedulerHealth();
  }

  let status;
  if (database.status === 'unhealthy') {
    status = 'unhealthy';
  } else if (stellar.status === 'unhealthy') {
    // Stellar is a critical dependency for a donation API — treat as unhealthy
    status = 'unhealthy';
  } else if (idempotency.status === 'unhealthy') {
    status = 'degraded';
  } else if (geoBlocking.status === 'unhealthy') {
    // Only reachable when GEO_STRICT_MODE is enabled and the DB is missing
    status = 'unhealthy';
  } else if (geoBlocking.status === 'degraded') {
    status = 'degraded';
  } else if (dependencies.scheduler && dependencies.scheduler.status === 'unhealthy') {
    status = 'degraded';
  } else {
    status = 'healthy';
  }

  const response = { status, dependencies, timestamp: new Date().toISOString() };

  // Which source (CoinGecko or the Stellar DEX orderbook) is backing the
  // currently cached XLM rates. Reads cached state only — no network call.
  try {
    response.priceOracle = priceOracle.getPriceSourceStatus();
  } catch (err) {
    response.priceOracle = { source: 'unknown', error: err.message };
  }

  // Only include detailed diagnostics if verbose mode is enabled
  if (verbose) {
    // Expose Horizon connection pool health when verbose
    if (stellarService && typeof stellarService.getPoolStatus === 'function') {
      response.horizonPool = stellarService.getPoolStatus();
    }

    // Expose queue depth as a diagnostic signal
    try {
      const { getQueueDepth } = require('../utils/queuedDonationHandler');
      const queueDepth = await getQueueDepth();
      response.pendingDonations = queueDepth;
    } catch (err) {
      // Ignore errors fetching queue depth; it's not critical to health
    }
  }

  // Cache the aggregated result to absorb probe storms
  cachedHealth = response;
  cachedHealthExpiresAt = Date.now() + HEALTH_CACHE_TTL_MS;

  return response;
}

/**
 * Reduce a full health result to the public shape (#2118).
 *
 * Anonymous callers get only the overall status, the timestamp and each
 * dependency's status. Horizon URLs, network details, circuit-breaker state,
 * pool metrics and raw error messages are admin-only.
 *
 * @param {{status: string, timestamp: string, dependencies: Object}} result
 * @returns {{status: string, timestamp: string, dependencies: Object<string, {status: string}>}}
 */
function toPublicHealth(result) {
  const dependencies = {};
  for (const [name, dep] of Object.entries(result.dependencies || {})) {
    dependencies[name] = { status: dep.status };
  }
  return { status: result.status, timestamp: result.timestamp, dependencies };
}

/**
 * Liveness check — confirms the process is alive.
 * Never checks external dependencies; always returns healthy.
 * Must stay synchronous and dependency-free so that a liveness probe
 * cannot fail (and trigger a container restart) during a dependency outage.
 *
 * @returns {{status: string, timestamp: string}}
 */
function getLiveness() {
  return { status: 'alive', timestamp: new Date().toISOString() };
}

/**
 * Readiness check — confirms all dependencies are reachable.
 * Returns the same shape as getFullHealth but is used specifically
 * to signal whether the instance should receive traffic.
 *
 * @param {Object} stellarService
 * @param {Object} [networkStatusService] - Optional NetworkStatusService instance
 * @param {Object} [scheduler] - Optional RecurringDonationScheduler instance
 * @returns {Promise<{ready: boolean, status: string, dependencies: Object, timestamp: string}>}
 */
async function getReadiness(stellarService, networkStatusService, scheduler) {
  const self = module.exports;
  const [database, databaseWritable, migrations, signing, horizon] = await Promise.all([
    self.checkDatabase(),
    self.checkDatabaseWritable(),
    self.checkMigrations(),
    self.checkSigningProvider(),
    self.checkHorizon(stellarService),
  ]);

  const dependencies = {
    database,
    databaseWritable,
    migrations,
    signing,
    horizon,
  };

  const dbUnavailable = database.status === 'unhealthy' || databaseWritable.status === 'unhealthy';
  const migrationsPending = migrations.status === 'unhealthy';
  const signingUnavailable = signing.status === 'unhealthy';
  const horizonDegraded = horizon.status === 'degraded' || horizon.status === 'unhealthy';

  const ready = !(dbUnavailable || migrationsPending || signingUnavailable);

  let status;
  if (!ready) {
    status = 'unhealthy';
  } else if (horizonDegraded) {
    status = 'degraded';
  } else {
    status = 'healthy';
  }

  return {
    ready,
    status,
    degraded: horizonDegraded,
    dependencies,
    timestamp: new Date().toISOString(),
  };
}

module.exports = {
  DEPENDENCY_TIMEOUT_MS,
  HEALTH_CACHE_TTL_MS,
  SIGNING_CACHE_TTL_MS,
  SIGNING_FAILURE_CACHE_TTL_MS,
  runCheck,
  checkDatabase,
  checkDatabaseWritable,
  checkMigrations,
  checkSigningProvider,
  checkHorizon,
  checkStellar,
  checkIdempotency,
  checkNetworkStatus,
  checkGeoBlocking,
  getFullHealth,
  toPublicHealth,
  getLiveness,
  getReadiness,
};
