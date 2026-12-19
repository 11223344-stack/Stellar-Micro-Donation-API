'use strict';

/**
 * DonationService — pathPayments (#2202)
 *
 * RESPONSIBILITY: Path-payment estimation for cross-asset donations
 * OWNER: Backend Team
 * DEPENDENCIES: StellarService (via service), stellarAsset
 *
 * Methods here run with `this` bound to the DonationService instance: the
 * facade in ../DonationService.js delegates to them with Function#apply, so
 * public signatures and instance overrides (this.stellarService, this.<method>)
 * behave exactly as before the split.
 */

const { ValidationError } = require('../../utils/errors');
const { parseAssetInput, serializeAsset } = require('../../utils/stellarAsset');

/** Destination asset used when a donation does not name one. */
const DEFAULT_DESTINATION_ASSET = {
  type: 'native',
  code: 'XLM',
  issuer: null,
};

const methods = {
  /**
   * Estimate the best server-side path payment route for a donation quote.
   *
   * @param {Object} params - Estimate parameters.
   * @param {string|Object} params.sourceAsset - Source asset definition.
   * @param {number} params.sourceAmount - Source amount.
   * @param {string|Object} [params.destAsset] - Destination asset definition.
   * @param {number} [params.destAmount] - Destination amount.
   * @returns {Promise<Object>} Path estimate payload.
   */
  async estimateDonationPath({ sourceAsset, sourceAmount, destAsset, destAmount }) {
    const normalizedSourceAsset = parseAssetInput(sourceAsset, 'sourceAsset');
    const normalizedDestAsset = destAsset
      ? parseAssetInput(destAsset, 'destAsset')
      : DEFAULT_DESTINATION_ASSET;

    if (sourceAmount !== undefined && sourceAmount !== null) {
      this.validatePaymentAmount(sourceAmount, 'sourceAmount');
    }
    if (destAmount !== undefined && destAmount !== null) {
      this.validatePaymentAmount(destAmount, 'destAmount');
    }

    const estimate = await this.stellarService.discoverBestPath({
      sourceAsset: normalizedSourceAsset,
      sourceAmount: sourceAmount !== undefined && sourceAmount !== null ? sourceAmount.toString() : undefined,
      destAsset: normalizedDestAsset,
      destAmount: destAmount !== undefined && destAmount !== null ? destAmount.toString() : undefined,
    });

    if (!estimate) {
      throw new ValidationError('No conversion path found for the requested asset pair');
    }

    return {
      sourceAsset: serializeAsset(normalizedSourceAsset),
      sourceAmount: estimate.sourceAmount,
      destAsset: serializeAsset(normalizedDestAsset),
      destAmount: estimate.destAmount,
      conversionRate: estimate.conversionRate,
      path: estimate.path,
    };
  },
};

module.exports = methods;
module.exports.DEFAULT_DESTINATION_ASSET = DEFAULT_DESTINATION_ASSET;
