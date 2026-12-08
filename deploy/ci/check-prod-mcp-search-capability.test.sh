#!/usr/bin/env bash
# Hermetic tests for deploy/ci/check-prod-mcp-search-capability.sh.
# Fake kubectl and fake curl; no cluster, no network. No Python.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$SCRIPT_DIR/check-prod-mcp-search-capability.sh"

PASS=0 FAIL=0
ok() { PASS=$((PASS + 1)); echo "ok: $1"; }
bad() { FAIL=$((FAIL + 1)); echo "FAIL: $1" >&2; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/bin"

cat > "$TMP/bin/kubectl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "$FAKE_STATE/kubectl.log"
if [[ "$*" == *"config view"* ]]; then
  echo "${FAKE_SERVER:-https://hlhedx.c1.bhs5.k8s.ovh.net:6443}"; exit 0
fi
if [[ "$*" == "-n radar-immobilier get configmap radar-mcp-receiver --ignore-not-found -o jsonpath={.data.MCP_SIGNAL_SEARCH_ENABLED}" ]]; then
  [[ -z "${FAKE_GET_FAILS:-}" ]] || { echo "Error from server (Forbidden)" >&2; exit 1; }
  printf '%s' "${FAKE_FLAG-1}"; exit 0
fi
echo "unexpected kubectl call: $*" >&2
exit 99
EOF

# Health: the first FAKE_STALE_CALLS answers serve FAKE_STALE_HEALTH, then
# FAKE_HEALTH. Facade: the first FAKE_FACADE_BUSY answers are 503, then FAKE_FACADE.
cat > "$TMP/bin/curl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
url="${*: -1}"
printf '%s\n' "$url" >> "$FAKE_STATE/curl.log"
count() { local n; n="$(cat "$FAKE_STATE/$1" 2>/dev/null || echo 0)"; echo $((n + 1)) > "$FAKE_STATE/$1"; echo "$n"; }
case "$url" in
  https://immo.sent-tech.ca/health)
    if [ "$(count health.n)" -lt "${FAKE_STALE_CALLS:-0}" ]; then printf '%s' "${FAKE_STALE_HEALTH:-}"; else printf '%s' "${FAKE_HEALTH:-}"; fi ;;
  "https://immo.sent-tech.ca/api/v1/mcp/facets/signals/search?city=cd-live-gate")
    if [ "$(count facade.n)" -lt "${FAKE_FACADE_BUSY:-0}" ]; then printf '503'; else printf '%s' "${FAKE_FACADE:-401}"; fi ;;
  *) echo "unexpected curl url: $url" >&2; exit 99 ;;
esac
EOF
chmod +x "$TMP/bin/kubectl" "$TMP/bin/curl"

OPEN='{"status":"ok","sha":"abc","db":{"ok":true},"objectStore":{"ok":true},"capabilities":{"mcpSignalSearch":true}}'
CLOSED='{"status":"degraded","sha":"abc","db":{"ok":false},"objectStore":{"ok":true},"capabilities":{"mcpSignalSearch":false}}'
OLD_IMAGE='{"status":"ok","sha":"abc","db":{"ok":true},"objectStore":{"ok":true}}'

N=0
run() { # VAR=value ... ; output in $OUT, state in $ST
  N=$((N + 1)); ST="$TMP/s$N"; OUT="$ST/out.txt"; mkdir -p "$ST"
  env FAKE_STATE="$ST" KUBECTL="$TMP/bin/kubectl" CURL="$TMP/bin/curl" \
    PROBE_DEADLINE_SECONDS=0 PROBE_INTERVAL_SECONDS=0 "$@" bash "$SCRIPT" > "$OUT" 2>&1
}

if run FAKE_FLAG=1 FAKE_HEALTH="$OPEN" && grep -Fq "PASS mcp-search-capability: served capability open" "$OUT" \
  && grep -Fq "facade answers 401" "$OUT"; then
  ok "flag 1 and served capability open pass"
else bad "open ($(cat "$OUT"))"; fi

if run FAKE_FLAG=1 FAKE_HEALTH="$CLOSED"; then bad "incident state accepted"
elif grep -Fq "MCP search closed in prod" "$OUT" && grep -Fq "search_signals answers signal_capability_unavailable" "$OUT" \
  && ! grep -Fq "PASS" "$OUT"; then
  ok "flag 1 with a closed capability fails the job (incident 2026-11-18)"
else bad "incident state ($(cat "$OUT"))"; fi

if run FAKE_FLAG=0 FAKE_HEALTH="$CLOSED" && grep -Fq "::notice title=MCP search closed by the operator" "$OUT" \
  && grep -Fq "PASS mcp-search-capability: served capability closed, as the operator flag declares" "$OUT"; then
  ok "flag 0 and closed capability pass with a notice (closed recovery stays deployable)"
