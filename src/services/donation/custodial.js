'use strict';

/**
 * DonationService — custodial (#2202)
 *
 * RESPONSIBILITY: Custodial donation flow: validate, sign and submit a donation from a custodial wallet
 * OWNER: Backend Team
 * DEPENDENCIES: Database, StellarService (via service), LimitService, encryption
 *
 * Methods here run with `this` bound to the DonationService instance: the
 * facade in ../DonationService.js delegates to them with Function#apply, so
 * public signatures and instance overrides (this.stellarService, this.<method>)
 * behave exactly as before the split.
 */

const Database = require('../../utils/database');
const Transaction = require('../../models/transaction');
const encryption = require('../../utils/encryption');
const { toStroops, fromStroops } = require('../../utils/money');
const { sanitizeMemo } = require('../../utils/sanitizer');
const { withTimeout } = require('../../utils/timeoutHandler');
const { TRANSACTION_STATES } = require('../../utils/transactionStateMachine');
const { ValidationError, BusinessLogicError, ERROR_CODES } = require('../../utils/errors');
const { checkConfirmations } = require('../../utils/confirmationChecker');
const { CONFIRMATION_THRESHOLD } = require('../../config/confirmationThreshold');
const LimitService = require('../LimitService');
const DonationVelocityService = require('../DonationVelocityService');
const MatchingProgramService = require('../MatchingProgramService');
const log = require('../../utils/log');
const { buildOverpaymentRecord } = require('../../utils/overpaymentDetector');
const donationEvents = require('../../events/donationEvents');

