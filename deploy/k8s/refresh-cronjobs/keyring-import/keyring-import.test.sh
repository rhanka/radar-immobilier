#!/usr/bin/env bash
# Hermetic tests of the keyring import make targets (refresh-018.mk): no
# cluster. A fake `kubectl` on PATH records every call; `kustomize` and the
# client-side `create secret --dry-run=client` go to the real binary so the
# real overlay is rendered.
#   - import-keyring-account refuses a render destination inside the repo,
#     inside any git work tree, in a directory that is not 0700, an existing
#     file or a symlink, and deletes the render when a post-render guard fails;
#   - run-keyring-import deletes the Job, the Secret and the ConfigMap and the
#     local render on the validated preprod cluster only: Job success, Job
#     failure, create refused (without echoing kubectl's stderr, which may
#     quote the Secret); a refused identity, a hanging initial guard or a
#     missing confirmation removes the local render only and never touches
#     remote objects;
#   - cleanup-keyring-import removes the local render FIRST and unconditionally,
#     then deletes the Job, the Secret and the ConfigMap ONLY when the preprod
#     identity is confirmed (expected API server plus a bounded ServiceAccount
#     probe): a wrong cluster is refused with no remote delete, an unavailable
#     probe is bounded by the timeout, logged, and refused with no remote
#     delete; a symlink is removed, never followed.
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
MK="$HERE/../refresh-018.mk"
ROOT="$(cd "$HERE/../../../.." && pwd -P)"
REAL_KUBECTL="$(command -v kubectl)" || { echo "FAIL: kubectl not found" >&2; exit 1; }
export REAL_KUBECTL
PASS=0 FAIL=0
ok() { PASS=$((PASS + 1)); echo "ok: $1"; }
bad() { FAIL=$((FAIL + 1)); echo "FAIL: $1" >&2; }

T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin" "$T/source"
printf 'not-a-real-key\n' >"$T/source/.key"
: >"$T/kubeconfig"
cat >"$T/bin/kubectl" <<'FAKE'
#!/usr/bin/env bash
echo "$*" >>"$CALLS"
case " $* " in
  " kustomize "*)
    if [ "${FAKE_KUSTOMIZE:-}" = empty ]; then exit 0; fi
    exec "$REAL_KUBECTL" "$@" ;;
  *" create secret generic "*"--dry-run=client"*) exec "$REAL_KUBECTL" "$@" ;;
  *" config current-context "*) echo "${MOCK_CTX:-ovh-prod-admin}" ;;
  *" config view "*"context.namespace"*) echo "${MOCK_CTX_NS:-radar-immobilier}" ;;
  *" config view "*) echo "${MOCK_SERVER:-https://hlhedx.c1.bhs5.k8s.ovh.net}" ;;
  *" auth whoami "*)
    if [ "${MOCK_WHOAMI_FAIL:-}" = 1 ]; then exit 1; fi
    echo "${MOCK_WHOAMI:-kubernetes-admin}" ;;
  *" get namespace radar-immobilier -o name "*)
    if [ "${MOCK_NS_FAIL:-}" = 1 ]; then exit 1; fi
    echo namespace/radar-immobilier ;;
  *" get serviceaccount radar-app -o name "*)
    if [ "${MOCK_GUARD:-}" = hang ]; then sleep 30; fi
    echo serviceaccount/radar-app ;;
  *" get pods -l app.kubernetes.io/instance=radar-refresh-pv "*)
    if [ "${MOCK_PODS_FAIL:-}" = 1 ]; then exit 1; fi
    printf '%b' "${MOCK_REFRESH_PODS:-}" ;;
  *" apply "*) echo "client-side apply must not be used" >&2; exit 96 ;;
  *" create -f "*)
    [ "${MOCK_CREATE:-ok}" = ok ] || {
      printf '%s\n' 'Error from server (Invalid): error when creating: {"metadata":{"annotations":{"kubectl.kubernetes.io/last-applied-configuration":"{\"data\":{\".key\":\"U0VDUkVULUtFWS1MRUFL\"}}"}}}' >&2
      exit 1; } ;;
  *" get job radar-refresh-keyring-account-import "*)
    if [ "${MOCK_GET:-}" = hang ]; then sleep 30; fi
    printf '%s' "$MOCK_JOB_STATE" ;;
  *" logs job/radar-refresh-keyring-account-import "*) echo '{"status":"imported"}' ;;
  *" delete "*) [ "${MOCK_DELETE:-ok}" = ok ] || { echo "delete failed" >&2; exit 1; } ;;
  *) echo "unexpected kubectl call: $*" >&2; exit 97 ;;
esac
FAKE
chmod +x "$T/bin/kubectl"
export PATH="$T/bin:$PATH" CALLS="$T/calls"

