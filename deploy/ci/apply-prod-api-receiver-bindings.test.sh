#!/usr/bin/env bash
# Hermetic tests for deploy/ci/apply-prod-api-receiver-bindings.sh.
# Uses a fake kubectl that serves a canned Deployment and applies the JSONPatch
# to it; never touches any live cluster. No Python.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
SCRIPT="$SCRIPT_DIR/apply-prod-api-receiver-bindings.sh"

PASS=0 FAIL=0
ok() { PASS=$((PASS + 1)); echo "ok: $1"; }
bad() { FAIL=$((FAIL + 1)); echo "FAIL: $1" >&2; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

PINNED="ghcr.io/rhanka/radar-api@sha256:$(printf 'b%.0s' {1..64})"

# The 17 receiver bindings of deploy/k8s/30-api.yaml:181-216 (key == name).
RECEIVER_NAMES="MCP_SIGNAL_SEARCH_ENABLED STRICT_RECEIVER_ARMED STRICT_RECEIVER_WORKLOAD_SUB STRICT_RECEIVER_WORKLOAD_CLIENT_ID STRICT_RECEIVER_ENVIRONMENT STRICT_RECEIVER_RECEIPT_ISSUER STRICT_RECEIVER_RECEIPT_API_AUDIENCE STRICT_RECEIVER_RECEIPT_WORKLOAD_SUB STRICT_RECEIVER_RECEIPT_WORKLOAD_CLIENT_ID STRICT_RECEIVER_RECEIPT_ENVIRONMENT STRICT_RECEIVER_RECEIPT_ROUTE_PROFILE STRICT_RECEIVER_RECEIPT_SCHEMA_REVISION STRICT_RECEIVER_RECEIPT_POLICY_REVISION STRICT_RECEIVER_API_IMAGE STRICT_RECEIVER_MCP_IMAGE STRICT_RECEIVER_RECEIPT_API_IMAGE STRICT_RECEIVER_RECEIPT_MCP_IMAGE"

mkdir -p "$TMP/bin"
cat > "$TMP/bin/kubectl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
STATE_DIR="${FAKE_KUBECTL_STATE:?}"
printf '%s\n' "$*" >> "$STATE_DIR/calls.log"
if [[ "$*" == *"config view"* ]]; then
  echo "${FAKE_SERVER:-https://hlhedx.c1.bhs5.k8s.ovh.net:6443}"
  exit 0
fi
if [[ "$*" == *"get deploy radar-api -o json"* ]]; then
  cat "$STATE_DIR/live.json"
  exit 0
fi
if [[ "$*" == *"patch deploy radar-api"* ]]; then
  patch_json=""; prev=""
  for arg in "$@"; do
    if [[ "$prev" == "-p" ]]; then patch_json="$arg"; fi
    prev="$arg"
  done
  [[ -n "$patch_json" ]] || { echo "fake kubectl: missing -p payload" >&2; exit 99; }
  printf '%s' "$patch_json" > "$STATE_DIR/patch.json"
  node -e '
    const fs = require("fs");
    const live = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const patch = JSON.parse(process.argv[2]);
    const cs = live.spec.template.spec.containers;
    const c = cs.find((x) => x && x.name === "api");
    if (!c) { console.error("fake kubectl: container api absent"); process.exit(1); }
    for (const op of patch) {
      if (!/^\/spec\/template\/spec\/containers\/[0-9]+\/env(\/([0-9]+|-))?$/.test(op.path)) {
        console.error("fake kubectl: unexpected patch path " + op.path); process.exit(1);
      }
      const m = /\/env(?:\/(\d+|-))?$/.exec(op.path);
      if (op.op === "add" && m[1] === undefined) {
        if (c.env !== undefined) { console.error("fake kubectl: whole-array env add but env present"); process.exit(1); }
        if (!Array.isArray(op.value)) { console.error("fake kubectl: whole-array env add needs an array"); process.exit(1); }
        c.env = op.value;
      }
      else if (op.op === "add" && m[1] === "-") {
        if (!Array.isArray(c.env)) { console.error("fake kubectl: cannot append to absent env (RFC 6902 needs the parent)"); process.exit(1); }
        c.env.push(op.value);
      }
      else if (op.op === "replace") {
        if (!Array.isArray(c.env)) { console.error("fake kubectl: cannot replace in absent env"); process.exit(1); }
        c.env[Number(m[1])] = op.value;
      }
      else { console.error("fake kubectl: unexpected op " + op.op); process.exit(1); }
    }
    fs.writeFileSync(process.argv[1], JSON.stringify(live));
  ' "$STATE_DIR/live.json" "$patch_json"
  echo "deployment.apps/radar-api patched"
  exit 0
fi
if [[ "$*" == *"rollout status deploy/radar-api"* ]]; then
  echo 'deployment "radar-api" successfully rolled out'
  exit 0
fi
echo "unexpected kubectl call: $*" >&2
exit 99
EOF
chmod +x "$TMP/bin/kubectl"

write_live() { # $1 = state dir; stdin = env JSON array, or the literal ABSENT for no env field
  local dir="$1"
  node -e '
    const fs = require("fs");
    const raw = fs.readFileSync(0, "utf8").trim();
    const container = { name: "api", image: process.env.PINNED };
    if (raw !== "ABSENT") container.env = JSON.parse(raw);
    fs.writeFileSync(process.argv[1] + "/live.json", JSON.stringify({
      apiVersion: "apps/v1", kind: "Deployment",
      metadata: { name: "radar-api", namespace: "radar-immobilier" },
      spec: { template: { spec: { containers: [ container ] } } },
    }));
  ' "$dir" < /dev/stdin
}

receiver_env_json() {
  node -e '
    const names = process.env.RECEIVER_NAMES.trim().split(/\s+/);
    console.log(JSON.stringify(names.map((n) => ({ name: n,
      valueFrom: { configMapKeyRef: { name: "radar-mcp-receiver", key: n, optional: true } } }))));
  '
}

export PINNED RECEIVER_NAMES

# 1. Happy path: missing bindings are merged by name, image untouched, no apply.
S1="$TMP/s1"; mkdir -p "$S1"
node -e 'console.log(JSON.stringify([
  { name: "POSTGRES_USER", valueFrom: { secretKeyRef: { name: "radar-db-credentials", key: "POSTGRES_USER" } } },
  { name: "NODE_OPTIONS", value: "--max-old-space-size=640" },
]))' | write_live "$S1"
if FAKE_KUBECTL_STATE="$S1" KUBECTL="$TMP/bin/kubectl" bash "$SCRIPT" "$ROOT" >"$S1/out.txt" 2>&1; then
  check="$(node -e '
    const fs = require("fs");
    const patch = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const live = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
    const names = process.env.RECEIVER_NAMES.trim().split(/\s+/);
    const c = live.spec.template.spec.containers.find((x) => x.name === "api");
    const badPath = patch.some((op) => !/^\/spec\/template\/spec\/containers\/[0-9]+\/env(\/([0-9]+|-))?$/.test(op.path));
    const touchesImage = JSON.stringify(patch).includes("\"image\"");
    const missing = names.filter((n) => !c.env.some((e) => e.name === n &&
      e.valueFrom && e.valueFrom.configMapKeyRef && e.valueFrom.configMapKeyRef.key === n));
    const imageKept = c.image === process.env.PINNED;
    const secretsKept = c.env.some((e) => e.name === "POSTGRES_USER") && c.env.some((e) => e.name === "NODE_OPTIONS");
    console.log(JSON.stringify({ ops: patch.length, badPath, touchesImage,
      missing: missing.length, imageKept, secretsKept }));
  ' "$S1/patch.json" "$S1/live.json")"
  if [ "$(echo "$check" | jq -r '.badPath')" = "false" ] \
    && [ "$(echo "$check" | jq -r '.touchesImage')" = "false" ] \
    && [ "$(echo "$check" | jq -r '.missing')" = "0" ] \
    && [ "$(echo "$check" | jq -r '.imageKept')" = "true" ] \
    && [ "$(echo "$check" | jq -r '.secretsKept')" = "true" ] \
    && grep -Fq "image untouched" "$S1/out.txt" \
    && grep -Fq "rollout status" "$S1/calls.log" \
    && ! grep -Fq "apply" "$S1/calls.log"; then
    ok "merges missing bindings by name, image untouched, no apply ($(echo "$check" | jq -c '{ops}') )"
  else
    bad "happy path result ($check; $(cat "$S1/out.txt"))"
  fi
