#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/bin"

SERVED="ghcr.io/rhanka/radar-api@sha256:$(printf 'b%.0s' {1..64})"
JOBS="ghcr.io/rhanka/radar-api-jobs@sha256:$(printf 'c%.0s' {1..64})"
OLD_DIGEST="ghcr.io/rhanka/radar-api-jobs@sha256:$(printf 'a%.0s' {1..64})"
BACKUP_PINNED="ghcr.io/rhanka/radar-api@sha256:cb2ab4ec8bde643d0b7d0799b7c737f007f1ba7dd2f54392221275e042c22ac8"

cat > "$TMP/bin/make" <<'MAKE_EOF'
#!/usr/bin/env bash
set -euo pipefail
img=""; out=""
for a in "$@"; do
  case "$a" in
    IMAGE_REF=*) img="${a#IMAGE_REF=}" ;;
    RENDER_OUT=*) out="${a#RENDER_OUT=}" ;;
  esac
done
cat > "$out" <<YAML
apiVersion: batch/v1
kind: CronJob
metadata:
  name: radar-refresh-pv
  namespace: radar-immobilier
spec:
  suspend: false
  jobTemplate:
    spec:
      template:
        spec:
          containers:
            - name: refresh-pv
              image: "${img}"
---
apiVersion: batch/v1
kind: CronJob
metadata:
  name: radar-refresh-pending-watchdog
  namespace: radar-immobilier
spec:
  suspend: false
  jobTemplate:
    spec:
      template:
        spec:
          containers:
            - name: refresh-pending-watchdog
              image: "${img}"
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: radar-refresh-keyring
  namespace: radar-immobilier
spec:
  accessModes: [ReadWriteOnce]
  resources: { requests: { storage: 1Gi } }
YAML
MAKE_EOF

cat > "$TMP/bin/kubectl" <<'KUBECTL_EOF'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "$FAKE_CALLS"
while [[ "${1:-}" == -n || "${1:-}" == "--kubeconfig" ]]; do shift 2; done
case "${1:-}" in
  config) printf '%s\n' "${FAKE_APISERVER}" ;;
  create)
    cat <<'YAML'
apiVersion: v1
kind: ConfigMap
metadata:
  name: radar-backup-daily-script
  namespace: radar-immobilier
data:
  backup-daily.cjs: "stub"
YAML
    ;;
  label) cat ;;
  kustomize)
    cat <<'YAML'
apiVersion: v1
kind: ConfigMap
metadata:
  name: immo-mcp-config
  namespace: radar-immobilier
  labels:
    app.kubernetes.io/component: mcp
data:
  IMMO_MCP_SIGNALS_WRITE_ENABLED: "0"
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: radar-immo-mcp
  namespace: radar-immobilier
