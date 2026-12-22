/* global console */

// Hermetic selftest of account-import.mjs: in-memory keyrings, no cluster.
//   node deploy/k8s/refresh-cronjobs/keyring-import/account-import.selftest.mjs

import assert from "node:assert/strict";
import { test } from "node:test";

import { ACCOUNT_INDEX_KEY, importAccount } from "./account-import.mjs";

const OWNER = "owner-scope-test";

function memoryKeyring(entries = {}) {
  const store = new Map(Object.entries(entries));
  return {
    store,
    async getSecret(key) { return store.get(key) ?? null; },
    async setSecret(key, value) { store.set(key, value); },
    async deleteSecret(key) { store.delete(key); },
  };
}

function account(accountId, transportProviderId, targetProviderId, { owner = OWNER, secret = `${accountId}-token`, priority } = {}) {
  return {
    [`sentropic-llm-mesh:${accountId}:public`]: JSON.stringify({ accountId,
      account: { accountId, transportProviderId, targetProviderId, ownerScopeRef: owner,
        ...(priority === undefined ? {} : { priority }) } }),
    [`sentropic-llm-mesh:${accountId}:envelope`]: JSON.stringify({ sealed: secret }),
    [`sentropic-llm-mesh:${accountId}:owner`]: JSON.stringify({ v: 1, accountId, ownerScopeRef: owner }),
  };
}

const index = (...ids) => ({ [ACCOUNT_INDEX_KEY]: JSON.stringify(ids) });

test("a second cloud-code account is added next to the first and refreshed Codex stays untouched", async () => {
  const runtime = memoryKeyring({ ...index("codex-1", "cc-old"),
    ...account("codex-1", "codex", "openai", { secret: "codex-refreshed-on-pvc" }),
    ...account("cc-old", "cloud-code", "gemini", { secret: "cc-old-live" }) });
  const source = memoryKeyring({ ...index("codex-1", "cc-new"),
    ...account("codex-1", "codex", "openai", { secret: "codex-stale-owner-copy" }),
    ...account("cc-new", "cloud-code", "gemini") });
  const codexBefore = runtime.store.get("sentropic-llm-mesh:codex-1:envelope");
  const oldBefore = Object.fromEntries([...runtime.store].filter(([k]) => k.includes(":cc-old:")));

  const result = await importAccount({ transport: "cloud-code", source, runtime, ownerScopeRef: OWNER });

  assert.deepEqual(JSON.parse(runtime.store.get(ACCOUNT_INDEX_KEY)), ["codex-1", "cc-old", "cc-new"]);
  assert.equal(runtime.store.get("sentropic-llm-mesh:codex-1:envelope"), codexBefore);
  assert.equal(runtime.store.get("sentropic-llm-mesh:cc-new:envelope"), source.store.get("sentropic-llm-mesh:cc-new:envelope"));
  assert.ok(runtime.store.has("sentropic-llm-mesh:cc-new:owner"));
  assert.deepEqual(Object.fromEntries([...runtime.store].filter(([k]) => k.includes(":cc-old:"))), oldBefore);
  assert.equal(result.transport, "cloud-code");
  assert.deepEqual(result.replaced, []);
  assert.equal(result.kept, 1);
  assert.equal(result.accounts, 3);
  assert.doesNotMatch(JSON.stringify(result), /cc-new|cc-old|token/);
});

test("re-importing the same account id overwrites it without duplicating the index", async () => {
  const runtime = memoryKeyring({ ...index("cc-1"), ...account("cc-1", "cloud-code", "gemini", { secret: "expired" }) });
  const source = memoryKeyring({ ...index("cc-1"), ...account("cc-1", "cloud-code", "gemini", { secret: "fresh" }) });
  const result = await importAccount({ transport: "cloud-code", source, runtime, ownerScopeRef: OWNER });
  assert.deepEqual(JSON.parse(runtime.store.get(ACCOUNT_INDEX_KEY)), ["cc-1"]);
  assert.match(runtime.store.get("sentropic-llm-mesh:cc-1:envelope"), /fresh/);
  assert.equal(result.replaced.length, 1);
  assert.equal(result.kept, 0);
});

