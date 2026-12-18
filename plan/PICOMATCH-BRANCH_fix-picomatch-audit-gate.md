# Feature: Retire the withdrawn picomatch advisory

## Objective
Remove the eight expired exceptions for GHSA-fc5q-39xc-vjpf and verify the audit gate.

## Scope / Guardrails
- Keep dependencies, scanner logic and expiry enforcement unchanged.
- Use local Make targets with `ENV=fix-picomatch-audit` last.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths**
  - `.security/vulnerability-register.yaml`
  - `.security/findings/2026-11-17-picomatch-redos.md`
  - `tools/security/audit-hardening.test.mjs`
  - `plan/PICOMATCH-BRANCH_fix-picomatch-audit-gate.md`
- **Forbidden Paths**
  - `Makefile`, `docker-compose*.yml`, `rules/**`, `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, other branch plans
- **Conditional Paths** — None.
- **Exception process** — Record rationale, impact and rollback before expanding scope.

## Feedback Loop
- [x] The owner requested direct Node tests without Docker. CI Quality gates remains authoritative.

## Orchestration Mode (AI-selected)
- [x] Single branch with two commits to keep each change under 150 lines.

## UAT Management (in orchestration context)
- [x] No UI changes or services required.

## Plan / Todo (lot-based)
- [x] Confirm the isolated worktree and baseline audit tests.
- [x] Remove the Vite, Vitest, svelte-check and typescript-estree exceptions.
- [x] Remove the picomatch, fdir and two tinyglobby exceptions and record the withdrawal.
- [x] Verify a clean audit after expiry and run all four security test files.
