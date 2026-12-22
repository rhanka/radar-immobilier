#!/usr/bin/env bash
# Container-backed and hermetic tests of keyring-list-accounts and
# keyring-extract-account (refresh-018.mk). Never reads any real keyring or
# touches any cluster; builds throwaway-key fixtures in an isolated temp dir.
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd -P)"
MK="$HERE/refresh-018.mk"
ROOT="$(cd "$HERE/../../.." && pwd -P)"
PASS=0 SKIP=0 FAIL=0
ok() { PASS=$((PASS + 1)); echo "ok: $1"; }
skip() { SKIP=$((SKIP + 1)); echo "skip: $1"; }
bad() { FAIL=$((FAIL + 1)); echo "FAIL: $1" >&2; }

# Pick a temp root outside the repo that is visible to the active Docker
# context (on kiri, /dev/shm is shared with containers; fall back to TMPDIR).
if [ -d /dev/shm ] && [ -w /dev/shm ]; then
  T="$(mktemp -d -p /dev/shm radar-keyring-extract.XXXXXX)"
else
  T="$(mktemp -d)"
fi
chmod 700 "$T"
trap 'rm -rf "$T"' EXIT

# Choose the container image without forcing --context or DOCKER_HOST.
if [ -n "${TEST_KEYRING_IMAGE:-}" ]; then
  SELFTEST_IMG="$TEST_KEYRING_IMAGE"
elif docker image inspect ghcr.io/rhanka/radar-api-jobs:latest >/dev/null 2>&1; then
  SELFTEST_IMG="ghcr.io/rhanka/radar-api-jobs:latest"
else
  SELFTEST_IMG="node:24-bookworm-slim"
fi

# --- 1. Containerized Node selftest (throwaway keys, account-import compat) --
mkdir -m 700 "$T/work"
if docker run --rm --init --network none --entrypoint node --user "$(id -u):$(id -g)" \
  -e TEST_WORK_DIR=/work \
  -v "$HERE:/overlay:ro" \
  -v "$T/work:/work:rw" \
  "$SELFTEST_IMG" --test /overlay/keyring-extract.selftest.mjs >"$T/selftest.out" 2>&1; then
  ok "container selftest passed ($SELFTEST_IMG)"
else
  bad "container selftest failed ($SELFTEST_IMG): $(cat "$T/selftest.out")"
fi

# --- 2. Make target input guards and dry-run contract ------------------------
mkdir -m 700 "$T/guard-src" "$T/out-parent"
printf 'throwaway-guard-fixture\n' >"$T/guard-src/.key"
chmod 600 "$T/guard-src/.key"

run_list() { make --no-print-directory -f "$MK" keyring-list-accounts "$@" 2>&1; }
run_ext() { make --no-print-directory -f "$MK" keyring-extract-account "$@" 2>&1; }

out="$(run_list KEYRING_SOURCE_DIR="$T/guard-src")"; [ $? -ne 0 ] && grep -Fq "LOCAL_IMAGE is required" <<<"$out" \
  && ok "list refuses without LOCAL_IMAGE" || bad "list refuses without LOCAL_IMAGE"

out="$(run_list LOCAL_IMAGE=fixture KEYRING_SOURCE_DIR="$T/absent")"; [ $? -ne 0 ] && grep -Fq "KEYRING_SOURCE_DIR with .key is required" <<<"$out" \
  && ok "list refuses missing KEYRING_SOURCE_DIR/.key" || bad "list refuses missing KEYRING_SOURCE_DIR/.key"

out="$(run_ext LOCAL_IMAGE=fixture KEYRING_SOURCE_DIR="$T/guard-src" EXTRACT_TRANSPORT=anthropic EXTRACT_OUT="$T/out-parent/x")"
[ $? -ne 0 ] && grep -Fq "EXTRACT_TRANSPORT must be codex, cloud-code or muse" <<<"$out" \
  && ok "extract refuses unsupported transport" || bad "extract refuses unsupported transport"

for bad_id in "bad/id" "bad id" "bad;id"; do
  out="$(run_ext LOCAL_IMAGE=fixture KEYRING_SOURCE_DIR="$T/guard-src" EXTRACT_TRANSPORT=cloud-code EXTRACT_ACCOUNT_ID="$bad_id" EXTRACT_OUT="$T/out-parent/x")"
  [ $? -ne 0 ] && grep -Fq "EXTRACT_ACCOUNT_ID must match" <<<"$out" \
    && ok "extract refuses invalid EXTRACT_ACCOUNT_ID ($bad_id)" || bad "extract accepted invalid EXTRACT_ACCOUNT_ID ($bad_id: $out)"
