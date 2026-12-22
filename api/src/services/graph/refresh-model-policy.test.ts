import type { TextJsonGenerationClient } from "@sentropic/engram";
import { describe, expect, it, vi } from "vitest";

import { createRefreshModelPolicy, isRefreshModelUnavailable, isRefreshNoRoute, refreshFailureCode, refreshFailureDetail, refreshFallbackReason, refreshRetryAfterMs,
  type RefreshModel, type RefreshModelReceipt } from "./refresh-model-policy.js";

const primary: RefreshModel = { provider: "gemini", model: "gemini-3.8-flash", effort: "low" };
const fallback: RefreshModel = { provider: "openai", model: "gpt-6-astra", effort: "low" };
const input = { prompt: "Extract", schema: "{}", validateResponse: () => {} };
function fixture(generate: (model: RefreshModel, signal: AbortSignal) => Promise<string>, forceFallback = false,
  signal?: AbortSignal, primaryQualityAttempts = 2, fallbackModel: RefreshModel = fallback) {
  const calls: string[] = [];
  const receipts: RefreshModelReceipt[] = [];
  const policy = createRefreshModelPolicy({ primary, fallback: fallbackModel, forceFallback, primaryQualityAttempts, timeoutMs: 50,
    ...(signal ? { signal } : {}),
    createClient(model, attemptSignal): TextJsonGenerationClient {
      return { mode: "mesh", provider: model.provider, model: model.model, async generateJson(request) {
        calls.push(model.model);
        const text = await generate(model, attemptSignal);
        await request.validateResponse?.(text);
        return { status: "completed", mode: "mesh", provider: model.provider, model: model.model, audit: {} };
      } };
    } });
  const document = (id: string) => policy.forDocument(id, async (receipt) => { receipts.push(receipt); });
  return { policy, document, calls, receipts };
}
describe("refresh failureDetail", () => {
  it("should record the sanitized cause chain on a failed receipt only", async () => {
    const token = "abcdefghijklmnopqrstuvwxyz0123456789";
    const deep = Object.assign(new Error("root for someone@example.org with " + token), { name: "Root", code: "ECONNRESET" });
    const mid = Object.assign(new Error("mid Bearer " + token), { cause: deep, status: 502 });
    const top = Object.assign(new TypeError("fetch failed " + "x".repeat(400)), { cause: mid });
    const run = fixture(async (model) => { if (model === primary) throw top; return "{}"; });
    await run.document("one").generateJson(input);
    const detail = run.receipts[0]!.failureDetail!;
    expect(detail.map((d) => d.name)).toEqual(["TypeError", "Error", "Root"]);
    expect(detail[0]!.message!.length).toBeLessThanOrEqual(200);
    expect(detail[1]).toMatchObject({ status: 502, message: "mid Bearer <redacted>" });
    expect(detail[2]).toMatchObject({ code: "ECONNRESET", message: "root for <email> with <redacted>" });
    expect(JSON.stringify(detail)).not.toMatch(/@|abcdefghij/);
    expect(run.receipts[1]!.failureDetail).toBeUndefined();
  });
  it("should cap the chain at 4 levels", () => {
    let error: Error = new Error("l5");
    for (const m of ["l4", "l3", "l2", "l1"]) error = Object.assign(new Error(m), { cause: error });
    expect(refreshFailureDetail(error).map((d) => d.message)).toEqual(["l1", "l2", "l3", "l4"]);
  });
});

