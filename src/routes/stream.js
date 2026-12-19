/**
 * Stream Routes - API Endpoint Layer
 *
 * RESPONSIBILITY: Auth, validation and wiring for recurring donation schedules
 *                 and the real-time SSE transaction feed.
 * OWNER: Backend Team
 * DEPENDENCIES: middleware (auth, RBAC), RecurringDonationService,
 *               services/stream (schedule handlers, transaction feed), SseManager
 *
 * Topic logic lives in services/stream/ so the WebSocket and GraphQL
 * subscription paths can reuse it (#2204):
 *   - scheduleHandlers.js  list / get / history / cancel schedules
 *   - transactionFeed.js   feed filters, donation-event fan-out, SSE session
 */

/**
 * @openapi
 * tags:
 *   - name: Stream
 *     description: Recurring donation schedules
 *
 * /stream/create:
 *   post:
 *     tags: [Stream]
 *     summary: Create a recurring donation schedule
 *     security:
 *       - ApiKeyAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [donorPublicKey, recipientPublicKey, amount, frequency]
 *             properties:
 *               donorPublicKey:
 *                 type: string
 *               recipientPublicKey:
 *                 type: string
 *               amount:
 *                 type: number
 *               frequency:
 *                 type: string
 *                 enum: [daily, weekly, monthly]
 *     responses:
 *       201:
 *         description: Schedule created
 *       400:
 *         description: Validation error
 *
 * /stream/schedules:
 *   get:
 *     tags: [Stream]
 *     summary: List all recurring donation schedules
 *     security:
 *       - ApiKeyAuth: []
 *     responses:
 *       200:
 *         description: List of schedules
 *
 * /stream/schedules/{id}:
 *   get:
 *     tags: [Stream]
 *     summary: Get a specific schedule
 *     security:
 *       - ApiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: Schedule details
 *       404:
 *         description: Schedule not found
 *   delete:
 *     tags: [Stream]
 *     summary: Cancel a recurring donation schedule
 *     security:
 *       - ApiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: Schedule cancelled
 *       404:
 *         description: Schedule not found
 */

const express = require('express');
const { clientErrorMessage } = require('../utils/clientErrorMessage');
const { checkPermission } = require('../middleware/rbac');
const { PERMISSIONS } = require('../utils/permissions');
const log = require('../utils/log');
const SseManager = require('../services/SseManager');
const { payloadSizeLimiter, ENDPOINT_LIMITS } = require('../middleware/payloadSizeLimiter');
const { requestTimeout, TIMEOUTS } = require('../middleware/requestTimeout');
const AuditLogService = require('../services/AuditLogService');
const asyncHandler = require('../utils/asyncHandler');
const RecurringDonationService = require('../services/RecurringDonationService');
const { deprecated } = require('../middleware/deprecation');
const schedules = require('../services/stream/scheduleHandlers');
const feed = require('../services/stream/transactionFeed');
const {
  RECURRING_BASE,
  recurringSuccessor,
  handleServiceError,
  sendStreamError,
  streamCreateSchema,
  streamScheduleIdSchema,
  updateScheduleSchema,
} = require('./stream/http');

const router = express.Router();
const auth = req => ({ user: req.user, apiKey: req.apiKey });
const actorContext = req => ({ ...auth(req), requestId: req.id, ipAddress: req.ip });

/** Send a 500 with a sanitized message, after logging the cause. */
function sendFailure(res, error, logMessage, clientMessage) {
  log.error('STREAM_ROUTE', logMessage, { error: error.message });
  res.status(500).json({
    success: false,
    error: clientMessage,
    message: clientErrorMessage('STREAM_ROUTE', error, 500, clientMessage),
  });
}

// ── Deprecated surface (#2113) ──────────────────────────────────────────────
// /donations/recurring is the canonical recurring-schedule API. The schedule
// routes below keep working until the sunset date but advertise
// Deprecation, Sunset and Link: rel="successor-version" headers.
router.use('/create', deprecated(RECURRING_BASE));
router.use('/schedules', deprecated(recurringSuccessor));

/** POST /stream/create — create a schedule (shared with POST /donations/recurring, #2113). */
router.post('/create', payloadSizeLimiter(ENDPOINT_LIMITS.stream), requestTimeout(TIMEOUTS.stream), checkPermission(PERMISSIONS.STREAM_CREATE), streamCreateSchema, asyncHandler(async (req, res, next) => {
  try {
    const schedule = await RecurringDonationService.create(req.body || {});
    res.status(201).json({
      success: true,
      message: 'Recurring donation schedule created successfully',
      data: {
        scheduleId: schedule.id,
        donor: schedule.donorPublicKey,
        recipient: schedule.recipientPublicKey,
        amount: schedule.amount,
        amountStroops: schedule.amountStroops,
        frequency: schedule.frequency,
        intervalDays: schedule.intervalDays,
        nextExecution: schedule.nextExecutionDate,
        status: schedule.status,
        executionCount: schedule.executionCount
      }
    });
  } catch (error) {
    handleServiceError(error, res, next);
  }
}));

/**
 * GET /stream/schedules
 * Regular users see only their own schedules; admins may pass ?all=true.
 * Supports ?status= and ?sort= (default id:asc) — #798.
 */
router.get('/schedules', checkPermission(PERMISSIONS.STREAM_READ), asyncHandler(async (req, res, next) => {
  try {
    const data = await schedules.listSchedules(req.query, auth(req));
    res.json({ success: true, data, count: data.length });
  } catch (error) {
    if (!sendStreamError(error, res)) next(error);
  }
}));

