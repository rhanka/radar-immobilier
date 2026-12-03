# Radar immobilier freeze decision

Open `index.html` in a browser. The French page is the complete F1 decision. It follows the device's colour scheme and works from disk with the network disabled. The proposal covers production and preproduction. Geo has its own decision owner.

## Sources and calculations

| Source | What it supports |
| --- | --- |
| Conductor's freeze brief and two combined Immo + Geo follow-ups, 3 December 2026, Montréal | Scope, observed replica and disk counts, storage classes, protected keyring, suspended legacy backup, planning times, corrected storage estimates, billable totals including models, and Swarm follow-up. |
| Cost report `docs/reports/couts-2026-09-11_2026-11-14.md`, in the costs worktree, §§4.1–4.4 | Billing window, workload reservations and use, cost allocation, bucket sizes and monthly node rate. The Chaperon v2 page §2 reproduces the table. |
| Chaperon v2, §3 and release notes, in the costs worktree | R is a one-time export and transfer with about ten support hours at CAD 150/h. M and E are maintenance options. D was delivered. F1 concerns the infrastructure part of R. |
| [Production CD inventory](../../../../deploy/ci/prod-cd-paths.json) and [scheduled preprod restore](../../../../.github/workflows/bascule-preprod.yml) | Workload names, including the recurring requeue job, and scheduled restore switch `BASCULE_SCHEDULE_ENABLED`. The default manual `DRY_RUN=true` lists backups. The demonstration requires `false` and an explicit date. |
| [Backup coverage](../../../../deploy/ci/backup/README.md), [restore procedure](../../../../deploy/ci/backup/RESTORE.md) and [retention](../../../../deploy/ci/backup/RETENTION.md) | Complete manifest, dump checksum, dated document inventory, empty restore targets, preprod automation and dated purge. A complete production backup proves neither preprod-only contents nor checkpoint recovery. During the freeze, stopping the dated purge preserves the last complete date. Existing bucket lifecycle rules still apply to noncurrent versions. |

The costs worktree is `/home/antoinefa/src/radar-immobilier/tmp/couts-2026-11/`. Chaperon v2 is under `.scratch/chaperon/release-v2/`. All dates in the decision are Montréal dates. Use the manifest's own date unchanged for the restore input.

- **Baseline.** The report normalizes CAD before tax to 30 days. It averages reservation and usage shares for nodes, network and disks. The resulting shares are 18.32% for immo and 14.72% for geo. Object storage is attributed directly to each bucket. Keep the reported totals of CAD 39.43 and 32.84. Displayed components were rounded separately.
- **Current combined cost.** Infrastructure totals CAD 72.27 per 30 days. The billable total of CAD 175.99 (Immo 138.79 and Geo 37.20) includes CAD 103.72 attributed to language models. Development stopping reduces attributed model cost. Seat subscriptions remain payable.
- **Disks after freeze.** The December inventory lists 17 Gi of standard Immo disks and two 1 Gi high-speed keyrings. Applying the OVH catalogue estimates of CAD 0.05 and 0.10 per GB per month (`unverified`) gives CAD 1.05 for A and CAD 0.20 for B. The historical report assigned Immo 18.32% of roughly CAD 8.86 in cluster disk costs, or CAD 1.62. A retains Geo's CAD 1.31 allocation because its PVC inventory is `missing source`.
- **Object storage after freeze.** Both scenarios use the §4.3 rate of about CAD 0.0093/GB per month. Immo documents account for CAD 0.72 (~78 GB). The Immo backup adds about CAD 0.37 in both scenarios (~40 GB assumed, measured size `missing source`). Geo production (`sentropic-geo`, ~137 GB) and backup (`geo-backup`, ~8 GB) together cost about CAD 1.35. Geo preproduction adds about CAD 0.36 (~39 GB).
- **Scenario totals.** A retains all six items (1.05 + 1.31 + 0.72 + 0.37 + 1.35 + 0.36 = CAD 5.16). B retains the Immo keyrings, Immo backup, and Geo production and backup buckets (0.20 + 0.37 + 1.35 = CAD 1.92). B assumes that after a successful restore demonstration, Immo empties both document buckets and Geo empties its preproduction bucket. These deletions are irreversible. Rounded to the nearest CAD 0.05, the monthly budgets are CAD 5.15 and CAD 1.90, a difference of about CAD 3.25.
- **Node follow-up.** Reservations of 2,225 mCPU and use of 150 mCPU for the other tenants come from §4.2 on 14 November. Section 4.4 gives roughly CAD 116 per r2-15 per month. The catalogue specification and estimated room after system workloads come from the December brief and remain `unverified` on the cluster. Removing a node requires a separate Kubernetes decision.

## Rebuild and publication

1. Edit the HTML directly. It has inline CSS, native disclosure controls, system fonts and no script or build step.
2. Open the file offline at 360 and 1280 CSS pixels in both system themes. Expand the inventory and both cost notes. Check the table, the two paths, the reply line and keyboard focus. The page must neither overflow horizontally nor request a network resource.
3. When the Pages operator supplies the publishing mechanism and reader-access settings, deploy only this `index.html` to the proposed `https://pages.sent-tech.ca/immo/gel/`. Publish earlier dossiers separately using the [migration inventory](MIGRATION.md).
4. Before taking the Radar API offline, open each new URL with the intended reader's access, follow the LotAI link and test the agreed handling of old bookmarks. Keep the existing host available until the handover succeeds.
