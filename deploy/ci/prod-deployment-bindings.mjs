#!/usr/bin/env node
// Production Deployment bindings — the prod manifests are the single source.
//
// The prod CD rolls Deployments by image only (`kubectl set image`, cutover
// `restart_services`): an env/envFrom entry added to a manifest never reached
// the live pod template (incident 2026-11-18, MCP_SIGNAL_SEARCH_ENABLED).
// This module reads every env/envFrom entry the prod manifests declare for the
// Deployments the prod CD rolls, and compares them with a live Deployment.
// It is shared by the CD writer (apply-prod-deployment-bindings.sh) and the
// read-only drift check (check-prod-drift.sh), so both use one definition.
//
// No hand-written binding list: the Deployments come from
// deploy/cutover/config.json (`required`), their manifest from
// deploy/ci/prod-cd-paths.json (`cdPaths`), the entries from the manifest.
// Names and ConfigMap/Secret references only: a live literal value is compared
// in memory and never printed.
import console from 'node:console';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const fail = (msg) => { throw new Error(msg); };

// ── Restricted YAML reader (fail-closed on anything it does not know) ───────

function toLines(text) {
  return text.split('\n').map((raw, index) => {
    if (/^\s*\t/.test(raw)) fail(`tab indentation at line ${index + 1}`);
    const body = raw.trim();
    return { indent: raw.length - raw.trimStart().length, body, significant: body !== '' && !body.startsWith('#') };
  });
}

/** Value text without a trailing ` # comment` (quotes respected). */
function stripComment(value) {
  let quote = '';
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (quote) {
      if (ch === '\\' && quote === '"') i++;
      else if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '#' && (i === 0 || /\s/.test(value[i - 1]))) return value.slice(0, i).trim();
  }
  return value.trim();
}