spec: {}
YAML
    ;;
  auth) printf '%s\n' "${FAKE_CAN_I_SECRETS:-no}" ;;
  diff)
    f="${*: -1}"
    if [[ -n "${FAKE_DIFF_TARGET:-}" && "$f" == *"/${FAKE_DIFF_TARGET}.yaml" ]]; then
      if [[ -n "${FAKE_DIFF_ERR:-}" ]]; then printf '%s\n' "$FAKE_DIFF_ERR" >&2; fi
      if [[ -n "${FAKE_DIFF_FILE:-}" && -s "$FAKE_DIFF_FILE" ]]; then cat "$FAKE_DIFF_FILE"; fi
      exit "${FAKE_DIFF_RC:-1}"
    fi
    ;;
  get)
    kind="${2:-}"; name="${3:-}"
    if [[ "$kind" == "secret" ]]; then
      [[ "$*" == *"-o name"* ]] || { echo "FORBIDDEN secret read format: $*" >&2; exit 99; }
      [[ "$name" != "${FAKE_MISSING_SECRET:-}" ]] || exit 1
      printf 'secret/%s\n' "$name"; exit 0
    fi
    if [[ "$kind" == "deploy" ]]; then
      if [[ "$*" == *"--ignore-not-found -o name" ]]; then
        [[ "$name" == "${FAKE_ABSENT_DEPLOY:-}" ]] || printf 'deployment.apps/%s\n' "$name"
        exit 0
      fi
      # Live bindings mirror the manifests (names + refs only), minus the
      # staged differences below (radar-api unless FAKE_DRIFT_DEPLOY is set).
      FAKE_DEPLOY="$name" node -e '
        const fs = require("fs");
        const target = JSON.parse(fs.readFileSync(process.env.FAKE_DESIRED, "utf8")).targets.find((t) => t.deployment === process.env.FAKE_DEPLOY);
        const staged = (process.env.FAKE_DRIFT_DEPLOY || "radar-api") === process.env.FAKE_DEPLOY;
        const wrongKey = (process.env.FAKE_WRONG_KEY || "").split(":");
        const containers = target.containers.map((c) => {
          let env = c.env;
          if (staged) {
            env = env.filter((e) => e.name !== (process.env.FAKE_DROP_ENV || "")).map((e) => {
              const ref = e.valueFrom && (e.valueFrom.configMapKeyRef || e.valueFrom.secretKeyRef);
              if (ref && wrongKey.length === 2 && e.name === wrongKey[0]) ref.key = wrongKey[1];
              if (ref && e.name === (process.env.FAKE_OPTIONAL_OFF || "")) ref.optional = false;
              if (e.name === (process.env.FAKE_LITERAL || "")) return { name: e.name, value: "LIVE-LITERAL-SENTINEL" };
              return e;
            });
            if (process.env.FAKE_LIVE_ONLY) env.push({ name: process.env.FAKE_LIVE_ONLY, valueFrom: { secretKeyRef: { name: "live-only", key: "k" } } });
          }
          const envFrom = staged && process.env.FAKE_DROP_ENVFROM ? [] : c.envFrom;
          return { name: c.name, image: process.env.FAKE_SERVED, env, envFrom };
        });
        console.log(JSON.stringify({ spec: { template: { spec: { containers } } } }));
      '
      exit 0
    fi
    if [[ "$kind" == "cronjob" ]]; then
      img="${FAKE_BACKUP_PINNED}"
      if [[ "$name" == "radar-refresh-pv" ]]; then img="${FAKE_REFRESH_PV}"; fi
      if [[ "$name" == "radar-refresh-pending-watchdog" ]]; then img="${FAKE_JOBS}"; fi
      if [[ "$*" == *"jsonpath"* ]]; then printf '%s' "$img"; exit 0; fi
      printf '{"spec":{"jobTemplate":{"spec":{"template":{"spec":{"containers":[{"name":"main","image":"%s"}]}}}}}}\n' "$img"
      exit 0
    fi
    ;;
esac
KUBECTL_EOF
chmod +x "$TMP/bin/make" "$TMP/bin/kubectl"

cat > "$TMP/immo.diff" <<'DIFF_EOF'
--- live/ConfigMap/immo-mcp-config
+++ merged/ConfigMap/immo-mcp-config
@@ -1,6 +1,10 @@
 metadata:
+  labels:
+    app.kubernetes.io/component: mcp
   name: immo-mcp-config
 data:
+  IMMO_MCP_SIGNALS_WRITE_ENABLED: "0"
   NODE_OPTIONS: --dns-result-order=ipv4first
DIFF_EOF

node "$ROOT/deploy/ci/prod-deployment-bindings.mjs" desired "$ROOT" "$TMP/desired.json" >/dev/null

run_case() {
  : > "$TMP/calls"
  PATH="$TMP/bin:$PATH" FAKE_CALLS="$TMP/calls" FAKE_APISERVER="https://hlhedx.c1.bhs5.k8s.ovh.net" \
    FAKE_SERVED="$SERVED" FAKE_REFRESH_PV="$JOBS" FAKE_JOBS="$JOBS" EXPECTED_JOBS_IMAGE="$JOBS" FAKE_BACKUP_PINNED="$BACKUP_PINNED" \
    FAKE_DESIRED="$TMP/desired.json" \
    "$@" bash "$ROOT/deploy/ci/check-prod-drift.sh" "$ROOT" > "$TMP/out" 2>&1
}

run_case env FAKE_CAN_I_SECRETS=no
grep -Fq "PASS prod-drift-check: 8/8" "$TMP/out"
grep -Fq "secrets:get=no — Secret existence check skipped" "$TMP/out"
! grep -Eq '\b(apply|patch|replace|delete)\b|get secret' "$TMP/calls"
echo "ok: clean 8/8 check without secrets:get passes and stays read-only"

