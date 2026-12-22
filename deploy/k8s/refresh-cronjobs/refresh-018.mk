SHELL := /bin/bash

ROOT := $(abspath $(dir $(lastword $(MAKEFILE_LIST)))/../../..)
OVERLAY := $(ROOT)/deploy/k8s/refresh-cronjobs
PROD_OVERLAY := $(ROOT)/deploy/k8s/refresh-cronjobs-prod
NAMESPACE := radar-immobilier-preprod
PROD_NAMESPACE := radar-immobilier
EXPECTED_SERVER := https://hlhedx.c1.bhs5.k8s.ovh.net
K := kubectl --kubeconfig "$(KUBECONFIG)" -n $(NAMESPACE)
K_PROD := kubectl --kubeconfig "$(KUBECONFIG)" -n $(PROD_NAMESPACE)
PLACEHOLDER := ghcr.io/rhanka/radar-api-jobs:PINNED-BY-CI-AT-RELEASE-DO-NOT-APPLY-UNEDITED
# Local compose builds the `jobs` Dockerfile target (docker-compose.e2e.yml),
# so the legacy local push targets the jobs repository, never radar-api.
API_IMAGE := ghcr.io/rhanka/radar-api-jobs
CONTRACT_AWK := $(OVERLAY)/refresh-contract.awk
WINDOW_AWK := $(OVERLAY)/refresh-window.awk
WATCHDOG_AWK := $(OVERLAY)/refresh-watchdog.awk
RETENTION_AWK := $(OVERLAY)/refresh-retention.awk
STAGGER_AWK := $(OVERLAY)/refresh-stagger.awk
BASCULE_CRONS_AWK := $(OVERLAY)/bascule-crons.awk
BASCULE_WINDOW_AWK := $(OVERLAY)/bascule-window.awk
BACKUP_DAILY_MANIFEST := $(ROOT)/deploy/ci/backup/cronjob-backup-daily.yaml
REFRESH_STAGGER_MIN_MINUTES := 15

.PHONY: guard-preprod
guard-preprod:
	@test "$(ENV)" = "preprod" || { echo "ENV=preprod is required" >&2; exit 1; }
	@test -n "$(KUBECONFIG)" -a -f "$(KUBECONFIG)" || { echo "KUBECONFIG file is required" >&2; exit 1; }
	@server="$$(kubectl --kubeconfig "$(KUBECONFIG)" config view --minify -o jsonpath='{.clusters[0].cluster.server}')"; \
	  case "$$server" in "$(EXPECTED_SERVER)"|"$(EXPECTED_SERVER)":*) ;; *) echo "refusing unexpected API server" >&2; exit 1;; esac
	@timeout $$(( $(IMPORT_REQUEST_SECONDS) * 3 )) $(K) --request-timeout=$(IMPORT_REQUEST_SECONDS)s get serviceaccount radar-app -o name >/dev/null

.PHONY: guard-prod
guard-prod:
	@test "$(ENV)" = "prod" || { echo "ENV=prod is required" >&2; exit 1; }
	@test -n "$(KUBECONFIG)" -a -f "$(KUBECONFIG)" || { echo "KUBECONFIG file is required" >&2; exit 1; }
	@set -e; \
	  server="$$(kubectl --kubeconfig "$(KUBECONFIG)" config view --minify -o jsonpath='{.clusters[0].cluster.server}')" \
	    || { echo "refusing: cannot read API server identity" >&2; exit 1; }; \
	  case "$$server" in "$(EXPECTED_SERVER)"|"$(EXPECTED_SERVER)":*) ;; *) echo "refusing unexpected API server" >&2; exit 1;; esac; \
	  ctx="$$(kubectl --kubeconfig "$(KUBECONFIG)" config current-context)" \
	    || { echo "refusing: cannot read kubeconfig context" >&2; exit 1; }; \
	  case "$$ctx" in ""|*preprod*) echo "refusing kubeconfig context $$ctx for ENV=prod" >&2; exit 1;; esac; \
	  ctx_ns="$$(kubectl --kubeconfig "$(KUBECONFIG)" config view --minify -o jsonpath='{.contexts[0].context.namespace}')" \
	    || { echo "refusing: cannot read kubeconfig context namespace" >&2; exit 1; }; \
	  case "$$ctx_ns" in ""|"$(PROD_NAMESPACE)") ;; *) echo "refusing kubeconfig context namespace $$ctx_ns for ENV=prod (expected $(PROD_NAMESPACE))" >&2; exit 1;; esac; \
	  whoami="$$(timeout $$(( $(IMPORT_REQUEST_SECONDS) * 3 )) kubectl --kubeconfig "$(KUBECONFIG)" --request-timeout=$(IMPORT_REQUEST_SECONDS)s auth whoami -o jsonpath='{.status.userInfo.username}')" \
	    || { echo "refusing: cannot read caller identity (kubectl auth whoami)" >&2; exit 1; }; \
	  case "$$whoami" in "system:serviceaccount:$(NAMESPACE):"*) echo "refusing $(NAMESPACE) identity for ENV=prod" >&2; exit 1;; esac; \
	  timeout $$(( $(IMPORT_REQUEST_SECONDS) * 3 )) kubectl --kubeconfig "$(KUBECONFIG)" --request-timeout=$(IMPORT_REQUEST_SECONDS)s get namespace "$(PROD_NAMESPACE)" -o name >/dev/null \
	    || { echo "refusing: namespace $(PROD_NAMESPACE) probe failed" >&2; exit 1; }; \
	  timeout $$(( $(IMPORT_REQUEST_SECONDS) * 3 )) $(K_PROD) --request-timeout=$(IMPORT_REQUEST_SECONDS)s get serviceaccount radar-app -o name >/dev/null \
	    || { echo "refusing: ServiceAccount radar-app probe in $(PROD_NAMESPACE) failed" >&2; exit 1; }

.PHONY: inspect-preprod
inspect-preprod: guard-preprod
	@kubectl --kubeconfig "$(KUBECONFIG)" auth whoami -o jsonpath='{.status.userInfo.username}{"\n"}'
	@for check in 'get cronjobs.batch' 'create cronjobs.batch' 'create jobs.batch' 'get secrets' 'create secrets' 'get persistentvolumeclaims' 'create persistentvolumeclaims'; do \
	  set -- $$check; printf '%-34s %s\n' "$$1 $$2" "$$($(K) auth can-i "$$1" "$$2")"; \
	done
	@$(K) get cronjob radar-refresh-pv --ignore-not-found \
	  -o custom-columns=NAME:.metadata.name,SUSPEND:.spec.suspend,SCHEDULE:.spec.schedule,IMAGE:.spec.jobTemplate.spec.template.spec.containers[0].image
	@if [ "$$($(K) auth can-i get secrets)" = yes ]; then \
	  $(K) get secret radar-refresh-keyring-bootstrap radar-refresh-runtime --ignore-not-found -o name; \
	else echo 'secret inventory: unavailable to this identity'; fi
	@if [ "$$($(K) auth can-i get persistentvolumeclaims)" = yes ]; then \
	  $(K) get pvc radar-refresh-keyring --ignore-not-found \
	    -o custom-columns=NAME:.metadata.name,STATUS:.status.phase,CLASS:.spec.storageClassName,ACCESS:.spec.accessModes[*]; \
	else echo 'PVC inventory: unavailable to this identity'; fi

.PHONY: keyring-summary
keyring-summary:
	@test -n "$(LOCAL_IMAGE)" || { echo "LOCAL_IMAGE is required" >&2; exit 1; }
	@test -f "$(KEYRING_SOURCE_DIR)/.key" || { echo "keyring master key is required" >&2; exit 1; }
	@docker run --rm --entrypoint /bin/sh --user 0:0 -v "$(KEYRING_SOURCE_DIR):/source:ro" \
	  -v "$(OVERLAY)/keyring-summary.mjs:/workspace/keyring-summary.mjs:ro" "$(LOCAL_IMAGE)" \
	  -ceu 'mkdir /keyring; cp -a /source/. /keyring/; node /workspace/keyring-summary.mjs'

.PHONY: keyring-list-accounts
keyring-list-accounts: ## List accounts (id, transport, targetProvider, ownerScopeRef, status; no secrets)
	@test -n "$(LOCAL_IMAGE)" || { echo "LOCAL_IMAGE is required" >&2; exit 1; }
	@test -d "$(KEYRING_SOURCE_DIR)" -a -f "$(KEYRING_SOURCE_DIR)/.key" \
	  || { echo "KEYRING_SOURCE_DIR with .key is required" >&2; exit 1; }
	@set -euo pipefail; \
	  src="$$(cd -- "$(KEYRING_SOURCE_DIR)" && pwd -P)"; \
	  docker run --rm --init --network none --entrypoint node --user "$$(id -u):$$(id -g)" \
	    -v "$$src:/source:ro" \
	    -v "$(OVERLAY)/keyring-extract.mjs:/workspace/keyring-extract.mjs:ro" \
	    "$(LOCAL_IMAGE)" /workspace/keyring-extract.mjs list /source

EXTRACT_TRANSPORT ?=
EXTRACT_ACCOUNT_ID ?=

.PHONY: keyring-extract-account
keyring-extract-account: ## Extract one account from a local keyring into a new 0700 dir with a fresh .key
	@test -n "$(LOCAL_IMAGE)" || { echo "LOCAL_IMAGE is required" >&2; exit 1; }
	@test -d "$(KEYRING_SOURCE_DIR)" -a -f "$(KEYRING_SOURCE_DIR)/.key" \
	  || { echo "KEYRING_SOURCE_DIR with .key is required" >&2; exit 1; }
	@[[ "$(EXTRACT_TRANSPORT)" =~ ^(codex|cloud-code|muse)$$ ]] \
	  || { echo "EXTRACT_TRANSPORT must be codex, cloud-code or muse" >&2; exit 1; }
	@[[ -z "$(EXTRACT_ACCOUNT_ID)" || "$(EXTRACT_ACCOUNT_ID)" =~ ^[A-Za-z0-9._:@-]+$$ ]] \
	  || { echo "EXTRACT_ACCOUNT_ID must match ^[A-Za-z0-9._:@-]+$$ (or be empty)" >&2; exit 1; }
	@test -n "$(EXTRACT_OUT)" || { echo "EXTRACT_OUT is required" >&2; exit 1; }
	@set -euo pipefail; umask 077; out="$(EXTRACT_OUT)"; \
	  out="$${out%/}"; \
	  test -n "$$out" || { echo "EXTRACT_OUT must name a new directory" >&2; exit 1; }; \
	  if [ -L "$$out" ] || [ -e "$$out" ]; then \
	    echo "EXTRACT_OUT must not exist yet (no symlink, no overwrite)" >&2; exit 1; fi; \
	  base="$$(basename -- "$$out")"; \
	  case "$$base" in ""|"."|"..") echo "EXTRACT_OUT must name a new directory" >&2; exit 1;; esac; \
	  dir="$$(dirname -- "$$out")"; \
	  test -d "$$dir" || { echo "EXTRACT_OUT parent directory must exist" >&2; exit 1; }; \
	  dir="$$(cd -- "$$dir" && pwd -P)"; root="$$(cd -- "$(ROOT)" && pwd -P)"; \
	  case "$$dir/" in "$$root/"*) echo "EXTRACT_OUT must be outside the repository" >&2; exit 1;; esac; \
	  if git -C "$$dir" rev-parse --is-inside-work-tree >/dev/null 2>&1; then \
	    echo "EXTRACT_OUT must be outside any git work tree" >&2; exit 1; fi; \
	  { test -O "$$dir" && test "$$(stat -c %a -- "$$dir")" = 700; } \
	    || { echo "EXTRACT_OUT parent directory must be yours with mode 0700" >&2; exit 1; }; \
	  src="$$(cd -- "$(KEYRING_SOURCE_DIR)" && pwd -P)"; \
	  docker run --rm --init --network none --entrypoint node --user "$$(id -u):$$(id -g)" \
	    -v "$$src:/source:ro" \
	    -v "$$dir:/out-parent:rw" \
	    -v "$(OVERLAY)/keyring-extract.mjs:/workspace/keyring-extract.mjs:ro" \
	    "$(LOCAL_IMAGE)" /workspace/keyring-extract.mjs extract /source "/out-parent/$$base" "$(EXTRACT_TRANSPORT)" "$(EXTRACT_ACCOUNT_ID)"

