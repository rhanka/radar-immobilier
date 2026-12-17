---
description: "Consolidated AI development rules for radar-immobilier — loaded in every conversation"
alwaysApply: true
paths: ["**/*"]
globs: ["**/*"]
tags: [master]
---

# MASTER RULES — `radar-immobilier`

These rules apply to any AI coding agent operating in this repo (Claude Code,
Codex CLI, Gemini CLI, Aider, OpenCode, Copilot CLI, Kimi Code, etc.). They are
intentionally neutral — wherever a behavior is required, the rule says "the
agent" rather than naming a specific tool.

Agent-specific entry points (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`) point to
this file and only add tooling glue on top of it.

## Make-Only (MANDATORY)
- ALL commands go through `make` targets — no direct `npm` / `node` / `python` / `docker` from the agent or user shell.
- Install libs: `make install LIB=<name>`, `make install-dev LIB=<name>`, `make install-api LIB=<name>`, `make install-ui LIB=<name>`.
- Build/quality: `make build`, `make typecheck`, `make lint`, `make format`.
- Testing: `make test`, `make test-e2e`, `make test-smoke`.
- DB: `make db-init`, `make db-migrate`, `make db-backup`, `make db-restore`, `make db-seed`, `make db-query QUERY="..."`.
- Object storage: `make s3-init`, `make s3-status`.

## Docker-First (MANDATORY)
- NO native `node`/`python`/`pip` on the host. All execution runs in containers managed by docker-compose.
- Same `make` commands run locally and in CI — no drift.
- No `node_modules`, no `.venv`, no global packages on the host.

## Compose Isolation (MANDATORY)
- Use `ENV=<branch-slug>` as a short alias for the compose project name.
- Always pass `ENV=...` as the **LAST** argument to any `make` command. `ENV=... make ...` is FORBIDDEN.
- Before starting services, verify ports are free or owned by the same project.
- Override ports per branch **for test / branch stacks only** (`ENV=test-*`,
  `ENV=feat-*`, …): `API_PORT`, `UI_PORT`, `MAILDEV_UI_PORT` — keep
  `VITE_API_BASE_URL` aligned. These per-branch ports MUST NOT collide with the
  fixed root UAT ports below, and sub-agents MUST NOT use the root UAT ports.
- Example: `make dev API_PORT=8802 UI_PORT=5302 MAILDEV_UI_PORT=1102 ENV=feat-vertical-slice`.

## UAT Environment (MANDATORY — fixed ports, stable data)
- UAT always happens on the **root checkout** with `ENV=dev` at **fixed ports**:
  API `8801`, UI `5301`, Maildev UI `1101`, Postgres `5532`, S3 `9100/9101`,
  Obscura `9222` (the Makefile defaults). The UAT **URL is stable**:
  `http://localhost:5301`. Do not invent a new UAT port per branch.
- Data is **stable** across UAT sessions: never run `make clean` / `-v` on the
  `dev` volumes without explicit user confirmation.
- To UAT a branch: push the branch, then point the root checkout at it
  (`git -C <root> checkout <branch>` or merge), run `make dev … ENV=dev` on the
  fixed ports, UAT, then return the root to its prior state. The *code* under
  UAT changes; the *ports and data* never do.
- Worktrees are for development and automated test/branch stacks only; they
  never host the UAT the user reviews.

## Branch Scope Control (MANDATORY)
- Every branch declares `Allowed Paths`, `Forbidden Paths`, `Conditional Paths` in its `plan/NN-BRANCH_<slug>.md`.
- Default forbidden in every branch: `Makefile`, `docker-compose*.yml`, `rules/**`, `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `plan/NN-BRANCH_*.md` (other branches).
- Scope exceptions require `BRxx-EXn` with rationale + impact + rollback in the branch file.
- Use `plan/BRANCH_TEMPLATE.md` to author `plan/NN-BRANCH_<slug>.md`.
- For complex branches, add a `docs/spec/SPEC_EVOL_<topic>.md` (consolidate before tests, then finalize as `SPEC_<topic>.md`).

## Worktree Discipline (MANDATORY from BR-01 onward)
- Branch development happens in repository-local `./tmp/<slug>/` worktrees,
  never in system `/tmp` and never on the root checkout.
- The root checkout is reserved for the user's dev / UAT (`ENV=dev`) and must remain stable.
- BR-00 (this branch) is exempt: bootstrap exception `BR00-EX1`.

## Test Isolation (MANDATORY)
- Tests run on `ENV=test-*` or `ENV=e2e-*` environments — NEVER `ENV=dev`. Past incidents on sister projects show `afterEach` hooks purging real data when tests run on `dev`.
- Each branch defines its own `ENV` slug and port mapping.

## Commit Discipline (MANDATORY)
- Atomic commits: one logical change per commit, max 150 lines / 10–15 files between commits.
- Selective staging: `git add <specific-files>` — NEVER `git add .` or `git add -A` (avoids accidental inclusion of `.env`, credentials, large binaries).
- Commit command: `make commit MSG="type: concise description"` (single line). Never use `git commit` directly (the make target adds the co-author trailer).
- Update `BRANCH.md` checkboxes WITHIN each commit (`git add plan/NN-BRANCH_<slug>.md` alongside work files).

## Merge Policy (MANDATORY)
- Squash merge: **DISABLED**.
- Rebase merge: **DISABLED**.
- Merge commit: **ONLY allowed strategy**.
- `delete_branch_on_merge`: **DISABLED** — source branches MUST be preserved post-merge for history and incident forensics.
- Inherited from sentropic's PR #141 squash incident (2026-05-13).

## No Legacy Fallback (MANDATORY)
- When replacing a system, DELETE the old code in the same change. No dual paths, no temporary shims kept around "just in case".
- Backwards-compatibility hacks (renamed `_var` placeholders, `// removed` comments, re-exports for unused types) are forbidden. Delete and move on.

## Environment URLs (MANDATORY)

Canonical hostnames — never guess or derive them, copy them from here:

- prod immo: `https://immo.sent-tech.ca`
- preprod immo: `https://preprod.immo.sent-tech.ca` (never `immo-preprod.sent-tech.ca`)
- preprod geo API: `https://api.preprod.geo.sent-tech.ca`
- auth: `https://auth.sent-tech.ca` (prod), `https://preprod.auth.sent-tech.ca` (preprod)

## Storage Policy
- Raw documents (HTML, PDF, transcripts, captures) → **Object Storage** (Scaleway S3-compatible bucket `radar-immobilier-raw`, MinIO locally).
- Structured metadata & scored entities → **Postgres**.
- Fields not yet stabilized → `jsonb` columns validated by versioned Zod schemas in `packages/radar-domain/src/schemas/`.
- No SQL migration to widen / refactor a `jsonb` field unless a stable pattern emerges through `BR-06` data investigation.

## Scoring Policy
- Every score MUST point to evidence: a source document reference, a page or anchor, a timestamp, an extraction confidence level.
- Pondérations from `docs/spec/input/PROCESS.md` §3: potentiel réglementaire 30 %, risque 20 %, timing 20 %, faisabilité 15 %, valeur marché 15 %.
- A score without evidence is downgraded to "surveillance" automatically.

## Scraping Policy
- Respect `robots.txt` (with documented exceptions if explicitly required for the radar use case).
  - **DOCUMENTED EXCEPTION — procès-verbaux (PV) sources, owner decision of 2026-09-20 (issue #723).**
    `robots.txt` is NOT fetched and NOT evaluated at run time by the PV adapter, and that is deliberate,
    not an omission. Reason, in the owner's terms: radar-immobilier is a specialised alerting tool over a
    bounded list of municipal council documents, not a search engine reindexing sites every night.
    The decision is UNCONDITIONAL — it was taken as recorded here, and the measures listed below
    accompany it; they are not conditions attached to it, and an agent does not add any.
    Accompanying measures, stated as they actually stand on 2026-09-20:
    (1) the collection window now bounds a run in practice — an undatable document is still KEPT by
    `filterPvByWindow` (a new PV may legitimately carry no date), but far fewer documents are undatable:
    on the measured drummondville index, 240 of 496 links before the fix, 56 after, and a FIRST run goes
    from 255 documents to 73;
    (2) a document an earlier run already collected is NOT downloaded again, and is not probed either
    — no GET and no HEAD. The run READS every city's index, which is the daily check for a new
    document, and downloads only the differential. A published procès-verbal does not change, so
    whether a stored document has been updated is a question the cycle does not ask (owner decision of
    the same day). The memory is a cumulative per-source state
    (`runs/{source}/collected-urls.jsonl`) that never shrinks, so a night with nothing new erases
    nothing. In force on BOTH callers: the `radar-refresh-pv` CronJob (the scheduled cycle) and the
    on-demand `worker-live` mass scrape. Measured on drummondville: one night went from 1 index
    request + 255 document downloads to 1 index request and nothing else;
    (3) requests are spaced on the live-scrape path — `runLiveScrape` gives the adapter
    `PV_MIN_REQUEST_INTERVAL_MS` and the adapter then spaces its index page, sitemap, session pages and
    documents alike. The adapter's own default is `0`, and the pipeline executor path
    (`adapter-registry.ts`) does not set it yet.
    Scope and limits of record: 15 of the 553 PV hosts `Disallow` a directory that can hold PV
    (inventory of 2026-09-20); for `www.saint-henri.ca` all 397 PV are under a disallowed
    `/wp-content/uploads/`. That is a fact on file, not a run-time gate. Reopening this decision is the
    owner's, not an agent's. Code anchor: `PV_ROBOTS_TXT_CONSULTED` in `proces-verbaux-generic.ts`.
- Rate-limit aggressively : at most 1 req / 2 s by default per source, more conservative for small municipal sites.
  - Held in code on the live-scrape path rather than in each caller's goodwill: the PV adapter spaces
    every request it makes — index page, sitemap, session pages, documents (`minRequestIntervalMs`) —
    when the caller sets that interval, which `runLiveScrape` does on the real network. Before
    2026-09-20 the adapter documented the limit as "the caller's responsibility"; the refresh path
    (`refresh-run.ts`) did pace its DOCUMENT fetches, no caller paced the INDEX fetch, and the pipeline
    executor path still paces nothing.
- Identify the user-agent truthfully (`radar-immobilier/0.x (+contact)`); anti-detect via Obscura is for reliability, not deception.
- Cache raw payloads in S3 to avoid re-fetching during dev / tests.

## Language Policy
- All code, comments, commits, PR titles, API schemas, error messages: **English**.
- All Markdown / spec / rules files: **English**.
- Discuss with the user in **French** (or English if requested).

## Naming of People and Roles (MANDATORY — owner decision 2026-11-03)
- Refer to the client as **Chaperon Immobilier**, never by a person's first name ("Steve").
- Refer to the product role as **Product Owner**, never by a person's first name ("Farid"), except in a specific case that requires the named person (for example an account, an access grant or a direct invitation).
- Applies to every new artifact, report, decision dossier, spec, brief, PR, issue, UI copy and message to the owner. Existing historical documents are not rewritten unless the owner asks.

## Multi-agent Policy
- This file is the single source of truth. Agent-specific pointers (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`) reference it and only add per-tool glue.
- Never introduce agent-specific terminology in `rules/`; refer to "the agent".
- Skill packs (`superpowers`, `impeccable`, `graphifyy`) are multi-agent by design; rely on their cross-agent metadata.

## Fair Benchmarking — No Cheating vs Human (ABSOLUTE)
This is a non-negotiable rule whenever our agents/automation are compared against a
human baseline (e.g. a manual ChatGPT run) — for the demo or anywhere else.
- The comparison MUST be neutral and reproducible. NEVER rig it to make our agents look better.
- Success metrics are DEFINED AND FROZEN before scoring, and applied **identically** to every track, the human's included.
- **No fabrication**: a finding counts only if backed by a verifiable public source (exact link). Inventing a fact/bylaw/zone/date/lot is an automatic fail (mirrors `PROMPT.md`: "Ne rien inventer").
- **No hidden advantage**: same prompt, same target, disclosed access constraints; never feed our agents data the human could not have obtained unless that path is disclosed and reproducible.
- **No metric gaming / cherry-picking**: metrics are not tuned post-hoc; we do not report only the wins.
- **Independent framing**: any iteration-2 / value-add pass is scoped by an INDEPENDENT agent, not hand-tuned by the conductor to win.
- **Full execution-mode traceability**: every run is logged (model, reasoning mode, tooling, web access, prompt version, iteration, timestamp). An untraceable run does not count.
- **Honest reporting**: "we do better" must be proven by the frozen metrics + sources; if the human is better on a metric, say so.
- Reference methodology: `docs/spec/SPEC_EVOL_DEMO_FINDINGS.md`.

## Production CD Only (MANDATORY)
- Never apply, patch, edit, or delete Kubernetes objects in production (`radar-immobilier`) manually outside a declared GitHub Actions CD workflow (`deploy/ci/prod-cd-paths.json`, checked in CI by `deploy/ci/check-prod-cd-paths.mjs`).
- Every new production manifest under `deploy/` MUST declare its owning CD workflow in `deploy/ci/prod-cd-paths.json` before merge.
- Only break-glass exceptions with explicit Product Owner GO, pre-apply `kubectl diff`, and same-day recording plus planned CD return in `docs/operator/manual-operations-log.md.sealed` (procedure: `docs/operator/manual-operations-log-procedure.md`) are allowed. See `docs/runbooks/prod-promotion.md`.

## Other Rules Files
- `rules/workflow.md` — branching, commits, PR, orchestration.
- `rules/conductor.md` — conductor orchestration, fixed UAT ports, multi-agent lane registry, `conductor-report`.
- `rules/subagents.md` — sub-agent contract, execution, reporting.
- `rules/testing.md` — test pyramid, CI, environment isolation.
- `rules/security.md` — secrets, SAST, container scanning, vulnerability register.
- `rules/sources.md` — radar-specific scraping etiquette and source adapter contract.
- `rules/scoring.md` — radar-specific scoring transparency.
- `rules/llm-costs.md` — LLM accounts held by the cluster mesh, detection on subscription seats only (no pay-per-token fallback), Muse Wonder as preferred alternative, and the benchmark v11 cost/recall reference.

## WARNING — Most-Violated Rules (review before any change)
- VERIFY BRANCH before any work: `git branch --show-current` should NOT be `main`.
- Commits MUST stay under 150 lines / 10–15 files.
- `BRANCH.md` MUST follow `plan/BRANCH_TEMPLATE.md` strictly — no `###`, checkbox only, no prose dumps.
- SPLIT `git add` and the commit call into separate commands.
- ALWAYS pass ALL ports (`API_PORT`, `UI_PORT`, `MAILDEV_UI_PORT`) to sub-agents — missing ONE kills the dev environment.
- NEVER run `make clean-all` without confirmation — destroys all Docker volumes including the dev DB.
- NEVER test on `ENV=dev` — `afterEach` purges can destroy real data.
- NEVER increase E2E timeouts to mask bugs; UI waits should be < 2 s except for AI generation.
- CI green on `main` is the baseline — any branch failure IS a branch problem; never claim "pre-existing".
- No legacy fallback — delete old code when replacing.

## Debug & Inspection Make Targets
- State: `make ps`, `make ps-all`.
- Logs: `make logs`, `make logs-<service>` (e.g., `make logs-api`, `make logs-postgres`, `make logs-obscura`).
- Database: `make db-query QUERY="SELECT ..."`, `make db-status`.
- Object storage: `make s3-status`, `make s3-ls PREFIX=raw/`.
- Shell/Exec: `make sh-api`, `make sh-ui`, `make exec-api CMD="..."`.
- Dev: `make dev`, `make down`, `make openapi-json`.
