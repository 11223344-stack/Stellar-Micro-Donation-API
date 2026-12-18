'use strict';

const fs = require('fs');
const path = require('path');

const packageJson = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
const lint = packageJson.scripts?.lint || '';
const match = lint.match(/--max-warnings=(\d+)/);
const budget = match ? Number(match[1]) : null;
const ceiling = 440;

if (budget === null || budget > ceiling) {
  console.error(`Lint warning budget must be a numeric value at or below ${ceiling}.`);
  process.exitCode = 1;
}