.PHONY: enroll-cloud-code
enroll-cloud-code:
	@test "$(ENV)" = "test-refresh-018" || { echo "ENV=test-refresh-018 is required" >&2; exit 1; }
	@test -n "$(LOCAL_IMAGE)" || { echo "LOCAL_IMAGE is required" >&2; exit 1; }
	@test -f "$(KEYRING_SOURCE_DIR)/.key" || { echo "keyring master key is required" >&2; exit 1; }
	@test -n "$(CLOUD_CODE_OWNER_SCOPE_REF)" || { echo "CLOUD_CODE_OWNER_SCOPE_REF is required" >&2; exit 1; }
	@docker run --rm --entrypoint node --network host --user "$$(id -u):$$(id -g)" \
	  -e CLOUD_CODE_OWNER_SCOPE_REF="$(CLOUD_CODE_OWNER_SCOPE_REF)" \
	  -v "$(KEYRING_SOURCE_DIR):/keyring" \
	  -v "$(OVERLAY)/enroll-cloud-code.mjs:/workspace/enroll-cloud-code.mjs:ro" "$(LOCAL_IMAGE)" \
	  /workspace/enroll-cloud-code.mjs

.PHONY: enroll-codex
enroll-codex:
	@test "$(ENV)" = "test-refresh-018" || { echo "ENV=test-refresh-018 is required" >&2; exit 1; }
	@test -n "$(LOCAL_IMAGE)" || { echo "LOCAL_IMAGE is required" >&2; exit 1; }
	@test -f "$(KEYRING_SOURCE_DIR)/.key" || { echo "keyring master key is required" >&2; exit 1; }
	@test -n "$(REFRESH_OWNER_SCOPE_REF)" || { echo "REFRESH_OWNER_SCOPE_REF is required" >&2; exit 1; }
	@docker run --rm --entrypoint node --network host --user "$$(id -u):$$(id -g)" \
	  -e REFRESH_OWNER_SCOPE_REF="$(REFRESH_OWNER_SCOPE_REF)" \
	  -v "$(KEYRING_SOURCE_DIR):/keyring" \
	  -v "$(OVERLAY)/enroll-codex.mjs:/workspace/enroll-codex.mjs:ro" "$(LOCAL_IMAGE)" \
	  /workspace/enroll-codex.mjs

.PHONY: enroll-muse
enroll-muse:
	@test "$(ENV)" = "test-refresh-018" || { echo "ENV=test-refresh-018 is required" >&2; exit 1; }
	@test -n "$(LOCAL_IMAGE)" || { echo "LOCAL_IMAGE is required" >&2; exit 1; }
	@test -f "$(KEYRING_SOURCE_DIR)/.key" || { echo "keyring master key is required" >&2; exit 1; }
	@test -n "$(REFRESH_OWNER_SCOPE_REF)" || { echo "REFRESH_OWNER_SCOPE_REF is required" >&2; exit 1; }
	@docker run --rm --entrypoint node --network host --user "$$(id -u):$$(id -g)" \
	  -e REFRESH_OWNER_SCOPE_REF="$(REFRESH_OWNER_SCOPE_REF)" \
	  -v "$(KEYRING_SOURCE_DIR):/keyring" \
	  -v "$(OVERLAY)/enroll-muse.mjs:/workspace/enroll-muse.mjs:ro" "$(LOCAL_IMAGE)" \
	  /workspace/enroll-muse.mjs

IMPORT_TRANSPORT ?= codex
# Optional explicit account priority (integer; higher wins, e.g. Muse 1 = 100, secondary = 50).
# Empty = keep the priority already stored for that account on the runtime keyring.
IMPORT_PRIORITY ?=

.PHONY: import-keyring-account
import-keyring-account:
	@[[ "$(IMPORT_TRANSPORT)" =~ ^(codex|cloud-code|muse)$$ ]] \
	  || { echo "IMPORT_TRANSPORT must be codex, cloud-code or muse" >&2; exit 1; }
	@echo "$(IMPORT_PRIORITY)" | grep -Eqx -- '(-?[0-9]{1,9})?' \
	  || { echo "IMPORT_PRIORITY must be an integer or empty" >&2; exit 1; }
	@[[ "$(IMPORT_IMAGE_REF)" =~ ^ghcr\.io/rhanka/radar-api-jobs@sha256:[0-9a-f]{64}$$ ]] \
	  || { echo "IMPORT_IMAGE_REF must be the radar API immutable digest" >&2; exit 1; }
	@# Refuse a multi-account workstation keyring: IMPORT_SOURCE_DIR must hold
	@# only top-level regular files (.key plus at most 4 *.json files: index,
	@# public, envelope, owner), with no subdirectories or symlinks.
	@set -euo pipefail; src="$(IMPORT_SOURCE_DIR)"; \
	  while [ "$$src" != "/" ] && [ "$${src%/}" != "$$src" ]; do src="$${src%/}"; done; \
	  if [ -z "$$src" ] || [ -L "$$src" ] || [ ! -d "$$src" ]; then \
	    echo "IMPORT_SOURCE_DIR must be a single-account keyring directory (not a symlink); extract one account with keyring-extract-account first" >&2; exit 1; \
	  fi; \
	  shopt -s nullglob dotglob; \
	  json_count=0; has_key=0; \
	  for entry in "$$src"/*; do \
	    name="$${entry##*/}"; \
	    if [ -L "$$entry" ]; then \
	      echo "refusing IMPORT_SOURCE_DIR: symlink '$$name' is not allowed; extract one account with keyring-extract-account first" >&2; exit 1; \
	    elif [ -d "$$entry" ]; then \
	      echo "refusing IMPORT_SOURCE_DIR: subdirectory '$$name' is not allowed; extract one account with keyring-extract-account first" >&2; exit 1; \
	    elif [ ! -f "$$entry" ]; then \
	      echo "refusing IMPORT_SOURCE_DIR: non-regular entry '$$name' is not allowed; extract one account with keyring-extract-account first" >&2; exit 1; \
	    elif [ "$$name" = ".key" ]; then \
	      has_key=1; \
	    elif [[ "$$name" == ?*.json ]]; then \
	      json_count=$$((json_count + 1)); \
	    else \
	      echo "refusing IMPORT_SOURCE_DIR: unexpected file '$$name' (only .key and at most 4 *.json files allowed); extract one account with keyring-extract-account first" >&2; exit 1; \
	    fi; \
	  done; \
	  if [ "$$has_key" -ne 1 ]; then \
	    echo "IMPORT_SOURCE_DIR with .key is required; extract one account with keyring-extract-account first" >&2; exit 1; \
	  fi; \
	  if [ "$$json_count" -gt 4 ]; then \
	    echo "refusing IMPORT_SOURCE_DIR: found $$json_count *.json files (at most 4 allowed for a single account: index, public, envelope, owner); extract one account with keyring-extract-account first" >&2; exit 1; \
	  fi; \
	  if [ -n "$(KEYRING_SOURCE_DIR)" ]; then \
	    if [ ! -f "$(KEYRING_SOURCE_DIR)/.key" ]; then \
	      echo "refusing IMPORT_SOURCE_DIR: KEYRING_SOURCE_DIR is set but KEYRING_SOURCE_DIR/.key is missing" >&2; exit 1; \
	    fi; \
	    if cmp -s "$$src/.key" "$(KEYRING_SOURCE_DIR)/.key"; then \
	      echo "refusing IMPORT_SOURCE_DIR: .key is byte-identical to KEYRING_SOURCE_DIR/.key; extract one account with keyring-extract-account first" >&2; exit 1; \
	    fi; \
	  fi
	@test -n "$(IMPORT_RENDER_OUT)" || { echo "IMPORT_RENDER_OUT is required" >&2; exit 1; }
	@# The render holds the base64 master key and encrypted accounts. It may only
	@# be CREATED (never overwritten, never through a symlink) in an existing 0700
	@# directory of yours, outside this checkout and outside any git work tree
	@# (e.g. `mktemp -d`); any failure deletes it.
	@set -uo pipefail; umask 077; out="$(IMPORT_RENDER_OUT)"; \
	  if [ -L "$$out" ] || [ -e "$$out" ]; then \
	    echo "IMPORT_RENDER_OUT must not exist yet (no symlink, no overwrite)" >&2; exit 1; fi; \
	  dir="$$(dirname -- "$$out")"; \
	  test -d "$$dir" || { echo "IMPORT_RENDER_OUT directory must exist" >&2; exit 1; }; \
	  dir="$$(cd -- "$$dir" && pwd -P)"; root="$$(cd -- "$(ROOT)" && pwd -P)"; \
	  case "$$dir/" in "$$root/"*) echo "IMPORT_RENDER_OUT must be outside the repository" >&2; exit 1;; esac; \
	  if git -C "$$dir" rev-parse --is-inside-work-tree >/dev/null 2>&1; then \
	    echo "IMPORT_RENDER_OUT must be outside any git work tree" >&2; exit 1; fi; \
	  { test -O "$$dir" && test "$$(stat -c %a -- "$$dir")" = 700; } \
	    || { echo "IMPORT_RENDER_OUT directory must be yours with mode 0700" >&2; exit 1; }; \
	  out="$$dir/$$(basename -- "$$out")"; \
	  fail() { if [ ! -L "$$out" ]; then rm -f -- "$$out"; fi; echo "$$1; render deleted" >&2; exit 1; }; \
	  ( set -C; : > "$$out" ) 2>/dev/null || { echo "IMPORT_RENDER_OUT could not be created exclusively" >&2; exit 1; }; \
	  { [ ! -L "$$out" ] && [ -f "$$out" ] && [ "$$(cd -- "$$(dirname -- "$$(readlink -f -- "$$out")")" && pwd -P)" = "$$dir" ]; } \
	    || fail "IMPORT_RENDER_OUT resolved outside its directory"; \
	  import_overlay="$(OVERLAY)/keyring-import"; import_ns="$(NAMESPACE)"; \
	  if [ "$(ENV)" = "prod" ]; then import_overlay="$(OVERLAY)/keyring-import-prod"; import_ns="$(PROD_NAMESPACE)"; fi; \
	  { kubectl create secret generic radar-refresh-keyring-account-import -n "$$import_ns" \
	      --from-file="$(IMPORT_SOURCE_DIR)" --dry-run=client -o yaml && echo --- && \
	    kubectl kustomize --load-restrictor LoadRestrictionsNone "$$import_overlay" \
	      | sed -e "s#$(PLACEHOLDER)#$(IMPORT_IMAGE_REF)#g" -e "s#IMPORT-TRANSPORT-SET-BY-RENDER#$(IMPORT_TRANSPORT)#g" -e "s#IMPORT-PRIORITY-SET-BY-RENDER#$(IMPORT_PRIORITY)#g"; \
	  } > "$$out" || fail "render failed"; \
	  test "$$(grep -c '^kind: Job$$' "$$out")" -eq 1 || fail "render must hold exactly one Job"; \
	  test "$$(grep -c '^kind: Secret$$' "$$out")" -eq 1 || fail "render must hold exactly one Secret"; \
	  grep -q "^  namespace: $$import_ns$$" "$$out" || fail "render does not target namespace $$import_ns"; \
	  ! grep -q 'PINNED-BY-CI\|radar-api-jobs:latest\|IMPORT-TRANSPORT-SET-BY-RENDER\|IMPORT-PRIORITY-SET-BY-RENDER' "$$out" || fail "render is not pinned"; \
	  grep -A1 -E 'name: IMPORT_TRANSPORT$$' "$$out" | grep -Eq 'value: "?$(IMPORT_TRANSPORT)"?$$' \
	    || fail "rendered Job does not carry IMPORT_TRANSPORT=$(IMPORT_TRANSPORT)"

