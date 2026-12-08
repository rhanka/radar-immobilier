// Hermetic tests for the preprod artifact catalogue preservation tool.
// No database, no cluster, no network: file-only subcommands plus static
// guards (destructive-path registry, forbidden dependencies).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const script = path.join(here, 'artifacts-catalogue.sh');

// Hermetic by construction: the script gets an explicit minimal PATH, never the
// host environment (keeps eslint clean without config changes outside scope).
const BASE_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
const run = (args, env = {}) =>
  spawnSync('bash', [script, ...args], { encoding: 'utf8', env: { PATH: BASE_PATH, ...env } });

function makeExportDir(tamper) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalogue-hermetic-'));
  const files = {
    'journal.tsv': '1792100000002:abc\n',
    'subjects.tsv': 'witness-owner\tapproved\n',
    'digests.txt': 'deadbeef\n',
    'order.tsv': 'artifacts\n',
    'fingerprints.tsv': 'table\trows\tfingerprint\nartifacts\t1\tfp\n',
  };
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'data', 'artifacts.columns'), 'id\n');
  fs.writeFileSync(path.join(dir, 'data', 'artifacts.copy'), 'row\n');
  fs.writeFileSync(path.join(dir, 'catalogue.dump'), tamper ? 'tampered' : 'dump');
  const manifest = {
    formatVersion: tamper ? 2 : 1,
    generator: 'test',
    scope: 's',
    createdAt: 't',
    generation: 'g',
    sourceDatabase: 'db',
    journal: [],
    tables: [],
  };
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
  const lines = ['manifest.json', 'catalogue.dump', ...Object.keys(files), 'data/artifacts.columns', 'data/artifacts.copy']
    .map((f) => `${createHash('sha256').update(fs.readFileSync(path.join(dir, f))).digest('hex')}  ${f}\n`)
    .join('');
  fs.writeFileSync(path.join(dir, 'manifest.sha256'), lines);
  if (tamper === 'byte') fs.appendFileSync(path.join(dir, 'catalogue.dump'), 'x');
  return dir;
}

test('catalogue script passes bash syntax and carries no forbidden dependency', () => {
  const syntax = spawnSync('bash', ['-n', script], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);
  const body = fs.readFileSync(script, 'utf8');
  assert.doesNotMatch(body, /\.env/, 'never reads .env');
  assert.doesNotMatch(body, /\bpython\b/i, 'no Python anywhere');
  assert.doesNotMatch(body, /\bkubectl\b/, 'no cluster access');
  assert.doesNotMatch(body, /\bdocker\b/, 'no new container image');
});

test('destructive-path registry covers every schema/database drop in executable sources', () => {
  const listed = spawnSync('bash', ['-c', `source <(sed -n '/^catalogue_destructive_paths/,/^}/p' "${script}"); catalogue_destructive_paths`], { encoding: 'utf8' });
  assert.equal(listed.status, 0, listed.stderr);
  const entries = listed.stdout.trim().split('\n').map((l) => l.split('|'));
  assert.ok(entries.length >= 4);
  for (const [p] of entries) assert.ok(fs.existsSync(path.join(root, p)), `registry path exists: ${p}`);
  const hits = spawnSync('bash', ['-c', `grep -rln --include='*.sh' --include='*.cjs' --include='*.mjs' -E 'DROP SCHEMA|DROP DATABASE' deploy tools api packages | grep -v test || true`], { cwd: root, encoding: 'utf8' });
  const found = hits.stdout.trim().split('\n').filter(Boolean)
    .filter((f) => !f.includes('bascule-preprod') && !f.includes('backup'));
  for (const f of found) {
    assert.ok(entries.some(([p]) => p === f), `destructive path registered: ${f}`);
  }
  const hook = fs.readFileSync(path.join(root, 'deploy/cutover/atomic-restore.sh'), 'utf8');
  assert.match(hook, /CATALOGUE_DIR/, 'atomic-restore preserves the catalogue through its hook');
});

