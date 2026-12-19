'use strict';

/**
 * Stream route HTTP helpers (#2204)
 *
 * RESPONSIBILITY: Request schemas, deprecation successor mapping and error-to-response mapping for /stream
 * OWNER: Backend Team
 * DEPENDENCIES: schemaValidation, validators, RecurringDonationService, StreamError
 */

const { validateSchema } = require('../../middleware/schemaValidation');
const { isValidStellarPublicKey } = require('../../utils/validators');
const { VALID_FREQUENCIES } = require('../../constants');
const RecurringDonationService = require('../../services/RecurringDonationService');
const StreamError = require('../../services/stream/StreamError');

const { RecurringScheduleError, CODES: SCHEDULE_CODES } = RecurringDonationService;

/** Canonical successor for the deprecated schedule routes (#2113). */
const RECURRING_BASE = '/api/v1/donations/recurring';

/**
 * Map the deprecated stream path to its /donations/recurring successor.
 * Mounted under '/schedules', so req.path is e.g. '/5/history'.
 */
function recurringSuccessor(req) {
  return req.path && req.path !== '/' ? `${RECURRING_BASE}${req.path}` : RECURRING_BASE;
}

/**
 * Send a RecurringScheduleError using this router's legacy response shapes;
 * other errors go to the error handler.
 */
function handleServiceError(error, res, next) {
  if (!(error instanceof RecurringScheduleError)) return next(error);
  switch (error.code) {
    case SCHEDULE_CODES.DONOR_NOT_FOUND:
    case SCHEDULE_CODES.RECIPIENT_NOT_FOUND:
      return res.status(422).json({
        success: false,
        error: {
          code: 'WALLET_NOT_FOUND',
          message: `${error.message}. Register the wallet first via POST /wallets.`,
          field: error.field,
        },
      });
    case SCHEDULE_CODES.INVALID_FREQUENCY:
      return res.status(400).json({ success: false, error: error.message, code: 'INVALID_FREQUENCY', errorCode: 1006 });
    case SCHEDULE_CODES.INVALID_AMOUNT:
      return res.status(422).json({ success: false, error: error.message });
    case SCHEDULE_CODES.NO_CHANGES:
      return res.status(400).json({ success: false, error: { code: 'INVALID_REQUEST', message: error.message } });
    case SCHEDULE_CODES.NOT_FOUND:
      return res.status(404).json({ success: false, error: error.message });
    case SCHEDULE_CODES.FORBIDDEN:
      return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: error.message } });
    case SCHEDULE_CODES.CONFLICT:
      return res.status(409).json({
        success: false,
        error: error.message.startsWith('Cannot update') ? { code: 'CONFLICT', message: error.message } : error.message,
      });
    default:
      return res.status(400).json({ success: false, error: error.message, code: error.code });
  }
}

/**
 * Send a StreamError's body with its status. Returns false for other errors
 * so the caller can apply its own fallback.
 * @param {Error} error
 * @param {import('express').Response} res
 * @returns {boolean}
 */
function sendStreamError(error, res) {
  if (!(error instanceof StreamError)) return false;
  res.status(error.status).json(error.body);
  return true;
}

const publicKeyField = name => ({
  type: 'string',
  required: true,
  trim: true,
  minLength: 1,
  maxLength: 255,
  validate: (value) => isValidStellarPublicKey(value)
    ? true
    : `${name} must be a valid Stellar public key (56-character Ed25519 public key starting with G)`,
});

const streamCreateSchema = validateSchema({
  body: {
    fields: {
      donorPublicKey: publicKeyField('donorPublicKey'),
      recipientPublicKey: publicKeyField('recipientPublicKey'),
      amount: { type: 'number', required: true, min: 0.0000001 },
      intervalDays: { type: 'integer', required: false, min: 1, max: 365 },
      customIntervalDays: { type: 'integer', required: false, min: 1, max: 365 },
      maxExecutions: { type: 'integer', required: false, min: 1 },
      webhookUrl: { type: 'string', required: false },
      startDate: { type: 'string', required: false },
      frequency: {
        type: 'string',
        required: true,
        validate: (value) => {
          if (typeof value !== 'string') {
            return 'frequency must be a string';
          }
          // Same set as /donations/recurring; 'custom' needs intervalDays,
          // which RecurringDonationService enforces (#2113).
          return VALID_FREQUENCIES.includes(value.toLowerCase())
            ? true
            : `frequency must be one of: ${VALID_FREQUENCIES.join(', ')}`;
        },
      },
    },
  },
});

const streamScheduleIdSchema = validateSchema({
  params: {
    fields: {
      id: { type: 'integerString', required: true },
    },
  },
});

const updateScheduleSchema = validateSchema({
  body: {
    fields: {
      amount: { types: ['number', 'numberString'], required: false },
      // Same frequency set as /donations/recurring; validated by RecurringDonationService (#2113).
      frequency: { type: 'string', required: false },
      intervalDays: { type: 'integer', required: false, min: 1, max: 365 },
      customIntervalDays: { type: 'integer', required: false, min: 1, max: 365 },
    },
  },
});

module.exports = {
  RECURRING_BASE,
  recurringSuccessor,
  handleServiceError,
  sendStreamError,
  streamCreateSchema,
  streamScheduleIdSchema,
  updateScheduleSchema,
};
