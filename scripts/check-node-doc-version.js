'use strict';

const fs = require('fs');
const path = require('path');

const docsRoot = path.join(__dirname, '..', 'docs');
const staleNodeVersion = /\bNode(?:\.js)?\s*(?:v)?(?:18|20|22)(?:\.x|\s|\+|\b)/i;
const failures = [];

function visit(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) visit(file);
    else if (entry.isFile() && entry.name.endsWith('.md') && entry.name.toLowerCase() !== 'changelog.md') {
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
      lines.forEach((line, index) => {
        if (staleNodeVersion.test(line)) failures.push(`${path.relative(docsRoot, file)}:${index + 1}: ${line.trim()}`);
      });
    }
  }
}

visit(docsRoot);
if (failures.length) {
  console.error(`Documentation must use the Node version in .nvmrc (currently 24):\n${failures.join('\n')}`);
  process.exitCode = 1;
}
