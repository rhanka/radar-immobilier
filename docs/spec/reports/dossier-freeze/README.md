# Radar immobilier freeze decision

Open `index.html` in a browser. The French page is the complete F1 decision. It follows the device's colour scheme and works from disk with the network disabled. The proposal covers production and preproduction. Geo has its own decision owner.

## Sources and calculations

| Source | What it supports |
| --- | --- |
| Conductor's freeze brief and combined Immo + Geo follow-up, 3 December 2026, Montréal, including the Product Owner's request and the inventory of both environments | Scope, observed replica and disk counts, storage classes, protected keyring, suspended legacy backup, planning times, combined scenario budgets, billable totals including models, and Swarm follow-up. |
| Cost report `docs/reports/couts-2026-09-11_2026-11-14.md`, in the costs worktree, §§4.1–4.4 | Billing window, workload reservations and use, cost allocation, bucket sizes and monthly node rate. The Chaperon v2 page §2 reproduces the table. |
| Chaperon v2, §3 and release notes, in the costs worktree | R is a one-time export and transfer with about ten support hours at CAD 150/h. M and E are maintenance options. D was delivered. F1 concerns the infrastructure part of R. |
| [Production CD inventory](../../../../deploy/ci/prod-cd-paths.json) and [scheduled preprod restore](../../../../.github/workflows/bascule-preprod.yml) | Workload names, including the recurring requeue job, and scheduled restore switch `BASCULE_SCHEDULE_ENABLED`. The default manual `DRY_RUN=true` lists backups. The demonstration requires `false` and an explicit date. |
| [Backup coverage](../../../../deploy/ci/backup/README.md), [restore procedure](../../../../deploy/ci/backup/RESTORE.md) and [retention](../../../../deploy/ci/backup/RETENTION.md) | Complete manifest, dump checksum, dated document inventory, empty restore targets, preprod automation and dated purge. A complete production backup proves neither preprod-only contents nor checkpoint recovery. During the freeze, stopping the dated purge preserves the last complete date. Existing bucket lifecycle rules still apply to noncurrent versions. |

The costs worktree is `/home/antoinefa/src/radar-immobilier/tmp/couts-2026-11/`. Chaperon v2 is under `.scratch/chaperon/release-v2/`. All dates in the decision are Montréal dates. Use the manifest's own date unchanged for the restore input.

- **Baseline.** The report normalizes CAD before tax to 30 days. It averages reservation and usage shares for nodes, network and disks. The resulting shares are 18.32% for immo and 14.72% for geo. Object storage is attributed directly to each bucket. Keep the reported totals of CAD 39.43 and 32.84. Displayed components were rounded separately.
- **Current combined cost.** Infrastructure totals CAD 72.27 per 30 days. The billable total of CAD 175.99 (Immo 138.79 and Geo 37.20) includes CAD 103.72 attributed to language models. Development stopping reduces attributed model cost. Seat subscriptions remain payable.
- **A.** Immo disks (including keyrings) and S3 add up to 1.62 + 0.72, and Geo adds 1.31 + 1.74. These measured or allocated items total CAD 5.39, rounded to about 5.40. The existing Immo backup bucket is unmeasured. A Cinder estimate based on provisioned sizes would likely be lower than the report's disk allocation (`unverified`).
- **B.** The two retained Immo keyrings cost an estimated CAD 0.20 together. A 40 GB dump and mirror at the historical document rate (0.72 × 40 / 78) costs about CAD 0.37. Actual backup size is `missing source`. With both document stores retained, 0.20 + 0.37 + 0.72 + 1.74 gives CAD 3.03, or about 3.00. The brief budgets about 2.20 after removing duplicates. Emptying both Immo document buckets gives CAD 2.31 using the displayed items, or CAD 1.97 if Geo also empties preproduction. The base scenarios differ by about CAD 2.40 per month.
- **Node follow-up.** Reservations of 2,225 mCPU and use of 150 mCPU for the other tenants come from §4.2 on 14 November. Section 4.4 gives roughly CAD 116 per r2-15 per month. The catalogue specification and estimated room after system workloads come from the December brief and remain `unverified` on the cluster. Removing a node requires a separate Kubernetes decision.

## Rebuild and publication

1. Edit the HTML directly. It has inline CSS, native disclosure controls, system fonts and no script or build step.
2. Open the file offline at 360 and 1280 CSS pixels in both system themes. Expand the inventory and both cost notes. Check the table, the two paths, the reply line and keyboard focus. The page must neither overflow horizontally nor request a network resource.
3. When the Pages operator supplies the publishing mechanism and reader-access settings, deploy only this `index.html` to the proposed `https://pages.sent-tech.ca/immo/gel/`. Publish earlier dossiers separately using the [migration inventory](MIGRATION.md).
4. Before taking the Radar API offline, open each new URL with the intended reader's access, follow the LotAI link and test the agreed handling of old bookmarks. Keep the existing host available until the handover succeeds.
