#!/usr/bin/env bash
# Production CD reconcile for Deployment env/envFrom bindings.
#
# The prod CD rolls Deployments by image only, so a binding added to a prod
# manifest never reached the live pod template (incident 2026-11-18: the
# MCP_SIGNAL_SEARCH_ENABLED binding of deploy/k8s/30-api.yaml stayed out of
# prod for three weeks). This step makes every env/envFrom entry declared in
# the prod manifests reach the live Deployments at deploy time, or fails.
#
# Source of truth: the manifests themselves (deploy/ci/prod-deployment-bindings.mjs
# reads the Deployments of deploy/cutover/config.json `required` from the
# manifest declared in deploy/ci/prod-cd-paths.json). No second binding list.
#
# Prod safety:
#   - JSON Patch on env/envFrom entries only, matched by name; the image and
#     every other field stay untouched; no manifest is applied;
#   - additive: a live-only entry (secret references bound out of band) is kept;
#   - the operator-owned ConfigMap radar-mcp-receiver is never applied, so
#     binding a flag is not an activation (the operator value decides);
#   - a rollout that does not complete is undone (the previous template is
#     restored) and the job fails;
#   - names and ConfigMap/Secret references only: no value is read or printed.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="${1:-$(cd "$SCRIPT_DIR/../.." && pwd)}"
NAMESPACE="${NAMESPACE:-radar-immobilier}"
KUBECTL="${KUBECTL:-kubectl}"
ROLLOUT_TIMEOUT="${ROLLOUT_TIMEOUT:-180s}"
BINDINGS="$SCRIPT_DIR/prod-deployment-bindings.mjs"

[[ "$NAMESPACE" == "radar-immobilier" ]] \
  || { echo "::error::Refusing non-prod namespace '${NAMESPACE}'" >&2; exit 1; }

DEFAULT_HOST='hlhedx.c1.bhs5.k8s.ovh.net'
expected="${EXPECTED_KUBE_APISERVER_HOST_PROD:-${EXPECTED_KUBE_APISERVER_HOST:-$DEFAULT_HOST}}"
server="$("$KUBECTL" config view --minify -o jsonpath='{.clusters[0].cluster.server}')"
host="${server#*://}"; host="${host%%/*}"; host="${host%%:*}"
if [ "$host" != "$expected" ]; then
  echo "::error title=Wrong cluster — Deployment bindings apply refused::apiserver host '${host:-<none>}' != '${expected}'." >&2
  exit 1
fi

tmp="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/prod-deployment-bindings.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

# Declared bindings, parsed from the manifests. Any entry the reader does not
# understand stops here, before the first cluster read.
node "$BINDINGS" desired "$ROOT" "$tmp/desired.json"

# Second, independent guard on the patch the reader produced: env/envFrom
# entries only, add/replace (plus the identity test of a replace).
PATCH_SCOPE='all(.[]; (.op == "add" or .op == "replace" or .op == "test")
  and (.path | test("^/spec/template/spec/containers/[0-9]+/(env|envFrom)(/([0-9]+|-)(/(name|configMapRef/name|secretRef/name))?)?$")))'

mapfile -t deployments < <(jq -r '.targets[].deployment' "$tmp/desired.json")
[ "${#deployments[@]}" -gt 0 ] || { echo "::error::no prod Deployment target resolved" >&2; exit 1; }

for dep in "${deployments[@]}"; do
  # Only NotFound means absent (radar-immo-mcp is bootstrapped out of band);
  # any other lookup failure stops the release.
  found="$("$KUBECTL" -n "$NAMESPACE" get deploy "$dep" --ignore-not-found -o name)"
  if [ -z "$found" ]; then
    echo "::warning title=Deployment absent::deploy/${dep} absent from ${NAMESPACE} — no binding to reconcile"
    continue
  fi
  "$KUBECTL" -n "$NAMESPACE" get deploy "$dep" -o json > "$tmp/$dep.live.json"
  node "$BINDINGS" plan "$tmp/desired.json" "$dep" "$tmp/$dep.live.json" "$tmp/$dep.patch.json"
  changes="$(jq '[.[] | select(.op != "test")] | length' "$tmp/$dep.patch.json")"
  if [ "$changes" -eq 0 ]; then
    echo "bindings up-to-date on deploy/${dep} in ${NAMESPACE} (image untouched)"
  else
    if ! jq -e "$PATCH_SCOPE" "$tmp/$dep.patch.json" >/dev/null; then
      echo "::error title=Deployment bindings patch refused::patch for deploy/${dep} leaves the env/envFrom scope" >&2
      exit 1
    fi
    "$KUBECTL" -n "$NAMESPACE" patch deploy "$dep" --type=json -p "$(cat "$tmp/$dep.patch.json")"
    echo "bindings merged on deploy/${dep} in ${NAMESPACE} (${changes} entries, image untouched)"
    if ! "$KUBECTL" -n "$NAMESPACE" rollout status "deploy/$dep" --timeout="$ROLLOUT_TIMEOUT"; then
      echo "::error title=Deployment bindings rollout failed::deploy/${dep} did not roll out with the declared bindings; restoring the previous pod template" >&2
      "$KUBECTL" -n "$NAMESPACE" rollout undo "deploy/$dep" \
        || echo "::error title=Deployment bindings undo failed::deploy/${dep} keeps the failed template; operator action required" >&2
      "$KUBECTL" -n "$NAMESPACE" rollout status "deploy/$dep" --timeout="$ROLLOUT_TIMEOUT" || true
      exit 1
    fi
  fi
  # Post-merge verification on a fresh read: every declared entry is live.
  "$KUBECTL" -n "$NAMESPACE" get deploy "$dep" -o json > "$tmp/$dep.verify.json"
  if ! node "$BINDINGS" verify "$tmp/desired.json" "$dep" "$tmp/$dep.verify.json"; then
    echo "::error title=Deployment bindings verification failed::deploy/${dep} still differs from its manifest after the merge" >&2
    exit 1
  fi
done

echo "declared bindings verified on the prod Deployments in ${NAMESPACE}"
