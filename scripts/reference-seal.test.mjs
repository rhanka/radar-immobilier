import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = join(SCRIPT_DIR, 'reference-seal.mjs');
const WORKTREE_TMP = join(resolve(SCRIPT_DIR, '..'), 'tmp');

function makeTempDir(t) {
  mkdirSync(WORKTREE_TMP, { recursive: true });
  const dir = mkdtempSync(join(WORKTREE_TMP, 'reference-seal-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeKey() {
  return randomBytes(32).toString('base64');
}

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  delete env.REFERENCE_C_KEY;
  delete env.OPS_LOG_KEY;
  return { ...env, ...extra };
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

test('seal and unseal round trip with --key-var', (t) => {
  const dir = makeTempDir(t);
  const key = makeKey();
  const plainPath = join(dir, 'sample.md');
  const sealedDir = join(dir, 'sealed');
  const unsealedDir = join(dir, 'unsealed');
  const content = Buffer.from('# Synthetic entry\n- field: ok\n', 'utf8');
  writeFileSync(plainPath, content);

  const sealOut = execFileSync(
    process.execPath,
    [SCRIPT_PATH, 'seal', plainPath, '--out', sealedDir, '--key-var', 'OPS_LOG_KEY'],
    { env: cleanEnv({ OPS_LOG_KEY: key }), encoding: 'utf8' },
  );
  const sealedPath = join(sealedDir, 'sample.md.sealed');
  assert.equal(existsSync(sealedPath), true);
  assert.equal(readFileSync(sealedPath).subarray(0, 5).toString('ascii'), 'REFC1');
  assert.match(sealOut, new RegExp(`^${sha256(content)}\\s+sample\\.md\\n$`));

  const unsealOut = execFileSync(
    process.execPath,
    [SCRIPT_PATH, 'unseal', sealedPath, '--out', unsealedDir, '--key-var', 'OPS_LOG_KEY'],
    { env: cleanEnv({ OPS_LOG_KEY: key }), encoding: 'utf8' },
  );
  const unsealedPath = join(unsealedDir, 'sample.md');
  assert.deepEqual(readFileSync(unsealedPath), content);
  assert.match(unsealOut, new RegExp(`^${sha256(content)}\\s+sample\\.md\\n$`));
  assert.equal(statSync(unsealedDir).mode & 0o777, 0o700);
  assert.equal(statSync(unsealedPath).mode & 0o777, 0o600);
});

test('default REFERENCE_C_KEY still works without --key-var', (t) => {
  const dir = makeTempDir(t);
  const key = makeKey();
  const plainPath = join(dir, 'default.txt');
  const sealedDir = join(dir, 'sealed');
  const unsealedDir = join(dir, 'unsealed');
  const content = Buffer.from('default-key round trip\n', 'utf8');
  writeFileSync(plainPath, content);

  execFileSync(
    process.execPath,
    [SCRIPT_PATH, 'seal', plainPath, '--out', sealedDir],
    { env: cleanEnv({ REFERENCE_C_KEY: key }), encoding: 'utf8' },
  );
  execFileSync(
    process.execPath,
    [SCRIPT_PATH, 'unseal', join(sealedDir, 'default.txt.sealed'), '--out', unsealedDir],
    { env: cleanEnv({ REFERENCE_C_KEY: key }), encoding: 'utf8' },
  );

  assert.deepEqual(readFileSync(join(unsealedDir, 'default.txt')), content);
});

test('invalid --key-var name exits with code 2', (t) => {
  const dir = makeTempDir(t);
  const plainPath = join(dir, 'plain.txt');
  writeFileSync(plainPath, 'hello\n');

  for (const badName of ['ops_log_key', '1BAD_KEY', 'BAD-KEY', 'BAD.KEY', '']) {
    const res = spawnSync(
      process.execPath,
      [SCRIPT_PATH, 'seal', plainPath, '--out', join(dir, 'out'), '--key-var', badName],
      { env: cleanEnv(), encoding: 'utf8' },
    );
    assert.equal(res.status, 2, `expected exit 2 for --key-var '${badName}', got ${res.status}`);
    assert.match(res.stderr, /invalid --key-var/);
  }

  const missingValue = spawnSync(
    process.execPath,
    [SCRIPT_PATH, 'seal', plainPath, '--out', join(dir, 'out'), '--key-var'],
    { env: cleanEnv(), encoding: 'utf8' },
  );
  assert.equal(missingValue.status, 2);
  assert.match(missingValue.stderr, /\[--key-var <NAME>\]/);
});

test('wrong key fails to unseal and writes no plaintext file', (t) => {
  const dir = makeTempDir(t);
  const keyA = makeKey();
  const keyB = makeKey();
  const plainPath = join(dir, 'secret.txt');
  const sealedDir = join(dir, 'sealed');
  const unsealedDir = join(dir, 'unsealed');
  writeFileSync(plainPath, 'sensitive content\n');

  execFileSync(
    process.execPath,
    [SCRIPT_PATH, 'seal', plainPath, '--out', sealedDir, '--key-var', 'OPS_LOG_KEY'],
    { env: cleanEnv({ OPS_LOG_KEY: keyA }), encoding: 'utf8' },
  );

  const res = spawnSync(
    process.execPath,
    [SCRIPT_PATH, 'unseal', join(sealedDir, 'secret.txt.sealed'), '--out', unsealedDir, '--key-var', 'OPS_LOG_KEY'],
    { env: cleanEnv({ OPS_LOG_KEY: keyB }), encoding: 'utf8' },
  );
  assert.notEqual(res.status, 0);
  assert.equal(existsSync(join(unsealedDir, 'secret.txt')), false);
});
