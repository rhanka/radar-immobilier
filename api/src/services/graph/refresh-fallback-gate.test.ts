import type { TextJsonGenerationClient } from "@sentropic/engram";
import { describe, expect, it } from "vitest";

import { createRefreshFallbackGate, isRefreshFallbackCap, REFRESH_FALLBACK_CAP_CODE,
  refreshFallbackCapError, refreshFallbackGateOptions, type RefreshFallbackGate } from "./refresh-fallback-gate.js";
import { createRefreshModelPolicy, REFRESH_QUOTA_THRESHOLD, type RefreshModel,
  type RefreshModelReceipt } from "./refresh-model-policy.js";

const primary: RefreshModel = { provider: "openai", model: "gpt-6.2-astra", effort: "low" };
const fallback: RefreshModel = { provider: "gemini", model: "gemini-4-hydrogen", effort: "low" };
const input = { prompt: "Extract", schema: "{}", validateResponse: () => {} };
const quota = () => Object.assign(new Error("limited"), { status: 429 });
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A policy whose primary always answers `primaryAnswer()` and whose fallback is observable. */
function policyFixture(options: {
  gate?: RefreshFallbackGate; forceFallback?: boolean;
  primaryAnswer?: () => Promise<string>; fallbackAnswer?: () => Promise<string>;
} = {}) {
  const calls: string[] = [];
  const receipts: RefreshModelReceipt[] = [];
  const policy = createRefreshModelPolicy({ primary, fallback, forceFallback: options.forceFallback ?? false,
    primaryQualityAttempts: 1, timeoutMs: 1_000,
    ...(options.gate ? { fallbackGate: options.gate } : {}),
    createClient(model): TextJsonGenerationClient {
      return { mode: "mesh", provider: model.provider, model: model.model, async generateJson(request) {
        calls.push(model.model);
        const text = model === primary
          ? await (options.primaryAnswer ?? (async () => { throw quota(); }))()
          : await (options.fallbackAnswer ?? (async () => "{}"))();
        await request.validateResponse?.(text);
        return { status: "completed", mode: "mesh", provider: model.provider, model: model.model, audit: {} };
      } };
    } });
  const generate = (id: string, unit?: string) =>
    policy.forDocument(id, async (receipt) => { receipts.push(receipt); }, undefined, unit).generateJson(input);
  return { policy, generate, calls, receipts };
}
const fallbackCalls = (calls: readonly string[]) => calls.filter((model) => model === fallback.model).length;

