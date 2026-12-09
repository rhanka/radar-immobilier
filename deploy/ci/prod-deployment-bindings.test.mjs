#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { desiredBindings, parseDeploymentBindings, planDeployment, resolveTargets } from './prod-deployment-bindings.mjs';

const ROOT = path.resolve(process.cwd());

const manifest = (containerBody) => `apiVersion: apps/v1
kind: Deployment
metadata:
  name: app
spec:
  template:
    spec:
      containers:
        - name: main
          image: example/app:1
${containerBody}`;
const cmRef = (name, key, optional) => ({ name, valueFrom: { configMapKeyRef: { name: 'cm', key, ...(optional === undefined ? {} : { optional }) } } });
const live = (container) => ({ spec: { template: { spec: { containers: [{ name: 'main', image: 'example/app@sha256:live', ...container }] } } } });
const target = (env, envFrom = []) => ({ deployment: 'app', containers: [{ name: 'main', env, envFrom }] });

test('real prod manifests: every declared entry is read, for every Deployment the prod CD rolls', () => {
  const desired = desiredBindings(ROOT);
  assert.deepEqual(desired.targets.map((t) => t.deployment), JSON.parse(fs.readFileSync(path.join(ROOT, 'deploy/cutover/config.json'), 'utf8')).required);
  for (const t of desired.targets) {
    // Independent count: env names are upper-case, other list names are not.
    const doc = fs.readFileSync(path.join(ROOT, t.manifest), 'utf8').split(/^---[ \t]*$/m)
      .find((d) => /^kind:[ \t]*Deployment[ \t]*$/m.test(d) && new RegExp(`^ {2}name: ${t.deployment}$`, 'm').test(d));
    const names = [...doc.matchAll(/^\s+- name: ([A-Z][A-Z0-9_]*)\s*$/gm)].map((m) => m[1]);
    assert.deepEqual(t.containers.flatMap((c) => c.env.map((e) => e.name)), names, t.deployment);
  }
  const api = desired.targets.find((t) => t.deployment === 'radar-api').containers[0];
  // The binding whose absence in prod caused the 2026-11-18 incident.
  assert.deepEqual(api.env.find((e) => e.name === 'MCP_SIGNAL_SEARCH_ENABLED'),
    { name: 'MCP_SIGNAL_SEARCH_ENABLED', valueFrom: { configMapKeyRef: { name: 'radar-mcp-receiver', key: 'MCP_SIGNAL_SEARCH_ENABLED', optional: true } } });
  assert.deepEqual(api.envFrom, [{ configMapRef: { name: 'radar-api' } }]);
  assert.deepEqual(api.env.find((e) => e.name === 'NODE_OPTIONS'), { name: 'NODE_OPTIONS', value: '--max-old-space-size=640' });
  const mcp = desired.targets.find((t) => t.deployment === 'radar-immo-mcp').containers[0];
  assert.deepEqual(mcp.envFrom, [{ configMapRef: { name: 'immo-mcp-config' } }]);
  assert.ok(mcp.env.some((e) => e.name === 'IMMO_MCP_WORKLOAD_CLIENT_SECRET' && e.valueFrom.secretKeyRef.name === 'immo-mcp-workload'));
});

test('targets come from the cutover config and the declared CD paths, never from a local list', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prod-bindings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'deploy/cutover'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'deploy/ci'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'deploy/cutover/config.json'), JSON.stringify({ required: ['radar-api', 'radar-new'] }));
  const cdPaths = [
    { path: 'deploy/k8s/30-api.yaml', objects: ['ConfigMap/radar-api', 'Deployment/radar-api'] },
    { path: 'deploy/ci/some-script.sh', objects: ['Deployment/radar-api'] },
  ];
  fs.writeFileSync(path.join(dir, 'deploy/ci/prod-cd-paths.json'), JSON.stringify({ cdPaths }));
  assert.throws(() => resolveTargets(dir), /Deployment\/radar-new: expected 1 owning manifest/);
  cdPaths.push({ path: 'deploy/k8s/90-new.yaml', objects: ['Deployment/radar-new'] });
  fs.writeFileSync(path.join(dir, 'deploy/ci/prod-cd-paths.json'), JSON.stringify({ cdPaths }));
  assert.deepEqual(resolveTargets(dir), [
    { deployment: 'radar-api', manifest: 'deploy/k8s/30-api.yaml' },
    { deployment: 'radar-new', manifest: 'deploy/k8s/90-new.yaml' },
  ]);
});

test('flow, block and same-indent (kustomize-style) entries parse to the same bindings', () => {
  const flow = parseDeploymentBindings(manifest(`          envFrom:
            - configMapRef: { name: base }
            - secretRef:
                name: creds
                optional: true
              prefix: P_
          env:
            # a comment between entries
            - name: A
              valueFrom: { configMapKeyRef: { name: cm, key: A, optional: true } } # trailing
            - name: B
              valueFrom:
                secretKeyRef:
                  name: sec
                  key: "b-key"
            - name: C
              value: "a # not a comment"
            - name: D
              value: 'it''s'
`), 'app');
  assert.deepEqual(flow, [{
    name: 'main',
    env: [
      { name: 'A', valueFrom: { configMapKeyRef: { name: 'cm', key: 'A', optional: true } } },
      { name: 'B', valueFrom: { secretKeyRef: { name: 'sec', key: 'b-key' } } },
      { name: 'C', value: 'a # not a comment' },
      { name: 'D', value: "it's" },
    ],
    envFrom: [{ configMapRef: { name: 'base' } }, { secretRef: { name: 'creds', optional: true }, prefix: 'P_' }],
  }]);
  const sameIndent = parseDeploymentBindings(`kind: Deployment
metadata:
  name: app
spec:
  template:
    spec:
      containers:
      - env:
        - name: A
          valueFrom:
            configMapKeyRef:
              key: A
              name: cm
              optional: true
        image: example/app:1
        name: main
`, 'app');
  assert.deepEqual(sameIndent, [{ name: 'main', env: [flow[0].env[0]], envFrom: [] }]);
});