const methods = {
  /**
   * Send donation from one wallet to another (custodial)
   * @param {Object} params - Donation parameters
   * @param {number} params.senderId - Sender user ID
   * @param {number} params.receiverId - Receiver user ID
   * @param {number} params.amount - Donation amount
   * @param {string} params.memo - Optional memo
   * @param {string} params.idempotencyKey - Idempotency key
   * @param {string} params.requestId - Request ID for logging
   * @returns {Promise<Object>} Donation result with transaction details
   */
  async sendCustodialDonation({ senderId, receiverId, amount, memo, notes, tags, apiKeyId, campaign_id, idempotencyKey, requestId, asset = null }) {
    log.debug('DONATION_SERVICE', 'Processing custodial donation', {
      requestId,
      senderId,
      receiverId,
      amount,
      hasMemo: !!memo,
      hasNotes: !!notes,
      tagsCount: tags ? tags.length : 0
    });

    // Get sender and receiver
    const sender = await this.getUserById(senderId, 'Sender');
    const receiver = await this.getUserById(receiverId, 'Receiver');

    // Validate sender and receiver are different (prevent self-donation)
    if (sender.publicKey === receiver.publicKey) {
      throw new ValidationError('Sender and recipient cannot be the same wallet', null, ERROR_CODES.INVALID_REQUEST);
    }

    log.debug('DONATION_SERVICE', 'Users retrieved', {
      requestId,
      senderFound: !!sender,
      receiverFound: !!receiver
    });

    // Validate sender has secret key
    this.validateSenderSecret(sender);

    // Check per-wallet donation limits
    await LimitService.checkLimits(senderId, amount);

    // Check per-recipient velocity limits (before Stellar transaction)
    await DonationVelocityService.checkVelocityLimits(senderId, receiverId, amount);

    // #1157: Idempotency replay — if this key was already committed, return the original
    if (idempotencyKey) {
      const existing = await Database.get(
        'SELECT * FROM transactions WHERE idempotencyKey = ?',
        [idempotencyKey]
      );
      if (existing) {
        log.info('DONATION_SERVICE', 'Idempotency replay: returning existing transaction', {
          requestId,
          idempotencyKey,
          existingId: existing.id,
        });
        const { dailyRemaining, monthlyRemaining } = await LimitService.getRemainingLimits(senderId);
        return {
          id: existing.id,
          stellarTxId: existing.stellar_tx_id,
          ledger: existing.ledger,
          amount,
          sender: sender.publicKey,
          receiver: receiver.publicKey,
          timestamp: existing.timestamp,
          status: TRANSACTION_STATES.SUBMITTED,
          remainingLimits: { dailyRemaining, monthlyRemaining },
          replayed: true,
        };
      }
    }

    // Sanitize memo to prevent XSS and injection attacks
    const sanitizedMemo = memo ? sanitizeMemo(memo) : undefined;

    // Decrypt sender's secret key
    const secret = encryption.decrypt(sender.encryptedSecret);

    // Check sender balance and minimum reserve before submitting (max 2s to avoid slowing donation flow)
    // Custom tokens do not spend the native reserve; skip the XLM reserve check for those payments.
    if (!asset || asset.type === 'native') {
    try {
      const reserveCheck = await withTimeout(
        this.stellarService.accounts.checkDonationReserve(sender.publicKey, String(amount)),
        2000,
        'reserveCheck'
      );

      // Recompute availability in stroops (balance − minimum reserve − selling
      // liabilities − fee) so float rounding can never let an unaffordable
      // donation slip through to Horizon.
      const amountStroops = toStroops(amount);
      const balanceStroops = toStroops(reserveCheck.currentBalance || 0);
      const reserveStroops = toStroops(reserveCheck.minimumReserve || 0);
      const liabilitiesStroops = toStroops(reserveCheck.sellingLiabilities || 0);
      const feeStroops = toStroops(reserveCheck.fee || 0);
      const availableStroops = balanceStroops - reserveStroops - liabilitiesStroops - feeStroops;

      if (!reserveCheck.sufficient || amountStroops > availableStroops) {
        const available = fromStroops(availableStroops > 0 ? availableStroops : 0);
        throw new BusinessLogicError(
          ERROR_CODES.INSUFFICIENT_BALANCE,
          `Insufficient balance: donation of ${fromStroops(amountStroops)} XLM exceeds the available balance of ${available} XLM after the minimum reserve of ${fromStroops(reserveStroops)} XLM, selling liabilities of ${fromStroops(liabilitiesStroops)} XLM and network fee of ${fromStroops(feeStroops)} XLM.`,
          {
            code: ERROR_CODES.INSUFFICIENT_BALANCE,
            availableBalance: available,
            requestedAmount: fromStroops(amountStroops),
            minimumReserve: fromStroops(reserveStroops),
            sellingLiabilities: fromStroops(liabilitiesStroops),
            fee: fromStroops(feeStroops),
          }
        );
      }
    } catch (err) {
      if (err instanceof BusinessLogicError) throw err;
      // Reserve check timed out or failed — log and proceed optimistically
      log.warn('DONATION_SERVICE', 'Reserve check skipped', { requestId, error: err.message });
    }
    }

    log.debug('DONATION_SERVICE', 'Initiating Stellar transaction', {
      requestId
    });

    // Execute Stellar transaction with sanitized memo
    const stellarResult = await this.stellarService.sendDonation({
      sourceSecret: secret,
      destinationPublic: receiver.publicKey,
      amount: amount,
      memo: sanitizedMemo,
      ...(asset ? { asset } : {}),
    });

    log.debug('DONATION_SERVICE', 'Stellar transaction successful', {
      requestId,
      transactionId: stellarResult.hash,
      ledger: stellarResult.ledger
    });

    // Record in database with sanitized memo — amount stored as integer stroops.
    // The totals table update is atomic with the transactions INSERT so that a
    // rollback can never leave totals incremented without a corresponding row.
    // Issue #1591: All local database writes for a single Stellar transaction are
    // wrapped in a transaction. If any write fails, the entire transaction rolls back.
    // Issue #1807: state is only written after the Stellar submission succeeded, so
    // a failed operation leaves no partial writes behind.
    const amountStroops = toStroops(amount);
    const DonationTotalsRepository = require('../DonationTotalsRepository');
    const totalsRepo = new DonationTotalsRepository();
    let dbResult;
    try {
      dbResult = await Database.runTransaction(async (tx) => {
        const r = await tx.run(
          'INSERT INTO transactions (senderId, receiverId, amount, memo, notes, tags, timestamp, idempotencyKey, stellar_tx_id) VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, ?, ?)',
          [senderId, receiverId, amountStroops, sanitizedMemo, notes || null, JSON.stringify(tags || []), idempotencyKey, stellarResult.transactionId]
        );
        await totalsRepo.incrementTotal(String(receiverId), amountStroops, tx);
        return r;
      });
    } catch (err) {
      log.error('DONATION_SERVICE', 'Failed to persist donation after Stellar success; local state unchanged', {
        requestId,
        transactionId: stellarResult.transactionId,
        error: err.message,
      });
      throw err;
    }

    // Emit donation.created to trigger cache invalidation and other listeners (non-blocking).
    // emitLifecycleEvent() wraps each listener in its own try/catch so a single
    // failing listener cannot prevent sibling listeners from running.
    donationEvents.emitLifecycleEvent(donationEvents.constructor.EVENTS?.CREATED || 'donation.created', {
      id: dbResult.id,
      senderId,
      receiverId,
      amount,
    });

    if (campaign_id) {
      await this.processCampaignContribution(campaign_id, amount).catch(err => {
        log.error('DONATION_SERVICE', 'Failed to update campaign contribution', { error: err.message });
      });
    }

    // Record velocity usage (non-blocking)
    DonationVelocityService.recordDonation(senderId, receiverId, amount).catch(err => {
      log.error('DONATION_SERVICE', 'Failed to record velocity', { error: err.message });
    });

    // Process donation matching programs (non-blocking)
    let matchingDonations = [];
    try {
      matchingDonations = await MatchingProgramService.processMatchingDonation({
        id: dbResult.id,
        amount: String(amount),
        campaign_id: campaign_id || null
      });
    } catch (err) {
      log.error('DONATION_SERVICE', 'Failed to process donation matching', { error: err.message });
    }

    // Detect overpayment from the on-chain amount; never let enrichment block persistence
    let overpayment = null;
    try {
      if (stellarResult.amount !== undefined && stellarResult.amount !== null) {
        overpayment = buildOverpaymentRecord(Number(stellarResult.amount), Number(amount), 0);
      }
    } catch (err) {
      log.error('DONATION_SERVICE', 'Failed to compute overpayment', { error: err.message });
    }

    // Record in JSON with state transitions. The record is created directly in
    // SUBMITTED state (the Stellar submission already succeeded) so a failure
    // here cannot leave a PENDING row that never advances.
    const transaction = Transaction.create({
      id: dbResult.id.toString(),
      amount: amount,
      donor: sender.publicKey,
      recipient: receiver.publicKey,
      status: TRANSACTION_STATES.SUBMITTED,
      notes: notes || null,
      tags: tags || [],
      apiKeyId: apiKeyId || null,
      stellarTxId: stellarResult.transactionId,
      stellarLedger: stellarResult.ledger,
      overpaymentFlagged: Boolean(overpayment),
      overpaymentDetails: overpayment || null,
      overpaymentReturnStatus: overpayment ? 'pending' : null
    });

    // Determine required confirmation threshold based on global config or donation amount.
    // For high-value donations (>= MULTISIG_THRESHOLD_XLM), enforce a minimum threshold
    // to ensure finality before marking as confirmed.
    let requiredThreshold = CONFIRMATION_THRESHOLD;
    const multisigConfig = require('../../config').donations;
    if (
      multisigConfig.multisigThresholdXLM !== null &&
      toStroops(amount) >= toStroops(String(multisigConfig.multisigThresholdXLM))
    ) {
      // High-value donation: override to use at least a threshold of 2 if configured threshold is 1
      requiredThreshold = Math.max(CONFIRMATION_THRESHOLD, 2);
      log.info('DONATION_SERVICE', 'High-value donation requires increased confirmation threshold', {
        requestId,
        amount,
        multisigThreshold: multisigConfig.multisigThresholdXLM,
        requiredThreshold,
      });
    }

    // Check if the transaction is already confirmed based on current ledger state.
    // stellarResult.ledger is the ledger the tx was included in.
    const confirmationResult = checkConfirmations(
      stellarResult.ledger,
      stellarResult.currentLedger || stellarResult.ledger,
      requiredThreshold
    );

    if (requiredThreshold > 1 && !confirmationResult.confirmed) {
      // Threshold is > 1 and not yet confirmed: transition to PENDING_CONFIRMATION.
      // A background worker will poll and advance to CONFIRMED when ready.
      Transaction.updateStatus(transaction.id, TRANSACTION_STATES.PENDING_CONFIRMATION, {
        transactionId: stellarResult.transactionId,
        ledger: stellarResult.ledger,
        confirmationThreshold: requiredThreshold,
        confirmations: confirmationResult.confirmations,
      });
      log.info('DONATION_SERVICE', 'Transaction awaiting multi-ledger confirmation', {
        requestId,
        transactionId: stellarResult.transactionId,
        confirmations: confirmationResult.confirmations,
        required: requiredThreshold,
        status: TRANSACTION_STATES.PENDING_CONFIRMATION,
      });
    } else if (confirmationResult.confirmed) {
      // Threshold met immediately (most common for threshold=1)
      Transaction.updateStatus(transaction.id, TRANSACTION_STATES.CONFIRMED, {
        transactionId: stellarResult.transactionId,
        ledger: stellarResult.ledger,
        confirmedAt: new Date().toISOString(),
        confirmations: confirmationResult.confirmations,
        confirmationThreshold: requiredThreshold,
      });
      log.info('DONATION_SERVICE', 'Transaction confirmed', {
        requestId,
        transactionId: stellarResult.transactionId,
        confirmations: confirmationResult.confirmations,
        threshold: requiredThreshold,
      });
    } else {
      // Threshold = 1 but not yet confirmed (rare edge case on submission)
      log.info('DONATION_SERVICE', 'Transaction submitted — awaiting confirmation threshold', {
        requestId,
        transactionId: stellarResult.transactionId,
        confirmations: confirmationResult.confirmations,
        required: requiredThreshold,
        status: TRANSACTION_STATES.SUBMITTED,
      });
    }

    // Get remaining limits for response headers
    const { dailyRemaining, monthlyRemaining } = await LimitService.getRemainingLimits(senderId);

    // Determine response status based on confirmation result
    let responseStatus = TRANSACTION_STATES.SUBMITTED;
    if (confirmationResult.confirmed) {
      responseStatus = TRANSACTION_STATES.CONFIRMED;
    } else if (requiredThreshold > 1) {
      responseStatus = TRANSACTION_STATES.PENDING_CONFIRMATION;
    }

    return {
      id: dbResult.id,
      stellarTxId: stellarResult.transactionId,
      ledger: stellarResult.ledger,
      amount: amount,
      sender: sender.publicKey,
      receiver: receiver.publicKey,
      timestamp: new Date().toISOString(),
      status: responseStatus,
      confirmations: confirmationResult.confirmations,
      confirmationThreshold: requiredThreshold,
      confirmed: confirmationResult.confirmed,
      remainingLimits: { dailyRemaining, monthlyRemaining },
      ...(matchingDonations.length > 0 && { matchingDonations })
    };
  },
};

module.exports = methods;