test("re-importing one id updates it in place and keeps a sibling of the same transport", async () => {
  const runtime = memoryKeyring({ ...index("muse-1", "muse-2"),
    ...account("muse-1", "muse", "muse", { secret: "expired" }), ...account("muse-2", "muse", "muse", { secret: "sibling-live" }) });
  const source = memoryKeyring({ ...index("muse-1"), ...account("muse-1", "muse", "muse", { secret: "fresh" }) });
  const siblingBefore = Object.fromEntries([...runtime.store].filter(([k]) => k.includes(":muse-2:")));
  const result = await importAccount({ transport: "muse", source, runtime, ownerScopeRef: OWNER });
  assert.deepEqual(JSON.parse(runtime.store.get(ACCOUNT_INDEX_KEY)), ["muse-1", "muse-2"]);
  assert.match(runtime.store.get("sentropic-llm-mesh:muse-1:envelope"), /fresh/);
  assert.deepEqual(Object.fromEntries([...runtime.store].filter(([k]) => k.includes(":muse-2:"))), siblingBefore);
  assert.equal(result.replaced.length, 1);
  assert.equal(result.kept, 1);
});

test("a second Muse account is added beside the first and other transports stay untouched", async () => {
  const runtime = memoryKeyring({ ...index("muse-1", "codex-1"),
    ...account("muse-1", "muse", "muse", { secret: "muse-1-live" }), ...account("codex-1", "codex", "openai") });
  const source = memoryKeyring({ ...index("muse-2"), ...account("muse-2", "muse", "muse") });
  const before = Object.fromEntries([...runtime.store].filter(([k]) => !k.endsWith(":index")));
  const result = await importAccount({ transport: "muse", source, runtime, ownerScopeRef: OWNER });
  assert.deepEqual(JSON.parse(runtime.store.get(ACCOUNT_INDEX_KEY)), ["muse-1", "codex-1", "muse-2"]);
  for (const [k, v] of Object.entries(before)) assert.equal(runtime.store.get(k), v, k);
  assert.deepEqual(result.replaced, []);
  assert.equal(result.kept, 1);
  assert.equal(result.accounts, 3);
});

test("codex transport keeps its previous behaviour and leaves cloud-code untouched", async () => {
  const runtime = memoryKeyring({ ...index("cc-1"), ...account("cc-1", "cloud-code", "gemini") });
  const source = memoryKeyring({ ...index("codex-1"), ...account("codex-1", "codex", "openai") });
  await importAccount({ transport: "codex", source, runtime, ownerScopeRef: OWNER });
  assert.deepEqual(JSON.parse(runtime.store.get(ACCOUNT_INDEX_KEY)), ["cc-1", "codex-1"]);
  assert.ok(runtime.store.has("sentropic-llm-mesh:cc-1:envelope"));
});

test("an account of another owner scope in the runtime is never replaced nor counted as kept", async () => {
  const runtime = memoryKeyring({ ...index("cc-other"), ...account("cc-other", "cloud-code", "gemini", { owner: "someone-else" }) });
  const source = memoryKeyring({ ...index("cc-new"), ...account("cc-new", "cloud-code", "gemini") });
  const result = await importAccount({ transport: "cloud-code", source, runtime, ownerScopeRef: OWNER });
  assert.equal(result.kept, 0);
  assert.deepEqual(JSON.parse(runtime.store.get(ACCOUNT_INDEX_KEY)), ["cc-other", "cc-new"]);
  assert.ok(runtime.store.has("sentropic-llm-mesh:cc-other:public"));
});

