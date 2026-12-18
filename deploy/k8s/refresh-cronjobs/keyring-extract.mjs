/* global console, process */

// Lists accounts or extracts ONE account of a given transport from a read-only
// encrypted llm-mesh keyring into a brand-new 0700 keyring directory encrypted
// with a fresh random 32-byte master `.key`.
//
//   node keyring-extract.mjs list <source-dir>
//   node keyring-extract.mjs extract <source-dir> <out-dir> <transport> [account-id]
//
// <transport> is `codex` (target openai), `cloud-code` (target gemini), or
// `muse` (target muse). Record keys mirror keyring-import/account-import.mjs:
//   - sentropic-llm-mesh:accounts:index
//   - sentropic-llm-mesh:<id>:public
//   - sentropic-llm-mesh:<id>:envelope (required)
//   - sentropic-llm-mesh:<id>:owner (optional)
//
// Never prints tokens, envelopes, keys, or any secret value.

import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const ACCOUNT_INDEX_KEY = "sentropic-llm-mesh:accounts:index";
export const EXTRACT_TRANSPORTS = Object.freeze({
  codex: "openai",
  "cloud-code": "gemini",
  muse: "muse",
});

const recordKey = (accountId, kind) => `sentropic-llm-mesh:${accountId}:${kind}`;

async function readIndex(keyring, label) {
  const index = JSON.parse((await keyring.getSecret(ACCOUNT_INDEX_KEY)) ?? "[]");
  if (!Array.isArray(index)) throw new Error(`${label} account index is invalid`);
  return index.filter((accountId) => typeof accountId === "string");
}

async function readPublic(keyring, accountId) {
  const raw = await keyring.getSecret(recordKey(accountId, "public"));
  return raw ? { raw, parsed: JSON.parse(raw) } : null;
}

function summarizePublic(accountId, parsed) {
  const account = parsed?.account ?? {};
  return {
    id: accountId,
    transport: account.transportProviderId ?? null,
    targetProvider: account.targetProviderId ?? null,
    ownerScopeRef: account.ownerScopeRef ?? null,
    status: account.status ?? parsed?.status ?? null,
  };
}

/**
 * Lists non-secret public metadata for every indexed account in a keyring.
 * @param {{ getSecret(key: string): Promise<string | null | undefined> }} source
 */
export async function listAccounts(source) {
  const accounts = [];
  for (const accountId of await readIndex(source, "source")) {
    const record = await readPublic(source, accountId);
    if (!record) continue;
    accounts.push(summarizePublic(accountId, record.parsed));
  }
  return accounts;
}

async function selectAccountForExtract({ source, transport, accountId }) {
  const expectedTarget = EXTRACT_TRANSPORTS[transport];
  if (!expectedTarget) {
    throw new Error(`unsupported extract transport: ${transport}`);
  }

  const candidates = [];
  for (const id of await readIndex(source, "source")) {
    const record = await readPublic(source, id);
    if (!record) continue;
    if (record.parsed.account?.transportProviderId !== transport) continue;
    candidates.push({ id, raw: record.raw, parsed: record.parsed, summary: summarizePublic(id, record.parsed) });
  }

  const requestedId = typeof accountId === "string" ? accountId.trim() : "";
  let selected;
  if (requestedId) {
    selected = candidates.find((candidate) => candidate.id === requestedId);
    if (!selected) {
      throw new Error(`no ${transport} account found with id ${requestedId}`);
    }
  } else if (candidates.length === 0) {
    throw new Error(`no ${transport} account found in source keyring`);
  } else if (candidates.length > 1) {
    const summaries = candidates.map((candidate) => candidate.summary);
    const err = new Error(
      `multiple ${transport} accounts found (${summaries.length}); specify EXTRACT_ACCOUNT_ID:\n` +
        JSON.stringify(summaries, null, 2),
    );
    err.candidates = summaries;
    throw err;
  } else {
    [selected] = candidates;
  }

  if (selected.parsed.account?.targetProviderId !== expectedTarget) {
    throw new Error(`${transport} account has an unexpected target provider`);
  }
  const envelope = await source.getSecret(recordKey(selected.id, "envelope"));
  if (!envelope) throw new Error(`${transport} account envelope is missing`);
  const owner = await source.getSecret(recordKey(selected.id, "owner"));

  return {
    accountId: selected.id,
    summary: selected.summary,
    publicRecord: selected.raw,
    envelope,
    owner,
  };
}

