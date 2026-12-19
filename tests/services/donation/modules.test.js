'use strict';
/**
 * Unit tests for services/donation/* modules (#2202).
 * Each module method runs with `this` bound to a DonationService-like object,
 * so they can be exercised with a plain stub instead of the whole service.
 */

const campaigns = require('../../../src/services/donation/campaigns');
const query = require('../../../src/services/donation/query');
const validation = require('../../../src/services/donation/validation');
const pathPayments = require('../../../src/services/donation/pathPayments');
const refunds = require('../../../src/services/donation/refunds');
const verification = require('../../../src/services/donation/verification');

describe('donation/campaigns', () => {
  it('checkMilestones returns every milestone at or below current progress', () => {
    expect(campaigns.checkMilestones(50, 100)).toEqual([0.25, 0.5]);
    expect(campaigns.checkMilestones(100, 100)).toEqual([0.25, 0.5, 0.75, 1.0]);
    expect(campaigns.checkMilestones(10, 100)).toEqual([]);
  });

  it('getNotifiedMilestones parses stored JSON and tolerates bad data', () => {
    expect(campaigns.getNotifiedMilestones({ notified_milestones: '[0.25,0.5]' })).toEqual([0.25, 0.5]);
    expect(campaigns.getNotifiedMilestones({ notified_milestones: '{"a":1}' })).toEqual([]);
    expect(campaigns.getNotifiedMilestones({ notified_milestones: 'not json' })).toEqual([]);
    expect(campaigns.getNotifiedMilestones({})).toEqual([]);
  });
});

describe('donation/query applyFilters', () => {
  const txs = [
    { id: 1, timestamp: '2026-01-01T00:00:00Z', amount: 5, status: 'confirmed', donor: 'GAAA', recipient: 'GBBB', memo: 'Hello', tags: ['Food'] },
    { id: 2, timestamp: '2026-01-02T00:00:00Z', amount: 50, status: 'pending', donor: 'GCCC', recipient: 'GBBB', memo: 'rent', tags: [] },
    { id: 3, timestamp: '2026-01-03T00:00:00Z', amount: 20, status: 'confirmed', donor: 'GAAA', recipient: 'GDDD', memo: '', tags: ['food', 'urgent'] },
  ];
  const ids = rows => rows.map(r => r.id);

  it('sorts newest first by default', () => {
    expect(ids(query.applyFilters(txs))).toEqual([3, 2, 1]);
  });

  it('filters by amount range, status, donor and tags', () => {
    expect(ids(query.applyFilters(txs, { minAmount: '10', maxAmount: '30' }))).toEqual([3]);
    expect(ids(query.applyFilters(txs, { status: 'confirmed', sortBy: 'amount', order: 'asc' }))).toEqual([1, 3]);
    expect(ids(query.applyFilters(txs, { donor: 'gaaa' }))).toEqual([3, 1]);
    expect(ids(query.applyFilters(txs, { tags: 'FOOD,urgent' }))).toEqual([3]);
  });

  it.each([
    [{ sortBy: 'donor' }, /Invalid sortBy/],
    [{ order: 'up' }, /Invalid order/],
    [{ startDate: 'nope' }, /Invalid startDate/],
    [{ startDate: '2026-02-01', endDate: '2026-01-01' }, /startDate must not be after endDate/],
    [{ minAmount: 'x' }, /Invalid minAmount/],
    [{ minAmount: '10', maxAmount: '1' }, /minAmount must not be greater than maxAmount/],
  ])('rejects invalid filters %p', (filters, message) => {
    expect(() => query.applyFilters(txs, filters)).toThrow(message);
  });
});

describe('donation/validation', () => {
  it('getDonationLimits reports limits in XLM', () => {
    expect(validation.getDonationLimits()).toEqual(expect.objectContaining({ currency: 'XLM' }));
  });

  it('validatePaymentAmount prefixes errors with the field name', () => {
    expect(() => validation.validatePaymentAmount('abc', 'sourceAmount')).toThrow(/^sourceAmount: /);
  });
});

describe('donation/pathPayments', () => {
  it('defaults the destination asset to native XLM and serializes the estimate', async () => {
    const service = {
      validatePaymentAmount: jest.fn(),
      stellarService: {
        discoverBestPath: jest.fn().mockResolvedValue({ sourceAmount: '10', destAmount: '9.5', conversionRate: '0.95', path: [] }),
      },
    };

    const result = await pathPayments.estimateDonationPath.call(service, { sourceAsset: 'native', sourceAmount: 10 });

    expect(service.validatePaymentAmount).toHaveBeenCalledWith(10, 'sourceAmount');
    expect(service.stellarService.discoverBestPath).toHaveBeenCalledWith(expect.objectContaining({
      destAsset: pathPayments.DEFAULT_DESTINATION_ASSET,
      sourceAmount: '10',
      destAmount: undefined,
    }));
    expect(result).toEqual(expect.objectContaining({ destAmount: '9.5', conversionRate: '0.95', path: [] }));
  });

  it('throws when no path exists', async () => {
    const service = { validatePaymentAmount: jest.fn(), stellarService: { discoverBestPath: jest.fn().mockResolvedValue(null) } };
    await expect(pathPayments.estimateDonationPath.call(service, { sourceAsset: 'native', destAmount: 1 }))
      .rejects.toThrow('No conversion path found');
  });
});

describe('donation/refunds', () => {
  it('refundMemoHash is a stable 64-char sha256 hex digest', () => {
    const hash = refunds.refundMemoHash('42');
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(refunds.refundMemoHash('42')).toBe(hash);
    expect(refunds.refundMemoHash('43')).not.toBe(hash);
  });
});

describe('donation/verification', () => {
  it('exports the recipient account cache settings used by the facade', () => {
    expect(verification.RECIPIENT_ACCOUNT_CACHE_KEY_PREFIX).toBe('recipient_account:');
    expect(verification.POSITIVE_CACHE_TTL_MS).toBeGreaterThan(verification.NEGATIVE_CACHE_TTL_MS);
  });
});
