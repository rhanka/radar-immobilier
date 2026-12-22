# Production image for the radar API. Dev/test run node:24 with the repo
# mounted (see docker-compose.dev/test); this image is for e2e and K8s.
#
# The API and the @radar/* workspace packages are authored as ESM TypeScript
# with `moduleResolution: bundler` and entrypoints that point at raw
# `./src/*.ts` (packages/*/package.json `main: ./src/index.ts`). A plain
# `tsc` build only emits api/dist and leaves the bare `@radar/*` imports
# resolving to those `.ts` sources at runtime, which `node` cannot execute;
# running under `tsx` works but transpiles everything at boot and OOMs in the
# tenant's memory budget. We therefore BUNDLE the API with esbuild into a
# single self-contained JS file (npm dependencies kept external, resolved from
# node_modules at runtime), which inlines the workspace TS sources and lets
# plain `node` run it with a small, predictable memory footprint.
#
# Boot-safety: the bundle inlines @radar/sources, whose fixtures used to
# readFileSync committed `_spikes/**​/samples/` bytes at import time and crashed
# the prod boot (those dev fixtures are NOT shipped here). Those reads are now
# LAZY (deferred to first use), so the runtime no longer depends on any dev
# fixture to boot — nothing under `_spikes/samples` needs to ship in this image.
#
# This image ALSO bundles packages/immo-mcp's remote (Streamable HTTP) MCP
# entrypoint (`server-http.ts`), reusing this same build (recommendation A in
# docs/spec/mcp/immo-mcp-remote-deploy-BLOCKERS.md item 2): the
# `radar-immo-mcp` K8s Deployment (deploy/k8s/40-immo-mcp-http-deploy.yaml)
# runs `node packages/immo-mcp/dist/server-http.js` against THIS image with an
# overridden `command`, so its deps (`@sentropic/mcp-auth`,
# `@sentropic/oauth-verify`, `@hono/node-server`, `jose`) must be installed and
# its dist/ must exist here — sharing the CI job/matrix row rather than
# standing up a dedicated Dockerfile+pipeline for a low-traffic POC surface.
#
# Two final targets share this Dockerfile (platform decision 2026-12-14):
#  - `service`: long-running Deployments on ghcr.io/rhanka/base/node-poppler
#    (Node 26 + poppler, NO shell). Built by the `build26` stage below
#    (node-dev, Node 26). Exec-form `node` ENTRYPOINT, no shell script.
#  - `jobs`: Jobs/CronJobs on ghcr.io/rhanka/base/node-poppler-jobs
#    (Node 26 + poppler + busybox sh/flock). Built by the `build26`
#    stage below (Node 26) so its native addons match the runtime ABI
#    — same payload sourcing as `service`; the shell entrypoint
#    dispatch below stays (busybox sh). KEEP `jobs` LAST in this
#    file: a build without `--target` produces `jobs`, i.e. today's image,
#    until CI passes `--target` explicitly (see INVENTORY.md in the
#    hardened-base-images worktree, section 6, for the CI/CD split).

FROM node:24-bookworm-slim AS build
WORKDIR /workspace
COPY package.json package-lock.json* tsconfig.base.json ./
COPY packages/artifacts-host/package.json packages/artifacts-host/
COPY packages/radar-domain/package.json packages/radar-domain/
COPY packages/radar-scoring/package.json packages/radar-scoring/
COPY packages/radar-sources/package.json packages/radar-sources/
COPY packages/immo-mcp/package.json packages/immo-mcp/
COPY api/package.json api/
RUN npm ci --ignore-scripts --strict-peer-deps --workspaces --include-workspace-root
COPY packages/artifacts-host packages/artifacts-host
COPY packages/radar-domain packages/radar-domain
COPY packages/radar-scoring packages/radar-scoring
COPY packages/radar-sources packages/radar-sources
COPY packages/immo-mcp packages/immo-mcp
COPY api api
# Typecheck (fail fast on type errors), then bundle the API entrypoint with
# esbuild. A tiny esbuild plugin marks any bare specifier that is NOT @radar/*
# as external (resolved from node_modules at runtime) so only the @radar/*
# workspace TS sources get inlined — robust to transitive deps, small bundle.
RUN npm run typecheck --workspace=api
# Also fail fast on packages/immo-mcp type errors (own tsconfig, own dist —
# see the second esbuild call below); not part of the api workspace's own
# typecheck.
RUN npm run typecheck --workspace=packages/immo-mcp
# Bundle ALL runtime entrypoints via the shared, versioned program
# api/scripts/build-bundle.mjs (see that file for the entrypoint list,
# the content-deny guard and the separate immo-mcp build). Guard:
# deploy/ci/check-image-entrypoints.sh (run by `make k8s-validate`) fails
# when a manifest/workflow runs a `dist/<path>.js` that is not listed
# there (GH #812).
RUN npm install --no-save esbuild@0.25.12 \
 && node api/scripts/build-bundle.mjs node24