.PHONY: import-keyring-account-prod
import-keyring-account-prod:
	@test "$(ENV)" = "prod" || { echo "ENV=prod is required" >&2; exit 1; }
	@$(MAKE) -s -f "$(lastword $(MAKEFILE_LIST))" import-keyring-account \
	  IMPORT_TRANSPORT="$(IMPORT_TRANSPORT)" IMPORT_PRIORITY="$(IMPORT_PRIORITY)" IMPORT_IMAGE_REF="$(IMPORT_IMAGE_REF)" \
	  IMPORT_SOURCE_DIR="$(IMPORT_SOURCE_DIR)" KEYRING_SOURCE_DIR="$(KEYRING_SOURCE_DIR)" IMPORT_RENDER_OUT="$(IMPORT_RENDER_OUT)" ENV=prod

IMPORT_WAIT_SECONDS ?= 21600
IMPORT_POLL_SECONDS ?= 10
IMPORT_REQUEST_SECONDS ?= 30
IMPORT_OBJECTS := job/radar-refresh-keyring-account-import secret/radar-refresh-keyring-account-import \
  configmap/radar-refresh-keyring-import-script
# Every API call of the import is bounded, both by kubectl and by the clock.
IMPORT_K = timeout $$(( $(IMPORT_REQUEST_SECONDS) * 3 )) $(K) --request-timeout=$(IMPORT_REQUEST_SECONDS)s
IMPORT_K_PROD = timeout $$(( $(IMPORT_REQUEST_SECONDS) * 3 )) $(K_PROD) --request-timeout=$(IMPORT_REQUEST_SECONDS)s
# Removes the local render without ever following a symlink (only the link goes).
IMPORT_SHRED_LOCAL = if [ -n "$(IMPORT_RENDER_OUT)" ]; then \
	  if [ -L "$(IMPORT_RENDER_OUT)" ]; then rm -f -- "$(IMPORT_RENDER_OUT)"; \
	  elif [ -f "$(IMPORT_RENDER_OUT)" ]; then shred -u -- "$(IMPORT_RENDER_OUT)" 2>/dev/null || rm -f -- "$(IMPORT_RENDER_OUT)"; fi; fi

# Creates the render's objects ONCE (`kubectl create`: no client-side apply, so
# no last-applied annotation carrying the Secret), waits for the Job to succeed
# or fail (it may first wait on .refresh.lock for a running pass), prints its
# pseudonymized log, and ALWAYS shreds the local render. Remote objects are
# deleted ONLY after guard-preprod has succeeded and PREPROD_CONFIRM=1 has
# passed (remote_ok=1): the EXIT trap stays local-only before that point, so
# a refused identity or a missing confirmation never deletes anything remotely
# on a foreign cluster. kubectl's stderr on the create path is never echoed
# (it may quote the object): only the API reason token is. Exit status is the
# Job's.
.PHONY: run-keyring-import
run-keyring-import:
	@set -uo pipefail; status=1; remote_ok=0; \
	  shred_local() { $(IMPORT_SHRED_LOCAL); }; \
	  cleanup() { if [ "$$remote_ok" -eq 1 ]; then $(MAKE) -s -f "$(lastword $(MAKEFILE_LIST))" cleanup-keyring-import \
	    KUBECONFIG="$(KUBECONFIG)" IMPORT_RENDER_OUT="$(IMPORT_RENDER_OUT)" IMPORT_REQUEST_SECONDS=$(IMPORT_REQUEST_SECONDS) ENV=$(ENV) \
	    || { echo "keyring import cleanup FAILED: rerun cleanup-keyring-import" >&2; exit 1; }; \
	    else shred_local; fi; }; \
	  trap cleanup EXIT; trap 'exit 130' INT TERM; \
	  $(MAKE) -s -f "$(lastword $(MAKEFILE_LIST))" guard-preprod KUBECONFIG="$(KUBECONFIG)" IMPORT_REQUEST_SECONDS=$(IMPORT_REQUEST_SECONDS) ENV=$(ENV) || exit 1; \
	  test "$(PREPROD_CONFIRM)" = "1" || { echo "PREPROD_CONFIRM=1 is required" >&2; exit 1; }; \
	  { [ ! -L "$(IMPORT_RENDER_OUT)" ] && [ -f "$(IMPORT_RENDER_OUT)" ]; } \
	    || { echo "IMPORT_RENDER_OUT must be the regular render file" >&2; exit 1; }; \
	  remote_ok=1; \
	  $(IMPORT_K) delete $(IMPORT_OBJECTS) --ignore-not-found --wait=true >/dev/null 2>&1 \
	    || { echo "could not clear a previous import" >&2; exit 1; }; \
	  err="$$($(IMPORT_K) create -f "$(IMPORT_RENDER_OUT)" 2>&1 >/dev/null)" || { \
	    reason="$$(printf '%s\n' "$$err" | grep -oE '^Error from server \([A-Za-z]+\)' | head -1 | grep -oE '[A-Za-z]+\)$$' | tr -d ')')"; [ -n "$$reason" ] || reason=unknown; \
	    echo "kubectl create refused (reason: $$reason); details withheld, they may quote the Secret" >&2; \
	    err=; exit 1; }; err=; \
	  deadline=$$(( $$(date +%s) + $(IMPORT_WAIT_SECONDS) )); \
	  while :; do \
	    state="$$($(IMPORT_K) get job radar-refresh-keyring-account-import -o jsonpath='{.status.succeeded}/{.status.failed}')" \
	      || { echo "could not read the import Job" >&2; break; }; \
	    case "$$state" in 1/*) status=0; break;; */[1-9]*) echo "keyring import Job failed" >&2; break;; esac; \
	    [ "$$(date +%s)" -lt "$$deadline" ] || { echo "keyring import Job did not finish in time" >&2; break; }; \
	    sleep $(IMPORT_POLL_SECONDS); \
	  done; \
	  $(IMPORT_K) logs job/radar-refresh-keyring-account-import || true; \
	  exit $$status

# Idempotent. The LOCAL render goes first and unconditionally (a guard or API
# failure must never leave the key on disk). Remote objects (the Job, its
# Secret holding the owner keyring, its script ConfigMap) are deleted ONLY on
# the validated preprod cluster: an explicit server-identity check runs first
# (a wrong cluster is refused with no remote delete), then a bounded
# ServiceAccount probe (an unavailable probe is logged with no remote delete).
# Safe to rerun after any failure; the Job TTL alone would leave the Secret
# and ConfigMap behind.
.PHONY: cleanup-keyring-import
cleanup-keyring-import:
	@$(IMPORT_SHRED_LOCAL)
	@set -u; \
	  test "$(ENV)" = "preprod" || { echo "cleanup guard refused: ENV=preprod is required, no remote delete" >&2; exit 1; }; \
	  test -n "$(KUBECONFIG)" -a -f "$(KUBECONFIG)" || { echo "cleanup guard refused: KUBECONFIG file is required, no remote delete" >&2; exit 1; }; \
	  server="$$(kubectl --kubeconfig "$(KUBECONFIG)" config view --minify -o jsonpath='{.clusters[0].cluster.server}')" \
	    || { echo "cleanup guard refused: cannot read API server identity, no remote delete" >&2; exit 1; }; \
	  case "$$server" in "$(EXPECTED_SERVER)"|"$(EXPECTED_SERVER)":*) ;; \
	    *) echo "cleanup guard refused: unexpected API server, no remote delete" >&2; exit 1;; esac; \
	  if ! timeout $$(( $(IMPORT_REQUEST_SECONDS) * 3 )) $(K) --request-timeout=$(IMPORT_REQUEST_SECONDS)s get serviceaccount radar-app -o name >/dev/null; then \
	    echo "cleanup guard: ServiceAccount probe unavailable, no remote delete" >&2; exit 1; \
	  fi; \
	  echo "cleanup guard: preprod identity confirmed"; \
	  $(IMPORT_K) delete $(IMPORT_OBJECTS) --ignore-not-found --wait=true

