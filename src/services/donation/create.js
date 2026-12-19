'use strict';

/**
 * DonationService — create (#2202)
 *
 * RESPONSIBILITY: Donation record creation: validation, limits, path payments, matching and events
 * OWNER: Backend Team
 * DEPENDENCIES: Database, Transaction model, LimitService, matching services, donationEvents
 *
 * Methods here run with `this` bound to the DonationService instance: the
 * facade in ../DonationService.js delegates to them with Function#apply, so
 * public signatures and instance overrides (this.stellarService, this.<method>)
 * behave exactly as before the split.
 */

const { bestEffort } = require('../../utils/bestEffort');
const Database = require('../../utils/database');
const Transaction = require('../../models/transaction');
const memoValidator = require('../../utils/memoValidator');
const { calculateAnalyticsFee } = require('../../utils/feeCalculator');
const { sanitizeIdentifier } = require('../../utils/sanitizer');
const { generatePseudonymousId } = require('../../utils/anonymization');
const { TRANSACTION_STATES } = require('../../utils/transactionStateMachine');
const { ValidationError, BusinessLogicError, ERROR_CODES } = require('../../utils/errors');
const MatchingProgramService = require('../MatchingProgramService');
const CorporateMatchingService = require('../CorporateMatchingService');
const log = require('../../utils/log');
const priceOracle = require('../PriceOracleService');
const { buildOverpaymentRecord } = require('../../utils/overpaymentDetector');
const memoCollisionDetector = require('../../utils/memoCollisionDetector');
const WebhookService = require('../WebhookService');
const { parseAssetInput, isSameAsset, serializeAsset } = require('../../utils/stellarAsset');
const { DEFAULT_DESTINATION_ASSET } = require('./pathPayments');