describe("refresh fallback gate", () => {
  it("should limit nothing when no knob is set", async () => {
    const gate = createRefreshFallbackGate();
    for (let index = 0; index < 50; index++) expect(gate.admit(`doc-${index}`)).toBe(true);
    expect(gate.wouldRefuse("another")).toBe(false);
    let active = 0;
    let peak = 0;
    await Promise.all(Array.from({ length: 5 }, () => gate.run(async () => {
      active++; peak = Math.max(peak, active); await tick(); active--;
    })));
    expect(peak).toBe(5);
    expect(gate.stats()).toEqual({ maxDocuments: null, concurrency: null, documents: 0, refused: 0, peakInFlight: 5 });
  });

  it("should give a slot to N distinct documents and refuse the next one", () => {
    const gate = createRefreshFallbackGate({ maxDocuments: 2 });
    expect(gate.admit("a")).toBe(true);
    expect(gate.admit("b")).toBe(true);
    expect(gate.wouldRefuse("c")).toBe(true);
    expect(gate.admit("c")).toBe(false);
    expect(gate.admit("c")).toBe(false);
    expect(gate.admit("d")).toBe(false);
    // A document keeps its slot for every later fallback call of the run.
    expect(gate.wouldRefuse("a")).toBe(false);
    expect(gate.admit("a")).toBe(true);
    expect(gate.stats()).toMatchObject({ maxDocuments: 2, documents: 2, refused: 2 });
  });

  it("should not count a read-only probe as a slot", () => {
    const gate = createRefreshFallbackGate({ maxDocuments: 1 });
    expect(gate.wouldRefuse("a")).toBe(false);
    expect(gate.wouldRefuse("b")).toBe(false);
    expect(gate.stats()).toMatchObject({ documents: 0, refused: 0 });
  });

  it("should run fallback calls one at a time when concurrency is 1", async () => {
    const gate = createRefreshFallbackGate({ concurrency: 1 });
    let active = 0;
    let peak = 0;
    const order: number[] = [];
    await Promise.all([1, 2, 3, 4].map((id) => gate.run(async () => {
      active++; peak = Math.max(peak, active);
      await tick();
      order.push(id);
      active--;
    })));
    expect(peak).toBe(1);
    expect(order).toEqual([1, 2, 3, 4]);
    expect(gate.stats().peakInFlight).toBe(1);
  });

  it("should free its place when a call fails", async () => {
    const gate = createRefreshFallbackGate({ concurrency: 1 });
    await expect(gate.run(async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    await expect(gate.run(async () => "next")).resolves.toBe("next");
  });

  it("should let an aborted waiter leave the queue without leaking a place", async () => {
    const gate = createRefreshFallbackGate({ concurrency: 1 });
    let release: () => void = () => {};
    const first = gate.run(() => new Promise<void>((resolve) => { release = resolve; }));
    const controller = new AbortController();
    let waiterRan = false;
    const waiter = gate.run(async () => { waiterRan = true; }, controller.signal);
    controller.abort(new DOMException("act timeout", "TimeoutError"));
    await expect(waiter).rejects.toMatchObject({ name: "TimeoutError" });
    release();
    await first;
    expect(waiterRan).toBe(false);
    await expect(gate.run(async () => "after")).resolves.toBe("after");
    expect(gate.stats().peakInFlight).toBe(1);
  });

  it("should refuse a call whose request is already aborted", async () => {
    const gate = createRefreshFallbackGate({ concurrency: 1 });
    let ran = false;
    await expect(gate.run(async () => { ran = true; }, AbortSignal.abort(new Error("stopped"))))
      .rejects.toThrow("stopped");
    expect(ran).toBe(false);
  });

  it("should read both knobs from the environment, both optional", () => {
    expect(refreshFallbackGateOptions({})).toEqual({});
    expect(refreshFallbackGateOptions({ REFRESH_FALLBACK_MAX_DOCUMENTS: "10" })).toEqual({ maxDocuments: 10 });
    expect(refreshFallbackGateOptions({ REFRESH_FALLBACK_CONCURRENCY: "1" })).toEqual({ concurrency: 1 });
    expect(refreshFallbackGateOptions({ REFRESH_FALLBACK_MAX_DOCUMENTS: "10", REFRESH_FALLBACK_CONCURRENCY: "1" }))
      .toEqual({ maxDocuments: 10, concurrency: 1 });
  });

  it.each(["0", "-1", "1.5", "abc", "", " ", "100001"])(
    "should refuse REFRESH_FALLBACK_MAX_DOCUMENTS=%j at startup", (value) => {
      expect(() => refreshFallbackGateOptions({ REFRESH_FALLBACK_MAX_DOCUMENTS: value }))
        .toThrow("REFRESH_FALLBACK_MAX_DOCUMENTS must be an integer from 1 to 100000");
    });

  it.each(["0", "-1", "2.5", "abc", "", "17"])(
    "should refuse REFRESH_FALLBACK_CONCURRENCY=%j at startup", (value) => {
      expect(() => refreshFallbackGateOptions({ REFRESH_FALLBACK_CONCURRENCY: value }))
        .toThrow("REFRESH_FALLBACK_CONCURRENCY must be an integer from 1 to 16");
    });

  it("should recognise the cap error on a cause chain, and nothing else", () => {
    expect(refreshFallbackCapError()).toMatchObject({ code: REFRESH_FALLBACK_CAP_CODE });
    expect(isRefreshFallbackCap(refreshFallbackCapError())).toBe(true);
    expect(isRefreshFallbackCap(new Error("wrapped", { cause: refreshFallbackCapError() }))).toBe(true);
    expect(isRefreshFallbackCap(quota())).toBe(false);
    expect(isRefreshFallbackCap(undefined)).toBe(false);
  });
});

describe("refresh model policy with a fallback gate", () => {
  it("should defer the document over the cap with no fallback call", async () => {
    const gate = createRefreshFallbackGate({ maxDocuments: 2 });
    const run = policyFixture({ gate });
    await run.generate("a");
    await run.generate("b");
    expect(fallbackCalls(run.calls)).toBe(2);
    const before = run.calls.length;

    await expect(run.generate("c")).rejects.toMatchObject({ code: REFRESH_FALLBACK_CAP_CODE });

    // The primary was asked (it may have served the document); the fallback was not.
    expect(run.calls.slice(before)).toEqual([primary.model]);
    expect(fallbackCalls(run.calls)).toBe(2);
    // No fallback receipt for the capped document: only the refused primary call.
    expect(run.receipts.filter((receipt) => receipt.transition === "fallback")).toHaveLength(2);
    expect(run.receipts.at(-1)).toMatchObject({ transition: "primary", status: "failed", failureReason: "quota" });
    expect(gate.stats()).toMatchObject({ documents: 2, refused: 1 });
  });

  it("should never halt extraction because the cap is reached", async () => {
    const gate = createRefreshFallbackGate({ maxDocuments: 1 });
    const run = policyFixture({ gate });
    await run.generate("a");
    // Far more capped documents than the quota/no-route streak threshold.
    for (let index = 0; index < REFRESH_QUOTA_THRESHOLD * 3; index++) {
      await expect(run.generate(`capped-${index}`)).rejects.toMatchObject({ code: REFRESH_FALLBACK_CAP_CODE });
    }
    expect(run.policy.fallbackQuotaExhausted()).toBe(false);
    expect(run.policy.fallbackUnroutable()).toBe(false);
    expect(fallbackCalls(run.calls)).toBe(1);
  });

  it("should keep serving documents on the primary once the cap is reached", async () => {
    const gate = createRefreshFallbackGate({ maxDocuments: 1 });
    let primaryUp = false;
    const run = policyFixture({ gate, primaryAnswer: async () => { if (!primaryUp) throw quota(); return "{}"; } });
    await run.generate("a");
    await expect(run.generate("b")).rejects.toMatchObject({ code: REFRESH_FALLBACK_CAP_CODE });
    primaryUp = true;
    await expect(run.generate("c")).resolves.toMatchObject({ status: "completed", model: primary.model });
    expect(run.policy.fallbackCapDefers("d")).toBe(false);
    expect(fallbackCalls(run.calls)).toBe(1);
  });

  it("should keep the slot of a document for its later chunks", async () => {
    const gate = createRefreshFallbackGate({ maxDocuments: 1 });
    const run = policyFixture({ gate });
    await run.generate("a");
    await run.generate("a");
    await run.generate("a");
    expect(fallbackCalls(run.calls)).toBe(3);
    expect(gate.stats()).toMatchObject({ documents: 1, refused: 0 });
  });

  it("should share ONE document counter between detection (B) and classification (C)", async () => {
    const gate = createRefreshFallbackGate({ maxDocuments: 2 });
    const detection = policyFixture({ gate });
    const classification = policyFixture({ gate });

    await detection.generate("doc-a");
    // The acts of doc-a ride on the slot its extraction already holds.
    await classification.generate("act-1", "doc-a");
    await classification.generate("act-2", "doc-a");
    expect(gate.stats().documents).toBe(1);
    // An act of another document takes the second and last slot.
    await classification.generate("act-3", "doc-b");
    expect(gate.stats().documents).toBe(2);

    // The cap is now spent for BOTH policies.
    await expect(detection.generate("doc-c")).rejects.toMatchObject({ code: REFRESH_FALLBACK_CAP_CODE });
    await expect(classification.generate("act-4", "doc-c")).rejects.toMatchObject({ code: REFRESH_FALLBACK_CAP_CODE });
    // ...while admitted documents keep being served on either side.
    await classification.generate("act-5", "doc-b");
    await detection.generate("doc-b");

    expect(fallbackCalls(detection.calls)).toBe(2);
    expect(fallbackCalls(classification.calls)).toBe(4);
    expect(gate.stats()).toMatchObject({ documents: 2, refused: 1 });
  });

  it("should charge an act with no source document to itself", async () => {
    const gate = createRefreshFallbackGate({ maxDocuments: 1 });
    const classification = policyFixture({ gate });
    await classification.generate("act-1");
    await expect(classification.generate("act-2")).rejects.toMatchObject({ code: REFRESH_FALLBACK_CAP_CODE });
  });

  it("should keep fallback calls of B and C one at a time when concurrency is 1", async () => {
    const gate = createRefreshFallbackGate({ concurrency: 1 });
    let active = 0;
    let peak = 0;
    const fallbackAnswer = async () => {
      active++; peak = Math.max(peak, active);
      await tick(); await tick();
      active--;
      return "{}";
    };
    const detection = policyFixture({ gate, fallbackAnswer });
    const classification = policyFixture({ gate, fallbackAnswer });
    await Promise.all([detection.generate("doc-a"), classification.generate("act-1"),
      classification.generate("act-2"), classification.generate("act-3")]);
    expect(peak).toBe(1);
    expect(gate.stats().peakInFlight).toBe(1);
    expect(fallbackCalls(detection.calls) + fallbackCalls(classification.calls)).toBe(4);
  });

  it("should not limit primary calls with the fallback concurrency", async () => {
    const gate = createRefreshFallbackGate({ concurrency: 1 });
    let active = 0;
    let peak = 0;
    const run = policyFixture({ gate, primaryAnswer: async () => {
      active++; peak = Math.max(peak, active); await tick(); active--; return "{}";
    } });
    await Promise.all([run.generate("a"), run.generate("b"), run.generate("c")]);
    expect(peak).toBe(3);
    expect(gate.stats().peakInFlight).toBe(0);
  });

  it("should behave exactly as without a gate when no knob is set", async () => {
    const scenario = async (gate?: RefreshFallbackGate) => {
      const run = policyFixture(gate ? { gate } : {});
      for (let index = 0; index < 12; index++) await run.generate(`doc-${index}`);
      return { calls: run.calls, policy: run.policy.policy,
        receipts: run.receipts.map(({ latencyMs: _latencyMs, ...receipt }) => receipt),
        defers: run.policy.fallbackCapDefers("another") };
    };
    const without = await scenario();
    const unset = await scenario(createRefreshFallbackGate(refreshFallbackGateOptions({})));
    expect(unset).toEqual(without);
    expect(without.defers).toBe(false);
    expect(fallbackCalls(without.calls)).toBe(12);
  });

  it("should keep the cap out of the durable policy identity", () => {
    const capped = policyFixture({ gate: createRefreshFallbackGate({ maxDocuments: 10, concurrency: 1 }) });
    expect(capped.policy.policy).toBe(policyFixture().policy.policy);
  });

  it("should pre-defer only a document known to go straight to the fallback", async () => {
    const gate = createRefreshFallbackGate({ maxDocuments: REFRESH_QUOTA_THRESHOLD });
    const run = policyFixture({ gate });
    // Primary circuit closed: an unknown document may still be served by the primary.
    expect(run.policy.fallbackCapDefers("unknown")).toBe(false);
    for (let index = 0; index < REFRESH_QUOTA_THRESHOLD; index++) await run.generate(`doc-${index}`);
    // Circuit open AND cap spent: a new document is deferred before any call...
    expect(run.policy.fallbackCapDefers("next")).toBe(true);
    // ...an admitted one is not.
    expect(run.policy.fallbackCapDefers("doc-0")).toBe(false);
    const before = run.calls.length;
    await expect(run.generate("next")).rejects.toMatchObject({ code: REFRESH_FALLBACK_CAP_CODE });
    // Circuit open: not even the primary is called for the capped document.
    expect(run.calls).toHaveLength(before);
  });

  it("should pre-defer under forced fallback only, not for a restored fallback history", async () => {
    const forced = policyFixture({ gate: createRefreshFallbackGate({ maxDocuments: 1 }), forceFallback: true });
    expect(forced.policy.fallbackCapDefers("a")).toBe(false);
    await forced.generate("a");
    expect(forced.policy.fallbackCapDefers("b")).toBe(true);

    const gate = createRefreshFallbackGate({ maxDocuments: 1 });
    const resumed = policyFixture({ gate, primaryAnswer: async () => "{}" });
    gate.admit("other");
    resumed.policy.restoreDocument("restored", [{ modelUsed: primary, status: "failed", attempt: 1,
      transition: "primary", failureReason: "quota", latencyMs: 1 }]);
    // Replay: stored fallback history no longer sends the document straight to the fallback.
    expect(resumed.policy.fallbackCapDefers("restored")).toBe(false);
    // A document restored WITHOUT a fallback affinity still belongs to the primary.
    resumed.policy.restoreDocument("clean", []);
    expect(resumed.policy.fallbackCapDefers("clean")).toBe(false);
  });

  it("should count pre-deferred documents in refused stats only", async () => {
    const gate = createRefreshFallbackGate({ maxDocuments: 1 });
    const run = policyFixture({ gate, forceFallback: true });
    await run.generate("a");
    expect(gate.stats()).toMatchObject({ documents: 1, refused: 0 });
    // A read-only probe never counts.
    expect(gate.wouldRefuse("b")).toBe(true);
    expect(gate.stats()).toMatchObject({ documents: 1, refused: 0 });
    // A pre-deferred document counts once, stats only.
    expect(run.policy.fallbackCapDefers("b")).toBe(true);
    expect(gate.stats()).toMatchObject({ documents: 1, refused: 1 });
    expect(run.policy.fallbackCapDefers("b")).toBe(true);
    expect(gate.stats()).toMatchObject({ documents: 1, refused: 1 });
    expect(run.policy.fallbackCapDefers("c")).toBe(true);
    expect(gate.stats()).toMatchObject({ documents: 1, refused: 2 });
    // An admitted document is never counted as refused.
    expect(run.policy.fallbackCapDefers("a")).toBe(false);
    expect(gate.stats()).toMatchObject({ documents: 1, refused: 2 });
  });
});