# Production counterpart of run-keyring-import (declared operatorPath in
# deploy/ci/prod-cd-paths.json, documented in docs/operator/prod-keyring-import.md).
# Enforces guard-prod (context + namespace radar-immobilier), PROD_CONFIRM=1,
# a prod-targeted render, and zero active radar-refresh-pv pods BEFORE touching
# any remote object. Always cleans up Job, Secret, ConfigMap and local render.
.PHONY: run-keyring-import-prod
run-keyring-import-prod:
	@set -uo pipefail; status=1; remote_ok=0; \
	  shred_local() { $(IMPORT_SHRED_LOCAL); }; \
	  cleanup() { if [ "$$remote_ok" -eq 1 ]; then $(MAKE) -s -f "$(lastword $(MAKEFILE_LIST))" cleanup-keyring-import-prod \
	    KUBECONFIG="$(KUBECONFIG)" IMPORT_RENDER_OUT="$(IMPORT_RENDER_OUT)" IMPORT_REQUEST_SECONDS=$(IMPORT_REQUEST_SECONDS) ENV=$(ENV) \
	    || { echo "prod keyring import cleanup FAILED: rerun cleanup-keyring-import-prod" >&2; exit 1; }; \
	    else shred_local; fi; }; \
	  trap cleanup EXIT; trap 'exit 130' INT TERM; \
	  $(MAKE) -s -f "$(lastword $(MAKEFILE_LIST))" guard-prod KUBECONFIG="$(KUBECONFIG)" IMPORT_REQUEST_SECONDS=$(IMPORT_REQUEST_SECONDS) ENV=$(ENV) || exit 1; \
	  test "$(PROD_CONFIRM)" = "1" || { echo "PROD_CONFIRM=1 is required" >&2; exit 1; }; \
	  { [ ! -L "$(IMPORT_RENDER_OUT)" ] && [ -f "$(IMPORT_RENDER_OUT)" ]; } \
	    || { echo "IMPORT_RENDER_OUT must be the regular render file" >&2; exit 1; }; \
	  grep -q '^  namespace: $(PROD_NAMESPACE)$$' "$(IMPORT_RENDER_OUT)" \
	    || { echo "IMPORT_RENDER_OUT must target namespace $(PROD_NAMESPACE)" >&2; exit 1; }; \
	  ! grep -q '^  namespace: $(NAMESPACE)$$' "$(IMPORT_RENDER_OUT)" \
	    || { echo "IMPORT_RENDER_OUT targets preprod namespace $(NAMESPACE); refusing in prod" >&2; exit 1; }; \
	  active_pods="$$($(IMPORT_K_PROD) get pods -l app.kubernetes.io/instance=radar-refresh-pv \
	    -o jsonpath='{range .items[*]}{.metadata.name} {.status.phase}{"\n"}{end}')" \
	    || { echo "refusing: cannot check active radar-refresh-pv pods in $(PROD_NAMESPACE)" >&2; exit 1; }; \
	  if printf '%s\n' "$$active_pods" | awk 'NF >= 2 && $$2 != "Succeeded" && $$2 != "Failed" { found=1 } END { exit !found }'; then \
	    echo "refusing: a radar-refresh-pv pod is currently active in $(PROD_NAMESPACE); wait for the refresh to finish" >&2; exit 1; \
	  fi; \
	  remote_ok=1; \
	  $(IMPORT_K_PROD) delete $(IMPORT_OBJECTS) --ignore-not-found --wait=true >/dev/null 2>&1 \
	    || { echo "could not clear a previous prod import" >&2; exit 1; }; \
	  err="$$($(IMPORT_K_PROD) create -f "$(IMPORT_RENDER_OUT)" 2>&1 >/dev/null)" || { \
	    reason="$$(printf '%s\n' "$$err" | grep -oE '^Error from server \([A-Za-z]+\)' | head -1 | grep -oE '[A-Za-z]+\)$$' | tr -d ')')"; [ -n "$$reason" ] || reason=unknown; \
	    echo "kubectl create refused (reason: $$reason); details withheld, they may quote the Secret" >&2; \
	    err=; exit 1; }; err=; \
	  deadline=$$(( $$(date +%s) + $(IMPORT_WAIT_SECONDS) )); \
	  while :; do \
	    state="$$($(IMPORT_K_PROD) get job radar-refresh-keyring-account-import -o jsonpath='{.status.succeeded}/{.status.failed}')" \
	      || { echo "could not read the prod import Job" >&2; break; }; \
	    case "$$state" in 1/*) status=0; break;; */[1-9]*) echo "prod keyring import Job failed" >&2; break;; esac; \
	    [ "$$(date +%s)" -lt "$$deadline" ] || { echo "prod keyring import Job did not finish in time" >&2; break; }; \
	    sleep $(IMPORT_POLL_SECONDS); \
	  done; \
	  $(IMPORT_K_PROD) logs job/radar-refresh-keyring-account-import || true; \
	  exit $$status

# Idempotent production cleanup. Shreds the local render FIRST and
# unconditionally, then validates prod cluster identity (API server, context,
# namespace radar-immobilier, caller identity, ServiceAccount probe) before
# deleting remote Job, Secret, and ConfigMap.
.PHONY: cleanup-keyring-import-prod
cleanup-keyring-import-prod:
	@$(IMPORT_SHRED_LOCAL)
	@set -u; \
	  test "$(ENV)" = "prod" || { echo "cleanup guard refused: ENV=prod is required, no remote delete" >&2; exit 1; }; \
	  test -n "$(KUBECONFIG)" -a -f "$(KUBECONFIG)" || { echo "cleanup guard refused: KUBECONFIG file is required, no remote delete" >&2; exit 1; }; \
	  server="$$(kubectl --kubeconfig "$(KUBECONFIG)" config view --minify -o jsonpath='{.clusters[0].cluster.server}')" \
	    || { echo "cleanup guard refused: cannot read API server identity, no remote delete" >&2; exit 1; }; \
	  case "$$server" in "$(EXPECTED_SERVER)"|"$(EXPECTED_SERVER)":*) ;; \
	    *) echo "cleanup guard refused: unexpected API server, no remote delete" >&2; exit 1;; esac; \
	  ctx="$$(kubectl --kubeconfig "$(KUBECONFIG)" config current-context)" \
	    || { echo "cleanup guard refused: cannot read kubeconfig context, no remote delete" >&2; exit 1; }; \
	  case "$$ctx" in ""|*preprod*) echo "cleanup guard refused: preprod or empty context, no remote delete" >&2; exit 1;; esac; \
	  ctx_ns="$$(kubectl --kubeconfig "$(KUBECONFIG)" config view --minify -o jsonpath='{.contexts[0].context.namespace}')" \
	    || { echo "cleanup guard refused: cannot read context namespace, no remote delete" >&2; exit 1; }; \
	  case "$$ctx_ns" in ""|"$(PROD_NAMESPACE)") ;; \
	    *) echo "cleanup guard refused: unexpected context namespace $$ctx_ns, no remote delete" >&2; exit 1;; esac; \
	  whoami="$$(timeout $$(( $(IMPORT_REQUEST_SECONDS) * 3 )) kubectl --kubeconfig "$(KUBECONFIG)" --request-timeout=$(IMPORT_REQUEST_SECONDS)s auth whoami -o jsonpath='{.status.userInfo.username}')" \
	    || { echo "cleanup guard refused: cannot read caller identity, no remote delete" >&2; exit 1; }; \
	  case "$$whoami" in "system:serviceaccount:$(NAMESPACE):"*) echo "cleanup guard refused: preprod identity, no remote delete" >&2; exit 1;; esac; \
	  if ! timeout $$(( $(IMPORT_REQUEST_SECONDS) * 3 )) $(K_PROD) --request-timeout=$(IMPORT_REQUEST_SECONDS)s get serviceaccount radar-app -o name >/dev/null; then \
	    echo "cleanup guard: ServiceAccount probe unavailable, no remote delete" >&2; exit 1; \
	  fi; \
	  echo "cleanup guard: prod identity confirmed"; \
	  $(IMPORT_K_PROD) delete $(IMPORT_OBJECTS) --ignore-not-found --wait=true

.PHONY: test-keyring-extract
test-keyring-extract: ## Hermetic and container tests of keyring account listing and extraction
	@bash "$(OVERLAY)/keyring-extract.test.sh"

.PHONY: test-keyring-import
test-keyring-import: ## Hermetic tests of the keyring account import and extraction (no cluster)
	@docker run --rm --init --network none --entrypoint node --user "$$(id -u):$$(id -g)" \
	  -v "$(OVERLAY):/overlay:ro" \
	  node:24-bookworm-slim --test /overlay/keyring-import/account-import.selftest.mjs
	@bash "$(OVERLAY)/keyring-import/keyring-import.test.sh"
	@$(MAKE) -s -f "$(lastword $(MAKEFILE_LIST))" test-keyring-extract ENV=$(ENV)

.PHONY: test-enroll-targets
test-enroll-targets: ## Hermetic guard tests of the enroll targets (no cluster, no enrollment run)
	@bash "$(OVERLAY)/enroll-targets.test.sh"

