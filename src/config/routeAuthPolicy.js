'use strict';

/**
 * Route auth policy — single source of truth for the authentication and
 * authorization requirements of every HTTP route exposed by the API.
 *
 * Consumed by:
 *   - tests/routeSecurity.test.js (route-table security test)
 *   - scripts/validate-rbac.js
 *
 * Policy levels (ordered from weakest to strongest):
 *   'public'      - no authentication required (must be explicitly declared)
 *   'apiKey'      - valid API key required
 *   'admin'       - API key + admin role required
 *   'admin+totp'  - API key + admin role + TOTP verification required
 *
 * Each entry may also declare:
 *   - permission: RBAC permission string required for the route (optional)
 *   - featureFlag: name of the feature flag gating the route (optional). Routes
 *     behind a feature flag are only mounted when the flag is enabled, so the
 *     route-table test tolerates their absence when the flag is off, but still
 *     validates their middleware chain when they are present.
 *   - note: free-form documentation string (optional)
 */

const POLICY_LEVELS = ['public', 'apiKey', 'admin', 'admin+totp'];

const POLICY_STRENGTH = {
  public: 0,
  apiKey: 1,
  admin: 2,
  'admin+totp': 3,
};

/**
 * Normalize a route path so that Express mount prefixes and parameter names
 * compare consistently (e.g. `/api/v1/contracts/:id/events`).
 */
