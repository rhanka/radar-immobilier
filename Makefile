SHELL := /bin/bash

ifneq ($(SKIP_DOTENV),1)
-include .env
endif
-include deploy/ci/object-storage-prod.mk
-include tools/classif/classif.mk

# ── Environment / project ─────────────────────────────────────────────
ENV ?= dev
export COMPOSE_PROJECT_NAME ?= radar-$(ENV)

# UIDFIX-EX1: run bind-mount writer services as the host user so
# container outputs stay host-owned (no sudo cleanup). Compose
# interpolates UID/GID (docker-compose.dev/.test/.e2e.yml).
# `?=` respects a caller-provided UID/GID (Sentropic PRs #973/#987
# pattern). Raw `docker run` writers live in standalone scripts that
# never include this Makefile, so they pass `--user "$(id -u):$(id -g)"
# -e HOME=/tmp` literally at their call sites; no shared variable here.
export UID ?= $(shell id -u)
export GID ?= $(shell id -g)

DOCKER_COMPOSE        ?= docker compose
COMPOSE_FILES_BASE    := -f docker-compose.yml
COMPOSE_FILES_DEV     := $(COMPOSE_FILES_BASE) -f docker-compose.dev.yml
COMPOSE_FILES_TEST    := $(COMPOSE_FILES_BASE) -f docker-compose.test.yml
COMPOSE_FILES_E2E     := $(COMPOSE_FILES_BASE) -f docker-compose.e2e.yml

# Per-branch port mapping (defaults align with BR-00 baseline).
export API_PORT            ?= 8801
export UI_PORT             ?= 5301
export MAILDEV_UI_PORT     ?= 1101
export POSTGRES_HOST_PORT  ?= 5532
export S3_HOST_PORT        ?= 9100
# (No S3 console port: adobe/s3mock serves only the S3 API, not a web console.)
export OBSCURA_HOST_PORT   ?= 9222
export MAILDEV_SMTP_HOST_PORT ?= 1025

# URLs surfaced to the UI build. Empty by default so the Vite dev server can
# proxy same-origin API checks without browser CORS requirements.
export VITE_API_BASE_URL ?=
export API_PROXY_TARGET ?= http://api:3000

# Image versioning derived from source hashes (built in BR-02+).
export API_VERSION ?= dev
export UI_VERSION  ?= dev
export E2E_VERSION ?= dev
export REGISTRY ?= ghcr.io/rhanka
# Local compose builds the api `jobs` target (docker-compose.e2e.yml), so the
# local push below targets radar-api-jobs; radar-api (`service`) is CI-only.
export API_IMAGE ?= $(REGISTRY)/radar-api-jobs
export UI_IMAGE ?= $(REGISTRY)/radar-ui

# ── Kubernetes (radar as a sentropic app) ─────────────────────────────
# Manifests are PREPARED here and validated offline; deploying to a live
# cluster is a deliberate human action with cluster creds (see deploy/k8s/README.md).
KUBECTL              ?= kubectl
K8S_MANIFEST_DIR     ?= deploy/k8s
K8S_NAMESPACE        ?= radar-immobilier
OBJECT_STORAGE_INVENTORY_DIR := deploy/k8s/object-storage-inventory-preprod
OBJECT_STORAGE_INVENTORY_NAMESPACE := radar-immobilier-preprod
OBJECT_STORAGE_OVH_SERVER := https://hlhedx.c1.bhs5.k8s.ovh.net
OBJECT_STORAGE_RAW_REBIND_PATCH := $(OBJECT_STORAGE_INVENTORY_DIR)/raw-api-rebind-patch.yaml
OBJECT_STORAGE_DOCS_BUCKET_JOB := $(OBJECT_STORAGE_INVENTORY_DIR)/docs-bucket-job.yaml
override OBJECT_STORAGE_DOCS_OFFICIAL_DIGEST := 52646a7b56c16b912f889c9d8dec471ec0eadd0eb77de9b70056315c10ef0425
# Set to 1 only when a real KUBECONFIG is present to additionally run a
# server-side dry-run. Offline render works with no cluster.
K8S_VALIDATE_WITH_CLUSTER ?= 0

.DEFAULT_GOAL := help

# ─────────────────────────────────────────────────────────────────────
# Help
# ─────────────────────────────────────────────────────────────────────

.PHONY: help
help: ## Show this help
	@echo "Available targets:"
	@grep -E '^[a-zA-Z0-9_.-]+:.*?##' $(MAKEFILE_LIST) \
	  | awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[32m%-28s\033[0m %s\n", $$1, $$2}'

# ─────────────────────────────────────────────────────────────────────
# Lifecycle
# ─────────────────────────────────────────────────────────────────────

.PHONY: dev
dev: chown-dev-node-modules ## Start the dev stack (api + postgres + minio + obscura + maildev + ui-dev)
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_DEV) up -d --build
	@$(MAKE) s3-init ENV=$(ENV)

.PHONY: down
down: ## Stop and remove the current compose stack
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_DEV) down

.PHONY: clean
clean: ## Stop the stack and remove volumes for the current ENV
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_DEV) down -v
# Test stacks (ENV=test-*) declare their node_modules volumes only in
# docker-compose.test.yml, so a dev-files-only `down -v` leaks them.
# For test ENVs, also run the test-files `down -v` so both volume sets
# are removed. Other ENVs keep the single dev-files `down -v` unchanged.
ifneq (,$(filter test-%,$(ENV)))
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_TEST) down -v
endif

.PHONY: ps
ps: ## Show services of the current ENV
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_DEV) ps

.PHONY: ps-all
ps-all: ## Show ALL containers on the host (any project)
	docker ps -a

.PHONY: logs
logs: ## Tail logs of the current ENV
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_DEV) logs -f --tail=200

.PHONY: logs-%
logs-%: ## Tail logs of a single service (api, ui, postgres, minio, obscura, maildev)
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_DEV) logs -f --tail=200 $*

.PHONY: sh-%
sh-%: ## Open a shell in a service (api, ui, postgres, minio, obscura, maildev)
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_DEV) exec $* /bin/bash || \
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_DEV) exec $* /bin/sh

.PHONY: exec-%
exec-%: ## Exec arbitrary CMD="..." inside a service container
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_DEV) exec $* sh -c "$$CMD"

# ─────────────────────────────────────────────────────────────────────
# Quality gates
# ─────────────────────────────────────────────────────────────────────

# Run a one-off command in the api workspace container, no service deps
# started (used for build-time gates: install / typecheck / lint / build).
COMPOSE_RUN_API_NODEPS := $(DOCKER_COMPOSE) $(COMPOSE_FILES_DEV) run --rm --no-deps -T api

# UIDFIX-EX1: fresh named node_modules volumes are root-owned; hand them
# to the host user once (one-off root run) before the UID-mapped api
# service installs into them. Fast path: skip when already host-owned.
# The host-side mkdir -p runs first so Docker does not create the
# bind-mount points as root-owned empty stubs in the workspace.
# The test one-off also removes the bind-mount node_modules trees
# (ui/, packages/*/) as root: `npm ci` recreates them as the host
# user, and a tree left by another stack or user must never block
# the clean with EACCES (observed on CI, Quality gates step Test).
# Blast radius (F5): that rm -rf runs on every `make test*` and
# deletes host-bind trees outside the test stack's own volumes.
.PHONY: chown-test-node-modules
chown-test-node-modules: ## Hand test named node_modules volumes to the host user
	@mkdir -p node_modules api/node_modules
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_TEST) build api
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_TEST) run --rm --no-deps -T -u 0:0 --entrypoint sh api -c '[ "$$(stat -c %u /workspace/node_modules)" = "$(UID)" ] || chown -R $(UID):$(GID) /workspace/node_modules /workspace/api/node_modules; rm -rf /workspace/ui/node_modules /workspace/packages/*/node_modules'

.PHONY: chown-dev-node-modules
chown-dev-node-modules: ## Hand dev named node_modules volumes to the host user
	@mkdir -p node_modules api/node_modules ui/node_modules
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_DEV) build api
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_DEV) run --rm --no-deps -T -u 0:0 --entrypoint sh api -c '[ "$$(stat -c %u /workspace/node_modules)" = "$(UID)" ] || chown -R $(UID):$(GID) /workspace/node_modules /workspace/api/node_modules'
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_DEV) run --rm --no-deps -T -u 0:0 --entrypoint sh ui -c '[ "$$(stat -c %u /workspace/ui/node_modules)" = "$(UID)" ] || chown -R $(UID):$(GID) /workspace/ui/node_modules'

.PHONY: typecheck
typecheck: chown-dev-node-modules ## TypeScript typecheck across the workspace
	$(COMPOSE_RUN_API_NODEPS) npm run typecheck --workspaces --if-present