.PHONY: consent-cloud-code
consent-cloud-code:
	@test "$(ENV)" = "test-refresh-018" || { echo "ENV=test-refresh-018 is required" >&2; exit 1; }
	@[[ "$(OAUTH_URL)" == https://accounts.google.com/* ]] \
	  || { echo "OAUTH_URL must be the active Google authorization URL" >&2; exit 1; }
	@docker run --rm --network host --tmpfs /workspace \
	  -e OAUTH_URL="$(OAUTH_URL)" \
	  -v "$(OVERLAY)/oauth-consent.mjs:/workspace/oauth-consent.mjs:ro" \
	  -w /workspace node:22-bookworm-slim node oauth-consent.mjs

.PHONY: push-immutable
push-immutable:
	@test "$(ENV)" = "preprod" || { echo "ENV=preprod is required" >&2; exit 1; }
	@[[ "$(PUSH_TAG)" =~ ^r018-[0-9a-f]{8}$$ ]] \
	  || { echo "PUSH_TAG must be the isolated r018 commit tag" >&2; exit 1; }
	@docker image inspect "radar-immobilier-api:$(PUSH_TAG)" >/dev/null
	@docker tag "radar-immobilier-api:$(PUSH_TAG)" "$(API_IMAGE):$(PUSH_TAG)"
	@docker push "$(API_IMAGE):$(PUSH_TAG)"

.PHONY: image-digest
image-digest:
	@test "$(ENV)" = "preprod" || { echo "ENV=preprod is required" >&2; exit 1; }
	@[[ "$(PUSH_TAG)" =~ ^r018-[0-9a-f]{8}$$ ]] \
	  || { echo "PUSH_TAG must be the isolated r018 commit tag" >&2; exit 1; }
	@docker image inspect "$(API_IMAGE):$(PUSH_TAG)" \
	  --format '{{range .RepoDigests}}{{println .}}{{end}}' | grep '^$(API_IMAGE)@sha256:'

.PHONY: render-preprod
render-preprod:
	@# (-jobs)? keeps the pre-split legacy radar-api digest renderable for the
	# drift check until live CronJobs are repointed; promote-prod validates
	# the radar-api-jobs digest itself before calling render-prod.
	@[[ "$(IMAGE_REF)" =~ ^ghcr\.io/rhanka/radar-api(-jobs)?@sha256:[0-9a-f]{64}$$ ]] \
	  || { echo "IMAGE_REF must be the radar jobs immutable digest" >&2; exit 1; }
	@test -n "$(RENDER_OUT)" || { echo "RENDER_OUT is required" >&2; exit 1; }
	@set -o pipefail; umask 077; kubectl kustomize --load-restrictor LoadRestrictionsNone "$(OVERLAY)" \
	  | sed "s#$(PLACEHOLDER)#$(IMAGE_REF)#g" > "$(RENDER_OUT)"
	@! grep -q 'PINNED-BY-CI\|radar-api-jobs:latest' "$(RENDER_OUT)"

.PHONY: render-prod
render-prod:
	@[[ "$(IMAGE_REF)" =~ ^ghcr\.io/rhanka/radar-api(-jobs)?@sha256:[0-9a-f]{64}$$ ]] \
	  || { echo "IMAGE_REF must be the radar jobs immutable digest" >&2; exit 1; }
	@test -n "$(RENDER_OUT)" || { echo "RENDER_OUT is required" >&2; exit 1; }
	@set -o pipefail; umask 077; kubectl kustomize --load-restrictor LoadRestrictionsNone "$(PROD_OVERLAY)" \
	  | sed "s#$(PLACEHOLDER)#$(IMAGE_REF)#g" > "$(RENDER_OUT)"
	@! grep -q 'PINNED-BY-CI\|radar-api-jobs:latest' "$(RENDER_OUT)"

# Contrat de rendu des DEUX overlays. Au-delà du contrat de modèle, il épingle
# depuis #734 le balayage toutes-villes : une commande sans `--all`, ou avec un
# slug en dur, est refusée ici — c'est cette garde qui manquait quand le job
# quotidien a silencieusement cessé de rafraîchir autre chose qu'une ville.
#
# La garde est STRUCTURELLE, pas numérique. Elle exige `--all`, l'absence de
# slug positionnel, et la PRÉSENCE des variables de balayage — pas leurs
# valeurs. Épingler ici les réglages (échéances, plafonds, réserve) transformait
# chaque ajustement d'exploitation en double modification, et gelait en CI des
# valeurs dont la conception dit elles-mêmes qu'elles doivent bouger à la
# première mesure réelle. Ce qui doit rester figé — modèles, efforts, activation,
# enveloppe mémoire prod — l'est par les autres blocs.
#
# Depuis l'armement du CD de production (2026-09-20), trois blocs s'ajoutent, et
# ils ne figent toujours aucune valeur d'exploitation :
#   - PARITÉ DES DEUX OVERLAYS (refresh-contract.awk) : tout ce qui n'est pas une
#     divergence VOULUE — namespace, enveloppe mémoire, liaison S3 — doit
#     coïncider entre le rendu préprod et le rendu prod. C'est la garde qui
#     manquait : #736 a porté `--all`, l'échéance à 19 800 s et quatre passages
#     dans la BASE, donc les deux overlays en héritent ; rien n'empêchait
#     jusqu'ici un patch prod de s'en écarter en silence ;
#   - COHÉRENCE TEMPORELLE (refresh-window.awk) : le balayage doit s'arrêter
#     avant l'échéance du Job, et un passage doit tenir dans son créneau — en
#     `concurrencyPolicy: Forbid`, un passage encore en vol fait SAUTER le
#     suivant ;
#   - l'enveloppe mémoire de production reste épinglée en toutes lettres, avec
#     le message d'erreur qui manquait.
#
# PLAFOND DU SECOURS (décision owner 2026-12-04). Exception assumée à la règle
# « pas de valeur d'exploitation figée » : `REFRESH_FALLBACK_MAX_DOCUMENTS=10`
# et `REFRESH_FALLBACK_CONCURRENCY=1` sont EXIGÉS dans les deux rendus. Le
# secours Hydrogen passe par un compte cloud-code unique ; sans plafond, une
# panne de quota du primaire lui envoie tous les documents en rafale. Retirer
# ou relever ces valeurs est une décision owner, pas un réglage : la garde la
# rend visible en revue.
#
# Depuis l'incident du 2026-10-09 (prod et préprod lancées à la même minute sur
# le même nœud, PVC keyring RWO bloqués à l'attachement, 4 h 30 de Pending),
# deux blocs s'ajoutent, eux aussi relationnels :
#   - DÉCALAGE (refresh-stagger.awk) : forme `<minute> <heures> * * *`, et les
#     lancements prod et préprod les plus proches à au moins
#     REFRESH_STAGGER_MIN_MINUTES l'un de l'autre (la minute et les champs jour,
#     communs, sont gardés par la parité) ;
#   - GARDIEN DES PODS PENDING (refresh-watchdog.awk) : le CronJob
#     radar-refresh-pending-watchdog est rendu, actif, câblé sur le label du pod
#     de passage, et le Job de passage garde `backoffLimit: 0`.
# Cutover suspension/drainage is covered by the controller tests in Quality gates;
# the engine captures every CronJob instead of consuming QUIESCE_CRONJOBS.
# Les tests de mutation de ces blocs : verify-renders.test.sh (CI).

.PHONY: verify-renders
verify-renders:
	@set -euo pipefail; tmp="$$(mktemp -d)"; trap 'rm -rf "$$tmp"' EXIT; \
	  image='ghcr.io/rhanka/radar-api-jobs@sha256:0000000000000000000000000000000000000000000000000000000000000000'; \
	  $(MAKE) -f "$(lastword $(MAKEFILE_LIST))" render-preprod IMAGE_REF="$$image" RENDER_OUT="$$tmp/preprod.yaml" ENV=$(ENV); \
	  $(MAKE) -f "$(lastword $(MAKEFILE_LIST))" render-prod IMAGE_REF="$$image" RENDER_OUT="$$tmp/prod.yaml" ENV=$(ENV); \
	  for render in "$$tmp/preprod.yaml" "$$tmp/prod.yaml"; do \
	    test -s "$$render" || { echo "empty refresh render: $$render" >&2; exit 1; }; \
	    awk 'BEGIN{RS="\n---\n"} /[^[:space:]]/ { if ($$0 !~ /apiVersion:/ || $$0 !~ /kind:/) { print "missing apiVersion/kind in refresh render" > "/dev/stderr"; bad=1 } } END{ exit bad }' "$$render"; \
	    awk -f "$(WATCHDOG_AWK)" "$$render" \
	      || { echo "refresh pending watchdog contract failed: $$render" >&2; exit 1; }; \
	    awk -f "$(RETENTION_AWK)" "$$render" \
	      || { echo "refresh retention contract failed: $$render" >&2; exit 1; }; \
	    test "$$(grep -c '^kind: CronJob$$' "$$render")" -eq 2 \
	      || { echo "refresh render must contain exactly two CronJobs (radar-refresh-pv, radar-refresh-pending-watchdog): $$render" >&2; exit 1; }; \
	    test "$$(grep -c '^kind: PersistentVolumeClaim$$' "$$render")" -eq 1; \
	    awk 'BEGIN{RS="\n---\n"} /kind: CronJob/ && /\n  name: radar-refresh-pv\n/ { \
	      pv=1; \
	      if ($$0 !~ /suspend: false/) exit 1; \
	      if (($$0 !~ /name: REFRESH_PROVIDER\n[ ]+value: openai\n/ \
	        || $$0 !~ /name: REFRESH_MODEL\n[ ]+value: gpt-6\.2-astra\n/ \
	        || $$0 !~ /name: REFRESH_SINGLE_PASS\n[ ]+value: "0"/ \
	        || $$0 !~ /name: REFRESH_CLASSIFY_MODE\n[ ]+value: two-step\n/ \
	        || $$0 !~ /name: REFRESH_CLASSIFY_PROVIDER\n[ ]+value: openai\n/ \
	        || $$0 !~ /name: REFRESH_CLASSIFY_MODEL\n[ ]+value: gpt-6\.2-astra\n/ \
	        || $$0 !~ /name: REFRESH_CLASSIFY_REASONING_EFFORT\n[ ]+value: low\n/ \
	        || $$0 !~ /name: REFRESH_CLASSIFY_FALLBACK_REASONING_EFFORT\n[ ]+value: low\n/ \
	        || $$0 !~ /name: REFRESH_CLASSIFY_CONCURRENCY\n[ ]+value: "2"/ \
	        || $$0 !~ /name: REFRESH_RUN_MAX_TOKENS\n[ ]+value: "100000000"/ \
		    || $$0 !~ /name: REFRESH_SINGLE_PASS_PROVIDER\n[ ]+value: openai\n/ \
		    || $$0 !~ /name: REFRESH_SINGLE_PASS_MODEL\n[ ]+value: gpt-6\.2-astra\n/ \
		    || $$0 !~ /name: REFRESH_SINGLE_PASS_REASONING_EFFORT\n[ ]+value: low\n/ \
	        || $$0 !~ /name: REFRESH_REASONING_EFFORT\n[ ]+value: low\n/ \
	        || $$0 !~ /name: REFRESH_PRIMARY_QUALITY_ATTEMPTS\n[ ]+value: "2"/ \
	        || $$0 !~ /name: REFRESH_FALLBACK_REASONING_EFFORT\n[ ]+value: low\n/ \
	        || $$0 !~ /name: REFRESH_VERIFY_ENABLED\n[ ]+value: "1"/ \
	        || $$0 !~ /name: REFRESH_VERIFY_PROVIDER\n[ ]+value: gemini\n/ \
	        || $$0 !~ /name: REFRESH_VERIFY_MODEL\n[ ]+value: gemini-3.8-flash\n/ \
	        || $$0 !~ /name: REFRESH_VERIFY_REASONING_EFFORT\n[ ]+value: low\n/ \
	        || $$0 !~ /name: REFRESH_MAX_OUTPUT_TOKENS\n[ ]+value: "32768"/)) exit 1; \
	      if ($$0 !~ /name: REFRESH_FALLBACK_PROVIDER\n[ ]+value: gemini\n/ || $$0 !~ /name: REFRESH_FALLBACK_MODEL\n[ ]+value: gemini-4-hydrogen\n/) exit 1; \
	      if ($$0 !~ /name: REFRESH_CLASSIFY_FALLBACK_PROVIDER\n[ ]+value: gemini\n/ || $$0 !~ /name: REFRESH_CLASSIFY_FALLBACK_MODEL\n[ ]+value: gemini-4-hydrogen\n/) exit 1; \
	    } END { if (!pv) exit 1 }' "$$render" || { echo "refresh activation/model contract failed: $$render" >&2; exit 1; }; \
	    awk 'BEGIN{RS="\n---\n"} /kind: CronJob/ && /\n  name: radar-refresh-pv\n/ { pv=1; \
	      if ($$0 !~ /name: REFRESH_FALLBACK_MAX_DOCUMENTS\n[ ]+value: "10"\n/) exit 1; \
	      if ($$0 !~ /name: REFRESH_FALLBACK_CONCURRENCY\n[ ]+value: "1"\n/) exit 1; \
	    } END { if (!pv) exit 1 }' "$$render" || { echo "refresh fallback cap contract failed: the Hydrogen fallback must stay capped at REFRESH_FALLBACK_MAX_DOCUMENTS=10 and REFRESH_FALLBACK_CONCURRENCY=1 (owner decision 2026-12-04): $$render" >&2; exit 1; }; \
	    awk 'BEGIN{RS="\n---\n"} /kind: CronJob/ && /\n  name: radar-refresh-pv\n/ { pv=1; \
	      if ($$0 !~ /- dist\/scripts\/refresh-pv\.js\n[ ]+- --all\n[ ]+env:/) exit 1; \
	      if ($$0 ~ /refresh-pv\.js\n[ ]+- [a-z]/) exit 1; \
	      if ($$0 !~ /activeDeadlineSeconds: [0-9]+\n/) exit 1; \
	      if ($$0 !~ /terminationGracePeriodSeconds: [0-9]+\n/) exit 1; \
	      if ($$0 !~ /name: REFRESH_WINDOW_DAYS\n/) exit 1; \
	      if ($$0 !~ /name: REFRESH_ACQUISITION_LIMIT\n/) exit 1; \
	      if ($$0 !~ /name: REFRESH_SWEEP_DEADLINE_MS\n/) exit 1; \
	      if ($$0 !~ /name: REFRESH_SWEEP_MAX_SUBMISSIONS\n/) exit 1; \
	      if ($$0 !~ /name: REFRESH_MAX_DOCUMENT_FAILURES\n/) exit 1; \
	      if ($$0 !~ /name: REFRESH_SWEEP_CITY_RESERVE_MS\n/) exit 1; \
	      if ($$0 !~ /name: REFRESH_SWEEP_MAX_FAILURE_RATE\n/) exit 1; \
	    } END { if (!pv) exit 1 }' "$$render" || { echo "refresh whole-list sweep contract failed: $$render" >&2; exit 1; }; \
	    awk 'function flush(){if(active && literal && reference){print "mixed value/valueFrom: " name > "/dev/stderr"; bad=1} literal=0; reference=0} \
	      /^[[:space:]]*- name:/ {flush(); active=1; name=$$0; next} \
	      active && /^[[:space:]]+value:[[:space:]]/ {literal=1} \
	      active && /^[[:space:]]+valueFrom:[[:space:]]*$$/ {reference=1} \
	      END {flush(); exit bad}' "$$render"; \
	    awk -f "$(WINDOW_AWK)" "$$render" \
	      || { echo "refresh temporal contract failed: $$render" >&2; exit 1; }; \
	  done; \
	  awk 'BEGIN{RS="\n---\n"} /name: radar-refresh-pv\n/ { \
	    if ($$0 !~ /memory: 768Mi/ || $$0 !~ /--max-old-space-size=512/) exit 1; \
	  }' "$$tmp/prod.yaml" \
	    || { echo "prod memory envelope contract failed: the prod render must keep memory: 768Mi and --max-old-space-size=512 (quota radar-immobilier)" >&2; exit 1; }; \
	  awk -f "$(CONTRACT_AWK)" "$$tmp/preprod.yaml" | sort > "$$tmp/preprod.contract"; \
	  awk -f "$(CONTRACT_AWK)" "$$tmp/prod.yaml" | sort > "$$tmp/prod.contract"; \
	  test -s "$$tmp/prod.contract" || { echo "empty refresh contract projection" >&2; exit 1; }; \
	  diff -u "$$tmp/preprod.contract" "$$tmp/prod.contract" \
	    || { echo "refresh overlay parity failed: preprod and prod diverge outside the four intended differences (namespace, memory envelope, S3 binding, refresh hour list) — see the diff above (< preprod, > prod)" >&2; exit 1; }; \
	  wf="$(ROOT)/.github/workflows/bascule-preprod.yml"; \
	  awk -v min_minutes=$(REFRESH_STAGGER_MIN_MINUTES) -f "$(STAGGER_AWK)" "$$tmp/preprod.yaml" "$$tmp/prod.yaml" \
	    || { echo "refresh stagger failed: the closest prod and preprod refresh starts must be at least $(REFRESH_STAGGER_MIN_MINUTES) minutes apart (incident 2026-10-09)" >&2; exit 1; }; \
	  crons="$$(awk -f "$(BASCULE_CRONS_AWK)" "$$wf")" \
	    || { echo "bascule window contract failed: unreadable on.schedule in $$wf" >&2; exit 1; }; \
	  test "$$(printf "%s\n" "$$crons" | grep -c .)" -eq 1 \
	    || { echo "bascule window contract failed: $$wf must carry exactly one active on.schedule cron (got: $$(printf "%s" "$$crons" | tr "\n" "|"))" >&2; exit 1; }; \
	  mkdir "$$tmp/backup" && cp "$(BACKUP_DAILY_MANIFEST)" "$$tmp/backup/manifest.yaml" \
	    && printf "resources:\n  - manifest.yaml\n" > "$$tmp/backup/kustomization.yaml" \
	    && kubectl kustomize "$$tmp/backup" > "$$tmp/backup.yaml" \
	    || { echo "bascule window contract failed: cannot render $(BACKUP_DAILY_MANIFEST) (canonical YAML documents are required)" >&2; exit 1; }; \
	  awk -v restore="$$crons" -f "$(BASCULE_WINDOW_AWK)" "$$tmp/preprod.yaml" "$$tmp/prod.yaml" "$$tmp/backup.yaml" \
	    || { echo "bascule window contract failed: the daily restore slot of $$wf must stay after the daily backup and clear of every refresh start" >&2; exit 1; }; \
	  awk -f "$(RETENTION_AWK)" "$$tmp/backup.yaml" "$(ROOT)/deploy/k8s/35-consistency-snapshot-cronjob.yaml" "$(ROOT)/deploy/k8s/35b-populate-geo-cronjob.yaml" \
	    || { echo "refresh retention contract failed: backup/snapshot/geo CronJobs" >&2; exit 1; }; \
	  $(MAKE) -f "$(lastword $(MAKEFILE_LIST))" render-requeue-recurrent REQUEUE_IMAGE_REF="$$image" REQUEUE_RENDER_OUT="$$tmp/preprod-requeue.yaml" ENV=preprod; \
	  $(MAKE) -f "$(lastword $(MAKEFILE_LIST))" render-requeue-recurrent REQUEUE_IMAGE_REF="$$image" REQUEUE_RENDER_OUT="$$tmp/prod-requeue.yaml" ENV=prod; \
	  for render in "$$tmp/preprod-requeue.yaml" "$$tmp/prod-requeue.yaml"; do \
	    test "$$(grep -c '^kind: CronJob$$' "$$render")" -eq 1 \
	      || { echo "requeue recurrent render must contain exactly one CronJob: $$render" >&2; exit 1; }; \
	    awk 'BEGIN{RS="\n---\n"} /kind: CronJob/ && /\n  name: radar-refresh-requeue-abandoned\n/ { rq=1; \
	      if ($$0 !~ /concurrencyPolicy: Forbid/) exit 1; \
	      if ($$0 !~ /suspend: false/) exit 1; \
	      if ($$0 !~ /backoffLimit: 0/) exit 1; \
	      if ($$0 !~ /\/usr\/bin\/flock/ || $$0 !~ /\/keyring\/runtime\/.refresh.lock/) exit 1; \
	      if ($$0 !~ /name: REFRESH_FALLBACK_PROVIDER\n[ ]+value: gemini\n/ || $$0 !~ /name: REFRESH_FALLBACK_MODEL\n[ ]+value: gemini-4-hydrogen\n/) exit 1; \
	      if ($$0 !~ /name: REQUEUE_MAX_AGE_DAYS\n/) exit 1; \
	      if ($$0 !~ /name: REQUEUE_MAX_PER_RUN\n/) exit 1; \
	      if ($$0 !~ /name: REQUEUE_MAX_PER_CITY\n/) exit 1; \
	      if ($$0 !~ /name: REQUEUE_MAX_REQUEUES\n/) exit 1; \
	    } END { if (!rq) exit 1 }' "$$render" \
	      || { echo "requeue recurrent contract failed (Forbid, flock, seat probe, ceilings): $$render" >&2; exit 1; }; \
	    awk -f "$(RETENTION_AWK)" "$$render" \
	      || { echo "refresh retention contract failed: $$render" >&2; exit 1; }; \
	  done; \
	  grep -q 'radar-docs-s3-credentials' "$$tmp/preprod-requeue.yaml" \
	    || { echo "requeue recurrent preprod must use radar-docs-s3-credentials" >&2; exit 1; }; \
	  grep -q 'radar-scrape-s3-credentials' "$$tmp/prod-requeue.yaml" \
	    || { echo "requeue recurrent prod must use radar-scrape-s3-credentials" >&2; exit 1; }; \
	  awk -v min_minutes=$(REFRESH_STAGGER_MIN_MINUTES) -f "$(REQUEUE_STAGGER_AWK)" \
	    "$$tmp/preprod.yaml" "$$tmp/prod.yaml" "$$tmp/preprod-requeue.yaml" "$$tmp/prod-requeue.yaml" \
	    || { echo "requeue stagger failed: every requeue start must stay at least $(REFRESH_STAGGER_MIN_MINUTES) min from every refresh and requeue start (incident 2026-10-09)" >&2; exit 1; }

.PHONY: seed-preprod
seed-preprod: guard-preprod
	@test "$(PREPROD_CONFIRM)" = "1" || { echo "PREPROD_CONFIRM=1 is required" >&2; exit 1; }
	@test -f "$(KEYRING_SOURCE_DIR)/.key" || { echo "keyring master key is required" >&2; exit 1; }
	@test -n "$(REFRESH_OWNER_SCOPE_REF)" || { echo "REFRESH_OWNER_SCOPE_REF is required" >&2; exit 1; }
	@set -o pipefail; $(K) create secret generic radar-refresh-keyring-bootstrap \
	  --from-file="$(KEYRING_SOURCE_DIR)" --dry-run=client -o yaml | $(K) apply -f -
	@set -o pipefail; $(K) create secret generic radar-refresh-runtime \
	  --from-literal=REFRESH_PRINCIPAL_REF=radar-refresh-pv-preprod \
	  --from-literal=REFRESH_OWNER_SCOPE_REF="$(REFRESH_OWNER_SCOPE_REF)" \
	  --dry-run=client -o yaml | $(K) apply -f -

.PHONY: apply-preprod
apply-preprod: guard-preprod
	@test "$(PREPROD_CONFIRM)" = "1" || { echo "PREPROD_CONFIRM=1 is required" >&2; exit 1; }
	@set -e; tmp="$$(mktemp)"; trap 'rm -f "$$tmp"' EXIT; \
	  $(MAKE) -f "$(lastword $(MAKEFILE_LIST))" render-preprod IMAGE_REF="$(IMAGE_REF)" RENDER_OUT="$$tmp" ENV=preprod; \
	  $(K) apply -f "$$tmp"

.PHONY: validate-preprod
validate-preprod: guard-preprod
	@set -e; tmp="$$(mktemp)"; trap 'rm -f "$$tmp"' EXIT; \
	  $(MAKE) -f "$(lastword $(MAKEFILE_LIST))" render-preprod IMAGE_REF="$(IMAGE_REF)" RENDER_OUT="$$tmp" ENV=preprod; \
	  $(K) apply --dry-run=server -f "$$tmp" >/dev/null

.PHONY: trigger-preprod
trigger-preprod: guard-preprod
	@test "$(PREPROD_CONFIRM)" = "1" || { echo "PREPROD_CONFIRM=1 is required" >&2; exit 1; }
	@test -n "$(RUN_ID)" || { echo "RUN_ID is required" >&2; exit 1; }
	@$(K) create job "radar-refresh-pv-$(RUN_ID)" --from=cronjob/radar-refresh-pv

.PHONY: observe-scheduled-preprod
observe-scheduled-preprod: guard-preprod
	@test "$(PREPROD_CONFIRM)" = "1" || { echo "PREPROD_CONFIRM=1 is required" >&2; exit 1; }
	@old_schedule="$$($(K) get cronjob radar-refresh-pv -o jsonpath='{.spec.schedule}')"; \
	  before="$$($(K) get cronjob radar-refresh-pv -o jsonpath='{.status.lastScheduleTime}')"; \
	  restore() { $(K) patch cronjob radar-refresh-pv --type=merge \
	    -p "{\"spec\":{\"schedule\":\"$$old_schedule\"}}" >/dev/null; }; \
	  trap restore EXIT; \
	  $(K) patch cronjob radar-refresh-pv --type=merge \
	    -p '{"spec":{"schedule":"* * * * *"}}' >/dev/null; \
	  current=""; \
	  for attempt in $$(seq 1 24); do \
	    current="$$($(K) get cronjob radar-refresh-pv -o jsonpath='{.status.lastScheduleTime}')"; \
	    test -n "$$current" -a "$$current" != "$$before" && break; \
	    sleep 5; \
	  done; \
	  test -n "$$current" -a "$$current" != "$$before" \
	    || { echo "CronJob controller did not schedule within 120 seconds" >&2; exit 1; }; \
	  if ! restore; then echo "Failed to restore the daily schedule" >&2; exit 1; fi; \
	  trap - EXIT; \
	  job="$$($(K) get jobs \
	    -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.metadata.ownerReferences[0].name}{"\t"}{.metadata.creationTimestamp}{"\n"}{end}' \
	    | awk '$$2 == "radar-refresh-pv" { print }' | sort -k3 | tail -1 | cut -f1)"; \
	  test -n "$$job" || { echo "Scheduled Job owner reference not found" >&2; exit 1; }; \
	  $(K) wait --for=condition=complete "job/$$job" --timeout=19800s; \
	  $(K) get "job/$$job" -o custom-columns=NAME:.metadata.name,OWNER:.metadata.ownerReferences[0].name,IMAGE:.spec.template.spec.containers[0].image,START:.status.startTime,END:.status.completionTime; \
	  $(K) logs "job/$$job" --all-containers=true

.PHONY: replace-zero-pod-preprod
replace-zero-pod-preprod: guard-preprod
	@test "$(PREPROD_CONFIRM)" = "1" || { echo "PREPROD_CONFIRM=1 is required" >&2; exit 1; }
	@test -n "$(RUN_ID)" || { echo "RUN_ID is required" >&2; exit 1; }
	@test -z "$$($(K) get pods -l "job-name=radar-refresh-pv-$(RUN_ID)" -o name)" \
	  || { echo "refusing to replace a Job that created a Pod" >&2; exit 1; }
	@$(K) get job "radar-refresh-pv-$(RUN_ID)" -o name >/dev/null
	@$(K) delete job "radar-refresh-pv-$(RUN_ID)" --wait=true
	@$(K) create job "radar-refresh-pv-$(RUN_ID)" --from=cronjob/radar-refresh-pv

.PHONY: status-preprod
status-preprod: guard-preprod
	@test -n "$(RUN_ID)" || { echo "RUN_ID is required" >&2; exit 1; }
	@$(K) get job "radar-refresh-pv-$(RUN_ID)" \
	  -o custom-columns=NAME:.metadata.name,ACTIVE:.status.active,SUCCEEDED:.status.succeeded,FAILED:.status.failed,START:.status.startTime,END:.status.completionTime
	@$(K) get pods -l "job-name=radar-refresh-pv-$(RUN_ID)" \
	  -o custom-columns=NAME:.metadata.name,PHASE:.status.phase,REASON:.status.reason,IMAGE:.spec.containers[0].image

.PHONY: logs-preprod
logs-preprod: guard-preprod
	@test -n "$(RUN_ID)" || { echo "RUN_ID is required" >&2; exit 1; }
	@$(K) logs "job/radar-refresh-pv-$(RUN_ID)" --all-containers=true

# --- refresh-requeue-abandoned one-off Job ---------------------------------
# Requeues `abandoned` coverage documents (see api/src/scripts/refresh-requeue-abandoned.ts).
# Runs WITHOUT a release on the frozen image: the coverage module is NOT a
# separate file in that image dist (verified on the v1.2.18 prod digest:
# dist/scripts/refresh-pv.js present, no services/graph directory), so the
# operator script is an esbuild bundle (0.25.12, pinned as in api/Dockerfile)
# mounted via ConfigMap and resolving the image node_modules at /workspace.
REQUEUE_DIR := $(OVERLAY)/requeue-abandoned
REQUEUE_PROD_DIR := $(ROOT)/deploy/k8s/refresh-cronjobs/requeue-abandoned-prod
REQUEUE_OBJECTS := job/radar-refresh-requeue-abandoned configmap/radar-refresh-requeue-abandoned-script
REQUEUE_NS = $(if $(filter prod,$(ENV)),radar-immobilier,radar-immobilier-preprod)
REQUEUE_K = kubectl --kubeconfig "$(KUBECONFIG)" -n $(REQUEUE_NS)
REQUEUE_WAIT_SECONDS ?= 1800
REQUEUE_POLL_SECONDS ?= 5
REQUEUE_REQUEST_SECONDS ?= 30
REQUEUE_KB = timeout $$(( $(REQUEUE_REQUEST_SECONDS) * 3 )) $(REQUEUE_K) --request-timeout=$(REQUEUE_REQUEST_SECONDS)s

.PHONY: bundle-requeue-abandoned
bundle-requeue-abandoned: ## Regenerate the self-contained requeue bundle (esbuild 0.25.12, pinned)
	@docker run --rm --user "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -v "$(ROOT):/workspace" -w /workspace node:24-bookworm-slim \
	  sh -ceu 'npm install --no-save --ignore-scripts esbuild@0.25.12 >/dev/null 2>&1; node deploy/k8s/refresh-cronjobs/requeue-abandoned/bundle.mjs'

.PHONY: guard-requeue
guard-requeue:
	@test "$(ENV)" = "preprod" -o "$(ENV)" = "prod" || { echo "ENV=preprod or ENV=prod is required" >&2; exit 1; }
	@test -n "$(KUBECONFIG)" -a -f "$(KUBECONFIG)" || { echo "KUBECONFIG file is required" >&2; exit 1; }
	@# Prod (radar-immobilier) and preprod (radar-immobilier-preprod) share the
	@# SAME OVH API server ($(EXPECTED_SERVER)), so the server alone cannot
	@# tell them apart (same pattern as guard-preprod / cleanup-keyring-import:
	@# expected server + namespace-scoped radar-app probe). The environment is
	@# discriminated by the target namespace: the kubeconfig context namespace,
	@# when set, must be $(REQUEUE_NS), and the caller's identity must not be a
	@# ServiceAccount of the other environment. Every API call below and in the
	@# callers passes -n $(REQUEUE_NS) explicitly, so an unset context
	@# namespace carries no target and is accepted.
	@set -e; \
	  server="$$(kubectl --kubeconfig "$(KUBECONFIG)" config view --minify -o jsonpath='{.clusters[0].cluster.server}')" \
	    || { echo "refusing: cannot read API server from kubeconfig" >&2; exit 1; }; \
	  if [ "$(ENV)" = "prod" ]; then \
	    test "$(PROD_CONFIRM)" = "1" || { echo "PROD_CONFIRM=1 is required for ENV=prod" >&2; exit 1; }; \
	    test -n "$(REQUEUE_EXPECTED_SERVER)" || { echo "REQUEUE_EXPECTED_SERVER is required for ENV=prod (expected prod API server, checked against the kubeconfig)" >&2; exit 1; }; \
	    case "$$server" in "$(REQUEUE_EXPECTED_SERVER)"|"$(REQUEUE_EXPECTED_SERVER)":*) ;; *) echo "refusing unexpected prod API server" >&2; exit 1;; esac; \
	    other="radar-immobilier-preprod"; \
	  else \
	    case "$$server" in "$(EXPECTED_SERVER)"|"$(EXPECTED_SERVER)":*) ;; *) echo "refusing unexpected preprod API server" >&2; exit 1;; esac; \
	    other="radar-immobilier"; \
	  fi; \
	  ctx_ns="$$(kubectl --kubeconfig "$(KUBECONFIG)" config view --minify -o jsonpath='{.contexts[0].context.namespace}')" \
	    || { echo "refusing: cannot read kubeconfig context namespace" >&2; exit 1; }; \
	  case "$$ctx_ns" in ""|"$(REQUEUE_NS)") ;; *) echo "refusing kubeconfig context namespace $$ctx_ns for ENV=$(ENV) (expected $(REQUEUE_NS); prod and preprod share the same API server)" >&2; exit 1;; esac; \
	  whoami="$$(timeout $$(( $(REQUEUE_REQUEST_SECONDS) * 3 )) kubectl --kubeconfig "$(KUBECONFIG)" --request-timeout=$(REQUEUE_REQUEST_SECONDS)s auth whoami -o jsonpath='{.status.userInfo.username}')" \
	    || { echo "refusing: cannot read caller identity (kubectl auth whoami) for ENV=$(ENV)" >&2; exit 1; }; \
	  case "$$whoami" in "system:serviceaccount:$$other:"*) echo "refusing the $$other identity for ENV=$(ENV)" >&2; exit 1;; esac
	@timeout $$(( $(REQUEUE_REQUEST_SECONDS) * 3 )) $(REQUEUE_K) --request-timeout=$(REQUEUE_REQUEST_SECONDS)s get serviceaccount radar-app -o name >/dev/null