describe("refresh model policy", () => {
  it.each([
    [Object.assign(new Error("limited"), { status: 429 }), "quota"],
    [Object.assign(new Error("down"), { statusCode: 503 }), "transport"],
    [Object.assign(new Error("missing"), { code: "no_active_account" }), "quota"],
    [Object.assign(new Error("missing"), { code: "no-route" }), "quota"],
    [Object.assign(new Error("No eligible route"), { name: "RoutePlanError", code: "no-route" }), "quota"],
    [Object.assign(new Error("reauth"), { name: "RoutePlanError", code: "no-route",
      diagnostic: { code: "reauth-required" } }), "quota"],
    [Object.assign(new Error("cooldown"), { code: "cooldown" }), "quota"],
    [new TypeError("fetch failed"), "transport"],
  ])("should fall back on a primary transport failure (%s)", async (error, reason) => {
    const run = fixture(async (model) => { if (model === primary) throw error; return "{}"; });
    await run.document("one").generateJson(input);
    expect(run.calls).toEqual([primary.model, fallback.model]);
    expect(run.receipts).toMatchObject([{ modelUsed: primary, status: "failed", failureReason: reason },
      { modelUsed: fallback, status: "completed", fallbackReason: reason }]);
  });

  it.each(["", " \n\t"])("should fall back on an empty successful stream (%j)", async (text) => {
    const run = fixture(async (model) => model === primary ? text : "{}");
    await run.document("one").generateJson(input);
    expect(run.receipts[1]).toMatchObject({ fallbackReason: "empty-output" });
  });

  it("should give fallback a fresh signal after the primary timeout", async () => {
    vi.useFakeTimers();
    try {
      const run = fixture(async (model, signal) => {
        if (model === fallback) { expect(signal.aborted).toBe(false); return "{}"; }
        return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
      });
      const pending = run.document("one").generateJson(input);
      await vi.advanceTimersByTimeAsync(50);
      await pending;
      expect(run.receipts[1]).toMatchObject({ fallbackReason: "timeout" });
    } finally { vi.useRealTimers(); }
  });

  it("should enforce timeout even when primary ignores cancellation and resolves late", async () => {
    vi.useFakeTimers();
    try {
      let finishPrimary: (value: string) => void = () => {};
      const run = fixture(async (model) => model === primary
        ? new Promise<string>((resolve) => { finishPrimary = resolve; }) : "{}");
      const validate = vi.fn();
      const pending = run.document("one").generateJson({ ...input, validateResponse: validate });
      await vi.advanceTimersByTimeAsync(50);
      await pending;
      expect(run.receipts).toMatchObject([{ status: "failed", failureReason: "timeout" },
        { status: "completed", fallbackReason: "timeout" }]);
      finishPrimary('{"late":true}');
      await vi.advanceTimersByTimeAsync(1);
      expect(validate).toHaveBeenCalledTimes(1);
      expect(validate).toHaveBeenCalledWith("{}");
    } finally { vi.useRealTimers(); }
  });

  it.each(["failed-status", "wrong-model", "status-without-text"])("should refuse a resolved invalid result (%s)", async (kind) => {
    const receipts: RefreshModelReceipt[] = [];
    let calls = 0;
    const policy = createRefreshModelPolicy({ primary, fallback, forceFallback: false, primaryQualityAttempts: 2, timeoutMs: 1000,
      createClient(model) {
        return { mode: "mesh", provider: model.provider, model: model.model, async generateJson(request) {
          calls++;
          if (kind !== "status-without-text") await request.validateResponse?.("{}");
          return { status: kind !== "wrong-model" ? "instructions_written" : "completed", mode: "mesh",
            provider: model.provider, model: kind === "wrong-model" ? "unexpected" : model.model, audit: {} };
        } };
      } });
    await expect(policy.forDocument("one", async (receipt) => { receipts.push(receipt); })
      .generateJson(input)).rejects.toThrow();
    expect(calls).toBe(1);
    expect(receipts[0]?.status).toBe("failed");
    expect(receipts[0]?.terminalFailure).toBe(true);
    if (kind === "wrong-model") expect(receipts[0]?.modelUsed).toBeNull();
    policy.restoreDocument("one", receipts);
    await expect(policy.forDocument("one", async () => {}).generateJson(input)).rejects.toThrow("terminal receipt");
    expect(calls).toBe(1);
  });

  it("should retry a quality refusal once on Gemini then fall back to Astra", async () => {
    const run = fixture(async () => "bad output");
    await expect(run.document("one").generateJson({ ...input,
      validateResponse() { throw new Error("Invalid profile extraction"); } })).rejects.toThrow("Invalid profile extraction");
    expect(run.calls).toEqual([primary.model, primary.model, fallback.model]);
    expect(run.receipts).toMatchObject([
      { modelUsed: primary, status: "quality-refused", attempt: 1, transition: "primary" },
      { modelUsed: primary, status: "quality-refused", attempt: 2, transition: "same-model-retry" },
      { modelUsed: fallback, status: "quality-refused", attempt: 3, transition: "fallback", fallbackReason: "quality" },
    ]);
  });

  it("should fall back without a Gemini retry when quality attempts is one", async () => {
    const run = fixture(async () => "bad output", false, undefined, 1);
    await expect(run.document("one").generateJson({ ...input,
      validateResponse() { throw new Error("Invalid JSON"); } })).rejects.toThrow("Invalid JSON");
    expect(run.calls).toEqual([primary.model, fallback.model]);
    expect(run.receipts).toMatchObject([
      { attempt: 1, transition: "primary", status: "quality-refused" },
      { attempt: 2, transition: "fallback", fallbackReason: "quality" },
    ]);
  });

  it("should try the primary first for a replayed document with a high stored attempt count", async () => {
    const run = fixture(async () => "{}");
    run.policy.restoreDocument("one", [
      { modelUsed: primary, status: "quality-refused", attempt: 1, transition: "primary", latencyMs: 1 },
      { modelUsed: primary, status: "quality-refused", attempt: 2, transition: "same-model-retry", latencyMs: 1 },
      { modelUsed: fallback, status: "failed", attempt: 3, transition: "fallback", fallbackReason: "quality",
        failureReason: "quota", latencyMs: 1 },
      ...[4, 5, 6].map((attempt) => ({ modelUsed: fallback, status: "failed" as const, attempt,
        transition: "fallback" as const, fallbackReason: "quota" as const, failureReason: "quota" as const, latencyMs: 1 })),
    ]);
    await run.document("one").generateJson(input);
    expect(run.calls).toEqual([primary.model]);
    expect(run.receipts).toMatchObject([{ modelUsed: primary, attempt: 7, status: "completed" }]);
  });

  it("should fall back for a replayed document when the primary is unavailable", async () => {
    const run = fixture(async (model) => {
      if (model === primary) throw Object.assign(new Error("quota"), { status: 429 });
      return "{}";
    });
    run.policy.restoreDocument("one", [{ modelUsed: fallback, status: "failed", attempt: 1, transition: "fallback",
      fallbackReason: "quota", failureReason: "quota", latencyMs: 1 }]);
    await run.document("one").generateJson(input);
    expect(run.calls).toEqual([primary.model, fallback.model]);
    expect(run.receipts[1]).toMatchObject({ modelUsed: fallback, fallbackReason: "quota", status: "completed" });
  });

  it("should restart the per-cycle quality budget for a replayed document", async () => {
    const run = fixture(async () => "bad output");
    run.policy.restoreDocument("one", [
      { modelUsed: primary, status: "quality-refused", attempt: 1, transition: "primary", latencyMs: 1 },
      { modelUsed: primary, status: "quality-refused", attempt: 2, transition: "same-model-retry", latencyMs: 1 },
    ]);
    await expect(run.document("one").generateJson({ ...input,
      validateResponse() { throw new Error("Invalid profile extraction"); } })).rejects.toThrow("Invalid profile extraction");
    expect(run.calls).toEqual([primary.model, primary.model, fallback.model]);
  });

  describe("halt signals", () => {
    const noRoute = Object.assign(new Error("No eligible route"), { name: "RoutePlanError", code: "no-route" });
    const quota = Object.assign(new Error("quota"), { status: 429 });
    const failing = (model: RefreshModel, primaryError: unknown) => {
      if (model === fallback) throw noRoute;
      if (primaryError) throw primaryError;
      return "{}";
    };

    it("should not halt on an unroutable fallback while the primary serves", async () => {
      const run = fixture(async (model) => {
        if (model === primary) return "bad output";
        throw noRoute;
      });
      const bad = { ...input, validateResponse() { throw new Error("Invalid"); } };
      for (const id of ["a", "b", "c", "d"]) await expect(run.document(id).generateJson(bad)).rejects.toThrow();
      expect(run.policy.fallbackUnroutable()).toBe(false);
      expect(run.policy.fallbackQuotaExhausted()).toBe(false);
      // Another document keeps being served by the primary.
      const ok = fixture(async (model) => failing(model, undefined));
      await ok.document("x").generateJson(input);
      expect(ok.calls).toEqual([primary.model]);
    });

    it("should keep serving new documents on the primary after the fallback went unroutable", async () => {
      let primaryDown = false;
      const run = fixture(async (model) => {
        if (model === fallback) throw noRoute;
        if (primaryDown) throw quota;
        return "{}";
      });
      primaryDown = true;
      await expect(run.document("a").generateJson(input)).rejects.toThrow();
      primaryDown = false;
      await run.document("b").generateJson(input);
      expect(run.policy.fallbackUnroutable()).toBe(false);
    });

    it("should halt when both the primary and the fallback are unavailable", async () => {
      const run = fixture(async (model) => { throw model === primary ? quota : noRoute; });
      for (const id of ["a", "b", "c"]) await expect(run.document(id).generateJson(input)).rejects.toThrow();
      expect(run.policy.fallbackUnroutable()).toBe(true);
    });

    it("should halt on fallback quota exhaustion only when the primary is also out", async () => {
      const run = fixture(async () => { throw quota; });
      for (const id of ["a", "b", "c"]) await expect(run.document(id).generateJson(input)).rejects.toThrow();
      expect(run.policy.fallbackQuotaExhausted()).toBe(true);
    });

    it("should halt under forced fallback when the fallback is unroutable", async () => {
      const run = fixture(async () => { throw noRoute; }, true);
      for (const id of ["a", "b", "c"]) await expect(run.document(id).generateJson(input)).rejects.toThrow();
      expect(run.policy.fallbackUnroutable()).toBe(true);
    });
  });

  it("should open the quota circuit after three distinct documents, not chunks", async () => {
    const run = fixture(async (model) => {
      if (model === primary) throw Object.assign(new Error("quota"), { status: 429 });
      return "{}";
    });
    for (const id of ["a", "a", "a", "b", "c", "d"]) await run.document(id).generateJson(input);
    expect(run.calls.filter((model) => model === primary.model)).toHaveLength(3);
    expect(run.receipts.at(-1)).toMatchObject({ fallbackReason: "circuit-open" });
  });

  it("should reset consecutive quota failures after a primary success", async () => {
    let primaryCalls = 0;
    const run = fixture(async (model) => {
      if (model === primary && ++primaryCalls !== 3) throw Object.assign(new Error("quota"), { status: 429 });
      return "{}";
    });
    for (const id of ["a", "b", "c", "d", "e", "f", "g"]) {
      await run.document(id).generateJson(input);
      run.policy.completeDocument(id);
    }
    expect(primaryCalls).toBe(6);
    expect(run.receipts.at(-1)?.fallbackReason).toBe("circuit-open");
  });

  it("should force fallback with a distinct durable policy identity", async () => {
    const run = fixture(async () => "{}", true);
    await run.document("one").generateJson(input);
    expect(run.calls).toEqual([fallback.model]);
    expect(run.receipts[0]?.fallbackReason).toBe("forced");
    expect(run.policy.policy).not.toBe(fixture(async () => "{}").policy.policy);
  });

  it("should count quota documents even when their first chunks succeed", async () => {
    let attempts = 0;
    const run = fixture(async (model) => {
      if (model === primary && ++attempts % 2 === 0) throw Object.assign(new Error("quota"), { status: 429 });
      return "{}";
    });
    for (const id of ["a", "b", "c"]) {
      await run.document(id).generateJson(input);
      await run.document(id).generateJson(input);
      run.policy.completeDocument(id);
    }
    await run.document("d").generateJson(input);
    expect(attempts).toBe(6);
    expect(run.receipts.at(-1)?.fallbackReason).toBe("circuit-open");
  });

  it("should propagate cycle cancellation without falling back", async () => {
    const controller = new AbortController();
    const run = fixture(async () => { controller.abort(); throw controller.signal.reason; }, false, controller.signal);
    await expect(run.document("one").generateJson(input)).rejects.toMatchObject({ name: "AbortError" });
    expect(run.calls).toEqual([primary.model]);
  });

  it("should declare the FALLBACK seat exhausted after three consecutive quota refusals",
    async () => {
      // The primary's circuit spares the cities behind it a call known to be
      // refused. Nothing covered the fallback: every remaining city of a
      // 528-city sweep paid its own 429, failed, and the sweep carried on.
      const run = fixture(async () => { throw Object.assign(new Error("limited"), { status: 429 }); });
      expect(run.policy.fallbackQuotaExhausted()).toBe(false);
      for (const id of ["a", "b"]) {
        await expect(run.document(id).generateJson(input)).rejects.toThrow("limited");
      }
      expect(run.policy.fallbackQuotaExhausted()).toBe(false);
      await expect(run.document("c").generateJson(input)).rejects.toThrow("limited");
      expect(run.policy.fallbackQuotaExhausted()).toBe(true);
    });

  it("should not confuse a transport failure of the fallback with a dry seat", async () => {
    const run = fixture(async () => { throw new Error("network"); });
    for (const id of ["a", "b", "c", "d"]) {
      await expect(run.document(id).generateJson(input)).rejects.toThrow("network");
    }
    expect(run.policy.fallbackQuotaExhausted()).toBe(false);
  });

  it("should declare the FALLBACK unroutable after three consecutive no-route refusals", async () => {
    // Preprod 2026-10-30/31: the fallback account needed re-authorization, every
    // fallback call failed in milliseconds with RoutePlanError no-route, and the
    // sweep still took 2 to 4 hours to extract nothing.
    const noRoute = Object.assign(new Error("No eligible route"), { name: "RoutePlanError", code: "no-route" });
    const run = fixture(async (model) => {
      if (model === primary) throw Object.assign(new Error("limited"), { status: 429 });
      throw noRoute;
    });
    for (const id of ["a", "b"]) {
      await expect(run.document(id).generateJson(input)).rejects.toBe(noRoute);
    }
    expect(run.policy.fallbackUnroutable()).toBe(false);
    await expect(run.document("c").generateJson(input)).rejects.toBe(noRoute);
    expect(run.policy.fallbackUnroutable()).toBe(true);
    expect(run.policy.fallbackQuotaExhausted()).toBe(false);
  });

  it("should declare a muse FALLBACK unroutable after three consecutive no-route refusals", async () => {
    // A muse seat that was never enrolled (or whose grant died) has no
    // eligible route: the sweep must stop on fallback-no-route instead of
    // paying a refused call for every remaining city.
    const museFallback: RefreshModel = { provider: "muse", model: "muse-wonder-1.0", effort: "low" };
    const noRoute = Object.assign(new Error("No eligible route"), { name: "RoutePlanError", code: "no-route" });
    const run = fixture(async (model) => {
      if (model === museFallback) throw noRoute;
      throw Object.assign(new Error("limited"), { status: 429 });
    }, false, undefined, 2, museFallback);
    for (const id of ["a", "b"]) {
      await expect(run.document(id).generateJson(input)).rejects.toBe(noRoute);
    }
    expect(run.policy.fallbackUnroutable()).toBe(false);
    await expect(run.document("c").generateJson(input)).rejects.toBe(noRoute);
    expect(run.policy.fallbackUnroutable()).toBe(true);
    expect(run.receipts.filter((receipt) => receipt.transition === "fallback")
      .every((receipt) => receipt.modelUsed?.provider === "muse"
        && receipt.modelUsed?.effort === "provider-default"
        && receipt.failureReason === "quota")).toBe(true);
  });

  it("should expose a sanitized failure code behind quota-class refusals", () => {
    const limited = Object.assign(new Error("limited"), { status: 429, retryAfterMs: 4200 });
    expect(refreshFailureCode(limited)).toBe("http-429");
    expect(refreshRetryAfterMs(new Error("x", { cause: limited }))).toBe(4200);
    expect(refreshFailureCode(Object.assign(new Error("none"), { name: "RoutePlanError", code: "no-route" }))).toBe("no-route");
    expect(refreshFailureCode(Object.assign(new Error("x"), { diagnostic: { reason: "reauth-required" } }))).toBe("reauth-required");
    const leaky = Object.assign(new Error("user@example.com token sk-abc"), { code: "user@example.com" });
    expect(refreshFailureCode(leaky)).toBe("unknown");
    expect(refreshFailureCode(new Error("boom"))).toBe("unknown");
    expect(refreshRetryAfterMs(new Error("boom"))).toBeUndefined();
  });

  it("should classify model unavailability without confusing it with transport or empty-output", () => {
    const unavailableCases: unknown[] = [
      Object.assign(new Error("limited"), { status: 429 }),
      Object.assign(new Error("limited"), { statusCode: 429 }),
      Object.assign(new Error("rate limited"), { code: "rate_limit" }),
      Object.assign(new Error("No eligible route"), { name: "RoutePlanError", code: "no-route" }),
      Object.assign(new Error("No eligible route"), { name: "RoutePlanError", code: "no-route",
        diagnostic: { code: "reauth-required" } }),
      Object.assign(new Error("No eligible route"), { name: "RoutePlanError", code: "no-route",
        diagnostic: { code: "cooldown" } }),
      Object.assign(new Error("account needs reauth"), { code: "reauth-required" }),
      Object.assign(new Error("halted"), { code: "fallback-no-route" }),
      Object.assign(new Error("wrapped"), { cause: Object.assign(new Error("x"), { code: "no-route" }) }),
    ];
    for (const error of unavailableCases) {
      expect(refreshFallbackReason(error)).toBe("quota");
      expect(isRefreshModelUnavailable(error)).toBe(true);
    }

    const emptyOutput = Object.assign(new Error("empty"), { code: "REFRESH_EMPTY_OUTPUT" });
    expect(refreshFallbackReason(emptyOutput)).toBe("empty-output");
    expect(isRefreshModelUnavailable(emptyOutput)).toBe(true);

    const documentOrTransportCases: [unknown, string][] = [
      [new DOMException("timeout", "TimeoutError"), "timeout"],
      [Object.assign(new Error("down"), { statusCode: 503 }), "transport"],
      [new TypeError("fetch failed"), "transport"],
      [new Error("Invalid profile extraction"), "transport"],
    ];
    for (const [error, reason] of documentOrTransportCases) {
      expect(refreshFallbackReason(error)).toBe(reason);
      expect(isRefreshModelUnavailable(error)).toBe(false);
    }
  });

  it("should reset the no-route streak when an extraction succeeds in between", async () => {
    const noRoute = Object.assign(new Error("No eligible route"), { code: "no-route" });
    let primaryUp = false;
    const run = fixture(async (model) => {
      if (model === primary) { if (primaryUp) return "{}"; throw new Error("down"); }
      throw noRoute;
    });
    for (const id of ["a", "b"]) {
      await expect(run.document(id).generateJson(input)).rejects.toBe(noRoute);
      run.policy.completeDocument(id);
    }
    primaryUp = true;
    await run.document("c").generateJson(input);
    run.policy.completeDocument("c");
    primaryUp = false;
    await expect(run.document("d").generateJson(input)).rejects.toBe(noRoute);
    expect(run.policy.fallbackUnroutable()).toBe(false);
  });

  it("should not confuse a plain transport failure of the fallback with no route", async () => {
    const run = fixture(async () => { throw new Error("network"); });
    for (const id of ["a", "b", "c", "d"]) {
      await expect(run.document(id).generateJson(input)).rejects.toThrow("network");
    }
    expect(run.policy.fallbackUnroutable()).toBe(false);
  });

  it.each([
    [Object.assign(new Error("x"), { code: "no-route" }), true],
    [Object.assign(new Error("x"), { cause: Object.assign(new Error("y"), { code: "no-route" }) }), true],
    [Object.assign(new Error("x"), { code: "unknown-model" }), false],
    [new TypeError("fetch failed"), false],
    [undefined, false],
  ])("should detect a no-route error on the error or its cause (%#)", (error, expected) => {
    expect(isRefreshNoRoute(error)).toBe(expected);
  });

  it("should forget a finished document, since one policy now spans 528 cities", async () => {
    // The attempt counter lives in the per-document entry. A finished document
    // whose entry is released starts from one again — which is the observable
    // proof that the map does not grow for four hours across 528 cities.
    const run = fixture(async () => "{}");
    await run.document("one").generateJson(input);
    expect(run.receipts.at(-1)).toMatchObject({ attempt: 1 });
    await run.document("one").generateJson(input);
    expect(run.receipts.at(-1)).toMatchObject({ attempt: 2 });

    run.policy.completeDocument("one");
    await run.document("one").generateJson(input);
    expect(run.receipts.at(-1)).toMatchObject({ attempt: 1 });
  });

  it("should stop after both transports fail", async () => {
    const run = fixture(async () => { throw new Error("network"); });
    await expect(run.document("one").generateJson(input)).rejects.toThrow("network");
    expect(run.calls).toEqual([primary.model, fallback.model]);
  });

  it("should not make another model call when durable receipt persistence fails", async () => {
    const run = fixture(async () => "{}");
    const client = run.policy.forDocument("one", async () => { throw new Error("store unavailable"); });
    await expect(client.generateJson(input)).rejects.toThrow("store unavailable");
    expect(run.calls).toEqual([primary.model]);
  });

  it("should not restore fallback affinity for an incomplete document in a new cycle", async () => {
    const initial = fixture(async (model) => {
      if (model === primary) throw Object.assign(new Error("quota"), { status: 429 });
      return "{}";
    });
    await initial.document("one").generateJson(input);
    const resumed = fixture(async () => "{}");
    resumed.policy.restoreDocument("one", initial.receipts);
    await resumed.document("one").generateJson(input);
    expect(resumed.calls).toEqual([primary.model]);
    expect(resumed.receipts[0]?.fallbackReason).toBeUndefined();
    await resumed.document("two").generateJson(input);
    expect(resumed.calls.at(-1)).toBe(primary.model);
  });

  it("should count new quota failures on documents resumed after primary-only chunks", async () => {
    const run = fixture(async (model) => {
      if (model === primary) throw Object.assign(new Error("quota"), { status: 429 });
      return "{}";
    });
    for (const id of ["a", "b", "c"]) {
      run.policy.restoreDocument(id, [{ modelUsed: primary, status: "completed", attempt: 1,
        transition: "primary", latencyMs: 1 }]);
      await run.document(id).generateJson(input);
      run.policy.completeDocument(id);
    }
    await run.document("d").generateJson(input);
    expect(run.calls.filter((model) => model === primary.model)).toHaveLength(3);
    expect(run.receipts.at(-1)?.fallbackReason).toBe("circuit-open");
  });

  it("should not fall back when the validated output cannot be written", async () => {
    let calls = 0;
    const policy = createRefreshModelPolicy({ primary, fallback, forceFallback: false, primaryQualityAttempts: 2, timeoutMs: 1000,
      createClient(model) {
        return { mode: "mesh", provider: model.provider, model: model.model,
          async generateJson(request) {
            calls++;
            await request.validateResponse?.("{}");
            throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
          } };
      } });
    await expect(policy.forDocument("one", async () => {}).generateJson(input)).rejects.toThrow("disk full");
    expect(calls).toBe(1);
  });
});
