'use strict';
/**
 * Unit tests: services/stream/transactionFeed (#2204)
 * Filter parsing and donation-event fan-out, without HTTP.
 */

const { EventEmitter } = require('events');
const {
  parseFeedFilter,
  wireDonationEvents,
  feedKeyId,
} = require('../../../src/services/stream/transactionFeed');
const StreamError = require('../../../src/services/stream/StreamError');

describe('parseFeedFilter', () => {
  it('returns an empty filter for no query parameters', () => {
    expect(parseFeedFilter({})).toEqual({});
  });

  it('copies wallet and status filters', () => {
    expect(parseFeedFilter({ walletAddress: 'GABC', status: 'confirmed' })).toEqual({
      walletAddress: 'GABC',
      status: 'confirmed',
    });
  });

  it('adds integer-stroop bounds for amount filters (ADR-004)', () => {
    const filter = parseFeedFilter({ minAmount: '1.5', maxAmount: ' 10 ' });
    expect(filter.minAmount).toBe(1.5);
    expect(filter.maxAmount).toBe(10);
    expect(filter.minAmountStroops).toBe(15000000n);
    expect(filter.maxAmountStroops).toBe(100000000n);
  });

  it.each(['minAmount', 'maxAmount'])('rejects a non-numeric %s with a 400 StreamError', (name) => {
    let caught;
    try {
      parseFeedFilter({ [name]: 'lots' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(StreamError);
    expect(caught.status).toBe(400);
    expect(caught.code).toBe('INVALID_FILTER');
    expect(caught.body).toEqual({ success: false, error: { code: 'INVALID_FILTER', message: `${name} must be a number` } });
  });
});

describe('wireDonationEvents', () => {
  it('broadcasts lifecycle events under their SSE names', () => {
    const emitter = new EventEmitter();
    const sse = { broadcast: jest.fn() };
    wireDonationEvents(emitter, sse);

    emitter.emit('donation.created', { id: 1 });
    emitter.emit('donation.confirmed', { id: 2 });
    emitter.emit('donation.failed', { id: 3 });

    expect(sse.broadcast.mock.calls).toEqual([
      ['transaction.created', { id: 1 }],
      ['transaction.confirmed', { id: 2 }],
      ['transaction.failed', { id: 3 }],
    ]);
  });

  it('uses the emitter class EVENTS names when defined', () => {
    class Events extends EventEmitter {}
    Events.EVENTS = { CREATED: 'x.created', CONFIRMED: 'x.confirmed', FAILED: 'x.failed' };
    const emitter = new Events();
    const sse = { broadcast: jest.fn() };
    wireDonationEvents(emitter, sse);

    emitter.emit('x.created', { id: 1 });
    expect(sse.broadcast).toHaveBeenCalledWith('transaction.created', { id: 1 });
  });

  it('is idempotent per emitter', () => {
    const emitter = new EventEmitter();
    const sse = { broadcast: jest.fn() };
    wireDonationEvents(emitter, sse);
    wireDonationEvents(emitter, sse);

    emitter.emit('donation.created', {});
    expect(sse.broadcast).toHaveBeenCalledTimes(1);
  });
});

describe('feedKeyId', () => {
  it.each([
    [{ id: 42, role: 'user' }, '42'],
    [{ id: 0 }, '0'],
    [{ role: 'admin' }, 'admin'],
    [undefined, 'legacy'],
  ])('maps %p to %p', (apiKey, expected) => {
    expect(feedKeyId(apiKey)).toBe(expected);
  });
});
