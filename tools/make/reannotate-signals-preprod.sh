#!/usr/bin/env bash
# Reuse the suspended refresh's image, credentials, resource limits and shared writer lock.
set -euo pipefail
: "${KUBECONFIG:?Set an explicit dedicated preprod kubeconfig}"
if [[ "$(realpath "$KUBECONFIG")" == "$HOME/.kube/config" ]]; then
  echo 'The default kubeconfig is forbidden' >&2; exit 1
fi
mode="${REANNOTATION_MODE:-dry-run}"
case "$mode" in dry-run|apply) ;; *) echo 'Expected dry-run or apply' >&2; exit 1;; esac
operation=reannotate
args=("--$mode")
fallback_max_documents="${REFRESH_FALLBACK_MAX_DOCUMENTS-10}"
fallback_concurrency="${REFRESH_FALLBACK_CONCURRENCY-1}"
if [[ "${PURGE_AI_ANNOTATIONS:-0}" == 1 ]]; then
  operation=purge-ai
  args=(--purge-ai-annotations "--$mode")
  # An empty filter is never silently dropped into a global purge: global needs PURGE_ALL=1.
  if [[ "${PURGE_ALL:-0}" == 1 ]]; then
    [[ -z "${PIPELINE_RUN_ID:-}${PROMPT_SHA256:-}" ]] || { echo 'PURGE_ALL=1 cannot be combined with a filter' >&2; exit 1; }
    args+=(--all)
  elif [[ "$mode" == apply && -z "${PIPELINE_RUN_ID:-}" && -z "${PROMPT_SHA256:-}" ]]; then
    echo 'Applied purge refused: set PIPELINE_RUN_ID or PROMPT_SHA256, or PURGE_ALL=1 for every AI annotation' >&2; exit 1
  fi
  if [[ -n "${PIPELINE_RUN_ID:-}" ]]; then
    [[ "$PIPELINE_RUN_ID" =~ ^[A-Za-z0-9._:-]{1,200}$ ]] || { echo 'Invalid pipeline run id' >&2; exit 1; }
    args+=(--pipeline-run-id "$PIPELINE_RUN_ID")
  fi
  if [[ -n "${PROMPT_SHA256:-}" ]]; then
    [[ "$PROMPT_SHA256" =~ ^[a-f0-9]{64}$ ]] || { echo 'Invalid prompt SHA-256' >&2; exit 1; }
    args+=(--prompt-sha256 "$PROMPT_SHA256")
  fi
else
  [[ "$fallback_max_documents" =~ ^[1-9][0-9]*$ ]] && (( fallback_max_documents <= 100000 )) \
    || { echo "REFRESH_FALLBACK_MAX_DOCUMENTS must be an integer 1..100000 (got '${fallback_max_documents}')" >&2; exit 1; }
  [[ "$fallback_concurrency" =~ ^[1-9][0-9]*$ ]] && (( fallback_concurrency <= 16 )) \
    || { echo "REFRESH_FALLBACK_CONCURRENCY must be an integer 1..16 (got '${fallback_concurrency}')" >&2; exit 1; }
fi
args_json="$(printf '%s\n' "${args[@]}" | jq -R . | jq -s .)"
namespace=radar-immobilier-preprod
fail() { echo "Reannotation refused: $*" >&2; exit 1; }
source tools/make/cutover-release.sh
source tools/make/cutover-cluster.sh
cutover_config
cluster_preflight
k=("${KUBECTL:-kubectl}" --kubeconfig "$KUBECONFIG" --request-timeout=30s -n "$namespace")
job="radar-$operation-$(date -u +%Y%m%d%H%M%S)"
WORK="$(mktemp -d)"
manifest="$WORK/job.json"
OWNED=0 ACQUIRED=0 started=0 terminal=0
cleanup() {
  local code=$?
  trap - EXIT
  if [[ $OWNED == 1 ]]; then
    if [[ $started == 0 || $terminal == 1 ]]; then writer_release || code=1
    else echo "Writer lock retained for operation $RUN; inspect job/$job before resume." >&2; fi
  fi
  rm -rf "$WORK"
  exit "$code"
}
trap cleanup EXIT
lock_acquire writer
"${k[@]}" create job "$job" --from=cronjob/radar-refresh-pv --dry-run=client -o json |
  jq --argjson args "$args_json" \
    --arg operation "$operation" \
    --arg fallbackMaxDocuments "$fallback_max_documents" \
    --arg fallbackConcurrency "$fallback_concurrency" '
    .spec.template.spec.containers |= map(if .name == "refresh-pv" then
      .command = ["/usr/bin/flock", "-n", "/keyring/runtime/.refresh.lock", "node",
        "dist/scripts/reannotate-signals.js"] + $args | del(.args)
      | if $operation == "reannotate" then
          .env = ((.env // []) | map(select(
            .name != "REFRESH_FALLBACK_MAX_DOCUMENTS"
            and .name != "REFRESH_FALLBACK_CONCURRENCY"
          ))) + [
            { name: "REFRESH_FALLBACK_MAX_DOCUMENTS", value: $fallbackMaxDocuments },
            { name: "REFRESH_FALLBACK_CONCURRENCY", value: $fallbackConcurrency }
          ]
        else . end
    else . end)
    | .spec.template.metadata.labels["app.kubernetes.io/instance"] = "radar-reannotate-signals"
    | .spec.ttlSecondsAfterFinished = 86400' > "$manifest"
"${k[@]}" create -f "$manifest"
started=1
echo "$operation $mode started: $namespace/$job; schedules remain unchanged."
# Logs contain the JSON report. A failed Job remains available for inspection/retry.
deadline=$(( $(date +%s) + 19800 ))
while :; do
  state="$("${k[@]}" get job "$job" -o json)"
  if jq -e 'any(.status.conditions[]?; .type=="Complete" and .status=="True")' <<< "$state" >/dev/null; then terminal=1; break; fi
  if jq -e 'any(.status.conditions[]?; .type=="Failed" and .status=="True")' <<< "$state" >/dev/null; then
    terminal=1
    "${k[@]}" logs "job/$job"; exit 1
  fi
  if (( $(date +%s) >= deadline )); then echo "Timeout; inspect job/$job" >&2; exit 1; fi
  sleep 15
done
"${k[@]}" logs "job/$job"
