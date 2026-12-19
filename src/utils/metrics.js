/**
 * Metrics Utility - Prometheus Instrumentation
 *
 * RESPONSIBILITY: Define and export all Prometheus metrics for the application
 * OWNER: Platform Team
 * DEPENDENCIES: prom-client
 *
 * Metrics exposed:
 * - http_request_duration_seconds: histogram of request latency (method, route, status_code)
 * - stellar_donations_total: counter of Stellar donation operations (status: sent|failed|pending)
 * - nodejs_* / process_* default metrics (via prom-client collectDefaultMetrics)
 *
 * Security: no PII or sensitive values are used as label values.
 *
 * ─── Label cardinality policy (#2276) ────────────────────────────────────────
 * Labels MUST be bounded: only fixed enums, booleans, small numeric buckets or
 * route templates are allowed. Never use unbounded identifiers (webhookId,
 * apiKeyId, wallet address, transaction hash, raw request path, file paths with
 * params, free-form error messages) as label values. See
 * docs/observability-implementation.md for the full policy.
 *
 * Metric inventory and allowed label values:
 * - webhook_email_notifications_total            [result: sent|failed|skipped]
 * - nodejs_heap_size_limit_bytes                 (no labels)
 * - stellar_scheduler_lag_seconds                (no labels)
 * - stellar_transaction_sync_lag_seconds         (no labels)
 * - http_request_duration_seconds                [method: GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS,
 *                                                  route: route template e.g. /api/v1/donations/:id,
 *                                                  status_code: 200|201|400|401|403|404|409|429|500|503]
 * - stellar_donations_total                      [status: sent|failed|pending]
 * - stellar_recurring_donations_due_total        (no labels)
 * - stellar_recurring_donations_executed_total   [status: success|failure]
 * - stellar_recurring_donations_execution_duration_seconds (no labels)
 * - stellar_recurring_donations_suspended_total  (no labels)
 * - stellar_recurring_donations_active_count     (no labels)
 * - recurring_donations_skipped_total            [reason: in_progress|network_degraded|scheduler_paused]
 * - horizon_pool_size                            (no labels)
 * - horizon_pool_healthy_count                   (no labels)
 * - horizon_pool_unhealthy_count                 (no labels)
 * - horizon_pool_cooldown_events_total           (no labels)
 * - horizon_pool_recovery_events_total           (no labels)
 * - horizon_pool_acquire_duration_seconds        (no labels)
 * - sqlite_writer_queue_depth                    (no labels)
 * - sqlite_writer_wait_seconds                   (no labels)
 * - stellar_memo_collisions_total                [attempt: 1|2|3, outcome: retry|failed|resolved]
 * - leaderboard_cache_lookups_total              [result: hit|miss]
 * - leaderboard_compute_duration_seconds         (no labels)
 * - process_unhandled_rejections_total           (no labels)
 * - legacy_path_requests_total                   [path: route template, api_key: 'anonymous'|'authenticated']
 * - best_effort_failures_total                   [site: static call-site identifier]
 * - request_timeouts_total                       [route: route template, timeout_ms: configured budget]
 * - legacy_api_key_usage_total                   (no labels — per-key ids removed)
 * - auth_validation_errors_total                 [reason: db_error|timeout|pool_exhausted|unknown]
 * - auth_failures_total                          [reason: missing_key|invalid_key]
 * - scheduler_lock_acquisitions_total            [status: acquired|contested|failed]
 * - scheduler_lock_releases_total                (no labels)
 * - stream_connections_active                    [transport: sse|ws_balances|ws_graphql]
 * - stream_connections_rejected_total            [transport: sse|ws_balances|ws_graphql]
 * - stellar_mode                                 [mode: mock|testnet|public]
 * - db_errors_total                              [sqlite_code: SQLITE_*|UNKNOWN, category: enum,
 *                                                  operation: SELECT|INSERT|UPDATE|DELETE|OTHER]
 * - rate_limit_store_fallback_total              [reason: enum]
 * - bounded_cache_entries                        [cache: static cache name]
 * - api_key_cache_lookups_total                  [result: hit|miss]
 * - sqlite_integrity_ok                          (no labels)
 * - sqlite_integrity_check_last_run_timestamp_seconds (no labels)
 */