test('manifest-check accepts a sealed export and refuses tampering', () => {
  const good = makeExportDir(false);
  const ok = run(['manifest-check', '--in-dir', good]);
  assert.equal(ok.status, 0, ok.stderr);
  const tampered = makeExportDir('byte');
  const bad = run(['manifest-check', '--in-dir', tampered]);
  assert.notEqual(bad.status, 0, 'tampered archive must be refused');
  assert.match(bad.stderr, /checksum mismatch/);
  const wrongVersion = makeExportDir(true);
  const versioned = run(['manifest-check', '--in-dir', wrongVersion]);
  assert.notEqual(versioned.status, 0, 'unknown format version must be refused');
});

test('map-check enforces explicit validated correspondence', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalogue-map-'));
  const subjects = path.join(dir, 'subjects.tsv');
  fs.writeFileSync(subjects, 'alice\tapproved\nbob\t\n');
  const goodMap = path.join(dir, 'map.tsv');
  fs.writeFileSync(goodMap, 'alice\tapproved\nbob\n');
  assert.equal(run(['map-check', '--map', goodMap, '--subjects', subjects]).status, 0);
  const uncovered = path.join(dir, 'uncovered.tsv');
  fs.writeFileSync(uncovered, 'alice\n');
  const missing = run(['map-check', '--map', uncovered, '--subjects', subjects]);
  assert.notEqual(missing.status, 0, 'subjects without explicit mapping must be refused');
  const dup = path.join(dir, 'dup.tsv');
  fs.writeFileSync(dup, 'alice\nALICE\n'.toLowerCase() + 'alice\n');
  assert.notEqual(run(['map-check', '--map', dup]).status, 0, 'duplicate subjects must be refused');
  const badStatus = path.join(dir, 'bad.tsv');
  fs.writeFileSync(badStatus, 'alice\tsuperuser\n');
  const refused = run(['map-check', '--map', badStatus]);
  assert.notEqual(refused.status, 0, 'unknown forced status must be refused');
  assert.match(refused.stderr, /bad status/);
});

function makeS5cmdStub() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalogue-s5cmd-'));
  const bin = path.join(dir, 's5cmd');
  fs.writeFileSync(bin, `#!/bin/bash
echo "s5cmd $*" >> "$STUB_LOG"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --endpoint-url) shift 2 ;;
    sync|cp) echo "op=upload dest=\${@: -1}" >> "$STUB_LOG"; exit "\${STUB_EXIT:-0}" ;;
    ls) command cat "$STUB_LS"; exit 0 ;;
    cat) command cat "$STUB_CAT"; exit 0 ;;
    *) echo "unexpected: $1" >> "$STUB_LOG"; exit 9 ;;
  esac
done
`);
  fs.chmodSync(bin, 0o755);
  return dir;
}

function countFiles(dir) {
  let n = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    n += e.isDirectory() ? countFiles(path.join(dir, e.name)) : 1;
  }
  return n;
}

function makeArchiveFixture() {
  const dir = makeExportDir(false);
  const stubDir = makeS5cmdStub();
  const log = path.join(stubDir, 'calls.log');
  fs.writeFileSync(log, '');
  const ls = path.join(stubDir, 'ls.txt');
  fs.writeFileSync(ls, Array.from({ length: countFiles(dir) }, (_, i) => `file-${i}`).join('\n') + '\n');
  const baseEnv = {
    PATH: `${stubDir}:${BASE_PATH}`,
    STUB_LOG: log,
    STUB_EXIT: '0',
    STUB_LS: ls,
    STUB_CAT: path.join(dir, 'manifest.json'),
  };
  return { dir, stubDir, log, baseEnv };
}

const archiveArgs = (dir, stubDir, extra = {}) => ([
  'archive', '--in-dir', dir,
  '--bucket', 'radar-immobilier-cd-backup-preprod', '--prefix', 'catalogue',
  '--endpoint-url', 'https://s3.bhs.io.cloud.ovh.net', '--s5cmd', path.join(stubDir, 's5cmd'),
  ...Object.entries(extra).flatMap(([k, v]) => [`--${k}`, v]),
]);