DIGEST="ghcr.io/rhanka/radar-api-jobs@sha256:$(printf 'a%.0s' $(seq 64))"
render() { # $1 = destination file
  : >"$CALLS"
  make -s -f "$MK" import-keyring-account IMPORT_TRANSPORT=cloud-code IMPORT_IMAGE_REF="$DIGEST" \
    IMPORT_SOURCE_DIR="$T/source" IMPORT_RENDER_OUT="$1" ENV=ci >"$T/out" 2>&1
}
private_dir() { local d; d="$(mktemp -d "$T/render.XXXXXX")"; chmod 700 "$d"; echo "$d"; }

# --- render destination guards ---------------------------------------------
inside="$ROOT/keyring-import-render.test.yaml"
if render "$inside"; then bad "render inside the repo accepted"; else
  grep -q "outside the repository" "$T/out" && [ ! -e "$inside" ] && ok "render inside the repo refused, nothing written" \
    || bad "render inside the repo: wrong refusal ($(cat "$T/out"))"; fi
rm -f "$inside"

open_dir="$(mktemp -d "$T/open.XXXXXX")"; chmod 755 "$open_dir"
if render "$open_dir/r.yaml"; then bad "render into a 0755 directory accepted"; else
  grep -q "mode 0700" "$T/out" && [ ! -e "$open_dir/r.yaml" ] && ok "render into a non-0700 directory refused" \
    || bad "non-0700: wrong refusal ($(cat "$T/out"))"; fi

work_tree="$(private_dir)"; git -C "$work_tree" init -q
if render "$work_tree/r.yaml"; then bad "render inside a foreign git work tree accepted"; else
  grep -q "git work tree" "$T/out" && [ ! -e "$work_tree/r.yaml" ] && ok "render inside any git work tree refused" \
    || bad "git work tree: wrong refusal ($(cat "$T/out"))"; fi

existing="$(private_dir)"; echo keep >"$existing/r.yaml"
if render "$existing/r.yaml"; then bad "render over an existing file accepted"; else
  grep -q "must not exist yet" "$T/out" && [ "$(cat "$existing/r.yaml")" = keep ] && ok "render never overwrites an existing file" \
    || bad "existing file: wrong refusal ($(cat "$T/out"))"; fi

victim="$T/victim"; mkdir -p "$victim"
link_dir="$(private_dir)"; ln -s "$victim/secret.yaml" "$link_dir/r.yaml"
if render "$link_dir/r.yaml"; then bad "render through a dangling symlink accepted"; else
  grep -q "no symlink" "$T/out" && [ ! -e "$victim/secret.yaml" ] && ok "render through a symlink refused, its target never written" \
    || bad "symlink: wrong refusal or target written ($(cat "$T/out"))"; fi
echo original >"$victim/existing.yaml"; ln -s "$victim/existing.yaml" "$link_dir/r2.yaml"
if render "$link_dir/r2.yaml"; then bad "render through a symlink to a file accepted"; else
  [ "$(cat "$victim/existing.yaml")" = original ] && ok "symlink to an existing file: target untouched" \
    || bad "symlink target modified"; fi

good="$(private_dir)"
if render "$good/r.yaml" && grep -A1 'name: IMPORT_TRANSPORT$' "$good/r.yaml" | grep -q 'value: cloud-code'; then
  ok "render into a private 0700 directory outside the repo"
else bad "valid render failed ($(cat "$T/out"))"; fi

broken="$(private_dir)"
if FAKE_KUSTOMIZE=empty render "$broken/r.yaml"; then bad "render without a Job accepted"; else
  grep -q "render deleted" "$T/out" && [ ! -e "$broken/r.yaml" ] && ok "failed post-render guard deletes the render" \
    || bad "post-render failure left the file or wrong message ($(cat "$T/out"))"; fi

# --- IMPORT_SOURCE_DIR single-account guards (B1) --------------------------
render_from() { # $1 = source dir, $2 = destination file, $3 = optional KEYRING_SOURCE_DIR
  : >"$CALLS"
  if [ -n "${3:-}" ]; then
    make -s -f "$MK" import-keyring-account IMPORT_TRANSPORT=cloud-code IMPORT_IMAGE_REF="$DIGEST" \
      IMPORT_SOURCE_DIR="$1" KEYRING_SOURCE_DIR="$3" IMPORT_RENDER_OUT="$2" ENV=ci >"$T/out" 2>&1
  else
    make -s -f "$MK" import-keyring-account IMPORT_TRANSPORT=cloud-code IMPORT_IMAGE_REF="$DIGEST" \
      IMPORT_SOURCE_DIR="$1" IMPORT_RENDER_OUT="$2" ENV=ci >"$T/out" 2>&1
  fi
}

