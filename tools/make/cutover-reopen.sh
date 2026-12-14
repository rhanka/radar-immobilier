#!/usr/bin/env bash
restart_services() {
  local row name uid current desired deadline=$((SECONDS+600)) remaining
  [[ ${MODE:-run} == restore ]] || deadline=$((SECONDS+90))
  if [[ -n ${FAST_DEADLINE:-} ]] && ((FAST_DEADLINE<deadline)); then deadline=$FAST_DEADLINE; fi
  checkpoint restart started
  while read -r row; do
    name=$(jq -r .name <<< "$row"); uid=$(jq -r .uid <<< "$row")
    current=$("${k[@]}" get deployment "$name" -o json)
    desired=$(jq --slurpfile r "$WORK/record.json" --argjson original "$row" --slurpfile cfg "$CONFIG" '
      .spec|.replicas=($original.replicas as $n|if ($cfg[0].required|index($original.name)) then ([$n,1]|max) else $n end)|
      (.template.spec.containers[],.template.spec.initContainers[]?) |=
        (if (.image|test("^ghcr.io/rhanka/radar-api[:@]")) then .image=$r[0].release.apiImage
          elif (.image|test("^ghcr.io/rhanka/radar-ui[:@]")) then .image=$r[0].release.uiImage else . end)' <<< "$current")
    patch_spec deployment "$name" "$uid" "$(jq -c .spec <<< "$current")" "$desired"
  done < <(jq -c '.deployments[]' "$WORK/record.json")
  while read -r row; do
    name=$(jq -r .name <<< "$row"); uid=$(jq -r .uid <<< "$row")
    current=$("${k[@]}" get cronjob "$name" -o json)
    desired=$(jq --slurpfile r "$WORK/record.json" '.spec|.suspend=true|
      (.jobTemplate.spec.template.spec.containers[],.jobTemplate.spec.template.spec.initContainers[]?) |=
        (if (.image|test("^ghcr.io/rhanka/radar-api(-jobs)?[:@]")) then .image=($r[0].release.jobsImage//$r[0].release.apiImage) else . end)' <<< "$current")
    patch_spec cronjob "$name" "$uid" "$(jq -c .spec <<< "$current")" "$desired"
  done < <(jq -c --slurpfile cfg "$CONFIG" '.cronjobs[]|select(.name as $n|$cfg[0].cronjobs|index($n))' "$WORK/record.json")
  while read -r name; do
    remaining=$((deadline-SECONDS)); ((remaining>0)) || { budget_check; fail 'Required rollouts exceeded shared deadline'; }
    "${k[@]}" rollout status "deployment/$name" --timeout="${remaining}s" >/dev/null || fail "Required rollout failed: $name"
  done < <(jq -r '.required[]' "$CONFIG")
  verify_required
  checkpoint restart completed
}
verify_required() {
  local name expected
  while read -r name; do
    expected=$(jq -r --arg name "$name" 'if $name=="radar-ui" then .release.uiImage else .release.apiImage end' "$WORK/record.json")
    "${k[@]}" get deployment "$name" -o json | jq -e --arg image "$expected" '
      .spec.replicas>=1 and (.status.readyReplicas//0)>=.spec.replicas
      and (.status.updatedReplicas//0)>=.spec.replicas and (.status.availableReplicas//0)>=.spec.replicas
      and .status.observedGeneration>=.metadata.generation
      and any(.spec.template.spec.containers[];.image==$image)' >/dev/null || fail "Required release not ready: $name"
    "${k[@]}" get endpoints "$name" -o json | jq -e '[.subsets[]?.addresses[]?]|length>0' >/dev/null || fail "Required endpoints missing: $name"
  done < <(jq -r '.required[]' "$CONFIG")
}
restore_routes() {
  local row current maintenance original
  while read -r row; do
    original=$(jq -c .spec <<< "$row"); maintenance=$(maintenance_spec <(printf '%s' "$original"))
    current=$("${k[@]}" get ingress "$(jq -r .name <<< "$row")" -o json)
    [[ $(jq -r .metadata.uid <<< "$current") == "$(jq -r .uid <<< "$row")" ]] || fail 'Ingress UID changed'
    # An already-restored route is legitimate only within this same recovery record.
    if jq -e --argjson original "$original" '.spec==$original' <<< "$current" >/dev/null; then continue; fi
    patch_spec ingress "$(jq -r .name <<< "$row")" "$(jq -r .uid <<< "$row")" "$maintenance" "$original" || fail 'Ingress restoration conflict'
  done < <(jq -c '.ingresses[]' "$WORK/record.json")
}
restore_schedules() {
  local row change
  while read -r row; do
    change=$(jq '[{op:"add",path:"/spec/suspend",value:(.suspend//false)}]' <<< "$row")
    if [[ $(jq -r .suspend <<< "$row") == null ]]; then
      change='[{"op":"remove","path":"/spec/suspend"}]'
    fi
    patch_uid cronjob "$(jq -r .name <<< "$row")" "$(jq -r .uid <<< "$row")" "$change"
  done < <(jq -c '(.hold//[]) as $hold|.cronjobs[]|if (.name as $n|$hold|index($n)) then .suspend=true else . end' "$WORK/record.json")
}
# PG-coupled schedules (config preprod.coherenceSchedules): decided before
# restore_schedules (tools/make/cutover-coupled.jq), annotated after the readback.
coupled_schedules_decide() {
  jq --argjson cfg "$(cat "$CONFIG")" --arg env "$ENV" -f tools/make/cutover-coupled.jq "$WORK/record.json" > "$WORK/coupled.json"
  jq --slurpfile c "$WORK/coupled.json" '.coupledSchedules=$c[0].decision|.hold=$c[0].hold' "$WORK/record.json" > "$WORK/next.json"
  mv "$WORK/next.json" "$WORK/record.json"; record_save
}
coupled_schedules_apply() {
  local decision name live original change key=sentropic.io/held-until-coherent
  decision=$(jq -r '.coupledSchedules//"keep"' "$WORK/record.json")
  [[ $decision != keep ]] || return 0
  while read -r name; do
    live=$("${k[@]}" get cronjob "$name" -o json) || fail "Coupled schedule unreadable: $name"
    if [[ $decision == hold ]]; then
      # The first hold records the original state; a later hold never overwrites it.
      if jq -e --arg key "$key" '.metadata.annotations[$key]==null' <<< "$live" >/dev/null; then
        original=$(jq -r --arg n "$name" '[.cronjobs[]|select(.name==$n)|.suspend==true]|first//false' "$WORK/record.json")
        change=$(jq -c --arg key "$key" --arg v "$RUN:$original" '[{op:"add",path:"/spec/suspend",value:true}]+
          if .metadata.annotations==null then [{op:"add",path:"/metadata/annotations",value:{($key):$v}}]
          else [{op:"add",path:("/metadata/annotations/"+($key|gsub("/";"~1"))),value:$v}] end' <<< "$live")
        patch_uid cronjob "$name" "$(jq -r .metadata.uid <<< "$live")" "$change"
      fi
      printf 'HELD %s suspended: live database and mirrored documents not proven coherent (%s)\n' "$name" "$RUN"
    else
      original=$(jq -r --arg key "$key" '.metadata.annotations[$key]//""' <<< "$live")
      [[ -n $original ]] || continue
      # Only `<run>:(true|false)` records an original state; any other value is a human
      # hold and is never released automatically (remove or rewrite it by hand).
      if [[ ! $original =~ ^[A-Za-z0-9._-]{1,64}:(true|false)$ ]]; then
        printf 'HELD %s: annotation %s is not <run>:(true|false); human hold kept, not released (%s)\n' "$name" "$key" "$RUN"
        continue
      fi
      change=$(jq -nc --arg key "$key" --argjson s "$([[ ${original##*:} == true ]] && echo true || echo false)" \
        '[{op:"remove",path:("/metadata/annotations/"+($key|gsub("/";"~1")))},{op:"add",path:"/spec/suspend",value:$s}]')
      patch_uid cronjob "$name" "$(jq -r .metadata.uid <<< "$live")" "$change"
      printf 'RELEASED %s: live database and mirrored documents share one snapshot (%s)\n' "$name" "$RUN"
    fi
  done < <(jq -r '.preprod.coherenceSchedules//[]|.[]' "$CONFIG")
}
verify_restored() {
  local row
  verify_required
  while read -r row; do
    "${k[@]}" get ingress "$(jq -r .name <<< "$row")" -o json | jq -e --argjson row "$row" \
      '.metadata.uid==$row.uid and .spec==$row.spec' >/dev/null || fail 'Ingress readback conflict'
  done < <(jq -c '.ingresses[]' "$WORK/record.json")
  while read -r row; do
    "${k[@]}" get cronjob "$(jq -r .name <<< "$row")" -o json | jq -e --argjson row "$row" \
      '.metadata.uid==$row.uid and .spec.suspend==$row.suspend' >/dev/null || fail 'Schedule readback conflict'
    if jq -e --arg n "$(jq -r .name <<< "$row")" '.cronjobs|index($n)' "$CONFIG" >/dev/null; then
      "${k[@]}" get cronjob "$(jq -r .name <<< "$row")" -o json | jq -e --slurpfile r "$WORK/record.json" '
        all(.spec.jobTemplate.spec.template.spec|.containers[]?,.initContainers[]?;
          (.image|test("^ghcr.io/rhanka/radar-api(-jobs)?[:@]")|not) or .image==($r[0].release.jobsImage//$r[0].release.apiImage))' >/dev/null || fail 'CronJob release readback conflict'
    fi
  done < <(jq -c '(.hold//[]) as $hold|.cronjobs[]|if (.name as $n|$hold|index($n)) then .suspend=true else . end' "$WORK/record.json")
}
reopen() {
  checkpoint reopen started
  restore_routes
  smoke_pass "$URL" "$URL"
  coupled_schedules_decide
  restore_schedules
  verify_restored
  coupled_schedules_apply
  local job uid name
  # Reopening needs every operation Job terminated without live consumers. A Failed
  # Job is terminal too: a rollback after a refused step must still reopen.
  while read -r job; do
    name=$(jq -r .name <<< "$job"); uid=$(jq -r .uid <<< "$job")
    "${k[@]}" get job "$name" -o json | jq -e --arg uid "$uid" \
      '.metadata.uid==$uid and any(.status.conditions[]?;(.type=="Complete" or .type=="Failed") and .status=="True")' >/dev/null || fail 'Final Job evidence is not terminal'
    job_pods_ended "$name" "$uid" || fail 'An operation Job still has live consumers'
  done < <(jq -c '.jobs[]' "$WORK/record.json")
  checkpoint reopen completed
  checkpoint stage-6 completed
  # The receipt is sanitized recovery data; save it before releasing ownership.
  # A reopening without restoration keeps the previous receipt (its pin was not served).
  if ! jq -e '.restoreAborted==true' "$WORK/record.json" >/dev/null; then
    jq -n --arg ns "$NS" --slurpfile r "$WORK/record.json" \
      '{apiVersion:"v1",kind:"ConfigMap",metadata:{name:"radar-cutover-receipt",namespace:$ns},data:{receipt:($r[0]|tojson)}}' > "$WORK/receipt.json"
    "${k[@]}" apply -f "$WORK/receipt.json" >/dev/null
  fi
  if "${k[@]}" get ingresses -o json | jq -e --arg s "base-maintenance-$RUN" \
    '[.items[].spec|..|objects|.service?.name? // empty]|all(.!=$s)' >/dev/null; then
    "${k[@]}" delete service "base-maintenance-$RUN" --ignore-not-found >/dev/null
  fi
  lock_delete
  if jq -e '.restoreAborted==true' "$WORK/record.json" >/dev/null; then
    printf 'REOPENED WITHOUT RESTORE: previous database verified; API, UI, MCP, routes and schedules restored (%s)\n' "$RUN"
    return
  fi
  printf 'SUCCESS: API, UI, MCP, routes and schedules restored (%s)\n' "$RUN"
}
# Daily restore recovery. The live database is only replaced by the atomic restore
# Job (one transaction): until it commits, the previous database is intact. After
# any failure past closure, the site reopens on the deployed release once a fresh
# `verify` Job proves that the live database carries every migration of that
# release. The protected 6H data migration is never reopened automatically.
restore_reopen() {
  jq -e '.mode=="restore" and .kind=="cutover" and .checkpoints.close!=null' "$WORK/record.json" >/dev/null || fail 'No closed daily restore to reopen'
  [[ $ENV == preprod ]] || fail 'Daily restore recovery is preprod-only'
  jq -e '.jobs.data==null' "$WORK/record.json" >/dev/null || fail 'Protected data migration started; remain closed'
  printf 'Daily restore failed after closure; reopening on the verified live database\n' >&2
  stop_operation_jobs || fail 'Database Job termination unknown; remain closed'
  # Stopped or failed Jobs become history; a previous verification is never reused.
  jq '.jobHistory=((.jobHistory//[])+[.jobs|to_entries[]|select(.value.outcome!="completed" or .key=="verify")|
      .value|if .outcome=="started" then .outcome="stopped" else . end])|
    .jobs|=with_entries(select(.value.outcome=="completed" and .key!="verify"))' \
    "$WORK/record.json" > "$WORK/next.json"
  mv "$WORK/next.json" "$WORK/record.json"; record_save
  # The normal path may have restarted consumers before failing: close them again so the
  # verification Job runs under the same closure guard (cutover-jobs.sh verify_closed).
  if jq -e '.checkpoints.close=="completed"' "$WORK/record.json" >/dev/null; then close_once; fi
  run_job verify 60 90
  jq -e --slurpfile r "$WORK/record.json" '.ok==true and .database==$r[0].liveDb' "$WORK/verdict.json" >/dev/null || fail 'Live database verification refused; remain closed'
  # A restore Job ran (committed or not): the live database may hold the prod
  # replay without the preprod artifact catalogue. Import the stash (blob copy,
  # scope rewrite, union; all rows "same" when the restore never committed)
  # before any reopening. A failed import keeps the site closed and the stash.
  if jq -e '((.jobs.restore!=null) or any(.jobHistory[]?; .name|endswith("-restore"))) and .jobs.catalogue==null' "$WORK/record.json" >/dev/null; then
    run_job catalogue 840 900 || fail 'Preprod artifact catalogue not imported; remain closed'
  fi
  restart_services
  private_smoke
  jq '.restoreAborted=true' "$WORK/record.json" > "$WORK/next.json"
  mv "$WORK/next.json" "$WORK/record.json"; record_save
  reopen
}
