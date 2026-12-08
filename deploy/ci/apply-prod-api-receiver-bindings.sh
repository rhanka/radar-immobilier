#!/usr/bin/env bash
# Production CD reconcile for the radar-api receiver env bindings.
#
# Merges the operator-owned receiver env entries rendered in
# deploy/k8s/30-api.yaml (MCP_SIGNAL_SEARCH_ENABLED + STRICT_RECEIVER_*, all
# sourced from ConfigMap/radar-mcp-receiver) into the LIVE prod Deployment
# radar-api, matched by env NAME. The container image is never touched, no
# manifest is applied, and the receiver ConfigMap itself is never applied
# (operator-owned; its versioned value stays inert until the activation
# runbook runs).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="${1:-$(cd "$SCRIPT_DIR/../.." && pwd)}"
NAMESPACE="${NAMESPACE:-radar-immobilier}"
KUBECTL="${KUBECTL:-kubectl}"

[[ "$NAMESPACE" == "radar-immobilier" ]] \
  || { echo "::error::Refusing non-prod namespace '${NAMESPACE}'" >&2; exit 1; }

DEFAULT_HOST='hlhedx.c1.bhs5.k8s.ovh.net'
expected="${EXPECTED_KUBE_APISERVER_HOST_PROD:-${EXPECTED_KUBE_APISERVER_HOST:-$DEFAULT_HOST}}"
server="$("$KUBECTL" config view --minify -o jsonpath='{.clusters[0].cluster.server}')"
host="${server#*://}"; host="${host%%/*}"; host="${host%%:*}"
if [ "$host" != "$expected" ]; then
  echo "::error title=Wrong cluster — receiver bindings apply refused::apiserver host '${host:-<none>}' != '${expected}'." >&2
  exit 1
fi

tmp="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/prod-api-receiver-bindings.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

# Desired bindings, parsed from the manifest (names + valueFrom refs only —
# never values). Only entries sourced from ConfigMap radar-mcp-receiver.
node -e '
  const fs = require("fs");
  const text = fs.readFileSync(process.argv[1], "utf8");
  const lines = text.split("\n");
  const desired = [];
  for (let i = 0; i < lines.length; i++) {
    const name = /^\s+- name: (\S+)\s*$/.exec(lines[i] || "");
    if (!name) continue;
    const next = (lines[i + 1] || "").trim();
    const ref = /^valueFrom: \{\s*configMapKeyRef: \{\s*name: radar-mcp-receiver,\s*key: (\S+?),\s*optional: (true|false)\s*\}\s*\}$/.exec(next);
    if (!ref) continue;
    desired.push({ name: name[1], valueFrom: { configMapKeyRef: {
      name: "radar-mcp-receiver", key: ref[1], optional: ref[2] === "true" } } });
  }
  if (desired.length === 0) {
    process.stderr.write("apply-prod-api-receiver-bindings: no radar-mcp-receiver bindings parsed from 30-api.yaml\n");
    process.exit(1);
  }
  const names = desired.map((e) => e.name);
  if (new Set(names).size !== names.length) {
    process.stderr.write("apply-prod-api-receiver-bindings: duplicate env names in 30-api.yaml\n");
    process.exit(1);
  }
  if (!desired.some((e) => e.name === "MCP_SIGNAL_SEARCH_ENABLED")) {
    process.stderr.write("apply-prod-api-receiver-bindings: MCP_SIGNAL_SEARCH_ENABLED absent from parsed 30-api.yaml bindings\n");
    process.exit(1);
  }
  fs.writeFileSync(process.argv[2], JSON.stringify(desired, null, 2) + "\n");
' "$ROOT/deploy/k8s/30-api.yaml" "$tmp/desired.json"

"$KUBECTL" -n "$NAMESPACE" get deploy radar-api -o json > "$tmp/live.json"