const client = require('prom-client');
const v8 = require('v8');

// Use a dedicated registry so tests can reset state cleanly
const registry = new client.Registry();

const webhookEmailNotificationsTotal = new client.Counter({
  name: 'webhook_email_notifications_total',
  help: 'Total webhook email notifications by delivery result',
  labelNames: ['result'],
  registers: [registry],
});

// Collect default Node.js / process metrics (memory, CPU, event loop lag, etc.)
if (process.env.NODE_ENV !== 'test' && process.env.NODE_ENV !== 'testing') {
  client.collectDefaultMetrics({ register: registry });
}

/**
 * Gauge: V8 heap size limit in bytes, read from v8.getHeapStatistics() at
 * scrape time. prom-client's default metrics do not expose this value, and the
 * HighMemoryUsage alert (monitoring/prometheus-alerts.yml) depends on it.
 * @type {client.Gauge}
 */
const heapSizeLimitBytes = new client.Gauge({
  name: 'nodejs_heap_size_limit_bytes',
  help: 'V8 heap size limit in bytes',
  registers: [registry],
  collect() {
    this.set(v8.getHeapStatistics().heap_size_limit);
  },
});

/**
 * Lag gauges (#1968).
 *
 * The values are computed at scrape time from persistent state rather than
 * written on each tick. A scheduler that is stuck (for example because leader
 * election throws before the tick does any work) therefore still shows lag that
 * keeps growing. The database is required lazily so this module has no load-time
 * dependency on it.
 */

/**
 * Seconds elapsed between an ISO timestamp and now. Returns 0 for a missing or
 * unparseable value so that "nothing to measure" never reports as lag.
 * @param {string|null|undefined} isoTimestamp
 * @param {number} [nowMs=Date.now()]
 * @returns {number}
 */
function secondsSince(isoTimestamp, nowMs = Date.now()) {
  if (!isoTimestamp) return 0;
  const sinceMs = Date.parse(isoTimestamp);
  if (Number.isNaN(sinceMs)) return 0;
  return Math.max(0, (nowMs - sinceMs) / 1000);
}

/** Lag of the oldest due, active recurring donation (seconds). */
async function readSchedulerLag() {
  const Database = require('./database');
  const { SCHEDULE_STATUS } = require('../constants');
  const row = await Database.get(
    `SELECT MIN(nextExecutionDate) AS oldest
       FROM recurring_donations
      WHERE status = ? AND nextExecutionDate <= ?`,
    [SCHEDULE_STATUS.ACTIVE, new Date().toISOString()]
  );
  return secondsSince(row ? row.oldest : null);
}

/** Age of the least recently synced monitored wallet (seconds). */
async function readTransactionSyncLag() {
  const Database = require('./database');
  const row = await Database.get(
    `SELECT MIN(COALESCE(last_synced_at, createdAt)) AS oldest
       FROM wallets
      WHERE deletedAt IS NULL`,
    []
  );
  return secondsSince(row ? row.oldest : null);
}

function createLagGauge(name, help, readLag) {
  return new client.Gauge({
    name,
    help,
    registers: [registry],
    async collect() {
      try {
        this.set(await readLag());
      } catch (_err) {
        // Keep the previous value rather than failing the whole scrape.
      }
    },
  });
}

/**
 * Gauge: seconds the oldest due, active recurring donation has been waiting.
 * SLO: docs/SLOs.md section 4.
 * @type {client.Gauge}
 */
const schedulerLagSeconds = createLagGauge(
  'stellar_scheduler_lag_seconds',
  'Seconds the oldest due active recurring donation has been waiting (0 when none are overdue)',
  readSchedulerLag
);

/**
 * Gauge: seconds since the least recently synced monitored wallet was synced
 * (never-synced wallets count from creation).
 * @type {client.Gauge}
 */
const transactionSyncLagSeconds = createLagGauge(
  'stellar_transaction_sync_lag_seconds',
  'Seconds since the least recently synced monitored wallet was last synced',
  readTransactionSyncLag
);

/**
 * Histogram tracking HTTP request duration.
 * Labels: method (GET/POST/…), route (normalised path), status_code (200/404/…)
 * @type {client.Histogram}
 */
