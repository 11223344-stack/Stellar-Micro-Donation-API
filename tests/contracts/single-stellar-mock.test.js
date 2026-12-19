'use strict';

/**
 * Guard: there is exactly one Stellar mock (#2206).
 *
 * The mock used to exist in three places (src/services/MockStellarService.js,
 * src/services/mocks/MockStellarService.js and the src/services/mock/ pieces).
 * The surviving design is a single MockStellarService that composes the
 * modular pieces under src/services/mock/. Method parity with
 * StellarServiceInterface and the real StellarService is checked in
 * ./stellarService.contract.test.js and ./stellar-service-contract.test.js;
 * this file stops a second mock from being reintroduced.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const SRC = path.join(ROOT, 'src');
const MOCK_MODULE = path.join(SRC, 'services', 'MockStellarService.js');
const MOCK_PIECES_DIR = path.join(SRC, 'services', 'mock');

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

describe('single MockStellarService (#2206)', () => {
  const srcFiles = walk(SRC);

  test('exactly one MockStellarService module exists under src/', () => {
    const mocks = srcFiles.filter((f) => /mockstellarservice\.js$/i.test(path.basename(f)));
    expect(mocks).toEqual([MOCK_MODULE]);
  });

  test('the retired src/services/mocks/ directory is gone', () => {
    expect(fs.existsSync(path.join(SRC, 'services', 'mocks'))).toBe(false);
  });

  test('every piece in src/services/mock/ is composed by MockStellarService', () => {
    const source = fs.readFileSync(MOCK_MODULE, 'utf8');
    const pieces = fs.readdirSync(MOCK_PIECES_DIR).filter((f) => f.endsWith('.js'));
    expect(pieces.length).toBeGreaterThan(0);
    for (const piece of pieces) {
      const name = piece.replace(/\.js$/, '');
      expect(source).toContain(`require('./mock/${name}')`);
    }
  });

  test('every import of a MockStellarService resolves to the surviving module', () => {
    const files = [...srcFiles, ...walk(path.join(ROOT, 'tests'))];
    const requireRe = /(?:require|jest\.mock)\(\s*['"]([^'"]*MockStellarService)['"]/g;
    const offenders = [];
    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8');
      let match;
      while ((match = requireRe.exec(text)) !== null) {
        const spec = match[1];
        if (!spec.startsWith('.')) continue;
        const resolved = path.resolve(path.dirname(file), spec);
        if (resolved.replace(/\.js$/, '') !== MOCK_MODULE.replace(/\.js$/, '')) {
          offenders.push(`${path.relative(ROOT, file)} -> ${spec}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
