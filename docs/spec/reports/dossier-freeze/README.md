# Radar immobilier freeze decision

Open `index.html` in a browser. The French page is the complete F1 decision. It follows the device's colour scheme and works from disk with the network disabled. The proposal covers production and preproduction. Geo has its own decision owner.

## Sources and calculations

| Source | What it supports |
| --- | --- |
| Conductor's freeze brief, 3 December 2026, Montréal, including the Product Owner's request and the inventory of both environments | Scope, observed replica and disk counts, storage classes, protected keyring, suspended legacy backup, planning times, proposed budgets and Swarm follow-up. This lane did not query the cluster or the OVH catalogue. |
| Cost report `docs/reports/couts-2026-09-11_2026-11-14.md`, in the costs worktree, §§4.1–4.4 | Billing window, workload reservations and use, cost allocation, bucket sizes and monthly node rate. The Chaperon v2 page §2 reproduces the table. |
| Chaperon v2, §3 and release notes, in the costs worktree | R is a one-time export and transfer with about ten support hours at CAD 150/h. M and E are maintenance options. D was delivered. F1 concerns the infrastructure part of R. |
| [Production CD inventory](../../../../deploy/ci/prod-cd-paths.json) and [scheduled preprod restore](../../../../.github/workflows/bascule-preprod.yml) | Workload names, including the recurring requeue job, and scheduled restore switch `BASCULE_SCHEDULE_ENABLED`. The default manual `DRY_RUN=true` lists backups. The demonstration requires `false` and an explicit date. |
| [Backup coverage](../../../../deploy/ci/backup/README.md), [restore procedure](../../../../deploy/ci/backup/RESTORE.md) and [retention](../../../../deploy/ci/backup/RETENTION.md) | Complete manifest, dump checksum, dated document inventory, empty restore targets, preprod automation and dated purge. A complete production backup proves neither preprod-only contents nor checkpoint recovery. During the freeze, stopping the dated purge preserves the last complete date. Existing bucket lifecycle rules still apply to noncurrent versions. |

The costs worktree is `/home/antoinefa/src/radar-immobilier/tmp/couts-2026-11/`. Chaperon v2 is under `.scratch/chaperon/release-v2/`. All dates in the decision are Montréal dates. Use the manifest's own date unchanged for the restore input.

- **Baseline.** The report normalizes CAD before tax to 30 days. It averages reservation and usage shares for nodes, network and disks. The resulting shares are 18.32% for immo and 14.72% for geo. Object storage is attributed directly to each bucket. Keep the reported totals of CAD 39.43 and 32.84. Displayed components were rounded separately.
- **A.** Retaining the historical disk allocation (1.62) and the document stores (0.72) gives CAD 2.34 per 30 days, about 2.30 for planning. The share of nodes and network falls out when workloads stop. The supplier still charges for provisioned nodes. The fixed model seats also remain payable.
- **B.** The brief budgets roughly CAD 1 after removing the data and checkpoint disks and roughly CAD 0.50 after also emptying the document buckets. The two historical document buckets held about 39 GB each. Half of 0.72 gives a reference cost of CAD 0.36 per 39 GB per 30 days. Keyring disks remain. Actual backup-bucket bytes and their charge are `missing source`. Treat both budgets as rough scenarios. Compared with A, the scenarios save about CAD 1.30 or 1.80 per 30 days, before human time.
- **Node follow-up.** Reservations of 2,225 mCPU and use of 150 mCPU for the other tenants come from §4.2 on 14 November. Section 4.4 gives roughly CAD 116 per r2-15 per month. The catalogue specification and estimated room after system workloads come from the December brief and remain `unverified` on the cluster. Removing a node requires a separate Kubernetes decision.

## Rebuild and publication

1. Edit the HTML directly. It has inline CSS, native disclosure controls, system fonts and no script or build step.
2. Open the file offline at 360 and 1280 CSS pixels in both system themes. Expand the inventory and both cost notes. Check the table, the two paths, the reply line and keyboard focus. The page must neither overflow horizontally nor request a network resource.
3. When the Pages operator supplies the publishing mechanism and reader-access settings, deploy only this `index.html` to the proposed `https://pages.sent-tech.ca/immo/gel/`. Publish earlier dossiers separately using the [migration inventory](MIGRATION.md).
4. Before taking the Radar API offline, open each new URL with the intended reader's access, follow the LotAI link and test the agreed handling of old bookmarks. Keep the existing host available until the handover succeeds.