.PHONY: lint
lint: chown-dev-node-modules ## Lint across the workspace (ESLint flat config)
	$(COMPOSE_RUN_API_NODEPS) npx eslint .

.PHONY: audit
audit: ## Run npm audit gate (fails on critical or high vulnerabilities)
	npm audit --audit-level=critical

.PHONY: audit-security
audit-security: chown-dev-node-modules ## Run HIGH/CRITICAL audit gate with expiring register exceptions
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_DEV) run --rm --no-deps -T --entrypoint node api tools/security/audit-gate.mjs

.PHONY: test-audit-security
test-audit-security: chown-dev-node-modules ## Test audit matching and expiry without network access
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_DEV) run --rm --no-deps -T --entrypoint node api --test --test-concurrency=1 tools/security/*.test.mjs

.PHONY: format
format: ## Auto-format (prettier / dprint, defined later)
	@echo "[format] no formatter wired yet — placeholder for a later branch"

.PHONY: build
build: chown-dev-node-modules ## Build all workspaces
	$(COMPOSE_RUN_API_NODEPS) npm run build --workspace=api
	$(COMPOSE_RUN_API_NODEPS) npm run build --workspace=ui

.PHONY: build-ui-artifact
build-ui-artifact: chown-dev-node-modules ## Build the UI for artifact publication (named reader-op transport, relay basemap, /__app API base)
	# NOTE: the artifact variables live in ONE place, the root `build:artifact`
	# script named by sentropic.artifact.json (G0 v3 §4.1), which every
	# executor (caller, CI, sandbox) runs. `make build` is untouched.
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_DEV) run --rm --no-deps -T api npm run build:artifact

.PHONY: smoke-ui-bundle
smoke-ui-bundle: ## Fail if the production UI bundle embeds Svelte's server runtime
	@test -d ui/dist/assets || { echo "[smoke-ui-bundle] ui/dist/assets missing; run make build first"; exit 1; }
	@if grep -R -E 'lifecycle_function_unavailable|`mount\(\.\.\.\)` is not available on the server|src/internal/server/render-context|node:async_hooks' ui/dist/assets >/tmp/radar-ui-bundle-smoke.txt; then \
	  echo "[smoke-ui-bundle] server-only Svelte runtime found in browser bundle"; \
	  cat /tmp/radar-ui-bundle-smoke.txt; \
	  exit 1; \
	fi
	@echo "[smoke-ui-bundle] browser bundle does not contain Svelte server runtime"

.PHONY: smoke-ui-image-bundle
smoke-ui-image-bundle: ## Fail if the built UI image embeds Svelte's server runtime
	@scratch=$$(mktemp -d); cid=$$(docker create radar-immobilier-ui:$(UI_VERSION)); trap "rm -rf $$scratch; docker rm -f $$cid >/dev/null 2>&1" EXIT; \
	docker cp $$cid:/usr/share/nginx/html/assets $$scratch/assets 2>/dev/null || { echo "[smoke-ui-image-bundle] /usr/share/nginx/html/assets missing"; exit 1; }; \
	if grep -R -E "lifecycle_function_unavailable|mount\(\.\.\.\) is not available on the server|src/internal/server/render-context|node:async_hooks" $$scratch/assets >$$scratch/smoke.txt; then echo "[smoke-ui-image-bundle] server-only Svelte runtime found in browser image"; cat $$scratch/smoke.txt; exit 1; fi; \
	echo "[smoke-ui-image-bundle] browser image does not contain Svelte server runtime"

.PHONY: smoke-ui-mjs-mime
smoke-ui-mjs-mime: ## Fail if nginx serves the pdf.js worker (.mjs) with a non-JS MIME
	@# The pdf.js worker is bundled by Vite as `pdf.worker.min-*.mjs`. pdf.js loads
	@# it via `new Worker(src, { type: "module" })`; browsers REJECT a module worker
	@# whose Content-Type is not a JavaScript MIME (octet-stream) → loadError → the
	@# "preuve non rendue" fallback. nginx 1.27's stock mime.types maps .js but NOT
	@# .mjs, so the radar-ui nginx conf MUST map .mjs explicitly. Boot the built
	@# image and assert the worker is served as a JavaScript MIME. The asset
	@# fallback copies files host-side (`docker cp`): the hardened `web`
	@# runtime base has no shell to `docker exec` into.
	@set -e; \
	  cid=$$(docker run -d -p 18093:8080 radar-immobilier-ui:$(UI_VERSION)); \
	  trap "docker rm -f $$cid >/dev/null 2>&1" EXIT; \
	  for i in $$(seq 1 30); do curl -sf -o /dev/null http://localhost:18093/ 2>/dev/null && break; sleep 0.3; done; \
	  mjs=$$(curl -s http://localhost:18093/ | grep -oE '/assets/[A-Za-z0-9_.-]+\.mjs' | head -1); \
	  if [ -z "$$mjs" ]; then scratch=$$(mktemp -d); docker cp $$cid:/usr/share/nginx/html/assets $$scratch/assets >/dev/null 2>&1; name=$$(ls $$scratch/assets/*.mjs 2>/dev/null | head -1 | xargs -r basename); rm -rf $$scratch; { test -n "$$name" && mjs=/assets/$$name; } || true; fi; \
	  test -n "$$mjs" || { echo "[smoke-ui-mjs-mime] no .mjs asset found in image"; exit 1; }; \
	  ct=$$(curl -s -o /dev/null -w '%{content_type}' "http://localhost:18093$$mjs"); \
	  echo "[smoke-ui-mjs-mime] $$mjs -> $$ct"; \
	  case "$$ct" in \
	    text/javascript*|application/javascript*) echo "[smoke-ui-mjs-mime] OK (module worker loads)";; \
	    *) echo "[smoke-ui-mjs-mime] BAD MIME for .mjs ($$ct): pdf.js module worker will be rejected by the browser"; exit 1;; \
	  esac

# ─────────────────────────────────────────────────────────────────────
# Tests
# ─────────────────────────────────────────────────────────────────────

# The test stack uses its own node_modules volumes (isolated from dev), so
# it installs deps itself via `npm ci` before migrating and running tests.
# Vitest pool, forwarded as `--pool=$(VITEST_POOL)` by test/test-api/test-ui.
# Default `forks` keeps the historical behaviour unchanged. Kiri's
# container runtime refuses kill() between processes of a container, so
# the forks pool crashes at teardown there (kill EACCES); on kiri run
# `make test VITEST_POOL=threads ENV=test-...` instead.
VITEST_POOL ?= forks
.PHONY: test
test: chown-test-node-modules ## Run unit + integration tests (boots postgres + minio)
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_TEST) up -d postgres minio
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_TEST) run --rm -T api sh -c "\
	  npm ci && \
	  npm run db:migrate --workspace=api && \
	  npm run test --workspaces --if-present -- --pool=$(VITEST_POOL)"

.PHONY: test-api
test-api: chown-test-node-modules ## Run API tests (SCOPE=<file> for scoped runs)
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_TEST) up -d postgres minio
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_TEST) run --rm -T api sh -c "\
	  npm ci && \
	  npm run db:migrate --workspace=api && \
	  npm run test --workspace=api -- --pool=$(VITEST_POOL) $(SCOPE)"

.PHONY: test-ui
test-ui: chown-dev-node-modules ## Run UI unit tests (SCOPE=<file> for scoped runs)
	$(COMPOSE_RUN_API_NODEPS) npm run test --workspace=ui -- --pool=$(VITEST_POOL) $(SCOPE)

.PHONY: test-immo-mcp
test-immo-mcp: chown-test-node-modules ## Run isolated MCP tests (SCOPE=<file>, excludes service E2E)
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_TEST) run --rm --no-deps -T api sh -c "\
	  npm ci && \
	  npm run test --workspace=packages/immo-mcp -- --exclude '**/*.e2e.test.ts' $(SCOPE)"

.PHONY: test-e2e
test-e2e: ## Real-stack Playwright suite on production images (ENV=test-* only, always down -v)
	ENV=$(ENV) E2E_SPEC="$(E2E_SPEC)" bash tools/make/e2e-real.sh

.PHONY: test-e2e-down
test-e2e-down: ## Tear down the real-stack e2e compose project of ENV (down -v)
	ENV=$(ENV) bash tools/make/e2e-real.sh down

.PHONY: test-smoke
test-smoke: ## Smoke test against deployed env
	@echo "[test-smoke] placeholder for BR-12"

# ─────────────────────────────────────────────────────────────────────
# Database (Postgres)
# ─────────────────────────────────────────────────────────────────────

.PHONY: db-init
db-init: ## Bring up postgres and apply migrations
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_DEV) up -d postgres
	@$(MAKE) db-migrate ENV=$(ENV)

