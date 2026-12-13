'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

test('source audit catches PKCS#8 and PGP private-key headers in Git history', t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-audit-'));
  t.after(() => {
    if (path.dirname(repo) === os.tmpdir() && path.basename(repo).startsWith('relay-audit-')) {
      fs.rmSync(repo, {recursive: true, force: true});
    }
  });
  fs.mkdirSync(path.join(repo, 'scripts'), {recursive: true});
  fs.copyFileSync(path.join(__dirname, '../scripts/audit-source.cjs'), path.join(repo, 'scripts/audit-source.cjs'));
  const labels = ['PRIVATE KEY', 'ENCRYPTED PRIVATE KEY', 'PGP PRIVATE KEY BLOCK'];
  labels.forEach((label, index) => {
    const header = ['-----BEGIN', label + '-----'].join(' ');
    fs.writeFileSync(path.join(repo, 'key-' + index + '.pem'), header + '\nfake fixture\n');
  });
  execFileSync('git', ['init', '-q'], {cwd: repo});
  execFileSync('git', ['add', '--all'], {cwd: repo});
  execFileSync('git', ['-c', 'user.name=Audit Fixture', '-c', 'user.email=audit@example.invalid',
    'commit', '-q', '-m', 'fixture'], {cwd: repo});
  const result = spawnSync(process.execPath, [path.join(repo, 'scripts/audit-source.cjs')],
    {cwd: repo, encoding: 'utf8'});
  assert.equal(result.status, 1, result.stderr);
  labels.forEach((_, index) => {
    assert.ok(result.stderr.includes('history/key-' + index + '.pem: credential pattern'), result.stderr);
  });
});

test('source audit scans staged blobs even if the worktree copy was cleaned', t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-audit-'));
  t.after(() => {
    if (path.dirname(repo) === os.tmpdir() && path.basename(repo).startsWith('relay-audit-')) {
      fs.rmSync(repo, {recursive: true, force: true});
    }
  });
  fs.mkdirSync(path.join(repo, 'scripts'), {recursive: true});
  fs.copyFileSync(path.join(__dirname, '../scripts/audit-source.cjs'), path.join(repo, 'scripts/audit-source.cjs'));
  const key = path.join(repo, 'key.pem');
  const header = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
  fs.writeFileSync(key, header + '\nfake staged fixture\n');
  execFileSync('git', ['init', '-q'], {cwd: repo});
  execFileSync('git', ['add', '--all'], {cwd: repo});
  fs.writeFileSync(key, 'cleaned working tree copy\n');
  const result = spawnSync(process.execPath, [path.join(repo, 'scripts/audit-source.cjs')],
    {cwd: repo, encoding: 'utf8'});
  assert.equal(result.status, 1, result.stderr);
  assert.ok(result.stderr.includes('index/key.pem: credential pattern'), result.stderr);
});
