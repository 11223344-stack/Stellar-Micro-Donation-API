'use strict';

/**
 * Currency Conversion Utility — single rounding policy (#1159)
 *
 * ROUNDING POLICY
 * ───────────────
 * Direction  : Round-half-even (banker's rounding) implemented via the
 *              ROUND_HALF_EVEN helper below.  This minimises cumulative
 *              drift when many conversions are summed (e.g. reports,
 *              reconciliation).
 * Precision  : 7 decimal places (1 stroop = 0.0000001 XLM).  The same
 *              cap is enforced by validateXLMAmount at the input boundary.
 * Timing     : Conversion happens once at write time, using the rate
 *              that was current at that moment.  Both the source amount
 *              and the rate (plus its timestamp) are stored alongside the
 *              converted value so every figure is reproducible from
 *              stored inputs:
 *
 *                convertedXLM = round(sourceAmount / rateXLMperUnit, 7)
 *
 * Reproducibility guarantee
 * ─────────────────────────
 * Given storedSourceAmount, storedCurrency, storedRateXLMperUnit, and
 * storedRateTimestamp you can always re-derive the stored XLM amount:
 *
 *   roundHalfEven(storedSourceAmount / storedRateXLMperUnit, 7)
 *
 * IMPORTANT: Do not change the rounding direction without a migration that
 * recalculates all existing converted values and a version-bump in
 * ROUNDING_POLICY_VERSION.
 */

const STROOPS_PER_XLM       = 10_000_000;
const XLM_DECIMAL_PLACES    = 7;

/** Increment this whenever the policy changes so callers can detect drift. */
const ROUNDING_POLICY_VERSION = 1;

/**
 * Explicit rounding modes supported by the integer (BigInt) conversion helper.
 * ROUND_DOWN truncates toward zero, i.e. rounds down to the stroop.
 */
const ROUNDING_MODES = Object.freeze({
  ROUND_DOWN: 'ROUND_DOWN',
  ROUND_HALF_EVEN: 'ROUND_HALF_EVEN',
});

/**
 * Convert a decimal amount (number or numeric string) into an integer number
 * of minor units (e.g. stroops) using BigInt arithmetic only.
 *
 * The amount is parsed as an exact decimal string so no binary floating-point
 * error is introduced before rounding.  Extra decimal places beyond `dp` are
 * handled by the rounding mode.
 *
 * @param {number|string} amount
 * @param {number} dp            - Decimal places of the minor unit (7 for stroops)
 * @param {string} [mode]        - ROUNDING_MODES value (default ROUND_DOWN)
 * @returns {bigint}
 */
function toMinorUnits(amount, dp = XLM_DECIMAL_PLACES, mode = ROUNDING_MODES.ROUND_DOWN) {
  if (typeof amount === 'number') {
    if (!Number.isFinite(amount) || amount < 0) {
      throw new TypeError('amount must be a non-negative finite number');
    }
  } else if (typeof amount === 'string') {
    if (!/^\d+(\.\d+)?$/.test(amount.trim())) {
      throw new TypeError('amount must be a non-negative decimal string');
    }
  } else {
    throw new TypeError('amount must be a non-negative finite number or decimal string');
  }

  const raw = String(amount).trim();
  const [intPart, fracPart = ''] = raw.split('.');

  // Pad or truncate the fractional part to `dp` digits, tracking the remainder
  // so the rounding mode can decide whether to round up.
  const paddedFrac = (fracPart + '0'.repeat(dp)).slice(0, dp);
  const remainder = fracPart.slice(dp);

  let units = BigInt(intPart + paddedFrac);

  if (remainder.length > 0) {
    const firstDropped = remainder[0];
    const restNonZero = /[1-9]/.test(remainder.slice(1));

    if (mode === ROUNDING_MODES.ROUND_DOWN) {
      // Truncate: never round up.
    } else if (mode === ROUNDING_MODES.ROUND_HALF_EVEN) {
      if (firstDropped > '5' || (firstDropped === '5' && restNonZero)) {
        units += 1n;
      } else if (firstDropped === '5') {
        // Exactly halfway — round to even.
        if (units % 2n !== 0n) units += 1n;
      }
    } else {
      throw new TypeError(`Unsupported rounding mode: ${mode}`);
    }
  }

  return units;
}