full_kr="$T/full-keyring"; mkdir -m 700 "$full_kr"
printf 'workstation-master-key\n' >"$full_kr/.key"
for i in 1 2 3 4 5; do printf '{}' >"$full_kr/rec$i.json"; done
full_out="$(private_dir)/full.yaml"
if render_from "$full_kr" "$full_out"; then bad "full multi-account keyring accepted as IMPORT_SOURCE_DIR"; else
  grep -Fq "keyring-extract-account" "$T/out" && grep -Fq "5 *.json" "$T/out" && [ ! -e "$full_out" ] \
    && ok "full keyring (>4 json files) refused with keyring-extract-account hint" \
    || bad "full keyring: wrong refusal ($(cat "$T/out"))"; fi

sub_kr="$T/subdir-keyring"; mkdir -m 700 "$sub_kr" "$sub_kr/nested"
printf 'fresh-key-sub\n' >"$sub_kr/.key"; printf '{}' >"$sub_kr/index.json"
sub_out="$(private_dir)/sub.yaml"
if render_from "$sub_kr" "$sub_out"; then bad "IMPORT_SOURCE_DIR with subdirectory accepted"; else
  grep -Fq "subdirectory" "$T/out" && grep -Fq "keyring-extract-account" "$T/out" && [ ! -e "$sub_out" ] \
    && ok "IMPORT_SOURCE_DIR with subdirectory refused" \
    || bad "subdir keyring: wrong refusal ($(cat "$T/out"))"; fi

sym_kr="$T/symlink-keyring"; mkdir -m 700 "$sym_kr"
printf 'fresh-key-sym\n' >"$sym_kr/.key"; printf '{}' >"$T/sym-target.json"
ln -s "$T/sym-target.json" "$sym_kr/index.json"
sym_out="$(private_dir)/sym.yaml"
if render_from "$sym_kr" "$sym_out"; then bad "IMPORT_SOURCE_DIR with symlink accepted"; else
  grep -Fq "symlink" "$T/out" && grep -Fq "keyring-extract-account" "$T/out" && [ ! -e "$sym_out" ] \
    && ok "IMPORT_SOURCE_DIR with symlink entry refused" \
    || bad "symlink keyring: wrong refusal ($(cat "$T/out"))"; fi

ln -s "$T/source" "$T/symlink-source-dir"
symdir_out="$(private_dir)/symdir.yaml"
if render_from "$T/symlink-source-dir" "$symdir_out"; then bad "symlink IMPORT_SOURCE_DIR accepted"; else
  grep -Fq "symlink" "$T/out" && grep -Fq "keyring-extract-account" "$T/out" && [ ! -e "$symdir_out" ] \
    && ok "symlink IMPORT_SOURCE_DIR itself refused" \
    || bad "symlink dir: wrong refusal ($(cat "$T/out"))"; fi

extra_kr="$T/extra-file-keyring"; mkdir -m 700 "$extra_kr"
printf 'fresh-key-extra\n' >"$extra_kr/.key"; printf 'stray' >"$extra_kr/stray.txt"
extra_out="$(private_dir)/extra.yaml"
if render_from "$extra_kr" "$extra_out"; then bad "IMPORT_SOURCE_DIR with non-json file accepted"; else
  grep -Fq "unexpected file" "$T/out" && grep -Fq "keyring-extract-account" "$T/out" && [ ! -e "$extra_out" ] \
    && ok "IMPORT_SOURCE_DIR with unexpected non-json file refused" \
    || bad "extra file keyring: wrong refusal ($(cat "$T/out"))"; fi

same_key_kr="$T/same-key-keyring"; mkdir -m 700 "$same_key_kr"
cp "$full_kr/.key" "$same_key_kr/.key"
for f in index public envelope owner; do printf '{}' >"$same_key_kr/$f.json"; done
same_out="$(private_dir)/same.yaml"
if render_from "$same_key_kr" "$same_out" "$full_kr"; then bad "IMPORT_SOURCE_DIR with identical .key to KEYRING_SOURCE_DIR accepted"; else
  grep -Fq "byte-identical" "$T/out" && grep -Fq "keyring-extract-account" "$T/out" && [ ! -e "$same_out" ] \
    && ok "IMPORT_SOURCE_DIR with same .key as KEYRING_SOURCE_DIR refused" \
    || bad "same key: wrong refusal ($(cat "$T/out"))"; fi

valid_ext="$T/valid-extracted"; mkdir -m 700 "$valid_ext"
printf 'fresh-ephemeral-random-key\n' >"$valid_ext/.key"
for f in index public envelope owner; do printf '{}' >"$valid_ext/$f.json"; done
valid_out="$(private_dir)/valid.yaml"
if render_from "$valid_ext" "$valid_out" "$full_kr" && grep -q '^kind: Secret$' "$valid_out" && grep -q 'envelope.json:' "$valid_out"; then
  ok "valid extracted dir (.key + 4 json files, distinct .key) accepted"
else bad "valid extracted dir refused ($(cat "$T/out"))"; fi

