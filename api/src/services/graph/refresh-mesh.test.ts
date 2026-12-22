import { createServer } from "node:http";

import {
  createRefreshRoutedMesh as createGraphifyMesh,
  refreshTextJsonClient as meshTextJsonClient,
  type RefreshRoutedMesh as GraphifyMesh,
} from "./refresh-routed-mesh.js";
import {
  CloudCodeRuntimeClient,
  CodexRuntimeClient,
  MuseAdapter,
  DEFAULT_ROUTE_POLICY,
  validateRoutePolicy,
  type AccountServedEvent,
  type GenerateRequest,
  type GenerateResponse,
  type PreparedRouteAttempt,
  type PriorityAccountExecutionOptions,
  type PriorityAccountExecutionResult,
  type RouteFailureClassification,
  type RoutePlanner,
  type VerifiedRoutingSubject,
} from "@sentropic/llm-mesh-refresh";
import { InMemoryKeyring } from "@sentropic/llm-mesh-refresh/node";
import { describe, expect, it, vi, type Mock } from "vitest";

import {
  bindRefreshAbortSignal, bindRefreshFetchSignal, createRefreshMesh,
  createRefreshRoutePolicyProfiles, priorityFailoverPolicyFields, refreshErrorDiagnostic, refreshRouteReasoning,
} from "./refresh-mesh.js";
import { Graphify34ApplyInterrupted } from "./graphify-34-snapshot.js";

const response = {
  id: "response-1",
  providerId: "gemini" as const,
  modelId: "gemini-3.8-flash",
  message: { role: "assistant" as const, content: "{}" },
  text: "{}",
  toolCalls: [],
  finishReason: "stop" as const,
};

const subject: VerifiedRoutingSubject = {
  principalRef: "principal:test",
  ownerScopeRef: "owner:test",
};

function runtimeHarness(generate: (request: GenerateRequest) => Promise<GenerateResponse>) {
  const subjects: VerifiedRoutingSubject[] = [];
  const events: string[] = [];
  const outcomes: RouteFailureClassification[] = [];
  const planner: RoutePlanner = {
    async plan(received, input) {
      subjects.push(received);
      return {
        planRef: "plan:test",
        expiresAt: "2099-01-01T00:00:00.000Z",
        candidateRefs: ["candidate:test"],
        policy: DEFAULT_ROUTE_POLICY,
        councilRevision: "test",
        diagnostics: [{
          candidateRef: "candidate:test",
          diagnosticAccountRef: "account:redacted",
          requestedModel: input.requestedModel,
          actualProviderId: "gemini",
          actualModelId: input.requestedModel,
          actualTransportProviderId: "cloud-code",
          reason: "exact",
          cacheContinuityRisk: false,
        }],
      };
    },
    async prepareAttempt(received) {
      subjects.push(received);
      return {
        attemptRef: "attempt:test",
        async generate(request) { events.push("generate"); return generate(request); },
        async stream() { throw new Error("not used"); },
        async recordOutcome(value) { outcomes.push(value); },
        async markCommitted() {},
        async complete() { events.push("complete"); },
        async releaseCancelled() { events.push("cancelled"); },
      };
    },
    describeAffinity: () => null,
    promoteAffinity() { throw new Error("not used"); },
    rebindAffinity() { throw new Error("not used"); },
    resetAffinity: () => false,
  };
  const mesh = createGraphifyMesh({
    routingSubject: subject,
    createRoutePlanner(runtime) {
      expect(typeof runtime.generate).toBe("function");
      return planner;
    },
  });
  return { mesh, subjects, events, outcomes };
}

