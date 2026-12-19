'use strict';

/**
 * Stream schedule topic handlers (#2204)
 *
 * RESPONSIBILITY: Query, authorize and cancel recurring donation schedules for the stream API
 * OWNER: Backend Team
 * DEPENDENCIES: Database, AuditLogService, RecurringDonationScheduler (lazy), pagination
 *
 * Transport-agnostic: every function takes plain values and returns data or
 * throws StreamError, so REST, GraphQL and WebSocket paths can share it.
 */

const Database = require('../../utils/database');
const log = require('../../utils/log');
const { SCHEDULE_STATUS } = require('../../constants');
const { fromStroops } = require('../../utils/money');
const AuditLogService = require('../AuditLogService');
const StreamError = require('./StreamError');

const LOG_TAG = 'STREAM_ROUTE';

/** Allowed ?sort values → ORDER BY clause (#798). createdAt is not stored; id is a stable proxy. */
const VALID_SORT = Object.freeze({
  'id:asc': 'rd.id ASC',
  'id:desc': 'rd.id DESC',
  'createdAt:asc': 'rd.id ASC',
  'createdAt:desc': 'rd.id DESC',
});

const SCHEDULE_SELECT = `SELECT
    rd.id,
    rd.amount_stroops,
    rd.frequency,
    rd.startDate,
    rd.nextExecutionDate,
    rd.lastExecutionDate,
    rd.status,
    rd.executionCount,
    rd.pausedAt,
    rd.resumedAt,
    donor.publicKey as donorPublicKey,
    recipient.publicKey as recipientPublicKey
   FROM recurring_donations rd
   JOIN users donor ON rd.donorId = donor.id
   JOIN users recipient ON rd.recipientId = recipient.id`;

const forbidden = message => new StreamError(403, { success: false, error: { code: 'FORBIDDEN', message } });
const notFound = () => new StreamError(404, { success: false, error: 'Schedule not found' });

/**
 * Identity of the caller from a user/apiKey pair (either may be absent).
 * @param {{user?:Object, apiKey?:Object}} auth
 * @returns {{isAdmin:boolean, publicKey:(string|undefined), isLegacy:boolean}}
 */
function resolveActor({ user, apiKey } = {}) {
  return {
    isAdmin: user?.role === 'admin' || apiKey?.role === 'admin',
    publicKey: user?.subject || apiKey?.subject,
    isLegacy: Boolean((apiKey && apiKey.isLegacy) || (user && user.isLegacy)),
  };
}

/** Add decimal `amount` and `amountStroops` to a schedule row. */
function withAmount(row) {
  return { ...row, amount: fromStroops(row.amount_stroops), amountStroops: row.amount_stroops };
}

/**
 * List schedules. Non-admins see only schedules they donate to; admins may
 * pass all=true. Without a status filter, cancelled schedules are hidden.
 *
 * @param {Object} params
 * @param {string} [params.status]
 * @param {string} [params.all]   - 'true' to list every schedule (admin only)
 * @param {string} [params.sort]  - One of VALID_SORT (default id:asc)
 * @param {{user?:Object, apiKey?:Object}} auth
 * @returns {Promise<Array<Object>>}
 * @throws {StreamError} 403 when the caller cannot be identified, 400 for a bad sort
 */
async function listSchedules({ status, all, sort }, auth) {
  const { isAdmin, publicKey, isLegacy } = resolveActor(auth);
  // Legacy/system API keys have no subject but are trusted callers.
  if (!isAdmin && !publicKey && !isLegacy) throw forbidden('Cannot identify requesting user');

  const orderBy = VALID_SORT[sort || 'id:asc'];
  if (!orderBy) {
    throw new StreamError(400, {
      success: false,
      error: { code: 'INVALID_SORT', message: `Invalid sort value. Valid options: ${Object.keys(VALID_SORT).join(', ')}` },
    });
  }

  const conditions = [];
  const params = [];
  if (!(isAdmin && all === 'true')) {
    conditions.push('donor.publicKey = ?');
    params.push(publicKey);
  }
  if (status) {
    conditions.push('rd.status = ?');
    params.push(status);
  } else {
    conditions.push("rd.status IN ('active', 'paused')");
  }

  const rows = await Database.query(`${SCHEDULE_SELECT} WHERE ${conditions.join(' AND ')} ORDER BY ${orderBy}`, params);
  return rows.map(withAmount);
}

/**
 * One schedule by id.
 * @param {number|string} id
 * @returns {Promise<Object>}
 * @throws {StreamError} 404 when missing
 */
async function getSchedule(id) {
  const row = await Database.get(`${SCHEDULE_SELECT} WHERE rd.id = ?`, [id]);
  if (!row) throw notFound();
  return withAmount(row);
}

/**
 * Cursor-paginated execution history, newest first. Owner or admin only.
 *
 * @param {number|string} id
 * @param {Object} query - { limit, cursor, status: 'success'|'failed' }
 * @param {{user?:Object, apiKey?:Object}} auth
 * @returns {Promise<{data:Array<Object>, pagination:{nextCursor:(string|null), hasMore:boolean, total:number}}>}
 * @throws {StreamError} 404, 403 or 400
 */