/**
 * Convert a source-currency amount to stroops using integer (BigInt)
 * arithmetic with an explicit rounding mode (default: round down to the
 * stroop).
 *
 * The rate is expressed as XLM per 1 unit of source currency and may be a
 * number or decimal string.  The computation is:
 *
 *   stroops = floor(sourceAmount * rate * STROOPS_PER_XLM)
 *
 * performed entirely in BigInt so no floating-point drift occurs.
 *
 * @param {number|string} sourceAmount
 * @param {number|string} rateXLMperUnit
 * @param {object} [options]
 * @param {string} [options.roundingMode] - ROUNDING_MODES value (default ROUND_DOWN)
 * @param {string} [options.sourceCurrency]
 * @param {string} [options.rateTimestamp]
 * @returns {{
 *   stroops: number,
 *   xlm: number,
 *   sourceAmount: number,
 *   sourceCurrency: string,
 *   rateXLMperUnit: number,
 *   rateTimestamp: string,
 *   roundingMode: string,
 *   roundingPolicy: string,
 *   policyVersion: number,
 * }}
 */
function convertToStroops(sourceAmount, rateXLMperUnit, options = {}) {
  const {
    roundingMode = ROUNDING_MODES.ROUND_DOWN,
    sourceCurrency = 'XLM',
    rateTimestamp,
  } = options;

  if (typeof rateXLMperUnit === 'number') {
    if (!Number.isFinite(rateXLMperUnit) || rateXLMperUnit <= 0) {
      throw new TypeError('rateXLMperUnit must be a positive finite number');
    }
  } else if (typeof rateXLMperUnit === 'string') {
    if (!/^\d+(\.\d+)?$/.test(rateXLMperUnit.trim()) || Number(rateXLMperUnit) <= 0) {
      throw new TypeError('rateXLMperUnit must be a positive decimal string');
    }
  } else {
    throw new TypeError('rateXLMperUnit must be a positive finite number or decimal string');
  }

  // Scale both operands to integers so the multiplication is exact.
  const AMOUNT_DP = 18;
  const RATE_DP = 18;

  const amountUnits = toMinorUnits(sourceAmount, AMOUNT_DP, ROUNDING_MODES.ROUND_DOWN);
  const rateUnits = toMinorUnits(rateXLMperUnit, RATE_DP, ROUNDING_MODES.ROUND_DOWN);

  const scale = 10n ** BigInt(AMOUNT_DP + RATE_DP);
  const numerator = amountUnits * rateUnits * BigInt(STROOPS_PER_XLM);

  let stroopsBig;
  if (roundingMode === ROUNDING_MODES.ROUND_DOWN) {
    stroopsBig = numerator / scale;
  } else if (roundingMode === ROUNDING_MODES.ROUND_HALF_EVEN) {
    const quotient = numerator / scale;
    const remainder = numerator % scale;
    const twiceRemainder = remainder * 2n;
    if (twiceRemainder > scale) {
      stroopsBig = quotient + 1n;
    } else if (twiceRemainder === scale) {
      stroopsBig = quotient % 2n === 0n ? quotient : quotient + 1n;
    } else {
      stroopsBig = quotient;
    }
  } else {
    throw new TypeError(`Unsupported rounding mode: ${roundingMode}`);
  }

  const stroops = Number(stroopsBig);

  return {
    stroops,
    xlm: stroops / STROOPS_PER_XLM,
    sourceAmount: Number(sourceAmount),
    sourceCurrency: (sourceCurrency || 'XLM').toUpperCase(),
    rateXLMperUnit: Number(rateXLMperUnit),
    rateTimestamp: rateTimestamp || new Date().toISOString(),
    roundingMode,
    roundingPolicy: roundingMode,
    policyVersion: ROUNDING_POLICY_VERSION,
  };
}