# Fail-fast boot smoke for the immo-mcp bundle: run it with mock env; exit 124
# (killed by timeout ⇒ the server booted and stayed listening) is SUCCESS, any
# early exit (e.g. ERR_MODULE_NOT_FOUND at import time) fails the image build.
RUN IMMO_MCP_OAUTH_ISSUER=https://idp.example IMMO_MCP_OAUTH_RESOURCE=https://immo.example/mcp \
    IMMO_MCP_HTTP_PORT=18848 IMMO_MCP_DATA_MODE=mock \
    timeout 5 node packages/immo-mcp/dist/server-http.js; test $? -eq 124

# Node 26 build stage for the `service` target: same steps as `build`
# above, but on node-dev (Node 26) so native addons in node_modules match
# the Node 26 runtime. Both stages run the shared, versioned bundle
# program api/scripts/build-bundle.mjs (only its esbuild target differs:
# node24 for `build`, node26 in this stage); deploy/ci/
# check-image-entrypoints.sh parses that single file. node-dev defaults
# to uid 65532; build as root so COPY/RUN ownership behaves exactly like
# the node:24 stage (the `service` runtime stage then COPYs with
# --chown=65532). No `timeout` boot smoke in this stage: node-dev's
# timeout does not fire like GNU timeout (see INVENTORY.md section 5),
# and the `build` stage smoke already covers the bundle logic.
FROM ghcr.io/rhanka/base/node-dev@sha256:c5040cd55a12d3a71cda6e9cdab192daf9df12f084959d41b5cde687e2fc5b51 AS build26
USER 0:0
WORKDIR /workspace
COPY package.json package-lock.json* tsconfig.base.json ./
COPY packages/artifacts-host/package.json packages/artifacts-host/
COPY packages/radar-domain/package.json packages/radar-domain/
COPY packages/radar-scoring/package.json packages/radar-scoring/
COPY packages/radar-sources/package.json packages/radar-sources/
COPY packages/immo-mcp/package.json packages/immo-mcp/
COPY api/package.json api/
RUN npm ci --ignore-scripts --strict-peer-deps --workspaces --include-workspace-root
COPY packages/artifacts-host packages/artifacts-host
COPY packages/radar-domain packages/radar-domain
COPY packages/radar-scoring packages/radar-scoring
COPY packages/radar-sources packages/radar-sources
COPY packages/immo-mcp packages/immo-mcp
COPY api api
# Typecheck (fail fast on type errors), then bundle the API entrypoint with
# esbuild. A tiny esbuild plugin marks any bare specifier that is NOT @radar/*
# as external (resolved from node_modules at runtime) so only the @radar/*
# workspace TS sources get inlined — robust to transitive deps, small bundle.
RUN npm run typecheck --workspace=api
# Also fail fast on packages/immo-mcp type errors (own tsconfig, own dist —
# see the second esbuild call below); not part of the api workspace's own
# typecheck.
RUN npm run typecheck --workspace=packages/immo-mcp
# Bundle ALL runtime entrypoints via the shared, versioned program
# api/scripts/build-bundle.mjs (see that file for the entrypoint list,
# the content-deny guard and the separate immo-mcp build). Guard:
# deploy/ci/check-image-entrypoints.sh (run by `make k8s-validate`) fails
# when a manifest/workflow runs a `dist/<path>.js` that is not listed
# there (GH #812). No timeout boot smoke in this stage (see header).
RUN npm install --no-save esbuild@0.25.12 \
 && node api/scripts/build-bundle.mjs node26