/** POST /stream/schedules/:id/pause — pause an active schedule (owner or admin; 409 if already paused). */
router.post('/schedules/:id/pause', checkPermission(PERMISSIONS.STREAM_UPDATE), streamScheduleIdSchema, payloadSizeLimiter(ENDPOINT_LIMITS.stream), asyncHandler(async (req, res, next) => {
  try {
    const data = await RecurringDonationService.pause(req.params.id, auth(req));
    res.json({ success: true, message: 'Recurring donation schedule paused successfully', data });
  } catch (error) {
    handleServiceError(error, res, next);
  }
}));

/** POST /stream/schedules/:id/resume — resume a paused schedule; nextExecutionDate is recalculated from now (#2113). */
router.post('/schedules/:id/resume', checkPermission(PERMISSIONS.STREAM_UPDATE), streamScheduleIdSchema, payloadSizeLimiter(ENDPOINT_LIMITS.stream), asyncHandler(async (req, res, next) => {
  try {
    const data = await RecurringDonationService.resume(req.params.id, auth(req));
    res.json({ success: true, message: 'Recurring donation schedule resumed successfully', data });
  } catch (error) {
    handleServiceError(error, res, next);
  }
}));

/** GET /stream/schedules/:id — one schedule. */
router.get('/schedules/:id', checkPermission(PERMISSIONS.STREAM_READ), streamScheduleIdSchema, asyncHandler(async (req, res) => {
  try {
    res.json({ success: true, data: await schedules.getSchedule(req.params.id) });
  } catch (error) {
    if (!sendStreamError(error, res)) sendFailure(res, error, 'Failed to fetch recurring donation schedule', 'Failed to fetch schedule');
  }
}));

/**
 * GET /stream/schedules/:id/history
 * Paginated execution history (owner or admin).
 * Query: limit (default 20, max 100), cursor, status ('success' | 'failed').
 */
router.get('/schedules/:id/history', checkPermission(PERMISSIONS.STREAM_READ), streamScheduleIdSchema, asyncHandler(async (req, res) => {
  try {
    const { data, pagination } = await schedules.getScheduleHistory(req.params.id, req.query, auth(req));
    res.json({ success: true, data, pagination });
  } catch (error) {
    if (sendStreamError(error, res)) return;
    log.error('STREAM_ROUTE', 'Failed to fetch schedule history', { error: error.message });
    res.status(500).json({ success: false, error: 'Failed to fetch schedule history' });
  }
}));

/**
 * PATCH /stream/schedules/:id
 * Update amount and/or frequency (shared with PATCH /donations/recurring/:id, #2113).
 * Changing frequency recalculates nextExecutionDate; cancelled/suspended schedules return 409.
 */
router.patch('/schedules/:id', checkPermission(PERMISSIONS.STREAM_UPDATE), streamScheduleIdSchema, updateScheduleSchema, payloadSizeLimiter(ENDPOINT_LIMITS.stream), asyncHandler(async (req, res, next) => {
  try {
    const { schedule, oldValues, newValues } = await RecurringDonationService.update(req.params.id, req.body || {}, auth(req));

    await AuditLogService.log({
      category: AuditLogService.CATEGORY.FINANCIAL_OPERATION,
      action: 'SCHEDULE_UPDATED',
      severity: AuditLogService.SEVERITY.MEDIUM,
      result: 'SUCCESS',
      userId: (req.apiKey && req.apiKey.id) || (req.user && req.user.id) || null,
      requestId: req.id,
      ipAddress: req.ip,
      resource: `recurring_donation/${req.params.id}`,
      details: { scheduleId: req.params.id, oldValues, newValues },
    });

    res.json({
      success: true,
      message: 'Schedule updated successfully',
      data: {
        id: schedule.id,
        amount_stroops: schedule.amountStroops,
        frequency: schedule.frequency,
        intervalDays: schedule.intervalDays,
        nextExecutionDate: schedule.nextExecutionDate,
        status: schedule.status,
        amount: schedule.amount,
        amountStroops: schedule.amountStroops,
      },
    });
  } catch (error) {
    handleServiceError(error, res, next);
  }
}));

/** DELETE /stream/schedules/:id — cancel (owner or admin); deferred while executing (#778). */
router.delete('/schedules/:id', checkPermission(PERMISSIONS.STREAM_DELETE), streamScheduleIdSchema, asyncHandler(async (req, res) => {
  try {
    const result = await schedules.cancelSchedule(req.params.id, actorContext(req));
    res.json({ success: true, ...result });
  } catch (error) {
    if (!sendStreamError(error, res)) sendFailure(res, error, 'Failed to cancel recurring donation schedule', 'Failed to cancel schedule');
  }
}));

// ─── SSE Transaction Feed: donation lifecycle events → SSE broadcast ─────────
feed.wireDonationEvents();

/**
 * GET /stream/feed — subscribe to the real-time SSE transaction feed.
 * Query: walletAddress, status, minAmount, maxAmount. Header: Last-Event-ID to resume.
 */
router.get('/feed', checkPermission(PERMISSIONS.STREAM_READ), (req, res) => {
  let filter;
  try {
    filter = feed.parseFeedFilter(req.query);
  } catch (error) {
    if (sendStreamError(error, res)) return;
    throw error;
  }
  feed.openSseFeed(req, res, filter);
});

/** GET /stream/stats — active SSE connection counts. */
router.get('/stats', checkPermission(PERMISSIONS.STREAM_READ), (req, res) => {
  res.json({ success: true, data: SseManager.getStats() });
});

module.exports = router;
