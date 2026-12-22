import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import type { TextJsonGenerationClient } from "@sentropic/engram";

import { refreshFallbackCapError, type RefreshFallbackGate } from "./refresh-fallback-gate.js";
import type { RefreshProvider } from "./refresh-mesh.js";
import type { RefreshProfileChunk } from "./refresh-profile.js";
import { refreshVerificationActs, verifyRefreshProfile,
  type RefreshVerificationSummary } from "./refresh-verification.js";

export interface RefreshModel {
  readonly provider: RefreshProvider;
  readonly model: string;
  readonly effort: string;
}
export type RefreshFallbackReason = "quota" | "timeout" | "empty-output" | "transport" | "quality" | "forced" | "circuit-open";
export type RefreshModelTransition = "primary" | "same-model-retry" | "fallback" | "verification";
export interface RefreshModelReceipt {
  readonly modelUsed: RefreshModel | null;
  readonly status: "completed" | "failed" | "quality-refused";
  /** One-based model invocation number for this document. */
  readonly attempt: number;
  /** Distinguishes extraction retries, fallback, and verification. */
  readonly transition: RefreshModelTransition;
  readonly fallbackReason?: RefreshFallbackReason;
  readonly failureReason?: RefreshFallbackReason;
  /** Sanitized raw cause behind failureReason (e.g. http-429, no-route); never message text. */
  readonly failureCode?: string;
  /** Retry-After hint (ms) carried by the failing error or its causes. */
  readonly retryAfterMs?: number;
  /** Sanitized error + cause chain (max 4 levels) of a failed receipt; never headers, bodies, tokens or labels. */
  readonly failureDetail?: readonly RefreshFailureDetail[];
  readonly terminalFailure?: true;
  readonly latencyMs: number;
  readonly verification?: RefreshVerificationSummary;
}
export interface RefreshModelPolicyOptions {
  readonly primary: RefreshModel;
  readonly fallback: RefreshModel;
  readonly verification?: RefreshModel;
  readonly forceFallback: boolean;
  readonly primaryQualityAttempts: number;
  readonly timeoutMs: number;
  /**
   * Default document identity shown to the verifier, as the benchmark's
   * identity line does. A whole-list sweep shares ONE policy instance across
   * every city — that is what carries the quota circuit from one city to the
   * next — so the city is normally passed per call to `verify` instead.
   */
  readonly citySlug?: string;
  readonly signal?: AbortSignal;
  /**
   * Run-wide limiter of the fallback route: a per-run cap of documents and a
   * limit of in-flight calls. The SAME instance is given to every policy of a
   * run (detection and classification), which is what makes both limits shared.
   * It is deliberately absent from the `policy` identity string: a change of
   * cap must not orphan the durable run states keyed on it.
   */
  readonly fallbackGate?: RefreshFallbackGate;
  readonly createClient: (model: RefreshModel, signal: AbortSignal) => TextJsonGenerationClient;
}
export interface RefreshDocumentModels {
  readonly policy: string;
  readonly maximumAttempts: number;
  /**
   * `fallbackUnit` names the DOCUMENT a fallback call is charged to in the
   * run-wide fallback cap. It defaults to `docSha`; classification passes the
   * source document of the act, so the acts of one document share one slot.
   */
  forDocument(docSha: string, record: (receipt: RefreshModelReceipt) => Promise<void>, signal?: AbortSignal,
    fallbackUnit?: string): TextJsonGenerationClient;
  verify(input: RefreshProfileChunk, maxOutputTokens: number,
    record: (receipt: RefreshModelReceipt) => Promise<void>,
    citySlug?: string): Promise<RefreshProfileChunk>;
  completeDocument(docSha: string): void;
  restoreDocument(docSha: string, receipts: readonly RefreshModelReceipt[]): void;
  /**
   * The FALLBACK has refused N documents in a row on quota. The primary has a
   * circuit that spares the cities behind it a call known to be refused; the
   * fallback had none, so every remaining city of a 528-city sweep paid a 429,
   * failed, and the sweep carried on to the next one. A caller that sees this
   * must stop extracting and say so.
   */
  fallbackQuotaExhausted(): boolean;
  /**
   * The FALLBACK has had no eligible route (`RoutePlanError` `no-route`: its
   * account needs re-authorization or re-enrollment) for N documents in a row
   * with no extraction succeeding in between. Unlike a dry seat this does not
   * heal within a run, so a caller that sees it must stop extracting.
   */
  fallbackUnroutable(): boolean;
  /**
   * True when this document is already known to go STRAIGHT to the fallback
   * (forced, primary circuit open, or a fallback affinity restored from an
   * earlier cycle) and the run-wide fallback cap has no slot left for it. The
   * caller defers it before reserving or sending anything. A document the
   * primary may still serve is never refused here.
   */
  fallbackCapDefers(docSha: string, fallbackUnit?: string): boolean;
}