done

out="$(run_ext LOCAL_IMAGE=fixture KEYRING_SOURCE_DIR="$T/guard-src" EXTRACT_TRANSPORT=cloud-code)"
[ $? -ne 0 ] && grep -Fq "EXTRACT_OUT is required" <<<"$out" \
  && ok "extract refuses missing EXTRACT_OUT" || bad "extract refuses missing EXTRACT_OUT"

inside="$ROOT/keyring-extract-guard-test"
out="$(run_ext LOCAL_IMAGE=fixture KEYRING_SOURCE_DIR="$T/guard-src" EXTRACT_TRANSPORT=cloud-code EXTRACT_OUT="$inside")"
[ $? -ne 0 ] && grep -Fq "outside the repository" <<<"$out" && [ ! -e "$inside" ] \
  && ok "extract refuses EXTRACT_OUT inside repo" || bad "extract refuses EXTRACT_OUT inside repo"

wt="$T/foreign-git"; mkdir -m 700 "$wt"; git -C "$wt" init -q
out="$(run_ext LOCAL_IMAGE=fixture KEYRING_SOURCE_DIR="$T/guard-src" EXTRACT_TRANSPORT=cloud-code EXTRACT_OUT="$wt/out")"
[ $? -ne 0 ] && grep -Fq "git work tree" <<<"$out" && [ ! -e "$wt/out" ] \
  && ok "extract refuses EXTRACT_OUT inside any git work tree" || bad "extract refuses EXTRACT_OUT inside any git work tree"

open_p="$T/open-parent"; mkdir -p "$open_p"; chmod 755 "$open_p"
out="$(run_ext LOCAL_IMAGE=fixture KEYRING_SOURCE_DIR="$T/guard-src" EXTRACT_TRANSPORT=cloud-code EXTRACT_OUT="$open_p/out")"
[ $? -ne 0 ] && grep -Fq "mode 0700" <<<"$out" && [ ! -e "$open_p/out" ] \
  && ok "extract refuses non-0700 parent directory" || bad "extract refuses non-0700 parent directory"

existing="$T/out-parent/already"; mkdir -m 700 "$existing"
out="$(run_ext LOCAL_IMAGE=fixture KEYRING_SOURCE_DIR="$T/guard-src" EXTRACT_TRANSPORT=cloud-code EXTRACT_OUT="$existing")"
[ $? -ne 0 ] && grep -Fq "must not exist yet" <<<"$out" \
  && ok "extract refuses existing EXTRACT_OUT directory" || bad "extract refuses existing EXTRACT_OUT directory"

ln -s "$T/out-parent/target-never" "$T/out-parent/link-out"
out="$(run_ext LOCAL_IMAGE=fixture KEYRING_SOURCE_DIR="$T/guard-src" EXTRACT_TRANSPORT=cloud-code EXTRACT_OUT="$T/out-parent/link-out")"
[ $? -ne 0 ] && grep -Fq "must not exist yet" <<<"$out" && [ ! -e "$T/out-parent/target-never" ] \
  && ok "extract refuses symlink EXTRACT_OUT" || bad "extract refuses symlink EXTRACT_OUT"

joined() { printf '%s' "$1" | tr '\n' ' '; }
dry_list="$(make --no-print-directory -n -f "$MK" keyring-list-accounts LOCAL_IMAGE=fixture KEYRING_SOURCE_DIR="$T/guard-src" 2>&1)"
dry_ext="$(make --no-print-directory -n -f "$MK" keyring-extract-account LOCAL_IMAGE=fixture KEYRING_SOURCE_DIR="$T/guard-src" EXTRACT_TRANSPORT=cloud-code EXTRACT_ACCOUNT_ID="user@example.com:acc_1-2" EXTRACT_OUT="$T/out-parent/new-out" 2>&1)"
for needle in "--init" "--network none" "--entrypoint node" "--user" ":/source:ro"; do
  grep -Fq -- "$needle" <<<"$dry_list" && ok "list dry-run renders: $needle" || bad "list dry-run missing: $needle"
  grep -Fq -- "$needle" <<<"$dry_ext" && ok "extract dry-run renders: $needle" || bad "extract dry-run missing: $needle"