const httpRequestDuration = new client.Histogram({
  name: 'http_request_duration_seconds',
  help: 'Duration of HTTP requests in seconds',
  labelNames: ['method', 'route', 'status_code'],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [registry],
});

/**
 * Counter tracking Stellar donation operations by outcome.
 * Labels: status (sent|failed|pending)
 * @type {client.Counter}
 */
const stellarDonationsTotal = new client.Counter({
  name: 'stellar_donations_total',
  help: 'Total number of Stellar donation operations',
  labelNames: ['status'],
  registers: [registry],
});

// ─── Recurring Donation Scheduler Metrics ────────────────────────────────────

/**
 * Counter: total schedules found due on each scheduler tick.
 * @type {client.Counter}
 */
const recurringDonationsDueTotal = new client.Counter({
  name: 'stellar_recurring_donations_due_total',
  help: 'Total number of recurring donation schedules found due for execution',
  registers: [registry],
});

/**
 * Counter: total schedules executed, labelled by outcome.
 * Labels: status (success|failure)
 * @type {client.Counter}
 */
const recurringDonationsExecutedTotal = new client.Counter({
  name: 'stellar_recurring_donations_executed_total',
  help: 'Total number of recurring donation schedules executed',
  labelNames: ['status'],
  registers: [registry],
});

/**
 * Histogram: wall-clock duration of a single schedule execution (seconds).
 * @type {client.Histogram}
 */
const recurringDonationsExecutionDuration = new client.Histogram({
  name: 'stellar_recurring_donations_execution_duration_seconds',
  help: 'Duration of individual recurring donation schedule executions in seconds',
  buckets: [0.1, 0.5, 1, 2.5, 5, 10, 30, 60],
  registers: [registry],
});

/**
 * Counter: total schedules suspended (all retries exhausted → persistent failure).
 * @type {client.Counter}
 */
const recurringDonationsSuspendedTotal = new client.Counter({
  name: 'stellar_recurring_donations_suspended_total',
  help: 'Total number of recurring donation schedules suspended after persistent failure',
  registers: [registry],
});

/**
 * Gauge: current number of active (non-suspended, non-completed) schedules.
 * Updated on each scheduler tick.
 * @type {client.Gauge}
 */
const recurringDonationsActiveCount = new client.Gauge({
  name: 'stellar_recurring_donations_active_count',
  help: 'Current number of active recurring donation schedules',
  registers: [registry],
});

/**
 * Counter: total schedules skipped on a scheduler tick, labelled by reason.
 *
 * Labels:
 *   reason — why the schedule was skipped:
 *     "in_progress"      — schedule already being executed (duplicate-execution guard)
 *     "network_degraded" — skipped due to detected Stellar network degradation
 *     "scheduler_paused" — skipped because the scheduler is in a paused state
 *
 * A growing rate on this counter is an early-warning sign that the scheduler
 * cannot process all due donations within its tick interval.
 *
 * @type {client.Counter}
 */
const recurringDonationsSkippedTotal = new client.Counter({
  name: 'recurring_donations_skipped_total',
  help: 'Total number of recurring donation schedules skipped on a scheduler tick',
  labelNames: ['reason'],
  registers: [registry],
});

// ─── Horizon Connection Pool Metrics ─────────────────────────────────────────

/**
 * Gauge: configured size of the Horizon connection pool.
 * @type {client.Gauge}
 */
const horizonPoolSize = new client.Gauge({
  name: 'horizon_pool_size',
  help: 'Configured size of the Horizon connection pool',
  registers: [registry],
});

/**
 * Gauge: number of currently-healthy pool members.
 * @type {client.Gauge}
 */
const horizonPoolHealthyCount = new client.Gauge({
  name: 'horizon_pool_healthy_count',
  help: 'Number of currently healthy Horizon pool members',
  registers: [registry],
});

/**
 * Gauge: number of currently-unhealthy (cooling down) pool members.
 * @type {client.Gauge}
 */
const horizonPoolUnhealthyCount = new client.Gauge({
  name: 'horizon_pool_unhealthy_count',
  help: 'Number of currently unhealthy (cooling down) Horizon pool members',
  registers: [registry],
});

