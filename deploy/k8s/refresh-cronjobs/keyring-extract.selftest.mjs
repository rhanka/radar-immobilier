/* global Buffer, URL, console, process */

// Container-safe selftest of keyring-extract.mjs with throwaway random keys.
// Uses the real EncryptedFileKeyring from @sentropic/llm-mesh-refresh/node when
// run inside radar-api-jobs, or a byte-compatible AES-256-GCM fixture keyring
// when run inside stock node:24-bookworm-slim (CI).

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  ACCOUNT_INDEX_KEY,
  extractAccountToDirectory,
  listAccounts,
} from "./keyring-extract.mjs";
import { importAccount } from "./keyring-import/account-import.mjs";

const OWNER = "owner-scope-fixture";
const SECRETS = [
  "SYNTHETIC-TOKEN-CC1-SECRET",
  "SYNTHETIC-REFRESH-CC1-SECRET",
  "SYNTHETIC-TOKEN-CC2-SECRET",
  "SYNTHETIC-REFRESH-CC2-SECRET",
  "SYNTHETIC-TOKEN-CODEX1-SECRET",
];

class FixtureEncryptedFileKeyring {
  constructor(directory) {
    this.directory = directory;
  }
  secretPath(key) {
    return join(this.directory, `${createHash("sha256").update(key).digest("hex")}.json`);
  }
  async readKey(create) {
    const keyPath = join(this.directory, ".key");
    if (!create) {
      const ds = await stat(this.directory);
      if ((ds.mode & 0o777) !== 0o700) throw new Error("insecure directory mode");
      const ks = await stat(keyPath);
      if ((ks.mode & 0o777) !== 0o600) throw new Error("insecure key mode");
      const key = await readFile(keyPath);
      if (key.length !== 32) throw new Error("corrupt key");
      return key;
    }
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await chmod(this.directory, 0o700);
    try {
      const key = await readFile(keyPath);
      if (key.length !== 32) throw new Error("corrupt key");
      return key;
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
    const fresh = randomBytes(32);
    await writeFile(keyPath, fresh, { flag: "wx", mode: 0o600 });
    await chmod(keyPath, 0o600);
    return fresh;
  }
  async getSecret(key) {
    let raw;
    try {
      raw = await readFile(this.secretPath(key), "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") return null;
      throw err;
    }
    const masterKey = await this.readKey(false);
    const rec = JSON.parse(raw);
    const decipher = createDecipheriv("aes-256-gcm", masterKey, Buffer.from(rec.iv, "base64"));
    decipher.setAAD(Buffer.from(key, "utf8"));
    decipher.setAuthTag(Buffer.from(rec.tag, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(rec.data, "base64")), decipher.final()]).toString("utf8");
  }
  async setSecret(key, value) {
    const masterKey = await this.readKey(true);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", masterKey, iv);
    cipher.setAAD(Buffer.from(key, "utf8"));
    const data = Buffer.concat([cipher.update(Buffer.from(value, "utf8")), cipher.final()]);
    const rec = { v: 1, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") };
    const dest = this.secretPath(key);
    await writeFile(dest, JSON.stringify(rec), { mode: 0o600 });
    await chmod(dest, 0o600);
  }
  async deleteSecret(key) {
    await rm(this.secretPath(key), { force: true });
  }
}

let KeyringClass = FixtureEncryptedFileKeyring;
let keyringImpl = "fixture";
try {
  const mod = await import("@sentropic/llm-mesh-refresh/node");
  if (mod?.EncryptedFileKeyring) {
    KeyringClass = mod.EncryptedFileKeyring;
    keyringImpl = "llm-mesh-refresh";
  }
} catch {
  // Stock node:24 image without @sentropic/llm-mesh-refresh installed.
}

async function withTempDir(fn) {
  const base = process.env.TEST_WORK_DIR || tmpdir();
  const dir = await mkdtemp(join(base, "keyring-extract-test-"));
  await chmod(dir, 0o700);
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function seedAccount(keyring, { id, transport, targetProvider, owner = OWNER, status = "active", accessToken, refreshToken }) {
  await keyring.setSecret(
    `sentropic-llm-mesh:${id}:public`,
    JSON.stringify({
      accountId: id,
      account: { accountId: id, transportProviderId: transport, targetProviderId: targetProvider, ownerScopeRef: owner, status },
    }),
  );
  await keyring.setSecret(
    `sentropic-llm-mesh:${id}:envelope`,
    JSON.stringify({ accountId: id, accessToken, refreshToken }),
  );
  if (owner) {
    await keyring.setSecret(
      `sentropic-llm-mesh:${id}:owner`,
      JSON.stringify({ v: 1, accountId: id, ownerScopeRef: owner }),
    );
  }
}

async function createMultiAccountSource(baseDir) {
  const srcDir = join(baseDir, "source");
  await mkdir(srcDir, { mode: 0o700 });
  await chmod(srcDir, 0o700);
  const srcKey = randomBytes(32);
  await writeFile(join(srcDir, ".key"), srcKey, { flag: "wx", mode: 0o600 });
  await chmod(join(srcDir, ".key"), 0o600);

  const keyring = new KeyringClass(srcDir);
  await seedAccount(keyring, {
    id: "cc-1", transport: "cloud-code", targetProvider: "gemini", status: "active",
    accessToken: SECRETS[0], refreshToken: SECRETS[1],
  });
  await seedAccount(keyring, {
    id: "cc-2", transport: "cloud-code", targetProvider: "gemini", status: "degraded",
    accessToken: SECRETS[2], refreshToken: SECRETS[3],
  });
  await seedAccount(keyring, {
    id: "codex-1", transport: "codex", targetProvider: "openai", status: "active",
    accessToken: SECRETS[4], refreshToken: "SYNTHETIC-REFRESH-CODEX1",
  });
  await keyring.setSecret(ACCOUNT_INDEX_KEY, JSON.stringify(["cc-1", "cc-2", "codex-1"]));
  return { srcDir, srcKey };
}

function assertNoSecrets(text, keys = []) {
  for (const secret of SECRETS) {
    assert.equal(text.includes(secret), false, `secret leaked: ${secret}`);
  }
  assert.equal(text.includes("SYNTHETIC-REFRESH-CODEX1"), false, "codex refresh leaked");
  for (const keyBuf of keys) {
    assert.equal(text.includes(keyBuf.toString("hex")), false, "master key hex leaked");
    assert.equal(text.includes(keyBuf.toString("base64")), false, "master key base64 leaked");
  }
}

test(`listAccounts returns metadata only without secrets (${keyringImpl})`, async () => {
  await withTempDir(async (dir) => {
    const { srcDir, srcKey } = await createMultiAccountSource(dir);
    const accounts = await listAccounts(new KeyringClass(srcDir));
    assert.deepEqual(accounts, [
      { id: "cc-1", transport: "cloud-code", targetProvider: "gemini", ownerScopeRef: OWNER, status: "active" },
      { id: "cc-2", transport: "cloud-code", targetProvider: "gemini", ownerScopeRef: OWNER, status: "degraded" },
      { id: "codex-1", transport: "codex", targetProvider: "openai", ownerScopeRef: OWNER, status: "active" },
    ]);
    assertNoSecrets(JSON.stringify(accounts), [srcKey]);
  });
});

test(`extract with id writes a fresh-key 0700/0600 keyring accepted by account-import.mjs (${keyringImpl})`, async () => {
  await withTempDir(async (dir) => {
    const { srcDir, srcKey } = await createMultiAccountSource(dir);
    const outDir = join(dir, "extracted");

    const result = await extractAccountToDirectory({
      sourceDir: srcDir, outDir, transport: "cloud-code", accountId: "cc-2", KeyringClass,
    });
    assert.deepEqual(result, {
      status: "extracted",
      account: { id: "cc-2", transport: "cloud-code", targetProvider: "gemini", ownerScopeRef: OWNER, status: "degraded" },
    });

    const outStat = await stat(outDir);
    assert.equal(outStat.mode & 0o777, 0o700);
    const entries = await readdir(outDir);
    assert.ok(entries.includes(".key"));
    for (const entry of entries) {
      const es = await stat(join(outDir, entry));
      assert.equal(es.mode & 0o777, 0o600, `${entry} must be 0600`);
    }

    const outKey = await readFile(join(outDir, ".key"));
    assert.equal(outKey.length, 32);
    assert.equal(outKey.equals(srcKey), false, "extracted keyring must use a fresh random master key");
    assertNoSecrets(JSON.stringify(result), [srcKey, outKey]);

    const extracted = new KeyringClass(outDir);
    assert.deepEqual(JSON.parse(await extracted.getSecret(ACCOUNT_INDEX_KEY)), ["cc-2"]);
    assert.equal(await extracted.getSecret("sentropic-llm-mesh:cc-1:public"), null);
    assert.equal(await extracted.getSecret("sentropic-llm-mesh:cc-1:envelope"), null);
    assert.equal(await extracted.getSecret("sentropic-llm-mesh:codex-1:public"), null);
    assert.match(await extracted.getSecret("sentropic-llm-mesh:cc-2:envelope"), /SYNTHETIC-TOKEN-CC2-SECRET/);

    // Verify account-import.mjs accepts the extracted keyring into a runtime keyring with a THIRD key.
    const runtimeDir = join(dir, "runtime");
    await mkdir(runtimeDir, { mode: 0o700 });
    await chmod(runtimeDir, 0o700);
    await writeFile(join(runtimeDir, ".key"), randomBytes(32), { flag: "wx", mode: 0o600 });
    await chmod(join(runtimeDir, ".key"), 0o600);
    const runtime = new KeyringClass(runtimeDir);
    await seedAccount(runtime, {
      id: "codex-live", transport: "codex", targetProvider: "openai", status: "active",
      accessToken: "RUNTIME-CODEX-LIVE", refreshToken: "RUNTIME-CODEX-REFRESH",
    });
    await runtime.setSecret(ACCOUNT_INDEX_KEY, JSON.stringify(["codex-live"]));

    const imported = await importAccount({
      transport: "cloud-code", source: extracted, runtime, ownerScopeRef: OWNER,
    });
    assert.equal(imported.status, "imported");
    assert.equal(imported.transport, "cloud-code");
    assert.equal(imported.accounts, 2);
    assert.deepEqual(JSON.parse(await runtime.getSecret(ACCOUNT_INDEX_KEY)), ["codex-live", "cc-2"]);
    assert.match(await runtime.getSecret("sentropic-llm-mesh:cc-2:envelope"), /SYNTHETIC-TOKEN-CC2-SECRET/);
    assert.match(await runtime.getSecret("sentropic-llm-mesh:codex-live:envelope"), /RUNTIME-CODEX-LIVE/);
    assertNoSecrets(JSON.stringify(imported), [srcKey, outKey]);
  });
});

test(`extract without id succeeds when unique and fails listing ids when ambiguous (${keyringImpl})`, async () => {
  await withTempDir(async (dir) => {
    const { srcDir, srcKey } = await createMultiAccountSource(dir);

    // Unique codex account succeeds without an explicit id.
    const codexOut = join(dir, "codex-out");
    const codexRes = await extractAccountToDirectory({
      sourceDir: srcDir, outDir: codexOut, transport: "codex", KeyringClass,
    });
    assert.equal(codexRes.account.id, "codex-1");
    assertNoSecrets(JSON.stringify(codexRes), [srcKey]);

    // Two cloud-code accounts without id must fail, list candidate metadata only, and not create outDir.
    const ambigOut = join(dir, "ambig-out");
    let caught;
    try {
      await extractAccountToDirectory({ sourceDir: srcDir, outDir: ambigOut, transport: "cloud-code", KeyringClass });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, "expected error for multiple cloud-code accounts");
    assert.match(caught.message, /multiple cloud-code accounts/);
    assert.match(caught.message, /cc-1/);
    assert.match(caught.message, /cc-2/);
    assert.deepEqual(caught.candidates, [
      { id: "cc-1", transport: "cloud-code", targetProvider: "gemini", ownerScopeRef: OWNER, status: "active" },
      { id: "cc-2", transport: "cloud-code", targetProvider: "gemini", ownerScopeRef: OWNER, status: "degraded" },
    ]);
    assertNoSecrets(caught.message, [srcKey]);
    await assert.rejects(lstat(ambigOut), { code: "ENOENT" });
  });
});

test(`refuses existing output dir, file, or symlink without touching it (${keyringImpl})`, async () => {
  await withTempDir(async (dir) => {
    const { srcDir } = await createMultiAccountSource(dir);

    const existingDir = join(dir, "exists-dir");
    await mkdir(existingDir, { mode: 0o700 });
    await assert.rejects(
      extractAccountToDirectory({ sourceDir: srcDir, outDir: existingDir, transport: "codex", KeyringClass }),
      /already exists/,
    );
    assert.deepEqual(await readdir(existingDir), []);

    const existingFile = join(dir, "exists-file");
    await writeFile(existingFile, "keep-me", { mode: 0o600 });
    await assert.rejects(
      extractAccountToDirectory({ sourceDir: srcDir, outDir: existingFile, transport: "codex", KeyringClass }),
      /already exists/,
    );
    assert.equal(await readFile(existingFile, "utf8"), "keep-me");

    const danglingLink = join(dir, "dangling-link");
    const target = join(dir, "should-not-exist");
    await symlink(target, danglingLink);
    await assert.rejects(
      extractAccountToDirectory({ sourceDir: srcDir, outDir: danglingLink, transport: "codex", KeyringClass }),
      /already exists/,
    );
    await assert.rejects(lstat(target), { code: "ENOENT" });
    console.log(`keyring-extract selftest (${keyringImpl}): ok`);
  });
});

test(`removes partial output directory and exits non-zero on SIGTERM (${keyringImpl})`, async () => {
  await withTempDir(async (dir) => {
    const outDir = join(dir, "partial-out");
    const moduleUrl = new URL("./keyring-extract.mjs", import.meta.url).href;
    const script = `
      import { extractAccountToDirectory } from ${JSON.stringify(moduleUrl)};
      class SlowKeyring {
        constructor(d) { this.d = d; }
        async getSecret(k) {
          if (k === "sentropic-llm-mesh:accounts:index") return JSON.stringify(["acc-1"]);
          if (k === "sentropic-llm-mesh:acc-1:public") {
            return JSON.stringify({ accountId: "acc-1", account: { accountId: "acc-1", transportProviderId: "codex", targetProviderId: "openai", ownerScopeRef: "owner-1", status: "active" } });
          }
          if (k === "sentropic-llm-mesh:acc-1:envelope") return JSON.stringify({ accessToken: "SYNTHETIC" });
          return null;
        }
        async setSecret() {
          process.stdout.write("READY\\n");
          await new Promise((resolve) => {
            const timer = globalThis.setTimeout(resolve, 30_000);
            timer.ref();
          });
        }
      }
      await extractAccountToDirectory({
        sourceDir: "/unused",
        outDir: ${JSON.stringify(outDir)},
        transport: "codex",
        KeyringClass: SlowKeyring,
      });
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    await new Promise((resolve, reject) => {
      let stdout = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString("utf8");
        if (stdout.includes("READY")) resolve();
      });
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`child exited before READY (code=${code}, stderr=${stderr})`)));
    });
    assert.ok((await stat(join(outDir, ".key"))).isFile());
    child.kill("SIGTERM");
    const exit = await new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
    assert.equal(exit.code, 143, `expected exit 143 on SIGTERM, got ${JSON.stringify(exit)} (stderr=${stderr})`);
    await assert.rejects(lstat(outDir), { code: "ENOENT" });
  });
});
