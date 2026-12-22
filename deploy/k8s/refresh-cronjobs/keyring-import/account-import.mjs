/* global console, process */

// Imports ONE freshly enrolled account of a given transport from an owner
// keyring into the runtime keyring of an already initialized PVC.
//
//   node account-import.mjs <transport> <runtime-dir> <import-dir>
//
// <transport> is `codex` (target openai), `cloud-code` (target gemini) or `muse` (target muse).
// Priority (higher wins; Muse 1 = 100, secondary = 50): an explicit integer is written
// into the account record; otherwise a re-import keeps the priority already stored on
// the runtime for that accountId (a credential update never resets it); a new account
// keeps the priority of its source record. Deletion is never done here; a removal
// tombstone on the runtime refuses the import.
//
// The account is ADDED (upsert by accountId): the same accountId is updated in
// place (re-authorization of one login), every OTHER runtime account of the same
// transport is kept untouched, so several accounts of one transport can coexist
// (e.g. two Muse logins, the second one a fallback of the first). Accounts of
// any OTHER transport are left byte-for-byte untouched: their credentials were
// refreshed on the PVC and are newer than any copy in the owner keyring.

import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

export const ACCOUNT_INDEX_KEY = "sentropic-llm-mesh:accounts:index";
export const IMPORT_TRANSPORTS = Object.freeze({ codex: "openai", "cloud-code": "gemini", muse: "muse" });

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

/**
 * @param {{ priority?: number | null, transport: string, source: KeyringLike, runtime: KeyringLike, ownerScopeRef: string }} input
 * @typedef {{ getSecret(key: string): Promise<string | null | undefined>,
 *   setSecret(key: string, value: string): Promise<void>, deleteSecret(key: string): Promise<void> }} KeyringLike
 */
export async function importAccount({ transport, source, runtime, ownerScopeRef, priority }) {
  const target = IMPORT_TRANSPORTS[transport];
  if (!target) throw new Error(`unsupported import transport: ${transport}`);
  if (!ownerScopeRef) throw new Error("runtime owner scope is required");
  const explicitPriority = priority ?? null;
  if (explicitPriority !== null && !Number.isSafeInteger(explicitPriority)) {
    throw new Error("priority must be a safe integer");
  }

  const imported = [];
  for (const accountId of await readIndex(source, "source")) {
    const record = await readPublic(source, accountId);
    if (record?.parsed.account?.transportProviderId !== transport) continue;
    // An owner keyring may hold accounts of other owner scopes: never import them.
    if (record.parsed.account?.ownerScopeRef !== ownerScopeRef) continue;
    if (record.parsed.account?.targetProviderId !== target) {
      throw new Error(`${transport} account has an unexpected target provider`);
    }
    const envelope = await source.getSecret(recordKey(accountId, "envelope"));
    if (!envelope) throw new Error(`${transport} account envelope is missing`);
    const owner = await source.getSecret(recordKey(accountId, "owner"));
    imported.push({ accountId, publicRecord: record.raw, envelope, owner });
  }
  if (imported.length !== 1) throw new Error(`expected exactly one ${transport} account, found ${imported.length}`);
  const [account] = imported;
  if (await runtime.getSecret(recordKey(account.accountId, "removed"))) {
    throw new Error(`${transport} account was removed from the runtime keyring`);
  }

  const runtimeIndex = await readIndex(runtime, "runtime");
  // Same accountId only: updated in place below. Other accounts are never touched.
  const replaced = runtimeIndex.includes(account.accountId) ? [account.accountId] : [];
  // Other accounts of the same transport and owner scope that stay as they are.
  let kept = 0;
  for (const accountId of runtimeIndex) {
    if (accountId === account.accountId) continue;
    const record = await readPublic(runtime, accountId);
    if (record?.parsed.account?.transportProviderId !== transport) continue;
    if (record.parsed.account?.ownerScopeRef !== ownerScopeRef) continue;
    kept += 1;
  }

  // Explicit priority wins; else keep the runtime's stored priority; else the source's.
  let publicRecord = account.publicRecord;
  const existing = await readPublic(runtime, account.accountId);
  const stored = existing?.parsed.account?.priority;
  const effective = explicitPriority ?? (typeof stored === "number" ? stored : undefined);
  if (effective !== undefined) {
    const parsed = JSON.parse(publicRecord);
    parsed.account = { ...parsed.account, priority: effective };
    publicRecord = JSON.stringify(parsed);
  }

  // Overwrite in place; an interruption leaves the old or the new record, never none.
  await runtime.setSecret(recordKey(account.accountId, "envelope"), account.envelope);
  if (account.owner) await runtime.setSecret(recordKey(account.accountId, "owner"), account.owner);
  await runtime.setSecret(recordKey(account.accountId, "public"), publicRecord);
  const nextIndex = [...new Set([...runtimeIndex, account.accountId])];
  await runtime.setSecret(ACCOUNT_INDEX_KEY, JSON.stringify(nextIndex));

  const pseudonym = (accountId) => `acct-${createHash("sha256").update(accountId).digest("hex").slice(0, 10)}`;
  return { status: "imported", transport, account: pseudonym(account.accountId),
    replaced: replaced.map(pseudonym), priority: effective ?? null, kept, accounts: nextIndex.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [transport, runtimeDirectory, importDirectory] = process.argv.slice(2);
  if (!transport || !runtimeDirectory || !importDirectory) {
    throw new Error("usage: account-import.mjs <transport> <runtime-dir> <import-dir>");
  }
  const { EncryptedFileKeyring } = await import("@sentropic/llm-mesh-refresh/node");
  const result = await importAccount({ transport,
    source: new EncryptedFileKeyring(importDirectory),
    runtime: new EncryptedFileKeyring(runtimeDirectory),
    ownerScopeRef: process.env.REFRESH_OWNER_SCOPE_REF ?? "",
    ...(process.env.IMPORT_PRIORITY?.trim() ? { priority: Number(process.env.IMPORT_PRIORITY) } : {}) });
  console.log(JSON.stringify(result));
}