.PHONY: db-generate
db-generate: chown-dev-node-modules ## Generate a Drizzle migration from the schema
	$(COMPOSE_RUN_API_NODEPS) npm run db:generate --workspace=api

.PHONY: db-migrate
db-migrate: chown-dev-node-modules ## Run Drizzle migrations against the running postgres
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_DEV) run --rm -T api npm run db:migrate --workspace=api

.PHONY: db-backup
.PHONY: db-backfill-signal-metadata
db-backfill-signal-metadata: chown-dev-node-modules ## Idempotently rebuild fine signal metadata under city locks
	$(COMPOSE_RUN_API_NODEPS) npx tsx api/src/db/scripts/backfill-signal-metadata.ts

db-backup: ## pg_dump backup
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_DEV) exec -T postgres \
	  pg_dump -U $(POSTGRES_USER) $(POSTGRES_DB) > backups/$(ENV)-$(shell date +%Y%m%d-%H%M%S).sql

.PHONY: db-restore
db-restore: ## pg_restore from SQL=<file>
	@test -n "$$SQL" || (echo "Pass SQL=<path>"; exit 1)
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_DEV) exec -T postgres \
	  psql -U $(POSTGRES_USER) -d $(POSTGRES_DB) < $$SQL

.PHONY: db-seed
db-seed: ## Seed the dev DB with fixtures
	@echo "[db-seed] placeholder for BR-02"

.PHONY: db-query
db-query: ## Run a one-shot query: make db-query QUERY="SELECT 1"
	@test -n "$$QUERY" || (echo "Pass QUERY=\"...\""; exit 1)
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_DEV) exec -T postgres \
	  psql -U $(POSTGRES_USER) -d $(POSTGRES_DB) -c "$$QUERY"

.PHONY: db-status
db-status: ## Check DB readiness
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_DEV) exec -T postgres \
	  pg_isready -U $(POSTGRES_USER) -d $(POSTGRES_DB)

# ─────────────────────────────────────────────────────────────────────
# Admission sync prod -> preprod (lot I1, converged R2 §2.6)
# Needs BRANCH exception I1-EX1 (additive targets only, see plan file).
# FILE paths must be repo-relative (visible inside the container mount).
# ─────────────────────────────────────────────────────────────────────

.PHONY: admission-keygen
admission-keygen: chown-test-node-modules ## Print a fresh Ed25519 admission keypair JSON (owner stores it; nothing is created)
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_TEST) run --rm --no-deps -T api sh -c "npm ci --silent && npm run --silent admission:keygen --workspace=api"

.PHONY: admission-snapshot
admission-snapshot: chown-test-node-modules ## Emit a signed FULL admission snapshot from the DB (prod emitter, prints envelope JSON)
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_TEST) up -d postgres
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_TEST) run --rm -T -e ADMISSION_SIGNING_KEY api sh -c "npm ci --silent && npm run --silent admission:snapshot --workspace=api"

.PHONY: admission-ingest
admission-ingest: chown-test-node-modules ## Apply a signed admission envelope file (preprod ingest, FILE=<envelope.json>)
	@test -n "$(FILE)" || (echo "Pass FILE=<envelope.json> (repo-relative, visible in the container)"; exit 1)
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_TEST) up -d postgres
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_TEST) run --rm -T -e ADMISSION_SYNC_ENABLED -e ADMISSION_PROD_PUBLIC_KEYS api sh -c "npm ci --silent && npm run --silent db:migrate --workspace=api && npm run --silent admission:ingest --workspace=api -- --file /workspace/$(FILE)"

.PHONY: admission-verify
admission-verify: chown-test-node-modules ## Offline signature check of an envelope file (FILE=<envelope.json>, no DB writes)
	@test -n "$(FILE)" || (echo "Pass FILE=<envelope.json>"; exit 1)
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_TEST) run --rm --no-deps -T -e ADMISSION_PROD_PUBLIC_KEYS api sh -c "npm ci --silent && npm run --silent admission:verify --workspace=api -- --file /workspace/$(FILE)"

# ─────────────────────────────────────────────────────────────────────
# Object storage (adobe/s3mock local, OVH S3 in deployed environments)
# ─────────────────────────────────────────────────────────────────────
# NOTE: the `minio`-named service now runs adobe/s3mock (MinIO closed all its
# public images). s3mock has no `mc` client and pre-creates its buckets via the
# `initialBuckets` env in docker-compose.yml, so these targets no longer shell
# out to `mc`; the status/ls helpers hit s3mock's S3 HTTP API with the busybox
# `wget` already in the image (no extra image added).

.PHONY: s3-init
s3-init: ## No-op: buckets are pre-created by s3mock (initialBuckets)
	@echo "[s3-init] buckets are auto-created by s3mock (initialBuckets in docker-compose.yml) — nothing to do"

.PHONY: s3-status
s3-status: ## List buckets (raw S3 ListBuckets XML from s3mock)
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_DEV) exec -T minio \
	  wget -q -O - http://localhost:9000/

.PHONY: s3-ls
s3-ls: ## List keys under PREFIX=<prefix> (raw S3 ListObjectsV2 XML from s3mock)
	@test -n "$$PREFIX" || (echo "Pass PREFIX=raw/<...>"; exit 1)
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_DEV) exec -T minio \
	  wget -q -O - "http://localhost:9000/$${S3_BUCKET:-radar-immobilier-raw}?list-type=2&prefix=$$PREFIX"

# ─────────────────────────────────────────────────────────────────────
# Worker live (config-only PV cities → scraping object store)
# ─────────────────────────────────────────────────────────────────────

.PHONY: worker-live
worker-live: chown-dev-node-modules ## Live-scrape config-only PV cities → configured object storage (CITIES="a b", LIMIT=n)
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_DEV) run --rm -T \
	  -e LIVE_SCRAPE_LIMIT=$(LIMIT) api \
	  npx tsx src/scripts/worker-live.ts $(CITIES)

# ─────────────────────────────────────────────────────────────────────
# Golden fixtures (L5 — SPEC_PERSISTENCE_S3_FIRST §3)
# ─────────────────────────────────────────────────────────────────────

.PHONY: fixture-promote
fixture-promote: chown-dev-node-modules ## Promote an S3/local PV capture to a golden fixture (CITY, INDEX_URL, INDEX_HTML, PV_URL, PV_TEXT[, OUT, STDOUT=1])
	$(COMPOSE_RUN_API_NODEPS) \
	  -e CITY="$(CITY)" -e CITY_LABEL="$(CITY_LABEL)" \
	  -e INDEX_URL="$(INDEX_URL)" -e INDEX_HTML="$(INDEX_HTML)" \
	  -e PV_URL="$(PV_URL)" -e PV_TEXT="$(PV_TEXT)" \
	  -e INDEX_SHA256="$(INDEX_SHA256)" -e PV_SHA256="$(PV_SHA256)" \
	  -e FETCHED_AT="$(FETCHED_AT)" -e OUT="$(OUT)" -e STDOUT="$(STDOUT)" \
	  api npx tsx packages/radar-sources/src/scripts/fixture-promote.ts

# ─────────────────────────────────────────────────────────────────────
# Dependency installation (workspace-aware)
# ─────────────────────────────────────────────────────────────────────

.PHONY: install
install: chown-dev-node-modules ## Install root workspace deps (no service deps started)
	$(COMPOSE_RUN_API_NODEPS) npm install

.PHONY: install-api
install-api: chown-dev-node-modules ## Add a dep to api: make install-api LIB=foo (VAR=-D for devDeps)
	@test -n "$$LIB" || (echo "Pass LIB=<name>"; exit 1)
	$(COMPOSE_RUN_API_NODEPS) npm --workspace=api install $$VAR $$LIB

.PHONY: install-ui
install-ui: chown-dev-node-modules ## Add a dep to ui: make install-ui LIB=foo
	@test -n "$$LIB" || (echo "Pass LIB=<name>"; exit 1)
	$(COMPOSE_RUN_API_NODEPS) npm --workspace=ui install $$VAR $$LIB

.PHONY: install-dev
install-dev: chown-dev-node-modules ## Add a devDep at workspace root: make install-dev LIB=foo
	@test -n "$$LIB" || (echo "Pass LIB=<name>"; exit 1)
	$(COMPOSE_RUN_API_NODEPS) npm install -D $$LIB

.PHONY: build-api-image
build-api-image: ## Build the production api image from api/Dockerfile
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_E2E) build api

.PHONY: build-ui-image
build-ui-image: ## Build the production ui image from ui/Dockerfile
	$(DOCKER_COMPOSE) $(COMPOSE_FILES_E2E) build ui

.PHONY: build-images
build-images: build-api-image build-ui-image ## Build production api + ui images