# --- run-keyring-import always cleans up -----------------------------------
run_case() { # $1 = label, $2 = expected exit (0|nonzero), env: MOCK_JOB_STATE, MOCK_CREATE, MOCK_SERVER
  local label="$1" expect="$2" file status
  file="$(private_dir)/r.yaml"; echo "kind: Job" >"$file"
  : >"$CALLS"
  make -s -f "$MK" run-keyring-import PREPROD_CONFIRM=1 KUBECONFIG="$T/kubeconfig" \
    IMPORT_RENDER_OUT="$file" IMPORT_POLL_SECONDS=0 IMPORT_WAIT_SECONDS=5 \
    IMPORT_REQUEST_SECONDS="${IMPORT_REQUEST_SECONDS:-30}" ENV=preprod >"$T/out" 2>&1
  status=$?
  if { [ "$expect" = 0 ] && [ "$status" -eq 0 ]; } || { [ "$expect" != 0 ] && [ "$status" -ne 0 ]; }; then :; else
    bad "$label: exit $status, expected $expect ($(cat "$T/out"))"; return; fi
  if grep -q "U0VDUkVULUtFWS1MRUFL\|last-applied" "$T/out"; then bad "$label: kubectl stderr echoed (may quote the Secret)"; return; fi
  if [ -n "${EXPECT_NO_REMOTE:-}" ]; then
    if [ -e "$file" ]; then bad "$label: render left on disk"; return; fi
    if grep -q " delete \| create \| apply " "$CALLS"; then bad "$label: remote objects touched ($(cat "$CALLS"))"; return; fi
    ok "$label: render removed, no remote delete"
    return; fi
  if grep -q "delete job/radar-refresh-keyring-account-import secret/radar-refresh-keyring-account-import configmap/radar-refresh-keyring-import-script --ignore-not-found" "$CALLS" \
    && [ ! -e "$file" ]; then ok "$label: Job, Secret, ConfigMap and render cleaned"
  else bad "$label: cleanup missing ($(cat "$CALLS"))"; fi
}
MOCK_JOB_STATE="1/" run_case "Job succeeded" 0
MOCK_JOB_STATE="/1" run_case "Job failed (e.g. master keys differ)" 1
MOCK_JOB_STATE="/" MOCK_CREATE=fail run_case "create refused" 1
grep -q "reason: Invalid" "$T/out" && ok "create refused: only the API reason is reported" || bad "create refusal reason missing ($(cat "$T/out"))"
MOCK_JOB_STATE="/" MOCK_SERVER=https://elsewhere.example EXPECT_NO_REMOTE=1 run_case "run: wrong cluster refused" 1
if grep -q " delete \| create \| apply " "$CALLS"; then bad "run wrong cluster: remote objects touched"; else ok "run wrong cluster: nothing created, nothing deleted"; fi

started=$(date +%s)
MOCK_JOB_STATE="/" MOCK_GET=hang IMPORT_REQUEST_SECONDS=1 run_case "API read hanging" 1
elapsed=$(( $(date +%s) - started ))
[ "$elapsed" -lt 20 ] && grep -q "could not read the import Job" "$T/out" \
  && ok "hanging API read is bounded (${elapsed}s) and still cleaned up" || bad "hanging read not bounded (${elapsed}s)"

started=$(date +%s)
MOCK_JOB_STATE="/" MOCK_GUARD=hang IMPORT_REQUEST_SECONDS=1 EXPECT_NO_REMOTE=1 run_case "run: initial guard hanging" 1
elapsed=$(( $(date +%s) - started ))
[ "$elapsed" -lt 20 ] \
  && ok "hanging initial guard is bounded (${elapsed}s), render removed, no remote delete" || bad "hanging initial guard not bounded (${elapsed}s)"

# A missing confirmation must never touch remote objects, even on the right cluster.
confirm_file="$(private_dir)/r.yaml"; echo "kind: Job" >"$confirm_file"; : >"$CALLS"
if make -s -f "$MK" run-keyring-import PREPROD_CONFIRM=0 KUBECONFIG="$T/kubeconfig" \
  IMPORT_RENDER_OUT="$confirm_file" IMPORT_POLL_SECONDS=0 IMPORT_WAIT_SECONDS=5 \
  IMPORT_REQUEST_SECONDS=30 ENV=preprod >"$T/out" 2>&1; then
  bad "run without PREPROD_CONFIRM=1 accepted"
elif [ -e "$confirm_file" ]; then bad "run without confirmation left the render on disk"
elif grep -q " delete \| create \| apply " "$CALLS"; then bad "run without confirmation touched remote objects"
else ok "run without PREPROD_CONFIRM=1: render removed, no remote delete"; fi

