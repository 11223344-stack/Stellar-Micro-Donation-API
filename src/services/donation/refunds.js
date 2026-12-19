'use strict';

/**
 * DonationService — refunds (#2202)
 *
 * RESPONSIBILITY: Refunds and overpayment returns
 * OWNER: Backend Team
 * DEPENDENCIES: Database, StellarService (via service), WebhookService, Transaction model
 *
 * Methods here run with `this` bound to the DonationService instance: the
 * facade in ../DonationService.js delegates to them with Function#apply, so
 * public signatures and instance overrides (this.stellarService, this.<method>)
 * behave exactly as before the split.
 */

const { bestEffort } = require('../../utils/bestEffort');
const Database = require('../../utils/database');
const Transaction = require('../../models/transaction');
const encryption = require('../../utils/encryption');
const { STROOPS_PER_XLM } = require('../../constants');
const { TRANSACTION_STATES } = require('../../utils/transactionStateMachine');
const { ValidationError, BusinessLogicError, ERROR_CODES } = require('../../utils/errors');
const log = require('../../utils/log');
const WebhookService = require('../WebhookService');
const crypto = require('crypto');
const { readEnv } = require('../../config/env');

/**
 * Build the 32-byte hex hash memo used on refund transactions.
 * Hex-encoded sha256 of the refund reference, so it always fits Stellar's memo limit.
 *
 * @param {string} donationId
 * @returns {string} 64-character hex digest
 */
function refundMemoHash(donationId) {
  return crypto.createHash('sha256').update(`REFUND:${donationId}`).digest('hex');
}

