'use strict';

/**
 * DonationService — approvals (#2202)
 *
 * RESPONSIBILITY: Multi-signature donation approval and approval expiry
 * OWNER: Backend Team
 * DEPENDENCIES: Database, Transaction model, WebhookService, donationEvents
 *
 * Methods here run with `this` bound to the DonationService instance: the
 * facade in ../DonationService.js delegates to them with Function#apply, so
 * public signatures and instance overrides (this.stellarService, this.<method>)
 * behave exactly as before the split.
 */

const { bestEffort } = require('../../utils/bestEffort');
const Transaction = require('../../models/transaction');
const { TRANSACTION_STATES } = require('../../utils/transactionStateMachine');
const { ValidationError, NotFoundError, BusinessLogicError, ERROR_CODES } = require('../../utils/errors');
const MatchingProgramService = require('../MatchingProgramService');
const log = require('../../utils/log');
const { parseAssetInput } = require('../../utils/stellarAsset');

const methods = {
  /**
   * Record a signer's approval on a donation awaiting multi-sig approval
   * (#1498). Once the configured number of approvals is reached, the
   * donation is submitted to Stellar and its deferred follow-up processing
   * (campaign contribution, donation matching) runs.
   *
   * @param {string} id - Donation id
   * @param {Object} params
   * @param {string} params.signerKeyId - Identifier of the approving signer (e.g. their Stellar public key)
   * @param {string} [params.requestId] - Request id for audit logging
   * @returns {Promise<{transaction: Object, approvalsCount: number, required: number, fullyApproved: boolean}>}
   */
  async approveDonation(id, { signerKeyId, requestId = null } = {}) {
    const AuditLogService = require('../AuditLogService');

    if (!signerKeyId || typeof signerKeyId !== 'string') {
      throw new ValidationError('signerKeyId is required', null, ERROR_CODES.MISSING_REQUIRED_FIELD);
    }

    const transaction = Transaction.getById(id);
    if (!transaction) {
      throw new NotFoundError('Donation not found', ERROR_CODES.DONATION_NOT_FOUND);
    }

    if (transaction.status !== TRANSACTION_STATES.AWAITING_APPROVAL) {
      throw new BusinessLogicError(
        ERROR_CODES.INVALID_STATE_TRANSITION,
        `Donation ${id} is not awaiting approval (current status: ${transaction.status})`
      );
    }

    // Expire on access if the approval window has already lapsed rather than
    // waiting for the next background sweep.
    if (transaction.approvalExpiresAt && new Date(transaction.approvalExpiresAt) <= new Date()) {
      Transaction.updateStatus(id, TRANSACTION_STATES.EXPIRED, {});
      throw new BusinessLogicError(
        ERROR_CODES.DONATION_APPROVAL_EXPIRED,
        `Donation ${id} approval window has expired`
      );
    }

    const existingApprovals = transaction.approvals || [];
    if (existingApprovals.some(a => a.signerKeyId === signerKeyId)) {
      throw new ValidationError(
        `${signerKeyId} has already approved this donation`,
        null,
        ERROR_CODES.DONATION_ALREADY_APPROVED_BY_SIGNER
      );
    }

    const approvals = [...existingApprovals, { signerKeyId, approvedAt: new Date().toISOString() }];
    let updated = Transaction.updateApprovals(id, approvals);
    const required = transaction.requiredApprovals || require('../../config').donations.multisigRequiredApprovals;

    await AuditLogService.log({
      category: AuditLogService.CATEGORY.FINANCIAL_OPERATION,
      action: 'DONATION_APPROVAL_RECORDED',
      severity: AuditLogService.SEVERITY.HIGH,
      result: 'SUCCESS',
      requestId,
      resource: `donation:${id}`,
      details: { donationId: id, signerKeyId, approvalsCount: approvals.length, required },
    }).catch(bestEffort('src/services/donation/approvals.js'));

    const fullyApproved = approvals.length >= required;

    if (fullyApproved) {
      const sourceSecret = this.resolvePaymentSourceSecret(updated.donor);
      let stellarResult;
      try {
        const asset = updated.sourceAsset ? parseAssetInput(updated.sourceAsset, 'sourceAsset') : undefined;
        stellarResult = await this.stellarService.sendDonation({
          sourceSecret,
          destinationPublic: updated.recipient,
          amount: String(updated.sourceAmount || updated.amount),
          memo: updated.memo,
          ...(asset ? { asset } : {}),
        });
      } catch (err) {
        Transaction.updateStatus(id, TRANSACTION_STATES.FAILED, {});
        await AuditLogService.log({
          category: AuditLogService.CATEGORY.FINANCIAL_OPERATION,
          action: 'DONATION_APPROVAL_SUBMISSION_FAILED',
          severity: AuditLogService.SEVERITY.HIGH,
          result: 'FAILURE',
          requestId,
          resource: `donation:${id}`,
          details: { donationId: id, error: err.message },
        }).catch(bestEffort('src/services/donation/approvals.js'));
        throw new BusinessLogicError(
          ERROR_CODES.TRANSACTION_FAILED,
          `Approved donation ${id} failed to submit: ${err.message}`
        );
      }

      updated = Transaction.updateStatus(id, TRANSACTION_STATES.CONFIRMED, {
        transactionId: stellarResult.transactionId,
        ledger: stellarResult.ledger,
        confirmedAt: new Date().toISOString(),
      });

      await AuditLogService.log({
        category: AuditLogService.CATEGORY.FINANCIAL_OPERATION,
        action: 'DONATION_APPROVED_AND_SUBMITTED',
        severity: AuditLogService.SEVERITY.HIGH,
        result: 'SUCCESS',
        requestId,
        resource: `donation:${id}`,
        details: { donationId: id, stellarTxId: stellarResult.transactionId, approvals: approvals.length },
      }).catch(bestEffort('src/services/donation/approvals.js'));

      if (updated.campaign_id) {
        await this.processCampaignContribution(updated.campaign_id, String(updated.amount)).catch(err => {
          log.error('DONATION_SERVICE', 'Failed to update campaign contribution after approval', { error: err.message });
        });
      }

      try {
        const matchingResults = await MatchingProgramService.processMatchingDonation({
          id: updated.id,
          amount: String(updated.amount),
          campaign_id: updated.campaign_id || null,
        });
        if (matchingResults.length > 0) {
          updated.matchingDonations = matchingResults;
        }
      } catch (err) {
        log.error('DONATION_SERVICE', 'Failed to process donation matching after approval', { error: err.message });
      }
    }

    return { transaction: updated, approvalsCount: approvals.length, required, fullyApproved };
  },

  /**
   * Expire donations that have been awaiting approval longer than their
   * configured window (default 72h, #1498). Intended to be invoked
   * periodically by a background worker.
   *
   * @param {Date} [now]
   * @returns {Promise<{expired: number}>}
   */
  async expireOverdueApprovals(now = new Date()) {
    const AuditLogService = require('../AuditLogService');
    const pending = Transaction.getByStatus(TRANSACTION_STATES.AWAITING_APPROVAL);
    let expired = 0;

    for (const tx of pending) {
      if (tx.approvalExpiresAt && new Date(tx.approvalExpiresAt) <= now) {
        Transaction.updateStatus(tx.id, TRANSACTION_STATES.EXPIRED, {});
        await AuditLogService.log({
          category: AuditLogService.CATEGORY.FINANCIAL_OPERATION,
          action: 'DONATION_APPROVAL_EXPIRED',
          severity: AuditLogService.SEVERITY.MEDIUM,
          result: 'SUCCESS',
          resource: `donation:${tx.id}`,
          details: { donationId: tx.id, approvalExpiresAt: tx.approvalExpiresAt },
        }).catch(bestEffort('src/services/donation/approvals.js'));
        expired++;
      }
    }

    if (expired > 0) {
      log.info('DONATION_SERVICE', `Expired ${expired} donation(s) awaiting approval`, { expired });
    }

    return { expired };
  },
};

module.exports = methods;