cleanup_case() { # $1 = label, env: MOCK_DELETE, MOCK_SERVER, MOCK_GUARD, EXPECT_NO_REMOTE
  local file; file="$(private_dir)/r.yaml"; echo "kind: Secret" >"$file"; : >"$CALLS"
  if make -s -f "$MK" cleanup-keyring-import KUBECONFIG="$T/kubeconfig" IMPORT_RENDER_OUT="$file" ENV=preprod >"$T/out" 2>&1; then
    bad "$1: cleanup reported success"; return; fi
  if [ -e "$file" ]; then bad "$1: render left on disk"; return; fi
  if [ -n "${EXPECT_NO_REMOTE:-}" ]; then
    if grep -q " delete " "$CALLS"; then bad "$1: remote delete on a refused cluster"; else ok "$1: render removed first, no remote delete, failure reported"; fi
    return; fi
  if grep -q " delete job/radar-refresh-keyring-account-import" "$CALLS"; then
    ok "$1: render removed first, remote delete attempted, failure reported"
  else bad "$1: remote delete missing ($(cat "$CALLS"))"; fi
}
MOCK_DELETE=fail cleanup_case "cleanup with API delete failing"
MOCK_SERVER=https://elsewhere.example EXPECT_NO_REMOTE=1 cleanup_case "cleanup: wrong cluster refused"
if grep -q "unexpected API server, no remote delete" "$T/out" && ! grep -q " delete " "$CALLS"; then
  ok "cleanup wrong cluster: refused identity, no remote delete"
else bad "cleanup wrong cluster: wrong message or remote delete ($(cat "$T/out"); $(cat "$CALLS"))"; fi

# --- cleanup with a hanging ServiceAccount probe -----------------------------
hang_dir="$(private_dir)"; hang_file="$hang_dir/r.yaml"; echo "kind: Secret" >"$hang_file"; : >"$CALLS"
started=$(date +%s)
MOCK_GUARD=hang make -s -f "$MK" cleanup-keyring-import KUBECONFIG="$T/kubeconfig" IMPORT_RENDER_OUT="$hang_file" IMPORT_REQUEST_SECONDS=1 ENV=preprod >"$T/out" 2>&1
hang_status=$?
elapsed=$(( $(date +%s) - started ))
if [ ! -e "$hang_file" ] && ! grep -q " delete " "$CALLS" \
  && grep -q "ServiceAccount probe unavailable, no remote delete" "$T/out" && [ "$elapsed" -lt 20 ] && [ "$hang_status" -ne 0 ]; then
  ok "hanging probe: render removed, no remote delete, bounded (${elapsed}s)"
else bad "hanging probe: blocked, silent, or remote delete (exit $hang_status, ${elapsed}s, $(cat "$T/out"))"; fi

# --- cleanup nominal: validated identity still deletes remotely ---------------
nominal_file="$(private_dir)/r.yaml"; echo "kind: Secret" >"$nominal_file"; : >"$CALLS"
if make -s -f "$MK" cleanup-keyring-import KUBECONFIG="$T/kubeconfig" IMPORT_RENDER_OUT="$nominal_file" ENV=preprod >"$T/out" 2>&1 \
  && [ ! -e "$nominal_file" ] && grep -q " delete job/radar-refresh-keyring-account-import secret/radar-refresh-keyring-account-import configmap/radar-refresh-keyring-import-script --ignore-not-found" "$CALLS" \
  && grep -q "preprod identity confirmed" "$T/out"; then
  ok "cleanup nominal: identity confirmed, Job, Secret and ConfigMap deleted, render removed"
else bad "cleanup nominal failed ($(cat "$T/out"); $(cat "$CALLS"))"; fi

kept="$T/victim/kept.yaml"; echo kept >"$kept"; ln -s "$kept" "$(private_dir)/link.yaml"
link="$(ls -d "$T"/render.*/link.yaml)"
if make -s -f "$MK" cleanup-keyring-import KUBECONFIG="$T/kubeconfig" IMPORT_RENDER_OUT="$link" ENV=preprod >"$T/out" 2>&1 \
  && [ ! -L "$link" ] && [ "$(cat "$kept")" = kept ]; then ok "cleanup removes a symlink, never its target"
else bad "cleanup followed a symlink ($(cat "$T/out"))"; fi

: >"$CALLS"
if make -s -f "$MK" cleanup-keyring-import KUBECONFIG="$T/kubeconfig" ENV=preprod >"$T/out" 2>&1 \
  && make -s -f "$MK" cleanup-keyring-import KUBECONFIG="$T/kubeconfig" ENV=preprod >>"$T/out" 2>&1 \
  && [ "$(grep -c ' delete ' "$CALLS")" -eq 2 ]; then ok "cleanup-keyring-import is rerunnable"
else bad "cleanup-keyring-import rerun failed ($(cat "$T/out"))"; fi

