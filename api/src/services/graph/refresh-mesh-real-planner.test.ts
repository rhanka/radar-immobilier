/**
 * Priority account failover through the REAL llm-mesh RoutePlanner.
 *
 * The other refresh mesh tests hand-write the RoutePlanner as a plain object,
 * which cannot catch a `this`-binding regression: the real planner is a class
 * whose methods read `this` (a detached `executePriorityAccountPlan` threw
 * "Cannot read properties of undefined (reading 'plans')" in prod). Here the
 * planner comes from `createRefreshMesh` -> llm-mesh facade, over an in-memory
 * keyring holding two accounts of one transport. No network: the OpenAI
 * adapter client is a fake that answers per account.
 */
import { InMemoryKeyring } from "@sentropic/llm-mesh-refresh/node";
import type { AccountServedEvent, GenerateRequest, GenerateResponse, VerifiedRoutingSubject } from "@sentropic/llm-mesh-refresh";
import { describe, expect, it } from "vitest";

import { createRefreshMesh } from "./refresh-mesh.js";

const subject: VerifiedRoutingSubject = { principalRef: "principal:test", ownerScopeRef: "owner:test" };
const MODEL = "gpt-5.5";
const now = "2026-01-01T00:00:00.000Z";

async function seedAccount(keyring: InMemoryKeyring, accountId: string, priority: number, index: string[]) {
  const account = {
    accountId,
    ownerScopeRef: subject.ownerScopeRef,
    accountLabel: accountId,
    targetProviderId: "openai",
    transportProviderId: "codex",
    status: "active",
    enrollmentCompletedAt: now,
    priority,
  };
  await keyring.setSecret(`sentropic-llm-mesh:${accountId}:public`, JSON.stringify({
    accountId, accountLabel: accountId, providerId: "codex", status: "active", createdAt: now, updatedAt: now, account,
  }));
  await keyring.setSecret(`sentropic-llm-mesh:${accountId}:envelope`, JSON.stringify({
    accountId, accessToken: `token-${accountId}`, expiresAt: "2999-01-01T00:00:00.000Z",
    authClientConfigVersion: "v1.0.0",
  }));
  index.push(accountId);
  await keyring.setSecret("sentropic-llm-mesh:accounts:index", JSON.stringify(index));
}

function okResponse(text: string): GenerateResponse {
  return { id: "r1", providerId: "openai", modelId: MODEL, message: { role: "assistant", content: text },
    text, toolCalls: [], finishReason: "stop" } as GenerateResponse;
}

async function harness(accounts: ReadonlyArray<readonly [string, number]>, answer: (token: string) => GenerateResponse) {
  const keyring = new InMemoryKeyring();
  const index: string[] = [];
  for (const [id, priority] of accounts) await seedAccount(keyring, id, priority, index);
  const dispatched: string[] = [];
  const served: AccountServedEvent[] = [];
  const bundle = createRefreshMesh({
    routingSubject: subject,
    configResolver: { async resolveConfig() { return {}; } },
    keyring,
    provider: "openai",
    model: MODEL,
    maximumAttempts: 2,
    signal: new AbortController().signal,
    onAccountServed: (event) => { served.push(event); },
    openAiClient: {
      async generate(request: GenerateRequest) {
        const material = (request as unknown as { auth?: { material?: { accessToken?: string } } }).auth?.material;
        const token = material?.accessToken ?? "";
        dispatched.push(token);
        return answer(token);
      },
    } as never,
  });
  return { bundle, dispatched, served };
}

const request: GenerateRequest = { providerId: "openai", modelId: MODEL, messages: [{ role: "user", content: "hi" }] };

describe("refresh mesh with the real llm-mesh RoutePlanner", () => {
  it("should serve through the priority-50 account after the priority-100 account answers 429", async () => {
    const { bundle, dispatched, served } = await harness([["acct-high", 100], ["acct-low", 50]], (token) => {
      if (token === "token-acct-high") throw Object.assign(new Error("quota exhausted"), { statusCode: 429 });
      return okResponse("served-by-low");
    });
    const result = await bundle.mesh.generateValidated(request, () => undefined);
    expect(result.text).toBe("served-by-low");
    expect(dispatched).toEqual(["token-acct-high", "token-acct-low"]);
    expect(served).toHaveLength(1);
    expect(JSON.stringify(served[0])).toContain("acct-low");
    expect(JSON.stringify(served[0])).not.toContain("acct-high");
  });

  it("should serve a single account without any failover", async () => {
    const { bundle, dispatched, served } = await harness([["acct-only", 100]], () => okResponse("served-by-only"));
    const result = await bundle.mesh.generateValidated(request, () => undefined);
    expect(result.text).toBe("served-by-only");
    expect(dispatched).toEqual(["token-acct-only"]);
    // One eligible account yields no active priority plan: the planner takes its
    // legacy attempt path, which emits no account-served event.
    expect(served).toHaveLength(0);
  });

  it("should never surface the detached-this TypeError of the planner", async () => {
    const { bundle } = await harness([["acct-only", 100]], () => okResponse("ok"));
    await expect(bundle.mesh.generateValidated(request, () => undefined)).resolves.toBeDefined();
    const outcome = await bundle.mesh.generate(request).catch((error: Error) => error);
    expect(String((outcome as Error)?.message ?? "")).not.toContain("Cannot read properties of undefined");
  });
});