.PHONY: registry-login
registry-login: ## Login docker to GHCR using the active GitHub CLI session
	gh auth token | docker login ghcr.io -u "$$(gh api user --jq .login)" --password-stdin

.PHONY: push-api-image
push-api-image: ## Push API image (API_VERSION=<tag>, also updates latest)
	docker tag radar-immobilier-api:$(API_VERSION) $(API_IMAGE):$(API_VERSION)
	docker tag radar-immobilier-api:$(API_VERSION) $(API_IMAGE):latest
	docker push $(API_IMAGE):$(API_VERSION)
	docker push $(API_IMAGE):latest

.PHONY: push-ui-image
push-ui-image: ## Push UI image (UI_VERSION=<tag>)
	docker tag radar-immobilier-ui:$(UI_VERSION) $(UI_IMAGE):$(UI_VERSION)
	docker push $(UI_IMAGE):$(UI_VERSION)

.PHONY: push-images
push-images: push-api-image push-ui-image ## Push production api + ui images

# ─────────────────────────────────────────────────────────────────────
# Commit helper
# ─────────────────────────────────────────────────────────────────────
# No automatic co-authoring trailer (project policy).

.PHONY: commit
commit: ## Commit staged changes: make commit MSG="type(scope): description"
	@test -n "$$MSG" || (echo "Pass MSG=\"...\""; exit 1)
	git commit -m "$$MSG"

# ─────────────────────────────────────────────────────────────────────
# OpenAPI / schemas
# ─────────────────────────────────────────────────────────────────────

.PHONY: openapi-json
openapi-json: ## Dump OpenAPI JSON
	@echo "[openapi-json] placeholder for BR-02"

# ─────────────────────────────────────────────────────────────────────
# Deployment (placeholders, real impl in BR-03 / BR-04)
# ─────────────────────────────────────────────────────────────────────

.PHONY: deploy-gh-pages
deploy-gh-pages: ## Deploy the SPA to GitHub Pages
	@echo "[deploy-gh-pages] wired in BR-03"
	@exit 1

.PHONY: k8s-validate
k8s-validate: ## Validate the radar/sentropic-app manifests offline (no cluster)
	@command -v $(KUBECTL) >/dev/null 2>&1 || { echo "[k8s-validate] kubectl not found"; exit 1; }
	@echo "[k8s-validate] rendering $(K8S_MANIFEST_DIR) with kustomize…"
	@$(KUBECTL) kustomize $(K8S_MANIFEST_DIR) >/dev/null
	@echo "[k8s-validate] structural check (every doc has apiVersion + kind)…"
	@$(KUBECTL) kustomize $(K8S_MANIFEST_DIR) \
	  | awk 'BEGIN{RS="\n---\n"} /[^[:space:]]/ { if ($$0 !~ /apiVersion:/ || $$0 !~ /kind:/) { print "missing apiVersion/kind in a document"; bad=1 } } END{ exit bad }'
	@$(MAKE) --no-print-directory document-date-recovery-validate
	@echo "[k8s-validate] every Job script is an esbuild entrypoint of api/Dockerfile…"
	@bash deploy/ci/check-image-entrypoints.sh
	@bash deploy/ci/check-image-entrypoints.test.sh >/dev/null
	@echo "[k8s-validate] H3 preprod render stays disabled and isolated…"
	@bash deploy/ci/check-h3-preprod-render.sh
	@bash deploy/ci/check-h3-preprod-render.test.sh >/dev/null
	@bash deploy/ci/check-h3-activation-render.test.sh >/dev/null
	@bash deploy/ci/check-h3-transition-render.test.sh >/dev/null
	@bash deploy/ci/check-h3-discrimination.test.sh >/dev/null
	@bash deploy/ci/preflight-h3-preprod.test.sh >/dev/null
	@if [ "$(K8S_VALIDATE_WITH_CLUSTER)" = "1" ]; then \
	  echo "[k8s-validate] server-side dry-run (KUBECONFIG required)…"; \
	  $(KUBECTL) apply --dry-run=server -k $(K8S_MANIFEST_DIR); \
	else \
	  echo "[k8s-validate] offline render ok; set K8S_VALIDATE_WITH_CLUSTER=1 for a server dry-run"; \
	fi

# PREPARE-ONLY guardrail: deploying to a live cluster is a deliberate human
# action. This target validates and prints the exact apply command instead of
# applying, unless K8S_DEPLOY_CONFIRM=1 AND a KUBECONFIG is explicitly set.
.PHONY: deploy-k8s
deploy-k8s: ## Validate manifests; apply ONLY with K8S_DEPLOY_CONFIRM=1 + KUBECONFIG
	@$(MAKE) k8s-validate ENV=$(ENV)
	@if [ "$(K8S_DEPLOY_CONFIRM)" = "1" ] && [ -n "$$KUBECONFIG" ]; then \
	  echo "[deploy-k8s] applying to $$KUBECONFIG (namespace $(K8S_NAMESPACE))"; \
	  $(KUBECTL) apply -k $(K8S_MANIFEST_DIR); \
	else \
	  echo "[deploy-k8s] PREPARE-ONLY: not applied."; \
	  echo "  Human deploy step (with cluster creds):"; \
	  echo "    KUBECONFIG=<path> make deploy-k8s K8S_DEPLOY_CONFIRM=1 ENV=poc"; \
	fi

.PHONY: object-storage-inventory-preprod-validate
object-storage-inventory-preprod-validate: ## Render post-cutover support and assert the RAW inventory Job is retired
	@command -v $(KUBECTL) >/dev/null 2>&1 || { echo "[object-storage-inventory] kubectl not found"; exit 1; }
	@$(KUBECTL) kustomize --load-restrictor LoadRestrictionsNone \
	  $(OBJECT_STORAGE_INVENTORY_DIR) >/dev/null
	@$(KUBECTL) create --dry-run=client --validate=false \
	  -f $(OBJECT_STORAGE_RAW_REBIND_PATCH) -o name >/dev/null
	@test ! -e $(OBJECT_STORAGE_INVENTORY_DIR)/job.yaml

.PHONY: object-storage-inventory-preprod-start
object-storage-inventory-preprod-start: ## Retired after the OVH cutover
	@echo '[object-storage-inventory] retired: no MinIO inventory can be started'; exit 1

.PHONY: object-storage-docs-preprod-validate
object-storage-docs-preprod-validate: ## Validate post-cutover support and retired migration Jobs offline
	@command -v $(KUBECTL) >/dev/null 2>&1 || { echo "[object-storage-docs] kubectl not found"; exit 1; }
	@jq -n -f deploy/ci/docs-secret-from-raw.jq >/dev/null
	@jq -n -f deploy/ci/validate-docs-secret.jq >/dev/null
	@jq -n '[]' | jq -f deploy/ci/docs-canonical-manifest.jq >/dev/null
	@jq -n '{items:[]}' | jq -e -f deploy/ci/minio-removal-resources.jq >/dev/null
	@jq -n '{items:[]}' | jq -e -f deploy/ci/minio-removal-pods.jq >/dev/null
	@jq -n '{items:[]}' | jq --arg observedAt 2026-09-13T00:00:00Z \
	  -f deploy/ci/minio-removal-receipt.jq >/dev/null
	@bash -n deploy/ci/prove-docs-conditional-writes.sh \
	  deploy/ci/build-docs-expected-manifest.sh deploy/ci/copy-canonical-docs.sh \
	  deploy/ci/copy-canonical-docs.hermetic.test.sh deploy/ci/copy-canonical-docs-progress.sh
	@node --check deploy/ci/copy-canonical-docs.mjs
	@bash deploy/ci/minio-removal-idempotent.hermetic.test.sh
	@bash deploy/ci/copy-canonical-docs.hermetic.test.sh
	@$(KUBECTL) kustomize --load-restrictor LoadRestrictionsNone \
	  $(OBJECT_STORAGE_INVENTORY_DIR) >/dev/null
	@$(KUBECTL) create --dry-run=client --validate=false \
	  -f $(OBJECT_STORAGE_DOCS_BUCKET_JOB) -o name >/dev/null
	@for manifest in job.yaml docs-inventory-job.yaml docs-conditional-proof-job.yaml \
	  docs-copy-job.yaml docs-canonical-copy-job.yaml; do \
	  test ! -e "$(OBJECT_STORAGE_INVENTORY_DIR)/$$manifest"; \
	done

