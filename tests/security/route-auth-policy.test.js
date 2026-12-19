'use strict';

/**
 * Route-table security test.
 *
 * Walks the Express router stack after `createApp()` and asserts that every
 * registered route has an explicit auth policy declared in
 * `tests/security/route-auth-policy.json` (or the JS module exporting it),
 * and that the middleware chain actually mounted on the route is at least as
 * strong as the declared policy.
 *
 * See docs/permissions.md for the policy file reference.
 */

const path = require('path');
const fs = require('fs');

const POLICY_PATH = path.join(__dirname, 'route-auth-policy.json');

// ---------------------------------------------------------------------------
// Policy loading
// ---------------------------------------------------------------------------

function loadPolicy() {
  if (!fs.existsSync(POLICY_PATH)) {
    throw new Error(
      `Route auth policy file not found at ${POLICY_PATH}. ` +
        'Every /api/v1 route must declare an auth policy.'
    );
  }
  const raw = fs.readFileSync(POLICY_PATH, 'utf8');
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Route auth policy file must contain a JSON object.');
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// Express router stack walking
// ---------------------------------------------------------------------------

/**
 * Normalise a path fragment so that `/foo/` and `/foo` compare equal and
 * parameter names are preserved verbatim (e.g. `:id`).
 */
function joinPaths(base, fragment) {
  const a = (base || '').replace(/\/+$/, '');
  const b = (fragment || '').replace(/\/+$/, '');
  if (!a && !b) return '/';
  if (!a) return b.startsWith('/') ? b : `/${b}`;
  if (!b) return a.startsWith('/') ? a : `/${a}`;
  const left = a.startsWith('/') ? a : `/${a}`;
  const right = b.startsWith('/') ? b : `/${b}`;
  return `${left}${right}`.replace(/\/{2,}/g, '/');
}

/**
 * Extract a readable name for a middleware function.
 */
function middlewareName(fn) {
  if (!fn) return '<anonymous>';
  if (typeof fn === 'string') return fn;
  if (fn.name) return fn.name;
  // Express router instances are functions with a `handle` property.
  if (fn.handle && fn.handle.name) return fn.handle.name;
  return '<anonymous>';
}

/**
 * Recursively walk an Express router stack, collecting:
 *   { method, path, middleware: [names...] }
 *
 * `basePath` is the mount path accumulated so far.
 * `inherited` is the list of middleware names applied by parent routers.
 */
function walkStack(stack, basePath, inherited, out) {
  if (!Array.isArray(stack)) return;

  for (const layer of stack) {
    if (!layer) continue;

    // Express 4: layer.route is present for route handlers.
    if (layer.route) {
      const route = layer.route;
      const routePath = joinPaths(basePath, route.path);
      const methods = Object.keys(route.methods || {}).filter(
        (m) => route.methods[m]
      );
      const routeMiddleware = (route.stack || []).map((l) =>
        middlewareName(l.handle || l.name)
      );
      for (const method of methods) {
        out.push({
          method: method.toUpperCase(),
          path: routePath,
          middleware: [...inherited, ...routeMiddleware],
        });
      }
      continue;
    }

    // Express 4: layer.name === 'router' for mounted sub-routers.
    const handle = layer.handle;
    if (handle && typeof handle === 'function' && handle.stack) {
      const mountPath = joinPaths(basePath, layer.regexp ? '' : '');
      // Recover the mount path from the layer's regexp when possible.
      const layerPath = extractMountPath(layer);
      const nextBase = joinPaths(basePath, layerPath);
      const nextInherited = [...inherited, middlewareName(handle)];
      walkStack(handle.stack, nextBase, nextInherited, out);
      continue;
    }

    // Plain middleware mounted on the router (e.g. requireApiKey).
    // We record it as inherited for subsequent layers by mutating the
    // inherited array in place. This mirrors Express's execution order.
    if (typeof handle === 'function') {
      inherited.push(middlewareName(handle));
    }
  }
}

/**
 * Best-effort extraction of a mount path from an Express layer's regexp.
 * Express stores the mount path in `layer.regexp` as a RegExp; for simple
 * string mounts we can recover it from the source.
 */
function extractMountPath(layer) {
  if (layer.path) return layer.path;
  const re = layer.regexp;
  if (!re || !re.source) return '';
  // Express 4 regexp source looks like: ^\/api\/v1\/contracts\/?(?=\/|$)
  const source = re.source;
  const match = source.match(/^\^\\\/(.*?)\\\/\?\(\?=\\\/\|\$\)$/);
  if (match) {
    return `/${match[1].replace(/\\\//g, '/')}`;
  }
  // Fallback: strip anchors and optional trailing slash markers.
  const cleaned = source
    .replace(/^\^/, '')
    .replace(/\\\/\?\(\?=\\\/\|\$\)$/, '')
    .replace(/\\\//g, '/')
    .replace(/\(\?:\(\[\^\\\/\]\*\)\)\?/g, '');
  return cleaned.startsWith('/') ? cleaned : `/${cleaned}`;
}

/**
 * Collect all routes from an Express app instance.
 */
function collectRoutes(app) {
  const out = [];
  const stack = app && app._router && app._router.stack;
  walkStack(stack, '', [], out);
  return out;
}

// ---------------------------------------------------------------------------
// Policy comparison
// ---------------------------------------------------------------------------

/**
 * Auth strength ordering. A route's actual middleware chain must contain at
 * least the middleware implied by its declared policy.
 *
 * Policy values:
 *   - "public"        : no auth required
 *   - "apiKey"        : requireApiKey
 *   - "admin"         : requireApiKey + requireAdmin
 *   - "admin+totp"    : requireApiKey + requireAdmin + requireTotp
 */
const POLICY_REQUIREMENTS = {
  public: [],
  apiKey: ['requireApiKey'],
  admin: ['requireApiKey', 'requireAdmin'],
  'admin+totp': ['requireApiKey', 'requireAdmin', 'requireTotp'],
};

function normalisePolicyEntry(entry) {
  if (typeof entry === 'string') {
    return { policy: entry, permission: null };
  }
  if (entry && typeof entry === 'object') {
    return {
      policy: entry.policy || entry.auth || 'public',
      permission: entry.permission || null,
    };
  }
  return { policy: 'public', permission: null };
}

function policyKey(method, routePath) {
  return `${method.toUpperCase()} ${routePath}`;
}

/**
 * Check whether the actual middleware chain satisfies the declared policy.
 * Returns null when satisfied, or a human-readable reason when not.
 */
function checkChain(actualMiddleware, declaredPolicy) {
  const required = POLICY_REQUIREMENTS[declaredPolicy];
  if (!required) {
    return `unknown policy "${declaredPolicy}"`;
  }
  const names = actualMiddleware.map((n) => String(n));
  const missing = required.filter((req) => !names.includes(req));
  if (missing.length > 0) {
    return `missing middleware: ${missing.join(', ')}`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describe('route auth policy', () => {
  let app;
  let routes;
  let policy;

  beforeAll(() => {
    // Build the app exactly as production does.
    // eslint-disable-next-line global-require
    const { createApp } = require('../../src/app');
    app = createApp();
    routes = collectRoutes(app);
    policy = loadPolicy();
  });

  test('policy file is non-empty', () => {
    expect(Object.keys(policy).length).toBeGreaterThan(0);
  });

  test('every registered route has a declared auth policy', () => {
    const missing = [];
    for (const route of routes) {
      const key = policyKey(route.method, route.path);
      if (!Object.prototype.hasOwnProperty.call(policy, key)) {
        missing.push(key);
      }
    }
    if (missing.length > 0) {
      throw new Error(
        `Routes missing from route-auth-policy.json:\n  ${missing.join('\n  ')}`
      );
    }
  });

  test('every route middleware chain satisfies its declared policy', () => {
    const violations = [];
    for (const route of routes) {
      const key = policyKey(route.method, route.path);
      const entry = policy[key];
      if (!entry) continue; // covered by previous test
      const { policy: declaredPolicy } = normalisePolicyEntry(entry);
      const reason = checkChain(route.middleware, declaredPolicy);
      if (reason) {
        violations.push(`${key} (declared ${declaredPolicy}): ${reason}`);
      }
    }
    if (violations.length > 0) {
      throw new Error(
        `Routes with weaker auth than declared:\n  ${violations.join('\n  ')}`
      );
    }
  });

  test('policy file does not reference routes that are not registered', () => {
    const registered = new Set(
      routes.map((r) => policyKey(r.method, r.path))
    );
    const stale = Object.keys(policy).filter((k) => !registered.has(k));
    if (stale.length > 0) {
      throw new Error(
        `Stale entries in route-auth-policy.json (route not registered):\n  ${stale.join('\n  ')}`
      );
    }
  });

  test('contract events endpoint has an explicit auth policy', () => {
    const key = 'GET /api/v1/contracts/:id/events';
    expect(Object.prototype.hasOwnProperty.call(policy, key)).toBe(true);
    const entry = policy[key];
    const { policy: declaredPolicy } = normalisePolicyEntry(entry);
    expect(POLICY_REQUIREMENTS[declaredPolicy]).toBeDefined();
  });
});