# --- the import copy normalizes Secret-volume permissions -------------------
# The Secret volume arrives 0777 and cp -a preserves the mode; the encrypted
# keyring (llm-mesh 0.38.2) refuses a keyring directory that is not 0700.
# Replay the copy lines of the real Job command with the volume paths rebound
# to fixtures (nothing is read, modes only).
perm_src="$T/perm-src"; perm_dest="$T/perm-dest/.import"
mkdir -p "$perm_src" "$T/perm-dest"; chmod 0777 "$perm_src"
printf 'fixture' >"$perm_src/.key"; chmod 0440 "$perm_src/.key"
printf 'fixture' >"$perm_src/account.json"; chmod 0440 "$perm_src/account.json"
grep -E 'mkdir|cp -a|chmod|find' "$HERE/job.yaml" | grep -F '.import' \
  | sed "s#/import#$perm_src#g; s#/keyring/runtime/.import#$perm_dest#g" >"$T/perm-cmds.sh"
if bash -e "$T/perm-cmds.sh" && [ "$(stat -c %a "$perm_dest")" = 700 ] \
  && [ "$(stat -c %a "$perm_dest/.key")" = 600 ] && [ "$(stat -c %a "$perm_dest/account.json")" = 600 ]; then
  ok "import copy normalizes a 0777 Secret volume to 0700/0600"
else bad "import copy left Secret-volume permissions (dest=$(stat -c %a "$perm_dest" 2>/dev/null))"; fi

if awk '/^[[:space:]]*rm -rf \/keyring\/runtime\/\.import$/ { rm_line=NR }
  /^[[:space:]]*mkdir -p \/keyring\/runtime\/\.import$/ { mk_line=NR }
  END { exit !(rm_line > 0 && mk_line > rm_line) }' "$HERE/job.yaml"; then
  ok "import job clears stale /keyring/runtime/.import before mkdir"
else bad "import job missing rm -rf /keyring/runtime/.import before mkdir"; fi

# --- every runtime reader normalizes fsGroup modes before node --------------
# fsGroup remounts hand 2770/0660 back at every start; llm-mesh 0.38.2 refuses
# it (preprod 2026-11-18: 51/51 cities, keyring_insecure_permissions). Replay
# each manifest's own normalization lines on a 2770 fixture: directories end
# 0700, keyring files 0600, shared lock files untouched.
check_normalize() { # $1 = manifest, $2 = label, $3 = subdir expected (yes|no)
  local root="$T/norm-$2" cmds="$T/norm-$2.sh" sub_ok=1
  mkdir -p "$root/runtime/sub" "$root/runtime/.import"; chmod 2770 "$root/runtime" "$root/runtime/sub" "$root/runtime/.import"
  printf 'fixture' >"$root/runtime/.key"; printf 'fixture' >"$root/runtime/account.json"
  printf 'fixture' >"$root/runtime/.refresh.lock"
  chmod 0660 "$root/runtime/.key" "$root/runtime/account.json" "$root/runtime/.refresh.lock"
  grep -E 'chmod 00700 /keyring/runtime|find (-L )?/keyring/runtime' "$1" \
    | sed "s#/keyring/runtime#$root/runtime#g" >"$cmds"
  [ -s "$cmds" ] || { bad "$2: no normalization lines in the manifest"; return; }
  bash -e "$cmds" || { bad "$2: normalization lines failed"; return; }
  [ "$3" = yes ] && [ "$(stat -c %a "$root/runtime/sub")" != 700 ] && sub_ok=0
  if [ "$(stat -c %a "$root/runtime")" = 700 ] && [ "$sub_ok" = 1 ] \
    && [ "$(stat -c %a "$root/runtime/.key")" = 600 ] && [ "$(stat -c %a "$root/runtime/account.json")" = 600 ] \
    && [ "$(stat -c %a "$root/runtime/.refresh.lock")" = 660 ]; then
    ok "$2: 2770 runtime normalizes to 0700/0600, lock untouched"
  else bad "$2: normalization incomplete (root=$(stat -c %a "$root/runtime" 2>/dev/null))"; fi
}
check_normalize "$ROOT/deploy/k8s/34-refresh-cronjob.yaml" refresh-cronjob yes
check_normalize "$HERE/../requeue-recurrent/cronjob.yaml" requeue-recurrent yes
check_normalize "$HERE/../requeue-abandoned/job.yaml" requeue-abandoned yes
check_normalize "$HERE/job.yaml" keyring-import-job no

# --- the runtime seed keeps projected Secret-volume symlinks ----------------
# The bootstrap seed copied a projected Secret volume: .key and *.json are
# symlinks into a timestamped directory, whose real files carry 0660. A find
# bounded to the first level sees only the links and leaves the targets at
# 0660 (preprod 2026-11-18: master key refused at 0o660 on the RUNTIME).
link_root="$T/link-runtime"
mkdir -p "$link_root/..2026_11_18"
printf 'fixture' >"$link_root/..2026_11_18/.key"; printf 'fixture' >"$link_root/..2026_11_18/account.json"
printf 'fixture' >"$link_root/.refresh.lock"
chmod 0660 "$link_root/..2026_11_18/.key" "$link_root/..2026_11_18/account.json" "$link_root/.refresh.lock"
ln -s "..2026_11_18" "$link_root/..data"
ln -s "..data/.key" "$link_root/.key"; ln -s "..data/account.json" "$link_root/account.json"
grep -E 'chmod 00700 /keyring/runtime|find -L? ?/keyring/runtime' "$HERE/job.yaml" | grep -v '.import' \
  | sed "s#/keyring/runtime#$link_root#g" >"$T/link-cmds.sh"