.PHONY: object-storage-docs-preprod-provision
object-storage-docs-preprod-provision: ## Create the concern-specific Secret and exact BHS DOCS bucket
	@if [ "$(OBJECT_STORAGE_DOCS_PROVISION_CONFIRM)" != "1" ] || [ "$(ENV)" != "preprod" ] || \
	  [ -z "$$KUBECONFIG" ]; then \
	  echo "[object-storage-docs] refused: require KUBECONFIG, OBJECT_STORAGE_DOCS_PROVISION_CONFIRM=1, ENV=preprod"; \
	  exit 1; \
	fi
	@$(MAKE) object-storage-docs-preprod-validate KUBECTL="$(KUBECTL)" ENV=$(ENV)
	@set -euo pipefail; namespace="$(OBJECT_STORAGE_INVENTORY_NAMESPACE)"; \
	  $(KUBECTL) -n "$$namespace" get secret radar-raw-s3-credentials -o json | \
	    jq -e -f deploy/ci/docs-secret-from-raw.jq | \
	    $(KUBECTL) apply -f - >/dev/null; \
	  job_ref="$$( $(KUBECTL) create -f $(OBJECT_STORAGE_DOCS_BUCKET_JOB) -o name )"; \
	  $(KUBECTL) -n "$$namespace" wait --for=condition=complete "$$job_ref" --timeout=180s >/dev/null; \
	  echo "[object-storage-docs] provision verified by $$job_ref"

.PHONY: object-storage-docs-preprod-start
object-storage-docs-preprod-start: ## Retired after the OVH cutover
	@echo '[object-storage-docs] retired: no legacy DOCS inventory can be started'; exit 1

.PHONY: object-storage-docs-preprod-retry-never-started
object-storage-docs-preprod-retry-never-started: ## Retired after the OVH cutover
	@echo '[object-storage-docs] retired: no legacy DOCS inventory can be retried'; exit 1

.PHONY: object-storage-docs-preprod-prove-conditional-write
object-storage-docs-preprod-prove-conditional-write: ## Retired after the OVH cutover
	@echo '[object-storage-docs] retired: conditional-write migration proof is closed'; exit 1

.PHONY: object-storage-docs-preprod-fence
object-storage-docs-preprod-fence: ## Retired after the OVH cutover
	@echo '[object-storage-docs] retired: the preprod MinIO writer fence is closed'; exit 1

.PHONY: object-storage-docs-preprod-copy
object-storage-docs-preprod-copy: ## Retired after the OVH cutover
	@echo '[object-storage-docs] retired: no legacy full-prefix copy can be started'; exit 1

.PHONY: object-storage-docs-preprod-copy-canonical
object-storage-docs-preprod-copy-canonical: ## Retired after the OVH cutover
	@echo '[object-storage-docs] retired: canonical migration is closed by its final receipt'; exit 1

.PHONY: object-storage-docs-preprod-copy-progress
object-storage-docs-preprod-copy-progress: ## Report canonical copy progress without object keys
	@if [ -z "$$KUBECONFIG" ] || [[ "$(OBJECT_STORAGE_DOCS_CANONICAL_JOB)" != radar-object-storage-copy-canonical-docs-* ]]; then \
	  echo '[object-storage-docs] require KUBECONFIG and exact canonical copy Job'; exit 1; \
	fi
	@set -euo pipefail; namespace="$(OBJECT_STORAGE_INVENTORY_NAMESPACE)"; job="$(OBJECT_STORAGE_DOCS_CANONICAL_JOB)"; \
	  started="$$( $(KUBECTL) -n "$$namespace" get "job/$$job" -o jsonpath='{.metadata.creationTimestamp}' )"; \
	  elapsed="$$(( $$(date +%s) - $$(date -d "$$started" +%s) ))"; \
	  pod="$$( $(KUBECTL) -n "$$namespace" get pods -l "job-name=$$job" -o jsonpath='{.items[0].metadata.name}' )"; \
	  [ -n "$$pod" ] || { echo '[object-storage-docs] canonical copy Pod is absent'; exit 1; }; \
	  uid="$$( $(KUBECTL) -n "$$namespace" get "pod/$$pod" -o jsonpath='{.metadata.uid}' )"; \
	  $(KUBECTL) -n "$$namespace" exec "$$pod" -- env REPORT_DIR="/evidence/reports/$$uid" \
	    ELAPSED_SECONDS="$$elapsed" /bin/bash /tool/copy-canonical-docs-progress.sh

.PHONY: object-storage-minio-preprod-remove
object-storage-minio-preprod-remove: ## Retired after the OVH cutover
	@echo '[object-storage-minio] retired: preprod MinIO removal completed on 2026-09-13'; exit 1

.PHONY: object-storage-raw-preprod-rebind
object-storage-raw-preprod-rebind: ## Roll radar-api RAW bindings to OVH without changing the shared ConfigMap
	@if [ "$(OBJECT_STORAGE_REBIND_CONFIRM)" != "1" ] || [ "$(ENV)" != "preprod" ] || \
	  [ -z "$$KUBECONFIG" ]; then \
	  echo "[object-storage-rebind] refused: require KUBECONFIG, OBJECT_STORAGE_REBIND_CONFIRM=1, ENV=preprod"; \
	  exit 1; \
	fi
	@set -euo pipefail; namespace="$(OBJECT_STORAGE_INVENTORY_NAMESPACE)"; \
	  $(KUBECTL) -n "$$namespace" patch deployment/radar-api --type=strategic \
	    --patch-file $(OBJECT_STORAGE_RAW_REBIND_PATCH) >/dev/null; \
	  $(KUBECTL) -n "$$namespace" rollout status deployment/radar-api --timeout=180s; \
	  settled=false; \
	  for ((attempt=1; attempt<=60; attempt++)); do \
	    pods="$$( $(KUBECTL) -n "$$namespace" get pods \
	      -l 'app.kubernetes.io/name=radar-immobilier,app.kubernetes.io/component=api' -o json )"; \
	    if jq -e '.items | length == 1 and all(.[]; .metadata.deletionTimestamp == null and any(.status.conditions[]?; .type == "Ready" and .status == "True"))' \
	      <<<"$$pods" >/dev/null; then settled=true; break; fi; \
	    sleep 2; \
	  done; \
	  $$settled || { echo "[object-storage-rebind] old API Pod did not terminate"; exit 1; }; \
	  $(KUBECTL) -n "$$namespace" get deployment/radar-api -o json | \
	    jq -e -f deploy/ci/raw-api-ovh-binding.jq >/dev/null || \
	    { echo "[object-storage-rebind] dedicated RAW references are unproved"; exit 1; }; \
	  echo "[object-storage-rebind] radar-api rolled to dedicated RAW references"

.PHONY: object-storage-raw-preprod-fence
object-storage-raw-preprod-fence: ## Record that the rolled API leaves no MinIO RAW writer
	@if [ "$(OBJECT_STORAGE_FENCE_CONFIRM)" != "1" ] || [ "$(ENV)" != "preprod" ] || \
	  [ -z "$$KUBECONFIG" ]; then \
	  echo "[object-storage-fence] refused: require KUBECONFIG, OBJECT_STORAGE_FENCE_CONFIRM=1, ENV=preprod"; \
	  exit 1; \
	fi
	@set -euo pipefail; namespace="$(OBJECT_STORAGE_INVENTORY_NAMESPACE)"; \
	  deployment="$$( $(KUBECTL) -n "$$namespace" get deployment/radar-api -o json )"; \
	  jq -e -f deploy/ci/raw-api-ovh-binding.jq <<<"$$deployment" >/dev/null || \
	    { echo "[object-storage-fence] RAW rebind is unproved"; exit 1; }; \
	  pods="$$( $(KUBECTL) -n "$$namespace" get pods \
	    -l 'app.kubernetes.io/name=radar-immobilier,app.kubernetes.io/component=api' -o json )"; \
	  jq -e '.items | length == 1 and all(.[]; .metadata.deletionTimestamp == null and any(.status.conditions[]?; .type == "Ready" and .status == "True"))' \
	    <<<"$$pods" >/dev/null || { echo "[object-storage-fence] API rollout is unsettled"; exit 1; }; \
	  pod_uid="$$(jq -r '.items[0].metadata.uid' <<<"$$pods")"; \
	  generation="$$( $(KUBECTL) -n "$$namespace" get deployment/radar-api \
	    -o jsonpath='{.metadata.generation}' )"; \
	  observed="$$( $(KUBECTL) -n "$$namespace" get deployment/radar-api \
	    -o jsonpath='{.status.observedGeneration}' )"; \
	  stamp="$$(date -u +%Y-%m-%dT%H:%M:%SZ)"; \
	  payload="$$(printf 'schemaVersion=1\nenvironment=preprod\nplane=RAW\nsourceWriter=deployment/radar-api\nsourceBindingSecret=radar-raw-s3-credentials\nsourcePodUid=%s\ngeneration=%s\nobservedGeneration=%s\nminioRawWriters=0\nobservedAt=%s\n' \
	    "$$pod_uid" "$$generation" "$$observed" "$$stamp")"; \
	  $(KUBECTL) -n "$$namespace" create configmap radar-object-storage-inventory-fence \
	    --from-literal="fence.txt=$$payload" --dry-run=client -o yaml | \
	    $(KUBECTL) apply -f - >/dev/null; \
	  echo "[object-storage-fence] rolled API leaves zero MinIO RAW writers; evidence recorded"