test('archive uploads a sealed export and proves the read-back', () => {
  const { dir, stubDir, log, baseEnv } = makeArchiveFixture();
  const ok = run(archiveArgs(dir, stubDir), baseEnv);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stderr, /archived generation g to s3:\/\/radar-immobilier-cd-backup-preprod\/catalogue\/g\//);
  const calls = fs.readFileSync(log, 'utf8');
  assert.match(calls, /--endpoint-url https:\/\/s3\.bhs\.io\.cloud\.ovh\.net.*sync/);
  assert.match(calls, /op=upload dest=s3:\/\/radar-immobilier-cd-backup-preprod\/catalogue\/g\//);
});

test('archive refuses an unsealed export before touching s5cmd', () => {
  const { stubDir, log, baseEnv } = makeArchiveFixture();
  const tampered = makeExportDir('byte');
  const refused = run(archiveArgs(tampered, stubDir), baseEnv);
  assert.notEqual(refused.status, 0, 'unsealed export must be refused');
  assert.match(refused.stderr, /checksum mismatch/);
  assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /op=upload/);
});

test('archive refuses upload failures, count drift and generation drift', () => {
  const up = makeArchiveFixture();
  const failed = run(archiveArgs(up.dir, up.stubDir), { ...up.baseEnv, STUB_EXIT: '1' });
  assert.notEqual(failed.status, 0, 's5cmd failure must be refused');
  assert.match(failed.stderr, /upload refused/);

  const short = makeArchiveFixture();
  fs.writeFileSync(path.join(short.stubDir, 'ls.txt'), 'only-one\n');
  const drifted = run(archiveArgs(short.dir, short.stubDir), short.baseEnv);
  assert.notEqual(drifted.status, 0, 'object count drift must be refused');
  assert.match(drifted.stderr, /read-back count/);

  const gen = makeArchiveFixture();
  const other = path.join(gen.stubDir, 'other.json');
  fs.writeFileSync(other, '{"generation":"other"}');
  const diverged = run(archiveArgs(gen.dir, gen.stubDir), { ...gen.baseEnv, STUB_CAT: other });
  assert.notEqual(diverged.status, 0, 'generation drift must be refused');
  assert.match(diverged.stderr, /read-back generation/);
});

test('archive refuses prod buckets and missing arguments', () => {
  const { dir, stubDir, log, baseEnv } = makeArchiveFixture();
  for (const bucket of ['x-prod-x', 'radar-immobilier-cd-backup']) {
    const prod = run(archiveArgs(dir, stubDir, { bucket }), baseEnv);
    assert.notEqual(prod.status, 0, `prod bucket ${bucket} must be refused`);
  }
  assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /op=upload/);
  const missing = run(['archive', '--in-dir', dir, '--bucket', 'b'], { PATH: `${stubDir}:${BASE_PATH}` });
  assert.notEqual(missing.status, 0, 'missing arguments must be refused');
});

test('content URLs derive from artifact and release ids plus the content base (no scope, no stored host)', () => {
  const composition = fs.readFileSync(path.join(root, 'packages/artifacts-host/src/composition.ts'), 'utf8');
  assert.match(composition, /stableUrl: `https:\/\/\$\{artifactId\}\.\$\{options\.contentBase\}\/`/);
  assert.match(composition, /versionUrl: `https:\/\/\$\{releaseId\}\.\$\{options\.contentBase\}\/`/);
});

test('union rule: prod wins on unique keys, every dropped preprod row is journaled', () => {
  const body = fs.readFileSync(script, 'utf8');
  assert.match(body, /ON CONFLICT DO NOTHING/, 'insert keeps the live (prod) row on any unique key');
  assert.match(body, /collision:prod-wins/, 'collisions are journaled');
  assert.match(body, /orphan:/, 'children of a lost parent are journaled');
  assert.match(body, /union does not add up/, 'per-table accounting refuses silent loss');
  assert.match(body, /DISABLE TRIGGER USER/, 'foreign keys stay enforced during the union load');
  assert.doesNotMatch(body, /DISABLE TRIGGER ALL/, 'no load path bypasses foreign keys');
});

