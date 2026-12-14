// Shared esbuild bundle program for both api/Dockerfile build stages.
// Usage: node api/scripts/build-bundle.mjs <node24|node26>
// The `build` stage (Node 24, jobs target) passes node24; the `build26`
// stage (node-dev, Node 26, service target) passes node26. The esbuild
// target is the ONLY difference between the two bundles: entrypoints,
// externals and outputs are identical, so the jobs output is unchanged
// from the former inline program. Guard: deploy/ci/check-image-entrypoints.sh
// parses this file and fails when a manifest runs a bundled path that is
// not listed as an entrypoint here.
import process from 'node:process';
import { build } from 'esbuild';

const esbuildTarget = process.argv[2];
if (esbuildTarget !== 'node24' && esbuildTarget !== 'node26') {
  throw new Error('usage: node api/scripts/build-bundle.mjs <node24|node26>');
}

// Bundle ALL runtime entrypoints, not just the API server. K8s Jobs/CronJobs
// (deploy/k8s/3x-*.yaml) invoke the DB migrator, the object-store to PG
// projector, the 0004 tracking backfill, the live scraper, populate-geo and
// pull-geo-ogc as standalone node processes. Multiple entrypoints with
// entryNames [dir]/[name] mirror the source tree under the api dist output
// so each Job path resolves to a real file.
const apiBuild = await build({
  entryPoints: [
    'api/src/index.ts',
    'api/src/artifacts/content-deny-server.ts',
    'api/src/artifacts/content-reader-server.ts',
    'api/src/db/migrate.ts',
    'api/src/db/scripts/backfill-0004-tracking.ts',
    'api/src/scripts/project-graph-from-s3.ts',
    'api/src/scripts/purge-avis-bylaws.ts',
    'api/src/scripts/recover-document-dates.ts',
    'api/src/scripts/worker-live.ts',
    'api/src/scripts/collect-exploit-source.ts',
    'api/src/scripts/populate-geo.ts',
    'api/src/scripts/pull-geo-ogc.ts',
    'api/src/scripts/graphify-34-enrich.ts',
    'api/src/scripts/emit-graphify34-candidates.ts',
    'api/src/scripts/refresh-pv.ts',
    'api/src/scripts/reannotate-signals.ts',
    'api/src/scripts/refresh-pending-watchdog.ts',
    'api/src/scripts/refresh-requeue-abandoned.ts',
    'api/src/scripts/refresh-requeue-recurrent.ts',
    'api/src/scripts/repair-graph-city-key.ts',
    'api/src/scripts/init-workspace-authority.ts',
    'api/src/scripts/attach-personal-history.ts',
    'api/src/scripts/chaperon-reprise-apply.ts',
    'api/src/scripts/base-api-personal-activation.ts',
    'api/src/scripts/database-cutover.ts',
    'api/src/scripts/base-preprod-job.ts',
    'api/src/services/geo/run-geo-mapper.ts',
    'api/src/services/geo/run-populate-geo.ts',
    'api/src/services/consistency/run-consistency-snapshot.ts',
  ],
  bundle: true, platform: 'node', format: 'esm', target: esbuildTarget,
  outdir: 'api/dist', outbase: 'api/src', entryNames: '[dir]/[name]',
  logLevel: 'info',
  metafile: true,
  plugins: [{ name: 'ext', setup(b){ b.onResolve({ filter: /^[^./]/ }, a => a.path.startsWith('@radar/') ? null : ({ path: a.path, external: true })); } }],
});
const deny = apiBuild.metafile.outputs['api/dist/artifacts/content-deny-server.js'];
const allowedInputs = ['api/src/artifacts/content-deny-server.ts', 'api/src/artifacts/content-deny.ts'];
if (Object.keys(deny.inputs).some(p => !allowedInputs.includes(p)) || deny.imports.some(i => !['hono', '@hono/node-server', 'node:http'].includes(i.path))) throw new Error('content-deny application dependency detected');
// SECOND, separate build call for packages/immo-mcp: its outbase ('src')
// is NOT under api/src, so it cannot share the entryPoints array above
// (outbase/entryNames there assume everything lives under api/src).
// UNLIKE the api build, this bundles EVERY dependency INTO the output
// (only node: builtins stay external via platform:'node'). Rationale: the
// previous external-everything variant crash-looped in prod with
// ERR_MODULE_NOT_FOUND @sentropic/mcp-auth — the runtime stage's hoisted
// node_modules did not carry immo-mcp's deps. A self-contained bundle
// removes the runtime node_modules dependency entirely (and the boot
// smoke below fails the IMAGE BUILD, not prod, if resolution regresses).
await build({
  entryPoints: ['packages/immo-mcp/src/server-http.ts'],
  external: ['@sentropic/cluster-mesh', '@sentropic/cluster-mesh/*'],
  bundle: true, platform: 'node', format: 'esm', target: esbuildTarget,
  outdir: 'packages/immo-mcp/dist', outbase: 'packages/immo-mcp/src',
  logLevel: 'info',
  banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
});