.PHONY: render-requeue-abandoned
render-requeue-abandoned: ## Render the one-off requeue Job (REQUEUE_MODE=dry-run|apply|restore[, REQUEUE_REASON=transport|availability,...])
	@test "$(ENV)" = "preprod" -o "$(ENV)" = "prod" || { echo "ENV=preprod or ENV=prod is required" >&2; exit 1; }
	@[[ "$(REQUEUE_IMAGE_REF)" =~ ^ghcr\.io/rhanka/radar-api-jobs@sha256:[0-9a-f]{64}$$ ]] \
	  || { echo "REQUEUE_IMAGE_REF must be the radar API immutable digest" >&2; exit 1; }
	@test -n "$(REQUEUE_RENDER_OUT)" || { echo "REQUEUE_RENDER_OUT is required" >&2; exit 1; }
	@test "$(REQUEUE_MODE)" = "dry-run" -o "$(REQUEUE_MODE)" = "apply" -o "$(REQUEUE_MODE)" = "restore" \
	  || { echo "REQUEUE_MODE must be dry-run, apply or restore" >&2; exit 1; }
	@if [ "$(REQUEUE_MODE)" = "apply" -o "$(REQUEUE_MODE)" = "restore" ]; then test -n "$(REQUEUE_OPERATOR)" \
	  || { echo "REQUEUE_OPERATOR is required for REQUEUE_MODE=apply/restore" >&2; exit 1; }; fi
	@if [ "$(REQUEUE_MODE)" = "restore" ]; then \
	  [[ "$(REQUEUE_RESTORE_STAMP)" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$$ ]] && [[ "$(REQUEUE_RESTORE_STAMP)" != *".."* ]] \
	    || { echo "REQUEUE_RESTORE_STAMP is required for REQUEUE_MODE=restore" >&2; exit 1; }; \
	  test -z "$(REQUEUE_SINCE)" || { echo "REQUEUE_SINCE cannot be combined with restore" >&2; exit 1; }; \
	  test -z "$(REQUEUE_REASON)" || { echo "REQUEUE_REASON cannot be combined with restore" >&2; exit 1; }; fi
	@[[ -z "$(REQUEUE_SINCE)" || "$(REQUEUE_SINCE)" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}([T ].*)?$$ ]] \
	  || { echo "REQUEUE_SINCE must be a date (YYYY-MM-DD or ISO timestamp)" >&2; exit 1; }
	@[[ -z "$(REQUEUE_CITY)" || "$(REQUEUE_CITY)" =~ ^[a-z0-9][a-z0-9,-]*$$ ]] \
	  || { echo "REQUEUE_CITY must be a city slug (or comma list)" >&2; exit 1; }
	@[[ -z "$(REQUEUE_REASON)" || "$(REQUEUE_REASON)" =~ ^[a-z0-9][a-z0-9,_-]*$$ ]] \
	  || { echo "REQUEUE_REASON must be a reason code (or comma list)" >&2; exit 1; }
	@[[ -z "$(REQUEUE_OPERATOR)" || "$(REQUEUE_OPERATOR)" =~ ^[A-Za-z0-9@._-]+$$ ]] \
	  || { echo "REQUEUE_OPERATOR must be a single token (letters, digits, @ . _ -)" >&2; exit 1; }
	@set -o pipefail; umask 077; overlay="$(REQUEUE_DIR)"; \
	  [ "$(ENV)" = "prod" ] && overlay="$(REQUEUE_PROD_DIR)"; \
	  args="$(if $(filter dry-run,$(REQUEUE_MODE)),--dry-run,)$(if $(filter restore,$(REQUEUE_MODE)),--restore $(REQUEUE_RESTORE_STAMP),)$(if $(REQUEUE_SINCE), --since $(REQUEUE_SINCE),)$(if $(REQUEUE_CITY), --city $(REQUEUE_CITY),)$(if $(REQUEUE_REASON), --reason $(REQUEUE_REASON),)$(if $(REQUEUE_OPERATOR), --operator $(REQUEUE_OPERATOR),)"; args="$${args# }"; \
	  kubectl kustomize --load-restrictor LoadRestrictionsNone "$$overlay" \
	    | sed -e "s#$(PLACEHOLDER)#$(REQUEUE_IMAGE_REF)#g" \
	          -e "s#REQUEUE-ARGS-SET-BY-RENDER#$$args#g" \
	    > "$(REQUEUE_RENDER_OUT)"
	@test "$$(grep -c '^kind: Job$$' "$(REQUEUE_RENDER_OUT)")" -eq 1
	@test "$$(grep -c '^kind: ConfigMap$$' "$(REQUEUE_RENDER_OUT)")" -eq 1
	@grep -q '^  namespace: $(REQUEUE_NS)$$' "$(REQUEUE_RENDER_OUT)"
	@! grep -q 'PINNED-BY-CI\|SET-BY-RENDER\|radar-api-jobs:latest' "$(REQUEUE_RENDER_OUT)"