export async function extractAccount({ source, target, transport, accountId }) {
  const selected = await selectAccountForExtract({ source, transport, accountId });
  await target.setSecret(recordKey(selected.accountId, "envelope"), selected.envelope);
  if (selected.owner) await target.setSecret(recordKey(selected.accountId, "owner"), selected.owner);
  await target.setSecret(recordKey(selected.accountId, "public"), selected.publicRecord);
  await target.setSecret(ACCOUNT_INDEX_KEY, JSON.stringify([selected.accountId]));
  return { status: "extracted", account: selected.summary };
}

export async function extractAccountToDirectory({ sourceDir, outDir, transport, accountId, KeyringClass }) {
  if (!outDir) throw new Error("output directory is required");
  try {
    await lstat(outDir);
    throw new Error(`output directory already exists: ${outDir}`);
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }

  const source = new KeyringClass(sourceDir);
  const selected = await selectAccountForExtract({ source, transport, accountId });

  try {
    await mkdir(outDir, { recursive: false, mode: 0o700 });
  } catch (err) {
    if (err?.code === "EEXIST") {
      throw new Error(`output directory already exists: ${outDir}`);
    }
    throw err;
  }

  let incomplete = true;
  const freshKey = randomBytes(32);
  try {
    await chmod(outDir, 0o700);
    const keyPath = join(outDir, ".key");
    await writeFile(keyPath, freshKey, { flag: "wx", mode: 0o600 });
    await chmod(keyPath, 0o600);

    const target = new KeyringClass(outDir);
    await target.setSecret(recordKey(selected.accountId, "envelope"), selected.envelope);
    if (selected.owner) await target.setSecret(recordKey(selected.accountId, "owner"), selected.owner);
    await target.setSecret(recordKey(selected.accountId, "public"), selected.publicRecord);
    await target.setSecret(ACCOUNT_INDEX_KEY, JSON.stringify([selected.accountId]));

    const outStat = await stat(outDir);
    if ((outStat.mode & 0o777) !== 0o700) {
      throw new Error("output directory permissions are not 0700");
    }
    for (const entry of await readdir(outDir)) {
      await chmod(join(outDir, entry), 0o600);
    }
    incomplete = false;
    return { status: "extracted", account: selected.summary };
  } finally {
    freshKey.fill(0);
    if (incomplete) {
      await rm(outDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const { EncryptedFileKeyring } = await import("@sentropic/llm-mesh-refresh/node");
  try {
    if (args[0] === "list") {
      const sourceDir = args[1];
      if (!sourceDir) throw new Error("usage: keyring-extract.mjs list <source-dir>");
      const accounts = await listAccounts(new EncryptedFileKeyring(sourceDir));
      console.log(JSON.stringify({ accounts }, null, 2));
    } else {
      const extractArgs = args[0] === "extract" ? args.slice(1) : args;
      const [sourceDir, outDir, transport, accountId] = extractArgs;
      if (!sourceDir || !outDir || !transport) {
        throw new Error("usage: keyring-extract.mjs extract <source-dir> <out-dir> <transport> [account-id]");
      }
      const result = await extractAccountToDirectory({
        sourceDir,
        outDir,
        transport,
        accountId,
        KeyringClass: EncryptedFileKeyring,
      });
      console.log(JSON.stringify(result, null, 2));
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