.PHONY: object-storage-inventory-preprod-status
object-storage-inventory-preprod-status: ## Read one inventory Job and Pod status (OBJECT_STORAGE_INVENTORY_JOB=...)
	@if [ -z "$$KUBECONFIG" ] || [ -z "$(OBJECT_STORAGE_INVENTORY_JOB)" ]; then \
	  echo "[object-storage-inventory] require KUBECONFIG and OBJECT_STORAGE_INVENTORY_JOB"; exit 1; \
	fi
	@$(KUBECTL) -n $(OBJECT_STORAGE_INVENTORY_NAMESPACE) get \
	  "job/$(OBJECT_STORAGE_INVENTORY_JOB)" -o wide
	@$(KUBECTL) -n $(OBJECT_STORAGE_INVENTORY_NAMESPACE) get pods \
	  -l "job-name=$(OBJECT_STORAGE_INVENTORY_JOB)" -o wide

.PHONY: object-storage-docs-preprod-stop-secondary-inventory
object-storage-docs-preprod-stop-secondary-inventory: ## Stop only the superseded v2 DOCS inventory Job; preserve its PVC
	@if [ "$(OBJECT_STORAGE_DOCS_STOP_CONFIRM)" != "1" ] || [ "$(ENV)" != "preprod" ] || \
	  [ -z "$$KUBECONFIG" ] || [[ "$(OBJECT_STORAGE_DOCS_STOP_JOB)" != radar-object-storage-inventory-docs-* ]]; then \
	  echo '[object-storage-docs] refused: require exact DOCS Job, confirmation, KUBECONFIG, ENV=preprod'; exit 1; \
	fi
	@set -euo pipefail; namespace="$(OBJECT_STORAGE_INVENTORY_NAMESPACE)"; \
	  job="$(OBJECT_STORAGE_DOCS_STOP_JOB)"; \
	  jq -n -f deploy/ci/docs-secondary-inventory-stop.jq >/dev/null; \
	  $(KUBECTL) -n "$$namespace" get "job/$$job" -o json | \
	    jq -e -f deploy/ci/docs-secondary-inventory-stop.jq >/dev/null; \
	  $(KUBECTL) -n "$$namespace" delete "job/$$job" --cascade=foreground --wait=true >/dev/null; \
	  [ "$$( $(KUBECTL) -n "$$namespace" get pods -l "job-name=$$job" -o json | jq '.items|length' )" = 0 ]; \
	  [ "$$( $(KUBECTL) -n "$$namespace" get pvc/radar-object-storage-inventory-checkpoint \
	    -o jsonpath='{.status.phase}' )" = Bound ]; \
	  echo '[object-storage-docs] secondary inventory stopped; checkpoint PVC preserved'