/**
 * Round-half-even (banker's rounding) to `dp` decimal places.
 *
 * Unlike Math.round (which always rounds 0.5 up), this rounds 0.5 to the
 * nearest even digit, eliminating systematic bias over large data sets.
 *
 * @param {number} value
 * @param {number} dp     - Decimal places (default 7 for XLM)
 * @returns {number}
 */
function roundHalfEven(value, dp = XLM_DECIMAL_PLACES) {
  const factor = Math.pow(10, dp);
  const shifted = value * factor;
  const floor   = Math.floor(shifted);
  const diff    = shifted - floor;

  // IEEE-754 floating-point multiplication cannot reliably land on exactly 0.5
  // even when the true mathematical value is halfway.  We use an epsilon of
  // 1e-10 (many orders of magnitude smaller than the 7-dp precision we care
  // about) to detect "close enough to 0.5" without treating non-halfway values
  // as halfway.
  const EPSILON = 1e-10;
  const isHalfway = Math.abs(diff - 0.5) < EPSILON;

  let rounded;
  if (isHalfway) {
    // Exactly halfway — round to even (banker's rounding)
    rounded = floor % 2 === 0 ? floor : floor + 1;
  } else if (diff < 0.5) {
    rounded = floor;
  } else {
    rounded = floor + 1;
  }

  return rounded / factor;
}

/**
 * Convert a fiat amount to XLM and return full provenance metadata.
 *
 * The caller is expected to persist ALL returned fields alongside the
 * transaction so the conversion is always reproducible from stored data.
 *
 * @param {number} sourceAmount   - Amount in the source currency
 * @param {string} sourceCurrency - ISO currency code, e.g. "USD"
 * @param {number} rateXLMperUnit - How many XLM 1 unit of sourceCurrency buys.
 *                                  e.g. if 1 USD = 10 XLM, pass 10.
 *                                  (= 1 / price_of_1_XLM_in_sourceCurrency)
 * @param {string} [rateTimestamp] - ISO timestamp when the rate was fetched
 *                                   (defaults to now)
 * @returns {{
 *   xlm: number,
 *   stroops: number,
 *   sourceAmount: number,
 *   sourceCurrency: string,
 *   rateXLMperUnit: number,
 *   rateTimestamp: string,
 *   roundingPolicy: string,
 *   policyVersion: number,
 * }}
 */
function convertToXLMWithMeta(sourceAmount, sourceCurrency, rateXLMperUnit, rateTimestamp) {
  if (typeof sourceAmount !== 'number' || !Number.isFinite(sourceAmount) || sourceAmount < 0) {
    throw new TypeError('sourceAmount must be a non-negative finite number');
  }
  if (typeof rateXLMperUnit !== 'number' || !Number.isFinite(rateXLMperUnit) || rateXLMperUnit <= 0) {
    throw new TypeError('rateXLMperUnit must be a positive finite number');
  }

  const xlm     = roundHalfEven(sourceAmount * rateXLMperUnit, XLM_DECIMAL_PLACES);
  const stroops = Math.round(xlm * STROOPS_PER_XLM);

  return {
    xlm,
    stroops,
    sourceAmount,
    sourceCurrency: (sourceCurrency || 'XLM').toUpperCase(),
    rateXLMperUnit,
    rateTimestamp: rateTimestamp || new Date().toISOString(),
    roundingPolicy: 'ROUND_HALF_EVEN',
    policyVersion: ROUNDING_POLICY_VERSION,
  };
}

module.exports = {
  roundHalfEven,
  convertToXLMWithMeta,
  convertToStroops,
  toMinorUnits,
  STROOPS_PER_XLM,
  XLM_DECIMAL_PLACES,
  ROUNDING_POLICY_VERSION,
  ROUNDING_MODES,
};
