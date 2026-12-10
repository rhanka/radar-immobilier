#!/usr/bin/env bash
# Hermetic tests for deploy/ci/apply-prod-deployment-bindings.sh.
# A fake kubectl serves canned Deployments and applies the JSON Patch with its
# own implementation; no live cluster is ever touched. No Python.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
SCRIPT="$SCRIPT_DIR/apply-prod-deployment-bindings.sh"

PASS=0 FAIL=0
ok() { PASS=$((PASS + 1)); echo "ok: $1"; }
bad() { FAIL=$((FAIL + 1)); echo "FAIL: $1" >&2; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/bin"

cat > "$TMP/bin/kubectl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
S="${FAKE_KUBECTL_STATE:?}"
# One line per call: the JSON Patch payload is multi-line.
printf '%s\n' "$(printf '%s' "$*" | tr '\n' ' ')" >> "$S/calls.log"
if [[ "$*" == *"config view"* ]]; then
  echo "${FAKE_SERVER:-https://hlhedx.c1.bhs5.k8s.ovh.net:6443}"; exit 0
fi
[[ "${1:-}" == "-n" && "${2:-}" == "radar-immobilier" ]] || { echo "fake kubectl: wrong namespace: $*" >&2; exit 99; }
shift 2
case "$1 $2" in
  "get deploy")
    dep="$3"
    if [[ "$*" == *"--ignore-not-found -o name" ]]; then
      if [[ -f "$S/$dep.json" ]]; then echo "deployment.apps/$dep"; fi
      exit 0
    fi
    [[ "$*" == "get deploy $dep -o json" ]] || { echo "fake kubectl: unexpected get: $*" >&2; exit 99; }
    cat "$S/$dep.json"; exit 0 ;;
  "patch deploy")
    dep="$3"
    [[ "$4" == "--type=json" && "$5" == "-p" ]] || { echo "fake kubectl: unexpected patch form: $*" >&2; exit 99; }
    printf '%s' "$6" > "$S/$dep.patch.json"
    cp "$S/$dep.json" "$S/$dep.prev.json"
    node -e '
      const fs = require("fs");
      const live = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const die = (m) => { console.error("fake kubectl: " + m); process.exit(1); };
      for (const op of JSON.parse(process.argv[2])) {
        const parts = op.path.split("/").slice(1);
        if (parts.slice(0, 4).join("/") !== "spec/template/spec/containers" || !["env", "envFrom"].includes(parts[5])) die("out-of-scope path " + op.path);
        const container = live.spec.template.spec.containers[Number(parts[4])] || die("no container at " + op.path);
        const key = parts[5];
        const rest = parts.slice(6);
        if (op.op === "add" && rest.length === 0) {
          if (container[key] !== undefined) die("whole-array add but " + key + " exists");
          container[key] = op.value;
        } else if (op.op === "add" && rest.length === 1 && rest[0] === "-") {
          if (!Array.isArray(container[key])) die("append to absent " + key + " (RFC 6902 needs the parent)");
          container[key].push(op.value);
        } else if (op.op === "replace" && rest.length === 1 && container[key] && container[key][Number(rest[0])]) {
          container[key][Number(rest[0])] = op.value;
        } else if (op.op === "test" && rest.length >= 2) {
          let at = (container[key] || [])[Number(rest[0])];
          for (const p of rest.slice(1)) at = at === undefined || at === null ? undefined : at[p];
          if (at !== op.value) die("test failed at " + op.path);
        } else die("unsupported operation " + op.op + " " + op.path);
      }
      fs.writeFileSync(process.argv[1], JSON.stringify(live));
    ' "$S/$dep.json" "$6"
    echo "deployment.apps/$dep patched"; exit 0 ;;
  "rollout status")
    dep="${3#deploy/}"
    if [[ "${FAKE_ROLLOUT_FAIL:-}" == "$dep" && ! -f "$S/$dep.undone" ]]; then echo "error: timed out waiting for the condition" >&2; exit 1; fi
    echo "deployment \"$dep\" successfully rolled out"; exit 0 ;;
  "rollout undo")
    dep="${3#deploy/}"
    cp "$S/$dep.prev.json" "$S/$dep.json"; : > "$S/$dep.undone"
    echo "deployment.apps/$dep rolled back"; exit 0 ;;
