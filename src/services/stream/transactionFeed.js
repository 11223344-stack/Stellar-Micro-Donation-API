'use strict';

/**
 * Stream transaction feed topic (#2204)
 *
 * RESPONSIBILITY: Feed filter parsing, donation-event fan-out and SSE session setup
 * OWNER: Backend Team
 * DEPENDENCIES: SseManager, donationEvents, timerRegistry, money
 *
 * parseFeedFilter() and wireDonationEvents() are transport-agnostic and can be
 * reused by the WebSocket and GraphQL subscription paths; openSseFeed() is the
 * SSE transport binding used by GET /stream/feed.
 */

const crypto = require('crypto');
const SseManager = require('../SseManager');
const donationEvents = require('../../events/donationEvents');
const timerRegistry = require('../../utils/timerRegistry');
const log = require('../../utils/log');
const { toStroops } = require('../../utils/money');
const StreamError = require('./StreamError');

/** Donation lifecycle event → SSE event name. */
const EVENT_MAP = Object.freeze([
  ['CREATED', 'donation.created', 'transaction.created'],
  ['CONFIRMED', 'donation.confirmed', 'transaction.confirmed'],
  ['FAILED', 'donation.failed', 'transaction.failed'],
]);

const wiredEmitters = new WeakSet();

/**
 * Broadcast donation lifecycle events to SSE clients. Idempotent per emitter.
 * @param {EventEmitter} [emitter=donationEvents]
 * @param {Object} [sse=SseManager]
 * @returns {void}
 */
function wireDonationEvents(emitter = donationEvents, sse = SseManager) {
  if (wiredEmitters.has(emitter)) return;
  wiredEmitters.add(emitter);
  const events = (emitter.constructor && emitter.constructor.EVENTS) || {};
  for (const [key, fallback, sseEvent] of EVENT_MAP) {
    emitter.on(events[key] || fallback, tx => sse.broadcast(sseEvent, tx));
  }
}

/**
 * Parse one monetary bound. ADR-004: compared as integer stroops.
 * @private
 */
function parseAmountBound(filter, query, name) {
  if (query[name] === undefined) return;
  const v = Number(query[name]);
  if (!Number.isFinite(v)) {
    throw new StreamError(400, {
      success: false,
      error: { code: 'INVALID_FILTER', message: `${name} must be a number` },
    });
  }
  filter[name] = v;
  filter[`${name}Stroops`] = toStroops(String(query[name]).trim());
}

/**
 * Build a feed filter from query parameters.
 * @param {Object} query - { walletAddress, status, minAmount, maxAmount }
 * @returns {Object} Filter understood by SseManager.matchesFilter
 * @throws {StreamError} 400 when an amount bound is not a number
 */
function parseFeedFilter(query = {}) {
  const filter = {};
  if (query.walletAddress) filter.walletAddress = query.walletAddress;
  if (query.status) filter.status = query.status;
  parseAmountBound(filter, query, 'minAmount');
  parseAmountBound(filter, query, 'maxAmount');
  return filter;
}

/**
 * Connection key for per-key SSE limits.
 * @param {Object} [apiKey]
 * @returns {string}
 */
function feedKeyId(apiKey) {
  return apiKey?.id != null ? String(apiKey.id) : (apiKey?.role || 'legacy');
}

/**
 * Register an SSE client and start streaming: headers, missed-event replay
 * (Last-Event-ID), connected event, heartbeat and disconnect cleanup.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {Object} filter - From parseFeedFilter()
 * @returns {void}
 */
function openSseFeed(req, res, filter) {
  const keyId = feedKeyId(req.apiKey);
  const clientId = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
  const { added, limitExceeded, globalLimit, client } = SseManager.addClient(clientId, keyId, filter, res);

  if (globalLimit) return SseManager.sendGlobalLimitResponse(res);
  if (limitExceeded) {
    return res.status(429).json({
      success: false,
      error: { code: 'TOO_MANY_CONNECTIONS', message: `Maximum ${SseManager.MAX_CONNECTIONS_PER_KEY} concurrent streams per API key` },
    });
  }
  if (!added || !client) {
    return res.status(500).json({ success: false, error: { code: 'SSE_ERROR', message: 'Failed to add SSE client' } });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  const lastEventId = req.headers['last-event-id'];
  if (lastEventId) {
    for (const e of SseManager.getMissedEvents(lastEventId)) {
      if (SseManager.matchesFilter(e.data, filter)) {
        SseManager.writeSseEvent(res, e.id, e.event, e.data);
      }
    }
  }

  SseManager.writeSseEvent(res, '0', 'connected', { clientId, message: 'Stream connected' });

  const heartbeat = timerRegistry.createInterval(() => {
    res.write(': ping\n\n');
  }, SseManager.HEARTBEAT_INTERVAL_MS);

  req.on('close', () => {
    heartbeat.clear();
    SseManager.removeClient(clientId);
    log.info('SSE', 'Client disconnected', { clientId, keyId });
  });
}

module.exports = { wireDonationEvents, parseFeedFilter, feedKeyId, openSseFeed, EVENT_MAP };