else
  bad "happy path exit ($(cat "$S1/out.txt"))"
fi

# 2. Up-to-date: no patch call, still verifies and reports.
S2="$TMP/s2"; mkdir -p "$S2"
{ receiver_env_json | node -e '
    const fs = require("fs");
    const recv = JSON.parse(fs.readFileSync(0, "utf8"));
    recv.push({ name: "NODE_OPTIONS", value: "--max-old-space-size=640" });
    console.log(JSON.stringify(recv));
  '; } | write_live "$S2"
if FAKE_KUBECTL_STATE="$S2" KUBECTL="$TMP/bin/kubectl" bash "$SCRIPT" "$ROOT" >"$S2/out.txt" 2>&1 \
  && [[ ! -f "$S2/patch.json" ]] \
  && grep -Fq "up-to-date" "$S2/out.txt" \
  && grep -Fq "rollout status" "$S2/calls.log"; then
  ok "up-to-date deployment triggers no patch"
else
  bad "up-to-date ($(cat "$S2/out.txt" 2>/dev/null))"
fi

# 3. Drifted binding value is replaced (not duplicated), image still untouched.
S3="$TMP/s3"; mkdir -p "$S3"
{ receiver_env_json | node -e '
    const fs = require("fs");
    const recv = JSON.parse(fs.readFileSync(0, "utf8"));
    console.log(JSON.stringify(recv.filter((e) => e.name !== "MCP_SIGNAL_SEARCH_ENABLED")
      .concat([{ name: "MCP_SIGNAL_SEARCH_ENABLED",
        valueFrom: { configMapKeyRef: { name: "radar-mcp-receiver", key: "WRONG_KEY", optional: true } } }])));
  '; } | write_live "$S3"
if FAKE_KUBECTL_STATE="$S3" KUBECTL="$TMP/bin/kubectl" bash "$SCRIPT" "$ROOT" >"$S3/out.txt" 2>&1 \
  && [ "$(jq '[.[] | select(.op=="replace")] | length' "$S3/patch.json")" = "1" ] \
  && jq -e '[.[] | select(.op=="replace")] | .[0].path | test("/env/")' "$S3/patch.json" >/dev/null \
  && ! grep -Fq '"image"' "$S3/patch.json" \
  && [ "$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).spec.template.spec.containers[0].env.filter((e)=>e.name==="MCP_SIGNAL_SEARCH_ENABLED").length)' "$S3/live.json")" = "1" ]; then
  ok "drifted binding replaced in place, never duplicated"
else
  bad "drifted replace ($(cat "$S3/out.txt" 2>/dev/null))"
fi

# 4. Wrong apiserver host fails pre-flight before any get or patch.
S4="$TMP/s4"; mkdir -p "$S4"
echo '{}' > "$S4/live.json"
if FAKE_KUBECTL_STATE="$S4" FAKE_SERVER="https://wrong.example:6443" KUBECTL="$TMP/bin/kubectl" bash "$SCRIPT" "$ROOT" >"$S4/out.txt" 2>&1; then
  bad "wrong apiserver host accepted"
elif [[ ! -f "$S4/patch.json" ]] && grep -Fq "Wrong cluster" "$S4/out.txt" \
  && ! grep -Fq "get deploy" "$S4/calls.log"; then
  ok "wrong apiserver host fails pre-flight before get or patch"
else
  bad "wrong host refusal ($(cat "$S4/out.txt"))"
fi

# 5. Non-prod namespace is refused.
S5="$TMP/s5"; mkdir -p "$S5"
if FAKE_KUBECTL_STATE="$S5" NAMESPACE="radar-immobilier-preprod" KUBECTL="$TMP/bin/kubectl" bash "$SCRIPT" "$ROOT" >"$S5/out.txt" 2>&1; then
  bad "non-prod namespace accepted"
elif [[ ! -f "$S5/patch.json" ]] && grep -Fq "Refusing non-prod namespace" "$S5/out.txt"; then
  ok "non-prod namespace refused before any kubectl call"
else
  bad "non-prod namespace refusal ($(cat "$S5/out.txt"))"
fi

# 6. The receiver ConfigMap manifest is never referenced for apply.
if ! grep -Fq "39-mcp-receiver-config" "$SCRIPT" && ! grep -Eq "apply\s+(-f|k)" "$SCRIPT"; then
  ok "script never applies any manifest (no 39 reference, no apply)"
else
  bad "script references a manifest apply"
fi

# 7. Container without any env field: single whole-array add, strict fake applies it.
S7="$TMP/s7"; mkdir -p "$S7"
echo "ABSENT" | write_live "$S7"
if FAKE_KUBECTL_STATE="$S7" KUBECTL="$TMP/bin/kubectl" bash "$SCRIPT" "$ROOT" >"$S7/out.txt" 2>&1 \
  && [ "$(jq -r 'length' "$S7/patch.json")" = "1" ] \
  && jq -e '.[0].op == "add" and .[0].path == "/spec/template/spec/containers/0/env" and (.[0].value | length == 17)' "$S7/patch.json" >/dev/null \
  && [ "$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).spec.template.spec.containers[0].env.length)' "$S7/live.json")" = "17" ]; then
  ok "absent env field heals with one whole-array add (strict fake accepts)"
else
  bad "absent env ($(cat "$S7/out.txt" 2>/dev/null))"
fi

# 8. Reordered object keys in live env: field compare sees no drift, no patch.
S8="$TMP/s8"; mkdir -p "$S8"
{ receiver_env_json | node -e '
    const fs = require("fs");
    const recv = JSON.parse(fs.readFileSync(0, "utf8"));
    const reordered = recv.map((e) => ({ valueFrom: { configMapKeyRef:
      { optional: e.valueFrom.configMapKeyRef.optional, key: e.valueFrom.configMapKeyRef.key, name: e.valueFrom.configMapKeyRef.name } }, name: e.name }));
    console.log(JSON.stringify(reordered));
  '; } | write_live "$S8"
if FAKE_KUBECTL_STATE="$S8" KUBECTL="$TMP/bin/kubectl" bash "$SCRIPT" "$ROOT" >"$S8/out.txt" 2>&1 \
  && [[ ! -f "$S8/patch.json" ]] \
  && grep -Fq "up-to-date" "$S8/out.txt"; then
  ok "reordered keys trigger no patch (field-by-field compare)"
else
  bad "reordered keys ($(cat "$S8/out.txt" 2>/dev/null))"
fi

# 9. Manifest without MCP_SIGNAL_SEARCH_ENABLED is refused before any patch.
S9="$TMP/s9"; mkdir -p "$S9/root/deploy/k8s"
grep -v "MCP_SIGNAL_SEARCH_ENABLED" "$ROOT/deploy/k8s/30-api.yaml" > "$S9/root/deploy/k8s/30-api.yaml"
node -e 'console.log(JSON.stringify([{ name: "NODE_OPTIONS", value: "--max-old-space-size=640" }]))' | write_live "$S9"
if FAKE_KUBECTL_STATE="$S9" KUBECTL="$TMP/bin/kubectl" bash "$SCRIPT" "$S9/root" >"$S9/out.txt" 2>&1; then
  bad "manifest without MCP_SIGNAL_SEARCH_ENABLED accepted"
elif [[ ! -f "$S9/patch.json" ]] && grep -Fq "MCP_SIGNAL_SEARCH_ENABLED absent" "$S9/out.txt"; then
  ok "manifest without MCP_SIGNAL_SEARCH_ENABLED refused before patch"
else
  bad "signal refusal ($(cat "$S9/out.txt" 2>/dev/null))"
fi

# 10. Optional flag drift is replaced in place, never duplicated.
S10="$TMP/s10"; mkdir -p "$S10"
{ receiver_env_json | node -e '
    const fs = require("fs");
    const recv = JSON.parse(fs.readFileSync(0, "utf8"));
    recv[0].valueFrom.configMapKeyRef.optional = false;
    console.log(JSON.stringify(recv));
  '; } | write_live "$S10"
if FAKE_KUBECTL_STATE="$S10" KUBECTL="$TMP/bin/kubectl" bash "$SCRIPT" "$ROOT" >"$S10/out.txt" 2>&1 \
  && [ "$(jq '[.[] | select(.op=="replace")] | length' "$S10/patch.json")" = "1" ] \
  && [ "$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).spec.template.spec.containers[0].env.filter((e)=>e.name==="MCP_SIGNAL_SEARCH_ENABLED").length)' "$S10/live.json")" = "1" ]; then
  ok "optional drift replaced in place, never duplicated"
else
  bad "optional drift ($(cat "$S10/out.txt" 2>/dev/null))"
fi

echo "apply-prod-api-receiver-bindings.test.sh: $PASS passed, $FAIL failed"
[[ "$FAIL" -eq 0 ]]