test("refuses unsafe inputs before writing anything", async () => {
  const cases = [
    ["unknown transport", { transport: "anthropic" }, /unsupported import transport/],
    ["missing owner scope", { ownerScopeRef: "" }, /owner scope is required/],
    ["source of another owner only", { source: { ...index("cc-x"), ...account("cc-x", "cloud-code", "gemini", { owner: "other" }) } },
      /found 0/],
    ["wrong target", { source: { ...index("cc-x"), ...account("cc-x", "cloud-code", "openai") } }, /unexpected target/],
    ["no account", { source: index() }, /found 0/],
    ["two accounts", { source: { ...index("a", "b"), ...account("a", "cloud-code", "gemini"), ...account("b", "cloud-code", "gemini") } },
      /found 2/],
  ];
  for (const [label, override, error] of cases) {
    const runtimeEntries = { ...index("cc-old"), ...account("cc-old", "cloud-code", "gemini") };
    const runtime = memoryKeyring(runtimeEntries);
    const source = memoryKeyring(override.source ?? { ...index("cc-new"), ...account("cc-new", "cloud-code", "gemini") });
    await assert.rejects(importAccount({ transport: override.transport ?? "cloud-code", source, runtime,
      ownerScopeRef: override.ownerScopeRef ?? OWNER }), error, label);
    assert.deepEqual(Object.fromEntries(runtime.store), runtimeEntries, `${label}: runtime unchanged`);
  }
});

test("picks the owner's account out of a shared owner keyring holding other owner scopes", async () => {
  const runtime = memoryKeyring({ ...index("cc-old"), ...account("cc-old", "cloud-code", "gemini") });
  const source = memoryKeyring({ ...index("cc-foreign", "cc-new"),
    ...account("cc-foreign", "cloud-code", "gemini", { owner: "another-project" }),
    ...account("cc-new", "cloud-code", "gemini") });
  await importAccount({ transport: "cloud-code", source, runtime, ownerScopeRef: OWNER });
  assert.deepEqual(JSON.parse(runtime.store.get(ACCOUNT_INDEX_KEY)), ["cc-old", "cc-new"]);
  assert.equal(runtime.store.has("sentropic-llm-mesh:cc-foreign:public"), false);
});

test("muse transport adds a Muse account and leaves Codex and Cloud Code untouched", async () => {
  const runtime = memoryKeyring({ ...index("codex-1", "cc-1"),
    ...account("codex-1", "codex", "openai", { secret: "codex-live" }),
    ...account("cc-1", "cloud-code", "gemini", { secret: "cc-live" }) });
  const source = memoryKeyring({ ...index("muse-1"),
    ...account("muse-1", "muse", "muse", { secret: "muse-oauth-token" }) });
  const codexBefore = runtime.store.get("sentropic-llm-mesh:codex-1:envelope");
  const ccBefore = runtime.store.get("sentropic-llm-mesh:cc-1:envelope");

  const result = await importAccount({ transport: "muse", source, runtime, ownerScopeRef: OWNER });

  assert.deepEqual(JSON.parse(runtime.store.get(ACCOUNT_INDEX_KEY)), ["codex-1", "cc-1", "muse-1"]);
  assert.equal(runtime.store.get("sentropic-llm-mesh:codex-1:envelope"), codexBefore);
  assert.equal(runtime.store.get("sentropic-llm-mesh:cc-1:envelope"), ccBefore);
  assert.equal(runtime.store.get("sentropic-llm-mesh:muse-1:envelope"), source.store.get("sentropic-llm-mesh:muse-1:envelope"));
  assert.equal(result.transport, "muse");
  assert.deepEqual(result.replaced, []);
  assert.equal(result.accounts, 3);
  assert.doesNotMatch(JSON.stringify(result), /muse-1|token/);
});

