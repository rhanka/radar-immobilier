# Restore a backup of date D

**Into preprod, automated:** `.github/workflows/bascule-preprod.yml` with
`MODE=restore` (`BACKUP_ID=latest` or a date) calls the sequential controller
in [the cutover runbook](../../cutover/README.md). It restores pinned documents
and PostgreSQL, migrates Drizzle, restarts API/UI/MCP and restores all captured
routes and original schedule states; `MODE=list` lists available backups. The
manual procedure below stays the reference for any other target.

Identities:

| Identity (k8s Secret) | Namespace | Reads | Used for |
| --- | --- | --- | --- |
| `radar-backup-reader` | `radar-immobilier` (prod) | the whole backup bucket (GetObject, ListBucket, ListBucketVersions) | freshness check, manual restores (this page) |
| `radar-backup-reader-preprod` (dedicated, OVH user 809853) | `radar-immobilier-preprod` | `pg/*`, `manifests/*`, `docs-inventory/*` only (`docs/` → 403) | bascule `MODE=restore|list`: manifest, dump, inventory |
| `radar-backup-restore-docs` (OVH user `radar-backup-restore-preprod`, 809849) | `radar-immobilier-preprod` | `docs/*`; writes the preprod docs bucket (PutObject + PutObjectAcl, no delete) | bascule `MODE=restore`: server-side copy of the docs at D |

The two preprod Secrets are pre-created by the k8s lane and **rewritten by the
bascule** from the GitHub environment `radar-bascule` (`kubectl replace
--dry-run=server` then `kubectl replace`; never `create`/`apply`, never a
SealedSecret). Rotation 90 days: `../bascule-preprod/CRED_CYCLE.md`.

**OVH:** `s3:GetObjectVersion` is refused in OVH policies. A read of a given
version (`GetObject`/`CopyObject` with `versionId`, `s5cmd cp --version-id`) is
covered by `GetObject`: grant `GetObject`, never a separate version permission.

No identity above can delete. Never restore in place over production: restore
into an empty database / an empty bucket or prefix, verify, then switch.

Examples use `s5cmd` (>= 2.2, native binary of the validated stack) on an
operator workstation; the in-cluster restore-test of wave 2 will use the same
Node + aws-sdk stack as the job. Any S3 client works; do not add Python tooling
to jobs.

```sh
export AWS_ACCESS_KEY_ID=<reader S3_ACCESS_KEY> AWS_SECRET_ACCESS_KEY=<reader S3_SECRET_KEY> AWS_REGION=bhs
S5="s5cmd --endpoint-url https://s3.bhs.io.cloud.ovh.net"
B=s3://radar-immobilier-backup
$S5 cat $B/manifests/latest.json      # newest backup: date, status, manifestKey, pgSha256
D=2026-09-26
```

## 0. Pick and check the manifest

```sh
$S5 cp $B/manifests/$D.json manifest.json
```

Use a manifest with `status: "complete"` (`manifests/latest.json` →
`latestComplete` names the newest one). `partial` (docs seed still pending) and
`incomplete` (docs errors) mean the PG part is valid but some docs were not
backed up that day (`docs.pending` / `docs.failed` > 0). The manifest gives the dump key + sha256, the schema version
(`schema.lastMigration`), the PostgreSQL / PostGIS versions and the inventory key.

A date purged by the retention less than 7 days ago is still readable by version
id: `$S5 ls --all-versions "$B/pg/$D/*"` then `$S5 cp --version-id <v> …`.

## 1. PostgreSQL

```sh
$S5 cp $B/pg/$D/radar.dump radar.dump
$S5 cp $B/pg/$D/radar.dump.sha256 radar.dump.sha256
sha256sum -c radar.dump.sha256          # must print: radar.dump: OK (and equal manifest pg.sha256)
pg_restore --list radar.dump | head     # pg_restore >= 16 (dump made by pg_dump 16)
```

Restore into an EMPTY database on a PostgreSQL 16 + PostGIS server (same major
versions as `pg.serverVersion` / `pg.postgisVersion`):

```sh
createdb -h <host> -U <admin> radar_restore
pg_restore -h <host> -U <admin> -d radar_restore --no-owner --no-privileges --exit-on-error radar.dump
```

The dump is taken with `--no-owner --no-privileges`: ownership and grants come
from the platform bootstrap, not from the dump. `pg/$D/globals.sql` (roles,
memberships, tablespaces, **no passwords**) documents the roles that existed at
D; set passwords from the current secrets if roles must be recreated.

Verify: `select count(*), max(id) from drizzle.__drizzle_migrations;` equals
`schema.migrationsApplied` / `schema.lastMigration.id` of the manifest.

## 2. Documents (state at D)

`docs-inventory/$D.json` lists every source object at D: `key`, `size`, source
`etag`, `lastModified`, and for `state: "backed-up"` the `backupEtag` and, when
known, the `versionId` of the backup copy (`docs/<key>`). Objects in state
`pending`, `failed`, `excluded` or `vanished` are not in the backup of D —
`vanished` means the source object was gone when the copy ran (404 confirmed by
a HEAD of the source, counted in `docs.vanished`): there is nothing to restore
for it at D. The automated restore (`deploy/ci/bascule-preprod/backup-restore.cjs`)
treats `vanished` as a **non-blocking** counter (`plan.vanished` / `recon.vanished`):
a `complete` backup may carry `vanished` entries (under the backup's cap) and must
not be refused for them. Inside a mirror prefix (`graph/`, `refresh/018/`) a
`vanished` key is absent from the snapshot, so the mirror prune deletes it from
the destination — the source deleted it at D, the restored mirror matches the
source state at D. (`pending`/`failed` never appear in a `complete` backup and
still block; an `excluded` entry inside a mirror prefix still blocks, like before.)

For each `backed-up` entry:

1. Version to read: `versionId` when present; otherwise
   `$S5 ls --all-versions --etag "$B/docs/<key>"` and take the newest version
   whose ETag equals `backupEtag` and whose date is not after the inventory
   `createdAt`.
2. `$S5 cp --version-id <v> "$B/docs/<key>" <local>` and write it to the target
   bucket under `<key>` (with the target's own writer identity).
3. Check the restored size against the selected version. For a recorded
   `versionId`, require that exact version to exist and its ETag to equal
   `backupEtag`. A different inventory `size` is a nonblocking inventory anomaly:
   use the verified version's size for copying and reconciliation. Missing
   versions or mismatching/missing ETags remain refusals. Unpinned entries still
   require both the recorded ETag and size.

Older inventories could combine a source-listing size with a later copy's ETag
and version when the source changed between listing and copy. The docs and recon
Jobs report `inventoryAnomalyCount` and `inventoryAnomalies` containing only
`keySha256`, `inventorySize`, and `versionSize`. Receipts retain at most ten
samples with `inventoryAnomaliesTruncated`; Job logs retain the same bounded
samples and the total count to stay within the wrapper's output buffer. No
document key is emitted. Reconciliation still rejects a restored
size that differs from the verified version's size.

Restore into an empty bucket (or prefix): objects created after D are then
naturally absent. The previous content of a key rewritten after D is kept only
7 days as a noncurrent version (see `RETENTION.md` "Docs history").

## 3. After a restore

Record the restored date, the manifest sha256 (`manifests/latest.json`
`manifestSha256` when D is the latest) and the verification results in the
incident / track entry.
