'use strict';

/**
 * Changelog Parser
 *
 * RESPONSIBILITY: Convert the human-readable CHANGELOG.md (Keep a Changelog
 *   format) into the machine-readable structure served by GET /changelog.
 * OWNER: Platform Team
 * DEPENDENCIES: none (pure function, safe to use from build scripts)
 *
 * Used by scripts/generate-changelog.js at build time to produce the generated
 * JSON file, and by src/routes/changelog.js as a local-development fallback
 * when the generated file is missing but CHANGELOG.md is present (#2212).
 */

const SCHEMA_VERSION = '1.0.0';

/** Keep a Changelog section heading → Change_Type enum. */
const HEADING_TO_CHANGE_TYPE = {
  added: 'added',
  changed: 'changed',
  deprecated: 'deprecated',
  removed: 'removed',
  fixed: 'fixed',
  security: 'security',
  performance: 'changed',
  documentation: 'changed',
  tests: 'changed',
  chores: 'changed',
  ci: 'changed',
  build: 'changed',
  style: 'changed',
  reverted: 'changed',
};

// eslint-disable-next-line security/detect-unsafe-regex
const VERSION_RE = /^##\s+\[([^\]]+)\](?:\s*-\s*(\d{4}-\d{2}-\d{2}))?/;
const TYPE_RE = /^###\s+(.+?)\s*$/;
const BULLET_RE = /^[-*]\s+(.*)$/;
const ENDPOINT_RE = /\b(GET|POST|PUT|PATCH|DELETE)\s+(\/[^\s`,)]*)/g;

function extractEndpoints(text) {
  const endpoints = [];
  let match;
  ENDPOINT_RE.lastIndex = 0;
  while ((match = ENDPOINT_RE.exec(text)) !== null) {
    endpoints.push({ method: match[1], path: match[2] });
  }
  return endpoints;
}

function resolveChangeType(heading) {
  const key = heading
    .replace(/[^a-zA-Z ]/g, '')
    .trim()
    .toLowerCase();
  if (key.includes('breaking')) return 'changed';
  // eslint-disable-next-line security/detect-object-injection
  return HEADING_TO_CHANGE_TYPE[key] || 'changed';
}

/**
 * Parse CHANGELOG.md content into { schemaVersion, changes: Change_Entry[] }.
 *
 * Only top-level bullets become entries; indented sub-bullets are appended to
 * the description of their parent entry.
 *
 * @param {string} markdown
 * @returns {{ schemaVersion: string, changes: object[] }}
 */
function parseChangelogMarkdown(markdown) {
  const changes = [];
  let version = null;
  let timestamp = null;
  let type = null;
  let current = null;

  const lines = String(markdown || '').split(/\r?\n/);
  for (const line of lines) {
    const versionMatch = line.match(VERSION_RE);
    if (versionMatch) {
      version = versionMatch[1];
      timestamp = versionMatch[2] ? new Date(`${versionMatch[2]}T00:00:00Z`).toISOString() : null;
      type = null;
      current = null;
      continue;
    }
    if (!version) continue;

    const typeMatch = line.match(TYPE_RE);
    if (typeMatch) {
      type = resolveChangeType(typeMatch[1]);
      current = null;
      continue;
    }
    if (!type) continue;

    const bulletMatch = line.match(BULLET_RE);
    if (bulletMatch) {
      const description = bulletMatch[1].trim();
      const sunset = description.match(/Sunset\s*:\s*(\S+)/i);
      const removal = description.match(/Removal\s*:\s*(\S+)/i);
      current = {
        version,
        type,
        description,
        affectedEndpoints: extractEndpoints(description),
        timestamp,
        isBreaking: /\bBREAKING\b/.test(description),
        ...(sunset && { sunsetDate: sunset[1] }),
        ...(removal && { removalVersion: removal[1] }),
      };
      changes.push(current);
      continue;
    }

    // Indented continuation / sub-bullet: fold into the parent entry.
    if (current && /^\s+\S/.test(line)) {
      const text = line.trim().replace(/^[-*]\s+/, '');
      current.description += `\n${text}`;
      for (const ep of extractEndpoints(text)) current.affectedEndpoints.push(ep);
    }
  }

  return { schemaVersion: SCHEMA_VERSION, changes };
}

module.exports = { parseChangelogMarkdown, SCHEMA_VERSION };