/** Consecutive documents refused on quota before a seat is declared exhausted. */
export const REFRESH_QUOTA_THRESHOLD = 3;

const AVAILABILITY_REASON_PATTERN = /quota|rate.limit|no_active_account|no-active-account|usage_limit|cooldown|reauth|reenroll|re-enroll|fallback-no-route|fallback-quota-exhausted/i;

/** Inspect only for classification; never emit upstream messages or response bodies. */
export function refreshFallbackReason(error: unknown, seen = new Set<unknown>()): RefreshFallbackReason {
  if (!error || typeof error !== "object" || seen.has(error)) return "transport";
  seen.add(error);
  const record = error as Record<string, unknown>;
  const diagnostic = record["diagnostic"] && typeof record["diagnostic"] === "object"
    ? record["diagnostic"] as Record<string, unknown> : {};
  const tokens = [record["code"], record["reason"], record["message"], diagnostic["code"], diagnostic["reason"]]
    .filter((v) => typeof v === "string").join(" ");
  if (record["statusCode"] === 429 || record["status"] === 429
    || record["code"] === "no-route"
    || AVAILABILITY_REASON_PATTERN.test(tokens)) return "quota";
  if (record["name"] === "TimeoutError" || record["name"] === "AbortError") return "timeout";
  if (record["code"] === "REFRESH_EMPTY_OUTPUT") return "empty-output";
  if (record["cause"]) return refreshFallbackReason(record["cause"], seen);
  return "transport";
}

const FAILURE_CODE_PATTERN = /^[a-z0-9_.:-]{1,64}$/i;

export interface RefreshFailureDetail {
  readonly name?: string;
  readonly code?: string;
  readonly status?: number;
  readonly message?: string;
}