# JSONPatch: add missing entries, replace drifted ones. Image is out of scope.
node -e '
  const fs = require("fs");
  const desired = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const live = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
  const containers = (live.spec && live.spec.template && live.spec.template.spec && live.spec.template.spec.containers) || [];
  const idx = containers.findIndex((c) => c && c.name === "api");
  if (idx < 0) {
    process.stderr.write("apply-prod-api-receiver-bindings: container api not found in live Deployment\n");
    process.exit(1);
  }
  const hasEnv = Array.isArray(containers[idx].env);
  const liveEnv = hasEnv ? containers[idx].env : [];
  const sameEntry = (a, b) => a.name === b.name
    && (a.valueFrom && a.valueFrom.configMapKeyRef && a.valueFrom.configMapKeyRef.name)
      === (b.valueFrom && b.valueFrom.configMapKeyRef && b.valueFrom.configMapKeyRef.name)
    && (a.valueFrom && a.valueFrom.configMapKeyRef && a.valueFrom.configMapKeyRef.key)
      === (b.valueFrom && b.valueFrom.configMapKeyRef && b.valueFrom.configMapKeyRef.key)
    && (a.valueFrom && a.valueFrom.configMapKeyRef && a.valueFrom.configMapKeyRef.optional)
      === (b.valueFrom && b.valueFrom.configMapKeyRef && b.valueFrom.configMapKeyRef.optional);
  const patch = [];
  if (!hasEnv) {
    patch.push({ op: "add", path: `/spec/template/spec/containers/${idx}/env`, value: desired });
  } else {
    for (const want of desired) {
      const at = liveEnv.findIndex((e) => e && e.name === want.name);
      if (at < 0) {
        patch.push({ op: "add", path: `/spec/template/spec/containers/${idx}/env/-`, value: want });
      } else if (!sameEntry(liveEnv[at], want)) {
        patch.push({ op: "replace", path: `/spec/template/spec/containers/${idx}/env/${at}`, value: want });
      }
    }
  }
  const pathOk = /^\/spec\/template\/spec\/containers\/[0-9]+\/env(\/([0-9]+|-))?$/;
  for (const op of patch) {
    if ((op.op !== "add" && op.op !== "replace") || !pathOk.test(op.path)) {
      process.stderr.write("apply-prod-api-receiver-bindings: refused out-of-scope patch path " + op.path + "\n");
      process.exit(1);
    }
  }
  fs.writeFileSync(process.argv[3], JSON.stringify(patch, null, 2) + "\n");
' "$tmp/desired.json" "$tmp/live.json" "$tmp/patch.json"

if [ "$(jq 'length' "$tmp/patch.json")" -eq 0 ]; then
  count="$(jq 'length' "$tmp/desired.json")"
  echo "receiver bindings up-to-date on deploy/radar-api in ${NAMESPACE} (${count} entries, image untouched)"
else
  # Fail-closed: the patch may only touch env entries, never the image.
  if grep -Fq '"image"' "$tmp/patch.json"; then
    echo "::error title=receiver bindings patch refused::patch touches image (out of scope)" >&2
    exit 1
  fi
  ops="$(jq 'length' "$tmp/patch.json")"
  "$KUBECTL" -n "$NAMESPACE" patch deploy radar-api --type=json -p "$(cat "$tmp/patch.json")"
  echo "receiver bindings merged on deploy/radar-api in ${NAMESPACE} (${ops} patch ops, image untouched)"
fi

"$KUBECTL" -n "$NAMESPACE" rollout status deploy/radar-api --timeout=180s

# Post-merge verification: every desired binding present with the manifest ref.
"$KUBECTL" -n "$NAMESPACE" get deploy radar-api -o json > "$tmp/verify.json"
node -e '
  const fs = require("fs");
  const desired = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const live = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
  const containers = (live.spec && live.spec.template && live.spec.template.spec && live.spec.template.spec.containers) || [];
  const c = containers.find((x) => x && x.name === "api") || {};
  const liveEnv = Array.isArray(c.env) ? c.env : [];
  const sameEntry = (a, b) => a.name === b.name
    && (a.valueFrom && a.valueFrom.configMapKeyRef && a.valueFrom.configMapKeyRef.name)
      === (b.valueFrom && b.valueFrom.configMapKeyRef && b.valueFrom.configMapKeyRef.name)
    && (a.valueFrom && a.valueFrom.configMapKeyRef && a.valueFrom.configMapKeyRef.key)
      === (b.valueFrom && b.valueFrom.configMapKeyRef && b.valueFrom.configMapKeyRef.key)
    && (a.valueFrom && a.valueFrom.configMapKeyRef && a.valueFrom.configMapKeyRef.optional)
      === (b.valueFrom && b.valueFrom.configMapKeyRef && b.valueFrom.configMapKeyRef.optional);
  const missing = desired.filter((want) => {
    const got = liveEnv.find((e) => e && e.name === want.name);
    return !got || !sameEntry(got, want);
  }).map((e) => e.name);
  if (missing.length > 0) {
    process.stderr.write("apply-prod-api-receiver-bindings: post-merge verification failed, missing/drifted: " + missing.join(", ") + "\n");
    process.exit(1);
  }
' "$tmp/desired.json" "$tmp/verify.json"

echo "receiver bindings verified on deploy/radar-api in ${NAMESPACE}"
