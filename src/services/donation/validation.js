'use strict';

/**
 * DonationService — validation (#2202)
 *
 * RESPONSIBILITY: Donation input validation: amounts, memos, tags, sender secrets and user lookup
 * OWNER: Backend Team
 * DEPENDENCIES: Database, donationValidator, memoValidator, encryption
 *
 * Methods here run with `this` bound to the DonationService instance: the
 * facade in ../DonationService.js delegates to them with Function#apply, so
 * public signatures and instance overrides (this.stellarService, this.<method>)
 * behave exactly as before the split.
 */

const Database = require('../../utils/database');
const Transaction = require('../../models/transaction');
const donationValidator = require('../../utils/donationValidator');
const memoValidator = require('../../utils/memoValidator');
const { ValidationError, NotFoundError, ERROR_CODES } = require('../../utils/errors');
const { PREDEFINED_TAGS } = require('../../constants/tags');

const methods = {
  /**
   * Get user by ID with validation
   * @param {number} userId - User ID
   * @param {string} userType - Type of user (sender/receiver) for error messages
   * @returns {Promise<Object>} User object
   * @throws {NotFoundError} If user not found
   */
  async getUserById(userId, userType = 'user') {
    const user = await Database.get('SELECT * FROM users WHERE id = ?', [userId]);
    
    if (!user) {
      throw new NotFoundError(`${userType} not found`, ERROR_CODES.USER_NOT_FOUND);
    }
    
    return user;
  },

  /**
   * Validate sender has encrypted secret key
   * @param {Object} sender - Sender user object
   * @throws {ValidationError} If sender has no secret key
   */
  validateSenderSecret(sender) {
    if (!sender.encryptedSecret) {
      throw new ValidationError(
        'Sender has no secret key configured',
        null,
        ERROR_CODES.MISSING_SECRET_KEY
      );
    }
  },

  /**
   * Validate donation amount and limits
   * @param {number} amount - Donation amount
   * @param {string} donor - Donor identifier (optional)
   * @returns {Object} Validation result
   * @throws {ValidationError} If validation fails
   */
  validateDonationAmount(amount, donor = null) {
    // Validate amount against configured limits
    const limitsValidation = donationValidator.validateAmount(amount);
    if (!limitsValidation.valid) {
      throw new ValidationError(
        limitsValidation.error,
        {
          code: limitsValidation.code,
          limits: {
            min: limitsValidation.minAmount,
            max: limitsValidation.maxAmount,
          },
        },
        limitsValidation.code
      );
    }

    // Validate daily limit if donor is specified
    if (donor && donor !== 'Anonymous') {
      const dailyTotal = Transaction.getDailyTotalByDonor(donor);
      const dailyValidation = donationValidator.validateDailyLimit(amount, dailyTotal);

      if (!dailyValidation.valid) {
        throw new ValidationError(
          dailyValidation.error,
          {
            code: dailyValidation.code,
            dailyLimit: dailyValidation.maxDailyAmount,
            currentDailyTotal: dailyValidation.currentDailyTotal,
            remainingDaily: dailyValidation.remainingDaily,
          },
          dailyValidation.code
        );
      }
    }

    return { valid: true };
  },

  /**
   * Validate and sanitize memo
   * @param {string} memo - Memo text
   * @returns {Object} Validation result with sanitized memo
   * @throws {ValidationError} If validation fails
   */
  validateAndSanitizeMemo(memo) {
    if (memo === undefined || memo === null) {
      return { valid: true, sanitized: '' };
    }

    const memoValidation = memoValidator.validate(memo);
    if (!memoValidation.valid) {
      throw new ValidationError(
        memoValidation.error,
        {
          code: memoValidation.code,
          maxLength: memoValidation.maxLength,
          currentLength: memoValidation.currentLength
        },
        memoValidation.code
      );
    }

    return {
      valid: true,
      sanitized: memoValidator.sanitize(memo)
    };
  },

  /**
   * Normalize and validate a donation amount used in either direct or path payments.
   * @param {number} amount - Parsed numeric amount.
   * @param {string} fieldName - Field name for validation context.
   * @throws {ValidationError} If amount is invalid.
   */
  validatePaymentAmount(amount, fieldName) {
    const validation = donationValidator.validateAmount(amount);
    if (!validation.valid) {
      throw new ValidationError(
        `${fieldName}: ${validation.error}`,
        null,
        validation.code || ERROR_CODES.INVALID_AMOUNT
      );
    }
  },

  /**
   * Resolve the secret key that should sign a donation payment.
   * Prefers a wallet owned by the donor in mock mode and falls back to a configured service key.
   *
   * @param {string|null} donor - Donor identifier.
   * @returns {string|null} Secret key or null when no payment signer is available.
   */
  resolvePaymentSourceSecret(donor) {
    if (
      donor &&
      this.stellarService &&
      typeof this.stellarService.getSecretForPublicKey === 'function'
    ) {
      const donorSecret = this.stellarService.getSecretForPublicKey(donor);
      if (donorSecret) {
        return donorSecret;
      }
    }

    return this.stellarService && this.stellarService.serviceSecretKey
      ? this.stellarService.serviceSecretKey
      : null;
  },

  _validateTags(tags, apiKeyRole) {
    if (!tags || !Array.isArray(tags)) return;
    for (const tag of tags) {
      if (!PREDEFINED_TAGS.includes(tag)) {
        if (apiKeyRole !== 'premium' && apiKeyRole !== 'admin') {
          throw new ValidationError(`Custom tags are only allowed for premium or admin accounts. Invalid tag: ${tag}`);
        }
      }
    }
  },

  /**
   * Get donation limits
   * @returns {Object} Donation limits configuration
   */
  getDonationLimits() {
    const limits = donationValidator.getLimits();
    return {
      minAmount: limits.minAmount,
      maxAmount: limits.maxAmount,
      maxDailyPerDonor: limits.maxDailyPerDonor,
      currency: 'XLM',
    };
  },
};

module.exports = methods;