test('docs restore mirror never touches an artifacts/ prefix (artifact blobs live in their own buckets)', async () => {
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const { LAYOUT, isMirrored } = require(path.join(root, 'deploy/ci/bascule-preprod/backup-restore.cjs'));
  assert.ok(!LAYOUT.mirrorPrefixes.some((p) => 'artifacts/'.startsWith(p) || p.startsWith('artifacts/')), 'artifacts/ is not a mirror prefix');
  for (const key of ['artifacts/radar-immobilier-preprod/blobs/sha256/aa', 'artifacts/radar-immobilier-prod/blobs/sha256/bb']) {
    assert.equal(isMirrored(key), false, `${key} survives the restore (preprod) or is copied in (prod)`);
  }
});

// ── Blob copy (artifacts-blobs.sh) against a local fake s5cmd ────────────────
// Buckets are directories under ROOT; every s5cmd call is logged. Proves the
// additive copy, the absence of recopy, the read-only prod bucket and the guards.
const blobsScript = path.join(here, 'artifacts-blobs.sh');
const FAKE_S5CMD = `#!/bin/sh
set -eu
printf '%s\\n' "$*" >> "$ROOT/calls.log"
[ "$1" = --endpoint-url ] && shift 2
key() { printf '%s' "$1" | sed 's#^s3://##'; }
case "$1" in
  ls)
    p=$(key "$2" | sed 's#\\*$##'); found=0
    for f in "$ROOT/$p"*; do [ -f "$f" ] || continue; found=1; printf '2026/11/15 00:00:00 %s %s\\n' "$(wc -c < "$f")" "$(basename "$f")"; done
    [ "$found" = 1 ] || { echo 'ERROR "ls": no object found' >&2; exit 1; } ;;
  run)
    while read -r line; do
      set -- $(echo "$line" | tr -d '"')
      [ "$1 $2 $3" = "cp -n -p" ] || exit 9
      s=$(key "$5"); d=$(key "$6")
      # No multipart right: a source larger than one part would fail.
      [ "$(wc -c < "$ROOT/$s")" -le $(($4 * 1048576)) ] || { echo MULTIPART >> "$ROOT/calls.log"; exit 7; }
      echo "WRITE $d" >> "$ROOT/calls.log"
      [ -e "$ROOT/$d" ] || { mkdir -p "$(dirname "$ROOT/$d")"; cp "$ROOT/$s" "$ROOT/$d"; }
    done < "$2" ;;
  *) exit 9 ;;
esac
`;
const hex = c => c.repeat(64);
function blobWorld() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'blobs-'));
  const fake = path.join(root, 's5cmd'); fs.writeFileSync(fake, FAKE_S5CMD, { mode: 0o755 });
  const put = (bucket, scope, name, body) => {
    const dir = path.join(root, bucket, 'artifacts', scope, 'blobs', 'sha256'); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), body);
  };
  const work = path.join(root, 'work'); fs.mkdirSync(work);
  const env = { PATH: BASE_PATH, ROOT: root, S5CMD: fake, WORK: work, ENDPOINT: 'https://s3.example.test',
    SRC_BUCKET: 'radar-immobilier-artifacts', SRC_SCOPE: 'radar-immobilier',
    DST_BUCKET: 'radar-immobilier-artifacts-preprod', DST_SCOPE: 'radar-immobilier-preprod',
    FORBIDDEN_DST_BUCKETS: 'radar-immobilier-artifacts,radar-immobilier-docs' };
  const run = (extra = {}) => spawnSync('sh', [blobsScript], { encoding: 'utf8', env: { ...env, ...extra } });
  const tree = bucket => spawnSync('sh', ['-c', `cd "${root}" && find "${bucket}" -type f | sort | xargs -r sha256sum`], { encoding: 'utf8' }).stdout;
  return { root, put, run, tree, work, calls: () => fs.readFileSync(path.join(root, 'calls.log'), 'utf8') };
}

