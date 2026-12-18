'use strict';

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', 'src');
const problems = [];

function filesUnder(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    return entry.isDirectory() ? filesUnder(file) : (entry.name.endsWith('.js') ? [file] : []);
  });
}

function hasCaseMismatch(target) {
  const relative = path.relative(root, target);
  let current = root;
  for (const segment of relative.split(path.sep)) {
    if (!fs.existsSync(current) || !fs.statSync(current).isDirectory()) return false;
    const actual = fs.readdirSync(current).find((name) => name.toLowerCase() === segment.toLowerCase());
    if (!actual) return false;
    if (actual !== segment) return true;
    current = path.join(current, segment);
  }
  return false;
}

for (const file of filesUnder(root)) {
  const source = fs.readFileSync(file, 'utf8');
  for (const match of source.matchAll(/require\(['"](\.[^'"]+)['"]\)/g)) {
    const target = path.resolve(path.dirname(file), match[1]);
    const candidates = [target, `${target}.js`, `${target}.json`, `${target}.node`, path.join(target, 'index.js')];
    if (candidates.some((candidate) => fs.existsSync(candidate))) continue;
    if (candidates.some(hasCaseMismatch)) {
      problems.push(`${path.relative(root, file)}: import path case mismatch: ${match[1]}`);
    }
  }
}

if (problems.length) {
  console.error(problems.join('\n'));
  process.exitCode = 1;
}
