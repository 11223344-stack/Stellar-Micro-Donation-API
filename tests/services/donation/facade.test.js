'use strict';
/**
 * DonationService facade (#2202)
 *
 * Every method of every services/donation/* module must be exposed on the
 * facade, and calling it must run the module method with `this` bound to the
 * DonationService instance and the arguments unchanged.
 */

const DonationService = require('../../../src/services/DonationService');

const MODULES = {
  verification: require('../../../src/services/donation/verification'),
  validation: require('../../../src/services/donation/validation'),
  custodial: require('../../../src/services/donation/custodial'),
  pathPayments: require('../../../src/services/donation/pathPayments'),
  create: require('../../../src/services/donation/create'),
  claimable: require('../../../src/services/donation/claimable'),
  approvals: require('../../../src/services/donation/approvals'),
  campaigns: require('../../../src/services/donation/campaigns'),
  batch: require('../../../src/services/donation/batch'),
  query: require('../../../src/services/donation/query'),
  refunds: require('../../../src/services/donation/refunds'),
};

/** Module methods (exported functions other than shared constants/helpers). */
const SHARED_EXPORTS = new Set(['refundMemoHash']);
const cases = Object.entries(MODULES).flatMap(([mod, exportsObj]) =>
  Object.keys(exportsObj)
    .filter(name => typeof exportsObj[name] === 'function' && !SHARED_EXPORTS.has(name))
    .map(name => [mod, name]));

describe('DonationService facade', () => {
  afterEach(() => jest.restoreAllMocks());

  it('delegates at least one method per module', () => {
    const modulesCovered = new Set(cases.map(([mod]) => mod));
    expect([...modulesCovered].sort()).toEqual(Object.keys(MODULES).sort());
  });

  it('keeps no method defined in two modules', () => {
    const names = cases.map(([, name]) => name);
    expect(new Set(names).size).toBe(names.length);
  });

  it.each(cases)('%s.%s is exposed on the facade and bound to the instance', (mod, name) => {
    const service = new DonationService({ marker: 'stellar' });
    const spy = jest.spyOn(MODULES[mod], name).mockReturnValue('delegated');

    expect(typeof DonationService.prototype[name]).toBe('function');
    expect(service[name]('a', { b: 1 })).toBe('delegated');
    expect(spy).toHaveBeenCalledWith('a', { b: 1 });
    expect(spy.mock.contexts[0]).toBe(service);
  });

  it('keeps the constructor and static cache helper on the facade', () => {
    const stellar = {};
    expect(new DonationService(stellar).stellarService).toBe(stellar);
    expect(typeof DonationService.invalidateRecipientAccountCache).toBe('function');
  });

  it('lets callers override one method without affecting delegation of others', async () => {
    const service = new DonationService({});
    service.validatePaymentAmount = jest.fn(() => { throw new Error('overridden'); });
    await expect(service.estimateDonationPath({ sourceAsset: 'native', sourceAmount: 1 })).rejects.toThrow('overridden');
  });
});
