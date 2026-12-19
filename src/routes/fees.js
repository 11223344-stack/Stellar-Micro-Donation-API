'use strict';

/**
 * Fees Routes
 *
 * GET /fees  — public endpoint returning application fees + Stellar network base fee.
 *              Reads from NetworkStatusService cache; no live Horizon call.
 *
 * Closes #794.
 */

const express = require('express');
const router = express.Router();
const serviceContainer = require('../config/serviceContainer');
const asyncHandler = require('../utils/asyncHandler');
const config = require('../config');
const feeCalculator = require('../utils/feeCalculator');
const {
  STROOPS_PER_XLM,
  STELLAR_BASE_FEE_STROOPS,
  XLM_DECIMAL_PLACES,
  FEE_EXAMPLE_AMOUNT_XLM,
} = require('../constants');

/** Map NetworkStatusService feeLevel → congestion label required by #794 */
function mapCongestion(status) {
  if (!status || !status.connected) return 'unknown';
  const { feeSurgeMultiplier } = status;
  if (feeSurgeMultiplier <= 1) return 'low';
  if (feeSurgeMultiplier <= 3) return 'medium';
  return 'high';
}

/**
 * GET /fees
 * Public — no authentication required.
 * Returns application fee config + Stellar network base fee from cache.
 */
router.get('/', asyncHandler(async (req, res) => {
  // All fee defaults come from src/config/index.js (single source of truth per concern).
  const platformFeePercent = config.fees.platformPercent;
  const minimumFeeXLM      = config.fees.minXLM;
  const maximumFeeXLM      = config.fees.maxXLM;

  const networkStatus = serviceContainer.getNetworkStatusService().getStatus();

  // Fee selection (percentile from /fee_stats, cached, bounded by a max cap) is
  // centralised in feeCalculator and computed in integer stroops.
  const feeSelection = feeCalculator.selectFee({
    networkStatus,
    fallbackStroops: STELLAR_BASE_FEE_STROOPS,
  });

  const baseFeeStroops = feeSelection.feeStroops;
  const baseFeeXLM     = feeCalculator.stroopsToXLM(baseFeeStroops);

  const feeSource     = feeSelection.source;
  const lastUpdatedAt = (networkStatus && networkStatus.timestamp) || new Date().toISOString();
  const congestion    = mapCongestion(networkStatus);

  // Worked example for the public endpoint (integer stroops internally).
  const exampleAmount      = FEE_EXAMPLE_AMOUNT_XLM;
  const exampleAmountStroops = feeCalculator.xlmToStroops(exampleAmount);
  const platformFeeStroops = feeCalculator.computePlatformFeeStroops(
    exampleAmountStroops,
    platformFeePercent,
    feeCalculator.xlmToStroops(minimumFeeXLM),
  );
  const platformFee        = feeCalculator.stroopsToXLM(platformFeeStroops);
  const totalCost          = feeCalculator.stroopsToXLM(exampleAmountStroops + platformFeeStroops + baseFeeStroops);

  const minimumTotalFeeXLM = feeCalculator.stroopsToXLM(
    feeCalculator.xlmToStroops(minimumFeeXLM) + baseFeeStroops,
  );

  res.json({
    application: {
      platformFeePercent,
      minimumFeeXLM,
      maximumFeeXLM,
      feeCalculationExample: {
        donationAmount: exampleAmount,
        platformFee,
        stellarFee: baseFeeXLM,
        totalCost,
      },
    },
    stellar: {
      baseFeeStroops,
      baseFeeXLM,
      feeSource,
      feePercentile: feeSelection.percentile,
      feeCapStroops: feeSelection.capStroops,
      feeCapXLM: feeCalculator.stroopsToXLM(feeSelection.capStroops),
      capped: feeSelection.capped,
      lastUpdatedAt,
      networkCongestion: congestion,
    },
    total: {
      minimumTotalFeeXLM,
      note: 'Total fee = max(platformFee, minimumFeeXLM) + stellarBaseFee',
    },
  });
}));

module.exports = router;
