// @ts-check

/**
 * Fee Calculator Utility
 *
 * All arithmetic is done in integer stroops via the money utility.
 * Rounding: floor (BigInt division truncates toward zero) — platform's favor.
 *
 * Fee rates are in basis points (1 bps = 0.01%).
 *   DEFAULT_FEE_BPS  = 200  → 2 %
 *   MAX_FEE_BPS      = 500  → 5 %
 *   MIN_FEE_STROOPS  = 100_000  → 0.01 XLM
 */

const { toStroops, fromStroops, calcFee } = require('./money');

const DEFAULT_FEE_BPS = 200n;   // 2 %
const MAX_FEE_BPS = 500n;        // 5 %
const MIN_FEE_STROOPS = 100_000n; // 0.01 XLM

// ---------------------------------------------------------------------------
// Stellar base fee selection (issue #2251)
// ---------------------------------------------------------------------------
//
// Strategy (documented, configurable via env):
//   FEE_STRATEGY = 'percentile' (default) | 'base' | 'fixed'
//     - 'percentile': pick the configured percentile from /fee_stats
//       (FEE_STATS_PERCENTILE, default 'p70'), clamped to [base_fee, cap].
//     - 'base': always use the network base_fee from /fee_stats (or fallback).
//     - 'fixed': always use FEE_FIXED_STROOPS (clamped to the cap).
//   FEE_STATS_PERCENTILE = 'p70' | 'p50' | 'p90' | 'p95' | 'p99' | 'max'
//   FEE_STATS_CACHE_TTL_MS = 5000 (default) — fee_stats cached for a few seconds
//   MAX_FEE_PER_OP_STROOPS = 1_000_000 (default, 0.1 XLM) — hard per-op cap
//   FALLBACK_BASE_FEE_STROOPS = 100 (Stellar network minimum base fee)
//
// All fee values are integer stroops (BigInt). Fees never exceed the cap.

const VALID_PERCENTILES = ['p50', 'p70', 'p90', 'p95', 'p99', 'max'];
const VALID_STRATEGIES = ['percentile', 'base', 'fixed'];

const DEFAULT_FEE_STATS_PERCENTILE = 'p70';
const DEFAULT_FEE_STATS_CACHE_TTL_MS = 5000;
const DEFAULT_MAX_FEE_PER_OP_STROOPS = 1_000_000n; // 0.1 XLM
const DEFAULT_FALLBACK_BASE_FEE_STROOPS = 100n;   // Stellar minimum base fee