! run_case env FAKE_DIFF_TARGET=immo-mcp-config FAKE_DIFF_FILE="$TMP/immo.diff" FAKE_DIFF_RC=1
grep -Fq "DRIFT (ConfigMap/immo-mcp-config, metadata.labels" "$TMP/out"
grep -Fq "DRIFT (ConfigMap/immo-mcp-config, data.IMMO_MCP_SIGNALS_WRITE_ENABLED)" "$TMP/out"
echo "ok: ConfigMap drift reports clear (object, field) summary"

run_case env FAKE_CAN_I_SECRETS=no
grep -Fq "INFO Deployment/radar-api bindings match the manifest (36 env, 1 envFrom" "$TMP/out"
grep -Fq "INFO Deployment/radar-immo-mcp bindings match the manifest" "$TMP/out"
grep -Fq "declared env/envFrom bindings live on 3 Deployment(s)" "$TMP/out"
echo "ok: clean run checks the declared bindings of the 3 Deployments the prod CD rolls"

! run_case env FAKE_DROP_ENV=MCP_SIGNAL_SEARCH_ENABLED
grep -Fq "DRIFT (Deployment/radar-api, env.MCP_SIGNAL_SEARCH_ENABLED)" "$TMP/out"
echo "ok: missing receiver binding fails loudly with (Deployment, env.NAME)"

! run_case env FAKE_DROP_ENV=POSTGRES_PASSWORD
grep -Fq "DRIFT (Deployment/radar-api, env.POSTGRES_PASSWORD): absent from live container api (manifest: secretKeyRef radar-db-credentials/POSTGRES_PASSWORD" "$TMP/out"
echo "ok: any declared binding is covered, secret references by name only"

! run_case env FAKE_WRONG_KEY="STRICT_RECEIVER_ARMED:WRONG_KEY"
grep -Fq "DRIFT (Deployment/radar-api, env.STRICT_RECEIVER_ARMED): live configMapKeyRef radar-mcp-receiver/WRONG_KEY" "$TMP/out"
echo "ok: present binding with a wrong key fails loudly with both references"

! run_case env FAKE_OPTIONAL_OFF=MCP_SIGNAL_SEARCH_ENABLED
grep -Fq "DRIFT (Deployment/radar-api, env.MCP_SIGNAL_SEARCH_ENABLED): live configMapKeyRef radar-mcp-receiver/MCP_SIGNAL_SEARCH_ENABLED optional=false differs" "$TMP/out"
echo "ok: optional flag drift fails loudly (same definition as the CD writer)"

! run_case env FAKE_LITERAL=NODE_OPTIONS
grep -Fq "DRIFT (Deployment/radar-api, env.NODE_OPTIONS): live literal (value not printed) differs from manifest literal (value not printed)" "$TMP/out"
! grep -Fq "LIVE-LITERAL-SENTINEL" "$TMP/out"
echo "ok: literal drift is reported without printing any value"

! run_case env FAKE_DROP_ENVFROM=1
grep -Fq "DRIFT (Deployment/radar-api, envFrom.configMapRef/radar-api)" "$TMP/out"
echo "ok: missing envFrom source fails loudly"

! run_case env FAKE_DRIFT_DEPLOY=radar-immo-mcp FAKE_DROP_ENV=IMMO_MCP_DATABASE_NAME
grep -Fq "DRIFT (Deployment/radar-immo-mcp, env.IMMO_MCP_DATABASE_NAME)" "$TMP/out"
echo "ok: the other prod Deployments are covered (radar-immo-mcp)"

run_case env FAKE_LIVE_ONLY=ARTIFACTS_UPLOAD_PAGE_SECRET FAKE_ABSENT_DEPLOY=radar-immo-mcp
grep -Fq "keeps 1 live-only env name(s) not declared in the manifest: ARTIFACTS_UPLOAD_PAGE_SECRET" "$TMP/out"
grep -Fq "INFO Deployment/radar-immo-mcp absent from radar-immobilier" "$TMP/out"
grep -Fq "PASS prod-drift-check" "$TMP/out"
echo "ok: live-only names and an absent Deployment are reported, not counted as drift"

