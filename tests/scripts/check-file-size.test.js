'use strict';
/**
 * scripts/check-file-size.js (#2201): ratchet logic for the file-size budget.
 */

const { countLines, evaluate, nextBaseline, MAX_LINES } = require('../../scripts/check-file-size');

describe('check-file-size', () => {
  it('counts lines like wc -l, with or without a trailing newline', () => {
    expect(countLines('')).toBe(0);
    expect(countLines('a\nb\n')).toBe(2);
    expect(countLines('a\nb')).toBe(2);
  });

  it('uses a 600-line limit', () => {
    expect(MAX_LINES).toBe(600);
  });

  it('fails a new file over the limit that is not baselined', () => {
    const { violations } = evaluate({ 'src/big.js': 601 }, {});
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatch(/not in baseline/);
  });

  it('fails a baselined file that grew', () => {
    const { violations } = evaluate({ 'src/big.js': 900 }, { 'src/big.js': 800 });
    expect(violations[0]).toMatch(/grew past its baseline of 800/);
  });

  it('passes and reports baselined files that shrank or were removed', () => {
    const { violations, shrunk } = evaluate(
      { 'src/a.js': 700, 'src/b.js': 300 },
      { 'src/a.js': 800, 'src/b.js': 900, 'src/gone.js': 1000 },
    );
    expect(violations).toEqual([]);
    expect(shrunk).toEqual([
      'src/a.js: 800 -> 700',
      'src/b.js: 900 -> 300 (now within the limit)',
      'src/gone.js: removed',
    ]);
  });

  it('records every oversized file when no baseline exists', () => {
    expect(nextBaseline({ 'src/a.js': 700, 'src/b.js': 100 }, null)).toEqual({ 'src/a.js': 700 });
  });

  it('only ever shrinks an existing baseline', () => {
    const next = nextBaseline(
      { 'src/a.js': 900, 'src/b.js': 650, 'src/c.js': 500, 'src/new.js': 2000 },
      { 'src/a.js': 800, 'src/b.js': 700, 'src/c.js': 900 },
    );
    expect(next).toEqual({ 'src/a.js': 800, 'src/b.js': 650 });
  });
});