function sanitizeDetailText(value: string, max: number): string {
  return value
    .replace(/Bearer\s+\S+/gi, "Bearer <redacted>")
    .replace(/[A-Za-z0-9._+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g, "<email>")
    .replace(/[A-Za-z0-9_-]{24,}/g, "<redacted>")
    .slice(0, max);
}

/**
 * Sanitized view of an error and its cause chain (max 4 levels): name, code,
 * status and a truncated, redacted message. Diagnostic only; no headers/bodies.
 */
export function refreshFailureDetail(error: unknown): RefreshFailureDetail[] {
  const out: RefreshFailureDetail[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (out.length < 4 && current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const record = current as Record<string, unknown>;
    const status = record["status"] ?? record["statusCode"];
    out.push({
      ...(typeof record["name"] === "string" ? { name: sanitizeDetailText(record["name"], 80) } : {}),
      ...(typeof record["code"] === "string" ? { code: sanitizeDetailText(record["code"], 80) } : {}),
      ...(typeof status === "number" && Number.isInteger(status) ? { status } : {}),
      ...(typeof record["message"] === "string" ? { message: sanitizeDetailText(record["message"], 200) } : {}),
    });
    current = record["cause"];
  }
  if (out.length === 0 && error !== undefined && error !== null) {
    out.push({ message: sanitizeDetailText(String(error), 200) });
  }
  return out;
}

/**
 * Sanitized raw cause of a failure, from the same error walk as
 * refreshFallbackReason: first short token among status/statusCode, code,
 * diagnostic.code, diagnostic.reason, reason. Never message text or bodies.
 */
export function refreshFailureCode(error: unknown, seen = new Set<unknown>()): string {
  if (!error || typeof error !== "object" || seen.has(error)) return "unknown";
  seen.add(error);
  const record = error as Record<string, unknown>;
  const diagnostic = record["diagnostic"] && typeof record["diagnostic"] === "object"
    ? record["diagnostic"] as Record<string, unknown> : {};
  for (const status of [record["status"], record["statusCode"]]) {
    if (typeof status === "number" && Number.isInteger(status) && status > 0) return `http-${status}`;
  }
  for (const value of [record["code"], diagnostic["code"], diagnostic["reason"], record["reason"]]) {
    if (typeof value === "string" && FAILURE_CODE_PATTERN.test(value)) return value;
  }
  return record["cause"] ? refreshFailureCode(record["cause"], seen) : "unknown";
}

/** Retry-After hint (ms) on the error or its cause chain, if any. */
export function refreshRetryAfterMs(error: unknown, seen = new Set<unknown>()): number | undefined {
  if (!error || typeof error !== "object" || seen.has(error)) return undefined;
  seen.add(error);
  const value = (error as Record<string, unknown>)["retryAfterMs"];
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  return refreshRetryAfterMs((error as Record<string, unknown>)["cause"], seen);
}

/** True when the mesh found no eligible account at all, on the error or its cause chain. */
export function isRefreshNoRoute(error: unknown, seen = new Set<unknown>()): boolean {
  if (!error || typeof error !== "object" || seen.has(error)) return false;
  seen.add(error);
  const record = error as Record<string, unknown>;
  if (record["code"] === "no-route") return true;
  return record["cause"] ? isRefreshNoRoute(record["cause"], seen) : false;
}

/**
 * True when the failure is a model-side unavailability or empty-output failure
 * (quota, rate limit, RoutePlanError no-route / cooldown, reauth-required,
 * fallback halt, empty model output) rather than a defect of the document
 * itself. These refusals must never count toward document abandonment.
 */
export function isRefreshModelUnavailable(error: unknown): boolean {
  if (isRefreshNoRoute(error)) return true;
  const reason = refreshFallbackReason(error);
  return reason === "quota" || reason === "empty-output";
}

/** One instance per cycle. A fallback sticks to its document after any model switch. */
export function createRefreshModelPolicy(options: RefreshModelPolicyOptions): RefreshDocumentModels {
  let consecutiveQuotaDocuments = 0;
  let consecutiveFallbackQuota = 0;
  let consecutiveFallbackNoRoute = 0;
  if (!Number.isInteger(options.primaryQualityAttempts) || options.primaryQualityAttempts < 1) {
    throw new Error("Refresh primary quality attempts must be positive");
  }
  let circuitOpen = false;
  // The primary is out for the cycle: forced off, or its quota circuit is open.
  const primaryUnavailable = () => options.forceFallback || circuitOpen;
  const documents = new Map<string, {
    reason?: RefreshFallbackReason; counted: boolean; terminal?: boolean; attempts: number; primaryQualityCalls: number;
  }>();
  return {
    policy: JSON.stringify({ version: 3, primary: options.primary, fallback: options.fallback,
      verification: options.verification ?? null, verificationContract: "v101b-removal-only-v3",
      primaryQualityAttempts: options.primaryQualityAttempts, forceFallback: options.forceFallback,
      quotaThreshold: REFRESH_QUOTA_THRESHOLD }),
    maximumAttempts: options.primaryQualityAttempts + 1 + (options.verification ? 1 : 0),
    async verify(input, maxOutputTokens, record, citySlug) {
      const identity = citySlug ?? options.citySlug;
      const selected = documents.get(input.chunk.docSha);
      if (!options.verification || selected?.reason) return input;
      if (!selected) throw new Error("Refresh verification requires an accepted primary extraction");
      options.signal?.throwIfAborted();
      // No act to judge: the benchmark makes no call in this case, so neither does the runtime.
      // The receipt still names the skip, with no model and no attempt consumed.
      if (refreshVerificationActs(input.extraction).length === 0) {
        await record({ modelUsed: null, status: "completed", attempt: selected.attempts,
          transition: "verification", latencyMs: 0,
          verification: { status: "skipped-no-acts", acts: 0, removed: 0, unknown_ids: 0,
            kept_no_valid_decision: 0, supported_ungrounded: 0, contradicting_excerpt_ungrounded: 0 } });
        options.signal?.throwIfAborted();
        return input;
      }
      const model = options.verification;
      const attempt = ++selected.attempts;
      const startedAt = Date.now();
      const controller = new AbortController();
      const abort = () => controller.abort(options.signal?.reason);
      options.signal?.addEventListener("abort", abort, { once: true });
      const timeout = setTimeout(() => controller.abort(new DOMException("Refresh verification timeout", "TimeoutError")),
        options.timeoutMs);
      let rejectDeadline: () => void = () => {};
      const deadline = new Promise<never>((_resolve, reject) => {
        rejectDeadline = () => reject(controller.signal.reason);
        controller.signal.addEventListener("abort", rejectDeadline, { once: true });
      });
      let output = input;
      let summary: RefreshVerificationSummary = { status: "failed" };
      let modelUsed: RefreshModel | null = model;
      let failureReason: RefreshFallbackReason | undefined;
      let failureCode: string | undefined;
      let retryAfterMs: number | undefined;
      let failureDetail: RefreshFailureDetail[] | undefined;
      try {
        const verified = await Promise.race([deadline, verifyRefreshProfile(input, {
          client: options.createClient(model, controller.signal), model, signal: controller.signal, maxOutputTokens,
          ...(identity ? { citySlug: identity } : {}),
        })]);
        output = verified.output;
        summary = verified.summary;
      } catch (error) {
        failureReason = error instanceof SyntaxError ? "quality" : refreshFallbackReason(error);
        failureCode = refreshFailureCode(error);
        retryAfterMs = refreshRetryAfterMs(error);
        failureDetail = refreshFailureDetail(error);
        if (error && typeof error === "object" && "code" in error && error.code === "REFRESH_MODEL_MISMATCH") modelUsed = null;
      } finally {
        clearTimeout(timeout);
        options.signal?.removeEventListener("abort", abort);
        controller.signal.removeEventListener("abort", rejectDeadline);
      }
      // A failed verifier keeps the accepted extraction. Storage failures and cycle cancellation
      // still stop the run; neither may masquerade as a completed durable chunk.
      await record({ modelUsed, status: summary.status === "completed" ? "completed" : "failed",
        attempt, transition: "verification", latencyMs: Date.now() - startedAt, verification: summary,
        ...(failureReason ? { failureReason, ...(failureCode ? { failureCode } : {}), ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          ...(failureDetail?.length ? { failureDetail } : {}) } : {}) });
      options.signal?.throwIfAborted();
      return output;
    },
    // A dry fallback stops only the fallback route while the primary still
    // serves: the cycle-level halt needs BOTH routes out.
    fallbackQuotaExhausted() {
      return primaryUnavailable() && consecutiveFallbackQuota >= REFRESH_QUOTA_THRESHOLD;
    },
    fallbackUnroutable() {
      return primaryUnavailable() && consecutiveFallbackNoRoute >= REFRESH_QUOTA_THRESHOLD;
    },
    fallbackCapDefers(docSha, fallbackUnit) {
      if (!options.fallbackGate) return false;
      const known = documents.get(docSha);
      const straightToFallback = known ? known.reason !== undefined : options.forceFallback || circuitOpen;
      const unit = fallbackUnit ?? docSha;
      if (straightToFallback && options.fallbackGate.wouldRefuse(unit)) {
        options.fallbackGate.notePredeferred(unit);
        return true;
      }
      return false;
    },
    completeDocument(docSha) {
      const document = documents.get(docSha);
      if (document && !document.reason) consecutiveQuotaDocuments = 0;
      // One policy instance now spans a whole 528-city sweep. A finished
      // document's entry has no further use, and an unbounded map is the kind
      // of slow growth that only shows up in a four-hour process.
      documents.delete(docSha);
    },
    restoreDocument(docSha, receipts) {
      const extractionReceipts = receipts.filter((receipt) => receipt.transition !== "verification");
      // Replay: stored history (earlier fallback, failures, quality refusals)
      // must NOT skip the primary. Whether Astra or the fallback is available
      // is unknown in a new cycle, so the document tries the primary first
      // and falls through to the fallback inside this cycle. The quality
      // budget (primaryQualityAttempts) is counted per cycle, not restored.
      documents.set(docSha, { counted: false,
        terminal: extractionReceipts.some((receipt) => receipt.terminalFailure), attempts: receipts.length, primaryQualityCalls: 0 });
    },
    forDocument(docSha, record, signal, fallbackUnit) {
      const requestSignal = AbortSignal.any([...(options.signal ? [options.signal] : []), ...(signal ? [signal] : [])]);
      let document = documents.get(docSha);
      if (!document) {
        document = { counted: false, attempts: 0, primaryQualityCalls: 0,
          ...(options.forceFallback ? { reason: "forced" as const }
            : circuitOpen ? { reason: "circuit-open" as const } : {}) };
        documents.set(docSha, document);
      }
      const selected = document;
      return {
        mode: "mesh",
        provider: options.primary.provider,
        model: options.primary.model,
        async generateJson(input) {
          requestSignal.throwIfAborted();
          if (selected.terminal) throw Object.assign(new Error("Refresh document has a terminal receipt"),
            { code: "REFRESH_TERMINAL_STATE" });
          const { outputPath, ...generationInput } = input;
          const attempt = async (model: RefreshModel, transition: RefreshModelTransition,
            fallbackReason?: RefreshFallbackReason) => {
            requestSignal.throwIfAborted();
            const attemptNumber = ++selected.attempts;
            const controller = new AbortController();
            const abort = () => controller.abort(requestSignal.reason);
            requestSignal.addEventListener("abort", abort, { once: true });
            const timeout = setTimeout(() => controller.abort(new DOMException("Refresh model timeout", "TimeoutError")),
              options.timeoutMs);
            let qualityRefused = false;
            let responseValidated = false;
            let terminalFailure = false;
            let text: string | undefined;
            let failed = false;
            let failure: unknown;
            let result: Awaited<ReturnType<TextJsonGenerationClient["generateJson"]>> | undefined;
            const startedAt = Date.now();
            let rejectDeadline: () => void = () => {};
            const deadline = new Promise<never>((_resolve, reject) => {
              rejectDeadline = () => reject(controller.signal.reason);
              controller.signal.addEventListener("abort", rejectDeadline, { once: true });
            });
            try {
              // Clients never write the shared output file: a late primary cannot overwrite fallback.
              result = await Promise.race([deadline, options.createClient(model, controller.signal).generateJson({ ...generationInput,
                async validateResponse(value) {
                  controller.signal.throwIfAborted();
                  if (!value.trim()) throw Object.assign(new Error("Empty refresh output"), { code: "REFRESH_EMPTY_OUTPUT" });
                  text = value;
                  try { await input.validateResponse?.(value); responseValidated = true; }
                  catch (error) { qualityRefused = true; throw error; }
                } })]);
              controller.signal.throwIfAborted();
              if (result.provider !== model.provider || result.model !== model.model) {
                terminalFailure = true;
                throw Object.assign(new Error("Refresh result identity mismatch"), { code: "REFRESH_MODEL_MISMATCH" });
              }
              if (result.status !== "completed") {
                terminalFailure = true;
                throw Object.assign(new Error("Refresh result is not completed"), { code: "REFRESH_INCOMPLETE_RESULT" });
              }
              if (text === undefined) {
                throw Object.assign(new Error("Refresh output incomplete"), { code: "REFRESH_EMPTY_OUTPUT" });
              }
            } catch (error) {
              if (error && typeof error === "object" && "code" in error && error.code === "REFRESH_RUN_BUDGET") {
                terminalFailure = true;
              }
              if (responseValidated && !controller.signal.aborted) terminalFailure = true;
              failed = true; failure = error;
            }
            finally {
              clearTimeout(timeout);
              requestSignal.removeEventListener("abort", abort);
              controller.signal.removeEventListener("abort", rejectDeadline);
            }
            const reason = controller.signal.aborted ? "timeout" : refreshFallbackReason(failure);
            // A muse route never receives the configured effort (the provider
            // default applies): receipts name it instead of the configured one.
            const receiptModel: RefreshModel = model.provider === "muse"
              ? { ...model, effort: "provider-default" } : model;
            // Persistence errors are deliberately outside the transport catch.
            const modelUsed = result ? result.provider === model.provider && result.model === model.model
              ? { ...receiptModel, model: result.model } : null : receiptModel;
            await record({ modelUsed, status: qualityRefused ? "quality-refused" : failed ? "failed" : "completed",
              attempt: attemptNumber, transition,
              ...(!failed && (transition === "fallback" || !options.verification)
                ? { verification: { status: transition === "fallback" ? "skipped-fallback" as const : "disabled" as const } } : {}),
              ...(terminalFailure ? { terminalFailure: true as const } : {}),
              ...(fallbackReason ? { fallbackReason } : {}),
              ...(failed && !qualityRefused ? { failureReason: reason, failureCode: refreshFailureCode(failure),
                ...(refreshRetryAfterMs(failure) !== undefined ? { retryAfterMs: refreshRetryAfterMs(failure)! } : {}),
                ...(refreshFailureDetail(failure).length ? { failureDetail: refreshFailureDetail(failure) } : {}) } : {}), latencyMs: Date.now() - startedAt });
            requestSignal.throwIfAborted();
            return { failed, failure, qualityRefused, terminalFailure, reason, result, text };
          };
          const finish = async (attempted: Awaited<ReturnType<typeof attempt>>) => {
            if (outputPath) {
              await mkdir(dirname(outputPath), { recursive: true });
              await writeFile(outputPath, attempted.text!, "utf8");
            }
            return { ...attempted.result!, ...(outputPath ? { outputPath } : {}) };
          };
          if (!selected.reason) {
            let primary;
            do {
              primary = await attempt(options.primary,
                selected.primaryQualityCalls === 0 ? "primary" : "same-model-retry");
              if (!primary.failed) { consecutiveFallbackNoRoute = 0; return finish(primary); }
              if (!primary.qualityRefused || primary.terminalFailure) break;
              selected.primaryQualityCalls += 1;
            } while (selected.primaryQualityCalls < options.primaryQualityAttempts);
            if (primary.terminalFailure) throw primary.failure;
            selected.reason = primary.qualityRefused ? "quality" : primary.reason;
            if (!selected.counted) {
              selected.counted = true;
              consecutiveQuotaDocuments = primary.reason === "quota" ? consecutiveQuotaDocuments + 1 : 0;
              if (consecutiveQuotaDocuments >= REFRESH_QUOTA_THRESHOLD) circuitOpen = true;
            }
          }
          // The cap is checked BEFORE the call: a refused document costs the
          // fallback seat nothing, and it does not move the quota or no-route
          // streaks, so reaching the cap never halts extraction.
          const gate = options.fallbackGate;
          if (gate && !gate.admit(fallbackUnit ?? docSha)) throw refreshFallbackCapError();
          // Waiting for a place is outside `attempt`, so it is not billed to the
          // model timeout; an aborted request leaves the queue.
          const callFallback = () => attempt(options.fallback, "fallback", selected.reason);
          const fallback = gate ? await gate.run(callFallback, requestSignal) : await callFallback();
          if (fallback.failed) {
            const noRoute = isRefreshNoRoute(fallback.failure);
            consecutiveFallbackNoRoute = noRoute ? consecutiveFallbackNoRoute + 1 : 0;
            consecutiveFallbackQuota = !noRoute && fallback.reason === "quota" ? consecutiveFallbackQuota + 1 : 0;
            throw fallback.failure;
          }
          consecutiveFallbackQuota = 0;
          consecutiveFallbackNoRoute = 0;
          return finish(fallback);
        },
      };
    },
  };
}
