# Production image for the radar UI (Svelte SPA). Multi-stage:
#   1) `build`   — install the npm workspaces and run `vite build` to produce
#                  the static bundle in ui/dist.
#   2) `runtime` — an unprivileged nginx that serves that bundle and (via the
#                  conf shipped here, overridable by the k8s ConfigMap mount at
#                  /etc/nginx/conf.d) reverse-proxies /api -> radar-api:3000 so
#                  the browser stays same-origin (no CORS), incl. the sentropic
#                  OIDC callback /api/v1/auth/oauth/callback handled by the api.
#
# Built from the repo ROOT (context: .) like api/Dockerfile, because the SPA
# imports the @radar/{domain,scoring,sources} workspace packages.
#
# The SPA is built with VITE_API_BASE_URL empty so it calls same-origin /api/*
# (Makefile default), which nginx forwards to the api Service.

FROM ghcr.io/rhanka/base/node-dev@sha256:11975b72663ddc26496810c2619c41b4cdd398ec5bade50847f222264242f2dd AS build
USER 0:0
WORKDIR /workspace
COPY package.json package-lock.json* tsconfig.base.json ./
COPY packages/radar-domain/package.json packages/radar-domain/
COPY packages/radar-scoring/package.json packages/radar-scoring/
COPY packages/radar-sources/package.json packages/radar-sources/
COPY ui/package.json ui/
RUN npm install --workspaces --include-workspace-root
COPY packages/radar-domain packages/radar-domain
COPY packages/radar-scoring packages/radar-scoring
COPY packages/radar-sources packages/radar-sources
COPY ui ui
# La vue #/rapport (ui/src/lib/components/rapport/rapport-content.ts) importe
# le rapport d'étude par `?raw` depuis docs/ — sans cette copie, `vite build`
# échoue en image (« Could not resolve …/report.md?raw »).
COPY docs/spec/reports/study-2026-07 docs/spec/reports/study-2026-07
RUN npm run build --workspace=ui
# Stamp the served bundle with its build identity (short git sha), fed by the CI
# build's `--build-arg GIT_SHA=<sha>`. nginx serves ui/dist as static files
# (`location / { try_files $uri ... }`), so /build.json is publicly readable and
# the CD deploy job can PROVE the SERVED ui bundle is the one this run built —
# `kubectl rollout status` only proves the ReplicaSet rolled, not what nginx
# serves. Placed AFTER `npm run build` so a new sha only re-runs this tiny echo
# layer, never the cached vite build above. Defaults to "unknown" locally.
ARG GIT_SHA=unknown
RUN printf '{"sha":"%s"}\n' "$GIT_SHA" > ui/dist/build.json

# Unprivileged nginx (listens on 8080, matches deploy/k8s/50-ui.yaml). The
# baked conf is a sane default; the K8s Deployment mounts the radar-ui-nginx
# ConfigMap over /etc/nginx/conf.d so ops can tune the proxy without a rebuild.
# Base `web` ships the same unprivileged nginx contract (entrypoint
# `nginx -e stderr`, `daemon off;` cmd, pid/temp under /tmp, uid 65532, no
# shell): no entrypoint script from the alpine image is needed — the conf
# below carries no envsubst templates for it to render.
FROM ghcr.io/rhanka/base/web@sha256:e57c04b74900e2d844742ff579429b2d0c1cc05d681d3d2ff1ccaf1c9b41df70 AS runtime
COPY --from=build /workspace/ui/dist /usr/share/nginx/html
COPY ui/nginx/default.conf /etc/nginx/conf.d/default.conf
EXPOSE 8080