# `service` target: long-running Deployments on node-poppler (Node 26 +
# poppler, no shell, no package manager — nothing can be installed or
# scripted at build or run time). Same payload as `jobs` below, sourced
# from the Node 26 `build26` stage. Differences from `jobs`, all forced
# by the missing shell: no apt/useradd layer, no release-sha RUN layer
# (only the jobs-only base-preprod-job script reads that file; /health
# reads the GIT_SHA env below), no docker-entrypoint.sh dispatch — the
# entrypoint is exec-form `node` on the API bundle, so the
# content-reader/content-deny modes are NOT selectable by argument on
# this target (their manifests must set `command:` directly, see
# INVENTORY.md section 6). Image user is the base's 65532.
FROM ghcr.io/rhanka/base/node-poppler@sha256:5712027d54199d8d788d250fda1179addb9b514e0f250c74b980de5a13690866 AS service
ENV NODE_ENV=production
WORKDIR /workspace
COPY --chown=65532:65532 --from=build26 /workspace/node_modules ./node_modules
COPY --chown=65532:65532 --from=build26 /workspace/package.json ./package.json
COPY --chown=65532:65532 --from=build26 /workspace/api/dist ./api/dist
COPY --chown=65532:65532 --from=build26 /workspace/api/package.json ./api/package.json
COPY --chown=65532:65532 --from=build26 /workspace/packages/immo-mcp/dist ./packages/immo-mcp/dist
COPY --chown=65532:65532 --from=build26 /workspace/packages/immo-mcp/package.json ./packages/immo-mcp/package.json
COPY --chown=65532:65532 --from=build26 /workspace/packages/immo-mcp/node_modules ./packages/immo-mcp/node_modules
COPY --chown=65532:65532 --from=build26 /workspace/api/drizzle ./api/drizzle
COPY --chown=65532:65532 --from=build26 /workspace/api/src/services/geo/fixtures ./api/fixtures
COPY --chown=65532:65532 --from=build26 /workspace/api/src/artifacts/design-assets ./api/dist/artifacts/design-assets
COPY --chown=65532:65532 radar/ontology ./radar/ontology
COPY --chown=65532:65532 radar/prompts ./radar/prompts
ENV RADAR_ONTOLOGY_PROFILE_PATH=/workspace/radar/ontology/ontology-profile.yaml
ARG GIT_SHA=unknown
ENV GIT_SHA=$GIT_SHA
USER 65532:65532
EXPOSE 3000
ENTRYPOINT ["/usr/bin/node", "/workspace/api/dist/index.js"]