test('blob copy: prod blobs land under the preprod scope, existing ones are never recopied, prod is never written', () => {
  const w = blobWorld();
  try {
    w.put('radar-immobilier-artifacts', 'radar-immobilier', hex('a'), 'blob-a');
    w.put('radar-immobilier-artifacts', 'radar-immobilier', hex('b'), 'blob-b');
    w.put('radar-immobilier-artifacts-preprod', 'radar-immobilier-preprod', hex('a'), 'blob-a');
    w.put('radar-immobilier-artifacts-preprod', 'radar-immobilier-preprod', hex('c'), 'preprod-own');
    const prodBefore = w.tree('radar-immobilier-artifacts');
    const first = w.run();
    assert.equal(first.status, 0, first.stderr);
    const writes = w.calls().split('\n').filter(l => l.startsWith('WRITE '));
    assert.deepEqual(writes, [`WRITE radar-immobilier-artifacts-preprod/artifacts/radar-immobilier-preprod/blobs/sha256/${hex('b')}`], 'only the missing blob is copied');
    assert.equal(fs.readFileSync(path.join(w.root, 'radar-immobilier-artifacts-preprod/artifacts/radar-immobilier-preprod/blobs/sha256', hex('b')), 'utf8'), 'blob-b');
    assert.deepEqual(fs.readFileSync(path.join(w.work, 'preprod-blob-keys.txt'), 'utf8').trim().split('\n'), [hex('a'), hex('b'), hex('c')]);
    assert.equal(w.tree('radar-immobilier-artifacts'), prodBefore, 'prod bucket unchanged');
    assert.ok(w.calls().split('\n').every(l => !/^WRITE radar-immobilier-artifacts\//.test(l)), 'no write in the prod bucket');
    fs.writeFileSync(path.join(w.root, 'calls.log'), '');
    const second = w.run();
    assert.equal(second.status, 0, second.stderr);
    assert.doesNotMatch(w.calls(), /WRITE |\brun\b/, 'second run copies nothing');
  } finally { fs.rmSync(w.root, { recursive: true, force: true }); }
});

test('blob copy: empty prod prefix is a no-op; guards refuse any non-preprod or forbidden destination', () => {
  const w = blobWorld();
  try {
    w.put('radar-immobilier-artifacts-preprod', 'radar-immobilier-preprod', hex('c'), 'preprod-own');
    const empty = w.run();
    assert.equal(empty.status, 0, empty.stderr);
    assert.deepEqual(fs.readFileSync(path.join(w.work, 'preprod-blob-keys.txt'), 'utf8').trim().split('\n'), [hex('c')]);
    for (const extra of [{ DST_BUCKET: 'radar-immobilier-artifacts' }, { DST_BUCKET: 'radar-immobilier-artifacts-x' },
      { DST_BUCKET: 'radar-immobilier-docs-preprod', FORBIDDEN_DST_BUCKETS: 'radar-immobilier-docs-preprod' }]) {
      fs.writeFileSync(path.join(w.root, 'calls.log'), '');
      assert.equal(w.run(extra).status, 2, JSON.stringify(extra));
      assert.equal(w.calls(), '', 'refused before any S3 call');
    }
  } finally { fs.rmSync(w.root, { recursive: true, force: true }); }
});

test('blob copy is single-part only: part size above the largest release file, larger blobs refused before any copy', () => {
  const profile = fs.readFileSync(path.join(root, 'packages/artifacts-host/src/p0b-profile.ts'), 'utf8');
  assert.match(profile, /export const RELEASE_FILE_BYTES_MAX = 16 \* 1024 \* 1024;/, 'largest blob a release may hold');
  const body = fs.readFileSync(blobsScript, 'utf8');
  assert.match(body, /MAX_BLOB_BYTES=\$\{MAX_BLOB_BYTES:-16777216\}/, 'default cap = RELEASE_FILE_BYTES_MAX');
  assert.match(body, /PART_SIZE_MIB=\$\{PART_SIZE_MIB:-64\}/, 'default part size 64 MiB > 16 MiB: one part per blob');
  assert.match(body, /cp -n -p %s/, 'every copy passes the part size explicitly');
  const w = blobWorld();
  try {
    w.put('radar-immobilier-artifacts', 'radar-immobilier', hex('d'), 'x'.repeat(10));
    w.put('radar-immobilier-artifacts', 'radar-immobilier', hex('e'), 'y'.repeat(11));
    const over = w.run({ MAX_BLOB_BYTES: '10', PART_SIZE_MIB: '1' });
    assert.equal(over.status, 3, over.stderr);
    assert.match(over.stderr, /1 blob\(s\) over the single-part limit of 10 bytes/);
    assert.doesNotMatch(w.calls(), /WRITE |\brun\b|MULTIPART/, 'refused before any copy');
    fs.rmSync(path.join(w.root, 'radar-immobilier-artifacts/artifacts/radar-immobilier/blobs/sha256', hex('e')));
    const ok = w.run({ MAX_BLOB_BYTES: '10', PART_SIZE_MIB: '1' });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(fs.readFileSync(path.join(w.work, 'copy.cmds'), 'utf8'), new RegExp(`^cp -n -p 1 "s3://radar-immobilier-artifacts/artifacts/radar-immobilier/blobs/sha256/${hex('d')}"`));
    assert.doesNotMatch(w.calls(), /MULTIPART/);
    assert.equal(w.run({ MAX_BLOB_BYTES: '1048576', PART_SIZE_MIB: '1' }).status, 2, 'part size must exceed the cap');
  } finally { fs.rmSync(w.root, { recursive: true, force: true }); }
});

test('scope rewrite never disables a trigger and refuses append-only prod rows explicitly', () => {
  const body = fs.readFileSync(script, 'utf8');
  const start = body.indexOf('catalogue_rewrite_rows_sql() {');
  const end = body.indexOf('\n}\n', body.indexOf('cmd_rewrite_scope() {'));
  const rewrite = body.slice(start, end);
  assert.ok(start > 0 && end > start, 'rewrite functions found');
  assert.doesNotMatch(rewrite, /DISABLE TRIGGER|session_replication_role/, 'the append-only audit contract is never bypassed');
  assert.match(rewrite, /CONTINUE WHEN n = 0;/, 'no statement on a table without prod-scope rows');
  assert.match(rewrite, /append-only table % holds % prod-scope rows: decision required/);
  assert.match(body, /catalogue_journal\.failures|\$CATALOGUE_JOURNAL_SCHEMA\.failures/, 'failure cause journaled in the database');
  assert.match(body, /catalogue_step rewrite-scope /, 'the rewrite runs as a journaled step');
  assert.doesNotMatch(body, /extname = 'pgcrypto'/, 'no pgcrypto requirement: the live preprod database has none');
  assert.match(body, /SHOW server_version_num/, 'gen_random_uuid() needs PostgreSQL 13+ only');
  assert.match(body, /catalogue_journal\.rewrites|\$CATALOGUE_JOURNAL_SCHEMA\.rewrites/, 'scope rewrite counts are journaled');
});

test('migration journal difference is journaled, never a refusal on its own (shape gate decides)', () => {
  const body = fs.readFileSync(script, 'utf8');
  assert.doesNotMatch(body, /migration journal differs from manifest \(schema version mismatch\)/, 'no refusal on hashes alone');
  assert.match(body, /schema shape gate applies/);
  assert.match(body, /catalogue_journal\.schema_drift/);
  assert.match(body, /export columns missing on/, 'a real shape gap still refuses');
  assert.match(body, /NOT NULL without default absent from the export/);
  assert.match(body, /column type mismatch on/);
});