/**
 * Counter: total number of times a Horizon pool member was marked unhealthy
 * and entered cooldown.
 * @type {client.Counter}
 */
const horizonPoolCooldownEventsTotal = new client.Counter({
  name: 'horizon_pool_cooldown_events_total',
  help: 'Total number of times a Horizon pool member entered cooldown after a failure',
  registers: [registry],
});

/**
 * Counter: total number of times a Horizon pool member was re-admitted
 * to rotation after its cooldown elapsed.
 * @type {client.Counter}
 */
const horizonPoolRecoveryEventsTotal = new client.Counter({
  name: 'horizon_pool_recovery_events_total',
  help: 'Total number of times a Horizon pool member was re-admitted after cooldown',
  registers: [registry],
});

/**
 * Histogram: time spent acquiring a pool member from getServer().
 * Near-instant today (round-robin, no queueing), but tracked so a future
 * blocking/queued pool implementation has an existing saturation signal.
 * @type {client.Histogram}
 */
const horizonPoolAcquireDuration = new client.Histogram({
  name: 'horizon_pool_acquire_duration_seconds',
  help: 'Time spent acquiring a Horizon server instance from the pool',
  buckets: [0.0001, 0.0005, 0.001, 0.005, 0.01, 0.05, 0.1, 0.5],
  registers: [registry],
});

/**
 * Update the Horizon pool gauges from a pool status snapshot.
 * @param {{ size: number, healthy: number, unhealthy: number }} status
 */
function recordHorizonPoolStatus(status) {
  horizonPoolSize.set(status.size);
  horizonPoolHealthyCount.set(status.healthy);
  horizonPoolUnhealthyCount.set(status.unhealthy);
}

/** Increment the Horizon pool cooldown-event counter. */
function recordHorizonPoolCooldownEvent() {
  horizonPoolCooldownEventsTotal.inc();
}

/** Increment the Horizon pool recovery-event counter. */
function recordHorizonPoolRecoveryEvent() {
  horizonPoolRecoveryEventsTotal.inc();
}

/**
 * Express middleware that records request duration for every response.
 * Uses the matched Express route template when available and otherwise
 * normalises the path so identifiers never become label values.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
function metricsMiddleware(req, res, next) {
  const end = httpRequestDuration.startTimer();
  res.on('finish', () => {
    const route = resolveRouteTemplate(req);
    end({ method: req.method, route, status_code: res.statusCode });
  });
  next();
}

/**
 * Resolves a bounded route template for a request. Prefers the matched
 * Express route (including any mount path) and falls back to a normalised
 * path — never the raw request path.
 * @param {import('express').Request} req
 * @returns {string}
 */
function resolveRouteTemplate(req) {
  if (req.route && req.route.path) {
    const base = req.baseUrl || '';
    const routePath = req.route.path === '/' ? '' : req.route.path;
    return normaliseRoute(`${base}${routePath}` || '/');
  }
  return normaliseRoute(req.path || '/');
}

const UUID_SEGMENT = /\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\/|$)/gi;
const HEX_SEGMENT = /\/[0-9a-f]{16,}(?=\/|$)/gi;
const NUMERIC_SEGMENT = /\/\d+(?=\/|$)/g;

/**
 * Normalises a URL path into a bounded route template by replacing UUIDs,
 * long hex hashes (e.g. Stellar transaction hashes) and numeric segments with
 * ':id'. Prevents high-cardinality label explosion from per-resource paths.
 * @param {string} path
 * @returns {string}
 */
function normaliseRoute(path) {
  const raw = String(path || '/');
  const withoutQuery = raw.split('?')[0].split('#')[0] || '/';
  return withoutQuery
    .replace(UUID_SEGMENT, '/:id')
    .replace(HEX_SEGMENT, '/:id')
    .replace(NUMERIC_SEGMENT, '/:id');
}

/**
 * Increments the Stellar donations counter for the given status.
 * @param {'sent'|'failed'|'pending'} status
 */
function recordDonation(status) {
  stellarDonationsTotal.inc({ status });
}

// ─── SQLite single-writer (Issue #1959) ──────────────────────────────────────
// Queue depth is read at scrape time; wait time is observed per acquisition.
const sqliteWriter = require('./sqliteWriter');