# A check that cannot conclude (manifest without the Deployment document)
# must fail as bindings-check-error, never PASS.
TROOT="$TMP/troot-nodeploy"; mkdir -p "$TROOT/deploy/ci" "$TROOT/deploy/k8s"
for link in ci/backup ci/bascule-preprod ci/kfilter.sh ci/kfilter.jq ci/prod-cd-paths.json cutover k8s/refresh-cronjobs k8s/immo-mcp k8s/50-ui.yaml; do
  ln -s "$ROOT/deploy/$link" "$TROOT/deploy/$link"
done
printf 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: radar-api\n' > "$TROOT/deploy/k8s/30-api.yaml"
! PATH="$TMP/bin:$PATH" FAKE_CALLS="$TMP/calls" FAKE_APISERVER="https://hlhedx.c1.bhs5.k8s.ovh.net" \
  FAKE_SERVED="$SERVED" FAKE_REFRESH_PV="$JOBS" FAKE_JOBS="$JOBS" FAKE_BACKUP_PINNED="$BACKUP_PINNED" \
  FAKE_DESIRED="$TMP/desired.json" FAKE_CAN_I_SECRETS=no \
  bash "$ROOT/deploy/ci/check-prod-drift.sh" "$TROOT" > "$TMP/out" 2>&1
grep -Fq "DRIFT (Deployment/*, bindings-check-error): declared bindings unreadable: FAIL prod-deployment-bindings: expected 1 Deployment/radar-api document, got 0" "$TMP/out"
! grep -Fq "PASS prod-drift-check" "$TMP/out"
echo "ok: unreadable declared bindings fail as bindings-check-error, never PASS"

! run_case env FAKE_REFRESH_PV="$OLD_DIGEST"
grep -Fq "DRIFT (CronJob/radar-refresh-pv," "$TMP/out"
echo "ok: stale refresh CronJob image digest fails loudly"

! run_case env FAKE_CAN_I_SECRETS=yes FAKE_MISSING_SECRET=immo-mcp-signal-writer
grep -Fq "DRIFT (Secret/immo-mcp-signal-writer, metadata.name)" "$TMP/out"
echo "ok: conditional secrets:get=yes checks -o name existence only and flags missing Secret"

! run_case env FAKE_DIFF_TARGET=immo-mcp-config FAKE_DIFF_RC=2 FAKE_DIFF_ERR="Forbidden"
grep -Fq "DRIFT (ConfigMap/immo-mcp-config, kubectl-diff-error)" "$TMP/out"
echo "ok: kubectl diff rc=2 surfaces error loudly"

! run_case env FAKE_APISERVER="https://wrong.example.invalid"
grep -Fq "Wrong cluster" "$TMP/out"
! grep -q 'diff\|get ' "$TMP/calls"
echo "ok: wrong apiserver host fails pre-flight before any get or diff"

printf 'apiVersion: v1\nkind: Secret\nmetadata:\n  name: bad\n' > "$TMP/secret.yaml"
! node "$ROOT/deploy/ci/check-prod-drift-summary.mjs" validate-render Secret bad "$TMP/secret.yaml" >/dev/null 2>&1
printf 'apiVersion: batch/v1\nkind: CronJob\nmetadata:\n  name: cj\nspec:\n  jobTemplate:\n    spec:\n      template:\n        spec:\n          containers:\n            - name: c\n              image: ghcr.io/rhanka/radar-api:latest\n' > "$TMP/latest.yaml"
! node "$ROOT/deploy/ci/check-prod-drift-summary.mjs" validate-render CronJob cj "$TMP/latest.yaml" >/dev/null 2>&1
printf 'apiVersion: batch/v1\nkind: CronJob\nmetadata:\n  name: cj\nspec:\n  jobTemplate:\n    spec:\n      template:\n        spec:\n          containers:\n            - name: c\n              image: ghcr.io/rhanka/radar-api-jobs:latest\n' > "$TMP/latest-jobs.yaml"
! node "$ROOT/deploy/ci/check-prod-drift-summary.mjs" validate-render CronJob cj "$TMP/latest-jobs.yaml" >/dev/null 2>&1
echo "ok: validate-render refuses Secret and :latest image tag"
