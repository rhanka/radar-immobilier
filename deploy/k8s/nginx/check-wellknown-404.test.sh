#!/usr/bin/env bash
# Hermetic tests for deploy/k8s/nginx/check-wellknown-404.sh.
# No docker, no network, no Python.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
SCRIPT="$SCRIPT_DIR/check-wellknown-404.sh"

PASS=0 FAIL=0
ok() { PASS=$((PASS + 1)); echo "ok: $1"; }
bad() { FAIL=$((FAIL + 1)); echo "FAIL: $1" >&2; }

TMP="$(mktemp -d "${TMPDIR:-/tmp}/wellknown-404-test.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

# 1. The three shipped confs plus the canonical PRM ingress pass.
if bash "$SCRIPT" >"$TMP/real.txt" 2>&1 \
  && grep -Fq "deploy/k8s/nginx/default.conf 404s bare" "$TMP/real.txt" \
  && grep -Fq "deploy/overlays/preprod/nginx/default.conf 404s bare" "$TMP/real.txt" \
  && grep -Fq "ui/nginx/default.conf 404s bare" "$TMP/real.txt" \
  && grep -Fq "ingress routes the canonical PRM path" "$TMP/real.txt"; then
  ok "shipped confs 404 bare well-known OAuth paths and keep the canonical PRM"
else
  bad "shipped confs ($(cat "$TMP/real.txt"))"
fi

# 2. A conf without the 404 location fails.
printf 'server {\n  location / {\n    try_files $uri $uri/ /index.html;\n  }\n}\n' > "$TMP/no-rule.conf"
if bash "$SCRIPT" "$TMP/no-rule.conf" >"$TMP/norule.txt" 2>&1; then
  bad "conf without the 404 location accepted"
elif grep -Fq "misses the well-known OAuth 404 location" "$TMP/norule.txt"; then
  ok "conf without the 404 location refused"
else
  bad "missing-rule refusal ($(cat "$TMP/norule.txt"))"
fi

# 3. A conf that proxies a well-known path fails even with the rule present.
{
  printf 'server {\n'
  printf '  location ~ ^/\\.well-known/(oauth-|openid-configuration) {\n    return 404;\n  }\n'
  printf '  location /.well-known/ {\n    proxy_pass http://radar-api:3000;\n  }\n'
  printf '}\n'
} > "$TMP/proxy.conf"
if bash "$SCRIPT" "$TMP/proxy.conf" >"$TMP/proxy.txt" 2>&1; then
  bad "well-known proxy_pass accepted"
elif grep -Fq "proxies a well-known path" "$TMP/proxy.txt"; then
  ok "well-known proxy_pass refused"
else
  bad "proxy refusal ($(cat "$TMP/proxy.txt"))"
fi

# 4. A conf with the rule but a non-404 body fails.
{
  printf 'server {\n'
  printf '  location ~ ^/\\.well-known/(oauth-|openid-configuration) {\n    return 200;\n  }\n'
  printf '}\n'
} > "$TMP/noreturn.conf"
if bash "$SCRIPT" "$TMP/noreturn.conf" >"$TMP/noreturn.txt" 2>&1; then
  bad "well-known rule without return 404 accepted"
elif grep -Fq "does not return 404" "$TMP/noreturn.txt"; then
  ok "well-known rule without return 404 refused"
else
  bad "return-404 refusal ($(cat "$TMP/noreturn.txt"))"
fi

echo "check-wellknown-404.test.sh: $PASS passed, $FAIL failed"
[[ "$FAIL" -eq 0 ]]
