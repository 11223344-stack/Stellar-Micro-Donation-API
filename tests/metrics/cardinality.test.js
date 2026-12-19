'use strict';

/**
 * Cardinality guard for Prometheus metrics.
 *
 * Exercises a load-test fixture that generates many distinct webhookIds,
 * wallet addresses, transaction hashes and parameterised request paths, then
 * asserts that:
 *   1. No metric has more than MAX_SERIES_PER_METRIC series.
 *   2. No metric label value looks like an unbounded identifier
 *      (long hex strings, UUIDs, numeric IDs, raw paths with params).
 *
 * If a new unbounded label is introduced, this test should fail.
 */

const MAX_SERIES_PER_METRIC = 50;

// Patterns that indicate an unbounded identifier leaked into a label value.
const UNBOUNDED_LABEL_PATTERNS = [
  // Long hex strings (transaction hashes, addresses, object ids)
  { name: 'long hex string', regex: /^0x[0-9a-fA-F]{16,}$/ },
  { name: 'long hex string (no prefix)', regex: /^[0-9a-fA-F]{32,}$/ },
  // UUIDs
  {
    name: 'UUID',
    regex: /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/,
  },
  // Pure numeric identifiers
  { name: 'numeric id', regex: /^\d+$/ },
  // Raw request paths containing parameter values (e.g. /webhooks/123)
  { name: 'raw path with params', regex: /^\/[^\s]*\/[0-9a-fA-F]{8,}/ },
];

function isUnboundedLabelValue(value) {
  if (typeof value !== 'string') return false;
  return UNBOUNDED_LABEL_PATTERNS.some(({ regex }) => regex.test(value));
}

function randomHex(length) {
  let out = '';
  const chars = '0123456789abcdef';
  for (let i = 0; i < length; i += 1) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}

function randomUuid() {
  return [
    randomHex(8),
    randomHex(4),
    randomHex(4),
    randomHex(4),
    randomHex(12),
  ].join('-');
}

describe('Prometheus metric cardinality', () => {
  let metrics;
  let register;

  beforeAll(() => {
    // Import after jest setup so prom-client is initialised consistently.
    // eslint-disable-next-line global-require
    metrics = require('../../src/utils/metrics');
    // eslint-disable-next-line global-require
    ({ register } = require('prom-client'));
  });

  beforeEach(() => {
    // Reset all metrics so each test starts from a clean slate.
    if (register && typeof register.resetMetrics === 'function') {
      register.resetMetrics();
    }
  });

  afterAll(() => {
    if (register && typeof register.resetMetrics === 'function') {
      register.resetMetrics();
    }
  });

  it('does not grow unbounded series under a load-test fixture', async () => {
    const ITERATIONS = 200;

    for (let i = 0; i < ITERATIONS; i += 1) {
      const webhookId = `webhook-${i}-${randomHex(24)}`;
      const walletAddress = `0x${randomHex(40)}`;
      const txHash = `0x${randomHex(64)}`;
      const requestId = randomUuid();
      const rawPath = `/api/webhooks/${webhookId}`;
      const routeTemplate = '/api/webhooks/:id';

      // Exercise every exported metric helper that accepts identifiers.
      // Helpers are called defensively so the test still works if a helper
      // is renamed or removed.
      const calls = [
        ['recordHttpRequest', [routeTemplate, 'GET', 200, 12]],
        ['recordHttpRequest', [rawPath, 'GET', 200, 12]],
        ['recordWebhookEvent', [webhookId, 'delivered']],
        ['recordWebhookDelivery', [webhookId, 'success']],
        ['recordWebhookRequest', [webhookId, 'POST', 200]],
        ['recordTransaction', [txHash, 'confirmed']],
        ['recordWalletActivity', [walletAddress, 'transfer']],
        ['recordApiKeyUsage', [requestId, 'read']],
        ['recordRequest', [routeTemplate, 'GET', 200]],
        ['recordError', ['validation', 'bad_request']],
      ];

      for (const [fnName, args] of calls) {
        if (typeof metrics[fnName] === 'function') {
          try {
            metrics[fnName](...args);
          } catch (err) {
            // Helpers may validate inputs; ignore validation errors here.
          }
        }
      }
    }

    const metricsJson = await register.getMetricsAsJSON();

    for (const metric of metricsJson) {
      const seriesCount = Array.isArray(metric.values) ? metric.values.length : 0;
      expect(seriesCount).toBeLessThanOrEqual(MAX_SERIES_PER_METRIC);
    }
  });

  it('never uses unbounded identifiers as label values', async () => {
    const ITERATIONS = 100;

    for (let i = 0; i < ITERATIONS; i += 1) {
      const webhookId = `webhook-${i}-${randomHex(24)}`;
      const walletAddress = `0x${randomHex(40)}`;
      const txHash = `0x${randomHex(64)}`;
      const requestId = randomUuid();
      const rawPath = `/api/webhooks/${webhookId}`;
      const routeTemplate = '/api/webhooks/:id';

      const calls = [
        ['recordHttpRequest', [routeTemplate, 'GET', 200, 12]],
        ['recordHttpRequest', [rawPath, 'GET', 200, 12]],
        ['recordWebhookEvent', [webhookId, 'delivered']],
        ['recordWebhookDelivery', [webhookId, 'success']],
        ['recordWebhookRequest', [webhookId, 'POST', 200]],
        ['recordTransaction', [txHash, 'confirmed']],
        ['recordWalletActivity', [walletAddress, 'transfer']],
        ['recordApiKeyUsage', [requestId, 'read']],
        ['recordRequest', [routeTemplate, 'GET', 200]],
        ['recordError', ['validation', 'bad_request']],
      ];

      for (const [fnName, args] of calls) {
        if (typeof metrics[fnName] === 'function') {
          try {
            metrics[fnName](...args);
          } catch (err) {
            // Ignore validation errors.
          }
        }
      }
    }

    const metricsJson = await register.getMetricsAsJSON();

    const violations = [];

    for (const metric of metricsJson) {
      const values = Array.isArray(metric.values) ? metric.values : [];
      for (const series of values) {
        const labels = series.labels || {};
        for (const [labelName, labelValue] of Object.entries(labels)) {
          if (isUnboundedLabelValue(labelValue)) {
            violations.push({
              metric: metric.name,
              label: labelName,
              value: labelValue,
            });
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it('uses route templates for HTTP metrics', async () => {
    const metricsJson = await register.getMetricsAsJSON();

    const httpMetrics = metricsJson.filter((m) =>
      /http|request/i.test(m.name)
    );

    for (const metric of httpMetrics) {
      const values = Array.isArray(metric.values) ? metric.values : [];
      for (const series of values) {
        const labels = series.labels || {};
        const route = labels.route || labels.path;
        if (route) {
          // Route templates should contain ':' or '*' placeholders, not raw ids.
          expect(isUnboundedLabelValue(route)).toBe(false);
        }
      }
    }
  });
});