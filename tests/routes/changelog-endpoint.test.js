'use strict';

/**
 * Changelog endpoint (#2212)
 *
 * The route serves the JSON generated from CHANGELOG.md, falls back to parsing
 * CHANGELOG.md in a checkout, and answers 503 CHANGELOG_UNAVAILABLE (not 500)
 * when neither is available.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const request = require('supertest');

const { parseChangelogMarkdown } = require('../../src/utils/changelogParser');

const SAMPLE = {
  schemaVersion: '1.0.0',
  changes: [
    {
      version: '1.1.0', type: 'deprecated', description: 'Old endpoint',
      affectedEndpoints: [{ method: 'GET', path: '/v1/old' }],
      timestamp: '2026-02-01T00:00:00.000Z', isBreaking: false, sunsetDate: '2027-01-01',
    },
    {
      version: '1.0.0', type: 'added', description: 'New thing',
      affectedEndpoints: [], timestamp: '2026-01-01T00:00:00.000Z', isBreaking: false,
    },
  ],
};

function buildApp() {
  const router = require('../../src/routes/changelog');
  router._resetCache();
  const app = express();
  app.use('/changelog', router);
  return app;
}

describe('changelog route', () => {
  const originalEnv = process.env.CHANGELOG_JSON_PATH;
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'changelog-'));
  });

  afterEach(() => {
    if (originalEnv === undefined) delete process.env.CHANGELOG_JSON_PATH;
    else process.env.CHANGELOG_JSON_PATH = originalEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  test('defaults to src/generated/changelog.json', () => {
    delete process.env.CHANGELOG_JSON_PATH;
    const { resolveChangelogJsonPath } = require('../../src/routes/changelog');
    expect(resolveChangelogJsonPath()).toBe(
      path.resolve(__dirname, '..', '..', 'src', 'generated', 'changelog.json')
    );
  });

  test('serves the generated JSON file', async () => {
    const file = path.join(tmpDir, 'changelog.json');
    fs.writeFileSync(file, JSON.stringify(SAMPLE));
    process.env.CHANGELOG_JSON_PATH = file;

    const app = buildApp();
    const res = await request(app).get('/changelog').expect(200);
    expect(res.body.success).toBe(true);
    expect(res.body.count).toBe(2);
    expect(res.body.data[0].version).toBe('1.1.0');

    const deps = await request(app).get('/changelog/deprecations').expect(200);
    expect(deps.body.count).toBe(1);
  });

  test('returns 503 CHANGELOG_UNAVAILABLE when nothing can be loaded', async () => {
    process.env.CHANGELOG_JSON_PATH = path.join(tmpDir, 'missing.json');
    const realReadFile = fs.promises.readFile;
    jest.spyOn(fs.promises, 'readFile').mockImplementation((p, ...rest) => {
      if (String(p).endsWith('CHANGELOG.md')) {
        const err = new Error('ENOENT');
        err.code = 'ENOENT';
        return Promise.reject(err);
      }
      return realReadFile.call(fs.promises, p, ...rest);
    });

    const res = await request(buildApp()).get('/changelog').expect(503);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('CHANGELOG_UNAVAILABLE');
    expect(res.body.error.message).toMatch(/changelog:json/);
  });

  test('returns 503 for a malformed JSON file', async () => {
    const file = path.join(tmpDir, 'changelog.json');
    fs.writeFileSync(file, '{not json');
    process.env.CHANGELOG_JSON_PATH = file;

    const res = await request(buildApp()).get('/changelog').expect(503);
    expect(res.body.error.code).toBe('CHANGELOG_UNAVAILABLE');
  });

  test('falls back to CHANGELOG.md when the JSON file is missing', async () => {
    process.env.CHANGELOG_JSON_PATH = path.join(tmpDir, 'missing.json');
    const res = await request(buildApp()).get('/changelog').expect(200);
    expect(res.body.success).toBe(true);
    expect(Array.isArray(res.body.data)).toBe(true);
  });

  test('reads the file once and caches it', async () => {
    const file = path.join(tmpDir, 'changelog.json');
    fs.writeFileSync(file, JSON.stringify(SAMPLE));
    process.env.CHANGELOG_JSON_PATH = file;
    const spy = jest.spyOn(fs.promises, 'readFile');

    const app = buildApp();
    await request(app).get('/changelog').expect(200);
    await request(app).get('/changelog').expect(200);
    await request(app).get('/changelog/deprecations').expect(200);

    expect(spy.mock.calls.filter(([p]) => p === file)).toHaveLength(1);
  });
});

describe('parseChangelogMarkdown', () => {
  test('turns Keep a Changelog sections into entries', () => {
    const md = [
      '# Changelog',
      '',
      '## [Unreleased]',
      '',
      '## [1.2.0] - 2026-03-01',
      '',
      '### Added',
      '- New `POST /donations/batch` endpoint',
      '  - with a sub bullet',
      '',
      '### Deprecated',
      '- `GET /v1/stats` is deprecated. Sunset: 2027-01-01',
      '',
      '### Performance',
      '- Faster lookups',
    ].join('\n');

    const { schemaVersion, changes } = parseChangelogMarkdown(md);
    expect(schemaVersion).toBe('1.0.0');
    expect(changes).toHaveLength(3);

    expect(changes[0]).toMatchObject({
      version: '1.2.0',
      type: 'added',
      timestamp: '2026-03-01T00:00:00.000Z',
      affectedEndpoints: [{ method: 'POST', path: '/donations/batch' }],
    });
    expect(changes[0].description).toContain('with a sub bullet');
    expect(changes[1]).toMatchObject({ type: 'deprecated', sunsetDate: '2027-01-01' });
    expect(changes[2].type).toBe('changed');
  });
});
