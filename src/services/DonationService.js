/**
 * Donation Service - Business Logic Layer (facade)
 *
 * RESPONSIBILITY: Public entry point for donation processing; delegates each concern to services/donation/
 * OWNER: Backend Team
 * DEPENDENCIES: StellarService, services/donation/*
 *
 * Callers keep using `new DonationService(stellarService)` and the same method
 * names and arguments. Each method below delegates to a focused module with
 * `this` bound to the instance, so instance state (this.stellarService) and
 * per-instance overrides of other methods keep working (#2202).
 *
 *   donation/verification.js  recipient account checks, on-chain verification, confirmations
 *   donation/validation.js    amount, memo, tag and sender validation; user lookup
 *   donation/custodial.js     custodial (server-signed) donations
 *   donation/pathPayments.js  cross-asset path estimation
 *   donation/create.js        donation record creation
 *   donation/claimable.js     claimable-balance donations
 *   donation/approvals.js     multi-signature approval and expiry
 *   donation/campaigns.js     campaign totals and milestones
 *   donation/batch.js         batch donations
 *   donation/query.js         listing, filtering, pagination, lookups, status updates
 *   donation/refunds.js       refunds and overpayment returns
 */

const Cache = require('../utils/cache');
const verification = require('./donation/verification');
const validation = require('./donation/validation');
const custodial = require('./donation/custodial');
const pathPayments = require('./donation/pathPayments');
const create = require('./donation/create');
const claimable = require('./donation/claimable');
const approvals = require('./donation/approvals');
const campaigns = require('./donation/campaigns');
const batch = require('./donation/batch');
const query = require('./donation/query');
const refunds = require('./donation/refunds');

const { RECIPIENT_ACCOUNT_CACHE_KEY_PREFIX } = verification;

class DonationService {
  /**
   * @param {Object} stellarService - StellarService or MockStellarService instance
   */
  constructor(stellarService) {
    this.stellarService = stellarService;
  }

  /**
   * Invalidate recipient account cache for a specific public key.
   * Call this when a wallet is created/funded to prevent stale negative cache.
   * @param {string} publicKey - Stellar public key to invalidate cache for
   */
  static invalidateRecipientAccountCache(publicKey) {
    Cache.delete(`${RECIPIENT_ACCOUNT_CACHE_KEY_PREFIX}${publicKey}`);
  }

  // ── Verification and confirmation (./donation/verification.js) ───────────

  /**
   * Pre-flight check: verify the recipient Stellar account exists.
   * Signature: checkRecipientAccountExists(publicKey)
   */
  checkRecipientAccountExists(...args) { return verification.checkRecipientAccountExists.apply(this, args); }

  /**
   * Verify a donation transaction by hash.
   * Signature: verifyTransaction(transactionHash, donationId)
   */
  verifyTransaction(...args) { return verification.verifyTransaction.apply(this, args); }

  /**
   * Attempt to confirm a previously submitted transaction.
   * Signature: confirmTransaction(transactionId, currentLedger, threshold)
   */
  confirmTransaction(...args) { return verification.confirmTransaction.apply(this, args); }

  // ── Validation and lookups (./donation/validation.js) ────────────────────

  /**
   * Get user by ID with validation.
   * Signature: getUserById(userId, userType = 'user')
   */
  getUserById(...args) { return validation.getUserById.apply(this, args); }

  /**
   * Validate sender has encrypted secret key.
   * Signature: validateSenderSecret(sender)
   */
  validateSenderSecret(...args) { return validation.validateSenderSecret.apply(this, args); }

  /**
   * Validate donation amount and limits.
   * Signature: validateDonationAmount(amount, donor = null)
   */
  validateDonationAmount(...args) { return validation.validateDonationAmount.apply(this, args); }

  /**
   * Validate and sanitize memo.
   * Signature: validateAndSanitizeMemo(memo)
   */
  validateAndSanitizeMemo(...args) { return validation.validateAndSanitizeMemo.apply(this, args); }

  /**
   * Normalize and validate a donation amount used in either direct or path payments.
   * Signature: validatePaymentAmount(amount, fieldName)
   */
  validatePaymentAmount(...args) { return validation.validatePaymentAmount.apply(this, args); }

  /**
   * Resolve the secret key that should sign a donation payment.
   * Signature: resolvePaymentSourceSecret(donor)
   */
  resolvePaymentSourceSecret(...args) { return validation.resolvePaymentSourceSecret.apply(this, args); }

  /**
   * _validateTags.
   * Signature: _validateTags(tags, apiKeyRole)
   */
  _validateTags(...args) { return validation._validateTags.apply(this, args); }

  /**
   * Get donation limits.
   * Signature: getDonationLimits()
   */
  getDonationLimits(...args) { return validation.getDonationLimits.apply(this, args); }

  // ── Custodial donations (./donation/custodial.js) ────────────────────────

  /**
   * Send donation from one wallet to another (custodial).
   * Signature: sendCustodialDonation({ senderId, receiverId, amount, memo, notes, tags, apiKeyId, campaign_id, idempotencyKey, requestId, asset = null })
   */
  sendCustodialDonation(...args) { return custodial.sendCustodialDonation.apply(this, args); }

  // ── Path payments (./donation/pathPayments.js) ───────────────────────────

  /**
   * Estimate the best server-side path payment route for a donation quote.
   * Signature: estimateDonationPath({ sourceAsset, sourceAmount, destAsset, destAmount })
   */
  estimateDonationPath(...args) { return pathPayments.estimateDonationPath.apply(this, args); }

  // ── Donation creation (./donation/create.js) ─────────────────────────────