function normalizePath(path) {
  if (!path) return '/';
  let normalized = path.replace(/\/+/g, '/');
  if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

/**
 * Build the canonical key used to look up a route in the policy table.
 */
function routeKey(method, path) {
  return `${String(method).toUpperCase()} ${normalizePath(path)}`;
}

/**
 * Explicit policy table. Every route mounted by the application must appear
 * here. Adding a route without an entry will fail the route security test.
 */
const ROUTE_AUTH_POLICY = [
  // ---------------------------------------------------------------------------
  // Health / meta (explicitly public)
  // ---------------------------------------------------------------------------
  {
    method: 'GET',
    path: '/health',
    policy: 'public',
    note: 'Liveness probe; intentionally unauthenticated.',
  },
  {
    method: 'GET',
    path: '/healthz',
    policy: 'public',
    note: 'Liveness probe; intentionally unauthenticated.',
  },
  {
    method: 'GET',
    path: '/ready',
    policy: 'public',
    note: 'Readiness probe; intentionally unauthenticated.',
  },
  {
    method: 'GET',
    path: '/metrics',
    policy: 'public',
    note: 'Prometheus metrics; scraped by infrastructure.',
  },

  // ---------------------------------------------------------------------------
  // API v1 — contracts
  // ---------------------------------------------------------------------------
  {
    method: 'GET',
    path: '/api/v1/contracts',
    policy: 'apiKey',
    permission: 'contracts:read',
  },
  {
    method: 'POST',
    path: '/api/v1/contracts',
    policy: 'apiKey',
    permission: 'contracts:write',
  },
  {
    method: 'GET',
    path: '/api/v1/contracts/:id',
    policy: 'apiKey',
    permission: 'contracts:read',
  },
  {
    method: 'POST',
    path: '/api/v1/contracts/:id/invoke',
    policy: 'admin',
    permission: 'contracts:invoke',
  },
  {
    method: 'POST',
    path: '/api/v1/contracts/:id/simulate',
    policy: 'admin',
    permission: 'contracts:simulate',
  },
  {
    method: 'GET',
    path: '/api/v1/contracts/:id/state',
    policy: 'admin',
    permission: 'contracts:read',
  },
  {
    // #2253: previously unauthenticated; now requires API key + admin role.
    method: 'GET',
    path: '/api/v1/contracts/:id/events',
    policy: 'admin',
    permission: 'contracts:read',
    note: 'Contract events proxy to Soroban RPC; admin-only to protect RPC quota.',
  },
  {
    method: 'GET',
    path: '/api/v1/contracts/:id/events/stream',
    policy: 'admin',
    permission: 'contracts:read',
    featureFlag: 'contractEventStreaming',
  },

  // ---------------------------------------------------------------------------
  // API v1 — feature-flagged contract routes
  // ---------------------------------------------------------------------------
  {
    method: 'POST',
    path: '/api/v1/contracts/:id/deploy',
    policy: 'admin',
    permission: 'contracts:deploy',
    featureFlag: 'contractDeployment',
  },
  {
    method: 'POST',
    path: '/api/v1/contracts/:id/upgrade',
    policy: 'admin',
    permission: 'contracts:deploy',
    featureFlag: 'contractDeployment',
  },
  {
    method: 'GET',
    path: '/api/v1/contracts/:id/versions',
    policy: 'apiKey',
    permission: 'contracts:read',
    featureFlag: 'contractDeployment',
  },
  {
    method: 'POST',
    path: '/api/v1/contracts/:id/verify',
    policy: 'admin',
    permission: 'contracts:verify',
    featureFlag: 'contractVerification',
  },

  // ---------------------------------------------------------------------------
  // API v1 — other resources
  // ---------------------------------------------------------------------------
  {
    method: 'GET',
    path: '/api/v1/status',
    policy: 'apiKey',
  },
  {
    method: 'GET',
    path: '/api/v1/network',
    policy: 'apiKey',
  },
  {
    method: 'GET',
    path: '/api/v1/account/:address',
    policy: 'apiKey',
    permission: 'accounts:read',
  },
  {
    method: 'GET',
    path: '/api/v1/transactions',
    policy: 'apiKey',
    permission: 'transactions:read',
  },
  {
    method: 'GET',
    path: '/api/v1/transactions/:hash',
    policy: 'apiKey',
    permission: 'transactions:read',
  },
  {
    method: 'POST',
    path: '/api/v1/transactions',
    policy: 'apiKey',
    permission: 'transactions:write',
  },
  {
    method: 'GET',
    path: '/api/v1/assets',
    policy: 'apiKey',
    permission: 'assets:read',
  },
  {
    method: 'GET',
    path: '/api/v1/assets/:code',
    policy: 'apiKey',
    permission: 'assets:read',
  },
  {
    method: 'GET',
    path: '/api/v1/keys',
    policy: 'admin',
    permission: 'keys:read',
  },
  {
    method: 'POST',
    path: '/api/v1/keys',
    policy: 'admin',
    permission: 'keys:write',
  },
  {
    method: 'DELETE',
    path: '/api/v1/keys/:id',
    policy: 'admin',
    permission: 'keys:write',
  },

  // ---------------------------------------------------------------------------
  // API v1 — webhooks
  // ---------------------------------------------------------------------------
  {
    method: 'GET',
    path: '/api/v1/webhooks',
    policy: 'apiKey',
    permission: 'webhooks:read',
  },
  {
    method: 'POST',
    path: '/api/v1/webhooks',
    policy: 'apiKey',
    permission: 'webhooks:write',
  },
  {
    method: 'DELETE',
    path: '/api/v1/webhooks/:id',
    policy: 'apiKey',
    permission: 'webhooks:write',
  },

  // ---------------------------------------------------------------------------
  // GraphQL
  // ---------------------------------------------------------------------------
  {
    method: 'POST',
    path: '/graphql',
    policy: 'apiKey',
    note: 'Auth is enforced inside the GraphQL middleware.',
  },
  {
    method: 'GET',
    path: '/graphql',
    policy: 'apiKey',
    note: 'Auth is enforced inside the GraphQL middleware.',
  },

  // ---------------------------------------------------------------------------
  // Admin surface (router-level requireApiKey + requireAdmin)
  // ---------------------------------------------------------------------------
  {
    method: 'GET',
    path: '/admin/status',
    policy: 'admin',
  },
  {
    method: 'GET',
    path: '/admin/metrics',
    policy: 'admin',
  },
  {
    method: 'GET',
    path: '/admin/audit',
    policy: 'admin',
    permission: 'audit:read',
  },
  {
    method: 'GET',
    path: '/admin/users',
    policy: 'admin',
    permission: 'users:read',
  },
  {
    method: 'POST',
    path: '/admin/users',
    policy: 'admin+totp',
    permission: 'users:write',
  },
  {
    method: 'DELETE',
    path: '/admin/users/:id',
    policy: 'admin+totp',
    permission: 'users:write',
  },
  {
    method: 'GET',
    path: '/admin/config',
    policy: 'admin',
    permission: 'config:read',
  },
  {
    method: 'PUT',
    path: '/admin/config',
    policy: 'admin+totp',
    permission: 'config:write',
  },
  {
    method: 'POST',
    path: '/admin/keys/rotate',
    policy: 'admin+totp',
    permission: 'keys:write',
  },
  {
    method: 'GET',
    path: '/admin/feature-flags',
    policy: 'admin',
    permission: 'flags:read',
  },
  {
    method: 'PUT',
    path: '/admin/feature-flags/:name',
    policy: 'admin+totp',
    permission: 'flags:write',
  },
];

/**
 * Lookup map keyed by `METHOD /path`.
 */
const ROUTE_AUTH_POLICY_MAP = new Map(
  ROUTE_AUTH_POLICY.map((entry) => [routeKey(entry.method, entry.path), entry])
);

/**
 * Return the policy entry for a route, or undefined if unlisted.
 */
function getRoutePolicy(method, path) {
  return ROUTE_AUTH_POLICY_MAP.get(routeKey(method, path));
}

/**
 * Return true when the given policy level is at least as strong as the
 * required level.
 */
function isPolicyAtLeast(actual, required) {
  if (!(actual in POLICY_STRENGTH) || !(required in POLICY_STRENGTH)) {
    return false;
  }
  return POLICY_STRENGTH[actual] >= POLICY_STRENGTH[required];
}

module.exports = {
  POLICY_LEVELS,
  POLICY_STRENGTH,
  ROUTE_AUTH_POLICY,
  ROUTE_AUTH_POLICY_MAP,
  normalizePath,
  routeKey,
  getRoutePolicy,
  isPolicyAtLeast,
};