else bad "closed by operator ($(cat "$OUT"))"; fi

if run FAKE_FLAG= FAKE_HEALTH="$CLOSED" && grep -Fq "PASS mcp-search-capability: served capability closed" "$OUT"; then
  ok "absent ConfigMap or key means closed"
else bad "absent flag ($(cat "$OUT"))"; fi

if run FAKE_FLAG=0 FAKE_HEALTH="$OPEN"; then bad "open against the operator flag accepted"
elif grep -Fq "MCP search open against the operator flag" "$OUT"; then
  ok "flag 0 with an open capability fails the job"
else bad "open against flag ($(cat "$OUT"))"; fi

if run FAKE_FLAG=1 FAKE_HEALTH="$OLD_IMAGE"; then bad "missing capability report accepted"
elif grep -Fq "does not report capabilities.mcpSignalSearch" "$OUT"; then
  ok "an API that does not report the capability fails the job"
else bad "unknown capability ($(cat "$OUT"))"; fi

if run FAKE_FLAG=1 FAKE_HEALTH='<!doctype html><html></html>'; then bad "HTML health accepted"
elif grep -Fq "does not report capabilities.mcpSignalSearch" "$OUT"; then
  ok "a non-JSON /health answer fails the job"
else bad "html health ($(cat "$OUT"))"; fi

if run FAKE_FLAG=1 FAKE_STALE_CALLS=2 FAKE_STALE_HEALTH="$CLOSED" FAKE_HEALTH="$OPEN" FAKE_FACADE_BUSY=2 PROBE_DEADLINE_SECONDS=60 \
  && [ "$(cat "$ST/health.n")" = "3" ] && [ "$(cat "$ST/facade.n")" = "3" ]; then
  ok "stale answers are retried until the deadline (rollout convergence)"
else bad "retry ($(cat "$OUT"))"; fi

if run FAKE_FLAG=1 FAKE_HEALTH="$OPEN" FAKE_FACADE=404; then bad "misrouted facade accepted"
elif grep -Fq "MCP search facade misrouted" "$OUT" && grep -Fq "answered 404" "$OUT"; then
  ok "a facade that does not answer 401 without a credential fails the job"
else bad "facade 404 ($(cat "$OUT"))"; fi

if run FAKE_FLAG=1 FAKE_HEALTH="$OPEN" FAKE_FACADE=503; then bad "unreachable facade accepted"
elif grep -Fq "MCP search facade unreachable" "$OUT"; then
  ok "a facade still unavailable at the deadline fails the job"
else bad "facade 503 ($(cat "$OUT"))"; fi

if run FAKE_FLAG=enabled-SENTINEL FAKE_HEALTH="$OPEN"; then bad "invalid flag accepted"
elif grep -Fq "neither 0 nor 1" "$OUT" && ! grep -Fq "SENTINEL" "$OUT" && [[ ! -f "$ST/curl.log" ]]; then
  ok "an invalid flag value is refused without being printed"
else bad "invalid flag ($(cat "$OUT"))"; fi

if run FAKE_GET_FAILS=1 FAKE_HEALTH="$CLOSED"; then bad "failed ConfigMap read treated as closed"
elif ! grep -Fq "PASS" "$OUT"; then
  ok "a failed ConfigMap read stops the gate (never read as closed)"
else bad "configmap read failure ($(cat "$OUT"))"; fi

if run FAKE_SERVER="https://wrong.example:6443" FAKE_HEALTH="$OPEN"; then bad "wrong apiserver host accepted"
elif grep -Fq "Wrong cluster" "$OUT" && ! grep -Fq "get configmap" "$ST/kubectl.log" && [[ ! -f "$ST/curl.log" ]]; then
  ok "wrong apiserver host refused before any read"
else bad "wrong host ($(cat "$OUT"))"; fi

if run NAMESPACE="radar-immobilier-preprod" FAKE_HEALTH="$OPEN"; then bad "non-prod namespace accepted"
elif grep -Fq "Refusing non-prod namespace" "$OUT" && [[ ! -f "$ST/kubectl.log" ]]; then
  ok "non-prod namespace refused before any call"
else bad "non-prod namespace ($(cat "$OUT"))"; fi

if ! cat "$TMP"/s*/kubectl.log | grep -Evq '^(config view |-n radar-immobilier get configmap radar-mcp-receiver )' \
  && ! grep -F '"$KUBECTL"' "$SCRIPT" | grep -Evq 'config view|get configmap radar-mcp-receiver'; then
  ok "gate is read-only: one ConfigMap key read, no mutation, no Secret"
else bad "gate reaches beyond a ConfigMap read"; fi

echo "check-prod-mcp-search-capability.test.sh: $PASS passed, $FAIL failed"
[[ "$FAIL" -eq 0 ]]
