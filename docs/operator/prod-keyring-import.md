# Production Keyring Account Import (Operator Runbook)

Controlled operator path to import a single enrolled OAuth seat account
(`muse`, `codex`, or `cloud-code`) from the owner's local encrypted keyring into
the production `radar-refresh-keyring` PVC (`namespace: radar-immobilier`).

OAuth seat credentials cannot live in GitHub or flow through automated CI/CD.
This operator path is declared under `operatorPaths` in
`deploy/ci/prod-cd-paths.json` and audited in
`docs/operator/manual-operations-log.md.sealed` (see
[`docs/operator/manual-operations-log-procedure.md`](./manual-operations-log-procedure.md)).

## Prerequisites

1. **Owner GO**: explicit Product Owner authorization for the target transport (`muse` / `muse-wonder-1.0` classification fallback, `codex`, or `cloud-code`).
2. **Owner keyring**: local `0700` directory (`KEYRING_SOURCE_DIR`) holding the enrolled account. Never package a full workstation keyring into the import Secret: Step 1 extracts **one** account into an ephemeral `0700` directory encrypted with a fresh random master `.key` (`account-import.mjs` decrypts the extracted keyring with its ephemeral `.key` and re-encrypts into the production PVC using the PVC's existing master `.key`).
3. **Immutable release digest**: `IMPORT_IMAGE_REF` pinned to the exact live `ghcr.io/rhanka/radar-api-jobs@sha256:<64-hex>` digest served in production.
4. **Scoped kubeconfig**: operator `KUBECONFIG` targeting `https://hlhedx.c1.bhs5.k8s.ovh.net` with a non-preprod context and namespace `radar-immobilier` (or unset). Never read or echo `KUBECONFIG` or any Secret contents.
5. **No refresh running**: `run-keyring-import-prod` refuses if any `radar-refresh-pv` pod (`app.kubernetes.io/instance=radar-refresh-pv`) is `Pending`, `Running`, or `Unknown` in `radar-immobilier`. Run between scheduled prod sweeps (`05:00`, `11:00`, `17:00`, `23:00` UTC).

## Step 1 — List accounts and extract the single target account (no secrets printed)

First, list public metadata only (`id`, `transport`, `targetProvider`, `ownerScopeRef`, `status`) from the read-only source keyring (`keyring-list-accounts` prints `ownerScopeRef` — an opaque scope reference, not a credential — and never prints tokens, envelopes, or keys):

```sh
make -f deploy/k8s/refresh-cronjobs/refresh-018.mk keyring-list-accounts \
  LOCAL_IMAGE=ghcr.io/rhanka/radar-api-jobs@sha256:<prod-digest> \
  KEYRING_SOURCE_DIR=<owner-keyring-dir> \
  ENV=prod
```

Identify the exact `id` for the target transport (`cloud-code`, `codex`, or `muse`) matching production's `REFRESH_OWNER_SCOPE_REF`.

Then create an isolated `0700` temporary working directory outside the repository and any git work tree, and extract **only that account** into a brand-new `0700` subdirectory (`EXTRACT_OUT` must not exist yet; it receives a fresh random master `.key` and `0600` files re-encrypted under that key):

```sh
WORK_DIR="$(mktemp -d)"
chmod 700 "$WORK_DIR"
EXTRACT_OUT="$WORK_DIR/extracted"
make -f deploy/k8s/refresh-cronjobs/refresh-018.mk keyring-extract-account \
  LOCAL_IMAGE=ghcr.io/rhanka/radar-api-jobs@sha256:<prod-digest> \
  KEYRING_SOURCE_DIR=<owner-keyring-dir> \
  EXTRACT_TRANSPORT=cloud-code \
  EXTRACT_ACCOUNT_ID=<account-id> \
  EXTRACT_OUT="$EXTRACT_OUT" \
  ENV=prod
```

If `EXTRACT_ACCOUNT_ID` is omitted and the source keyring holds more than one account of `EXTRACT_TRANSPORT`, the command fails without creating `EXTRACT_OUT` and prints only the candidate metadata (`id`, `transport`, `targetProvider`, `ownerScopeRef`, `status`).

## Step 2 — Render the ephemeral import manifest (outside git, mode 0700)

Render the manifest targeting `namespace: radar-immobilier` using the extracted single-account directory (`$EXTRACT_OUT`) as `IMPORT_SOURCE_DIR`:

```sh
make -f deploy/k8s/refresh-cronjobs/refresh-018.mk import-keyring-account-prod \
  IMPORT_TRANSPORT=cloud-code \
  IMPORT_IMAGE_REF=ghcr.io/rhanka/radar-api-jobs@sha256:<prod-digest> \
  IMPORT_SOURCE_DIR="$EXTRACT_OUT" \
  IMPORT_PRIORITY=<100|50|empty> \
  IMPORT_RENDER_OUT="$WORK_DIR/import-cloud-code-prod.yaml" \
  ENV=prod
```

**Priority step.** `IMPORT_PRIORITY` is an optional integer (higher wins). The
convention is Muse account 1 = `100`, secondary (fallback) Muse account = `50`.
When set, it is written into that account's record. When empty:
- a re-import of an existing `accountId` (credential update) keeps the priority
  already stored on the runtime, it never resets it;
- a new account keeps the priority of its source record (none = `0`).

Enroll each Muse account with its own device-flow login, import them one at a
time (the source keyring holds exactly one account of the transport per run),
primary with `IMPORT_PRIORITY=100`, then secondary with `IMPORT_PRIORITY=50`.
The import never deletes an account and refuses an `accountId` that carries a
removal tombstone. The result JSON shows the effective `priority`.

`import-keyring-account-prod` enforces that `IMPORT_SOURCE_DIR` holds only
top-level regular files (`.key` plus at most 4 `*.json` files: index, public,
envelope, owner — no subdirectories, no symlinks; and a different `.key` from
`KEYRING_SOURCE_DIR` when `KEYRING_SOURCE_DIR` is set), verifies `0700`
ownership of the render directory, refuses symlinks or existing files, pins the
immutable image digest and `IMPORT_TRANSPORT`, and verifies
`namespace: radar-immobilier`.

## Step 3 — Execute the guarded production import

```sh
make -f deploy/k8s/refresh-cronjobs/refresh-018.mk run-keyring-import-prod \
  KUBECONFIG=<prod-kubeconfig-path> \
  IMPORT_RENDER_OUT="$WORK_DIR/import-cloud-code-prod.yaml" \
  PROD_CONFIRM=1 \
  ENV=prod
```

What `run-keyring-import-prod` enforces:

- `guard-prod`: checks `ENV=prod`, API server, non-preprod context, context
  namespace (`radar-immobilier` or unset), non-preprod caller identity
  (`auth whoami`), and live `namespace/radar-immobilier` +
  `serviceaccount/radar-app`.
- Refuses without `PROD_CONFIRM=1` or if the render is not targeted at
  `radar-immobilier`.
- Refuses if any `radar-refresh-pv` pod is active (`Pending`, `Running`,
  `Unknown`) in `radar-immobilier`.
- Uses `kubectl create -f` (never `apply`, avoiding `last-applied-configuration`
  carrying the Secret), scrubs `kubectl` stderr on create failure, waits for
  Job completion under `flock` + `0700`/`0600` (`find -L`) permission
  normalization, prints the pseudonymized JSON result, and **always** runs
  `cleanup-keyring-import-prod` on exit (deleting the remote Job, Secret, and
  ConfigMap, and shredding the local render file).

## Step 4 — Verification without reading secrets

1. Confirm the pseudonymized Job log emitted by Step 3:
   ```json
   {"status":"imported","transport":"muse","account":"acct-<10-hex>","replaced":[],"priority":50,"kept":1,"accounts":3}
   ```
   `replaced` lists the imported account only when the same `accountId` was already
   present (updated in place); `kept` counts the other runtime accounts of the same
   transport that were left untouched. A second Muse login is therefore ADDED next
   to the first (fallback), never substituted for it.
2. Confirm zero residual import objects remain in `radar-immobilier`:
   ```sh
   kubectl --kubeconfig <prod-kubeconfig-path> -n radar-immobilier get \
     job/radar-refresh-keyring-account-import \
     secret/radar-refresh-keyring-account-import \
     configmap/radar-refresh-keyring-import-script \
     --ignore-not-found
   ```
   Expected output: empty.
3. Confirm the local render file is gone, then **shred the extracted directory** and remove the empty working directory:
   ```sh
   find "$EXTRACT_OUT" -type f -exec sh -c 'shred -u "$@" 2>/dev/null || rm -f "$@"' _ {} +
   rmdir "$EXTRACT_OUT" "$WORK_DIR"
   ```
4. Observe the next scheduled `radar-refresh-pv` cycle (logs or
   `refresh/018/sweep/latest.json`) to verify classification fallback resolves
   without `no-route`.

## Step 5 — Cleanup fallback and rollback

- **Interrupted run / leftover objects** (idempotent, shreds local render first,
  confirms prod identity before remote deletion):
  ```sh
  make -f deploy/k8s/refresh-cronjobs/refresh-018.mk cleanup-keyring-import-prod \
    KUBECONFIG=<prod-kubeconfig-path> \
    IMPORT_RENDER_OUT="$WORK_DIR/import-cloud-code-prod.yaml" \
    ENV=prod
  find "$EXTRACT_OUT" -type f -exec sh -c 'shred -u "$@" 2>/dev/null || rm -f "$@"' _ {} +
  rmdir "$EXTRACT_OUT" "$WORK_DIR"
  ```
- **Rollback of an imported account**: `account-import.mjs` is an add/upsert.
  It only writes the imported account (same `accountId` = updated in place);
  every other runtime account, of the same transport or not, remains
  byte-for-byte untouched. To refresh a faulty seat, re-enroll it locally (same
  login keeps the same `accountId`), verify with `keyring-summary`, and re-run
  Steps 2-3. The import never removes an account: to retire one, use the llm-mesh
  account removal on the runtime keyring (outside this runbook). To disable the
  Muse fallback entirely, revert the CronJob env via normal GitHub Actions CD
  (`refresh-cronjobs-prod`).

## Re-enrolling the prod Codex account (standard procedure)

**When.** The prod `codex` account was tombstoned/removed, or its token is stale.
Symptoms: route `reauth-required` / `no-route`, or transport failures on the
Codex route.

**1. Source directory.** Use a dedicated `0700` directory (`KEYRING_SOURCE_DIR`)
holding a copy of the keyring master `.key` whose hash matches the prod key.
Check the key hash prefix before importing; never print the key. The local
default keyring (`~/.sentropic/llm-mesh-keyring`) shares the master key but must
not be the import source when it holds other accounts.

**2. Enroll a fresh account** (device flow; the human owner completes the login,
including any Cloudflare human check):

```sh
make -f deploy/k8s/refresh-cronjobs/refresh-018.mk enroll-codex \
  LOCAL_IMAGE=ghcr.io/rhanka/radar-api@sha256:<prod-digest> \
  KEYRING_SOURCE_DIR=<dir> \
  REFRESH_OWNER_SCOPE_REF=<from Secret radar-refresh-runtime, never echoed> \
  ENV=test-refresh-018
```

**3. Render the import** (`IMPORT_PRIORITY` left empty: a value such as `100`
was rejected with `BadRequest`; the render dir must be `0700`, outside any git
work tree):

```sh
make -f deploy/k8s/refresh-cronjobs/refresh-018.mk import-keyring-account-prod \
  IMPORT_TRANSPORT=codex IMPORT_IMAGE_REF=ghcr.io/rhanka/radar-api@sha256:<prod-digest> \
  IMPORT_SOURCE_DIR=<dir> IMPORT_PRIORITY= \
  IMPORT_RENDER_OUT=<0700 dir>/import-codex-prod.yaml ENV=prod
```

**4. Run it** (refuses while a refresh pod runs; cleans up on exit):

```sh
make -f deploy/k8s/refresh-cronjobs/refresh-018.mk run-keyring-import-prod \
  KUBECONFIG=<prod tenant-admin kubeconfig> \
  IMPORT_RENDER_OUT=<0700 dir>/import-codex-prod.yaml PROD_CONFIRM=1 ENV=prod
```

**Pitfalls.**
- The importer refuses a tombstoned `accountId`: an old backup of a removed
  account cannot be re-imported; enroll fresh.
- The source must hold exactly one account of the transport with a matching
  `ownerScope`.
- After import, remove stale codex accounts in prod. Otherwise priority failover
  fails with `invalid-plan` when eligible accounts exceed `maxAttempts`.
- Keyring dir `0700` / files `0600`, otherwise `keyring_insecure_permissions`.
- The RWO keyring PVC allows one pod at a time: a requeue or import Job waits for
  the running refresh; the pending watchdog kills a scheduled run that cannot
  mount it.

**Verify.** Run one city (e.g. `saint-colomban`) and check the
`refresh-pv: model receipt` shows `gpt-6.2-astra` with status `completed`.
Failed receipts carry `failureDetail` (v1.2.38+).

## Re-enrolling the prod cloud-code seat (standard procedure)

**When.** Gemini receipts (`gemini-3.8-flash` verifier, `gemini-4-hydrogen`
fallback) fail with `http-403` / `auth_failed`, then `no-route` ("cloud-code
authentication must be renewed").

**Rules.**
- **Google account: the dedicated throwaway account only** — the same account
  the workstation `agy` CLI uses. Never the owner's personal account. In the
  Google account chooser, pick the throwaway account explicitly; do not take the
  account that happens to be signed in.
- **Exactly one cloud-code account in prod.** Import the new seat, then remove
  every other cloud-code account (step 6).
- A `403 PERMISSION_DENIED` with reason `TOS_VIOLATION` means Google disabled
  Cloud Code on that Google account. Re-enrolling the same account never fixes
  it. The library maps it to `auth_failed` and hides the reason: test locally
  (step 3) to see it.
- Automated bursts on a consumer seat triggered both known suspensions. The
  workstation `agy` and prod share the quota of the throwaway account.

**1. Fresh source keyring.** A new `0700` directory under `~/.sentropic/`
holding only a copy of the master `.key`, no account.

**2. Enroll** with `enroll-cloud-code` (OAuth in the browser; the callback
listens on `127.0.0.1`, so the container runs with `--network host`). Pass the
prod owner scope from Secret `radar-refresh-runtime` (never echoed). Choose the
throwaway account. Check with `keyring-list-accounts`: one `cloud-code` account,
status `active`.

**3. Local test before import.** Make one `gemini-3.8-flash` call through the
llm-mesh cloud-code transport of the prod jobs image, on a container copy of the
source keyring, printing only status and error reason. Expected: success, or
`429 QUOTA_EXHAUSTED` (quota shared with workstation `agy`; it resets).
`403 TOS_VIOLATION` means the wrong or a disabled Google account: stop.

**4. Extract, render, import.** Steps 1-3 of this runbook with
`EXTRACT_TRANSPORT=cloud-code`, `IMPORT_TRANSPORT=cloud-code`,
`IMPORT_PRIORITY=` (empty). The import refuses while a refresh pod runs.

**5. Compute the pseudonym** of the new seat: `acct-` + the first 10 hex of
`sha256(accountId)`.

**6. Remove the other cloud-code accounts.** Run a one-off Job with the prod jobs
image, under `flock -n /keyring/runtime/.refresh.lock`, that lists accounts with
the `@sentropic/llm-mesh-refresh` facade for the owner scope, exits if the new
seat is absent, and calls `facade.removeAccount(accountId, { ownerScope })` on
every other account whose `providerId` is `cloud-code`. Delete the Job after it
completes. Never touch accounts of other transports.

**7. Shred** the extracted directory and the render; keep the source keyring
`0700`.

**8. Log and verify.** Add a sealed operations log entry. On the next
`radar-refresh-pv` cycle, check that `gemini-3.8-flash` receipts show
`completed`.

## Local verification (hermetic, no cluster)

To run the offline import and extraction test suite locally without touching
any cluster or real keyring:

```sh
make -f deploy/k8s/refresh-cronjobs/refresh-018.mk test-keyring-import ENV=ci
```

`test-keyring-import` requires local Docker (using the caller's active Docker
context) and the `node:24-bookworm-slim` image for the containerized Node
selftests. When `ghcr.io/rhanka/radar-api-jobs:latest` (or `TEST_KEYRING_IMAGE`)
is present locally, `keyring-extract.test.sh` also runs the end-to-end
`keyring-list-accounts` / `keyring-extract-account` / `account-import.mjs`
checks against `@sentropic/llm-mesh-refresh/node`; otherwise it prints an
explicit `skip:` line.

## Mandatory entry template for `docs/operator/manual-operations-log.md.sealed`

Append an entry on the same day after running Step 3 following
[`docs/operator/manual-operations-log-procedure.md`](./manual-operations-log-procedure.md):

```markdown
### YYYY-MM-DD — Production refresh keyring import (`<transport>`)

- **Who**: Cluster operator (`i-cond` session, tenant-admin kubeconfig).
- **When (UTC)**: `YYYY-MM-DDTHH:MM:SSZ`.
- **What**: Ephemeral `Job/radar-refresh-keyring-account-import`, `Secret/radar-refresh-keyring-account-import`, and `ConfigMap/radar-refresh-keyring-import-script` in namespace `radar-immobilier`, updating `PVC/radar-refresh-keyring` for transport `<transport>`.
- **Command**:
  ```sh
  make -f deploy/k8s/refresh-cronjobs/refresh-018.mk import-keyring-account-prod \
    IMPORT_TRANSPORT=<transport> IMPORT_IMAGE_REF=ghcr.io/rhanka/radar-api@sha256:<digest> \
    IMPORT_SOURCE_DIR=<redacted> IMPORT_RENDER_OUT=<tmp>/import.yaml ENV=prod
  make -f deploy/k8s/refresh-cronjobs/refresh-018.mk run-keyring-import-prod \
    KUBECONFIG=<redacted> IMPORT_RENDER_OUT=<tmp>/import.yaml PROD_CONFIRM=1 ENV=prod
  ```
- **Diff summary**: Imported `<transport>` account (`acct-<10-hex>`, replaced `<count>`, kept `<count>`, total accounts `<N>`) into `PVC/radar-refresh-keyring` with no active `radar-refresh-pv` pod. Verified zero residual Job/Secret/ConfigMap objects post-cleanup; other transports untouched.
- **Owner GO (reference)**: Product Owner GO (`<directive/PR reference>`, `YYYY-MM-DD`).
- **Planned CD return**: N/A — OAuth seat credentials stay outside git/CD by policy (`operatorPaths` in `deploy/ci/prod-cd-paths.json`, runbook `docs/operator/prod-keyring-import.md`).
```