describe("refresh mesh", () => {
  it("should request Gemini low through the tiered Cloud Code wire model", async () => {
    const calls: Record<string, unknown>[] = [];
    const client = new CloudCodeRuntimeClient(async (_url, init) => {
      calls.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (calls.length === 1) return Response.json({ models: { "gemini-3.8-flash-tiered": {} } });
      return new Response('data: {"response":{"candidates":[{"content":{"parts":[{"text":"{}"}]},"finishReason":"STOP"}]}}\n\n',
        { headers: { "content-type": "text/event-stream" } });
    });
    await client.generate({ providerId: "gemini", modelId: "gemini-3.8-flash", reasoning: { effort: "low" },
      maxOutputTokens: 32768, messages: [] }, {
      auth: { material: { type: "account-transport", provider: "cloud-code", accessToken: "fixture-token",
        accountId: "fixture-account", metadata: { cloudaicompanionProject: "fixture-project" } },
      descriptor: { sourceType: "account-transport", accountProviderId: "cloud-code" } },
    });
    expect(calls[1]).toMatchObject({ model: "gemini-3.8-flash-tiered", request: {
      generationConfig: { maxOutputTokens: 32768, thinkingConfig: { thinkingLevel: "LOW" } },
    } });
  });

  it("should omit max_output_tokens on the pinned Codex HTTP transport", async () => {
    let body: Record<string, unknown> | undefined;
    const client = new CodexRuntimeClient({ fetch: async (url, init) => {
      expect(String(url)).toBe("https://chatgpt.com/backend-api/codex/responses");
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response('data: {"type":"response.output_text.delta","delta":"{}"}\n\n'
        + 'data: {"type":"response.completed","response":{"status":"completed"}}\n\n',
      { headers: { "content-type": "text/event-stream" } });
    } });
    const result = await client.generate({ providerId: "openai", modelId: "gpt-6-astra",
      reasoning: { effort: "low" }, maxOutputTokens: 32768,
      messages: [{ role: "user", content: "Extract" }] }, {
      auth: { material: { type: "account-transport", provider: "codex", accessToken: "fixture-token",
        accountId: "fixture-account" }, descriptor: { sourceType: "account-transport", accountProviderId: "codex" } },
    });
    expect(result.text).toBe("{}");
    expect(body).toMatchObject({ model: "gpt-6-astra", reasoning: { effort: "low" } });
    expect(body).not.toHaveProperty("max_output_tokens");
  });

  it("should cancel pending Gemini catalogue discovery at the run deadline", async () => {
    const controller = new AbortController();
    const fetchCatalogue = vi.fn<typeof fetch>((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    }));
    const client = new CloudCodeRuntimeClient(bindRefreshFetchSignal(fetchCatalogue, controller.signal));
    const generated = client.generate({ providerId: "gemini", modelId: "gemini-3.8-flash",
      reasoning: { effort: "medium" }, messages: [], signal: controller.signal }, {
      auth: { material: { type: "account-transport", provider: "cloud-code",
        accessToken: "fixture-token", accountId: "fixture-account",
        metadata: { cloudaicompanionProject: "fixture-project" } },
      descriptor: { sourceType: "account-transport", accountProviderId: "cloud-code" } },
    });
    expect(fetchCatalogue).toHaveBeenCalledTimes(1);
    controller.abort();
    await expect(generated).rejects.toMatchObject({ name: "AbortError" });
  });

  it.each([true, false])("should resolve medium through the account catalogue or fail closed (%s)", async (available) => {
    const calls: Record<string, unknown>[] = [];
    const client = new CloudCodeRuntimeClient(async (_url, init) => {
      calls.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (calls.length === 1) return Response.json({ models: available
        ? { "gemini-3.8-flash-tiered": {} } : { "gemini-3.8-flash-low": {} } });
      return new Response(`data: ${JSON.stringify({ response: { candidates: [{
        content: { parts: [{ text: "{}" }] }, finishReason: "STOP",
      }] } })}\n\n`, { headers: { "content-type": "text/event-stream" } });
    });
    const generated = client.generate({ providerId: "gemini", modelId: "gemini-3.8-flash",
      reasoning: { effort: "medium" }, maxOutputTokens: 32_768,
      messages: [{ role: "user", content: "Extract municipal signals." }] }, {
      auth: { material: { type: "account-transport", provider: "cloud-code",
        accessToken: "fixture-token", accountId: "fixture-account",
        metadata: { cloudaicompanionProject: "fixture-project" } },
      descriptor: { sourceType: "account-transport", accountProviderId: "cloud-code" } },
    });
    if (!available) {
      await expect(generated).rejects.toThrow("not available in this account's catalogue");
      expect(calls).toHaveLength(1);
      return;
    }
    expect((await generated).text).toBe("{}");
    expect(calls[1]).toMatchObject({ model: "gemini-3.8-flash-tiered", request: {
      generationConfig: { maxOutputTokens: 32_768, thinkingConfig: { thinkingLevel: "MEDIUM" } },
    } });
  });

  it("should fence planner retries to the job attempt budget", () => {
    expect(createRefreshRoutePolicyProfiles(2).active()?.policy.maxAttempts).toBe(2);
    expect(createRefreshRoutePolicyProfiles(1).active()?.policy.allowEquivalentModels).toBe(false);
    expect(() => createRefreshRoutePolicyProfiles(9)).toThrow(
      "maxAttempts must be an integer between 1 and 8",
    );
  });

  it("should reject a missing owner scope before constructing the planner", () => {
    expect(() => createRefreshMesh({
      routingSubject: { principalRef: "principal:test", ownerScopeRef: "" },
      configResolver: { async resolveConfig() { return {}; } },
      keyring: new InMemoryKeyring(),
      provider: "gemini",
      model: "gemini-3.8-flash",
      maximumAttempts: 2,
      signal: new AbortController().signal,
    })).toThrow("explicit principal and owner scope");
  });

  it("should construct alias adapters without changing the chat mesh", () => {
    const bundle = createRefreshMesh({
      routingSubject: { principalRef: "principal:test", ownerScopeRef: "owner:test" },
      configResolver: { async resolveConfig() { return {}; } },
      keyring: new InMemoryKeyring(),
      provider: "gemini",
      model: "gemini-3.8-flash",
      maximumAttempts: 2,
      signal: new AbortController().signal,
    });
    expect(bundle.mesh.listProviders().map((item) => item.providerId)).toContain("gemini");
    expect(bundle.textClient.model).toBe("gemini-3.8-flash");
  });

  it("should not forward the reasoning effort on a muse route", async () => {
    // A full createRefreshMesh call needs a routable seat account; the seam
    // under test is the composition createRefreshMesh performs: MuseAdapter
    // over the injected client, bound with the route reasoning.
    const seen: GenerateRequest[] = [];
    const museAdapter = new MuseAdapter({ client: { async generate(request: GenerateRequest) {
      seen.push(request);
      return { ...response, providerId: "muse" as const, modelId: "muse-wonder-1.0" };
    } } as never });
    const museMesh: GraphifyMesh = {
      listProviders: () => [],
      listModels: () => [],
      generate: (request) => museAdapter.generate(request),
      generateValidated: async (request, validate) => {
        const result = await museAdapter.generate(request);
        await validate(result);
        return result;
      },
      stream: () => { throw new Error("not used"); },
    };
    const bound = bindRefreshAbortSignal(museMesh, new AbortController().signal,
      refreshRouteReasoning("muse", { effort: "low" }));
    await bound.generate({ providerId: "muse", modelId: "muse-wonder-1.0", messages: [] });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.reasoning).toBeUndefined();
    // Contrast: a non-muse route keeps the requested effort.
    expect(refreshRouteReasoning("gemini", { effort: "low" })).toEqual({ effort: "low" });
  });

  it("should propagate the run signal through validated generation", async () => {
    const seen: AbortSignal[] = [];
    const efforts: unknown[] = [];
    const fake: GraphifyMesh = {
      listProviders: () => [],
      listModels: () => [],
      async generate(request) { seen.push(request.signal!); efforts.push(request.reasoning?.effort); return response; },
      async generateValidated(request, validate) {
        seen.push(request.signal!);
        efforts.push(request.reasoning?.effort);
        await validate(response);
        return response;
      },
      async stream() { throw new Error("not used"); },
    };
    const controller = new AbortController();
    const bound = bindRefreshAbortSignal(fake, controller.signal, { effort: "medium" });
    await bound.generate({ messages: [] });
    await bound.generateValidated({ messages: [] }, () => undefined);
    expect(seen).toEqual([controller.signal, controller.signal]);
    expect(efforts).toEqual(["medium", "medium"]);
  });

  it("should abort an active response stream through the bound transport fetch", async () => {
    const server = createServer((_request, reply) => {
      reply.writeHead(200, { "content-type": "text/event-stream" });
      reply.write("data: partial\n\n");
    });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP test address");
    const run = new AbortController();
    const request = new AbortController();
    try {
      const reply = await bindRefreshFetchSignal(fetch, run.signal)(
        `http://127.0.0.1:${address.port}`, { signal: request.signal },
      );
      const reader = reply.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain("partial");
      const pending = reader.read();
      run.abort();
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
      expect(request.signal.aborted).toBe(false);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolveClose, reject) => server.close((error) =>
        error ? reject(error) : resolveClose()));
    }
  });

  it("should classify transport metadata without exposing error messages", () => {
    const secret = "Bearer secret-provider-output";
    const error = Object.assign(new TypeError(secret), { statusCode: 502, requestId: "req:test-1",
      cause: Object.assign(new Error(secret), { code: "UND_ERR_SOCKET" }) });
    const diagnostic = refreshErrorDiagnostic(error);
    expect(diagnostic).toMatchObject({ errorName: "TypeError", statusCode: 502,
      requestId: "req:test-1", causeName: "Error", causeCode: "UND_ERR_SOCKET" });
    expect(JSON.stringify(diagnostic)).not.toContain(secret);
  });

  it("should log the root cause and the apply stage of a three-level chain, never a message", () => {
    const secret = "duplicate key value violates unique constraint on node secret-node-id";
    // pg DatabaseError (node-postgres sets name "error") -> DrizzleQueryError (name left
    // as "Error", no code) -> apply wrapper.
    const database = Object.assign(new Error(secret), { name: "error", code: "23505" });
    const query = Object.assign(new Error(`Failed query: ${secret}`), { cause: database });
    const error = new Graphify34ApplyInterrupted({ backupId: "refresh-018-test", applied: [],
      interruptedCity: "mont-tremblant", restoreFrom: "graph-backups/test/", stage: "projection",
      remaining: [], cause: query });
    const diagnostic = refreshErrorDiagnostic(error);
    expect(diagnostic).toMatchObject({ errorName: "Graphify34ApplyInterrupted", stage: "projection",
      causeName: "Error", rootCauseName: "error", rootCauseCode: "23505" });
    expect(diagnostic.causeCode).toBeUndefined();
    expect(JSON.stringify(diagnostic)).not.toContain(secret);
  });

  it("should stop a two-link cause cycle on its last new link", () => {
    const first = Object.assign(new Error("first"), { name: "FirstError", code: "FIRST" }) as Error & { cause?: unknown };
    const second = Object.assign(new Error("second"), { name: "SecondError", code: "SECOND", cause: first });
    first.cause = second;
    const diagnostic = refreshErrorDiagnostic(Object.assign(new Error("top"), { cause: first }));
    expect(diagnostic).toMatchObject({ causeName: "FirstError", causeCode: "FIRST",
      rootCauseName: "SecondError", rootCauseCode: "SECOND" });
  });

  it("should stop a cycle back to the logged error itself", () => {
    const top = new Error("top") as Error & { cause?: unknown };
    top.cause = Object.assign(new Error("cause"), { code: "ONLY", cause: top });
    expect(refreshErrorDiagnostic(top)).toMatchObject({ causeCode: "ONLY", rootCauseCode: "ONLY" });
  });

  it("should expose the route diagnostic code of a no-route error, never its message", () => {
    const secret = "account user@example.test needs reauth";
    const error = Object.assign(new Error(secret), { name: "RoutePlanError", code: "no-route",
      diagnostic: { code: "reauth-required", transportProviderId: "cloud-code", message: secret } });
    const diagnostic = refreshErrorDiagnostic(error);
    expect(diagnostic).toMatchObject({ errorName: "RoutePlanError", errorCode: "no-route",
      routeDiagnosticCode: "reauth-required", routeTransportProviderId: "cloud-code" });
    expect(JSON.stringify(diagnostic)).not.toContain(secret);
  });

  it("should forward schema and token cap through the mesh seam", async () => {
    let captured: GenerateRequest | undefined;
    const harness = runtimeHarness(async (request) => {
      captured = request;
      return response;
    });
    const logged = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const client = meshTextJsonClient(harness.mesh, {
      provider: "gemini",
      model: "gemini-3.8-flash",
    });
    const schema = '{"type":"object","required":["nodes","edges"]}';
    await client.generateJson({
      schema,
      prompt: "Extract one municipal signal.",
      maxOutputTokens: 32_768,
      validateResponse() { harness.events.push("validate"); },
    });
    expect(captured?.messages[1]?.content).toContain(`Schema: ${schema}\n\n`);
    expect(captured?.maxOutputTokens).toBe(32_768);
    expect(harness.subjects).toEqual([subject, subject]);
    expect(harness.events).toEqual(["generate", "validate", "complete"]);
    expect(logged).not.toHaveBeenCalled();
    logged.mockRestore();
  });

  it("should classify a routed rate limit and stop a pre-aborted run", async () => {
    const failure = runtimeHarness(async () => {
      throw Object.assign(new Error("quota"), { statusCode: 429 });
    });
    await expect(failure.mesh.generate({
      providerId: "gemini", modelId: "gemini-3.8-flash", messages: [],
    })).rejects.toThrow("quota");
    expect(failure.outcomes).toMatchObject([{ reason: "rate-limited", retryable: true }]);

    const controller = new AbortController();
    controller.abort();
    const aborted = runtimeHarness(async () => response);
    await expect(bindRefreshAbortSignal(aborted.mesh, controller.signal).generate({
      providerId: "gemini", modelId: "gemini-3.8-flash", messages: [],
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(aborted.subjects).toEqual([]);
  });
});

describe("priorityFailoverPolicyFields", () => {
  it("should carry the llm-mesh 0.38.16 priority failover policy of the contract", () => {
    expect(priorityFailoverPolicyFields(2)).toEqual({ strategy: { kind: "last-enrolled" }, accountFailover: "priority",
      rotateEquivalentAccounts: true, stickyAccount: false, allowEquivalentModels: false, maxAttempts: 2 });
  });
});

describe("priority account failover policy", () => {
  it("should activate the failover profile the mesh policy validator accepts", () => {
    const policy = createRefreshRoutePolicyProfiles(2).active()?.policy;
    expect(policy).toMatchObject({ accountFailover: "priority", rotateEquivalentAccounts: true,
      stickyAccount: false, allowEquivalentModels: false, maxAttempts: 2, strategy: { kind: "last-enrolled" } });
    expect(() => validateRoutePolicy(policy!)).not.toThrow();
  });
});

describe("refresh priority account executor", () => {
  const classification: RouteFailureClassification = {
    reason: "rate-limited", retryable: true, healthScope: "account" };

  /** Attempt whose outcome, completion and cancellation belong to llm-mesh only. */
  function executorAttempt(accountRef: string, events: string[]): PreparedRouteAttempt {
    return {
      attemptRef: `attempt:${accountRef}`,
      accountRef,
      async generate() { events.push(`generate:${accountRef}`); return response; },
      async stream() { throw new Error("routed streaming is not supported"); },
      async recordOutcome() { throw new Error("the priority executor owns outcome recording"); },
      async markCommitted() { events.push(`committed:${accountRef}`); },
      async complete() { throw new Error("the priority executor owns completion"); },
      async releaseCancelled() { throw new Error("the priority executor owns cancellation"); },
    };
  }

  function priorityPlanner(
    execute: (options: PriorityAccountExecutionOptions<GenerateResponse>)
      => Promise<PriorityAccountExecutionResult<GenerateResponse>>,
    prepareAttempt: Mock<() => Promise<PreparedRouteAttempt>> = vi.fn(async () => {
      throw new Error("the priority path never prepares attempts itself");
    }),
  ): RoutePlanner {
    return {
      async plan() {
        return { planRef: "plan:priority", expiresAt: "2099-01-01T00:00:00.000Z",
          candidateRefs: ["candidate:a", "candidate:b"],
          policy: { ...DEFAULT_ROUTE_POLICY, ...priorityFailoverPolicyFields(2) },
          councilRevision: "test", accountFailover: "priority",
          diagnostics: [{ candidateRef: "candidate:a", diagnosticAccountRef: "account:redacted",
            requestedModel: "m", actualProviderId: "muse", actualModelId: "m",
            actualTransportProviderId: "muse", reason: "exact", cacheContinuityRisk: false }] };
      },
      prepareAttempt,
      async executePriorityAccountPlan(_subject: VerifiedRoutingSubject, _planRef: string, _requestId: string,
        options: PriorityAccountExecutionOptions<GenerateResponse>) {
        return execute(options);
      },
      describeAffinity: () => null,
      promoteAffinity() { throw new Error("not used"); },
      rebindAffinity() { throw new Error("not used"); },
      resetAffinity: () => false,
    } as unknown as RoutePlanner;
  }

  const request = { providerId: "muse", modelId: "m", messages: [] } as unknown as GenerateRequest;

  function priorityMesh(planner: RoutePlanner, onAccountServed?: (event: AccountServedEvent) => void) {
    return createGraphifyMesh({ routingSubject: subject, ...(onAccountServed ? { onAccountServed } : {}),
      createRoutePlanner: () => planner });
  }

  it("should serve through the executor, commit once and observe the served account", async () => {
    const events: string[] = [];
    const served: AccountServedEvent[] = [];
    const planner = priorityPlanner(async (options) => {
      const value = await options.dispatch(executorAttempt("acct-secondary", events),
        { async markCommitted() { events.push("commit"); } });
      options.onAccountServed?.({ type: "account-served", accountId: "acct-secondary" });
      return { kind: "served", value, accountId: "acct-secondary" };
    });
    const mesh = priorityMesh(planner, (event) => { served.push(event); });
    await expect(mesh.generate(request)).resolves.toEqual(response);
    expect(events).toEqual(["generate:acct-secondary", "commit"]);
    expect(served).toEqual([{ type: "account-served", accountId: "acct-secondary" }]);
  });

  it("should call executePriorityAccountPlan ON the planner (a class method that reads this)", async () => {
    // Prod 13/12/2026: llm-mesh's RoutePlanner is a class; a detached method
    // reference threw "Cannot read properties of undefined (reading 'plans')".
    const base = priorityPlanner(async () => { throw new Error("unused"); });
    class ClassPlanner {
      readonly plans = new Map<string, string>([["plan:priority", "acct-primary"]]);
      plan = base.plan;
      prepareAttempt = base.prepareAttempt;
      async executePriorityAccountPlan(_subject: VerifiedRoutingSubject, planRef: string, _requestId: string,
        options: PriorityAccountExecutionOptions<GenerateResponse>): Promise<PriorityAccountExecutionResult<GenerateResponse>> {
        const accountId = this.plans.get(planRef)!;
        const value = await options.dispatch(executorAttempt(accountId, []), { async markCommitted() {} });
        return { kind: "served", value, accountId } as PriorityAccountExecutionResult<GenerateResponse>;
      }
      describeAffinity = () => null;
    }
    const planner = new ClassPlanner() as unknown as RoutePlanner;
    await expect(priorityMesh(planner).generate(request)).resolves.toEqual(response);
  });

  it.each([
    ["accounts-exhausted", classification, "both seats refused"],
    ["provider-failure", { reason: "provider-5xx", retryable: true, healthScope: "provider-model" },
      "provider unavailable"],
    ["terminal", { reason: "permission-denied", retryable: false, healthScope: "route" }, "ambiguous 403"],
  ] as const)("should surface a %s result without a second retry loop", async (kind, failure, message) => {
    const error = Object.assign(new Error(message), { statusCode: 429 });
    const prepareAttempt = vi.fn();
    const planner = priorityPlanner(async () => ({ kind, classification: failure, error } as never), prepareAttempt);
    await expect(priorityMesh(planner).generate(request)).rejects.toBe(error);
    expect(prepareAttempt).not.toHaveBeenCalled();
  });

  it("should keep the legacy per-candidate loop when the plan carries no priority marker", async () => {
    const events: string[] = [];
    const attempt = {
      attemptRef: "attempt:legacy",
      async generate() { events.push("generate"); return response; },
      async stream() { throw new Error("not used"); },
      async recordOutcome() { events.push("outcome"); },
      async markCommitted() {},
      async complete() { events.push("complete"); },
      async releaseCancelled() { events.push("cancelled"); },
    } as PreparedRouteAttempt;
    const prepareAttempt = vi.fn(async () => attempt);
    const planner = priorityPlanner(async () => ({ kind: "legacy" }), prepareAttempt);
    await expect(priorityMesh(planner).generate(request)).resolves.toEqual(response);
    expect(prepareAttempt).toHaveBeenCalledTimes(1);
    expect(events).toEqual(["generate", "complete"]);
  });

  it("should hand a failed response validation to the executor without committing", async () => {
    const failure = new Error("schema refused");
    const captured: unknown[] = [];
    const planner = priorityPlanner(async (options) => {
      try {
        await options.dispatch(executorAttempt("acct-primary", []),
          { async markCommitted() { throw new Error("a refused response is never committed"); } });
      } catch (error) {
        captured.push(error);
        return { kind: "terminal",
          classification: { reason: "invalid-request", retryable: false, healthScope: "route" },
          error } as PriorityAccountExecutionResult<GenerateResponse>;
      }
      throw new Error("unreachable");
    });
    await expect(priorityMesh(planner).generateValidated(request, () => { throw failure; }))
      .rejects.toBe(failure);
    expect(captured).toHaveLength(1);
  });
});
