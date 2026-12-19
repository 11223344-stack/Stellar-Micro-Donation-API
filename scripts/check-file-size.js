#!/usr/bin/env node
'use strict';

/**
 * check-file-size.js (#2201)
 *
 * Enforces the file-size budget in docs/file-size-budget.md: no JavaScript file
 * under src/ may exceed MAX_LINES lines, except files recorded in
 * scripts/file-size-baseline.json. A baselined file may not grow past its
 * recorded size, and the baseline itself can only shrink:
 *
 *   - a new file over the limit fails the check (split it instead);
 *   - a baselined file that grew past its entry fails the check;
 *   - a baselined file that shrank, or dropped under the limit, passes and
 *     prints a hint to run --update so the lower size is locked in.
 *
 * Lines are physical lines as counted by `wc -l`.
 *
 * Usage:
 *   node scripts/check-file-size.js            check against the baseline
 *   node scripts/check-file-size.js --update   lower entries to current sizes and drop
 *                                              files now within the limit (never raises
 *                                              or adds an entry once a baseline exists)
 *   node scripts/check-file-size.js --list     print every file over the limit
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC_DIR = path.join(ROOT, 'src');
const BASELINE_PATH = path.join(__dirname, 'file-size-baseline.json');
const MAX_LINES = 600;

/**
 * Physical line count, matching `wc -l` for files that end with a newline.
 * @param {string} source
 * @returns {number}
 */
function countLines(source) {
  if (source.length === 0) return 0;
  const newlines = source.split('\n').length - 1;
  return source.endsWith('\n') ? newlines : newlines + 1;
}

/**
 * @param {string} dir
 * @param {string[]} [files]
 * @returns {string[]} Absolute paths of .js files under dir
 */
function collectJsFiles(dir, files = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectJsFiles(full, files);
    else if (entry.isFile() && entry.name.endsWith('.js')) files.push(full);
  }
  return files;
}

/**
 * Line counts for every .js file under src/, keyed by repo-relative POSIX path.
 * @param {string} [dir=SRC_DIR]
 * @returns {Record<string, number>}
 */
function measure(dir = SRC_DIR) {
  const sizes = {};
  for (const file of collectJsFiles(dir)) {
    const rel = path.relative(ROOT, file).split(path.sep).join('/');
    sizes[rel] = countLines(fs.readFileSync(file, 'utf8'));
  }
  return sizes;
}

/** @returns {Record<string, number>|null} */
function readBaseline(baselinePath = BASELINE_PATH) {
  if (!fs.existsSync(baselinePath)) return null;
  return JSON.parse(fs.readFileSync(baselinePath, 'utf8')).files || {};
}

/**
 * Compare current sizes against the baseline.
 * @param {Record<string, number>} sizes
 * @param {Record<string, number>} baseline
 * @param {number} [maxLines=MAX_LINES]
 * @returns {{ violations: string[], shrunk: string[] }}
 */
function evaluate(sizes, baseline, maxLines = MAX_LINES) {
  const violations = [];
  const shrunk = [];

  for (const [file, lines] of Object.entries(sizes)) {
    if (lines <= maxLines) continue;
    const allowed = baseline[file];
    if (allowed === undefined) {
      violations.push(`${file}: ${lines} lines (limit ${maxLines}, not in baseline). Split it into focused modules.`);
    } else if (lines > allowed) {
      violations.push(`${file}: ${lines} lines, grew past its baseline of ${allowed}. Move code out instead of adding to it.`);
    } else if (lines < allowed) {
      shrunk.push(`${file}: ${allowed} -> ${lines}`);
    }
  }

  for (const [file, allowed] of Object.entries(baseline)) {
    const lines = sizes[file];
    if (lines === undefined) shrunk.push(`${file}: removed`);
    else if (lines <= maxLines) shrunk.push(`${file}: ${allowed} -> ${lines} (now within the limit)`);
  }

  return { violations, shrunk };
}

/**
 * Baseline after --update: existing entries can only go down or disappear.
 * With no previous baseline, every file over the limit is recorded.
 * @param {Record<string, number>} sizes
 * @param {Record<string, number>|null} previous
 * @param {number} [maxLines=MAX_LINES]
 * @returns {Record<string, number>}
 */
function nextBaseline(sizes, previous, maxLines = MAX_LINES) {
  const next = {};
  const candidates = previous === null ? Object.keys(sizes) : Object.keys(previous);
  for (const file of candidates.sort()) {
    const lines = sizes[file];
    if (lines === undefined || lines <= maxLines) continue;
    next[file] = previous === null ? lines : Math.min(lines, previous[file]);
  }
  return next;
}

function writeBaseline(files, baselinePath = BASELINE_PATH) {
  const body = {
    description: `Files under src/ allowed to exceed ${MAX_LINES} lines, with their maximum size. `
      + 'Entries may only shrink; see docs/file-size-budget.md (#2201).',
    maxLines: MAX_LINES,
    files,
  };
  fs.writeFileSync(baselinePath, `${JSON.stringify(body, null, 2)}\n`);
}

function main(argv = process.argv.slice(2)) {
  const sizes = measure();
  const previous = readBaseline();

  if (argv.includes('--list')) {
    Object.entries(sizes)
      .filter(([, n]) => n > MAX_LINES)
      .sort((a, b) => b[1] - a[1])
      .forEach(([file, n]) => console.log(`${String(n).padStart(5)}  ${file}`));
  }

  if (argv.includes('--update')) {
    const next = nextBaseline(sizes, previous);
    writeBaseline(next);
    console.log(`Recorded ${Object.keys(next).length} file(s) over ${MAX_LINES} lines in ${path.relative(ROOT, BASELINE_PATH)}.`);
    return 0;
  }

  const { violations, shrunk } = evaluate(sizes, previous || {});
  const over = Object.values(sizes).filter(n => n > MAX_LINES).length;
  console.log(`Files under src/ over ${MAX_LINES} lines: ${over} (baseline ${Object.keys(previous || {}).length}).`);

  if (shrunk.length) {
    console.log('\nBaselined files that shrank — run `npm run check:file-size -- --update` to lock in:');
    shrunk.forEach(s => console.log(`  ${s}`));
  }
  if (violations.length) {
    console.error('\nFile-size budget exceeded (docs/file-size-budget.md):');
    violations.forEach(v => console.error(`  ${v}`));
    return 1;
  }
  return 0;
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = { MAX_LINES, BASELINE_PATH, countLines, measure, readBaseline, evaluate, nextBaseline };