done
grep -Fq -- ":/out-parent:rw" <<<"$dry_ext" && ok "extract dry-run mounts output parent rw" || bad "extract dry-run missing rw mount"
for forbidden in "--context" "--user 0:0"; do
  grep -Fq -- "$forbidden" <<<"$dry_list" && bad "list dry-run must not contain $forbidden" || ok "list dry-run omits $forbidden"
  grep -Fq -- "$forbidden" <<<"$dry_ext" && bad "extract dry-run must not contain $forbidden" || ok "extract dry-run omits $forbidden"
done
grep -Eq -- "--entrypoint node.* node /workspace" <<<"$(joined "$dry_ext")" \
  && bad "extract dry-run duplicates node arg" || ok "extract dry-run does not duplicate node arg"

# --- 3. Real make-target end-to-end tests when radar-api-jobs image is present
if docker run --rm --init --network none --entrypoint node --user "$(id -u):$(id -g)" \
  "$SELFTEST_IMG" --input-type=module -e 'await import("@sentropic/llm-mesh-refresh/node")' >/dev/null 2>&1; then
  mkdir -m 700 "$T/e2e-src" "$T/e2e-out-parent" "$T/e2e-runtime"
  docker run --rm --init --network none --entrypoint node --user "$(id -u):$(id -g)" \
    -v "$T/e2e-src:/src:rw" -v "$T/e2e-runtime:/rt:rw" "$SELFTEST_IMG" --input-type=module -e '
      import { randomBytes } from "node:crypto";
      import { chmod, writeFile } from "node:fs/promises";
      import { EncryptedFileKeyring } from "@sentropic/llm-mesh-refresh/node";
      async function init(dir) {
        await writeFile(`${dir}/.key`, randomBytes(32), { flag: "wx", mode: 0o600 });
        await chmod(`${dir}/.key`, 0o600);
        return new EncryptedFileKeyring(dir);
      }
      async function put(kr, id, transport, target, tok, status = "active") {
        await kr.setSecret(`sentropic-llm-mesh:${id}:public`, JSON.stringify({
          accountId: id, account: { accountId: id, transportProviderId: transport, targetProviderId: target, ownerScopeRef: "owner-e2e", status },
        }));
        await kr.setSecret(`sentropic-llm-mesh:${id}:envelope`, JSON.stringify({ accountId: id, accessToken: tok, refreshToken: `${tok}-REF` }));
        await kr.setSecret(`sentropic-llm-mesh:${id}:owner`, JSON.stringify({ v: 1, accountId: id, ownerScopeRef: "owner-e2e" }));
      }
      const src = await init("/src");
      await put(src, "cc-a", "cloud-code", "gemini", "E2E-SECRET-CCA", "active");
      await put(src, "cc-b", "cloud-code", "gemini", "E2E-SECRET-CCB", "degraded");
      await put(src, "codex-a", "codex", "openai", "E2E-SECRET-CODEXA", "active");
      await src.setSecret("sentropic-llm-mesh:accounts:index", JSON.stringify(["cc-a", "cc-b", "codex-a"]));
      const rt = await init("/rt");
      await put(rt, "codex-live", "codex", "openai", "E2E-SECRET-RT-CODEX", "active");
      await rt.setSecret("sentropic-llm-mesh:accounts:index", JSON.stringify(["codex-live"]));
    ' || bad "failed to seed e2e fixture keyrings"

  list_out="$(run_list LOCAL_IMAGE="$SELFTEST_IMG" KEYRING_SOURCE_DIR="$T/e2e-src")"
  if [ $? -eq 0 ] && grep -Fq '"id": "cc-a"' <<<"$list_out" && grep -Fq '"id": "cc-b"' <<<"$list_out" \
    && grep -Fq '"id": "codex-a"' <<<"$list_out" && ! grep -Fq "E2E-SECRET-" <<<"$list_out"; then
    ok "e2e keyring-list-accounts lists all accounts without secrets"
  else bad "e2e keyring-list-accounts failed ($list_out)"; fi

  ambig_out="$(run_ext LOCAL_IMAGE="$SELFTEST_IMG" KEYRING_SOURCE_DIR="$T/e2e-src" EXTRACT_TRANSPORT=cloud-code EXTRACT_OUT="$T/e2e-out-parent/ambig")"
  if [ $? -ne 0 ] && grep -Fq '"id": "cc-a"' <<<"$ambig_out" && grep -Fq '"id": "cc-b"' <<<"$ambig_out" \
    && ! grep -Fq "E2E-SECRET-" <<<"$ambig_out" && [ ! -e "$T/e2e-out-parent/ambig" ]; then
    ok "e2e extract without id fails on 2 accounts, lists ids, leaks no secrets"
  else bad "e2e ambiguous extract failed ($ambig_out)"; fi

  ext_dir="$T/e2e-out-parent/extracted"
  ext_out="$(run_ext LOCAL_IMAGE="$SELFTEST_IMG" KEYRING_SOURCE_DIR="$T/e2e-src" EXTRACT_TRANSPORT=cloud-code EXTRACT_ACCOUNT_ID=cc-b EXTRACT_OUT="$ext_dir")"
  if [ $? -eq 0 ] && [ "$(stat -c %a "$ext_dir")" = 700 ] && [ "$(stat -c %a "$ext_dir/.key")" = 600 ] \
    && ! cmp -s "$T/e2e-src/.key" "$ext_dir/.key" && ! grep -Fq "E2E-SECRET-" <<<"$ext_out"; then
    ok "e2e keyring-extract-account writes 0700/0600 keyring with fresh random .key and no secret leak"
  else bad "e2e keyring-extract-account failed ($ext_out)"; fi

  dup_out="$(run_ext LOCAL_IMAGE="$SELFTEST_IMG" KEYRING_SOURCE_DIR="$T/e2e-src" EXTRACT_TRANSPORT=cloud-code EXTRACT_ACCOUNT_ID=cc-b EXTRACT_OUT="$ext_dir")"
  [ $? -ne 0 ] && grep -Fq "must not exist yet" <<<"$dup_out" \
    && ok "e2e keyring-extract-account refuses existing EXTRACT_OUT" || bad "e2e refused existing EXTRACT_OUT"

  imp_out="$(docker run --rm --init --network none --entrypoint node --user "$(id -u):$(id -g)" \
    -e REFRESH_OWNER_SCOPE_REF=owner-e2e \
    -v "$HERE/keyring-import/account-import.mjs:/workspace/account-import.mjs:ro" \
    -v "$T/e2e-runtime:/runtime:rw" \
    -v "$ext_dir:/import:ro" \
    "$SELFTEST_IMG" /workspace/account-import.mjs cloud-code /runtime /import 2>&1)"
  if [ $? -eq 0 ] && grep -Fq '"status":"imported"' <<<"$imp_out" && ! grep -Fq "E2E-SECRET-" <<<"$imp_out"; then
    ok "e2e account-import.mjs CLI accepts extracted fresh-key keyring into distinct-key runtime"
  else bad "e2e account-import.mjs CLI rejected extracted keyring ($imp_out)"; fi

  if docker run --rm --init --network none --entrypoint node --user "$(id -u):$(id -g)" \
    -v "$T/e2e-runtime:/rt:ro" "$SELFTEST_IMG" --input-type=module -e '
      import assert from "node:assert/strict";
      import { EncryptedFileKeyring } from "@sentropic/llm-mesh-refresh/node";
      const rt = new EncryptedFileKeyring("/rt");
      assert.deepEqual(JSON.parse(await rt.getSecret("sentropic-llm-mesh:accounts:index")), ["codex-live", "cc-b"]);
      assert.match(await rt.getSecret("sentropic-llm-mesh:cc-b:envelope"), /E2E-SECRET-CCB/);
      assert.match(await rt.getSecret("sentropic-llm-mesh:codex-live:envelope"), /E2E-SECRET-RT-CODEX/);
      assert.equal(await rt.getSecret("sentropic-llm-mesh:cc-a:public"), null);
      assert.equal(await rt.getSecret("sentropic-llm-mesh:codex-a:public"), null);
    '; then
    ok "e2e runtime keyring decrypts imported cc-b + preserved codex-live with its own master key"
  else bad "e2e runtime keyring post-import verification failed"; fi
else
  skip "real-library e2e make-target tests ($SELFTEST_IMG does not bundle @sentropic/llm-mesh-refresh/node; set TEST_KEYRING_IMAGE=ghcr.io/rhanka/radar-api-jobs:<tag-or-digest> to run)"
fi

echo "keyring-extract.test.sh: $PASS passed, $SKIP skipped, $FAIL failed"
[ "$FAIL" -eq 0 ]
