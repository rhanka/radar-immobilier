#!/usr/bin/env bash
# Guard: bare OAuth well-known paths must 404 instead of serving the SPA.
#
# Hermetic by default: asserts each shipped radar-ui nginx conf (prod cluster,
# preprod overlay, compose/standalone) 404s `/.well-known/oauth-*` and
# `/.well-known/openid-configuration` instead of falling through to the SPA,
# and that the canonical PRM path stays routed to the MCP service by the
# Ingress (deploy/k8s/41-immo-mcp-ingress.yaml, Exact match).
#
# Live probe (operator use, never in CI):
#   bash deploy/k8s/nginx/check-wellknown-404.sh --probe https://immo.sent-tech.ca
# curls the bare paths (want 404) and the canonical PRM path (want 200 JSON).
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$DIR/../../.." && pwd)"

RULE='location ~ ^/\.well-known/(oauth-|openid-configuration)'

if [[ "${1:-}" == "--probe" ]]; then
  base="${2:?usage: check-wellknown-404.sh --probe https://immo.sent-tech.ca}"
  command -v curl >/dev/null 2>&1 || { echo "FAIL: curl required for --probe" >&2; exit 1; }
  fail=0
  for p in /.well-known/oauth-authorization-server /.well-known/oauth-protected-resource /.well-known/openid-configuration; do
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 "${base}${p}")"
    if [[ "$code" == "404" ]]; then
      echo "ok: live ${p} -> 404"
    else
      echo "FAIL: live ${p} -> ${code} (want 404)" >&2; fail=1
    fi
  done
  prm_body="$(mktemp "${TMPDIR:-/tmp}/wellknown-prm.XXXXXX")"
  prm_code="$(curl -s -o "$prm_body" -w '%{http_code}' --max-time 15 "${base}/.well-known/oauth-protected-resource/mcp")"
  if [[ "$prm_code" == "200" ]] && grep -Fq '"resource"' "$prm_body"; then
    echo "ok: live /.well-known/oauth-protected-resource/mcp -> 200 JSON"
  else
    echo "FAIL: live canonical PRM -> ${prm_code} (want 200 JSON with resource)" >&2; fail=1
  fi
  rm -f "$prm_body"
  exit "$fail"
fi

CONFS=(
  "$ROOT/deploy/k8s/nginx/default.conf"
  "$ROOT/deploy/overlays/preprod/nginx/default.conf"
  "$ROOT/ui/nginx/default.conf"
)
CHECK_INGRESS=1
if [[ $# -gt 0 ]]; then
  CONFS=("$@")
  CHECK_INGRESS=0
fi

fail=0
for conf in "${CONFS[@]}"; do
  if ! grep -Fq "$RULE" "$conf"; then
    echo "FAIL: ${conf} misses the well-known OAuth 404 location" >&2; fail=1; continue
  fi
  block="$(RULE="$RULE" awk 'index($0, ENVIRON["RULE"]) {found = 1} found {print} found && /}/ {exit}' "$conf")"
  if ! printf '%s\n' "$block" | grep -Fq 'return 404;'; then
    echo "FAIL: ${conf} OAuth location block does not return 404" >&2; fail=1; continue
  fi
  if grep -A3 '\.well-known' "$conf" | grep -Fq 'proxy_pass'; then
    echo "FAIL: ${conf} proxies a well-known path (bare OAuth discovery must 404)" >&2; fail=1; continue
  fi
  echo "ok: ${conf} 404s bare /.well-known/oauth-* and openid-configuration"
done
if [[ "$CHECK_INGRESS" -eq 1 ]]; then
  if ! grep -Eq 'path: /\.well-known/oauth-protected-resource/mcp' "$ROOT/deploy/k8s/41-immo-mcp-ingress.yaml"; then
    echo "FAIL: canonical PRM ingress path missing" >&2; fail=1
  else
    echo "ok: ingress routes the canonical PRM path to radar-immo-mcp"
  fi
fi
exit "$fail"
