/**
 * Changelog REST Endpoints
 * Feature: machine-readable-api-changelog
 *
 * Exposes the machine-readable changelog (generated from CHANGELOG.md) via HTTP.
 * Enabled only when ENABLE_CHANGELOG_ENDPOINT=true.
 *
 * GET /changelog
 *   Returns all Change_Entry records, sorted newest first.
 *   Query params:
 *     ?since={version}   — only entries after this version
 *     ?type={type}       — filter by Change_Type
 *     ?endpoint={path}   — filter by affected endpoint path
 *
 * GET /deprecations
 *   Returns Change_Entry records with type === "deprecated",
 *   sorted by sunsetDate ascending (soonest sunset first).
 */
'use strict';

const { clientErrorMessage } = require('../utils/clientErrorMessage');
const express = require('express');
const fs = require('fs');
const path = require('path');
const log = require('../utils/log');
const { readEnv } = require('../config/env');
const { parseChangelogMarkdown } = require('../utils/changelogParser');

const router = express.Router();

/**
 * Generated at build time by `npm run changelog:json`
 * (scripts/generate-changelog.js --json). It lives under src/ so the Docker
 * image, which only copies src/, contains it. Override with CHANGELOG_JSON_PATH.
 */
const DEFAULT_CHANGELOG_JSON_PATH = path.join(__dirname, '../generated/changelog.json');

/** Local-development fallback: parse the Markdown changelog directly. */
const CHANGELOG_MD_PATH = path.join(__dirname, '../../CHANGELOG.md');

const VALID_CHANGE_TYPES = new Set([
  'added', 'changed', 'deprecated', 'removed', 'fixed', 'security',
]);

function resolveChangelogJsonPath() {
  const configured = readEnv('CHANGELOG_JSON_PATH');
  return configured ? path.resolve(configured) : DEFAULT_CHANGELOG_JSON_PATH;
}

function unavailableError(message) {
  const err = new Error(message);
  err.statusCode = 503;
  err.code = 'CHANGELOG_UNAVAILABLE';
  return err;
}

async function readIfExists(filePath) {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    return await fs.promises.readFile(filePath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Read and parse the changelog asynchronously. Prefers the generated JSON
 * file; falls back to parsing CHANGELOG.md when running from a checkout.
 * Rejects with a 503 CHANGELOG_UNAVAILABLE error when neither exists or the
 * JSON is malformed.
 */
async function readChangelog() {
  const jsonPath = resolveChangelogJsonPath();
  const json = await readIfExists(jsonPath);
  if (json !== null) {
    try {
      return JSON.parse(json);
    } catch (err) {
      log.error('CHANGELOG', 'Generated changelog is not valid JSON', { path: jsonPath, error: err.message });
      throw unavailableError('The changelog file is malformed. Regenerate it with `npm run changelog:json`.');
    }
  }

  const markdown = await readIfExists(CHANGELOG_MD_PATH);
  if (markdown !== null) {
    return parseChangelogMarkdown(markdown);
  }

  log.warn('CHANGELOG', 'No changelog available', { path: jsonPath });
  throw unavailableError(
    'The changelog has not been generated for this deployment. Run `npm run changelog:json` at build time.'
  );
}

let changelogPromise = null;

/**
 * Load the changelog once and cache it for the life of the process. A failed
 * load is not cached, so a file generated after startup is picked up on the
 * next request.
 */
function loadChangelog() {
  if (!changelogPromise) {
    changelogPromise = readChangelog().catch((err) => {
      changelogPromise = null;
      throw err;
    });
  }
  return changelogPromise;
}

function sendLoadError(res, err) {
  const status = err.statusCode || 500;
  return res.status(status).json({
    success: false,
    error: {
      code: err.code || 'CHANGELOG_ERROR',
      // 503s carry a deliberate, path-free explanation for operators.
      message: err.code === 'CHANGELOG_UNAVAILABLE'
        ? err.message
        : clientErrorMessage('CHANGELOG', err, status),
    },
  });
}

/**
 * Simple semver-like version comparison: returns true if `a` > `b`.
 * Falls back to string lexicographic order for non-semver values.
 */
function isVersionAfter(candidate, since) {
  if (candidate === 'Unreleased') return true;
  if (since === 'Unreleased') return false;
  const parse = (v) => v.replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0);
  const a = parse(candidate);
  const b = parse(since);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] || 0) - (b[i] || 0);
    if (diff !== 0) return diff > 0;
  }
  return false;
}

// ── GET /changelog ────────────────────────────────────────────────────────────

router.get('/', async (req, res) => {
  let changelog;
  try {
    changelog = await loadChangelog();
  } catch (err) {
    return sendLoadError(res, err);
  }

  let changes = [...(changelog.changes || [])];

  // Filter: ?since=version
  if (req.query.since) {
    changes = changes.filter(c => isVersionAfter(c.version, req.query.since));
  }

  // Filter: ?type=added|fixed|…
  if (req.query.type) {
    if (!VALID_CHANGE_TYPES.has(req.query.type)) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_CHANGE_TYPE',
          message: `Invalid type "${req.query.type}". Must be one of: ${[...VALID_CHANGE_TYPES].join(', ')}`,
        },
      });
    }
    changes = changes.filter(c => c.type === req.query.type);
  }

  // Filter: ?endpoint=/path
  if (req.query.endpoint) {
    const search = req.query.endpoint.toLowerCase();
    changes = changes.filter(c =>
      Array.isArray(c.affectedEndpoints) &&
      c.affectedEndpoints.some(ep => ep.path && ep.path.toLowerCase().includes(search))
    );
  }

  // Sort: timestamp descending (newest first)
  changes.sort((a, b) => {
    const ta = a.timestamp ? new Date(a.timestamp).getTime() : 0;
    const tb = b.timestamp ? new Date(b.timestamp).getTime() : 0;
    return tb - ta;
  });

  return res.json({
    success: true,
    schemaVersion: changelog.schemaVersion,
    data: changes,
    count: changes.length,
  });
});

// ── GET /deprecations ─────────────────────────────────────────────────────────

router.get('/deprecations', async (req, res) => {
  let changelog;
  try {
    changelog = await loadChangelog();
  } catch (err) {
    return sendLoadError(res, err);
  }

  let deprecations = (changelog.changes || []).filter(c => c.type === 'deprecated');

  // Sort by sunsetDate ascending (soonest first); entries without sunsetDate go last
  deprecations.sort((a, b) => {
    if (!a.sunsetDate && !b.sunsetDate) return 0;
    if (!a.sunsetDate) return 1;
    if (!b.sunsetDate) return -1;
    return new Date(a.sunsetDate) - new Date(b.sunsetDate);
  });

  return res.json({
    success: true,
    schemaVersion: changelog.schemaVersion,
    data: deprecations,
    count: deprecations.length,
  });
});

module.exports = router;
module.exports.loadChangelog = loadChangelog;
module.exports.resolveChangelogJsonPath = resolveChangelogJsonPath;
module.exports._resetCache = () => { changelogPromise = null; };