function parsePositiveBigInt(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  try {
    const parsed = BigInt(String(value).trim());
    return parsed > 0n ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function getFeeConfig() {
  const strategyRaw = String(process.env.FEE_STRATEGY || 'percentile').toLowerCase();
  const strategy = VALID_STRATEGIES.includes(strategyRaw) ? strategyRaw : 'percentile';

  const percentileRaw = String(process.env.FEE_STATS_PERCENTILE || DEFAULT_FEE_STATS_PERCENTILE).toLowerCase();
  const percentile = VALID_PERCENTILES.includes(percentileRaw) ? percentileRaw : DEFAULT_FEE_STATS_PERCENTILE;

  const cacheTtlMs = Number(process.env.FEE_STATS_CACHE_TTL_MS);
  const ttl = Number.isFinite(cacheTtlMs) && cacheTtlMs >= 0 ? cacheTtlMs : DEFAULT_FEE_STATS_CACHE_TTL_MS;

  const maxFeePerOpStroops = parsePositiveBigInt(
    process.env.MAX_FEE_PER_OP_STROOPS,
    DEFAULT_MAX_FEE_PER_OP_STROOPS,
  );
  const fallbackBaseFeeStroops = parsePositiveBigInt(
    process.env.FALLBACK_BASE_FEE_STROOPS,
    DEFAULT_FALLBACK_BASE_FEE_STROOPS,
  );
  const fixedFeeStroops = parsePositiveBigInt(
    process.env.FEE_FIXED_STROOPS,
    fallbackBaseFeeStroops,
  );

  return {
    strategy,
    percentile,
    cacheTtlMs: ttl,
    maxFeePerOpStroops,
    fallbackBaseFeeStroops,
    fixedFeeStroops,
  };
}

// In-memory cache for /fee_stats derived fee values.
let feeStatsCache = {
  value: null,
  expiresAt: 0,
};

// Optional metrics sink; set via setFeeMetricsSink() to avoid a hard dependency.
let feeMetricsSink = null;

function setFeeMetricsSink(sink) {
  feeMetricsSink = typeof sink === 'function' ? sink : null;
}

function emitFeeMetric(name, value, labels = {}) {
  if (!feeMetricsSink) return;
  try {
    feeMetricsSink(name, value, labels);
  } catch {
    // Metrics must never break fee calculation.
  }
}

function clearFeeStatsCache() {
  feeStatsCache = { value: null, expiresAt: 0 };
}

/**
 * Extract the base fee (in stroops) from a /fee_stats response payload.
 * Supports both the raw Horizon shape (fee_charged / max_fee objects) and
 * pre-normalised objects.
 *
 * @param {object} feeStats
 * @param {string} percentile
 * @returns {bigint|null}
 */
function extractFeeFromStats(feeStats, percentile) {
  if (!feeStats || typeof feeStats !== 'object') return null;

  const pick = (bucket) => {
    if (!bucket || typeof bucket !== 'object') return null;
    const raw = bucket[percentile];
    if (raw === undefined || raw === null) return null;
    try {
      const value = BigInt(String(raw).trim());
      return value >= 0n ? value : null;
    } catch {
      return null;
    }
  };

  // Prefer fee_charged (actual fees paid), fall back to max_fee.
  const fromCharged = pick(feeStats.fee_charged);
  if (fromCharged !== null) return fromCharged;
  const fromMax = pick(feeStats.max_fee);
  if (fromMax !== null) return fromMax;

  // Pre-normalised shape: { baseFeeStroops, percentileStroops }
  if (feeStats.percentileStroops !== undefined) {
    try {
      const value = BigInt(String(feeStats.percentileStroops));
      if (value >= 0n) return value;
    } catch {
      /* ignore */
    }
  }
  if (feeStats.baseFeeStroops !== undefined) {
    try {
      const value = BigInt(String(feeStats.baseFeeStroops));
      if (value >= 0n) return value;
    } catch {
      /* ignore */
    }
  }
  return null;
}

/**
 * Select the Stellar base fee (in stroops) according to the configured strategy.
 *
 * @param {object} [options]
 * @param {object} [options.feeStats] - Fresh /fee_stats payload (bypasses cache)
 * @param {boolean} [options.useCache=true]
 * @returns {{
 *   feeStroops: bigint,
 *   strategy: string,
 *   percentile: string,
 *   capped: boolean,
 *   source: 'fee_stats'|'fallback'|'fixed'
 * }}
 */
function selectBaseFee(options = {}) {
  const config = getFeeConfig();
  const { feeStats, useCache = true } = options;

  const clampToCap = (value) => {
    const capped = value > config.maxFeePerOpStroops;
    const result = capped ? config.maxFeePerOpStroops : value;
    return { result, capped };
  };

  if (config.strategy === 'fixed') {
    const { result, capped } = clampToCap(config.fixedFeeStroops);
    emitFeeMetric('stellar_fee_selected_stroops', Number(result), {
      strategy: config.strategy,
      percentile: config.percentile,
      source: 'fixed',
    });
    emitFeeMetric('stellar_fee_percentile', 0, {
      strategy: config.strategy,
      percentile: config.percentile,
    });
    return {
      feeStroops: result,
      strategy: config.strategy,
      percentile: config.percentile,
      capped,
      source: 'fixed',
    };
  }

  const now = Date.now();
  let stats = feeStats;
  let source = 'fee_stats';

  if (!stats) {
    if (useCache && feeStatsCache.value && feeStatsCache.expiresAt > now) {
      stats = feeStatsCache.value;
    } else {
      stats = null;
    }
  }

  let selected = null;
  if (stats) {
    selected = extractFeeFromStats(stats, config.percentile);
  }

  if (selected === null) {
    // Fallback to the network base fee (or configured fallback).
    selected = config.fallbackBaseFeeStroops;
    source = 'fallback';
  } else if (config.strategy === 'base') {
    // 'base' strategy: use base_fee when available, else the percentile value.
    const baseRaw = stats && stats.base_fee !== undefined ? stats.base_fee : null;
    if (baseRaw !== null) {
      try {
        const baseValue = BigInt(String(baseRaw).trim());
        if (baseValue >= 0n) selected = baseValue;
      } catch {
        /* keep percentile value */
      }
    }
  }

  // Never go below the network minimum base fee.
  if (selected < config.fallbackBaseFeeStroops) {
    selected = config.fallbackBaseFeeStroops;
  }

  const { result, capped } = clampToCap(selected);

  emitFeeMetric('stellar_fee_selected_stroops', Number(result), {
    strategy: config.strategy,
    percentile: config.percentile,
    source,
  });
  emitFeeMetric('stellar_fee_percentile', Number(config.percentile.replace(/^p/, '')) || 0, {
    strategy: config.strategy,
    percentile: config.percentile,
  });

  return {
    feeStroops: result,
    strategy: config.strategy,
    percentile: config.percentile,
    capped,
    source,
  };
}

/**
 * Store a fresh /fee_stats payload in the cache (TTL from config).
 *
 * @param {object} feeStats
 */
function cacheFeeStats(feeStats) {
  const config = getFeeConfig();
  feeStatsCache = {
    value: feeStats,
    expiresAt: Date.now() + config.cacheTtlMs,
  };
}

/**
 * Compute the total Stellar network fee for a transaction with `opCount`
 * operations, using the selected base fee and enforcing the per-operation cap.
 *
 * @param {number} [opCount=1]
 * @param {object} [options]
 * @returns {{ feeStroops: bigint, baseFeeStroops: bigint, opCount: number, capped: boolean }}
 */
function calculateStellarNetworkFee(opCount = 1, options = {}) {
  const ops = Number.isInteger(opCount) && opCount > 0 ? opCount : 1;
  const selection = selectBaseFee(options);
  const config = getFeeConfig();

  let total = selection.feeStroops * BigInt(ops);
  let capped = selection.capped;
  const hardCap = config.maxFeePerOpStroops * BigInt(ops);
  if (total > hardCap) {
    total = hardCap;
    capped = true;
  }

  return {
    feeStroops: total,
    baseFeeStroops: selection.feeStroops,
    opCount: ops,
    capped,
  };
}
=======

/**
 * Calculate analytics fee for a donation.
 * Accepts an XLM string or number; returns amounts as XLM display strings plus
 * the raw BigInt stroop values for internal use.
 *
 * @param {string|number} amount - Donation amount in XLM
 * @param {bigint|number} [feeBps=DEFAULT_FEE_BPS] - Fee rate in basis points
 * @returns {{
 *   fee: string,
 *   feeStroops: bigint,
 *   feePercentage: number,
 *   originalAmount: string,
 *   totalWithFee: string
 * }}
 */
function calculateAnalyticsFee(amount, feeBps = DEFAULT_FEE_BPS) {
  if (typeof feeBps === 'number' && !Number.isInteger(feeBps)) {
    throw new TypeError('feeBps must be an integer');
  }
  if (typeof feeBps !== 'bigint' && typeof feeBps !== 'number') {
    throw new TypeError('feeBps must be an integer');
  }

  const bps = BigInt(feeBps);
  if (bps < 0n || bps > MAX_FEE_BPS) {
    throw new Error(`Fee bps must be between 0 and ${MAX_FEE_BPS} (${Number(MAX_FEE_BPS) / 100}%)`);
  }

  const amountStroops = toStroops(amount);
  if (amountStroops <= 0n) {
    throw new Error('Amount must be a positive value');
  }

  const feeStroops = calcFee(amountStroops, bps, { minFeeStroops: MIN_FEE_STROOPS });
  const totalStroops = amountStroops + feeStroops;

  return {
    fee: fromStroops(feeStroops),
    feeStroops,
    feePercentage: Number(bps) / 100,
    originalAmount: fromStroops(amountStroops),
    totalWithFee: fromStroops(totalStroops),
  };
}

/**
 * Compute the fee for a donation without the analytics wrapper.
 * Kept for callers that only need the stroop-level result.
 *
 * @param {string|number} amount - Donation amount in XLM
 * @param {bigint|number} [feeBps=DEFAULT_FEE_BPS] - Fee rate in basis points
 * @returns {{ feeStroops: bigint, totalStroops: bigint }}
 */
function calculateFee(amount, feeBps = DEFAULT_FEE_BPS) {
  const bps = BigInt(feeBps);
  if (bps < 0n || bps > MAX_FEE_BPS) {
    throw new Error(`Fee bps must be between 0 and ${MAX_FEE_BPS} (${Number(MAX_FEE_BPS) / 100}%)`);
  }

  const amountStroops = toStroops(amount);
  if (amountStroops <= 0n) {
    throw new Error('Amount must be a positive value');
  }

  const feeStroops = calcFee(amountStroops, bps, { minFeeStroops: MIN_FEE_STROOPS });
  return { feeStroops, totalStroops: amountStroops + feeStroops };
}

module.exports = {
  calculateAnalyticsFee,
  calculateFee,
  DEFAULT_FEE_BPS,
  MIN_FEE_STROOPS,
  MAX_FEE_BPS,
  // Legacy float-equivalent constants for callers that only need the numeric value
  DEFAULT_FEE_PERCENTAGE: Number(DEFAULT_FEE_BPS) / 10000,
  MIN_FEE: Number(MIN_FEE_STROOPS) / 10_000_000,
  MAX_FEE_PERCENTAGE: Number(MAX_FEE_BPS) / 10000,
  // Stellar base fee selection (issue #2251)
  selectBaseFee,
  calculateStellarNetworkFee,
  cacheFeeStats,
  clearFeeStatsCache,
  setFeeMetricsSink,
  getFeeConfig,
  extractFeeFromStats,
  VALID_PERCENTILES,
  VALID_STRATEGIES,
  DEFAULT_FEE_STATS_PERCENTILE,
  DEFAULT_FEE_STATS_CACHE_TTL_MS,
  DEFAULT_MAX_FEE_PER_OP_STROOPS,
  DEFAULT_FALLBACK_BASE_FEE_STROOPS,
};