esac
echo "unexpected kubectl call: $*" >&2
exit 99
EOF
chmod +x "$TMP/bin/kubectl"

node "$SCRIPT_DIR/prod-deployment-bindings.mjs" desired "$ROOT" "$TMP/desired.json" >/dev/null

# Writes one live Deployment per target into the state dir, fully bound, then
# rewritten by the JS expression in $2 (`live` = { <deployment>: object }).
new_state() {
  mkdir -p "$1"
  node -e '
    const fs = require("fs");
    const desired = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const live = {};
    for (const t of desired.targets) {
      live[t.deployment] = { apiVersion: "apps/v1", kind: "Deployment", metadata: { name: t.deployment, namespace: "radar-immobilier" },
        spec: { template: { spec: { containers: t.containers.map((c) => ({ name: c.name, image: "ghcr.io/rhanka/pinned@sha256:" + "b".repeat(64),
          env: JSON.parse(JSON.stringify(c.env)), envFrom: JSON.parse(JSON.stringify(c.envFrom)) })) } } } };
    }
    const api = live["radar-api"].spec.template.spec.containers[0];
    const mcp = live["radar-immo-mcp"].spec.template.spec.containers[0];
    const ui = live["radar-ui"].spec.template.spec.containers[0];
    void api; void mcp; void ui;
    eval(process.argv[3]);
    for (const [name, obj] of Object.entries(live)) fs.writeFileSync(process.argv[2] + "/" + name + ".json", JSON.stringify(obj));
  ' "$TMP/desired.json" "$1" "${2:-}"
}
run() { # <state dir> [VAR=value ...]
  local s="$1"; shift
  env FAKE_KUBECTL_STATE="$s" KUBECTL="$TMP/bin/kubectl" "$@" bash "$SCRIPT" "${TEST_ROOT:-$ROOT}" > "$s/out.txt" 2>&1
}
container() { jq -c ".spec.template.spec.containers[0]" "$1"; }
IS_RECEIVER='(.valueFrom.configMapKeyRef.name // "") == "radar-mcp-receiver"'

# 1. Incident replay: prod radar-api without the receiver bindings of its manifest.
S="$TMP/s1"
new_state "$S" 'api.env = api.env.filter((e) => !(e.valueFrom && e.valueFrom.configMapKeyRef && e.valueFrom.configMapKeyRef.name === "radar-mcp-receiver"));
  api.env.unshift({ name: "LIVE_ONLY_SECRET", valueFrom: { secretKeyRef: { name: "live-only", key: "k" } } });'
