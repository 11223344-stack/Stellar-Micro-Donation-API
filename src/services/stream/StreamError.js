'use strict';

/**
 * StreamError (#2204)
 *
 * RESPONSIBILITY: Carry an HTTP status and response body out of stream topic handlers
 * OWNER: Backend Team
 *
 * Topic handlers in services/stream/ throw StreamError for client errors so
 * the REST router can send the body unchanged, while other transports
 * (GraphQL, WebSocket) can read `status` and `code` instead.
 */
class StreamError extends Error {
  /**
   * @param {number} status - HTTP status code
   * @param {Object} body   - Response body the REST router sends
   */
  constructor(status, body) {
    const err = body && body.error;
    super(typeof err === 'string' ? err : (err && err.message) || 'Stream request failed');
    this.name = 'StreamError';
    this.status = status;
    this.body = body;
    this.code = err && typeof err === 'object' ? err.code : undefined;
  }
}

module.exports = StreamError;
