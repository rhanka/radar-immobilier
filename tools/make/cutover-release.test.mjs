import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
const sha = 'a'.repeat(40);
const manifest = { version: 2, gitSha: sha, apiImage: `ghcr.io/rhanka/radar-api@sha256:${'b'.repeat(64)}`,
  jobsImage: `ghcr.io/rhanka/radar-api-jobs@sha256:${'d'.repeat(64)}`,
  uiImage: `ghcr.io/rhanka/radar-ui@sha256:${'c'.repeat(64)}`, apiServedSha: sha, uiServedSha: sha.slice(0, 7), dataMigration: '6h' };
const { jobsImage: _jobs, ...manifestV1 } = { ...manifest, version: 1 };
function valid(value) {
  return spawnSync('jq', ['-e', '-f', 'tools/make/cutover-release.jq'], { input: JSON.stringify(value) }).status === 0;
}
test('release pins both images and only the approved data hook', () => {
  assert.ok(valid(manifest));
  assert.ok(valid({ ...manifest, dataMigration: null }));
  assert.equal(valid(manifestV1), false, 'a promoted v2 manifest requires jobsImage');
  for (const change of [{ apiImage: 'latest' }, { jobsImage: 'ghcr.io/rhanka/radar-api@sha256:' + 'b'.repeat(64) },
    { jobsImage: 'latest' }, { gitSha: 'a' }, { uiServedSha: 'stale' },
    { dataMigration: 'arbitrary' }, { extra: 'field' }]) assert.equal(valid({ ...manifest, ...change }), false, JSON.stringify(change));
});
test('environment and namespace overrides reject before kubectl', () => {
  for (const env of [{ ENV: 'dev' }, { ENV: 'preprod', NAMESPACE: 'other' }]) {
    const result = spawnSync('bash', ['-ec', 'fail(){ exit 42; }; source tools/make/cutover-release.sh; cutover_config'],
      { env: { PATH: process.env.PATH, ...env } });
    assert.equal(result.status, 42);
  }
});
// Production 2026-11-18 (run 44224775634): the served API and UI came from two commits.
const served = { version: 1, gitSha: 'b7724bdd9015a4f26319897bf240baaf9ee636ae',
  apiImage: `ghcr.io/rhanka/radar-api@sha256:${'d'.repeat(64)}`, uiImage: `ghcr.io/rhanka/radar-ui@sha256:${'e'.repeat(64)}`,
  apiServedSha: 'b7724bdd9015a4f26319897bf240baaf9ee636ae', uiServedSha: '8cb2945', dataMigration: null };
function snapshot(value) {
  return spawnSync('jq', ['-e', '-f', 'tools/make/cutover-deployed.jq'], { input: JSON.stringify(value) }).status === 0;
}
test('served snapshot keeps distinct API and UI commits while promoted manifests stay strict', () => {
  assert.equal(valid(served), false, 'a promoted manifest still binds the UI to its own commit');
  assert.ok(snapshot(served), 'a pre-split v1 snapshot without jobsImage stays valid');
  assert.ok(snapshot({ ...manifest, dataMigration: null }), 'a v2 snapshot with jobsImage is valid');
  assert.equal(snapshot({ ...manifestV1, dataMigration: null }), true, 'v1 without jobsImage is the legacy snapshot shape');
  assert.equal(snapshot({ ...manifest, version: 2, dataMigration: null, jobsImage: undefined }), false, 'v2 requires jobsImage');
  for (const change of [{ apiServedSha: 'a'.repeat(40) }, { uiServedSha: 'stale' }, { uiServedSha: '' },
    { apiImage: 'ghcr.io/rhanka/radar-api:old' }, { jobsImage: 'ghcr.io/rhanka/radar-api:latest' },
    { dataMigration: '6h' }, { extra: 'field' }])
    assert.equal(snapshot({ ...served, ...change }), false, JSON.stringify(change));
});
