# Production manual operations log — procedure (sealed)

Append-only register of break-glass or out-of-band operator mutations in
production (`radar-immobilier` namespace, production PostgreSQL database, or
production S3 buckets).

Because this repository is public, the log itself is committed **encrypted only**
at `docs/operator/manual-operations-log.md.sealed`. The plaintext path
`docs/operator/manual-operations-log.md` is git-ignored and MUST NEVER be
committed.

## Mandatory entry fields

Every manual production mutation MUST be logged on the same day with:

1. **Who**: operator role / execution session (never personal names or credentials).
2. **When (UTC)**: ISO-8601 UTC timestamp (or window if executed across steps).
3. **What**: target environment, namespace, and exact resources touched.
4. **Command**: normalized command(s) run (with all Secret values, tokens, and URIs redacted).
5. **Diff summary**: non-secret summary of fields added/changed (verified via read-only `kubectl diff` / post-check).
6. **Owner GO (reference)**: Product Owner authorization reference (directive / PR / session sign-off).
7. **Planned CD return**: exact workflow and arming variable restoring automated CD reconciliation (plus status).

See also [docs/runbooks/prod-promotion.md](../runbooks/prod-promotion.md) and
[docs/operator/mcp-signal-write-runbook.md](./mcp-signal-write-runbook.md).

## Key and integrity

- Variable: `OPS_LOG_KEY` (base64, 32 bytes), stored in the repo-root `.env`
  (git-ignored, mode `0600`) — never committed.
- Holder: owner. Rotate on any change of holder (unseal, generate a new key,
  reseal, commit). Keep an offline backup copy of the key outside this machine.
- Format: `REFC1` | IV (12 bytes) | GCM tag (16 bytes) | AES-256-GCM ciphertext,
  handled by `scripts/reference-seal.mjs`.
- Plaintext SHA-256: `b3cd1dcee5e353ee54a3aabfe7377db69c561052326dd806a5afe31814456f5c`

## Append procedure

1. Unseal the current log into a private `0700` directory outside the
   repository (never into `docs/operator/`):

   ```sh
   PRIVATE_DIR="$(mktemp -d)"
   chmod 700 "$PRIVATE_DIR"
   node scripts/reference-seal.mjs unseal \
     docs/operator/manual-operations-log.md.sealed \
     --out "$PRIVATE_DIR" \
     --key-var OPS_LOG_KEY
   ```

   Verify that the printed SHA-256 matches `Plaintext SHA-256` above.

2. Append the new entry to `"$PRIVATE_DIR/manual-operations-log.md"` with all
   7 mandatory fields and zero Secret values, passwords, tokens, or connection
   URIs.

3. Delete the old `.sealed` file (`scripts/reference-seal.mjs` creates outputs
   exclusively with `wx` and refuses to overwrite):

   ```sh
   rm docs/operator/manual-operations-log.md.sealed
   ```

4. Reseal the updated plaintext into `docs/operator/`:

   ```sh
   node scripts/reference-seal.mjs seal \
     "$PRIVATE_DIR/manual-operations-log.md" \
     --out docs/operator \
     --key-var OPS_LOG_KEY
   ```

5. Update the `Plaintext SHA-256:` line in this file with the new digest
   printed by step 4.

6. Delete the temporary private directory containing the plaintext:

   ```sh
   rm -rf "$PRIVATE_DIR"
   ```

7. Commit `docs/operator/manual-operations-log.md.sealed` and the updated
   `docs/operator/manual-operations-log-procedure.md`. Never commit the
   plaintext file (`docs/operator/manual-operations-log.md` is listed in
   `.gitignore`).