before_image="$(container "$S/radar-api.json" | jq -r .image)"
if run "$S" \
  && jq -e 'length == 19 and all(.[]; .op == "add" and (.path | endswith("/env/-")))' "$S/radar-api.patch.json" >/dev/null \
  && container "$S/radar-api.json" | jq -e --arg img "$before_image" "(.image == \$img) and ([.env[] | select($IS_RECEIVER)] | length == 19)
      and any(.env[]; .name == \"MCP_SIGNAL_SEARCH_ENABLED\") and any(.env[]; .name == \"LIVE_ONLY_SECRET\")" >/dev/null \
  && [[ ! -f "$S/radar-ui.patch.json" && ! -f "$S/radar-immo-mcp.patch.json" ]] \
  && grep -Fq "rollout status deploy/radar-api" "$S/calls.log" \
  && grep -Fq "declared bindings verified" "$S/out.txt"; then
  ok "missing manifest bindings reach the live Deployment by name; image and live-only entries kept"
else
  bad "incident replay ($(cat "$S/out.txt"))"
fi

# 2. Everything bound: no patch, no rollout wait.
S="$TMP/s2"; new_state "$S"
if run "$S" && ! ls "$S"/*.patch.json >/dev/null 2>&1 && ! grep -Eq "rollout|patch" "$S/calls.log" \
  && [ "$(grep -c "up-to-date" "$S/out.txt")" = "3" ]; then
  ok "up-to-date Deployments trigger no patch and no rollout"
else
  bad "up-to-date ($(cat "$S/out.txt"))"
fi

# 3. Different entries are replaced in place (never duplicated), on any Deployment.
S="$TMP/s3"
new_state "$S" 'mcp.env.find((e) => e.name === "IMMO_MCP_WORKLOAD_SUB").valueFrom.configMapKeyRef.key = "WRONG_KEY";
  api.env.find((e) => e.name === "NODE_OPTIONS").value = "LIVE-LITERAL-SENTINEL";
  api.env.find((e) => e.name === "MCP_SIGNAL_SEARCH_ENABLED").valueFrom.configMapKeyRef.optional = false;'
if run "$S" \
  && jq -e '[.[] | .op] == ["test", "replace"]' "$S/radar-immo-mcp.patch.json" >/dev/null \
  && jq -e '[.[] | .op] == ["test", "replace", "test", "replace"]' "$S/radar-api.patch.json" >/dev/null \
  && container "$S/radar-immo-mcp.json" | jq -e '[.env[] | select(.name == "IMMO_MCP_WORKLOAD_SUB")] | length == 1 and .[0].valueFrom.configMapKeyRef.key == "STRICT_RECEIVER_WORKLOAD_SUB"' >/dev/null \
  && container "$S/radar-api.json" | jq -e '([.env[] | select(.name == "NODE_OPTIONS")] | length == 1 and .[0].value == "--max-old-space-size=640")
      and ([.env[] | select(.name == "MCP_SIGNAL_SEARCH_ENABLED")] | length == 1 and .[0].valueFrom.configMapKeyRef.optional == true)' >/dev/null \
  && ! grep -Fq "LIVE-LITERAL-SENTINEL" "$S/out.txt"; then
  ok "different reference, optional flag and literal are replaced in place; the live literal is never printed"
else
  bad "replace ($(cat "$S/out.txt"))"
fi

# 4. Container without env and envFrom: one whole-array add each.
S="$TMP/s4"; new_state "$S" 'delete api.env; delete api.envFrom;'
if run "$S" \
  && jq -e 'length == 2 and .[0].op == "add" and (.[0].path | endswith("/containers/0/env")) and (.[0].value | length == 36)
      and (.[1].path | endswith("/containers/0/envFrom")) and .[1].value == [{"configMapRef": {"name": "radar-api"}}]' "$S/radar-api.patch.json" >/dev/null \
  && container "$S/radar-api.json" | jq -e '(.env | length == 36) and (.envFrom | length == 1)' >/dev/null; then
  ok "absent env/envFrom heal with whole-array adds (strict fake accepts)"
else
  bad "absent env ($(cat "$S/out.txt"))"
fi

# 5. A rollout that does not complete is undone and fails the job.
S="$TMP/s5"; new_state "$S" 'api.env = api.env.filter((e) => e.name !== "MCP_SIGNAL_SEARCH_ENABLED");'
cp "$S/radar-api.json" "$S/expected-after-undo.json"
if run "$S" FAKE_ROLLOUT_FAIL=radar-api; then
  bad "failed rollout accepted"
elif grep -Fq "rollout undo deploy/radar-api" "$S/calls.log" && cmp -s "$S/radar-api.json" "$S/expected-after-undo.json" \
  && grep -Fq "restoring the previous pod template" "$S/out.txt" && ! grep -Fq "declared bindings verified" "$S/out.txt"; then
  ok "failed rollout restores the previous pod template and fails loudly"
else
  bad "rollout failure handling ($(cat "$S/out.txt"))"
fi

# 6. Wrong apiserver host: refused before any read or patch.
S="$TMP/s6"; new_state "$S"
if run "$S" FAKE_SERVER="https://wrong.example:6443"; then
  bad "wrong apiserver host accepted"
elif grep -Fq "Wrong cluster" "$S/out.txt" && ! grep -Eq "get deploy|patch" "$S/calls.log"; then
  ok "wrong apiserver host fails pre-flight before get or patch"
else
  bad "wrong host refusal ($(cat "$S/out.txt"))"
fi

# 7. Non-prod namespace: refused before any kubectl call.
S="$TMP/s7"; new_state "$S"
if run "$S" NAMESPACE="radar-immobilier-preprod"; then
  bad "non-prod namespace accepted"
elif grep -Fq "Refusing non-prod namespace" "$S/out.txt" && [[ ! -f "$S/calls.log" ]]; then
  ok "non-prod namespace refused before any kubectl call"
else
  bad "non-prod namespace refusal ($(cat "$S/out.txt"))"
fi

# 8. An absent Deployment (NotFound) is skipped with a warning; the others are reconciled.
S="$TMP/s8"; new_state "$S" 'api.env = api.env.filter((e) => e.name !== "MCP_SIGNAL_SEARCH_ENABLED");'
rm "$S/radar-immo-mcp.json"
if run "$S" && grep -Fq "deploy/radar-immo-mcp absent" "$S/out.txt" \
  && container "$S/radar-api.json" | jq -e 'any(.env[]; .name == "MCP_SIGNAL_SEARCH_ENABLED")' >/dev/null; then
  ok "absent Deployment skipped with a warning, the others reconciled"
else
  bad "absent Deployment ($(cat "$S/out.txt"))"
fi

# 9. A manifest entry the reader does not understand stops before any cluster read.
S="$TMP/s9"; new_state "$S"
FIX="$TMP/root9"; mkdir -p "$FIX/deploy/ci" "$FIX/deploy/cutover" "$FIX/deploy/k8s/immo-mcp"
cp "$ROOT/deploy/ci/prod-cd-paths.json" "$FIX/deploy/ci/"; cp "$ROOT/deploy/cutover/config.json" "$FIX/deploy/cutover/"
cp "$ROOT/deploy/k8s/50-ui.yaml" "$FIX/deploy/k8s/"; cp "$ROOT/deploy/k8s/immo-mcp/40-immo-mcp-http-deploy.yaml" "$FIX/deploy/k8s/immo-mcp/"
sed 's|^\( *\)- name: POSTGRES_HOST$|\1- name: POD_NAME\n\1  valueFrom: { fieldRef: { fieldPath: metadata.name } }\n&|' \
  "$ROOT/deploy/k8s/30-api.yaml" > "$FIX/deploy/k8s/30-api.yaml"
if TEST_ROOT="$FIX" run "$S"; then
  bad "unsupported manifest entry accepted"
elif grep -Fq "unsupported field 'fieldRef'" "$S/out.txt" && ! grep -Fq "get deploy" "$S/calls.log"; then
  ok "unsupported manifest entry refused before any cluster read"
else
  bad "unsupported entry refusal ($(cat "$S/out.txt"))"
fi

# 10. No manifest is ever applied; the operator-owned receiver ConfigMap is out of reach.
if ! grep -Fq "39-mcp-receiver-config" "$SCRIPT" && ! grep -Eq 'KUBECTL" [^|]*\b(apply|create|replace|delete|set)\b' "$SCRIPT" \
  && ! cat "$TMP"/s*/calls.log | grep -Evq '^(config view |-n radar-immobilier (get deploy|patch deploy|rollout status|rollout undo) )'; then
  ok "script only gets, patches and rolls Deployments (no apply, no ConfigMap or Secret access)"
else
  bad "script reaches beyond Deployment get/patch/rollout"
fi

echo "apply-prod-deployment-bindings.test.sh: $PASS passed, $FAIL failed"
[[ "$FAIL" -eq 0 ]]
