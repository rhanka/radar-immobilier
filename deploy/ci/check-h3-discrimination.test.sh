#!/usr/bin/env bash
# Required disabled-state mutations: COPY, expected failure, restore, cmp, pass.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
mkdir -p "$ROOT/tmp"
CASE_ROOT="$(mktemp -d "$ROOT/tmp/h3-discrimination.XXXXXX")"
trap 'rm -rf "$CASE_ROOT"' EXIT
export TMPDIR="$CASE_ROOT"
GOOD="$CASE_ROOT/good.yaml"
CASE="$CASE_ROOT/case.yaml"
bash "$HERE/h3-disabled-fixture.sh" "$CASE_ROOT/repo"
"${KUBECTL:-kubectl}" kustomize --load-restrictor LoadRestrictionsNone "$CASE_ROOT/repo/deploy/overlays/preprod" >"$GOOD"
reject() {
  local mutation="$1" reason="$2" out
  cp "$GOOD" "$CASE"
  sed -i "$mutation" "$CASE"
  if out="$(bash "$HERE/check-h3-preprod-render.sh" "$CASE" 2>&1)"; then echo "FAIL: accepted $reason" >&2; exit 1; fi
  grep -Fq "$reason" <<<"$out" || { echo "$out" >&2; exit 1; }
  echo "ok: rejects $reason"
  cp "$GOOD" "$CASE"
  cmp "$GOOD" "$CASE"
  bash "$HERE/check-h3-preprod-render.sh" "$CASE" >/dev/null
  echo 'ok: restored copy passes; cmp identical'
}
reject 's/ARTIFACTS_CONTROL_MODE: "off"/ARTIFACTS_CONTROL_MODE: validation/' 'expected off: no activation by default'
reject '/automountServiceAccountToken: false/a\      volumes:\n      - name: fixture-credential\n        secret:\n          secretName: fixture-secret' 'credential or volume mount forbidden'
reject '/^        - api\/dist\/artifacts\/content-deny-server.js$/a\        env:\n        - name: FIXTURE_CREDENTIAL\n          value: fixture-only' 'only PORT env allowed'
reject 's#- api/dist/artifacts/content-deny-server.js#- api#' 'exact content-deny command missing'
reject '/^  name: radar-artifact-content-deny$/,/^---$/{s/radar-api:latest/radar-api:other/;}' 'denial image differs from api image'
reject '/^  name: allow-traefik-to-content-deny$/,/^---$/{s/^  - Ingress$/  - Ingress\n  - Egress/;s/^spec:$/spec:\n  egress:\n  - {}/;}' 'egress forbidden on denial ingress policy'
echo 'check-h3-discrimination tests: 6 passed, 0 failed'
