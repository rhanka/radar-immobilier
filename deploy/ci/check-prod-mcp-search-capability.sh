#!/usr/bin/env bash
# Post-deploy live gate (prod CD) for the MCP signal-search capability.
#
# After a rollout, the served API must report the capability state the
# operator declared in ConfigMap radar-mcp-receiver:
#   MCP_SIGNAL_SEARCH_ENABLED=1   -> /health capabilities.mcpSignalSearch true
#   0, key absent, ConfigMap absent -> false
# A mismatch fails the job. Flag 1 with a closed capability is the incident of
# 2026-11-18: every search_signals call answered signal_capability_unavailable
# (API 503 capability_unavailable) for three weeks and no job reported it.
# Flag 0 with an open capability is the mirror case (API not restarted after
# the operator closed the flag).
#
# /health carries the predicate the facade itself uses for its 503
# (api/src/routes/mcp-signal-search-capability.ts), so the gate needs no
# credential. The token-based A2 probe (tools/make/artefacts-delivery-probe.sh)
# stays the operator qualification; this gate repeats its unauthenticated
# facade assertion (401) on the public prod path.
#
# Read-only: one get on a non-secret ConfigMap key and two public GETs. It
# never changes the flag and never restarts a pod: activation and closure stay
# operator acts (docs/runbooks/uimcp-6h-search-signals-activation.md).
set -euo pipefail

NAMESPACE="${NAMESPACE:-radar-immobilier}"
KUBECTL="${KUBECTL:-kubectl}"
CURL="${CURL:-curl}"
PUBLIC_HOST="${PUBLIC_HOST:-immo.sent-tech.ca}"
DEADLINE_SECONDS="${PROBE_DEADLINE_SECONDS:-120}"
INTERVAL_SECONDS="${PROBE_INTERVAL_SECONDS:-5}"
RUNBOOK='docs/runbooks/uimcp-6h-search-signals-activation.md'

[[ "$NAMESPACE" == "radar-immobilier" ]] \
  || { echo "::error::Refusing non-prod namespace '${NAMESPACE}'" >&2; exit 1; }
[[ "$PUBLIC_HOST" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ ]] \
  || { echo "::error::Invalid public host '${PUBLIC_HOST}'" >&2; exit 1; }

DEFAULT_HOST='hlhedx.c1.bhs5.k8s.ovh.net'
expected="${EXPECTED_KUBE_APISERVER_HOST_PROD:-${EXPECTED_KUBE_APISERVER_HOST:-$DEFAULT_HOST}}"
server="$("$KUBECTL" config view --minify -o jsonpath='{.clusters[0].cluster.server}')"
host="${server#*://}"; host="${host%%/*}"; host="${host%%:*}"
if [ "$host" != "$expected" ]; then
  echo "::error title=Wrong cluster — MCP search capability gate refused::apiserver host '${host:-<none>}' != '${expected}'." >&2
  exit 1
fi

# Operator intent. Only NotFound means absent; any other failure stops here.
flag="$("$KUBECTL" -n "$NAMESPACE" get configmap radar-mcp-receiver --ignore-not-found \
  -o jsonpath='{.data.MCP_SIGNAL_SEARCH_ENABLED}')"
case "$flag" in
  1) intent=true ;;
  0|'') intent=false ;;
  *) echo "::error title=MCP search capability gate::radar-mcp-receiver MCP_SIGNAL_SEARCH_ENABLED is neither 0 nor 1 (value not printed)" >&2; exit 1 ;;
esac

deadline=$(( $(date +%s) + DEADLINE_SECONDS ))
expired() { [ "$(date +%s)" -ge "$deadline" ]; }

# Served state. Read from the body whatever the status: /health answers 503 on
# a dependency blip and still carries the capability. Retried until the
# deadline: the public path needs a moment to reach the freshly rolled pods.
health_url="https://${PUBLIC_HOST}/health"
while :; do
  body="$("$CURL" -sS --max-time 10 "$health_url" 2>/dev/null || true)"
  served="$(printf '%s' "$body" | jq -r 'if (.capabilities.mcpSignalSearch | type) == "boolean"
    then (.capabilities.mcpSignalSearch | tostring) else "unknown" end' 2>/dev/null || echo unknown)"
  [ "$served" != "$intent" ] || break
  if expired; then
    if [ "$served" = unknown ]; then
      echo "::error title=MCP search capability unverified::${health_url} does not report capabilities.mcpSignalSearch (unreachable, or an API image older than this gate). Operator flag: ${flag:-absent}." >&2
    elif [ "$intent" = true ]; then
      echo "::error title=MCP search closed in prod::radar-mcp-receiver sets MCP_SIGNAL_SEARCH_ENABLED=1 but the served API reports the capability closed: search_signals answers signal_capability_unavailable. Check the Deployment/radar-api binding (apply-prod-deployment-bindings.sh), then restart the API as an operator act (${RUNBOOK})." >&2
    else
      echo "::error title=MCP search open against the operator flag::radar-mcp-receiver does not set MCP_SIGNAL_SEARCH_ENABLED=1 but the served API reports the capability open. The API was not restarted after the flag changed: closure is an operator act (${RUNBOOK})." >&2
    fi
    exit 1
  fi
  sleep "$INTERVAL_SECONDS"
done

# Facade reachability on the public path, same assertion as the A2 probe: the
# scoped route answers 401 without a credential (never a 404 or an SPA page).
facade_url="https://${PUBLIC_HOST}/api/v1/mcp/facets/signals/search?city=cd-live-gate"
while :; do
  code="$("$CURL" -sS -o /dev/null --max-time 10 -w '%{http_code}' "$facade_url" 2>/dev/null || true)"
  case "$code" in
    401) break ;;
    ''|000|429|5??)
      if expired; then
        echo "::error title=MCP search facade unreachable::${facade_url%%\?*} answered '${code:-none}' without a credential until the deadline (expected 401)." >&2
        exit 1
      fi
      sleep "$INTERVAL_SECONDS" ;;
    *)
      echo "::error title=MCP search facade misrouted::${facade_url%%\?*} answered ${code} without a credential (expected 401)." >&2
      exit 1 ;;
  esac
done

if [ "$intent" = true ]; then
  verdict="open, as the operator flag declares"
else
  verdict="closed, as the operator flag declares (search_signals answers signal_capability_unavailable until the operator activates it: ${RUNBOOK})"
  echo "::notice title=MCP search closed by the operator::radar-mcp-receiver does not set MCP_SIGNAL_SEARCH_ENABLED=1; the served API is closed accordingly."
fi
echo "PASS mcp-search-capability: served capability ${verdict}; facade answers 401 without a credential (${PUBLIC_HOST})"
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  echo "### MCP search capability gate PASSED — ${verdict}" >> "$GITHUB_STEP_SUMMARY"
fi
