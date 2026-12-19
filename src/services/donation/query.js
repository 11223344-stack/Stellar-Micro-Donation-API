'use strict';

/**
 * DonationService — query (#2202)
 *
 * RESPONSIBILITY: Donation reads: listing, filtering, pagination, leaderboard, lookups and status updates
 * OWNER: Backend Team
 * DEPENDENCIES: Transaction model, pagination
 *
 * Methods here run with `this` bound to the DonationService instance: the
 * facade in ../DonationService.js delegates to them with Function#apply, so
 * public signatures and instance overrides (this.stellarService, this.<method>)
 * behave exactly as before the split.
 */

const Transaction = require('../../models/transaction');
const { ValidationError, NotFoundError, ERROR_CODES } = require('../../utils/errors');
const { paginateCollection } = require('../../utils/pagination');
const donationEvents = require('../../events/donationEvents');

const methods = {
  /**
   * Get all donations
   * @returns {Array} Array of transactions
   */
  getAllDonations({ includeDeleted = false } = {}) {
    return Transaction.getAll({ includeDeleted });
  },

  /**
   * Get one bounded page of donations without loading the full set.
   * @param {{ limit: number, offset: number }} page - Already-clamped page bounds.
   * @returns {Array} Array of transactions
   */
  getDonationsPage(page) {
    return Transaction.getPage(page);
  },

  /**
   * Apply search/filter criteria to a list of transactions.
   * All parameters are optional and combinable.
   *
   * @param {Object[]} transactions - Source transaction array.
   * @param {Object} filters - Filter options.
   * @param {string} [filters.startDate] - ISO date string; include transactions on or after this date.
   * @param {string} [filters.endDate] - ISO date string; include transactions on or before this date.
   * @param {number} [filters.minAmount] - Minimum donation amount (inclusive).
   * @param {number} [filters.maxAmount] - Maximum donation amount (inclusive).
   * @param {string} [filters.status] - Exact status match.
   * @param {string} [filters.donor] - Case-insensitive substring match on donor field.
   * @param {string} [filters.recipient] - Case-insensitive substring match on recipient field.
   * @param {string} [filters.memo] - Case-insensitive full-text search on memo field.
   * @param {string} [filters.sortBy='timestamp'] - Field to sort by: 'timestamp', 'amount', or 'status'.
   * @param {string} [filters.order='desc'] - Sort order: 'asc' or 'desc'.
   * @returns {Object[]} Filtered and sorted transactions.
   */
  applyFilters(transactions, filters = {}) {
    const {
      startDate, endDate,
      minAmount, maxAmount,
      status, donor, recipient, memo,
      tags,
      sortBy = 'timestamp', order = 'desc',
    } = filters;

    const VALID_SORT_FIELDS = ['timestamp', 'amount', 'status'];
    const VALID_ORDERS = ['asc', 'desc'];

    if (sortBy && !VALID_SORT_FIELDS.includes(sortBy)) {
      throw new ValidationError(
        `Invalid sortBy value. Must be one of: ${VALID_SORT_FIELDS.join(', ')}`,
        null,
        ERROR_CODES.INVALID_REQUEST
      );
    }
    if (order && !VALID_ORDERS.includes(order)) {
      throw new ValidationError(
        `Invalid order value. Must be one of: ${VALID_ORDERS.join(', ')}`,
        null,
        ERROR_CODES.INVALID_REQUEST
      );
    }

    let start = startDate ? new Date(startDate) : null;
    let end = endDate ? new Date(endDate) : null;

    if (start && isNaN(start.getTime())) {
      throw new ValidationError('Invalid startDate', null, ERROR_CODES.INVALID_REQUEST);
    }
    if (end && isNaN(end.getTime())) {
      throw new ValidationError('Invalid endDate', null, ERROR_CODES.INVALID_REQUEST);
    }
    if (start && end && start > end) {
      throw new ValidationError('startDate must not be after endDate', null, ERROR_CODES.INVALID_REQUEST);
    }

    const minAmt = minAmount !== undefined ? parseFloat(minAmount) : null;
    const maxAmt = maxAmount !== undefined ? parseFloat(maxAmount) : null;

    if (minAmt !== null && isNaN(minAmt)) {
      throw new ValidationError('Invalid minAmount', null, ERROR_CODES.INVALID_REQUEST);
    }
    if (maxAmt !== null && isNaN(maxAmt)) {
      throw new ValidationError('Invalid maxAmount', null, ERROR_CODES.INVALID_REQUEST);
    }
    if (minAmt !== null && maxAmt !== null && minAmt > maxAmt) {
      throw new ValidationError('minAmount must not be greater than maxAmount', null, ERROR_CODES.INVALID_REQUEST);
    }

    const donorLower = donor ? donor.toLowerCase() : null;
    const recipientLower = recipient ? recipient.toLowerCase() : null;
    const memoLower = memo ? memo.toLowerCase() : null;

    const normalizedFilterTags = tags
      ? (Array.isArray(tags) ? tags : String(tags).split(','))
          .map(t => String(t || '').trim().toLowerCase())
          .filter(Boolean)
      : null;

    let result = transactions.filter(tx => {
      if (start && new Date(tx.timestamp) < start) return false;
      if (end && new Date(tx.timestamp) > end) return false;
      if (minAmt !== null && tx.amount < minAmt) return false;
      if (maxAmt !== null && tx.amount > maxAmt) return false;
      if (status && Array.isArray(status) ? !status.includes(tx.status) : (status && tx.status !== status)) return false;
      if (donorLower && !(tx.donor || '').toLowerCase().includes(donorLower)) return false;
      if (recipientLower && !(tx.recipient || '').toLowerCase().includes(recipientLower)) return false;
      if (memoLower && !(tx.memo || '').toLowerCase().includes(memoLower)) return false;
      if (normalizedFilterTags && normalizedFilterTags.length > 0) {
        const txTags = (Array.isArray(tx.tags) ? tx.tags : [])
          .map(t => String(t || '').trim().toLowerCase());
        const hasAllTags = normalizedFilterTags.every(reqTag => txTags.includes(reqTag));
        if (!hasAllTags) return false;
      }
      return true;
    });

    // Precompute sort keys once so the comparator avoids per-comparison Date parsing.
    const sortKey = (tx) => {
      if (sortBy === 'timestamp') return new Date(tx.timestamp).getTime();
      if (sortBy === 'amount') return Number(tx.amount);
      return String(tx[sortBy] || '');
    };
    result = result
      .map(tx => ({ tx, key: sortKey(tx) }))
      .sort((a, b) => {
        if (a.key < b.key) return order === 'asc' ? -1 : 1;
        if (a.key > b.key) return order === 'asc' ? 1 : -1;
        return 0;
      })
      .map(entry => entry.tx);

    return result;
  },

  /**
   * Get donations using cursor-based pagination with optional filtering.
   * @param {Object} pagination - Pagination options.
   * @param {{ timestamp: string, id: string }|null} pagination.cursor - Decoded cursor.
   * @param {number} pagination.limit - Page size.
   * @param {string} pagination.direction - Pagination direction.
   * @param {Object} [filters={}] - Filter/search options (see applyFilters).
   * @returns {{ data: Array, totalCount: number, meta: Object, appliedFilters: Object }} Paginated donations.
   */
  getPaginatedDonations(pagination, filters = {}) {
    const sortBy = filters.sortBy || 'timestamp';
    const order = filters.order || 'desc';
    const useCustomSort = sortBy !== 'timestamp' || order !== 'desc';
    
    // Get all transactions and apply filters
    const filteredTransactions = this.applyFilters(Transaction.getAll(), filters);
    
    // Get total count before pagination
    const totalCount = filteredTransactions.length;

    // Use cursor-based pagination with proper database semantics
    let result = paginateCollection(filteredTransactions, {
      ...pagination,
      timestampField: 'timestamp',
      idField: 'id',
    });

    if (useCustomSort) {
      result = {
        ...result,
        data: this.applyFilters(result.data, { sortBy, order }),
      };
    }

    const appliedFilters = {};
    for (const [key, val] of Object.entries(filters)) {
      if (val !== undefined && val !== null && val !== '') {
        appliedFilters[key] = val;
      }
    }

    return {
      ...result,
      totalCount,
      appliedFilters,
      resultCount: result.totalCount,
    };
  },

  /**
   * Get recent donations with limit.
   * Anonymous donations are included but their donor field shows the pseudonymous ID,
   * so they are naturally excluded from any real-identity leaderboard.
   * @param {number} limit - Maximum number of donations to return
   * @param {Object} [options]
   * @param {boolean} [options.excludeAnonymous=false] - When true, omit anonymous donations entirely (e.g. for public leaderboards)
   * @returns {Array} Array of sanitized transactions
   */
  getRecentDonations(limit = 10, { excludeAnonymous = false } = {}) {
    let transactions = Transaction.getAll();

    // Exclude anonymous donations when building public leaderboards
    if (excludeAnonymous) {
      transactions = transactions.filter(tx => !tx.anonymous);
    }

    // Sort by timestamp descending (most recent first)
    const sortedTransactions = transactions
      .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
      .slice(0, limit);

    // Remove sensitive data; anonymous donations expose pseudonymousId instead of real donor
    return sortedTransactions.map(tx => ({
      id: tx.id,
      amount: tx.amount,
      donor: tx.anonymous ? tx.pseudonymousId : tx.donor,
      recipient: tx.recipient,
      timestamp: tx.timestamp,
      status: tx.status,
      anonymous: tx.anonymous || false,
    }));
  },

  /**
   * Verify that a wallet address corresponds to an anonymous donation.
   *
   * Allows a donor to prove ownership of an anonymous donation without
   * revealing their wallet address publicly. The donor provides their wallet
   * address privately; this method checks it against the stored pseudonymous ID.
   *
   * @param {string} donationId    - The ID of the anonymous donation to verify.
   * @param {string} walletAddress - The donor's wallet address to verify against.
   * @returns {{ verified: boolean, donationId: string, pseudonymousId: string, amount: number, recipient: string, timestamp: string }}
   * @throws {NotFoundError}   If the donation does not exist.
   * @throws {ValidationError} If the donation is not anonymous or inputs are invalid.
   */
  verifyAnonymousDonation(donationId, walletAddress) {
    const { verifyPseudonymousId } = require('../../utils/anonymization');

    if (!donationId || typeof donationId !== 'string') {
      throw new ValidationError('donationId is required', null, ERROR_CODES.INVALID_REQUEST);
    }
    if (!walletAddress || typeof walletAddress !== 'string') {
      throw new ValidationError('walletAddress is required', null, ERROR_CODES.INVALID_REQUEST);
    }

    const donation = this.getDonationById(donationId);

    if (!donation.anonymous) {
      throw new ValidationError(
        'This donation is not anonymous and does not require pseudonymous verification',
        null,
        ERROR_CODES.INVALID_REQUEST
      );
    }

    const verified = verifyPseudonymousId(walletAddress, donation.pseudonymousId);

    return {
      verified,
      donationId: donation.id,
      pseudonymousId: donation.pseudonymousId,
      amount: donation.amount,
      recipient: donation.recipient,
      timestamp: donation.timestamp,
    };
  },

  /**
   * Get the public leaderboard — top donors by total donated amount.
   * Anonymous donations are excluded so that pseudonymous IDs do not appear
   * in public rankings.
   *
   * @param {number} [limit=10] - Maximum number of donors to return.
   * @returns {Array<{ donor: string, totalDonated: number, donationCount: number }>}
   */
  getLeaderboard(limit = 10) {
    const transactions = Transaction.getAll();

    // Exclude anonymous donations from the public leaderboard
    const publicTransactions = transactions.filter(tx => !tx.anonymous);

    const donorMap = new Map();
    for (const tx of publicTransactions) {
      const key = tx.donor || 'Anonymous';
      if (!donorMap.has(key)) {
        donorMap.set(key, { donor: key, totalDonated: 0, donationCount: 0 });
      }
      const entry = donorMap.get(key);
      entry.totalDonated += parseFloat(tx.amount) || 0;
      entry.donationCount += 1;
    }

    return Array.from(donorMap.values())
      .sort((a, b) => b.totalDonated - a.totalDonated)
      .slice(0, limit)
      .map(d => ({ ...d, totalDonated: +d.totalDonated.toFixed(7) }));
  },

  /**
   * Get donation by ID
   * @param {string} id - Transaction ID
   * @returns {Object} Transaction object
   * @throws {NotFoundError} If donation not found
   */
  getDonationById(id) {
    const transaction = Transaction.getById(id);

    if (!transaction) {
      throw new NotFoundError('Donation not found', ERROR_CODES.DONATION_NOT_FOUND);
    }

    return transaction;
  },

  /**
   * Update donation status
   * @param {string} id - Transaction ID
   * @param {string} status - New status
   * @param {Object} stellarData - Optional Stellar transaction data
   * @returns {Object} Updated transaction
   */
  updateDonationStatus(id, status, stellarData = {}) {
    const { assertValidState, assertValidTransition, normalizeState } = require('../../utils/transactionStateMachine');
    
    // Normalize and validate the new status
    const normalizedStatus = normalizeState(status);
    assertValidState(normalizedStatus, 'status');

    // Get current donation to check state transition
    const currentDonation = this.getDonationById(id);
    const currentStatus = normalizeState(currentDonation.status);

    // Validate state transition
    assertValidTransition(currentStatus, normalizedStatus);

    const updateData = { ...stellarData };
    if (normalizedStatus === 'confirmed') {
      updateData.confirmedAt = new Date().toISOString();
    }

    const updated = Transaction.updateStatus(id, normalizedStatus, updateData);

    // Emit donation lifecycle event for SSE subscribers and other listeners
    const eventMap = {
      submitted: donationEvents.constructor.EVENTS?.SUBMITTED || 'donation.submitted',
      confirmed: donationEvents.constructor.EVENTS?.CONFIRMED || 'donation.confirmed',
      failed: donationEvents.constructor.EVENTS?.FAILED || 'donation.failed',
    };
    const eventName = eventMap[normalizedStatus];
    if (eventName) {
      donationEvents.emitLifecycleEvent(eventName, {
        donationId: updated.id,
        status: normalizedStatus,
        txHash: updated.stellar_tx_id || stellarData.transactionId,
        ledger: updated.ledger || stellarData.ledger,
        timestamp: new Date().toISOString(),
      });
    }

    return updated;
  },
};

module.exports = methods;