if bash -e "$T/link-cmds.sh" && [ "$(stat -c %a "$link_root/..2026_11_18/.key")" = 600 ] \
  && [ "$(stat -c %a "$link_root/..2026_11_18/account.json")" = 600 ] \
  && [ "$(stat -c %a "$link_root/.refresh.lock")" = 660 ] && [ -L "$link_root/.key" ]; then
  ok "runtime symlinks: real key targets normalize to 0600, lock untouched"
else bad "runtime symlinks: targets left at $(stat -c %a "$link_root/..2026_11_18/.key" 2>/dev/null)"; fi

# --- production keyring import (import-keyring-account-prod / run / cleanup) -
prod_render_dir="$(private_dir)"
prod_render="$prod_render_dir/prod-muse.yaml"
if make -s -f "$MK" import-keyring-account-prod IMPORT_TRANSPORT=muse IMPORT_IMAGE_REF="$DIGEST" \
  IMPORT_SOURCE_DIR="$T/source" IMPORT_RENDER_OUT="$prod_render" ENV=prod >"$T/out" 2>&1 \
  && grep -q '^  namespace: radar-immobilier$' "$prod_render" \
  && ! grep -q '^  namespace: radar-immobilier-preprod$' "$prod_render" \
  && grep -A1 'name: IMPORT_TRANSPORT$' "$prod_render" | grep -q 'value: muse' \
  && grep -q 'find -L /keyring/runtime' "$prod_render"; then
  ok "prod render: targets radar-immobilier, pins muse transport, keeps find -L normalization"
else bad "prod render failed ($(cat "$T/out"))"; fi
rm -f "$prod_render"

if make -s -f "$MK" import-keyring-account-prod IMPORT_TRANSPORT=muse IMPORT_IMAGE_REF="$DIGEST" \
  IMPORT_SOURCE_DIR="$T/source" IMPORT_RENDER_OUT="$(private_dir)/p.yaml" ENV=preprod >"$T/out" 2>&1; then
  bad "import-keyring-account-prod accepted ENV=preprod"
else ok "import-keyring-account-prod refuses ENV=preprod"; fi

prod_same_out="$(private_dir)/prod-same.yaml"
if make -s -f "$MK" import-keyring-account-prod IMPORT_TRANSPORT=muse IMPORT_IMAGE_REF="$DIGEST" \
  IMPORT_SOURCE_DIR="$same_key_kr" KEYRING_SOURCE_DIR="$full_kr" IMPORT_RENDER_OUT="$prod_same_out" ENV=prod >"$T/out" 2>&1; then
  bad "import-keyring-account-prod accepted same .key as KEYRING_SOURCE_DIR"
elif grep -Fq "byte-identical" "$T/out" && [ ! -e "$prod_same_out" ]; then
  ok "import-keyring-account-prod forwards KEYRING_SOURCE_DIR and refuses same .key"
else bad "import-keyring-account-prod same key check failed ($(cat "$T/out"))"; fi

run_prod_case() { # $1 = label, $2 = expected exit (0|nonzero)
  local label="$1" expect="$2" file status
  file="$(private_dir)/prod.yaml"
  printf 'kind: Job\nmetadata:\n  namespace: %s\n' "${MOCK_RENDER_NS:-radar-immobilier}" >"$file"
  : >"$CALLS"
  make -s -f "$MK" run-keyring-import-prod PROD_CONFIRM="${TEST_PROD_CONFIRM:-1}" KUBECONFIG="$T/kubeconfig" \
    IMPORT_RENDER_OUT="$file" IMPORT_POLL_SECONDS=0 IMPORT_WAIT_SECONDS=5 \
    IMPORT_REQUEST_SECONDS="${IMPORT_REQUEST_SECONDS:-30}" ENV="${TEST_PROD_ENV:-prod}" >"$T/out" 2>&1
  status=$?
  if { [ "$expect" = 0 ] && [ "$status" -eq 0 ]; } || { [ "$expect" != 0 ] && [ "$status" -ne 0 ]; }; then :; else
    bad "$label: exit $status, expected $expect ($(cat "$T/out"))"; return; fi
  if grep -q "U0VDUkVULUtFWS1MRUFL\|last-applied" "$T/out"; then bad "$label: kubectl stderr echoed"; return; fi
  if [ -n "${EXPECT_NO_REMOTE:-}" ]; then
    if [ -e "$file" ]; then bad "$label: render left on disk"; return; fi
    if grep -q " delete \| create \| apply " "$CALLS"; then bad "$label: remote objects touched ($(cat "$CALLS"))"; return; fi
    ok "$label: render removed, no remote mutation"
    return; fi
  if grep -q -- "-n radar-immobilier .*create -f" "$CALLS" \
    && grep -q -- "-n radar-immobilier .*delete job/radar-refresh-keyring-account-import secret/radar-refresh-keyring-account-import configmap/radar-refresh-keyring-import-script --ignore-not-found" "$CALLS" \
    && [ ! -e "$file" ]; then ok "$label: prod Job, Secret, ConfigMap and render cleaned"
  else bad "$label: prod calls/cleanup missing ($(cat "$CALLS"))"; fi
}