test("refuses an account that carries a removal tombstone in the runtime", async () => {
  const runtime = memoryKeyring({ ...index(), "sentropic-llm-mesh:cc-new:removed": "{}" });
  const source = memoryKeyring({ ...index("cc-new"), ...account("cc-new", "cloud-code", "gemini") });
  await assert.rejects(importAccount({ transport: "cloud-code", source, runtime, ownerScopeRef: OWNER }), /removed/);
  console.log("account-import selftest: ok");
});

const priorityOf = (keyring, id) => JSON.parse(keyring.store.get(`sentropic-llm-mesh:${id}:public`)).account.priority;

test("a credential update keeps the priority stored on the runtime", async () => {
  const runtime = memoryKeyring({ ...index("muse-1", "muse-2"),
    ...account("muse-1", "muse", "muse", { priority: 100, secret: "old" }), ...account("muse-2", "muse", "muse", { priority: 50 }) });
  const source = memoryKeyring({ ...index("muse-1"), ...account("muse-1", "muse", "muse", { secret: "fresh" }) });
  const result = await importAccount({ transport: "muse", source, runtime, ownerScopeRef: OWNER });
  assert.equal(priorityOf(runtime, "muse-1"), 100);
  assert.equal(priorityOf(runtime, "muse-2"), 50);
  assert.match(runtime.store.get("sentropic-llm-mesh:muse-1:envelope"), /fresh/);
  assert.equal(result.priority, 100);
});

test("an explicit priority is written for a new account and overrides a stored one", async () => {
  const runtime = memoryKeyring({ ...index("muse-1"), ...account("muse-1", "muse", "muse", { priority: 100 }) });
  const second = memoryKeyring({ ...index("muse-2"), ...account("muse-2", "muse", "muse") });
  await importAccount({ transport: "muse", source: second, runtime, ownerScopeRef: OWNER, priority: 50 });
  assert.equal(priorityOf(runtime, "muse-2"), 50);
  assert.equal(priorityOf(runtime, "muse-1"), 100);
  const again = memoryKeyring({ ...index("muse-2"), ...account("muse-2", "muse", "muse") });
  await importAccount({ transport: "muse", source: again, runtime, ownerScopeRef: OWNER, priority: 70 });
  assert.equal(priorityOf(runtime, "muse-2"), 70);
});

test("without any priority the source record is imported as is", async () => {
  const runtime = memoryKeyring({ ...index() });
  const source = memoryKeyring({ ...index("muse-1"), ...account("muse-1", "muse", "muse") });
  const result = await importAccount({ transport: "muse", source, runtime, ownerScopeRef: OWNER });
  assert.equal(priorityOf(runtime, "muse-1"), undefined);
  assert.equal(result.priority, null);
});

test("rejects a non-integer priority and never deletes anything", async () => {
  for (const bad of [1.5, Number.NaN, Infinity]) {
    const runtimeEntries = { ...index("muse-1"), ...account("muse-1", "muse", "muse", { priority: 100 }) };
    const runtime = memoryKeyring(runtimeEntries);
    const source = memoryKeyring({ ...index("muse-2"), ...account("muse-2", "muse", "muse") });
    await assert.rejects(importAccount({ transport: "muse", source, runtime, ownerScopeRef: OWNER, priority: bad }), /safe integer/);
    assert.deepEqual(Object.fromEntries(runtime.store), runtimeEntries);
  }
});

test("a removal tombstone on the runtime refuses the import and leaves siblings untouched", async () => {
  const runtimeEntries = { ...index("muse-1"), ...account("muse-1", "muse", "muse", { priority: 100 }),
    "sentropic-llm-mesh:muse-2:removed": "{}" };
  const runtime = memoryKeyring(runtimeEntries);
  const source = memoryKeyring({ ...index("muse-2"), ...account("muse-2", "muse", "muse") });
  await assert.rejects(importAccount({ transport: "muse", source, runtime, ownerScopeRef: OWNER, priority: 50 }), /removed/);
  assert.deepEqual(Object.fromEntries(runtime.store), runtimeEntries);
});