async function getScheduleHistory(id, query, auth) {
  const { parseCursorPaginationQuery } = require('../../utils/pagination');

  const schedule = await Database.get(
    `SELECT rd.id, donor.publicKey as donorPublicKey
     FROM recurring_donations rd
     JOIN users donor ON rd.donorId = donor.id
     WHERE rd.id = ?`,
    [id]
  );
  if (!schedule) throw notFound();

  const { isAdmin, publicKey } = resolveActor(auth);
  if (!isAdmin && publicKey !== schedule.donorPublicKey) throw forbidden('Access denied');

  const pagination = parseCursorPaginationQuery(query);
  const statusFilter = query.status;
  if (statusFilter && !['success', 'failed'].includes(statusFilter)) {
    throw new StreamError(400, {
      success: false,
      error: { code: 'INVALID_REQUEST', message: 'status must be "success" or "failed"' },
    });
  }

  let whereClause = 'WHERE scheduleId = ?';
  const params = [id];
  if (statusFilter) {
    whereClause += ' AND status = ?';
    params.push(statusFilter);
  }

  const countRow = await Database.get(`SELECT COUNT(*) as total FROM recurring_donation_executions ${whereClause}`, params);

  let cursorClause = '';
  let cursorParams = [];
  if (pagination.cursor) {
    // Descending order: id < cursor.id OR (id = cursor.id AND executedAt < cursor.timestamp)
    cursorClause = ' AND (id < ? OR (id = ? AND executedAt < ?))';
    cursorParams = [pagination.cursor.id, pagination.cursor.id, pagination.cursor.timestamp];
  }

  // Fetch one extra row to determine hasMore.
  const executions = await Database.query(
    `SELECT id, executedAt, status, transactionHash, errorMessage, retryCount, durationMs
     FROM recurring_donation_executions
     ${whereClause}${cursorClause}
     ORDER BY executedAt DESC, id DESC
     LIMIT ?`,
    [...params, ...cursorParams, pagination.limit + 1]
  );

  const hasMore = executions.length > pagination.limit;
  const pageData = executions.slice(0, pagination.limit);
  const last = pageData[pageData.length - 1];
  const nextCursor = hasMore && last
    ? Buffer.from(JSON.stringify({ id: last.id, timestamp: last.executedAt }), 'utf8').toString('base64url')
    : null;

  return {
    data: pageData.map(exec => ({
      id: exec.id,
      executedAt: exec.executedAt,
      status: exec.status,
      transactionHash: exec.transactionHash || null,
      errorMessage: exec.errorMessage || null,
      retryCount: exec.retryCount || 0,
      durationMs: exec.durationMs || 0,
    })),
    pagination: { nextCursor, hasMore, total: countRow ? countRow.total : 0 },
  };
}

/**
 * Cancel a schedule. Only the donor (SEP-10 JWT subject) or an admin user may
 * cancel. A schedule that is executing right now is marked
 * pending_cancellation and finalized by the scheduler afterwards (#778).
 *
 * @param {number|string} id
 * @param {Object} ctx - { user, apiKey, requestId, ipAddress }
 * @returns {Promise<{cancellationStatus:'deferred'|'immediate', message:string}>}
 * @throws {StreamError} 404 or 403
 */
async function cancelSchedule(id, { user, apiKey, requestId, ipAddress } = {}) {
  const schedule = await Database.get(
    `SELECT rd.id, rd.status, donor.publicKey as donorPublicKey
     FROM recurring_donations rd
     JOIN users donor ON rd.donorId = donor.id
     WHERE rd.id = ?`,
    [id]
  );
  if (!schedule) throw notFound();

  // Cancellation authorizes on the user only (not the API key role).
  const isAdmin = Boolean(user && user.role === 'admin');
  const userPublicKey = user && user.subject;
  if (!isAdmin && userPublicKey !== schedule.donorPublicKey) {
    log.warn(LOG_TAG, 'Unauthorized schedule cancellation attempt', {
      scheduleId: id,
      requestingUser: userPublicKey || user?.id,
      scheduleOwner: schedule.donorPublicKey,
      userRole: user?.role,
    });
    throw forbidden('You do not have permission to cancel this schedule. Only the schedule owner or an admin can cancel it.');
  }

  const scheduler = require('../RecurringDonationScheduler');
  const isInProgress = scheduler.executingSchedules && scheduler.executingSchedules.has(parseInt(id, 10));
  const now = new Date().toISOString();
  const cancelledBy = userPublicKey || user?.id;

  if (isInProgress) {
    await Database.run('UPDATE recurring_donations SET status = ?, cancelledAt = ? WHERE id = ?', ['pending_cancellation', now, id]);
    log.info(LOG_TAG, 'Schedule cancellation deferred — execution in progress', { scheduleId: id, cancelledBy, isAdmin });
    return {
      cancellationStatus: 'deferred',
      message: 'Schedule is currently executing. Cancellation will take effect after the current execution completes.',
    };
  }

  await Database.run('UPDATE recurring_donations SET status = ?, cancelledAt = ? WHERE id = ?', [SCHEDULE_STATUS.CANCELLED, now, id]);

  AuditLogService.log({
    category: AuditLogService.CATEGORY.FINANCIAL_OPERATION,
    action: 'SCHEDULE_CANCELLED',
    severity: AuditLogService.SEVERITY.MEDIUM,
    result: 'SUCCESS',
    userId: (apiKey && apiKey.id) || (user && user.id) || null,
    requestId,
    ipAddress,
    resource: `recurring_donation/${id}`,
    details: { scheduleId: id, resourceId: String(id), cancelledBy: cancelledBy || null, isAdmin },
  }).catch((auditErr) => {
    log.warn(LOG_TAG, 'Failed to write audit log for schedule cancellation', { error: auditErr.message });
  });

  log.info(LOG_TAG, 'Schedule cancelled immediately', { scheduleId: id, cancelledBy, isAdmin });
  return { cancellationStatus: 'immediate', message: 'Recurring donation schedule cancelled successfully' };
}

module.exports = {
  VALID_SORT,
  resolveActor,
  listSchedules,
  getSchedule,
  getScheduleHistory,
  cancelSchedule,
};