MOCK_JOB_STATE="1/" run_prod_case "prod run: nominal with no refresh pods" 0
MOCK_JOB_STATE="1/" MOCK_REFRESH_PODS="radar-refresh-pv-100 Succeeded\nradar-refresh-pv-101 Failed\n" \
  run_prod_case "prod run: completed refresh pods allowed" 0
MOCK_JOB_STATE="/1" run_prod_case "prod run: Job failed still cleans up" 1
MOCK_JOB_STATE="/" MOCK_CREATE=fail run_prod_case "prod run: create refused scrubs stderr" 1
MOCK_JOB_STATE="1/" TEST_PROD_CONFIRM=0 EXPECT_NO_REMOTE=1 run_prod_case "prod run: refuses without PROD_CONFIRM=1" 1
MOCK_JOB_STATE="1/" TEST_PROD_ENV=preprod EXPECT_NO_REMOTE=1 run_prod_case "prod run: refuses ENV=preprod" 1
MOCK_JOB_STATE="1/" MOCK_SERVER=https://elsewhere.example EXPECT_NO_REMOTE=1 run_prod_case "prod run: refuses wrong API server" 1
MOCK_JOB_STATE="1/" MOCK_CTX=ovh-preprod EXPECT_NO_REMOTE=1 run_prod_case "prod run: refuses preprod context" 1
MOCK_JOB_STATE="1/" MOCK_CTX_NS=radar-immobilier-preprod EXPECT_NO_REMOTE=1 run_prod_case "prod run: refuses preprod context namespace" 1
MOCK_JOB_STATE="1/" MOCK_WHOAMI=system:serviceaccount:radar-immobilier-preprod:radar-app EXPECT_NO_REMOTE=1 \
  run_prod_case "prod run: refuses preprod ServiceAccount identity" 1
MOCK_JOB_STATE="1/" MOCK_RENDER_NS=radar-immobilier-preprod EXPECT_NO_REMOTE=1 \
  run_prod_case "prod run: refuses preprod-targeted render" 1
MOCK_JOB_STATE="1/" MOCK_REFRESH_PODS="radar-refresh-pv-200 Running\n" EXPECT_NO_REMOTE=1 \
  run_prod_case "prod run: refuses when radar-refresh-pv pod is Running" 1
MOCK_JOB_STATE="1/" MOCK_REFRESH_PODS="radar-refresh-pv-201 Pending\n" EXPECT_NO_REMOTE=1 \
  run_prod_case "prod run: refuses when radar-refresh-pv pod is Pending" 1
MOCK_JOB_STATE="1/" MOCK_PODS_FAIL=1 EXPECT_NO_REMOTE=1 \
  run_prod_case "prod run: fails closed when active refresh pod check fails" 1

# --- cleanup-keyring-import-prod guards ------------------------------------
pclean="$(private_dir)/p.yaml"; echo "kind: Secret" >"$pclean"; : >"$CALLS"
if make -s -f "$MK" cleanup-keyring-import-prod KUBECONFIG="$T/kubeconfig" IMPORT_RENDER_OUT="$pclean" ENV=prod >"$T/out" 2>&1 \
  && [ ! -e "$pclean" ] && grep -q -- "-n radar-immobilier .*delete job/radar-refresh-keyring-account-import" "$CALLS" \
  && grep -q "prod identity confirmed" "$T/out"; then
  ok "prod cleanup nominal: prod identity confirmed, objects deleted, render removed"
else bad "prod cleanup nominal failed ($(cat "$T/out"); $(cat "$CALLS"))"; fi

pclean_bad="$(private_dir)/p.yaml"; echo "kind: Secret" >"$pclean_bad"; : >"$CALLS"
if MOCK_CTX_NS=radar-immobilier-preprod make -s -f "$MK" cleanup-keyring-import-prod KUBECONFIG="$T/kubeconfig" \
  IMPORT_RENDER_OUT="$pclean_bad" ENV=prod >"$T/out" 2>&1; then
  bad "prod cleanup accepted preprod context namespace"
elif [ -e "$pclean_bad" ] || grep -q " delete " "$CALLS"; then
  bad "prod cleanup wrong namespace left render or deleted remotely"
else ok "prod cleanup refuses preprod context namespace with no remote delete"; fi

echo "keyring-import.test.sh: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