const methods = {
  /**
   * Create a non-custodial donation record
   * @param {Object} params - Donation parameters
   * @param {number} params.amount - Donation amount (in the specified currency)
   * @param {string} [params.currency='XLM'] - Currency of the amount (XLM, USD, EUR, GBP)
   * @param {string} params.donor - Donor identifier
   * @param {string} params.recipient - Recipient identifier
   * @param {string} params.memo - Optional memo
   * @param {string|Object} [params.sourceAsset] - Optional source asset for cross-asset payments
   * @param {number} [params.sourceAmount] - Optional source asset amount
   * @param {string} params.idempotencyKey - Idempotency key
   * @returns {Object} Created transaction
   */
  async createDonationRecord({
    amount,
    currency = 'XLM',
    donor,
    recipient,
    memo,
    notes,
    tags,
    memoType = 'text',
    apiKeyId,
    apiKeyRole = 'user',
    idempotencyKey,
    receivedAmount,
    sessionId,
    campaign_id = null,
    anonymous = false,
    sourceAsset,
    sourceAmount,
    sendAsset,
    receiveAsset,
    slippageTolerance,
    asset,
    validAfter = 0,
    validBefore = 0,
    validFrom = null,
    validUntil = null,
    memoEnvelope = null,
    encryptionMetadata = null,
    sdgCategories = [],
    correlationId = null,
    contractAddress = null,
  }) {
    if (validFrom) validAfter = Math.floor(new Date(validFrom).getTime() / 1000);
    if (validUntil) validBefore = Math.floor(new Date(validUntil).getTime() / 1000);
    if (!Number.isInteger(validAfter) || validAfter < 0) throw new ValidationError('validAfter must be a non-negative Unix timestamp');
    if (!Number.isInteger(validBefore) || validBefore < 0) throw new ValidationError('validBefore must be a non-negative Unix timestamp');
    if (validAfter && validBefore && validAfter >= validBefore) throw new ValidationError('validAfter must be strictly less than validBefore');
    if (validBefore && validBefore <= Math.floor(Date.now() / 1000)) throw new BusinessLogicError('TRANSACTION_EXPIRED', 'validUntil must be in the future');
    // Sanitize identifiers
    const rawDonor = donor ? sanitizeIdentifier(donor) : 'Anonymous';
    const rawRecipient = recipient ? sanitizeIdentifier(recipient) : null;

    // Validate donor and recipient are different (check raw values before anonymization)
    if (rawDonor && rawRecipient && rawDonor !== 'Anonymous' && rawDonor === rawRecipient) {
      throw new ValidationError('Sender and recipient cannot be the same wallet', null, ERROR_CODES.INVALID_REQUEST);
    }

    // When anonymous=true, replace the real wallet address with a pseudonymous ID.
    // The pseudonym is HMAC-SHA256(ANONYMIZATION_SECRET, publicKey) truncated, so it
    // is stable per wallet yet cannot be reversed by hashing known addresses. The
    // raw public key is never persisted on anonymous rows.
    let sanitizedDonor;
    let pseudonymousId = null;
    if (anonymous && rawDonor && rawDonor !== 'Anonymous') {
      pseudonymousId = generatePseudonymousId(rawDonor);
      sanitizedDonor = pseudonymousId;
    } else {
      sanitizedDonor = rawDonor;
    }

    const sanitizedRecipient = rawRecipient;

    // Validate memo with type-aware validation
    const memoResult = memoType && memoType !== 'text'
      ? memoValidator.validateWithType(memo, memoType)
      : this.validateAndSanitizeMemo(memo);

    if (sourceAmount !== undefined && sourceAmount !== null) {
      this.validatePaymentAmount(sourceAmount, 'sourceAmount');
    }

    if (!memoResult.valid) {
      throw new ValidationError(memoResult.error, null, memoResult.code);
    }

    if (amount <= 0) {
      throw new ValidationError('Amount must be positive');
    }

    // Validate tags against taxonomy
    this._validateTags(tags, apiKeyRole);

    // Currency conversion
    const normalizedCurrency = currency.toUpperCase();
    let xlmAmount = amount;
    if (normalizedCurrency !== 'XLM') {
      try {
        xlmAmount = await priceOracle.convertToXLM(amount, normalizedCurrency);
        log.info('DONATION_SERVICE', 'Currency converted', {
          originalAmount: amount,
          originalCurrency: normalizedCurrency,
          xlmAmount
        });
      } catch (err) {
        throw new ValidationError(`Currency conversion failed: ${err.message}`);
      }
    }

    // Validate XLM amount and limits
    this.validateDonationAmount(xlmAmount, sanitizedDonor);

    // Calculate analytics fee
    const feeCalculation = calculateAnalyticsFee(xlmAmount);

    // Detect overpayment — compare received amount vs (donation + expected fee)
    // receivedAmount defaults to amount when not explicitly provided (no overpayment)
    const effectiveReceived = (typeof receivedAmount === 'number' && Number.isFinite(receivedAmount))
      ? receivedAmount
      : amount;

    // feeCalculation.fee is an XLM display string (calculateAnalyticsFee() does all
    // arithmetic in integer stroops) — buildOverpaymentRecord() requires a number.
    const overpayment = buildOverpaymentRecord(effectiveReceived, amount, Number(feeCalculation.fee));

    if (overpayment) {
      log.warn('DONATION_SERVICE', 'Overpayment detected', {
        donor: sanitizedDonor,
        donationAmount: amount,
        expectedFee: feeCalculation.fee,
        expectedTotal: overpayment.expectedTotal,
        receivedAmount: overpayment.receivedAmount,
        excessAmount: overpayment.excessAmount,
        overpaymentPercentage: overpayment.overpaymentPercentage,
      });
      WebhookService.deliver('donation.overpayment_detected', {
        donationAmount: amount,
        receivedAmount: overpayment.receivedAmount,
        excessAmount: overpayment.excessAmount,
        donor: sanitizedDonor,
        recipient: sanitizedRecipient,
      }).catch(bestEffort('src/services/donation/create.js'));
    }

    const sourceAssetProvided = sourceAsset !== undefined && sourceAsset !== null;
    const sendAssetProvided = sendAsset !== undefined && sendAsset !== null;
    const receiveAssetProvided = receiveAsset !== undefined && receiveAsset !== null;
    const customAssetProvided = asset !== undefined && asset !== null;

    let normalizedDestAsset = DEFAULT_DESTINATION_ASSET;
    let normalizedSourceAsset = sourceAssetProvided
      ? parseAssetInput(sourceAsset, 'sourceAsset')
      : normalizedDestAsset;

    // Direct custom-token payment: same asset on both sides (not a DEX path payment)
    if (customAssetProvided) {
      normalizedSourceAsset = (asset.type && asset.code)
        ? asset
        : parseAssetInput(asset, 'asset');
      normalizedDestAsset = normalizedSourceAsset;
    }

    // Handle sendAsset/receiveAsset for path payment donations
    if (sendAssetProvided && receiveAssetProvided) {
      normalizedSourceAsset = parseAssetInput(sendAsset, 'sendAsset');
      normalizedDestAsset = parseAssetInput(receiveAsset, 'receiveAsset');
    }

    const normalizedSourceAmount = sourceAmount ?? xlmAmount;
    const normalizedSlippageTolerance = slippageTolerance ?? 0.01;
    const sourceSecret = this.resolvePaymentSourceSecret(sanitizedDonor);
    let stellarResult = null;
    let paymentMethod = 'record_only';
    let fallbackUsed = false;
    let selectedPath = [];
    let conversionRate = null;

    // #1498 — donations above MULTISIG_THRESHOLD_XLM are queued for signer
    // approval instead of being submitted to Stellar immediately.
    const multisigConfig = require('../../config').donations;
    const requiresApproval = multisigConfig.multisigThresholdXLM !== null
      && xlmAmount > multisigConfig.multisigThresholdXLM;

    if (sourceSecret && sanitizedRecipient && !requiresApproval) {
      await this.checkRecipientAccountExists(sanitizedRecipient);

      const isPathPayment = !customAssetProvided && (sourceAssetProvided || (sendAssetProvided && receiveAssetProvided && !isSameAsset(normalizedSourceAsset, normalizedDestAsset)));

      if (!isPathPayment) {
        // Programmable donations use the Soroban contract instead of a direct payment.
        if (contractAddress) {
          stellarResult = await this.stellarService.invokeContract(contractAddress, 'donate', [sanitizedDonor, normalizedSourceAmount.toString()], sourceSecret);
          if (!stellarResult || stellarResult.status === 'error') {
            const error = new Error(stellarResult?.returnValue || 'Soroban donation contract invocation failed');
            error.code = 'SOROBAN_INVOCATION_FAILED';
            throw error;
          }
          paymentMethod = 'soroban';
        } else {
        // Set correlation ID on StellarService for this request
        if (correlationId) {
          this.stellarService.setCorrelationId(correlationId);
        }

        stellarResult = await this.stellarService.sendDonation({
          sourceSecret,
          destinationPublic: sanitizedRecipient,
          amount: normalizedSourceAmount.toString(),
          memo: memoResult.sanitized,
          asset: normalizedSourceAsset,
          validAfter,
          validBefore,
        });
        paymentMethod = 'direct';
        }
      } else {
        // Set correlation ID on StellarService for this request
        if (correlationId) {
          this.stellarService.setCorrelationId(correlationId);
        }
        
        // Set correlation ID on StellarService for this request
        if (correlationId) {
          this.stellarService.setCorrelationId(correlationId);
        }

        const estimate = await this.stellarService.discoverBestPath({
          sourceAsset: normalizedSourceAsset,
          sourceAmount: normalizedSourceAmount.toString(),
          destAsset: normalizedDestAsset,
          destAmount: xlmAmount.toString(),
        });

        if (!estimate) {
          throw new ValidationError('No conversion path found for the requested asset pair');
        }

        selectedPath = estimate.path || [];
        conversionRate = estimate.conversionRate;

        // Apply slippage tolerance to minimum destination amount
        const estimatedDestAmount = parseFloat(estimate.destAmount);
        const minDestAmount = estimatedDestAmount * (1 - normalizedSlippageTolerance);

        try {
          stellarResult = await this.stellarService.pathPayment(
            normalizedSourceAsset,
            normalizedSourceAmount.toString(),
            normalizedDestAsset,
            minDestAmount.toString(),
            selectedPath,
            {
              sourceSecret,
              destinationPublic: sanitizedRecipient,
              memo: memoResult.sanitized,
            }
          );
          paymentMethod = 'path';
        } catch (error) {
          if (isSameAsset(normalizedSourceAsset, normalizedDestAsset)) {
            if (typeof this.stellarService.disableFailureSimulation === 'function') {
              this.stellarService.disableFailureSimulation();
            }
            stellarResult = await this.stellarService.sendDonation({
              sourceSecret,
              destinationPublic: sanitizedRecipient,
              amount: normalizedSourceAmount.toString(),
              memo: memoResult.sanitized,
              asset: normalizedSourceAsset,
              validAfter,
              validBefore,
            });
            paymentMethod = 'direct';
            fallbackUsed = true;
          } else {
            throw error;
          }
        }
      }
    }

    // #1157: DB-level idempotency replay for createDonationRecord path.
    // The in-memory check in Transaction.create only works within a single
    // process lifetime; a DB lookup ensures at-most-once persistence across
    // restarts and concurrent requests.
    if (idempotencyKey) {
      const existing = await Database.get(
        'SELECT data FROM donations_store WHERE idempotency_key = ?',
        [idempotencyKey]
      );
      if (existing) {
        try {
          const tx = JSON.parse(existing.data);
          log.info('DONATION_SERVICE', 'Idempotency replay (createDonationRecord): returning existing', {
            idempotencyKey,
            id: tx.id,
          });
          return tx;
        } catch (_) { /* fall through to create */ }
      }
    }

    // ── #1592: DB-based encrypted memo uniqueness check ──────────────────────
    // Before persisting the donation, verify that no transaction with the same
    // memo value already exists in the last 30 days.  On collision, append a
    // random nonce suffix to produce a different memo and retry, up to 3 total
    // attempts.  If all attempts collide, abort with MEMO_COLLISION.
    const { memoCollisionsTotal } = require('../../utils/metrics');
    const MEMO_COLLISION_WINDOW_DAYS = 30;
    const MAX_MEMO_ATTEMPTS = 3;

    let finalMemo = memoResult.sanitized;
    if (finalMemo) {
      for (let attempt = 1; attempt <= MAX_MEMO_ATTEMPTS; attempt++) {
        // Check DB for existing memo within the last 30 days
        const cutoff = new Date(Date.now() - MEMO_COLLISION_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString();
        const existing = await Database.get(
          `SELECT id FROM transactions WHERE memo = ? AND timestamp >= ? LIMIT 1`,
          [finalMemo, cutoff]
        ).catch(() => null);

        if (!existing) {
          break; // Memo is unique — proceed
        }

        if (attempt < MAX_MEMO_ATTEMPTS) {
          // Collision — generate a new nonce-diversified memo and retry
          memoCollisionsTotal.inc({ attempt: String(attempt), outcome: 'retry' });
          log.warn('DONATION_SERVICE', 'Encrypted memo collision detected, retrying', {
            attempt,
            donor: sanitizedDonor ? sanitizedDonor.slice(0, 8) + '...' : 'anon',
          });
          // Append a small random hex suffix to make the memo unique
          const { randomBytes } = require('crypto');
          const nonce = randomBytes(4).toString('hex');
          finalMemo = `${memoResult.sanitized}-${nonce}`;
        } else {
          // All 3 attempts collided
          memoCollisionsTotal.inc({ attempt: String(attempt), outcome: 'failed' });
          log.error('DONATION_SERVICE', 'Memo collision: all retry attempts exhausted', {
            donor: sanitizedDonor ? sanitizedDonor.slice(0, 8) + '...' : 'anon',
          });
          throw new BusinessLogicError(
            'MEMO_COLLISION',
            'Unable to generate a unique transaction memo after 3 attempts. Please retry the donation.'
          );
        }
      }
      if (finalMemo !== memoResult.sanitized) {
        memoCollisionsTotal.inc({ attempt: '0', outcome: 'resolved' });
      }
    }
    // ─────────────────────────────────────────────────────────────────────────

    // Create transaction record. For anonymous donations only the pseudonymous ID
    // is persisted as the donor — the raw wallet address is never stored.
    const persistedDonor = anonymous && pseudonymousId ? pseudonymousId : sanitizedDonor;
    const transaction = Transaction.create({
      amount: xlmAmount,
      originalAmount: normalizedCurrency !== 'XLM' ? amount : undefined,
      originalCurrency: normalizedCurrency !== 'XLM' ? normalizedCurrency : undefined,
      donor: persistedDonor,
      recipient: sanitizedRecipient,
      memo: finalMemo,
      memoType: memoType || 'text',
      notes: notes || null,
      tags: tags || [],
      apiKeyId: apiKeyId || null,
      idempotencyKey: idempotencyKey,
      memoEnvelope: memoEnvelope || null,
      encryptionMetadata: encryptionMetadata || null,
      analyticsFee: feeCalculation.fee,
      analyticsFeePercentage: feeCalculation.feePercentage,
      status: requiresApproval
        ? TRANSACTION_STATES.AWAITING_APPROVAL
        : (stellarResult ? TRANSACTION_STATES.CONFIRMED : TRANSACTION_STATES.PENDING),
      requiresApproval,
      requiredApprovals: requiresApproval ? multisigConfig.multisigRequiredApprovals : null,
      approvals: requiresApproval ? [] : null,
      approvalExpiresAt: requiresApproval
        ? new Date(Date.now() + multisigConfig.multisigApprovalWindowMs).toISOString()
        : null,
      stellarTxId: stellarResult ? stellarResult.transactionId : null,
      stellarLedger: stellarResult ? stellarResult.ledger : null,
      confirmedAt: stellarResult ? new Date().toISOString() : null,
      sourceAsset: serializeAsset(normalizedSourceAsset),
      sourceAmount: normalizedSourceAmount.toString(),
      destinationAsset: serializeAsset(normalizedDestAsset),
      destinationAmount: xlmAmount.toString(),
      paymentMethod,
      contractAddress: contractAddress || null,
      fallbackUsed,
      path: selectedPath,
      conversionRate,
      // Overpayment fields (null when no overpayment)
      overpaymentFlagged: overpayment ? true : false,
      overpaymentDetails: overpayment || null,
      campaign_id: campaign_id || null,
      // Anonymous donation fields — only the pseudonymous ID is retained
      anonymous: anonymous === true,
      pseudonymousId: pseudonymousId || null,
      ...(anonymous && pseudonymousId ? { donorPublicKey: null } : {}),
      // Time-bound transaction fields
      validAfter: validAfter || 0,
      validBefore: validBefore || 0,
      sdgCategories: sdgCategories || [],
    });

    // Campaign contribution, donation matching, and corporate matching all move
    // real funds/credits attributed to this donation — they're deferred until
    // the donation actually clears (i.e. skipped here while awaiting approval,
    // and run instead by approveDonation() once the required signers sign off).
    if (!requiresApproval) {
      if (campaign_id) {
        await this.processCampaignContribution(campaign_id, xlmAmount).catch(err => {
          log.error('DONATION_SERVICE', 'Failed to update campaign contribution', { error: err.message });
        });
      }

      // Process donation matching programs (non-blocking)
      try {
        const matchingResults = await MatchingProgramService.processMatchingDonation({
          id: transaction.id,
          amount: xlmAmount,
          campaign_id: campaign_id || null
        });
        if (matchingResults.length > 0) {
          transaction.matchingDonations = matchingResults;
        }
      } catch (err) {
        log.error('DONATION_SERVICE', 'Failed to process donation matching', { error: err.message });
      }

      // Process corporate matching programs (non-blocking)
      try {
        // Get sender user ID from public key
        const senderUser = await Database.get('SELECT id FROM users WHERE publicKey = ?', [sanitizedDonor]);
        if (senderUser) {
          const corporateMatchingResults = await CorporateMatchingService.processCorporateMatching({
            id: transaction.id,
            amount: xlmAmount,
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
    }

    // Detect memo collision after the record is created so we have a transactionId
    const collisionResult = memoCollisionDetector.check({
      memo: finalMemo,
      donor: sanitizedDonor,
      recipient: sanitizedRecipient,
      amount,
      sessionId: sessionId || null,
      transactionId: transaction.id,
    });

    if (collisionResult.collision) {
      transaction.memoCollision = true;
      transaction.memoSuspicious = collisionResult.suspicious;
      transaction.memoCollisionReason = collisionResult.reason;
      // Persist the updated flags
      const Transaction_ = require('../../models/transaction');
      const all = Transaction_.loadTransactions();
      const idx = all.findIndex(t => t.id === transaction.id);
      if (idx !== -1) {
        all[idx] = { ...all[idx], ...transaction };
        Transaction_.saveTransactions(all);
      }
    } else {
      transaction.memoCollision = false;
      transaction.memoSuspicious = false;
      transaction.memoCollisionReason = null;
    }

    // Publish GraphQL subscription events
    const pubsub = require('../../graphql/pubsub');
    const donationEvent = {
      id: transaction.id,
      donor: transaction.donor,
      recipient: transaction.recipient,
      amount: transaction.amount,
      status: transaction.status,
      stellarTxId: transaction.stellarTxId,
      campaign_id: transaction.campaign_id || null,
      timestamp: transaction.timestamp,
    };
    pubsub.publish(pubsub.TOPICS.DONATION_CREATED, donationEvent);
    if (transaction.status === TRANSACTION_STATES.CONFIRMED) {
      pubsub.publish(pubsub.TOPICS.DONATION_COMPLETED, donationEvent);
    }

    return transaction;
  },
};

module.exports = methods;
