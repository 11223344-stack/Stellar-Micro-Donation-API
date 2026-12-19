'use strict';

/**
 * DonationService — batch (#2202)
 *
 * RESPONSIBILITY: Batch donation processing and per-item follow-up
 * OWNER: Backend Team
 * DEPENDENCIES: Database, StellarService (via service), priceOracle
 *
 * Methods here run with `this` bound to the DonationService instance: the
 * facade in ../DonationService.js delegates to them with Function#apply, so
 * public signatures and instance overrides (this.stellarService, this.<method>)
 * behave exactly as before the split.
 */

const Database = require('../../utils/database');
const Transaction = require('../../models/transaction');
const encryption = require('../../utils/encryption');
const { calculateAnalyticsFee } = require('../../utils/feeCalculator');
const { sanitizeIdentifier } = require('../../utils/sanitizer');
const MatchingProgramService = require('../MatchingProgramService');
const CorporateMatchingService = require('../CorporateMatchingService');
const log = require('../../utils/log');
const priceOracle = require('../PriceOracleService');

const methods = {
  /**
   * Process a batch of donations (up to 100).
   * Donations sharing the same donor are grouped into a single multi-operation Stellar transaction.
   * If batch transaction fails, falls back to processing donations individually.
   * @param {Array<{amount, currency, donor, recipient, memo, idempotencyKey, campaign_id?}>} donations
   * @returns {Promise<Array<{index, success, data?, error?}>>}
   */
  async processBatch(donations) {
    // Group by donor (same sender → single multi-op tx)
    const groups = new Map();
    donations.forEach((d, index) => {
      const key = d.donor || 'Anonymous';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ ...d, index });
    });

    const results = new Array(donations.length);

    await Promise.all([...groups.values()].map(async (group) => {
      // Resolve & validate each donation in the group
      const prepared = [];
      for (const d of group) {
        try {
          const sanitizedDonor = d.donor ? sanitizeIdentifier(d.donor) : 'Anonymous';
          const sanitizedRecipient = sanitizeIdentifier(d.recipient);
          const normalizedCurrency = (d.currency || 'XLM').toUpperCase();
          let xlmAmount = parseFloat(d.amount);

          if (normalizedCurrency !== 'XLM') {
            xlmAmount = await priceOracle.convertToXLM(d.amount, normalizedCurrency);
          }

          this.validateDonationAmount(xlmAmount, sanitizedDonor);
          const memoResult = this.validateAndSanitizeMemo(d.memo);

          prepared.push({ d, sanitizedDonor, sanitizedRecipient, xlmAmount, memo: memoResult.sanitized });
        } catch (err) {
          results[d.index] = { index: d.index, success: false, error: { code: err.code || 'VALIDATION_ERROR', message: err.message } };
        }
      }

      if (prepared.length === 0) return;

      // First attempt: multi-op Stellar transaction for the whole group
      let batchSuccess = false;
      let stellarResult = null;
      
      try {
        const sender = await this.getUserById(prepared[0].sanitizedDonor, 'Donor').catch(() => null);
        
        if (sender && sender.encryptedSecret) {
          const secret = encryption.decrypt(sender.encryptedSecret);
          const payments = prepared.map(p => ({
            destinationPublic: p.sanitizedRecipient,
            amount: p.xlmAmount.toString(),
            memo: p.memo,
          }));
          stellarResult = await this.stellarService.sendBatchDonations(secret, payments);
          batchSuccess = true;
        }
      } catch (batchError) {
        log.warn('DONATION_SERVICE', 'Batch transaction failed, falling back to individual donations', {
          donor: prepared[0].sanitizedDonor,
          error: batchError.message,
          donationCount: prepared.length
        });
        batchSuccess = false;
      }

      // If batch succeeded, process all donations as successful
      if (batchSuccess) {
        for (const p of prepared) {
          const feeCalc = calculateAnalyticsFee(p.xlmAmount);
          const transaction = Transaction.create({
            amount: p.xlmAmount,
            originalAmount: (p.d.currency || 'XLM').toUpperCase() !== 'XLM' ? p.d.amount : undefined,
            originalCurrency: (p.d.currency || 'XLM').toUpperCase() !== 'XLM' ? (p.d.currency).toUpperCase() : undefined,
            donor: p.sanitizedDonor,
            recipient: p.sanitizedRecipient,
            memo: p.memo,
            idempotencyKey: p.d.idempotencyKey,
            analyticsFee: feeCalc.fee,
            analyticsFeePercentage: feeCalc.feePercentage,
            ...(stellarResult ? { stellarTxId: stellarResult.transactionId, stellarLedger: stellarResult.ledger } : {}),
          });
          
          // Process campaign, matching, and corporate matching for batch donations
          await this.processBatchDonationFollowUp(transaction, p.d.campaign_id, p.sanitizedDonor).catch(err => {
            log.error('DONATION_SERVICE', 'Failed to process batch donation follow-up', {
              donationIndex: p.d.index,
              error: err.message
            });
          });
          
          results[p.d.index] = { index: p.d.index, success: true, data: transaction };
        }
      } else {
        // Batch failed - fall back to processing donations individually
        await Promise.all(prepared.map(async (p) => {
          try {
            const sender = await this.getUserById(p.sanitizedDonor, 'Donor').catch(() => null);
            let individualStellarResult = null;

            if (sender && sender.encryptedSecret) {
              const secret = encryption.decrypt(sender.encryptedSecret);
              individualStellarResult = await this.stellarService.sendDonation({
                sourceSecret: secret,
                destinationPublic: p.sanitizedRecipient,
                amount: p.xlmAmount.toString(),
                memo: p.memo
              });
            }

            const feeCalc = calculateAnalyticsFee(p.xlmAmount);
            const transaction = Transaction.create({
              amount: p.xlmAmount,
              originalAmount: (p.d.currency || 'XLM').toUpperCase() !== 'XLM' ? p.d.amount : undefined,
              originalCurrency: (p.d.currency || 'XLM').toUpperCase() !== 'XLM' ? (p.d.currency).toUpperCase() : undefined,
              donor: p.sanitizedDonor,
              recipient: p.sanitizedRecipient,
              memo: p.memo,
              idempotencyKey: p.d.idempotencyKey,
              analyticsFee: feeCalc.fee,
              analyticsFeePercentage: feeCalc.feePercentage,
              ...(individualStellarResult ? { stellarTxId: individualStellarResult.transactionId, stellarLedger: individualStellarResult.ledger } : {}),
            });
            
            // Process campaign, matching, and corporate matching for individual donations
            await this.processBatchDonationFollowUp(transaction, p.d.campaign_id, p.sanitizedDonor).catch(err => {
              log.error('DONATION_SERVICE', 'Failed to process individual donation follow-up', {
                donationIndex: p.d.index,
                error: err.message
              });
            });
            
            results[p.d.index] = { index: p.d.index, success: true, data: transaction };
          } catch (individualError) {
            results[p.d.index] = { 
              index: p.d.index, 
              success: false, 
              error: { 
                code: individualError.code || 'TRANSACTION_FAILED', 
                message: individualError.message,
                fallback: true // Indicate this was a fallback attempt
              } 
            };
          }
        }));
      }
    }));

    return results;
  },

  /**
   * Process follow-up actions for batch donations (campaign, matching, corporate matching)
   * This is a shared helper used by processBatch() to ensure consistent processing
   * @param {Object} transaction - Created transaction object
   * @param {number} campaignId - Campaign ID (optional)
   * @param {string} donorPublicKey - Donor's public key
   */
  async processBatchDonationFollowUp(transaction, campaignId, donorPublicKey) {
    // Process campaign contribution if campaign_id is provided
    if (campaignId) {
      await this.processCampaignContribution(campaignId, transaction.amount).catch(err => {
        log.error('DONATION_SERVICE', 'Failed to update campaign contribution', { error: err.message });
      });
    }

    // Process donation matching programs (non-blocking)
    try {
      const matchingDonations = await MatchingProgramService.processMatchingDonation({
        id: transaction.id,
        amount: String(transaction.amount),
        campaign_id: campaignId || null
      });
      if (matchingDonations.length > 0) {
        transaction.matchingDonations = matchingDonations;
      }
    } catch (err) {
      log.error('DONATION_SERVICE', 'Failed to process donation matching', { error: err.message });
    }

    // Process corporate matching programs (non-blocking)
    try {
      // Get sender user ID from public key
      const senderUser = await Database.get('SELECT id FROM users WHERE publicKey = ?', [donorPublicKey]);
      if (senderUser) {
        const corporateMatchingResults = await CorporateMatchingService.processCorporateMatching({
          id: transaction.id,
          amount: transaction.amount,
          senderId: senderUser.id,
          timestamp: transaction.timestamp
        });
        if (corporateMatchingResults.length > 0) {
          transaction.corporateMatchingDonations = corporateMatchingResults;
        }
      }
    } catch (err) {
      log.error('DONATION_SERVICE', 'Failed to process corporate matching', { error: err.message });
    }
  },
};

module.exports = methods;