const sqliteWriterQueueDepth = new client.Gauge({
  name: 'sqlite_writer_queue_depth',
  help: 'Writes and transactions waiting for the single SQLite writer connection',
  registers: [registry],
  collect() {
    this.set(sqliteWriter.getWriterStats().queueDepth);
  },
});

const sqliteWriterWaitSeconds = new client.Histogram({
  name: 'sqlite_writer_wait_seconds',
  help: 'Time a write waited for the SQLite writer connection before it started',
  buckets: [0.0005, 0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [registry],
});

sqliteWriter.setWaitObserver((seconds) => sqliteWriterWaitSeconds.observe(seconds));
// ─── Memo Collision Metrics (#1592) ──────────────────────────────────────────

/**
 * Counter: total memo collision events detected during donation creation.
 * Labels: attempt (1|2|3), outcome (retry|failed|resolved)
 * @type {client.Counter}
 */
const memoCollisionsTotal = new client.Counter({
  name: 'stellar_memo_collisions_total',
  help: 'Total number of encrypted memo collision events detected during donation creation',
  labelNames: ['attempt', 'outcome'],
  registers: [registry],
});

// ─── Leaderboard Cache Metrics ───────────────────────────────────────────────

/**
 * Counter: total leaderboard cache lookup attempts.
 * Labels: result (hit|miss)
 * @type {client.Counter}
 */
const leaderboardCacheLookupsTotal = new client.Counter({
  name: 'leaderboard_cache_lookups_total',
  help: 'Total number of leaderboard cache lookup attempts',
  labelNames: ['result'],
  registers: [registry],
});

/**
 * Histogram: duration of leaderboard compute operations in seconds.
 * @type {client.Histogram}
 */
const leaderboardComputeDuration = new client.Histogram({
  name: 'leaderboard_compute_duration_seconds',
  help: 'Duration of leaderboard compute operations in seconds',
  buckets: [0.01, 0.05, 0.1, 0.5, 1, 2, 5],
  registers: [registry],
});

function recordLeaderboardCacheHit() {
  try { leaderboardCacheLookupsTotal.inc({ result: 'hit' }); } catch (_) { /* best-effort */ }
}

function recordLeaderboardCacheMiss() {
  try { leaderboardCacheLookupsTotal.inc({ result: 'miss' }); } catch (_) { /* best-effort */ }
}

// ─── Process Error Metrics (#1928) ────────────────────────────────────────────

/**
 * Counter: total unhandled promise rejections (and uncaught exceptions).
 * Incremented by the process-level handlers in src/app.js before graceful
 * shutdown is triggered.
 * @type {client.Counter}
 */
const processUnhandledRejectionsTotal = new client.Counter({
  name: 'process_unhandled_rejections_total',
  help: 'Total number of unhandled promise rejections and uncaught exceptions',
  registers: [registry],
});

// ─── Legacy Unversioned Path Metrics (#1802) ─────────────────────────────────

/**
 * Counter: total requests made to legacy (unversioned) API paths that are
 * served via a 308 redirect to /api/v1/*.
 * Labels:
 *   path    — normalised legacy path (e.g. /stats/overpayments)
 *   api_key — API key id making the request, or 'anonymous'
 * @type {client.Counter}
 */
const legacyPathRequestsTotal = new client.Counter({
  name: 'legacy_path_requests_total',
  help: 'Total number of requests to legacy unversioned API paths (redirected to /api/v1)',
  labelNames: ['path', 'api_key'],
  registers: [registry],
});

/**
 * Records a request to a legacy unversioned path.
 * The `api_key` label is a bounded enum ('anonymous' | 'authenticated'); the
 * per-key identifier is deliberately not used as a label (#2276).
 * @param {string} path Normalised legacy path
 * @param {string} [apiKeyId] API key id, or falsy when unauthenticated
 */
function recordLegacyPathRequest(path, apiKeyId) {
  try {
    legacyPathRequestsTotal.inc({
      path: normaliseRoute(path || 'unknown'),
      api_key: apiKeyId ? 'authenticated' : 'anonymous',
    });
  } catch (_) {
    // Metrics must never break the request path; this failure is intentionally ignored.
  }
}

/**
 * Counter: best-effort side effects that failed and were logged instead of
 * propagated (#1946). Label `site` is the call site ("relative/path:line").
 * @type {client.Counter}
 */
const bestEffortFailuresTotal = new client.Counter({
  name: 'best_effort_failures_total',
  help: 'Best-effort operations (audit, webhook, cleanup) that failed and were logged',
  labelNames: ['site'],
  registers: [registry],
});

/**
 * Records a failed best-effort operation.
 * @param {string} site Call-site label
 */
function recordBestEffortFailure(site) {
  try {
    bestEffortFailuresTotal.inc({ site: String(site || 'unknown') });
  } catch (_) {
    // Metrics must never break the caller; the failure is already logged.
  }
}

/**
 * Counter: requests aborted by the request timeout middleware (#1948).
 * Labels: route (normalised path), timeout_ms (budget that was exceeded).
 * @type {client.Counter}
 */
const requestTimeoutsTotal = new client.Counter({
  name: 'request_timeouts_total',
  help: 'Total number of requests aborted by the request timeout middleware',
  labelNames: ['route', 'timeout_ms'],
  registers: [registry],
});

/**
 * Records a request aborted by the timeout middleware.
 * @param {string} path Request path (normalised to a route template before labelling)
 * @param {number} timeoutMs Timeout budget that was exceeded
 */
function recordRequestTimeout(path, timeoutMs) {
  try {
    requestTimeoutsTotal.inc({
      route: normaliseRoute(path || 'unknown'),
      timeout_ms: String(timeoutMs),
    });
  } catch (_) {
    // Metrics must never break the request path; this failure is intentionally ignored.
  }
}

/**
 * Returns the current number of series per metric in the registry.
 * Used by tests to assert cardinality bounds (#2276).
 * @returns {Promise<Record<string, number>>}
 */
async function getMetricSeriesCounts() {
  const metrics = await registry.getMetricsAsJSON();
  const counts = {};
  for (const metric of metrics) {
    const values = metric.values || [];
    counts[metric.name] = values.length;
  }
  return counts;
}

/**
 * Counter: requests authenticated with a legacy environment-based API key.
 * No labels: a per-key identifier would grow without bound (#2276).
 * @type {client.Counter}
 */
const legacyApiKeyUsageTotal = new client.Counter({
  name: 'legacy_api_key_usage_total',
  help: 'Total requests authenticated with a legacy environment-based API key',
  registers: [registry],
});

/**
 * Records one authenticated request made with a legacy key.
 * The key identifier argument is accepted for backwards compatibility but is
 * intentionally not used as a label.
 * @param {string} [_keyIdHash] Ignored (unbounded identifier)
 */
function recordLegacyKeyUsage(_keyIdHash) {
  try {
    legacyApiKeyUsageTotal.inc();
  } catch (_) { /* best-effort */ }
}

/**
 * Counter: API key validations that failed for infrastructure reasons
 * (database locked, pool exhausted, timeout). Distinct from invalid keys,
 * which are authentication failures. Issue #1940.
 * @type {client.Counter}
 */
const authValidationErrorsTotal = new client.Counter({
  name: 'auth_validation_errors_total',
  help: 'Total API key validations that could not complete due to an infrastructure error',
  labelNames: ['reason'],
  registers: [registry],
});

/**
 * Records one API key validation that errored instead of returning a verdict.
 * @param {string} [reason='unknown'] Short error class, e.g. 'db_error'
 */
function recordAuthValidationError(reason = 'unknown') {
  try {
    authValidationErrorsTotal.inc({ reason });
  } catch (_) { /* best-effort */ }
}

/**
 * Counter: rejected authentication attempts, by reason.
 * Labels: reason (missing_key|invalid_key)
 * @type {client.Counter}
 */
const authFailuresTotal = new client.Counter({
  name: 'auth_failures_total',
  help: 'Total rejected API key authentication attempts',
  labelNames: ['reason'],
  registers: [registry],
});

/**
 * Records one rejected authentication attempt. Metrics are not audited, so this
 * captures every failure even when the audit row is throttled.
 * @param {'missing_key'|'invalid_key'} reason
 */
function recordAuthFailure(reason) {
  try {
    authFailuresTotal.inc({ reason });
  } catch (_) { /* best-effort */ }
}

// ─── Scheduler Leader Election Metrics (#1604) ───────────────────────────────

/**
 * Counter: total scheduler leader election lock acquisition attempts.
 * Labels: status (acquired|contested|failed)
 * @type {client.Counter}
 */
const schedulerLockAcquisitionsTotal = new client.Counter({
  name: 'scheduler_lock_acquisitions_total',
  help: 'Total number of scheduler leader election lock acquisitions',
  labelNames: ['status'],
  registers: [registry],
});

/**
 * Counter: total scheduler leader election lock releases.
 * @type {client.Counter}
 */
const schedulerLockReleasesTotal = new client.Counter({
  name: 'scheduler_lock_releases_total',
  help: 'Total number of scheduler leader election lock releases',
  registers: [registry],
});

function recordSchedulerLockAcquisition(status = 'acquired') {
  try {
    schedulerLockAcquisitionsTotal.inc({ status });
  } catch (_) { /* best-effort */ }
}

function recordSchedulerLockRelease() {
  try {
    schedulerLockReleasesTotal.inc();
  } catch (_) { /* best-effort */ }
}

// ─── Stream connection metrics (#1983) ───────────────────────────────────────

/**
 * Gauge: currently open long-lived streams, labelled by transport
 * (`sse`, `ws_balances`, `ws_graphql`).
 * @type {client.Gauge}
 */
const streamConnectionsActive = new client.Gauge({
  name: 'stream_connections_active',
  help: 'Currently open SSE and WebSocket connections on this instance',
  labelNames: ['transport'],
  registers: [registry],
});

/**
 * Counter: connections refused because a global cap was reached.
 * @type {client.Counter}
 */
const streamConnectionsRejectedTotal = new client.Counter({
  name: 'stream_connections_rejected_total',
  help: 'SSE and WebSocket connections rejected by a global connection cap',
  labelNames: ['transport'],
  registers: [registry],
});

// ─── Stellar mode (#1984) ────────────────────────────────────────────────────

const STELLAR_MODE_LABELS = ['mock', 'testnet', 'public'];

/**
 * Gauge: one series per Stellar mode; the active mode is 1, the rest 0.
 * @type {client.Gauge}
 */
const stellarMode = new client.Gauge({
  name: 'stellar_mode',
  help: 'Active Stellar mode (mock, testnet or public). The active label is 1, the others 0',
  labelNames: ['mode'],
  registers: [registry],
});

/**
 * Record the active Stellar mode on the stellar_mode gauge.
 * @param {'mock'|'testnet'|'public'} mode
 */
function recordStellarMode(mode) {
  for (const label of STELLAR_MODE_LABELS) {
    stellarMode.set({ mode: label }, label === mode ? 1 : 0);
  }
}

// Database error metrics (#1949): counts failed queries by SQLite code so that
// operators can tell "database is locked" apart from "no such table".
const dbErrorsTotal = new client.Counter({
  name: 'db_errors_total',
  help: 'Total number of failed database operations',
  labelNames: ['sqlite_code', 'category', 'operation'],
  registers: [registry],
});

const recordDatabaseError = ({ sqliteCode = 'UNKNOWN', category = 'unknown', operation = 'UNKNOWN' } = {}) => {
  dbErrorsTotal.inc({ sqlite_code: sqliteCode, category, operation });
};

const rateLimitStoreFallbackTotal = new client.Counter({
  name: 'rate_limit_store_fallback_total',
  help: 'Transitions to per-process rate-limit counters',
  labelNames: ['reason'],
  registers: [registry],
});

const boundedCacheSize = new client.Gauge({
  name: 'bounded_cache_entries',
  help: 'Resident entries in bounded process-local caches',
  labelNames: ['cache'],
  registers: [registry],
});

const apiKeyCacheLookups = new client.Counter({
  name: 'api_key_cache_lookups_total',
  help: 'API-key cache lookup outcomes',
  labelNames: ['result'],
  registers: [registry],
});

// ─── SQLite integrity check metrics (#2252) ──────────────────────────────────

/**
 * Gauge: result of the most recent scheduled `PRAGMA quick_check`.
 * 1 when the check returned `ok`, 0 when it reported corruption or errored.
 * @type {client.Gauge}
 */
const sqliteIntegrityOk = new client.Gauge({
  name: 'sqlite_integrity_ok',
  help: 'Result of the most recent scheduled SQLite PRAGMA quick_check (1 = ok, 0 = failed)',
  registers: [registry],
});

/**
 * Gauge: Unix timestamp (seconds) of the most recent scheduled integrity check.
 * @type {client.Gauge}
 */
const sqliteIntegrityCheckLastRunTimestampSeconds = new client.Gauge({
  name: 'sqlite_integrity_check_last_run_timestamp_seconds',
  help: 'Unix timestamp in seconds of the most recent scheduled SQLite integrity check',
  registers: [registry],
});

/**
 * Records the outcome of a scheduled SQLite integrity check.
 * @param {boolean} ok True when PRAGMA quick_check returned `ok`
 */
function recordSqliteIntegrityCheck(ok) {
  try {
    sqliteIntegrityOk.set(ok ? 1 : 0);
    sqliteIntegrityCheckLastRunTimestampSeconds.set(Date.now() / 1000);
  } catch (_) { /* best-effort */ }
}

module.exports = {
  webhookEmailNotificationsTotal,
  boundedCacheSize,
  apiKeyCacheLookups,
  rateLimitStoreFallbackTotal,
  sqliteWriterQueueDepth,
  sqliteWriterWaitSeconds,
  registry,
  stellarMode,
  recordStellarMode,
  streamConnectionsActive,
  streamConnectionsRejectedTotal,

  heapSizeLimitBytes,
  // Scrape-time lag gauges (#1968)
  schedulerLagSeconds,
  transactionSyncLagSeconds,
  secondsSince,
  httpRequestDuration,
  stellarDonationsTotal,
  metricsMiddleware,
  normaliseRoute,
  resolveRouteTemplate,
  getMetricSeriesCounts,
  recordDonation,
  // Memo collision metrics
  memoCollisionsTotal,
  // Leaderboard cache metrics
  leaderboardCacheLookupsTotal,
  leaderboardComputeDuration,
  recordLeaderboardCacheHit,
  recordLeaderboardCacheMiss,
  // Recurring scheduler metrics
  recurringDonationsDueTotal,
  recurringDonationsExecutedTotal,
  recurringDonationsExecutionDuration,
  recurringDonationsSuspendedTotal,
  recurringDonationsActiveCount,
  recurringDonationsSkippedTotal,
  // Process error metrics (#1928)
  processUnhandledRejectionsTotal,
  // Best-effort failure metrics (#1946)
  bestEffortFailuresTotal,
  recordBestEffortFailure,
  // Request timeout metrics (#1948)
  requestTimeoutsTotal,
  recordRequestTimeout,
  // Legacy unversioned path metrics (#1802)
  legacyPathRequestsTotal,
  recordLegacyPathRequest,
  // Legacy API key usage (#1886)
  legacyApiKeyUsageTotal,
  recordLegacyKeyUsage,
  // API key validation infrastructure errors (#1940)
  authValidationErrorsTotal,
  recordAuthValidationError,
  // Authentication failure metrics (#1887)
  authFailuresTotal,
  recordAuthFailure,
  // Scheduler leader election metrics (#1604)
  schedulerLockAcquisitionsTotal,
  schedulerLockReleasesTotal,
  recordSchedulerLockAcquisition,
  recordSchedulerLockRelease,
  // Database error metrics (#1949)
  dbErrorsTotal,
  recordDatabaseError,
  // SQLite integrity check metrics (#2252)
  sqliteIntegrityOk,
  sqliteIntegrityCheckLastRunTimestampSeconds,
  recordSqliteIntegrityCheck,
  // Horizon connection pool metrics
  horizonPoolSize,
  horizonPoolHealthyCount,
  horizonPoolUnhealthyCount,
  horizonPoolCooldownEventsTotal,
  horizonPoolRecoveryEventsTotal,
  horizonPoolAcquireDuration,
  recordHorizonPoolStatus,
  recordHorizonPoolCooldownEvent,
  recordHorizonPoolRecoveryEvent,
};