const methods = {
  /**
   * Mark one refund attempt as failed, touching only that attempt's rows.
   * Never throws: the original error is more useful to the caller than a
   * secondary failure during cleanup.
   * @private
   */
  async _markRefundAttemptFailed({ refundId, ledgerId, errorMessage, requestId }) {
    try {
      await Database.run(`UPDATE refunds SET status = 'failed' WHERE id = ?`, [refundId]);
      if (ledgerId) {
        await Database.run(
          `UPDATE refund_transactions SET status = 'failed', error = ? WHERE id = ?`,
          [errorMessage || null, ledgerId]
        );
      }
    } catch (cleanupErr) {
      log.error('DONATION_SERVICE', 'Failed to mark refund attempt as failed', {
        requestId,
        refundId,
        ledgerId,
        error: cleanupErr.message,
      });
    }
  },

  /**
   * Record a successful refund attempt in both ledgers, keyed by primary key.
   * The on-chain transfer already happened, so a failure here is logged with
   * the data needed for reconciliation rather than reported as a failed refund,
   * which would invite a duplicate retry.
   * @private
   */
  async _completeRefundAttempt({ refundId, ledgerId, donationId, reverseResult, requestId }) {
    try {
      await Database.run(
        `UPDATE refunds SET reverse_transaction_id = ?, stellar_ledger = ?, status = 'completed' WHERE id = ?`,
        [reverseResult.transactionId, reverseResult.ledger, refundId]
      );
      await Database.run(
        `UPDATE refund_transactions SET reverse_transaction_id = ?, stellar_ledger = ?, status = 'completed', completed_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [reverseResult.transactionId, reverseResult.ledger, ledgerId]
      );
    } catch (completeErr) {
      log.error('DONATION_SERVICE', 'Refund submitted on-chain but ledger completion failed; manual reconciliation required', {
        requestId,
        donationId,
        refundId,
        ledgerId,
        reverseTxId: reverseResult.transactionId,
        ledger: reverseResult.ledger,
        error: completeErr.message,
      });
    }
  },

  /**
   * Refund a confirmed donation by creating a reverse Stellar transaction
   * @param {string} donationId - ID of the donation to refund
   * @param {Object} params - Refund parameters
   * @param {string} params.reason - Reason for refund
   * @param {string} params.requestId - Request ID for logging
   * @returns {Promise<Object>} Refund result with reverse transaction details
   * @throws {NotFoundError} If donation not found
   * @throws {ValidationError} If donation is not eligible for refund
   * @throws {BusinessLogicError} If refund fails
   */
  async approveOverpaymentReturn(donationId, { recipientSecret, requestId } = {}) {
    const donation = this.getDonationById(donationId);
    if (!donation.overpaymentFlagged || !donation.overpaymentDetails) throw new ValidationError('Donation has no detected overpayment');
    if (donation.overpaymentReturnStatus === 'completed') return { alreadyProcessed: true, donationId, amount: donation.overpaymentDetails.excessAmount, status: 'completed', reverseTxId: donation.overpaymentReturnTxId };
    if (donation.overpaymentReturnStatus === 'rejected') throw new BusinessLogicError(ERROR_CODES.TRANSACTION_FAILED, 'Overpayment return was rejected');
    if (!recipientSecret) throw new ValidationError('recipientSecret is required to approve an overpayment return');
    const amount = Number(donation.overpaymentDetails.excessAmount);
    if (!Number.isFinite(amount) || amount <= 0) throw new ValidationError('Overpayment amount is invalid');
    const reverseResult = await this.stellarService.sendDonation({ sourceSecret: recipientSecret, destinationPublic: donation.donor, amount, memo: `CHANGE:${donationId}` });
    donation.overpaymentReturnStatus = 'completed';
    donation.overpaymentReturnTxId = reverseResult.transactionId;
    Transaction.saveTransactions(Transaction.loadTransactions());
    await WebhookService.deliver('donation.overpayment_returned', { donationId, amount, transactionId: reverseResult.transactionId, requestId }).catch(bestEffort('src/services/donation/refunds.js'));
    return { donationId, amount, status: 'completed', reverseTxId: reverseResult.transactionId, ledger: reverseResult.ledger };
  },

  async refundDonation(donationId, { reason, notes, idempotencyKey, recipientSecret, requestId }) {
    const StellarSdk = require('../stellar/sdk.js');
    const { BusinessLogicError, DuplicateError, ValidationError } = require('../../utils/errors');
    const AuditLogService = require('../AuditLogService');
    const WebhookService = require('../WebhookService');

    log.debug('DONATION_SERVICE', 'Processing refund request', {
      requestId,
      donationId,
      reason
    });

    // Get the original donation
    const donation = this.getDonationById(donationId);

    // Idempotency: if idempotencyKey provided, check for existing refund with same key
    if (idempotencyKey) {
      const existing = await Database.get(
        `SELECT * FROM refunds WHERE idempotency_key = ? LIMIT 1`,
        [idempotencyKey]
      ).catch(() => null);
      if (existing) {
        return {
          refundId: existing.id,
          originalDonationId: donationId,
          reverseTxId: existing.reverse_transaction_id,
          amount: existing.amount,
          reason: existing.reason,
          refundedAt: existing.refunded_at,
          status: existing.status,
          alreadyProcessed: true,
        };
      }
    }

    // Double-refund prevention: check if donation is already refunded
    if (donation.status === 'refunded') {
      throw new DuplicateError(
        'Donation has already been refunded',
        ERROR_CODES.DUPLICATE_DONATION
      );
    }

    // Check if donation is in completed/confirmed status
    if (donation.status !== TRANSACTION_STATES.CONFIRMED && donation.status !== 'completed') {
      throw new BusinessLogicError(
        ERROR_CODES.TRANSACTION_FAILED,
        `Cannot refund donation with status "${donation.status}". Only completed donations can be refunded.`,
        { donationId, currentStatus: donation.status }
      );
    }

    // Recipient verification: derive public key from recipientSecret and compare to donation.recipient
    if (recipientSecret) {
      let derivedPublicKey;
      try {
        derivedPublicKey = StellarSdk.Keypair.fromSecret(recipientSecret).publicKey();
      } catch {
        throw new ValidationError('recipientSecret is not a valid Stellar secret key');
      }
      if (derivedPublicKey !== donation.recipient) {
        throw new ValidationError('recipientSecret does not match the original donation recipient');
      }
    }

    // Check refund eligibility window (hours-based, default 24)
    const refundWindowHours = readEnv('REFUND_WINDOW_HOURS');
    const donationTimestamp = new Date(donation.timestamp);
    const hoursSinceDonation = (Date.now() - donationTimestamp.getTime()) / (1000 * 60 * 60);

    if (hoursSinceDonation > refundWindowHours) {
      throw new BusinessLogicError(
        'REFUND_WINDOW_EXPIRED',
        `Refund window has expired. Donations can only be refunded within ${refundWindowHours} hours of creation.`,
        {
          donationId,
          donationDate: donation.timestamp,
          hoursSinceDonation: Math.floor(hoursSinceDonation),
          refundWindowHours
        }
      );
    }

    // Determine the secret key to use for signing the refund transaction.
    let secret;
    if (recipientSecret) {
      secret = recipientSecret;
    } else {
      // For non-custodial donations senderId is never populated, so we require
      // an explicit recipientSecret rather than silently falling back to an
      // unrelated account (the old `|| 1` fallback was a fund-safety bug).
      if (!donation.senderId) {
        throw new ValidationError(
          'recipientSecret is required to refund this donation: the donation has no ' +
          'associated custodial sender account. Provide the Stellar secret key of the ' +
          'original recipient account to authorise the refund.'
        );
      }
      const sender = await this.getUserById(donation.senderId, 'Sender');
      this.validateSenderSecret(sender);
      secret = encryption.decrypt(sender.encryptedSecret);
    }

    log.debug('DONATION_SERVICE', 'Creating reverse Stellar transaction', {
      requestId,
      donationId,
      amount: donation.amount,
      originalTxId: donation.stellarTxId
    });

    // Each attempt gets its own placeholder id so concurrent or retried refunds
    // for the same donation never share a ledger key (#1947). The refunds table
    // requires a non-null, unique reverse_transaction_id, so the placeholder is
    // replaced by the real Stellar hash on success.
    const attemptRef = `pending_${crypto.randomUUID()}`;
    let pendingRecord = null;
    let ledgerRecord = null;
    let reverseResult;

    try {
      // Record refund as pending before submitting to Stellar. Ledger writes are
      // part of the refund itself and are not best-effort (#1946): if they fail,
      // nothing has been submitted yet, so the error is surfaced to the caller.
      pendingRecord = await Database.run(
        `INSERT INTO refunds (
          original_donation_id, reverse_transaction_id, amount, reason, notes,
          idempotency_key, refunded_at, stellar_ledger, status
        ) VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, ?, ?)`,
        [donationId, attemptRef, donation.amount, reason || null, notes || null, idempotencyKey || null, null, 'pending']
      );

      ledgerRecord = await Database.run(
        `INSERT INTO refund_transactions (original_donation_id, reverse_transaction_id, amount, reason, notes, idempotency_key, status)
         VALUES (?, ?, ?, ?, ?, ?, 'pending')`,
        [donationId, attemptRef, donation.amount, reason || null, notes || null, idempotencyKey || null]
      );

      // Only one processing refund per donation is allowed (partial unique index,
      // migration 061). A violation here means a concurrent refund is in flight.
      try {
        await Database.run(`UPDATE refunds SET status = 'processing' WHERE id = ?`, [pendingRecord.id]);
      } catch (processingErr) {
        if (/UNIQUE constraint failed/i.test(processingErr.message || '')) {
          throw new DuplicateError(
            'A refund is already in progress for this donation',
            ERROR_CODES.DUPLICATE_DONATION
          );
        }
        throw processingErr;
      }

      log.debug('DONATION_SERVICE', 'Creating reverse Stellar transaction', {
        requestId,
        donationId,
        amount: donation.amount,
        attemptRef,
      });

      // Stellar text memos are capped at 28 bytes, so a "REFUND:<uuid>" text
      // memo always overflows. Use a 32-byte hash memo instead: reconciliation
      // can recompute sha256('REFUND:' + donationId) to match the refund.
      reverseResult = await this.stellarService.sendDonation({
        sourceSecret: secret,
        destinationPublic: donation.donor,
        amount: donation.amount,
        memo: refundMemoHash(donationId),
        memoType: 'hash'
      });
    } catch (err) {
      // Mark only this attempt's rows. Nothing was confirmed on-chain at this point.
      if (pendingRecord) {
        await this._markRefundAttemptFailed({
          refundId: pendingRecord.id,
          ledgerId: ledgerRecord ? ledgerRecord.id : null,
          errorMessage: err.message,
          requestId,
        });
      }
      throw err;
    } finally {
      // The signing secret must not outlive this attempt on any path (#1947).
      secret = null;
    }

    log.debug('DONATION_SERVICE', 'Reverse transaction successful', {
      requestId,
      reverseTxId: reverseResult.transactionId,
      ledger: reverseResult.ledger
    });

    // The Stellar transaction is final from here on. Completion writes are keyed
    // by this attempt's primary keys so no other ledger row is touched.
    await this._completeRefundAttempt({
      refundId: pendingRecord.id,
      ledgerId: ledgerRecord.id,
      donationId,
      reverseResult,
      requestId,
    });

    // Update original donation status to refunded
    Transaction.updateStatus(donationId, 'refunded', {
      refundId: pendingRecord.id,
      reverseTxId: reverseResult.transactionId,
      reverseLedger: reverseResult.ledger,
      refundedAt: new Date().toISOString()
    });

    // Emit donation.refunded webhook event
    WebhookService.deliver('donation.refunded', {
      donationId,
      refundId: pendingRecord.id,
      amount: donation.amount,
      reverseTxId: reverseResult.transactionId,
      reason: reason || null,
      refundedAt: new Date().toISOString(),
    }).catch(bestEffort('src/services/donation/refunds.js'));

    // Log refund in audit trail
    await AuditLogService.log({
      category: AuditLogService.CATEGORY.FINANCIAL_OPERATION,
      action: AuditLogService.ACTION.DONATION_CREATED,
      severity: AuditLogService.SEVERITY.MEDIUM,
      result: 'SUCCESS',
      requestId,
      resource: `donation:${donationId}`,
      details: {
        operation: 'refund',
        originalDonationId: donationId,
        refundId: pendingRecord.id,
        amount: donation.amount,
        reason,
        reverseTxId: reverseResult.transactionId,
        originalTxId: donation.stellarTxId
      }
    });

    log.info('DONATION_SERVICE', 'Refund processed successfully', {
      requestId,
      donationId,
      refundId: pendingRecord.id,
      reverseTxId: reverseResult.transactionId
    });

    const actualFee = reverseResult.feePaid !== undefined
      ? reverseResult.feePaid
      : (reverseResult.fee !== undefined ? reverseResult.fee : (reverseResult.fee_charged !== undefined ? reverseResult.fee_charged : 100));
    const networkFeeDeducted = typeof actualFee === 'number' && actualFee >= 100 ? actualFee / STROOPS_PER_XLM : Number(actualFee || 0);

    const analyticsFeePercentage = donation.analyticsFeePercentage !== undefined ? donation.analyticsFeePercentage : 0;
    const analyticsFee = donation.analyticsFee !== undefined
      ? donation.analyticsFee
      : (donation.amount * analyticsFeePercentage) / 100;
    const refundedAmount = donation.amount - analyticsFee;

    return {
      refundId: pendingRecord.id,
      originalDonationId: donationId,
      reverseTxId: reverseResult.transactionId,
      reverseLedger: reverseResult.ledger,
      amount: donation.amount,
      refundedAmount: refundedAmount > 0 ? refundedAmount : donation.amount,
      analyticsFeeRetained: analyticsFee,
      networkFeeDeducted,
      reason,
      notes: notes || null,
      refundedAt: new Date().toISOString(),
      status: 'completed',
    };
  },
};

module.exports = methods;
module.exports.refundMemoHash = refundMemoHash;