test('unknown shapes are refused instead of being skipped', () => {
  const refuse = (body, pattern) => assert.throws(() => parseDeploymentBindings(manifest(body), 'app'), pattern);
  refuse('          env:\n            - name: A\n              value: 8080\n', /literal value must be a quoted string/);
  refuse('          env:\n            - name: A\n              valueFrom: { fieldRef: { fieldPath: metadata.name } }\n', /unsupported field 'fieldRef'/);
  refuse('          env:\n            - name: A\n', /exactly one of value \/ valueFrom/);
  refuse('          env:\n            - name: A\n              value: "1"\n            - name: A\n              value: "2"\n', /duplicate env name/);
  refuse('          env:\n            - name: A\n              valueFrom: { configMapKeyRef: { name: cm, key: A, optional: maybe } }\n', /optional must be true or false/);
  refuse('          env:\n            - name: A\n              value: |\n                x\n', /unsupported scalar/);
  refuse('          envFrom:\n            - configMapRef: { name: a }\n              secretRef: { name: b }\n', /exactly one of configMapRef \/ secretRef/);
  assert.throws(() => parseDeploymentBindings(manifest('').replace('      containers:', '      initContainers: []\n      containers:'), 'app'), /initContainers are not supported/);
  assert.throws(() => parseDeploymentBindings(manifest(''), 'other'), /expected 1 Deployment\/other document, got 0/);
});

test('plan: a live Deployment that matches needs no operation; live-only entries are kept', () => {
  const env = [cmRef('A', 'A', true), { name: 'L', value: 'x' }];
  const plan = planDeployment(target(env, [{ configMapRef: { name: 'base' } }]), live({
    env: [{ name: 'LIVE_ONLY_SECRET', valueFrom: { secretKeyRef: { name: 's', key: 'k' } } }, { name: 'L', value: 'x' },
      { name: 'A', valueFrom: { configMapKeyRef: { optional: true, key: 'A', name: 'cm' } } }],
    envFrom: [{ configMapRef: { name: 'base' } }],
  }));
  assert.deepEqual(plan.ops, []);
  assert.deepEqual(plan.findings, []);
  assert.deepEqual(plan.liveOnly, ['LIVE_ONLY_SECRET']);
});

test('plan: missing entries are added, different ones replaced under an identity test', () => {
  const env = [cmRef('A', 'A', true), cmRef('B', 'B', true), { name: 'L', value: 'want' }];
  const plan = planDeployment(target(env, [{ configMapRef: { name: 'base' } }, { secretRef: { name: 'creds' } }]), live({
    env: [{ name: 'L', value: 'S3CR3T-LIVE-VALUE' }, cmRef('B', 'WRONG', true)],
    envFrom: [{ configMapRef: { name: 'base', optional: true } }],
  }));
  const base = '/spec/template/spec/containers/0';
  assert.deepEqual(plan.ops, [
    { op: 'test', path: `${base}/env/1/name`, value: 'B' }, { op: 'replace', path: `${base}/env/1`, value: env[1] },
    { op: 'test', path: `${base}/env/0/name`, value: 'L' }, { op: 'replace', path: `${base}/env/0`, value: env[2] },
    { op: 'add', path: `${base}/env/-`, value: env[0] },
    { op: 'test', path: `${base}/envFrom/0/configMapRef/name`, value: 'base' }, { op: 'replace', path: `${base}/envFrom/0`, value: { configMapRef: { name: 'base' } } },
    { op: 'add', path: `${base}/envFrom/-`, value: { secretRef: { name: 'creds' } } },
  ]);
  assert.deepEqual(plan.findings.map((f) => f.field), ['env.A', 'env.B', 'env.L', 'envFrom.configMapRef/base', 'envFrom.secretRef/creds']);
  // A live literal is compared, never reported.
  assert.ok(!JSON.stringify(plan.findings).includes('S3CR3T-LIVE-VALUE'));
  assert.ok(!JSON.stringify(plan.ops).includes('image'));
});

test('plan: absent env/envFrom arrays are created whole; optional defaults to false; a literal never equals a reference', () => {
  const env = [cmRef('A', 'A'), { name: 'L', value: 'x' }];
  const created = planDeployment(target(env, [{ configMapRef: { name: 'base' } }]), live({}));
  assert.deepEqual(created.ops, [
    { op: 'add', path: '/spec/template/spec/containers/0/env', value: env },
    { op: 'add', path: '/spec/template/spec/containers/0/envFrom', value: [{ configMapRef: { name: 'base' } }] },
  ]);
  assert.deepEqual(planDeployment(target([cmRef('A', 'A')]), live({ env: [cmRef('A', 'A', false)] })).ops, []);
  assert.equal(planDeployment(target([cmRef('A', 'A')]), live({ env: [cmRef('A', 'A', true)] })).ops.length, 2);
  assert.equal(planDeployment(target([cmRef('A', 'A')]), live({ env: [{ name: 'A', value: 'x' }] })).ops.length, 2);
  assert.equal(planDeployment(target([{ name: 'A', value: 'x' }]), live({ env: [cmRef('A', 'A')] })).ops.length, 2);
  assert.throws(() => planDeployment({ deployment: 'app', containers: [{ name: 'gone', env: [], envFrom: [] }] }, live({})), /container 'gone' absent/);
});
