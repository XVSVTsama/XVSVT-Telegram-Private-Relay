'use strict';
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const tokenPattern = /(?:^|[^\w])\d{7,12}:[A-Za-z0-9_-]{35}(?:$|[^\w])/;
const credentialPatterns = [
  /\bgithub_pat_[A-Za-z0-9_]{30,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/,
  /-----BEGIN (?:(?:OPENSSH|RSA|EC|DSA) PRIVATE KEY|PGP PRIVATE KEY BLOCK|(?:ENCRYPTED )?PRIVATE KEY)-----/,
  /\b(?:BOT_TOKEN|TELEGRAM_BOT_TOKEN)\s*=\s*[^\s#<][^\s#]*/i,
];
const errors = new Set();
const scan = (name, data) => {
  if ((/(^|\/)\.(?:env|dev\.vars)(?:$|\.)/.test(name) && !name.endsWith('.example')) ||
      /(^|\/)\.wrangler(?:\/|$)/.test(name) ||
      /(^|\/)(?:var|data|logs|node_modules|coverage)(?:\/|$)/.test(name) ||
      /\.(?:sqlite(?:-.+)?|db(?:-.+)?|log|pid)$/.test(name) ||
      /(^|\/)status\.json$/.test(name)) {
    errors.add(name + ': private/generated path');
    return;
  }
  const text = Buffer.isBuffer(data) ? data.toString('utf8') : data;
  if (text.includes('\0')) return;
  if (tokenPattern.test(text) || credentialPatterns.some(pattern => pattern.test(text))) errors.add(name + ': credential pattern');
};

const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {encoding: 'utf8'})
  .split('\0').filter(Boolean).sort();
for (const file of files) {
  try { scan(file, fs.readFileSync(file)); } catch { /* A staged deletion has no working-tree content. */ }
}

// Also scan exact stage-0/merge-stage blobs, even if working files changed later.
const index = execFileSync('git', ['ls-files', '--stage', '-z'], {encoding: 'utf8'});
for (const entry of index.split('\0')) {
  if (!entry) continue;
  const tab = entry.indexOf('\t');
  if (tab < 0) continue;
  const [mode, oid] = entry.slice(0, tab).split(' ');
  const name = entry.slice(tab + 1);
  if (mode === '160000') continue; // A submodule entry is a commit, not a blob.
  try {
    const data = execFileSync('git', ['cat-file', 'blob', oid], {maxBuffer: 16 * 1024 * 1024});
    scan('index/' + name, data);
  } catch {
    errors.add('index/' + name + ': blob unavailable or exceeds the 16 MiB audit limit');
  }
}

// Scan every blob reachable from every local ref as well as the working tree.
const revisions = execFileSync('git', ['rev-list', '--objects', '--all'], {encoding: 'utf8'});
const blobs = new Set();
for (const line of revisions.split('\n')) {
  if (!line) continue;
  const split = line.indexOf(' ');
  if (split < 0) continue;
  const oid = line.slice(0, split), name = line.slice(split + 1);
  if (blobs.has(oid)) continue;
  blobs.add(oid);
  let kind;
  try { kind = execFileSync('git', ['cat-file', '-t', oid], {encoding: 'utf8'}).trim(); } catch { continue; }
  if (kind !== 'blob') continue;
  try {
    const data = execFileSync('git', ['cat-file', 'blob', oid], {maxBuffer: 16 * 1024 * 1024});
    scan('history/' + name, data);
  } catch {
    errors.add('history/' + name + ': blob exceeds the 16 MiB audit limit');
  }
}
if (errors.size) {
  console.error('Source audit failed:');
  for (const error of [...errors].sort()) console.error(' - ' + error);
  process.exitCode = 1;
} else {
  console.log('Source audit passed for ' + files.length + ' working-tree paths, index blobs, and ' + blobs.size + ' Git objects.');
}