.PHONY: object-storage-docs-preprod-progress
object-storage-docs-preprod-progress: ## Aggregate DOCS checkpoint pages without printing object keys
	@if [ -z "$$KUBECONFIG" ] || [ -z "$(OBJECT_STORAGE_INVENTORY_JOB)" ]; then \
	  echo "[object-storage-docs] require KUBECONFIG and OBJECT_STORAGE_INVENTORY_JOB"; exit 1; \
	fi
	@set -euo pipefail; pod="$$( $(KUBECTL) -n $(OBJECT_STORAGE_INVENTORY_NAMESPACE) get pods \
	  -l "job-name=$(OBJECT_STORAGE_INVENTORY_JOB)" -o jsonpath='{.items[0].metadata.name}' )"; \
	  [ -n "$$pod" ] || { echo "[object-storage-docs] Job Pod is absent"; exit 1; }; \
	  $(KUBECTL) -n $(OBJECT_STORAGE_INVENTORY_NAMESPACE) exec "$$pod" -- /bin/bash -ceu 'shopt -s nullglob; for phase in provisional fenced; do for side in source destination; do files=(/evidence/docs-checkpoint-v2/$$phase/$$side/index-receipt-*.json); if [ "$${#files[@]}" -gt 0 ]; then jq -s --arg phase "$$phase" --arg side "$$side" '\''{phase:$$phase,side:$$side,pages:length,objects:(map(.objects)|add//0),bytes:(map(.bytes)|add//0)}'\'' "$${files[@]}"; fi; done; done'

.PHONY: object-storage-inventory-preprod-fetch
object-storage-inventory-preprod-fetch: ## Fetch receipts without printing them (requires JOB and EVIDENCE_DIR)
	@if [ -z "$$KUBECONFIG" ] || [ -z "$(OBJECT_STORAGE_INVENTORY_JOB)" ] || \
	  [ -z "$(OBJECT_STORAGE_INVENTORY_EVIDENCE_DIR)" ]; then \
	  echo "[object-storage-inventory] require KUBECONFIG, OBJECT_STORAGE_INVENTORY_JOB and OBJECT_STORAGE_INVENTORY_EVIDENCE_DIR"; \
	  exit 1; \
	fi
	@set -euo pipefail; destination="$(OBJECT_STORAGE_INVENTORY_EVIDENCE_DIR)"; \
	  [ ! -e "$$destination" ] || { echo "[object-storage-inventory] evidence destination already exists"; exit 1; }; \
	  pod="$$( $(KUBECTL) -n $(OBJECT_STORAGE_INVENTORY_NAMESPACE) get pods \
	    -l "job-name=$(OBJECT_STORAGE_INVENTORY_JOB)" -o jsonpath='{.items[0].metadata.name}' )"; \
	  [ -n "$$pod" ] || { echo "[object-storage-inventory] Job Pod is absent"; exit 1; }; \
	  ready="$$( $(KUBECTL) -n $(OBJECT_STORAGE_INVENTORY_NAMESPACE) get pod "$$pod" \
	    -o jsonpath='{.status.containerStatuses[0].ready}' )"; \
	  [ "$$ready" = true ] || { echo "[object-storage-inventory] evidence is not ready"; exit 1; }; \
	  mkdir -p "$$destination"; \
	  while IFS= read -r remote; do \
	    relative="$${remote#/evidence/}"; \
	    case "$$relative" in raw-checkpoint/*|docs-checkpoint/*|docs-checkpoint-v2/*|docs-companion-empty/*|docs-conditional-write-proof.json|docs-expected-manifest.json|reports/*|export-ready/*) ;; \
	      *) echo "[object-storage-inventory] refused unexpected evidence path"; exit 1 ;; \
	    esac; \
	    mkdir -p "$$destination/$$(dirname "$$relative")"; \
	    $(KUBECTL) -n $(OBJECT_STORAGE_INVENTORY_NAMESPACE) exec "$$pod" -- \
	      cat "$$remote" >"$$destination/$$relative"; \
	  done < <($(KUBECTL) -n $(OBJECT_STORAGE_INVENTORY_NAMESPACE) exec "$$pod" -- \
	    find /evidence -type f -print); \
	  cd "$$destination"; \
	  find . -type f ! -name SHA256SUMS -print0 | LC_ALL=C sort -z | \
	    xargs -0 -r sha256sum >SHA256SUMS; \
	  echo "[object-storage-inventory] evidence fetched and hashed at $$destination"

# ── Documentary date stock recovery ───────────────────────────────────
# Projects raw-sidecar fetchedAt + documentary dates onto served graph refs, no model
# call. Preprod runs from here: RECOVERY_MODE=preview (default, read-only) | apply
# (needs RECOVERY_CONFIRM=1). RECOVERY_ARGS adds script options/slugs (e.g. "--heal" or
# "val-des-monts brossard"). RECOVERY_IMAGE defaults to the radar-api-jobs image
# carried by the preprod refresh CronJob (radar-refresh-pv).
# PROD has NO Make target: it runs only through .github/workflows/run-job.yaml
# (job=document-date-recovery, manifest deploy/k8s/41-document-date-recovery-job.yaml);
# document-date-recovery-validate renders both manifests offline.
DOCUMENT_DATE_RECOVERY_JOB := deploy/k8s/document-date-recovery/job.yaml
DOCUMENT_DATE_RECOVERY_NAMESPACE := radar-immobilier-preprod
DOCUMENT_DATE_RECOVERY_PROD_JOB := deploy/k8s/41-document-date-recovery-job.yaml
DOCUMENT_DATE_RECOVERY_PROD_NAMESPACE := radar-immobilier
RECOVERY_MODE ?= preview
RECOVERY_ARGS ?=
RECOVERY_IMAGE ?=
RECOVERY_TIMEOUT_SECONDS ?= 5700

.PHONY: document-date-recovery-validate
document-date-recovery-validate: ## Render the preprod + prod documentary-date recovery Jobs offline
	@command -v $(KUBECTL) >/dev/null 2>&1 || { echo "[document-date-recovery] kubectl not found"; exit 1; }
	@set -euo pipefail; work="$$(mktemp -d)"; trap 'rm -rf "$$work"' EXIT; \
	  for spec in "$(DOCUMENT_DATE_RECOVERY_JOB)|$(DOCUMENT_DATE_RECOVERY_NAMESPACE)" "$(DOCUMENT_DATE_RECOVERY_PROD_JOB)|$(DOCUMENT_DATE_RECOVERY_PROD_NAMESPACE)"; do \
	    manifest="$${spec%%|*}"; namespace="$${spec#*|}"; \
	    rm -rf "$$work/render"; mkdir "$$work/render"; \
	    sed -e "s#__IMAGE__#ghcr.io/rhanka/radar-api-jobs:validate#" -e "s#__RECOVERY_ARGS__#--apply --heal brossard#" "$$manifest" >"$$work/render/job.yaml"; \
	    printf "resources:\n  - job.yaml\n" >"$$work/render/kustomization.yaml"; \
	    $(KUBECTL) kustomize "$$work/render" >"$$work/out.yaml"; \
	    grep -q "^kind: Job$$" "$$work/out.yaml"; \
	    grep -q "^  name: radar-document-date-recovery$$" "$$work/out.yaml"; \
	    grep -q "image: ghcr.io/rhanka/radar-api-jobs:validate$$" "$$work/out.yaml" && \
	      grep -q "recover-document-dates.js --apply --heal brossard$$" "$$work/out.yaml" || \
	      { echo "[document-date-recovery] $$manifest lost __IMAGE__ or __RECOVERY_ARGS__"; exit 1; }; \
	    grep -q "^  namespace: $$namespace$$" "$$work/out.yaml" || { echo "[document-date-recovery] $$manifest is not in $$namespace"; exit 1; }; \
	    ! grep -q '__[A-Z_]*__' "$$work/out.yaml" || { echo "[document-date-recovery] $$manifest keeps an unrendered placeholder"; exit 1; }; \
	  done
	@grep -Fq 'file=$(DOCUMENT_DATE_RECOVERY_PROD_JOB)' .github/workflows/run-job.yaml || { echo "[document-date-recovery] run-job.yaml does not route the prod manifest"; exit 1; }
	@echo "[document-date-recovery] offline render ok (preprod + prod)"

.PHONY: document-date-recovery-preprod
document-date-recovery-preprod: ## Run the documentary-date recovery Job in preprod (RECOVERY_MODE=preview|apply)
	@if [ "$(ENV)" != "preprod" ] || [ -z "$$KUBECONFIG" ]; then \
	  echo "[document-date-recovery] refused: require KUBECONFIG and ENV=preprod"; exit 1; \
	fi
	@case "$(RECOVERY_MODE)" in \
	  preview) ;; \
	  apply) [ "$(RECOVERY_CONFIRM)" = "1" ] || { echo "[document-date-recovery] refused: apply needs RECOVERY_CONFIRM=1"; exit 1; } ;; \
	  *) echo "[document-date-recovery] refused: RECOVERY_MODE must be preview or apply"; exit 1 ;; \
	esac
	@[ -z "$(RECOVERY_ARGS)" ] || printf "%s\n" "$(RECOVERY_ARGS)" | grep -Eq '^[A-Za-z0-9 ._-]*$$' || { echo "[document-date-recovery] refused: RECOVERY_ARGS must match [A-Za-z0-9 ._-]*"; exit 1; }
	@set -euo pipefail; namespace="$(DOCUMENT_DATE_RECOVERY_NAMESPACE)"; job=radar-document-date-recovery; \
	  server="$$( $(KUBECTL) config view --minify -o jsonpath='{.clusters[0].cluster.server}' )"; \
	  [ "$$server" = "$(OBJECT_STORAGE_OVH_SERVER)" ] || { echo "[document-date-recovery] refused: unexpected cluster $$server"; exit 1; }; \
	  image="$(RECOVERY_IMAGE)"; \
	  [ -n "$$image" ] || image="$$( $(KUBECTL) -n "$$namespace" get cronjob radar-refresh-pv -o jsonpath='{.spec.jobTemplate.spec.template.spec.containers[0].image}' )"; \
	  [[ "$$image" =~ ^ghcr\.io/rhanka/radar-api-jobs(:[A-Za-z0-9._-]+|@sha256:[0-9a-f]{64})$$ ]] || { echo "[document-date-recovery] refused: unexpected image $$image (expected a radar-api-jobs tag or digest)"; exit 1; }; \
	  args="$(RECOVERY_ARGS)"; if [ "$(RECOVERY_MODE)" = "apply" ]; then args="--apply $$args"; fi; \
	  echo "[document-date-recovery] $(RECOVERY_MODE) in $$namespace with $$image (args: $${args:-none})"; \
	  $(KUBECTL) -n "$$namespace" delete job "$$job" --ignore-not-found --wait=true; \
	  sed -e "s#__IMAGE__#$$image#" -e "s#__RECOVERY_ARGS__#$$args#" $(DOCUMENT_DATE_RECOVERY_JOB) \
	    | $(KUBECTL) -n "$$namespace" apply -f -; \
	  deadline=$$(( $$(date +%s) + $(RECOVERY_TIMEOUT_SECONDS) )); \
	  while :; do \
	    succeeded="$$( $(KUBECTL) -n "$$namespace" get job "$$job" -o jsonpath='{.status.succeeded}' )"; \
	    failed="$$( $(KUBECTL) -n "$$namespace" get job "$$job" -o jsonpath='{.status.failed}' )"; \
	    if [ "$${succeeded:-0}" = "1" ] || [ "$${failed:-0}" != "0" ]; then break; fi; \
	    [ "$$(date +%s)" -lt "$$deadline" ] || { echo "[document-date-recovery] timeout; job left running"; exit 1; }; \
	    sleep 15; \
	  done; \
	  $(KUBECTL) -n "$$namespace" logs "job/$$job" | grep -E 'recover-document-dates:(city|report)|HALT|aborted|fatal' || true; \
	  [ "$${succeeded:-0}" = "1" ] || { echo "[document-date-recovery] job failed"; exit 1; }

.PHONY: deploy-db-migrate-k8s
REANNOTATION_MODE ?= dry-run
.PHONY: reannotate-signals-preprod
reannotate-signals-preprod: ## Reclassify recent signals in preprod (REANNOTATION_MODE=dry-run|apply)
	@test "$(ENV)" = preprod || { echo 'Requires ENV=preprod'; exit 1; }
	@REANNOTATION_MODE="$(REANNOTATION_MODE)" KUBECTL="$(KUBECTL)" bash tools/make/reannotate-signals-preprod.sh

PURGE_MODE ?= dry-run
.PHONY: purge-ai-annotations-preprod
purge-ai-annotations-preprod: ## Purge AI overlays only (PURGE_MODE=dry-run|apply; apply needs PIPELINE_RUN_ID / PROMPT_SHA256, or PURGE_ALL=1)
	@test "$(ENV)" = preprod || { echo 'Requires ENV=preprod'; exit 1; }
	@PURGE_AI_ANNOTATIONS=1 PURGE_ALL="$(PURGE_ALL)" REANNOTATION_MODE="$(PURGE_MODE)" PIPELINE_RUN_ID="$(PIPELINE_RUN_ID)" PROMPT_SHA256="$(PROMPT_SHA256)" KUBECTL="$(KUBECTL)" bash tools/make/reannotate-signals-preprod.sh

.PHONY: test-refresh-renders
test-refresh-renders: ## Validate refresh defaults and render mutation guards without a cluster
	@bash -n tools/make/reannotate-signals-preprod.sh
	@bash tools/make/purge-ai-annotations-preprod.test.sh
	@bash deploy/k8s/refresh-cronjobs/verify-renders.test.sh

MIGRATE_IMAGE ?=
deploy-db-migrate-k8s: ## Run the one-shot DB migrator Job in the live namespace (MIGRATE_IMAGE=ghcr.io/rhanka/radar-api-jobs@sha256:<64 hex>)
	@if [ "$(K8S_DEPLOY_CONFIRM)" != "1" ] || [ -z "$$KUBECONFIG" ]; then \
	  echo "[deploy-db-migrate-k8s] refused: set KUBECONFIG and K8S_DEPLOY_CONFIRM=1"; \
	  exit 1; \
	fi
	@printf '%s' "$(MIGRATE_IMAGE)" | grep -Eq '^ghcr\.io/rhanka/radar-api-jobs@sha256:[0-9a-f]{64}$$' || { \
	  echo "[deploy-db-migrate-k8s] refused: MIGRATE_IMAGE must be a pinned digest (ghcr.io/rhanka/radar-api-jobs@sha256:<64 hex>), got '$(MIGRATE_IMAGE)'"; \
	  exit 1; \
	}
	@tmp="$$(mktemp -d)"; trap 'rm -rf "$$tmp"' EXIT; \
	sed "s|image: ghcr.io/rhanka/radar-api-jobs.*|image: $(MIGRATE_IMAGE)|" deploy/k8s/36-db-migrate-job.yaml > "$$tmp/job.yaml"; \
	grep -q "image: $(MIGRATE_IMAGE)" "$$tmp/job.yaml" || { echo "[deploy-db-migrate-k8s] refused: digest pin did not apply"; exit 1; }; \
	echo "[deploy-db-migrate-k8s] image $(MIGRATE_IMAGE) namespace $(K8S_NAMESPACE)"; \
	$(KUBECTL) -n $(K8S_NAMESPACE) delete job radar-db-migrate --ignore-not-found; \
	$(KUBECTL) -n $(K8S_NAMESPACE) apply -f "$$tmp/job.yaml"; \
	$(KUBECTL) -n $(K8S_NAMESPACE) wait --for=condition=complete job/radar-db-migrate --timeout=180s; \
	$(KUBECTL) -n $(K8S_NAMESPACE) logs job/radar-db-migrate

# ─────────────────────────────────────────────────────────────────────
# Orchestration / conductor reporting
# ─────────────────────────────────────────────────────────────────────
# Lane registry: one `lane|agent|dir` entry per line in .agents/lanes
# (agent in {gpt, opus, gemini, -}). Override with CONDUCTOR_LANES="a|b|c;..."
# or CONDUCTOR_LANES_FILE=<path>; else auto-glob worktrees.
CONDUCTOR_LANES ?=
CONDUCTOR_LANES_FILE ?= .agents/lanes
CONDUCTOR_AUTO_GLOB ?= tmp/feat-* tmp/fix-* tmp/chore-*
CONDUCTOR_STALL_SECS ?= 900

.PHONY: conductor-report agent-conductor-report conductor-status
conductor-report agent-conductor-report conductor-status: ## Multi-agent status per lane: done/treated % (UAT-excluded), dirty, head, sloc, heartbeat
	@set -euo pipefail; \
	now="$$(date +%s)"; \
	ts="$$(date '+%Y-%m-%d %H:%M:%S %z')"; \
	total_done=0; total_treated=0; total_all=0; \
	lanes=(); \
	if [ -n "$(CONDUCTOR_LANES)" ]; then \
		IFS=';' read -r -a lanes <<< "$(CONDUCTOR_LANES)"; \
	elif [ -n "$(CONDUCTOR_LANES_FILE)" ] && [ -f "$(CONDUCTOR_LANES_FILE)" ]; then \
		while IFS= read -r raw_line; do \
			line="$${raw_line%%#*}"; \
			line="$$(echo "$$line" | xargs)"; \
			if [ -z "$$line" ]; then continue; fi; \
			lanes+=("$$line"); \
		done < "$(CONDUCTOR_LANES_FILE)"; \
	else \
		auto_i=1; \
		for dir in $(CONDUCTOR_AUTO_GLOB); do \
			if [ ! -d "$$dir" ]; then continue; fi; \
			if [ -z "$$(ls -t "$$dir"/plan/*-BRANCH_*.md 2>/dev/null | head -1)" ]; then continue; fi; \
			lanes+=("$$(printf 'AUTO%02d|-|%s' "$$auto_i" "$$dir")"); \
			auto_i="$$((auto_i + 1))"; \
		done; \
	fi; \
	if [ "$${#lanes[@]}" -eq 0 ]; then \
		echo "No conductor lanes. Seed .agents/lanes ('lane|agent|dir') or pass CONDUCTOR_LANES='BR05R|opus|tmp/feat-source-value-review-ui'."; \
		exit 0; \
	fi; \
	echo "Conductor report ($$ts)"; \
	echo "lane | agent | branch | done | treated | dirty | head | sloc | heartbeat"; \
	echo "-----|-------|--------|------|---------|-------|------|------|----------"; \
	for lane_row in "$${lanes[@]}"; do \
		IFS='|' read -r lane agent dir <<< "$$lane_row"; \
		branch="$$(git -C "$$dir" branch --show-current 2>/dev/null || echo '?')"; \
		head="$$(git -C "$$dir" rev-parse --short HEAD 2>/dev/null || echo '?')"; \
		dirty="$$(git -C "$$dir" status --porcelain 2>/dev/null | wc -l | tr -d ' ')"; \
		file="$$(ls -t "$$dir"/plan/*-BRANCH_*.md 2>/dev/null | head -1)"; \
		if [ -n "$$file" ] && [ -f "$$file" ]; then \
			counts="$$(awk '\
				BEGIN { in_uat=0; done=0; defer=0; total=0 } \
				function is_checkbox(s) { return s ~ /^[[:space:]]*-[[:space:]]*\[( |x|!)\]/ } \
				function is_lot_header(s) { return s ~ /^[[:space:]]*-[[:space:]]*\[( |x|!)\][[:space:]]*\*\*Lot/ } \
				{ \
					line=$$0; \
					if (is_lot_header(line)) { if (line ~ /UAT/) in_uat=1; else in_uat=0; } \
					if (!is_checkbox(line)) next; \
					if (in_uat) next; \
					if (line ~ /UAT/) next; \
					total++; \
					if (line ~ /\[x\]/) done++; \
					else if (line ~ /\[!\]/) defer++; \
				} \
				END { printf "%d|%d|%d", done, defer, total } \
			' "$$file")"; \
			IFS='|' read -r done_count defer_count total_count <<< "$$counts"; \
			mtime="$$(stat -c %Y "$$file" 2>/dev/null || echo 0)"; \
		else \
			done_count=0; defer_count=0; total_count=0; mtime=0; \
		fi; \
		treated_count="$$((done_count + defer_count))"; \
		done_pct="$$(awk -v a="$$done_count" -v b="$$total_count" 'BEGIN{if(b==0){printf "0.0"}else{printf "%.1f",(100*a)/b}}')"; \
		treated_pct="$$(awk -v a="$$treated_count" -v b="$$total_count" 'BEGIN{if(b==0){printf "0.0"}else{printf "%.1f",(100*a)/b}}')"; \
		age="$$((now - mtime))"; \
		if [ "$$age" -gt $(CONDUCTOR_STALL_SECS) ]; then hb="STALL($${age}s)"; else hb="ACTIVE($${age}s)"; fi; \
		sloc="$$( (cd "$$dir" 2>/dev/null && cloc --vcs=git --quiet --not-match-f='(package.*\.json|.*-lock\.json|.*_snapshot\.json)$$' . 2>/dev/null | awk '/^SUM:/{print $$5}' | tail -n1) || true)"; \
		if [ -z "$$sloc" ]; then sloc="n/a"; fi; \
		echo "$$lane | $$agent | $$branch | $$done_count/$$total_count ($$done_pct%) | $$treated_count/$$total_count ($$treated_pct%) | $$dirty | $$head | $$sloc | $$hb"; \
		total_done="$$((total_done + done_count))"; \
		total_treated="$$((total_treated + treated_count))"; \
		total_all="$$((total_all + total_count))"; \
	done; \
	total_done_pct="$$(awk -v a="$$total_done" -v b="$$total_all" 'BEGIN{if(b==0){printf "0.0"}else{printf "%.1f",(100*a)/b}}')"; \
	total_treated_pct="$$(awk -v a="$$total_treated" -v b="$$total_all" 'BEGIN{if(b==0){printf "0.0"}else{printf "%.1f",(100*a)/b}}')"; \
	echo "TOTAL | - | - | $$total_done/$$total_all ($$total_done_pct%) | $$total_treated/$$total_all ($$total_treated_pct%) | - | - | - | -"

.PHONY: down-stale
down-stale: ## Stop stale stacks by ENV list: make down-stale STALE="feat-ui-skeleton test-source-spikes"
	@test -n "$$STALE" || (echo 'Pass STALE="env1 env2 ..."'; exit 1)
	@for e in $$STALE; do \
	  echo "[down-stale] stopping radar-$$e"; \
	  $(DOCKER_COMPOSE) $(COMPOSE_FILES_BASE) -p radar-$$e down --remove-orphans 2>/dev/null || true; \
	done

# ─────────────────────────────────────────────────────────────────────
# Security
# ─────────────────────────────────────────────────────────────────────

.PHONY: security-scan
security-scan: ## Run Trivy on built images
	@echo "[security-scan] wired in BR-04"