  /** Create a non-custodial donation record. */
  createDonationRecord(...args) { return create.createDonationRecord.apply(this, args); }

  // ── Claimable-balance donations (./donation/claimable.js) ────────────────

  /** Create a donation stored as a claimable balance that eligible accounts can claim. */
  createClaimableDonation(...args) { return claimable.createClaimableDonation.apply(this, args); }

  // ── Multi-signature approvals (./donation/approvals.js) ──────────────────

  /**
   * Record a signer's approval on a donation awaiting multi-sig approval (#1498).
   * Signature: approveDonation(id, { signerKeyId, requestId = null } = {})
   */
  approveDonation(...args) { return approvals.approveDonation.apply(this, args); }

  /**
   * Expire donations that have been awaiting approval longer than their configured window (default 72h, #1498).
   * Signature: expireOverdueApprovals(now = new Date())
   */
  expireOverdueApprovals(...args) { return approvals.expireOverdueApprovals.apply(this, args); }

  // ── Campaigns and milestones (./donation/campaigns.js) ───────────────────

  /**
   * Calculate milestone percentages for a campaign (0.25, 0.5, 0.75, 1.0).
   * Signature: checkMilestones(totalRaised, goalAmount)
   */
  checkMilestones(...args) { return campaigns.checkMilestones.apply(this, args); }

  /**
   * Get notified milestones for a campaign (stored as JSON).
   * Signature: getNotifiedMilestones(campaign)
   */
  getNotifiedMilestones(...args) { return campaigns.getNotifiedMilestones.apply(this, args); }

  /**
   * Emit milestone reached event for SSE clients.
   * Signature: emitMilestoneEvents(campaignId, campaign, newMilestones)
   */
  emitMilestoneEvents(...args) { return campaigns.emitMilestoneEvents.apply(this, args); }

  /**
   * Update campaign progress with milestone detection and webhook dispatch.
   * Signature: processCampaignContribution(campaignId, amount)
   */
  processCampaignContribution(...args) { return campaigns.processCampaignContribution.apply(this, args); }

  // ── Batch donations (./donation/batch.js) ────────────────────────────────

  /**
   * Process a batch of donations (up to 100).
   * Signature: processBatch(donations)
   */
  processBatch(...args) { return batch.processBatch.apply(this, args); }

  /**
   * Process follow-up actions (campaign, matching, corporate matching) for one batch donation.
   * Signature: processBatchDonationFollowUp(transaction, campaignId, donorPublicKey)
   */
  processBatchDonationFollowUp(...args) { return batch.processBatchDonationFollowUp.apply(this, args); }

  // ── Queries and status (./donation/query.js) ─────────────────────────────

  /**
   * Get all donations.
   * Signature: getAllDonations({ includeDeleted = false } = {})
   */
  getAllDonations(...args) { return query.getAllDonations.apply(this, args); }

  /**
   * Get one bounded page of donations without loading the full set.
   * Signature: getDonationsPage(page)
   */
  getDonationsPage(...args) { return query.getDonationsPage.apply(this, args); }

  /**
   * Apply search/filter criteria to a list of transactions.
   * Signature: applyFilters(transactions, filters = {})
   */
  applyFilters(...args) { return query.applyFilters.apply(this, args); }

  /**
   * Get donations using cursor-based pagination with optional filtering.
   * Signature: getPaginatedDonations(pagination, filters = {})
   */
  getPaginatedDonations(...args) { return query.getPaginatedDonations.apply(this, args); }

  /**
   * Get recent donations with limit.
   * Signature: getRecentDonations(limit = 10, { excludeAnonymous = false } = {})
   */
  getRecentDonations(...args) { return query.getRecentDonations.apply(this, args); }

  /**
   * Verify that a wallet address corresponds to an anonymous donation.
   * Signature: verifyAnonymousDonation(donationId, walletAddress)
   */
  verifyAnonymousDonation(...args) { return query.verifyAnonymousDonation.apply(this, args); }

  /**
   * Get the public leaderboard — top donors by total donated amount.
   * Signature: getLeaderboard(limit = 10)
   */
  getLeaderboard(...args) { return query.getLeaderboard.apply(this, args); }

  /**
   * Get donation by ID.
   * Signature: getDonationById(id)
   */
  getDonationById(...args) { return query.getDonationById.apply(this, args); }

  /**
   * Update donation status.
   * Signature: updateDonationStatus(id, status, stellarData = {})
   */
  updateDonationStatus(...args) { return query.updateDonationStatus.apply(this, args); }

  // ── Refunds and overpayment returns (./donation/refunds.js) ──────────────

  /**
   * Mark one refund attempt as failed, touching only that attempt's rows.
   * Signature: _markRefundAttemptFailed({ refundId, ledgerId, errorMessage, requestId })
   */
  _markRefundAttemptFailed(...args) { return refunds._markRefundAttemptFailed.apply(this, args); }

  /**
   * Record a successful refund attempt in both ledgers, keyed by primary key.
   * Signature: _completeRefundAttempt({ refundId, ledgerId, donationId, reverseResult, requestId })
   */
  _completeRefundAttempt(...args) { return refunds._completeRefundAttempt.apply(this, args); }

  /**
   * Refund a confirmed donation by creating a reverse Stellar transaction.
   * Signature: approveOverpaymentReturn(donationId, { recipientSecret, requestId } = {})
   */
  approveOverpaymentReturn(...args) { return refunds.approveOverpaymentReturn.apply(this, args); }

  /**
   * refundDonation.
   * Signature: refundDonation(donationId, { reason, notes, idempotencyKey, recipientSecret, requestId })
   */
  refundDonation(...args) { return refunds.refundDonation.apply(this, args); }
}

module.exports = DonationService;