.PHONY: run-requeue-abandoned
run-requeue-abandoned: ## Create the rendered requeue Job once, wait, print logs, always clean up
	@set -uo pipefail; status=1; remote_ok=0; \
	  cleanup() { if [ "$$remote_ok" -eq 1 ]; then $(MAKE) -s -f "$(lastword $(MAKEFILE_LIST))" cleanup-requeue-abandoned \
	    KUBECONFIG="$(KUBECONFIG)" REQUEUE_REQUEST_SECONDS=$(REQUEUE_REQUEST_SECONDS) ENV=$(ENV) \
	    REQUEUE_EXPECTED_SERVER="$(REQUEUE_EXPECTED_SERVER)" PROD_CONFIRM="$(PROD_CONFIRM)" \
	    || { echo "requeue cleanup FAILED: rerun cleanup-requeue-abandoned" >&2; exit 1; }; fi; }; \
	  trap cleanup EXIT; trap 'exit 130' INT TERM; \
	  $(MAKE) -s -f "$(lastword $(MAKEFILE_LIST))" guard-requeue KUBECONFIG="$(KUBECONFIG)" \
	    REQUEUE_REQUEST_SECONDS=$(REQUEUE_REQUEST_SECONDS) REQUEUE_EXPECTED_SERVER="$(REQUEUE_EXPECTED_SERVER)" \
	    PROD_CONFIRM="$(PROD_CONFIRM)" ENV=$(ENV) || exit 1; \
	  if [ "$(ENV)" = "preprod" ]; then test "$(PREPROD_CONFIRM)" = "1" || { echo "PREPROD_CONFIRM=1 is required" >&2; exit 1; }; fi; \
	  { [ ! -L "$(REQUEUE_RENDER_OUT)" ] && [ -f "$(REQUEUE_RENDER_OUT)" ]; } \
	    || { echo "REQUEUE_RENDER_OUT must be the regular render file" >&2; exit 1; }; \
	  remote_ok=1; \
	  $(REQUEUE_KB) delete $(REQUEUE_OBJECTS) --ignore-not-found --wait=true >/dev/null 2>&1 \
	    || { echo "could not clear a previous requeue" >&2; exit 1; }; \
	  $(REQUEUE_KB) create -f "$(REQUEUE_RENDER_OUT)" >/dev/null \
	    || { echo "kubectl create refused" >&2; exit 1; }; \
	  deadline=$$(( $$(date +%s) + $(REQUEUE_WAIT_SECONDS) )); \
	  while :; do \
	    state="$$($(REQUEUE_KB) get job radar-refresh-requeue-abandoned -o jsonpath='{.status.succeeded}/{.status.failed}')" \
	      || { echo "could not read the requeue Job" >&2; break; }; \
	    case "$$state" in 1/*) status=0; break;; */[1-9]*) echo "requeue Job failed" >&2; break;; esac; \
	    [ "$$(date +%s)" -lt "$$deadline" ] || { echo "requeue Job did not finish in time" >&2; break; }; \
	    sleep $(REQUEUE_POLL_SECONDS); \
	  done; \
	  $(REQUEUE_KB) logs job/radar-refresh-requeue-abandoned || true; \
	  exit $$status

