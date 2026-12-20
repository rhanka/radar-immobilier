# Fix: pdftotext timeout scaled by document size

## Objective
The prod refresh `radar-refresh-pv` abandoned a 61 MB / 354-page bylaw of
saint-gabriel-de-valcartier after 3 `REFRESH_PDF_EXTRACT` failures: the fixed
30 s pdftotext timeout is too short under the CronJob's 150m CPU limit
(~52 s measured per attempt). Scale the timeout with the document byte size.

## Scope / Guardrails
- Scope limited to `api/src/scripts/refresh-pv.ts` + its unit test.
- Make-only workflow, no direct Docker commands for repo targets.
- Root workspace `~/src/radar-immobilier` is reserved for user dev/UAT (`ENV=dev`).
- Branch development in repository-local worktree `./tmp/pdftotext-timeout`.
- Automated tests on `ENV=test-*`, never `ENV=dev`.
- `ENV=<env>` last argument in every `make` command.
- All new text in English. Discussions with the user in French.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths**:
  - `api/src/scripts/refresh-pv.ts`
  - `api/src/scripts/refresh-pv-pdftotext-timeout.test.ts`
  - `plan/PDFTOTEXT-TIMEOUT-BRANCH_fix-pdftotext-timeout.md` (this file)
- **Forbidden Paths**:
  - `Makefile`
  - `docker-compose*.yml`
  - `rules/**`
  - `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`
  - `plan/NN-BRANCH_*.md` (other branches)
- **Conditional Paths**: none touched.

## Feedback Loop
- attention: prod evidence comes from the owner-provided brief (3 failures,
  ~52 s/attempt); local reproduction measured 12-41 s depending on CPU
  allocation, consistent with the 150m CFS limit + cluster contention.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (single small fix, single test cycle)
- Rationale: one file + one test, no sub-workstreams.

## UAT Management
- No UI surface impacted; no UAT checkpoint.

## Plan / Todo (lot-based)
- [x] **Lot 1 — Diagnosis**
  - [x] Locate the pdftotext invocation, timeout, retry/abandon policy.
  - [x] Identify the failing PDF by sha256 (PROJET_Regl-262-Zonage.pdf).
  - [x] Measure pdftotext timings in a container (poppler 22.12 = prod).
  - [x] Root cause: fixed 30 s timeout < ~52 s needed under 150m CPU limit.
- [x] **Lot 2 — Fix + tests**
  - [x] `pdfToTextTimeoutMs(bytes, bounds)`: floor 30 s up to 5 MB, +1 s/MB,
    ceiling 300 s; env-tunable (REFRESH_PDFTOTEXT_*).
  - [x] Unit tests (5) via `make test-api SCOPE=... ENV=test-pdftotext-timeout`.
  - [x] Typecheck via the test stack's tsc.
- [x] **Lot 3 — Review round 1 (PR #1232, Gemini Helium REQUEST-CHANGES)**
  - [x] B1: clamp the floor branch to `ceilingMs` in `pdfToTextTimeoutMs`
    (defense in depth for an exported pure function) + fail-fast validation
    `floorMs <= ceilingMs` in `main()` + unit test.
  - [x] B2: verified `DEFAULT_REFRESH_DOCUMENT_TIMEOUT_MS = 120_000` bounds
    ONLY the document download (`readBodyWithinCap`,
    `proces-verbaux-generic.ts:629`), never pdftotext or model calls — the
    pdftotext cap applies through its own timer in `runPdftotext`. No cross
    invariant required; actual values documented in the PR body.
  - [x] B3: failure counter is durable in the coverage ledger (3 failures =
    across sweeps, not per sweep); 1 document per city per pass; sweep
    deadline 5 h 15 (`REFRESH_SWEEP_DEADLINE_MS=18900000`), CronJob
    `activeDeadlineSeconds: 19800` (5 h 30), `concurrencyPolicy: Forbid`.
    Worst case 300 s x 1 document x 1 city = 5 min on a 5 h 15 budget: no
    starvation possible, ceiling kept at 300 s.
  - [x] Risks: `positive()` rejects 0/NaN/floats (throws); `runPdftotext`
    SIGKILLs the child on timeout (verified in code).
  - [x] Nits: NaN/negative bytes guarded; boundary tests (floorBytes+1,
    exact ceiling crossing at 275_000_000, floorMs > ceilingMs clamp).
  - [x] Tests 9/9 via `make test-api SCOPE=... ENV=test-pdftotext-timeout`;
    typecheck clean (tsc exit 0 on the api workspace).