# `jobs` target: Jobs/CronJobs runtime on the hardened jobs base
# (Node 26 + poppler-utils + busybox sh/flock; rollout.json `current`
# key node-poppler-jobs). Same payload as `service`, sourced from the
# Node 26 `build26` stage (NOT the Node 24 `build` stage: the base
# runtime is Node 26, so native addons must match its ABI). The shell
# entrypoint dispatch and the release-sha layer stay — jobs manifests
# run shell commands (`sh /opt/scrape/run-chunks.sh`, `/bin/sh -ceu`
# keyring bootstrap, `/usr/bin/flock -n … node …`) that the no-shell
# `node-poppler` service base cannot run; busybox sh/flock provide
# them (find/shapes exercised in the smoke). No package manager in
# the base: nothing is installed here — poppler-utils (« pdftotext »,
# which the live-scrape worker shells out to extract PV PDF text; see
# packages/radar-sources/.../reglements-urbanisme-valleyfield.ts
# `pdfToTextViaPoppler` — without it the worker silently yields
# empty text → 0 signal on real PDFs) and busybox already ship in
# the base. Image user is the base's 65532; in-cluster, pod
# securityContexts (runAsUser/fsGroup 1001 in deploy/k8s) override
# it, as they did the previous radar (1001) user. Built as root so
# COPY/RUN ownership behaves like the `service` stage. LAST stage on
# purpose: a build without `--target` keeps producing this image
# (see header).
FROM ghcr.io/rhanka/base/node-poppler-jobs@sha256:b2d4bc05c51b65dce1c8c43af4154f1f477f0362a7cb243a7bff5fe2b8d9ed8f AS jobs
USER 0:0
ENV NODE_ENV=production
WORKDIR /workspace
COPY --chown=65532:65532 --from=build26 /workspace/node_modules ./node_modules
COPY --chown=65532:65532 --from=build26 /workspace/package.json ./package.json
COPY --chown=65532:65532 --from=build26 /workspace/api/dist ./api/dist
COPY --chown=65532:65532 --from=build26 /workspace/api/package.json ./api/package.json
# packages/immo-mcp/dist/server-http.js — the `radar-immo-mcp` K8s Deployment
# runs this against THIS image with an overridden `command` (see the header
# comment above + deploy/k8s/40-immo-mcp-http-deploy.yaml). Its deps are
# already in ./node_modules (installed alongside api/'s in the build stage).
COPY --chown=65532:65532 --from=build26 /workspace/packages/immo-mcp/dist ./packages/immo-mcp/dist
# Stateful mesh loaders resolve installed package metadata and platform leaves at runtime.
COPY --chown=65532:65532 --from=build26 /workspace/packages/immo-mcp/package.json ./packages/immo-mcp/package.json
COPY --chown=65532:65532 --from=build26 /workspace/packages/immo-mcp/node_modules ./packages/immo-mcp/node_modules
# Drizzle SQL migrations + journal. The migrate entrypoint (api/dist/db/migrate.js)
# reads `migrationsFolder: "drizzle"` RELATIVE to its CWD, so the db-migrate Job
# runs with workingDir /workspace/api and finds these files. Without this COPY
# the migrator would find an empty folder and apply nothing.
COPY --chown=65532:65532 --from=build26 /workspace/api/drizzle ./api/drizzle
# Fixtures simulation CS-L6 (JSON lus depuis le disque à la première requête)
COPY --chown=65532:65532 --from=build26 /workspace/api/src/services/geo/fixtures ./api/fixtures
# Official Sentropic design-kit stylesheets (verbatim upstream CSS, sha256-pinned
# in @radar/artifacts-host). Read at runtime by api/dist/artifacts/design-kit.js
# next to the bundle; served on the reserved content/approval design path.
COPY --chown=65532:65532 --from=build26 /workspace/api/src/artifacts/design-assets ./api/dist/artifacts/design-assets
# Shared ontology profile — the exploitation reconciler (reconcile.ts
# loadRadarProfile) reads it at RUNTIME. The esbuild bundle flattens the module
# depth (api/dist/index.js + api/dist/scripts/*.js sit shallower than
# api/src/services/exploitation/…), so the source-relative `..×4` no longer
# lands on the repo root inside the image. RADAR_ONTOLOGY_PROFILE_PATH points
# both the api deploy and every Job entrypoint at this copy (COPY'd from the
# build context, not the build stage, which does not ship radar/).
COPY --chown=65532:65532 radar/ontology ./radar/ontology
COPY --chown=65532:65532 radar/prompts ./radar/prompts
ENV RADAR_ONTOLOGY_PROFILE_PATH=/workspace/radar/ontology/ontology-profile.yaml
# Deployed build identity (full 40-character git SHA). The CI build passes it
# (`--build-arg GIT_SHA=<sha>`, see build-push-images.yml) and the running
# process surfaces it on /livez and /health (the latter is the only API route
# the UI nginx proxies publicly), so the CD deploy job can PROVE the rolled-out
# sha is actually SERVED — `kubectl rollout status` alone goes green even
# against a stale/wrong cluster (see the pre-flight rationale below). Defaults
# to "unknown" for local builds without the arg. Placed LAST in the stage so a
# new sha only rebuilds this tiny ENV layer, never the cached COPY layers above.
ARG GIT_SHA=unknown
ENV GIT_SHA=$GIT_SHA
RUN (test "$GIT_SHA" = unknown || (test "${#GIT_SHA}" = 40 && printf '%s\n' "$GIT_SHA" | grep -Eq '^[a-f0-9]{40}$')) \
 && printf '%s' "$GIT_SHA" > /workspace/api/release-sha
# H3 unit 9: single-image service selection. The entrypoint validates the
# requested mode (`api` or `content-deny`) and refuses anything else at
# startup. Manifests that set `command:` bypass it; the default stays the API.
COPY api/docker-entrypoint.sh ./api/docker-entrypoint.sh
RUN chmod +x ./api/docker-entrypoint.sh
USER 65532:65532
EXPOSE 3000
ENTRYPOINT ["/workspace/api/docker-entrypoint.sh"]
CMD ["api"]