.PHONY: cleanup-requeue-abandoned
cleanup-requeue-abandoned: ## Delete the requeue Job + script ConfigMap (guarded, idempotent)
	@set -u; \
	  test "$(ENV)" = "preprod" -o "$(ENV)" = "prod" || { echo "cleanup guard refused: ENV=preprod or ENV=prod is required, no remote delete" >&2; exit 1; }; \
	  test -n "$(KUBECONFIG)" -a -f "$(KUBECONFIG)" || { echo "cleanup guard refused: KUBECONFIG file is required, no remote delete" >&2; exit 1; }; \
	  if [ "$(ENV)" = "prod" ]; then test "$(PROD_CONFIRM)" = "1" || { echo "cleanup guard refused: PROD_CONFIRM=1 is required for ENV=prod, no remote delete" >&2; exit 1; }; fi; \
	  $(MAKE) -s -f "$(lastword $(MAKEFILE_LIST))" guard-requeue KUBECONFIG="$(KUBECONFIG)" \
	    REQUEUE_REQUEST_SECONDS=$(REQUEUE_REQUEST_SECONDS) REQUEUE_EXPECTED_SERVER="$(REQUEUE_EXPECTED_SERVER)" \
	    PROD_CONFIRM="$(PROD_CONFIRM)" ENV=$(ENV) \
	    || { echo "cleanup guard refused, no remote delete" >&2; exit 1; }; \
	  echo "cleanup guard: $(ENV) identity confirmed"; \
	  $(REQUEUE_KB) delete $(REQUEUE_OBJECTS) --ignore-not-found --wait=true

.PHONY: test-requeue-abandoned
test-requeue-abandoned: ## Hermetic render tests of the requeue Job (no cluster)
	@bash "$(REQUEUE_DIR)/requeue-abandoned.test.sh"

# --- refresh-requeue-recurrent CronJob --------------------------------------
# Daily catch-up of the abandoned stock (seat probe, then capped requeue;
# see requeue-recurrent/cronjob.yaml). Applied ONLY by the CD steps gated on
# REFRESH_REQUEUE_CRONJOB_PREPROD_ENABLED / REFRESH_REQUEUE_CRONJOB_PROD_ENABLED
# — DISARMED by default, like REFRESH_CRONJOB_PROD_ENABLED for radar-refresh-pv.
RECURRENT_DIR := $(OVERLAY)/requeue-recurrent
RECURRENT_PROD_DIR := $(ROOT)/deploy/k8s/refresh-cronjobs/requeue-recurrent-prod
REQUEUE_STAGGER_AWK := $(OVERLAY)/requeue-stagger.awk

.PHONY: bundle-requeue-recurrent
bundle-requeue-recurrent: ## Regenerate the self-contained recurrent bundle (esbuild 0.25.12, pinned)
	@docker run --rm --user "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -v "$(ROOT):/workspace" -w /workspace node:24-bookworm-slim \
	  sh -ceu 'npm install --no-save --ignore-scripts esbuild@0.25.12 >/dev/null 2>&1; node deploy/k8s/refresh-cronjobs/requeue-recurrent/bundle.mjs'

.PHONY: render-requeue-recurrent
render-requeue-recurrent: ## Render the recurrent requeue CronJob (ENV=preprod|prod)
	@test "$(ENV)" = "preprod" -o "$(ENV)" = "prod" || { echo "ENV=preprod or ENV=prod is required" >&2; exit 1; }
	@[[ "$(REQUEUE_IMAGE_REF)" =~ ^ghcr\.io/rhanka/radar-api-jobs@sha256:[0-9a-f]{64}$$ ]] \
	  || { echo "REQUEUE_IMAGE_REF must be the radar API immutable digest" >&2; exit 1; }
	@test -n "$(REQUEUE_RENDER_OUT)" || { echo "REQUEUE_RENDER_OUT is required" >&2; exit 1; }
	@set -o pipefail; umask 077; overlay="$(RECURRENT_DIR)"; \
	  [ "$(ENV)" = "prod" ] && overlay="$(RECURRENT_PROD_DIR)"; \
	  kubectl kustomize --load-restrictor LoadRestrictionsNone "$$overlay" \
	    | sed -e "s#$(PLACEHOLDER)#$(REQUEUE_IMAGE_REF)#g" \
	    > "$(REQUEUE_RENDER_OUT)"
	@test "$$(grep -c '^kind: CronJob$$' "$(REQUEUE_RENDER_OUT)")" -eq 1
	@test "$$(grep -c '^kind: ConfigMap$$' "$(REQUEUE_RENDER_OUT)")" -eq 1
	@grep -q '^  namespace: $(REQUEUE_NS)$$' "$(REQUEUE_RENDER_OUT)"
	@! grep -q 'PINNED-BY-CI\|radar-api-jobs:latest' "$(REQUEUE_RENDER_OUT)"

.PHONY: trigger-requeue-recurrent
trigger-requeue-recurrent: ## Ad hoc run of the recurrent requeue (create Job from CronJob)
	@test -n "$(RUN_ID)" || { echo "RUN_ID is required" >&2; exit 1; }
	@$(MAKE) -s -f "$(lastword $(MAKEFILE_LIST))" guard-requeue KUBECONFIG="$(KUBECONFIG)" \
	  REQUEUE_REQUEST_SECONDS=$(REQUEUE_REQUEST_SECONDS) REQUEUE_EXPECTED_SERVER="$(REQUEUE_EXPECTED_SERVER)" \
	  PROD_CONFIRM="$(PROD_CONFIRM)" ENV=$(ENV) || exit 1
	@if [ "$(ENV)" = "preprod" ]; then test "$(PREPROD_CONFIRM)" = "1" || { echo "PREPROD_CONFIRM=1 is required" >&2; exit 1; }; fi
	@$(REQUEUE_K) create job "radar-refresh-requeue-abandoned-adhoc-$(RUN_ID)" --from=cronjob/radar-refresh-requeue-abandoned

.PHONY: test-requeue-recurrent
test-requeue-recurrent: ## Hermetic render tests of the recurrent CronJob (no cluster)
	@bash "$(RECURRENT_DIR)/requeue-recurrent.test.sh"

.PHONY: diagnose-preprod
diagnose-preprod: guard-preprod
	@test -n "$(RUN_ID)" || { echo "RUN_ID is required" >&2; exit 1; }
	@$(K) get job "radar-refresh-pv-$(RUN_ID)" \
	  -o jsonpath='{range .status.conditions[*]}{.type}{"="}{.status}{" reason="}{.reason}{" message="}{.message}{"\n"}{end}'
	@$(K) get events --field-selector "involvedObject.name=radar-refresh-pv-$(RUN_ID)" \
	  -o custom-columns=TIME:.lastTimestamp,TYPE:.type,REASON:.reason,MESSAGE:.message
	@$(K) get resourcequota preprod-cap -o jsonpath='requests.cpu={.status.used.requests\.cpu}/{.status.hard.requests\.cpu}{"\n"}limits.cpu={.status.used.limits\.cpu}/{.status.hard.limits\.cpu}{"\n"}requests.memory={.status.used.requests\.memory}/{.status.hard.requests\.memory}{"\n"}limits.memory={.status.used.limits\.memory}/{.status.hard.limits\.memory}{"\n"}'
