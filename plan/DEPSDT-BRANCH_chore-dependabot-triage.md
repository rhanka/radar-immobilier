# Fix: Dependabot alerts fixable inside the current major

## Objective
- [x] Close every open Dependabot alert that has a patched version inside the installed major, without any major upgrade.
- [x] Classify the remaining alerts as `major required` with the blocking range that forces the major.

## Scope / Guardrails
- [x] Base: `origin/main`; worktree `tmp/dependabot-triage`, branch `chore/dependabot-triage`.
- [x] Same-major only: direct bumps to the first patched version, `overrides` entries for transitive ones. No major bump, no `npm audit fix`, no `npm dedupe`.
- [x] No alert dismissed, no `.github/**`, Makefile, compose, rules or agent entry-point change.
- [x] No UI or API source change; the diff is manifests plus locks.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths**:
  - `package.json`, `package-lock.json`
  - `docs/architecture/focus/package.json`, `docs/architecture/focus/package-lock.json`
  - `tools/bench-v11/sandbox/package.json`, `tools/bench-v11/sandbox/package-lock.json`
  - `plan/DEPSDT-BRANCH_chore-dependabot-triage.md`
- **Forbidden Paths**: `Makefile`, `docker-compose*.yml`, `rules/**`, `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.github/**`, other branch plans, every other manifest.
- **Conditional Paths**: none.

## Feedback Loop
- [x] attention: the root, Focus and bench-sandbox locks are stable under `npm install --package-lock-only` before any edit (no diff), so every lock diff below is caused by this branch.
- [x] attention: `fast-xml-parser` is pinned exactly `5.7.3` by `@aws-sdk/xml-builder@3.972.25`; the override to `5.12.1` departs from that exact pin inside major 5. Only `@aws-sdk/xml-builder` consumes it, and that package builds XML instead of parsing it, so neither advisory's parser path is reachable.
- [x] attention: alerts 182/196 are closed without an out-of-range override — `@typescript-eslint/typescript-estree@8.73.0` moved to `minimatch@^11.0.1`, so bumping the direct dev dependency `typescript-eslint` from 8.59.4 to 8.75.0 lets minimatch resolve to 11.0.12 as the maintainers intend.
- [x] attention: `pdfjs-dist` is pinned exactly `6.1.200` by `officeparser@7.8.0` in the bench sandbox; the override to `6.2.108` stays inside major 6.
- [x] deferred (out of scope, major required): glob 209/199, minimatch 201/191, zod 189, csv-parse 188, `@ai-sdk/provider-utils` 187, `@opentelemetry/core` 185, uuid 183 — each fix lives in the next major of the installed version.

## Orchestration Mode (AI-selected)
- [x] Mono-branch: one commit per independent lockfile, three commits, one verification cycle.
- Rationale: the three manifests belong to three separate npm projects with no shared resolution.

## UAT Management (in orchestration context)
- [x] No UI or API source change; automated gates qualify the lock changes.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline**
  - [x] Inventory the 17 open alerts, their manifest, scope, range and first patched version.
  - [x] Map each flagged package to its installed version and parent chain in the three locks.
  - [x] Prove the three locks are stable under a no-op relock.
- [x] **Lot 1 — Root lock**
  - [x] Add override `fast-xml-parser` `5.12.1` (alerts 198, 192).
  - [x] Bump `typescript-eslint` to `^8.75.0` so minimatch resolves to 11.0.12 (alerts 196, 182).
  - [x] Regenerate `package-lock.json` with `--package-lock-only`.
- [x] **Lot 2 — Focus lock**
  - [x] Bump `dompurify` 3.4.17 to 3.5.1 (alerts 207, 203).
  - [x] Regenerate `docs/architecture/focus/package-lock.json`.
- [x] **Lot 3 — Bench sandbox lock**
  - [x] Add overrides `@babel/core` `7.29.6` (alert 184) and `officeparser`→`pdfjs-dist` `6.2.108` (alert 186).
  - [x] Regenerate `tools/bench-v11/sandbox/package-lock.json`.
- [x] **Lot 4 — Qualification**
  - [x] `npm ci --no-audit --no-fund` on the root lock.
  - [x] `npm run -s -w api typecheck`.
  - [x] API unit tests and UI unit tests through vitest, `--pool=forks --maxWorkers=2`.
  - [x] Build of the workspaces whose resolved dependencies moved.
  - [x] ESLint run, since `typescript-eslint` moved 8.59.4 → 8.75.0.
  - [x] Delete every `node_modules` installed for the checks.
- [ ] **Merge & close**: owner-controlled; PR opened as draft, not merged.
