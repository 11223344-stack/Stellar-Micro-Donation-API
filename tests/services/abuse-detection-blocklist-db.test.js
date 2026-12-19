'use strict';

/**
 * Abuse-detection blocklist persistence
 *
 * #2210: the legacy JSON blocklist path resolves inside the repository.
 * #2211: blocks live in the shared `blocked_ips` table, so a block created on
 *        one instance applies on another within the cache TTL.
 *
 * The database is replaced by an in-memory fake that both service instances
 * share, standing in for two app replicas pointed at the same database.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const mockRows = new Map();

jest.mock('../../src/utils/database', () => ({
  query: jest.fn(async (sql, params = []) => {
    if (/FROM blocked_ips/i.test(sql)) {
      const [now] = params;
      return [...mockRows.values()].filter(r => r.expires_at > now).map(r => ({ ...r }));
    }
    return [];
  }),
  run: jest.fn(async (sql, params = []) => {
    if (/INSERT (OR IGNORE )?INTO blocked_ips/i.test(sql)) {
      const [id, ip, reason, created_at, expires_at, created_by] = params;
      if (mockRows.has(id)) {
        if (/OR IGNORE/i.test(sql)) return { changes: 0 };
        throw new Error('UNIQUE constraint failed: blocked_ips.id');
      }
      mockRows.set(id, { id, ip, reason, created_at, expires_at, created_by });
      return { changes: 1 };
    }
    if (/DELETE FROM blocked_ips WHERE ip = \?/i.test(sql)) {
      let changes = 0;
      for (const [id, row] of mockRows) {
        if (row.ip === params[0]) { mockRows.delete(id); changes += 1; }
      }
      return { changes };
    }
    return { changes: 0 };
  }),
  get: jest.fn(async () => ({ n: 0 })),
}));

const {
  AbuseDetectionService,
  resolveLegacyBlocklistPath,
  DEFAULT_LEGACY_BLOCKLIST_PATH,
} = require('../../src/services/AbuseDetectionService');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

function makeInstance(extra = {}) {
  return new AbuseDetectionService({ persist: true, cacheTtlMs: 50, legacyPaths: [], ...extra });
}

describe('legacy blocklist path (#2210)', () => {
  const original = process.env.ABUSE_DB_PATH;
  afterEach(() => {
    if (original === undefined) delete process.env.ABUSE_DB_PATH;
    else process.env.ABUSE_DB_PATH = original;
  });

  test('defaults to data/blockedIps.json inside the repository', () => {
    delete process.env.ABUSE_DB_PATH;
    expect(DEFAULT_LEGACY_BLOCKLIST_PATH).toBe(path.join(REPO_ROOT, 'data', 'blockedIps.json'));
    expect(resolveLegacyBlocklistPath()).toBe(path.join(REPO_ROOT, 'data', 'blockedIps.json'));
    expect(resolveLegacyBlocklistPath().startsWith(REPO_ROOT + path.sep)).toBe(true);
  });

  test('honours ABUSE_DB_PATH', () => {
    process.env.ABUSE_DB_PATH = '/var/lib/app/blocked.json';
    expect(resolveLegacyBlocklistPath()).toBe(path.resolve('/var/lib/app/blocked.json'));
  });
});

describe('shared blocked_ips table (#2211)', () => {
  beforeEach(() => mockRows.clear());

  test('a block created on one instance applies on another within the cache TTL', async () => {
    const a = makeInstance();
    const b = makeInstance();
    await b.refreshBlocklist({ force: true });
    expect(await b.isBlockedFresh('203.0.113.7')).toBe(false);

    a.autoBlock('203.0.113.7', 'test');
    await a.flushWrites();
    expect(mockRows.size).toBe(1);

    await new Promise(resolve => setTimeout(resolve, 60)); // > cacheTtlMs
    expect(await b.isBlockedFresh('203.0.113.7')).toBe(true);
  });

  test('an unblock on one instance clears the block everywhere', async () => {
    const a = makeInstance();
    const b = makeInstance();
    a.autoBlock('198.51.100.4', 'test');
    await a.flushWrites();
    await b.refreshBlocklist({ force: true });
    expect(b.isBlocked('198.51.100.4')).toBe(true);

    expect(await b.removeBlock('198.51.100.4')).toBe(true);
    expect(mockRows.size).toBe(0);

    await a.refreshBlocklist({ force: true });
    expect(a.isBlocked('198.51.100.4')).toBe(false);
  });

  test('removeBlock reports a block that only exists in the database', async () => {
    const a = makeInstance();
    const b = makeInstance();
    a.autoBlock('192.0.2.9', 'test');
    await a.flushWrites();
    expect(await b.removeBlock('192.0.2.9')).toBe(true);
    expect(await b.removeBlock('192.0.2.9')).toBe(false);
  });

  test('expired rows are not loaded', async () => {
    mockRows.set('old', {
      id: 'old', ip: '192.0.2.1', reason: 'x', created_at: 1, expires_at: Date.now() - 1000, created_by: 'auto',
    });
    const a = makeInstance();
    await a.refreshBlocklist({ force: true });
    expect(a.isBlocked('192.0.2.1')).toBe(false);
  });

  test('imports a legacy JSON file once and renames it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blocklist-'));
    const file = path.join(dir, 'blockedIps.json');
    const now = Date.now();
    fs.writeFileSync(file, JSON.stringify([
      { id: 'l1', ip: '192.0.2.50', reason: 'legacy', blockedAt: now - 1000, expiresAt: now + 60000 },
      { id: 'l2', ip: '192.0.2.51', reason: 'expired', blockedAt: now - 9000, expiresAt: now - 1000 },
    ]));

    const a = makeInstance({ legacyPaths: [file] });
    await a.refreshBlocklist({ force: true });

    expect(a.isBlocked('192.0.2.50')).toBe(true);
    expect(a.isBlocked('192.0.2.51')).toBe(false);
    expect(mockRows.get('l1').created_by).toBe('legacy-import');
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(`${file}.migrated`)).toBe(true);

    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('the service no longer writes a JSON file', () => {
    const source = fs.readFileSync(
      path.join(REPO_ROOT, 'src', 'services', 'AbuseDetectionService.js'),
      'utf8'
    );
    expect(source).not.toMatch(/writeFileSync|readFileSync/);
  });
});
