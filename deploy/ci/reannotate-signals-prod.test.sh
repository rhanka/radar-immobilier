#!/usr/bin/env bash
# Hermetic tests for deploy/ci/reannotate-signals-prod.sh and its workflow/template.
# Uses a fake kubectl stub; never touches any cluster or ~/.kube/config.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
SCRIPT="$SCRIPT_DIR/reannotate-signals-prod.sh"
TMPL="$SCRIPT_DIR/reannotate-signals-prod.tmpl.yaml"
WF="$ROOT/.github/workflows/reannotate-signals-prod.yml"

PASS=0 FAIL=0
ok() { PASS=$((PASS + 1)); echo "ok: $1"; }
bad() { FAIL=$((FAIL + 1)); echo "FAIL: $1" >&2; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

make_fake_kubectl() {
  local dir="$1"
  mkdir -p "$dir"
  cat > "$dir/kubectl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
STATE_DIR="${FAKE_KUBECTL_STATE:?}"
if [[ "$*" == *"config view"* ]]; then
  echo "${FAKE_SERVER:-https://hlhedx.c1.bhs5.k8s.ovh.net:6443}"
  exit 0
fi
if [[ "$*" == *"auth can-i create jobs.batch"* ]]; then
  echo "${FAKE_CAN_CREATE:-yes}"
  exit 0
fi
if [[ "$*" == *"get cronjob radar-refresh-pv"* ]]; then
  echo "cronjob.batch/radar-refresh-pv"
  exit 0
fi
if [[ "$*" == *"create job "* && "$*" == *"--from=cronjob/radar-refresh-pv"* ]]; then
  cat "$STATE_DIR/base-job.json"
  exit 0
fi
if [[ "$*" == *"create -f "* ]]; then
  for arg in "$@"; do last="$arg"; done
  cp "$last" "$STATE_DIR/created-job.json"
  echo "job.batch/radar-reannotate-prod-test created"
  exit 0
fi
if [[ "$*" == *"get job "* ]]; then
  cat "$STATE_DIR/job-status.json"
  exit 0
fi
if [[ "$*" == *"logs job/"* ]]; then
  cat "$STATE_DIR/job.log"
  exit 0
fi
echo "unexpected kubectl call: $*" >&2
exit 99
EOF
  chmod +x "$dir/kubectl"
}

write_base_job() {
  local out="$1" mode="${2:-two-step}" fb_provider="${3:-openai}" fb_model="${4:-gpt-6.2-astra}" classify_model="${5:-gpt-6.2-astra}" fb_max_docs="${6:-300}" fb_concurrency="${7:-2}"
  local cap_env=""
  if [[ "$fb_max_docs" != "__unset__" ]]; then
    cap_env+=",
              { \"name\": \"REFRESH_FALLBACK_MAX_DOCUMENTS\", \"value\": \"${fb_max_docs}\" }"
  fi
  if [[ "$fb_concurrency" != "__unset__" ]]; then
    cap_env+=",
              { \"name\": \"REFRESH_FALLBACK_CONCURRENCY\", \"value\": \"${fb_concurrency}\" }"
  fi
  cat > "$out" <<EOF
{
  "apiVersion": "batch/v1",
  "kind": "Job",
  "metadata": { "name": "radar-reannotate-prod-test", "namespace": "radar-immobilier" },
  "spec": {
    "backoffLimit": 0,
    "template": {
      "metadata": { "labels": { "app.kubernetes.io/instance": "radar-refresh-pv" } },
      "spec": {
        "restartPolicy": "Never",
        "containers": [
          {
            "name": "refresh-pv",
            "image": "ghcr.io/rhanka/radar-api@sha256:0000000000000000000000000000000000000000000000000000000000000000",
            "command": ["/usr/bin/flock", "-n", "/keyring/runtime/.refresh.lock", "node", "dist/scripts/refresh-pv.js", "--all"],
            "env": [
              { "name": "REFRESH_SINGLE_PASS", "value": "0" },
              { "name": "REFRESH_CLASSIFY_MODE", "value": "${mode}" },
              { "name": "REFRESH_CLASSIFY_PROVIDER", "value": "openai" },
              { "name": "REFRESH_CLASSIFY_MODEL", "value": "${classify_model}" },
              { "name": "REFRESH_CLASSIFY_REASONING_EFFORT", "value": "low" },
              { "name": "REFRESH_CLASSIFY_FALLBACK_PROVIDER", "value": "${fb_provider}" },
              { "name": "REFRESH_CLASSIFY_FALLBACK_MODEL", "value": "${fb_model}" },
              { "name": "REFRESH_CLASSIFY_FALLBACK_REASONING_EFFORT", "value": "low" }${cap_env}
            ]
          }
        ]
      }
    }
  }
}
EOF
}

make_fake_kubectl "$TMP/bin"

# 1. Dry-run happy path: derives Job from radar-refresh-pv, injects REANNOTATION_SINCE_DAYS=30
# and PIPELINE_RUN_ID, prints per-city summary and traceability fields.
S1="$TMP/s1"; mkdir -p "$S1"
write_base_job "$S1/base-job.json"
echo '{"status":{"conditions":[{"type":"Complete","status":"True"}]}}' > "$S1/job-status.json"
cat > "$S1/job.log" <<'EOF'
{"kind":"signal-reannotation","mode":"dry-run","pipelineRunId":"prod-reannotate-30d-run1","promptId":"v2","promptSha256":"34df2dd7da379699ed8cefcc1dac07010f5618519fbdd7eb9c33d3d77e0ddc50","sinceDays":30,"since":"2026-10-20T00:00:00.000Z","candidates":5,"candidatesByCity":{"brossard":2,"salaberry-de-valleyfield":3},"processed":5,"classified":4,"written":0,"skippedManual":1,"skippedUnchanged":0,"refused":1,"failed":0,"classes":{"pertinent":2,"a_surveiller":1,"ecarte":1},"failures":[],"fallback":{"maxDocuments":300,"concurrency":2,"documents":0,"refused":0,"peakInFlight":0}}
EOF

if FAKE_KUBECTL_STATE="$S1" KUBECTL="$TMP/bin/kubectl" GITHUB_STEP_SUMMARY="$S1/summary.md" \
    PIPELINE_RUN_ID="prod-reannotate-30d-run1" REANNOTATION_MODE="dry-run" REANNOTATION_SINCE_DAYS="30" \
    REANNOTATION_POLL_SECONDS="0" bash "$SCRIPT" >"$S1/out.txt" 2>&1 \
  && jq -e '
      .spec.ttlSecondsAfterFinished == 86400
      and .spec.template.metadata.labels["app.kubernetes.io/instance"] == "radar-reannotate-signals"
      and (.spec.template.spec.containers[0].command == ["/usr/bin/flock","-n","/keyring/runtime/.refresh.lock","node","dist/scripts/reannotate-signals.js","--dry-run"])
      and ((.spec.template.spec.containers[0].env | map(select(.name == "REANNOTATION_SINCE_DAYS")) | .[0].value) == "30")
      and ((.spec.template.spec.containers[0].env | map(select(.name == "PIPELINE_RUN_ID")) | .[0].value) == "prod-reannotate-30d-run1")
      and ((.spec.template.spec.containers[0].env | map(select(.name == "REFRESH_FALLBACK_MAX_DOCUMENTS")) | length) == 1)
      and ((.spec.template.spec.containers[0].env | map(select(.name == "REFRESH_FALLBACK_MAX_DOCUMENTS")) | .[0].value) == "300")
      and ((.spec.template.spec.containers[0].env | map(select(.name == "REFRESH_FALLBACK_CONCURRENCY")) | length) == 1)
      and ((.spec.template.spec.containers[0].env | map(select(.name == "REFRESH_FALLBACK_CONCURRENCY")) | .[0].value) == "2")
    ' "$S1/created-job.json" >/dev/null \
  && grep -Fq 'prod-reannotate-30d-run1' "$S1/summary.md" \
  && grep -Fq '34df2dd7da379699ed8cefcc1dac07010f5618519fbdd7eb9c33d3d77e0ddc50' "$S1/summary.md" \
  && grep -Fq 'Plafond repli' "$S1/summary.md" \
  && grep -Fq '| `brossard` | 2 |' "$S1/summary.md" \
  && grep -Fq '| `salaberry-de-valleyfield` | 3 |' "$S1/summary.md" \
  && grep -Fq '| Refusés (priorité humaine) | 1 |' "$S1/summary.md"; then
  ok "dry-run derives Job from radar-refresh-pv, pins fallback cap 300/2, and renders per-city + traceability summary"
else
  bad "dry-run happy path ($(cat "$S1/out.txt"))"
fi

# 2. Apply mode passes --apply.
S2="$TMP/s2"; mkdir -p "$S2"
write_base_job "$S2/base-job.json"
echo '{"status":{"conditions":[{"type":"Complete","status":"True"}]}}' > "$S2/job-status.json"
cat > "$S2/job.log" <<'EOF'
{"kind":"signal-reannotation","mode":"apply","pipelineRunId":"prod-reannotate-30d-run2","promptId":"v2","promptSha256":"34df2dd7da379699ed8cefcc1dac07010f5618519fbdd7eb9c33d3d77e0ddc50","sinceDays":30,"since":"2026-10-20T00:00:00.000Z","candidates":2,"candidatesByCity":{"longueuil":2},"processed":2,"classified":2,"written":2,"skippedManual":0,"skippedUnchanged":0,"refused":0,"failed":0,"classes":{"pertinent":1,"a_surveiller":1,"ecarte":0},"failures":[]}
EOF
if FAKE_KUBECTL_STATE="$S2" KUBECTL="$TMP/bin/kubectl" GITHUB_STEP_SUMMARY="$S2/summary.md" \
    PIPELINE_RUN_ID="prod-reannotate-30d-run2" REANNOTATION_MODE="apply" REANNOTATION_SINCE_DAYS="30" \
    REANNOTATION_POLL_SECONDS="0" bash "$SCRIPT" >"$S2/out.txt" 2>&1 \
  && jq -e '.spec.template.spec.containers[0].command[-1] == "--apply"' "$S2/created-job.json" >/dev/null; then
  ok "apply mode passes --apply and succeeds cleanly"
else
  bad "apply mode ($(cat "$S2/out.txt"))"
fi

# 3. Refuses CronJob with REFRESH_CLASSIFY_MODE=off before creating any Job.
S3="$TMP/s3"; mkdir -p "$S3"
write_base_job "$S3/base-job.json" "off"
if FAKE_KUBECTL_STATE="$S3" KUBECTL="$TMP/bin/kubectl" REANNOTATION_MODE="dry-run" bash "$SCRIPT" >"$S3/out.txt" 2>&1; then
  bad "off classify mode on CronJob was accepted"
elif [[ ! -f "$S3/created-job.json" ]] && grep -Fq "CronJob contract mismatch" "$S3/out.txt"; then
  ok "refuses CronJob with REFRESH_CLASSIFY_MODE=off before creating Job"
else
  bad "off mode refusal ($(cat "$S3/out.txt"))"
fi

# 4. Refuses CronJob with a fallback other than openai/gpt-6.2-astra (gemini-4-hydrogen revert, former
#    Muse Wonder, Flash) or stale gpt-6-astra before creating any Job.
S4="$TMP/s4"; mkdir -p "$S4"
write_base_job "$S4/base-job.json" "two-step" "muse" "muse-wonder-1.0"
if FAKE_KUBECTL_STATE="$S4" KUBECTL="$TMP/bin/kubectl" REANNOTATION_MODE="dry-run" bash "$SCRIPT" >"$S4/out.txt" 2>&1; then
  bad "muse fallback on CronJob was accepted"
elif [[ ! -f "$S4/created-job.json" ]] && grep -Fq "CronJob contract mismatch" "$S4/out.txt"; then
  ok "refuses CronJob with muse fallback before creating Job"
else
  bad "muse fallback refusal ($(cat "$S4/out.txt"))"
fi

S4a="$TMP/s4a"; mkdir -p "$S4a"
write_base_job "$S4a/base-job.json" "two-step" "gemini" "gemini-3.8-flash"
if FAKE_KUBECTL_STATE="$S4a" KUBECTL="$TMP/bin/kubectl" REANNOTATION_MODE="dry-run" bash "$SCRIPT" >"$S4a/out.txt" 2>&1; then
  bad "gemini-3.8-flash fallback on CronJob was accepted"
elif [[ ! -f "$S4a/created-job.json" ]] && grep -Fq "CronJob contract mismatch" "$S4a/out.txt"; then
  ok "refuses CronJob with gemini-3.8-flash fallback before creating Job"
else
  bad "gemini-3.8-flash fallback refusal ($(cat "$S4a/out.txt"))"
fi

S4b="$TMP/s4b"; mkdir -p "$S4b"
write_base_job "$S4b/base-job.json" "two-step" "openai" "gpt-6.2-astra" "gpt-6-astra"
if FAKE_KUBECTL_STATE="$S4b" KUBECTL="$TMP/bin/kubectl" REANNOTATION_MODE="dry-run" bash "$SCRIPT" >"$S4b/out.txt" 2>&1; then
  bad "stale gpt-6-astra on CronJob was accepted"
elif [[ ! -f "$S4b/created-job.json" ]] && grep -Fq "CronJob contract mismatch" "$S4b/out.txt"; then
  ok "refuses CronJob with stale gpt-6-astra before creating Job"
else
  bad "stale gpt-6-astra refusal ($(cat "$S4b/out.txt"))"
fi

S4h="$TMP/s4h"; mkdir -p "$S4h"
write_base_job "$S4h/base-job.json" "two-step" "gemini" "gemini-4-hydrogen"
if FAKE_KUBECTL_STATE="$S4h" KUBECTL="$TMP/bin/kubectl" REANNOTATION_MODE="dry-run" bash "$SCRIPT" >"$S4h/out.txt" 2>&1; then
  bad "reverted gemini-4-hydrogen fallback on CronJob was accepted"
elif [[ ! -f "$S4h/created-job.json" ]] && grep -Fq "CronJob contract mismatch" "$S4h/out.txt"; then
  ok "refuses CronJob reverted to gemini-4-hydrogen fallback before creating Job"
else
  bad "gemini-4-hydrogen revert refusal ($(cat "$S4h/out.txt"))"
fi

# 4c-4f. Refuses CronJob without REFRESH_FALLBACK_MAX_DOCUMENTS=300 and REFRESH_FALLBACK_CONCURRENCY=2.
for spec in \
  "s4c:__unset__:2:missing REFRESH_FALLBACK_MAX_DOCUMENTS" \
  "s4d:10:2:stale REFRESH_FALLBACK_MAX_DOCUMENTS=10" \
  "s4e:300:__unset__:missing REFRESH_FALLBACK_CONCURRENCY" \
  "s4f:300:1:stale REFRESH_FALLBACK_CONCURRENCY=1"; do
  IFS=':' read -r key max_docs conc label <<< "$spec"
  dir="$TMP/$key"; mkdir -p "$dir"
  write_base_job "$dir/base-job.json" "two-step" "openai" "gpt-6.2-astra" "gpt-6.2-astra" "$max_docs" "$conc"
  if FAKE_KUBECTL_STATE="$dir" KUBECTL="$TMP/bin/kubectl" REANNOTATION_MODE="dry-run" bash "$SCRIPT" >"$dir/out.txt" 2>&1; then
    bad "CronJob with ${label} was accepted"
  elif [[ ! -f "$dir/created-job.json" ]] && grep -Fq "CronJob contract mismatch" "$dir/out.txt"; then
    ok "refuses CronJob with ${label} before creating Job"
  else
    bad "${label} refusal ($(cat "$dir/out.txt"))"
  fi
done

# 5. Refuses wrong apiserver host before creating any Job.
S5="$TMP/s5"; mkdir -p "$S5"
write_base_job "$S5/base-job.json"
if FAKE_KUBECTL_STATE="$S5" FAKE_SERVER="https://wrong.example:6443" KUBECTL="$TMP/bin/kubectl" bash "$SCRIPT" >"$S5/out.txt" 2>&1; then
  bad "wrong apiserver host accepted"
elif [[ ! -f "$S5/created-job.json" ]] && grep -Fq "Wrong cluster" "$S5/out.txt"; then
  ok "wrong apiserver host fails pre-flight before Job creation"
else
  bad "wrong host refusal ($(cat "$S5/out.txt"))"
fi

# 6. Refuses invalid REANNOTATION_SINCE_DAYS and invalid mode.
S6="$TMP/s6"; mkdir -p "$S6"
if FAKE_KUBECTL_STATE="$S6" KUBECTL="$TMP/bin/kubectl" REANNOTATION_SINCE_DAYS="0" bash "$SCRIPT" >"$S6/out.txt" 2>&1; then
  bad "sinceDays=0 accepted"
else
  ok "invalid REANNOTATION_SINCE_DAYS=0 refused"
fi
if FAKE_KUBECTL_STATE="$S6" KUBECTL="$TMP/bin/kubectl" REANNOTATION_MODE="purge" bash "$SCRIPT" >"$S6/out.txt" 2>&1; then
  bad "invalid mode accepted"
else
  ok "invalid REANNOTATION_MODE refused"
fi
for bad_max in "0" "" "abc" "100001"; do
  if FAKE_KUBECTL_STATE="$S6" KUBECTL="$TMP/bin/kubectl" REFRESH_FALLBACK_MAX_DOCUMENTS="$bad_max" bash "$SCRIPT" >"$S6/out.txt" 2>&1; then
    bad "invalid REFRESH_FALLBACK_MAX_DOCUMENTS='${bad_max}' accepted"
  else
    ok "invalid REFRESH_FALLBACK_MAX_DOCUMENTS='${bad_max}' refused"
  fi
done
for bad_conc in "0" "" "abc" "17"; do
  if FAKE_KUBECTL_STATE="$S6" KUBECTL="$TMP/bin/kubectl" REFRESH_FALLBACK_CONCURRENCY="$bad_conc" bash "$SCRIPT" >"$S6/out.txt" 2>&1; then
    bad "invalid REFRESH_FALLBACK_CONCURRENCY='${bad_conc}' accepted"
  else
    ok "invalid REFRESH_FALLBACK_CONCURRENCY='${bad_conc}' refused"
  fi
done

# 7. Workflow contract checks: workflow_dispatch only, environment: production, dry-run default, v* tag guard (not main), fallback cap 300/2.
RUNBOOK="$ROOT/docs/runbooks/prod-promotion.md"
if grep -Fq 'workflow_dispatch:' "$WF" \
  && ! grep -Eq '^[[:space:]]+(push|pull_request|schedule):' "$WF" \
  && grep -Fq 'environment: production' "$WF" \
  && grep -Fq 'default: dry-run' "$WF" \
  && grep -Fq "if: startsWith(github.ref, 'refs/tags/v')" "$WF" \
  && grep -Fq 'bash deploy/ci/require-main-ancestry.sh' "$WF" \
  && ! grep -Fq "refs/heads/main" "$WF" \
  && grep -Fq 'deploy/ci/reannotate-signals-prod.tmpl.yaml' "$WF" \
  && grep -Fq 'REFRESH_FALLBACK_MAX_DOCUMENTS: "300"' "$WF" \
  && grep -Fq 'REFRESH_FALLBACK_CONCURRENCY: "2"' "$WF" \
  && grep -Fq 'dist/scripts/reannotate-signals.js' "$TMPL" \
  && grep -Fq 'REFRESH_FALLBACK_MAX_DOCUMENTS' "$TMPL" \
  && grep -Fq '${REFRESH_FALLBACK_MAX_DOCUMENTS:-300}' "$TMPL" \
  && grep -Fq 'REFRESH_FALLBACK_CONCURRENCY' "$TMPL" \
  && grep -Fq '${REFRESH_FALLBACK_CONCURRENCY:-2}' "$TMPL" \
  && grep -Fq 'gh workflow run reannotate-signals-prod.yml --ref vX.Y.Z -f mode=dry-run -f since_days=30' "$RUNBOOK"; then
  ok "workflow contract: manual-only, environment: production, dry-run default, v* tag guard (not main), fallback cap 300/2, runbook aligned"
else
  bad "workflow contract check failed"
fi

# 8. Guard semantics: accepts refs/tags/v* and rejects refs/heads/main or non-v tags.
if node -e '
  const fs = require("fs");
  const wf = fs.readFileSync(process.argv[1], "utf8");
  const m = wf.match(/^\s*if:\s*(.+)$/m);
  if (!m) process.exit(1);
  const expr = m[1].trim();
  if (expr !== "startsWith(github.ref, \x27refs/tags/v\x27)") process.exit(2);
  const evalGuard = (ref) => ref.startsWith("refs/tags/v");
  if (!evalGuard("refs/tags/v1.2.24") || !evalGuard("refs/tags/v2.0.0")) process.exit(3);
  if (evalGuard("refs/heads/main") || evalGuard("refs/tags/release-1") || evalGuard("")) process.exit(4);
' "$WF"; then
  ok "tag guard accepts refs/tags/v* and rejects refs/heads/main and non-v tags"
else
  bad "tag guard semantics check failed"
fi

# 9. Failed Job (e.g. SQL 57014 with no JSON report) exits non-zero cleanly once Job is terminal.
S9="$TMP/s9"; mkdir -p "$S9"
write_base_job "$S9/base-job.json"
echo '{"status":{"conditions":[{"type":"Failed","status":"True"}]}}' > "$S9/job-status.json"
cat > "$S9/job.log" <<'EOF'
reannotate-signals: failed { causeCode: '57014' }
EOF
if FAKE_KUBECTL_STATE="$S9" KUBECTL="$TMP/bin/kubectl" GITHUB_STEP_SUMMARY="$S9/summary.md" \
    PIPELINE_RUN_ID="prod-reannotate-30d-fail" REANNOTATION_MODE="apply" REANNOTATION_SINCE_DAYS="30" \
    REANNOTATION_POLL_SECONDS="0" bash "$SCRIPT" >"$S9/out.txt" 2>&1; then
  bad "failed Job unexpectedly succeeded"
elif grep -Fq "Missing reannotation report" "$S9/out.txt"; then
  ok "failed Job exits non-zero cleanly after reaching Failed=True"
else
  bad "failed Job handling ($(cat "$S9/out.txt"))"
fi

# 10. Writer lock contract: acquires lock before running Job and always releases via release-lock (never unlock).
if node -e '
  const fs = require("fs");
  const wf = fs.readFileSync(process.argv[1], "utf8");
  if (/action:\s*unlock\b/.test(wf)) process.exit(1);
  const lockIdx = wf.indexOf("action: lock");
  const runIdx = wf.indexOf("bash deploy/ci/reannotate-signals-prod.sh");
  const releaseIdx = wf.indexOf("action: release-lock");
  if (!(lockIdx >= 0 && runIdx > lockIdx && releaseIdx > runIdx)) process.exit(2);
  const tail = wf.slice(runIdx);
  if (!/if:\s*always\(\)\s*&&\s*env\.CUTOVER_LOCK_RUN\s*!=\s*\x27\x27/.test(tail)) process.exit(3);
' "$WF"; then
  ok "workflow acquires prod writer lock before Job and releases via if: always() && env.CUTOVER_LOCK_RUN != '' + release-lock"
else
  bad "workflow writer lock release contract failed"
fi

echo "reannotate-signals-prod.test.sh: $PASS passed, $FAIL failed"
[[ "$FAIL" -eq 0 ]]