function parseScalar(text) {
  if (text.startsWith('"')) {
    try { return { quoted: true, value: JSON.parse(text) }; } catch { fail(`unsupported double-quoted scalar: ${text}`); }
  }
  if (text.startsWith("'")) {
    if (!text.endsWith("'") || text.length < 2) fail(`unterminated single-quoted scalar: ${text}`);
    return { quoted: true, value: text.slice(1, -1).replaceAll("''", "'") };
  }
  if (/^[|>&*!{[%@`]/.test(text) || text === '') fail(`unsupported scalar: '${text}'`);
  return { quoted: false, value: text };
}

/** Flow mapping `{ k: v, k: { ... } }` → object of parsed scalars / objects. */
function parseFlow(text) {
  let pos = 0;
  const ws = () => { while (pos < text.length && /\s/.test(text[pos])) pos++; };
  const map = () => {
    if (text[pos] !== '{') fail(`expected '{' in flow mapping: ${text}`);
    pos++;
    const out = {};
    for (;;) {
      ws();
      if (text[pos] === '}') { pos++; return out; }
      const colon = text.indexOf(':', pos);
      if (colon < 0) fail(`missing ':' in flow mapping: ${text}`);
      const key = text.slice(pos, colon).trim();
      if (!/^[A-Za-z][A-Za-z0-9]*$/.test(key) || Object.hasOwn(out, key)) fail(`bad or duplicate flow key '${key}'`);
      pos = colon + 1; ws();
      if (text[pos] === '{') out[key] = map();
      else {
        let end = pos;
        if (text[pos] === '"' || text[pos] === "'") {
          const quote = text[pos];
          end = pos + 1;
          while (end < text.length && text[end] !== quote) end += text[end] === '\\' && quote === '"' ? 2 : 1;
          end++;
        } else while (end < text.length && text[end] !== ',' && text[end] !== '}') end++;
        out[key] = parseScalar(text.slice(pos, end).trim());
        pos = end;
      }
      ws();
      if (text[pos] === ',') pos++;
      else if (text[pos] !== '}') fail(`expected ',' or '}' in flow mapping: ${text}`);
    }
  };
  const result = map();
  ws();
  if (pos !== text.length) fail(`trailing text after flow mapping: ${text}`);
  return result;
}

/** Child range of a `key:` line: deeper lines, or a same-indent `- ` sequence. */
function childEnd(lines, keyIndex, end) {
  const indent = lines[keyIndex].indent;
  let i = keyIndex + 1;
  for (; i < end; i++) {
    const line = lines[i];
    if (!line.significant || line.indent > indent) continue;
    if (line.indent === indent && line.body.startsWith('- ')) continue;
    break;
  }
  return i;
}

function firstSignificant(lines, start, end) {
  for (let i = start; i < end; i++) if (lines[i].significant) return i;
  return -1;
}

/** `key:` among the direct entries of the block mapping in [start, end). */
function findKey(lines, start, end, key) {
  const first = firstSignificant(lines, start, end);
  if (first < 0) return null;
  const indent = lines[first].indent;
  const found = [];
  for (let i = first; i < end; i++) {
    const line = lines[i];
    if (!line.significant || line.indent !== indent) continue;
    if (line.body === `${key}:` || line.body.startsWith(`${key}: `) || line.body.startsWith(`${key}:\t`)) found.push(i);
  }
  if (found.length > 1) fail(`duplicate key '${key}'`);
  if (found.length === 0) return null;
  const inline = stripComment(lines[found[0]].body.slice(key.length + 1));
  return { index: found[0], inline, start: found[0] + 1, end: childEnd(lines, found[0], end) };
}

/** Items of the block sequence in [start, end), each as a mapping line set. */
function sequenceItems(lines, start, end, what) {
  const first = firstSignificant(lines, start, end);
  if (first < 0) return [];
  const indent = lines[first].indent;
  const items = [];
  for (let i = first; i < end; i++) {
    const line = lines[i];
    if (!line.significant) continue;
    if (line.indent < indent || (line.indent === indent && !line.body.startsWith('- '))) fail(`unexpected line in ${what}: '${line.body}'`);
    if (line.indent === indent) {
      // The first entry of the item sits after the dash: re-indent it.
      const body = line.body.slice(2).trim();
      items.push([{ indent: indent + 2, body, significant: body !== '' && !body.startsWith('#') }]);
    } else items[items.length - 1].push(line);
  }
  return items;
}

/** Block mapping (scalars, flow mappings, nested block mappings) → object. */
function parseMapping(lines, what) {
  const first = firstSignificant(lines, 0, lines.length);
  if (first < 0) fail(`empty mapping in ${what}`);
  const indent = lines[first].indent;
  const out = {};
  for (let i = first; i < lines.length; i++) {
    const line = lines[i];
    if (!line.significant) continue;
    if (line.indent !== indent) fail(`unexpected indentation in ${what}: '${line.body}'`);
    const m = /^([A-Za-z][A-Za-z0-9]*):(?:\s+(.*))?$/.exec(line.body);
    if (!m || Object.hasOwn(out, m[1])) fail(`unsupported or duplicate entry in ${what}: '${line.body}'`);
    const inline = stripComment(m[2] ?? '');
    if (inline !== '') {
      out[m[1]] = inline.startsWith('{') ? parseFlow(inline) : parseScalar(inline);
      continue;
    }
    let end = i + 1;
    while (end < lines.length && (!lines[end].significant || lines[end].indent > indent)) end++;
    out[m[1]] = parseMapping(lines.slice(i + 1, end), `${what}.${m[1]}`);
    i = end - 1;
  }
  return out;
}

// ── Manifest → declared bindings ────────────────────────────────────────────

const onlyKeys = (obj, allowed, what) => {
  for (const key of Object.keys(obj)) if (!allowed.includes(key)) fail(`unsupported field '${key}' in ${what}`);
};
const isScalar = (v) => v !== undefined && typeof v.value === 'string' && Object.hasOwn(v, 'quoted');
const text = (v, what) => (isScalar(v) && v.value !== '' ? v.value : fail(`missing or non-scalar ${what}`));

function reference(raw, withKey, what) {
  if (raw === undefined || isScalar(raw)) fail(`${what} must be a mapping`);
  onlyKeys(raw, withKey ? ['name', 'key', 'optional'] : ['name', 'optional'], what);
  const ref = { name: text(raw.name, `${what}.name`) };
  if (withKey) ref.key = text(raw.key, `${what}.key`);
  if (raw.optional !== undefined) {
    if (!isScalar(raw.optional) || raw.optional.quoted || !/^(true|false)$/.test(raw.optional.value)) fail(`${what}.optional must be true or false`);
    ref.optional = raw.optional.value === 'true';
  }
  return ref;
}

function envEntry(raw, what) {
  onlyKeys(raw, ['name', 'value', 'valueFrom'], what);
  const name = text(raw.name, `${what}.name`);
  const where = `${what} ${name}`;
  if ((raw.value === undefined) === (raw.valueFrom === undefined)) fail(`${where}: exactly one of value / valueFrom is required`);
  if (raw.value !== undefined) {
    // An unquoted YAML scalar may be a number or a boolean: Kubernetes rejects it.
    if (!isScalar(raw.value) || !raw.value.quoted) fail(`${where}: literal value must be a quoted string`);
    return { name, value: raw.value.value };
  }
  if (isScalar(raw.valueFrom)) fail(`${where}: valueFrom must be a mapping`);
  onlyKeys(raw.valueFrom, ['configMapKeyRef', 'secretKeyRef'], `${where}.valueFrom`);
  const kinds = Object.keys(raw.valueFrom);
  if (kinds.length !== 1) fail(`${where}: exactly one of configMapKeyRef / secretKeyRef is required`);
  return { name, valueFrom: { [kinds[0]]: reference(raw.valueFrom[kinds[0]], true, `${where}.${kinds[0]}`) } };
}

function envFromEntry(raw, what) {
  onlyKeys(raw, ['configMapRef', 'secretRef', 'prefix'], what);
  const kinds = Object.keys(raw).filter((k) => k !== 'prefix');
  if (kinds.length !== 1) fail(`${what}: exactly one of configMapRef / secretRef is required`);
  const entry = { [kinds[0]]: reference(raw[kinds[0]], false, `${what}.${kinds[0]}`) };
  if (raw.prefix !== undefined) entry.prefix = text(raw.prefix, `${what}.prefix`);
  return entry;
}

function unique(values, what) {
  const seen = new Set();
  for (const v of values) {
    if (seen.has(v)) fail(`duplicate ${what} '${v}'`);
    seen.add(v);
  }
}

/** Declared env/envFrom of every container of one Deployment in a manifest. */
export function parseDeploymentBindings(manifestText, deployment) {
  const docs = manifestText.split(/^---[ \t]*$/m).filter((doc) => {
    if (!/^kind:[ \t]*Deployment[ \t]*$/m.test(doc)) return false;
    const meta = /^metadata:[ \t]*\n((?:[ \t]+.*\n?|[ \t]*\n)*)/m.exec(doc);
    return meta !== null && new RegExp(`^ {2}name:[ \\t]*${deployment}[ \\t]*$`, 'm').test(meta[1]);
  });
  if (docs.length !== 1) fail(`expected 1 Deployment/${deployment} document, got ${docs.length}`);
  const lines = toLines(docs[0]);
  let scope = { start: 0, end: lines.length };
  for (const key of ['spec', 'template', 'spec']) {
    const next = findKey(lines, scope.start, scope.end, key);
    if (!next || next.inline !== '') fail(`Deployment/${deployment}: no block '${key}' on the path to the pod spec`);
    scope = next;
  }
  if (findKey(lines, scope.start, scope.end, 'initContainers')) fail(`Deployment/${deployment}: initContainers are not supported`);
  const containersKey = findKey(lines, scope.start, scope.end, 'containers');
  if (!containersKey || containersKey.inline !== '') fail(`Deployment/${deployment}: no block 'containers'`);
  const containers = sequenceItems(lines, containersKey.start, containersKey.end, 'containers').map((item) => {
    const nameKey = findKey(item, 0, item.length, 'name');
    const name = nameKey ? parseScalar(nameKey.inline).value : fail(`Deployment/${deployment}: container without a name`);
    const what = `Deployment/${deployment} container ${name}`;
    const block = (key, build) => {
      const found = findKey(item, 0, item.length, key);
      if (!found || found.inline === '[]') return [];
      if (found.inline !== '') fail(`${what}: inline '${key}' is not supported`);
      return sequenceItems(item, found.start, found.end, `${what} ${key}`)
        .map((entry) => build(parseMapping(entry, `${what} ${key}`), `${what} ${key}`));
    };
    const env = block('env', envEntry);
    const envFrom = block('envFrom', envFromEntry);
    unique(env.map((e) => e.name), `env name in ${what}`);
    unique(envFrom.map(envFromId), `envFrom source in ${what}`);
    return { name, env, envFrom };
  });
  if (containers.length === 0) fail(`Deployment/${deployment}: no container`);
  unique(containers.map((c) => c.name), `container in Deployment/${deployment}`);
  return containers;
}

/** Deployments the prod CD rolls, with the manifest that declares each. */
export function resolveTargets(root) {
  const read = (rel) => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
  const required = read('deploy/cutover/config.json').required;
  if (!Array.isArray(required) || required.length === 0) fail('deploy/cutover/config.json: no required Deployment');
  const cdPaths = read('deploy/ci/prod-cd-paths.json').cdPaths || [];
  return required.map((deployment) => {
    const owners = cdPaths.filter((e) => /\.ya?ml$/.test(e.path) && !/kustomization\.ya?ml$/.test(e.path)
      && (e.objects || []).includes(`Deployment/${deployment}`));
    if (owners.length !== 1) fail(`Deployment/${deployment}: expected 1 owning manifest in prod-cd-paths.json, got ${owners.length}`);
    return { deployment, manifest: owners[0].path };
  });
}

export function desiredBindings(root) {
  return {
    targets: resolveTargets(root).map(({ deployment, manifest }) => ({
      deployment, manifest,
      containers: parseDeploymentBindings(fs.readFileSync(path.join(root, manifest), 'utf8'), deployment),
    })),
  };
}

// ── Declared vs live ────────────────────────────────────────────────────────

const refKind = (holder) => ['configMapKeyRef', 'secretKeyRef', 'configMapRef', 'secretRef'].find((k) => holder && holder[k]);
function envFromId(entry) {
  const kind = refKind(entry);
  return `${kind}/${entry[kind].name}${entry.prefix ? `[prefix ${entry.prefix}]` : ''}`;
}

/** Printable source of an env entry: never a literal value. */
export function describeEnv(entry) {
  if (!entry || typeof entry !== 'object') return 'absent';
  if (entry.valueFrom) {
    const kind = refKind(entry.valueFrom);
    if (!kind) return `valueFrom ${Object.keys(entry.valueFrom).join('+') || 'empty'}`;
    const ref = entry.valueFrom[kind];
    return `${kind} ${ref.name}/${ref.key} optional=${ref.optional === true}`;
  }
  return 'literal (value not printed)';
}

function sameEnv(live, want) {
  if (!live || live.name !== want.name) return false;
  if (want.valueFrom === undefined) return live.valueFrom === undefined && (live.value ?? '') === want.value;
  const kind = refKind(want.valueFrom);
  const liveSources = Object.keys(live.valueFrom || {});
  if ((live.value ?? '') !== '' || liveSources.length !== 1 || liveSources[0] !== kind) return false;
  const a = live.valueFrom[kind];
  const b = want.valueFrom[kind];
  return a.name === b.name && a.key === b.key && (a.optional === true) === (b.optional === true);
}

function sameEnvFrom(live, want) {
  const kind = refKind(want);
  return Boolean(live && live[kind]) && Object.keys(live).filter((k) => k !== 'prefix').length === 1
    && live[kind].name === want[kind].name && (live.prefix ?? '') === (want.prefix ?? '')
    && (live[kind].optional === true) === (want[kind].optional === true);
}

/**
 * Differences between the declared bindings and a live Deployment, as JSON
 * Patch operations (add a missing entry, replace a different one, each
 * replace guarded by a `test` on the entry identity) plus printable findings.
 * Live-only entries are kept: prod carries secret references bound out of band.
 */
export function planDeployment(target, live) {
  const containers = live?.spec?.template?.spec?.containers;
  if (!Array.isArray(containers)) fail(`Deployment/${target.deployment}: live object has no containers`);
  const ops = [];
  const findings = [];
  const liveOnly = [];
  for (const want of target.containers) {
    const index = containers.findIndex((c) => c && c.name === want.name);
    if (index < 0) fail(`Deployment/${target.deployment}: container '${want.name}' absent from the live object`);
    const base = `/spec/template/spec/containers/${index}`;
    const liveEnv = Array.isArray(containers[index].env) ? containers[index].env : null;
    const missingEnv = [];
    for (const entry of want.env) {
      const at = (liveEnv || []).map((e, i) => (e && e.name === entry.name ? i : -1)).filter((i) => i >= 0);
      if (at.length === 0) {
        missingEnv.push(entry);
        findings.push({ field: `env.${entry.name}`, detail: `absent from live container ${want.name} (manifest: ${describeEnv(entry)})` });
      }
      for (const i of at) {
        if (sameEnv(liveEnv[i], entry)) continue;
        ops.push({ op: 'test', path: `${base}/env/${i}/name`, value: entry.name }, { op: 'replace', path: `${base}/env/${i}`, value: entry });
        findings.push({ field: `env.${entry.name}`, detail: `live ${describeEnv(liveEnv[i])} differs from manifest ${describeEnv(entry)} in container ${want.name}` });
      }
    }
    if (liveEnv === null && missingEnv.length > 0) ops.push({ op: 'add', path: `${base}/env`, value: missingEnv });
    else for (const entry of missingEnv) ops.push({ op: 'add', path: `${base}/env/-`, value: entry });
    const declared = new Set(want.env.map((e) => e.name));
    for (const e of liveEnv || []) if (e && typeof e.name === 'string' && !declared.has(e.name)) liveOnly.push(e.name);

    const liveFrom = Array.isArray(containers[index].envFrom) ? containers[index].envFrom : null;
    const missingFrom = [];
    for (const entry of want.envFrom) {
      const kind = refKind(entry);
      const at = (liveFrom || []).findIndex((e) => e && e[kind] && e[kind].name === entry[kind].name && (e.prefix ?? '') === (entry.prefix ?? ''));
      if (at < 0) {
        missingFrom.push(entry);
        findings.push({ field: `envFrom.${envFromId(entry)}`, detail: `absent from live container ${want.name}` });
      } else if (!sameEnvFrom(liveFrom[at], entry)) {
        ops.push({ op: 'test', path: `${base}/envFrom/${at}/${kind}/name`, value: entry[kind].name }, { op: 'replace', path: `${base}/envFrom/${at}`, value: entry });
        findings.push({ field: `envFrom.${envFromId(entry)}`, detail: `live source differs from manifest (optional=${entry[kind].optional === true}) in container ${want.name}` });
      }
    }
    if (liveFrom === null && missingFrom.length > 0) ops.push({ op: 'add', path: `${base}/envFrom`, value: missingFrom });
    else for (const entry of missingFrom) ops.push({ op: 'add', path: `${base}/envFrom/-`, value: entry });
  }
  const scope = /^\/spec\/template\/spec\/containers\/[0-9]+\/(env|envFrom)(\/([0-9]+|-)(\/(name|configMapRef\/name|secretRef\/name))?)?$/;
  for (const op of ops) {
    if (!['add', 'replace', 'test'].includes(op.op) || !scope.test(op.path)) fail(`out-of-scope patch operation ${op.op} ${op.path}`);
  }
  return { ops, findings, liveOnly };
}

function targetOf(desiredFile, deployment) {
  const target = JSON.parse(fs.readFileSync(desiredFile, 'utf8')).targets.find((t) => t.deployment === deployment);
  return target || fail(`Deployment/${deployment} is not a declared prod target`);
}
const count = (target, key) => target.containers.reduce((n, c) => n + c[key].length, 0);

function main(argv) {
  const [cmd, ...args] = argv;
  if (cmd === 'desired') {
    const [root, out] = args;
    if (!root || !out) fail('desired requires <root> <out.json>');
    const desired = desiredBindings(root);
    fs.writeFileSync(out, `${JSON.stringify(desired, null, 2)}\n`);
    for (const t of desired.targets) console.log(`INFO Deployment/${t.deployment}: ${count(t, 'env')} env, ${count(t, 'envFrom')} envFrom declared in ${t.manifest}`);
    return 0;
  }
  if (cmd === 'plan' || cmd === 'verify') {
    const [desiredFile, deployment, liveFile, patchOut] = args;
    if (!desiredFile || !deployment || !liveFile || (cmd === 'plan' && !patchOut)) fail(`${cmd} requires <desired.json> <deployment> <live.json>${cmd === 'plan' ? ' <patch-out.json>' : ''}`);
    const target = targetOf(desiredFile, deployment);
    const { ops, findings, liveOnly } = planDeployment(target, JSON.parse(fs.readFileSync(liveFile, 'utf8')));
    if (cmd === 'plan') {
      fs.writeFileSync(patchOut, `${JSON.stringify(ops, null, 2)}\n`);
      for (const f of findings) console.log(`PLAN Deployment/${deployment} ${f.field}: ${f.detail}`);
      return 0;
    }
    for (const f of findings) console.log(`DRIFT|Deployment/${deployment}|${f.field}|${f.detail}`);
    if (findings.length > 0) return 1;
    console.log(`INFO Deployment/${deployment} bindings match the manifest (${count(target, 'env')} env, ${count(target, 'envFrom')} envFrom; names and references only)`);
    if (liveOnly.length > 0) console.log(`INFO Deployment/${deployment} keeps ${liveOnly.length} live-only env name(s) not declared in the manifest: ${liveOnly.join(', ')}`);
    return 0;
  }
  return fail(`unknown subcommand '${cmd || ''}'`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`FAIL prod-deployment-bindings: ${error.message}`);
    process.exitCode = 1;
  }
}
