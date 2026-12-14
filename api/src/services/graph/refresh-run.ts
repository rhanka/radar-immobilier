import { createHash, randomUUID } from "node:crypto";

import type { DocumentDate } from "@radar/sources";
import { mergeExtractions, type TextJsonGenerationClient } from "@sentropic/engram";

import type { Database } from "../../db/client.js";
import type { ObjectStore } from "../../storage/object-store.js";
import {
  runLiveScrape,
  type LiveScrapeCityRecap,
  type RunLiveScrapeOptions,
} from "../sources/live-scrape.js";
import type { RecueilSetAsideDocument } from "../sources/recueil.js";
import { hydrateGraphDocumentDates, persistDocumentDate } from "../sources/document-date-metadata.js";
import { readCanonicalCityGraph, type CanonicalReadAnchor } from "./canonical-graph-writer.js";
import { graphifyGraphSchema, upsertGraphAtomic, type GraphifyGraph } from "./graph-store.js";
import { enrichGraphify34Snapshot, type Graphify34Snapshot } from "./graphify-34-enrichment.js";
import { applyGraphify34Snapshots, applyPlanKey, buildGraphify34Manifest,
  type Graphify34SnapshotStore } from "./graphify-34-snapshot.js";
import { materializeRefreshCorpus, refreshCorpusInputHash, type RefreshCorpus,
  type RefreshCorpusDocument } from "./refresh-corpus.js";
import { coverRefreshDocument, failRefreshDocument, planRefreshCoverage, readRefreshCoverage,
  summarizeRefreshCoverage, writeRefreshCoverage } from "./refresh-coverage.js";
import { appendRefreshDocumentOutcome } from "./refresh-document-outcomes.js";
import { isRefreshFallbackCap, REFRESH_FALLBACK_CAP_REASON, refreshFallbackCapError } from "./refresh-fallback-gate.js";
import { isRefreshNoRoute, refreshFallbackReason, type RefreshDocumentModels,
  refreshFailureDetail, type RefreshModelReceipt } from "./refresh-model-policy.js";
import { extractRefreshProfile, refreshSourceDocumentDate, type RefreshProfileChunk,
  type RefreshProfileContext } from "./refresh-profile.js";
import { canonicalHash } from "./replay/canonical-json.js";
import { extractionToV23Graph } from "./refresh-v23.js";
import { attachSinglePassAnnotations, type SinglePassPrompt } from "./refresh-single-pass.js";
import { writeClassAnnotation, type AiClassAnnotation } from "./class-annotations.js";
import { classifyPublishedRefresh, retryUnclassifiedRefreshSignals, type RefreshClassification } from "./refresh-classify.js";
import { completeRefreshChunk, matchProjectedRefreshState, matchPublishedRefreshState, openRefreshState,
  readCompletedRefreshChunk, readRefreshStates, recordRefreshModel, reserveRefreshChunk, writeRefreshCandidate,
  writeRefreshStageReceipt, type RefreshStage, type RefreshStateHandle } from "./refresh-state.js";

export type RefreshAcquire = (
  cities: readonly string[] | undefined,
  options: RunLiveScrapeOptions,
) => Promise<LiveScrapeCityRecap[]>;

export interface AcquireRefreshPdfOptions {
  readonly citySlug: string;
  readonly store: ObjectStore;
  readonly signal?: AbortSignal;
  readonly limit?: number;
  /**
   * Source look-back, in days. It is the dominant cost of a whole-list sweep:
   * RECUEIL fetches EVERY document inside the window on every run — an existing
   * one is HEAD-skipped, but only after its bytes have been downloaded and its
   * two-second pacing paid. A daily refresh only needs a window wide enough to
   * cover the delay between a council session and the publication of its
   * minutes; the adapter's own six-month default is sized for a bulk backfill.
   */
  readonly windowDays?: number;
  readonly acquire?: RefreshAcquire;
  /** Byte cap on one document body; defaults to {@link DEFAULT_REFRESH_MAX_DOCUMENT_BYTES}. */
  readonly maxDocumentBytes?: number;
  /** Time bound on one document body; defaults to {@link DEFAULT_REFRESH_DOCUMENT_TIMEOUT_MS}. */
  readonly documentTimeoutMs?: number;
  /** Each document the acquisition did NOT process (deferred-oversize, interrupted-repeatedly). */
  readonly onSetAside?: (document: RecueilSetAsideDocument) => void;
}

/**
 * Largest document body the refresh downloads: 50 MiB (issue #805, owner GO).
 * A larger one is refused before it is buffered and set aside for good — the
 * pod's 768 Mi held a 180 MB PDF three to four times over and was OOM-killed
 * on every pass. `REFRESH_MAX_DOCUMENT_BYTES` overrides it.
 */
export const DEFAULT_REFRESH_MAX_DOCUMENT_BYTES = 52_428_800;

/**
 * Longest a document body may take to arrive once its headers did (issue
 * #805): 50 MiB at under 0.5 MB/s. Past it the read is abandoned as a typed
 * timeout. `REFRESH_DOCUMENT_TIMEOUT_MS` overrides it.
 */
export const DEFAULT_REFRESH_DOCUMENT_TIMEOUT_MS = 120_000;

/** One exact-PDF representation a city offers this cycle, before any choice is made. */
export interface RefreshPdfCandidate {
  readonly sourceId: string;
  readonly citySlug: string;
  readonly sha: string;
  readonly representationKey: string;
  readonly sidecarKey: string;
  /** Source publication date, when the index exposes one. */
  readonly publishedAt?: string;
  /** Identity of the one-document input set this candidate would form. */
  readonly inputHash: string;
}

const MANIFEST_HEADER = "source_id\tcity_slug\tsha\trepresentation_key\tsidecar_key";
const SHA256 = /^[0-9a-f]{64}$/;

/** Attach a stable reason code without changing the message an existing test asserts. */
function coded(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

/** Default two-second source pacing with the project-required ±300 ms jitter. */
export function refreshSourceDelayMs(random = Math.random): number {
  return 1_700 + Math.floor(random() * 601);
}

/**
 * Every exact-PDF representation this city offers, in the order the cycle should
 * try them: most recently published first, then the source's own index order for
 * the documents it dates identically or not at all.
 *
 * The cycle processes ONE document, so the order IS the product behaviour. The
 * previous code took `casKeys[0]`, the first row of the index page. On a page
 * that does not list its most recent minutes first — or whose first row is a
 * fixed, undated document — that row never moves, so the city re-selected an
 * already-published document on every run and a freshly published procès-verbal
 * was never reached. How many municipalities order their page that way is not
 * established; the defect is conditional on the page, the fix is not. Sorting by
 * publication date makes the newest document win whatever the page does, and the
 * caller skips the ones already covered so the run always advances.
 *
 * A key that is not an exact CAS representation is SKIPPED, not fatal: one
 * malformed row must not cost a 528-city sweep the whole city.
 */
export function orderRefreshPdfCandidates(
  recap: LiveScrapeCityRecap,
  onSkipped?: (key: string) => void,
): RefreshPdfCandidate[] {
  const prefix = `raw/${recap.sourceId}/cas/`;
  const dated = new Map(
    (recap.documents ?? []).map((document) => [document.casKey, document.publishedAt]),
  );
  const candidates = recap.casKeys.flatMap((key) => {
    const suffix = key.startsWith(prefix) ? key.slice(prefix.length) : "";
    const match = suffix.match(/^([0-9a-f]{64})\.(pdf|html|txt)$/);
    if (!match || !SHA256.test(match[1]!)) {
      onSkipped?.(key);
      return [];
    }
    const publishedAt = dated.get(key);
    const candidate = {
      sourceId: recap.sourceId, citySlug: recap.city, sha: match[1]!,
      representationKey: key, sidecarKey: `${key}.meta.json`,
      ...(typeof publishedAt === "string" ? { publishedAt } : {}),
    };
    return [{ extension: match[2]!, candidate: { ...candidate,
      inputHash: refreshCorpusInputHash([{ ...candidate, sha256: candidate.sha }]) } }];
  }).filter((entry) => entry.extension === "pdf").map((entry) => entry.candidate);
  // Array.prototype.sort is stable, so undated documents keep the index order.
  return candidates.sort((a, b) => {
    if (a.publishedAt === b.publishedAt) return 0;
    if (a.publishedAt === undefined) return 1;
    if (b.publishedAt === undefined) return -1;
    return b.publishedAt.localeCompare(a.publishedAt);
  });
}

/**
 * RECUEIL for one city, validated, with its exact-PDF candidates in selection
 * order.
 *
 * ONLY THE DIFFERENTIAL IS DOWNLOADED (owner, 2026-09-20: « on ne telechaege que
 * le differentiel sinon c pas un job d update »). `radar-refresh-pv` is the only
 * SCHEDULED cycle, so this is where that rule has to hold. The city's index is
 * read on every run — that IS the daily check — and `skipAlreadyCollectedUrls`
 * keeps the run from fetching a document an earlier run already stored: no GET,
 * and no HEAD either, because a published procès-verbal does not change. Before,
 * this re-downloaded the city's whole look-back window every night.
 *
 * NOTHING NEW IS A SUCCESS, NOT A FAILURE. This function used to demand
 * `count >= 1` and throw `REFRESH_NO_ACQUISITION` otherwise, which encoded the
 * idea that a run must always come back with a document. For an update job that
 * idea is false, and it is what made the normal night fail the Job. A city with
 * nothing new now returns an EMPTY candidate list; what it still owes is the
 * coverage ledger's business, not this function's — a document queued by an
 * earlier run is rebuilt from the ledger even when it has dropped out of the
 * source's window. An index that could NOT be read is a different thing, and
 * still throws.
 */
export async function acquireRefreshPdfCandidates(
  options: AcquireRefreshPdfOptions & { readonly onSkippedKey?: (key: string) => void },
): Promise<{ recap: LiveScrapeCityRecap; candidates: RefreshPdfCandidate[] }> {
  const acquire = options.acquire ?? runLiveScrape;
  const recaps = await acquire([options.citySlug], {
    store: options.store,
    exploit: false,
    skipAlreadyCollectedUrls: true,
    acceptRef: (ref) => ref.contentType?.toLowerCase().startsWith("application/pdf") === true
      || /\.pdf(?:[?#]|$)/i.test(ref.url),
    beforeFetch: async () => {
      await new Promise((resolve) => setTimeout(resolve, refreshSourceDelayMs()));
    },
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
    ...(options.windowDays !== undefined ? { windowDays: options.windowDays } : {}),
    maxDocumentBytes: options.maxDocumentBytes ?? DEFAULT_REFRESH_MAX_DOCUMENT_BYTES,
    documentTimeoutMs: options.documentTimeoutMs ?? DEFAULT_REFRESH_DOCUMENT_TIMEOUT_MS,
  });
  const recap = recaps[0];
  // Reported before any verdict on the city: a document set aside is news
  // whether the rest of the acquisition succeeded, failed or was aborted.
  if (recap?.city === options.citySlug) for (const document of recap.setAside ?? []) options.onSetAside?.(document);
  if (options.signal?.aborted) throw new Error("Refresh aborted after acquisition");
  // A genuine failure: no recap, the wrong city, an index that did not answer,
  // or a recap whose own invariant (`casKeys.length === count`) is broken.
  if (recaps.length !== 1 || !recap || recap.city !== options.citySlug
    || recap.status === "error" || recap.casKeys.length !== recap.count) {
    throw coded(`Selected city acquisition failed: ${options.citySlug}`, "REFRESH_NO_ACQUISITION");
  }
  if (!recap.sourceId || /[\t\n]/.test(recap.sourceId)) {
    throw new Error(`Invalid selected source id: ${options.citySlug}`);
  }
  const candidates = orderRefreshPdfCandidates(recap, options.onSkippedKey);
  // NOTHING DOWNLOADED ⇒ NO CANDIDATES, AND THAT IS NOT A FAULT. Under the
  // already-collected-URL guard the normal night collects nothing, so an empty
  // candidate list is the expected shape of an up-to-date city — the caller's
  // coverage ledger decides what is still owed. Only a city that DID collect
  // documents and produced no exact PDF is an anomaly worth a reason code.
  if (recap.count > 0 && candidates.length === 0) {
    throw coded(`Selected city acquisition produced no exact PDF: ${options.citySlug}`, "REFRESH_NO_PDF");
  }
  return { recap, candidates };
}

/** Freeze one chosen candidate into C04's immutable, content-addressed input manifest. */
export async function writeRefreshPdfManifest(
  store: ObjectStore,
  candidate: RefreshPdfCandidate,
): Promise<string> {
  const rows = [`${candidate.sourceId}\t${candidate.citySlug}\t${candidate.sha}`
    + `\t${candidate.representationKey}\t${candidate.sidecarKey}`];
  const body = `${MANIFEST_HEADER}\n${rows.join("\n")}\n`;
  const digest = createHash("sha256").update(body).digest("hex");
  const manifestKey = `refresh/018/${candidate.citySlug}/inputs/${digest}.tsv`;
  await store.put(manifestKey, body, "text/tab-separated-values");
  return manifestKey;
}

export interface RunPvRefreshOptions {
  readonly cycleId?: string;
  readonly citySlug: string;
  readonly store: Graphify34SnapshotStore & ObjectStore;
  readonly db: Database;
  readonly profileContext: RefreshProfileContext;
  readonly textClient?: TextJsonGenerationClient;
  readonly singlePassPrompt?: SinglePassPrompt;
  readonly classification?: RefreshClassification;
  readonly documentModels?: RefreshDocumentModels;
  readonly onModelReceipt?: (docSha: string, chunkId: string, receipt: RefreshModelReceipt) => void;
  readonly extractPdf: (bytes: Uint8Array, sourceUrl: string) => Promise<string>;
  /** Model transcription for scanned PDFs (no text layer); see refresh-scanned-pdf. */
  readonly transcribeScannedPdf?: (bytes: Uint8Array, sourceUrl: string) => Promise<string>;
  readonly profileHash: string;
  readonly registryHash: string;
  readonly packageVersion: string;
  readonly modelPolicy: string;
  readonly budgetLimit: number;
  readonly maximumAttempts: number;
  readonly maxOutputTokens: number;
  readonly acquisitionLimit?: number;
  /** Source look-back in days; see {@link AcquireRefreshPdfOptions.windowDays}. */
  readonly acquisitionWindowDays?: number;
  /** See {@link AcquireRefreshPdfOptions.maxDocumentBytes}. */
  readonly maxDocumentBytes?: number;
  /** See {@link AcquireRefreshPdfOptions.documentTimeoutMs}. */
  readonly documentTimeoutMs?: number;
  /** See {@link AcquireRefreshPdfOptions.onSetAside}. */
  readonly onSetAside?: (document: RecueilSetAsideDocument) => void;
  readonly excludedNodeIds?: readonly string[];
  readonly signal?: AbortSignal;
  readonly now?: () => Date;
  readonly acquire?: RefreshAcquire;
  /**
   * Take the city's existing corpus as covered on its FIRST visit, so the sweep
   * only extracts what appears afterwards. See {@link PlanRefreshCoverageOptions}.
   */
  readonly primeCoverage?: boolean;
  /** Failures after which a document is set aside instead of retried for ever. */
  readonly maxDocumentFailures?: number;
  /**
   * False re-scrapes the city and keeps its ledger current WITHOUT extracting.
   * This is what a sweep does once its submission budget is spent or the
   * fallback seat is out of quota: the rotation continues, the documents it
   * passed on stay pending, and the next sweep finds them again.
   */
  readonly extract?: boolean;
  /** Redacted per-city notes for the caller's log; never an upstream message. */
  readonly onNote?: (note: string, detail?: Record<string, unknown>) => void;
}

async function completeStage(store: ObjectStore, handle: RefreshStateHandle,
  stage: RefreshStage, artifactHash: string, now: () => Date) {
  return writeRefreshStageReceipt(store, handle, {
    stage, status: "completed", artifactHash, recordedAt: now().toISOString(),
  });
}

/**
 * The error a refused projection throws. Its code (`PROJECTION_POSTGRES_REGRESSION_REFUSED`,
 * `PROJECTION_ABORTED_BEFORE_PROJECTION`, ...) is what the redacted diagnostic logs; the
 * message, which may name nodes, is never logged. The prefix is deliberately NOT
 * `REFRESH_`: that namespace drives the sweep outcomes and the ledger failure reasons
 * ({@link refreshDocumentFailureReason}); this code is diagnostic only.
 */
export function refreshProjectionFailure(reason: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: `PROJECTION_${reason.toUpperCase().replace(/-/g, "_")}` });
}

function requireRunning(signal: AbortSignal | undefined, where: string): void {
  if (signal?.aborted) throw new Error(`Refresh aborted ${where}`);
}

async function publishSnapshot(options: RunPvRefreshOptions, initial: RefreshStateHandle,
  snapshot: Graphify34Snapshot, readAnchor: CanonicalReadAnchor, now: () => Date) {
  let handle = initial;
  const snapshotHash = canonicalHash(snapshot);
  const backupId = `refresh-018-${handle.state.identityHash.slice(7)}`;
  requireRunning(options.signal, "before publication");
  const resume = await options.store.head(applyPlanKey(backupId)) !== null;
  await applyGraphify34Snapshots(options.store, [{ municipality: options.citySlug, snapshot,
    manifest: buildGraphify34Manifest(options.citySlug, snapshot), readAnchor }], backupId,
  async (target) => {
    handle = await completeStage(options.store, handle, "published", snapshotHash, now);
    const failProjection = async (reason: string, message: string): Promise<never> => {
      handle = await writeRefreshStageReceipt(options.store, handle, { stage: "projected",
        status: "failed", reason, recordedAt: now().toISOString() });
      throw refreshProjectionFailure(reason, message);
    };
    if (options.signal?.aborted) await failProjection("aborted-before-projection",
      "Refresh aborted before projection");
    let projected;
    try { projected = await upsertGraphAtomic(options.db, options.citySlug, target.snapshot); }
    catch (error) {
      handle = await writeRefreshStageReceipt(options.store, handle, { stage: "projected",
        status: "failed", reason: "postgres-write-failed", recordedAt: now().toISOString() });
      throw error;
    }
    if (projected.aborted) await failProjection("postgres-regression-refused",
      `Postgres projection refused: ${projected.reason ?? "regression"}`);
    if (options.singlePassPrompt) {
      for (const node of target.snapshot.nodes) {
        if (node.type !== "Signal" && node.type !== "DesignationEvent") continue;
        const annotation = node.properties?.["classAnnotation"] as AiClassAnnotation | undefined;
        if (annotation?.source === "ai") {
          await writeClassAnnotation(options.db, {
            ...annotation, citySlug: options.citySlug, nodeType: node.type, nodeId: node.id,
          });
        }
      }
    }
    if (options.signal?.aborted) await failProjection("aborted-after-projection",
      "Refresh aborted after projection");
    handle = await completeStage(options.store, handle, "projected", snapshotHash, now);
  }, { resume, now });
  if (options.classification) {
    const attemptedNodeIds = new Set<string>();
    const pipelineRunId = options.cycleId ?? backupId;
    await classifyPublishedRefresh({ classification: options.classification,
      db: options.db, store: options.store, handle, snapshot, citySlug: options.citySlug,
      pipelineRunId, now: now(), attemptedNodeIds,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.onNote ? { onNote: options.onNote } : {}) });
    await retryUnclassifiedRefreshSignals({ classification: options.classification,
      db: options.db, citySlug: options.citySlug,
      pipelineRunId, now: now(), excludeNodeIds: attemptedNodeIds,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.onNote ? { onNote: options.onNote } : {}) });
  }
  return { citySlug: options.citySlug, candidateHash: snapshotHash, stateKey: handle.key };
}

/** One selected city: RECUEIL -> exact PDF -> profiled v2.3 -> 3.4 -> guarded S3 -> atomic PG. */
export async function runPvRefresh(options: RunPvRefreshOptions) {
  const now = options.now ?? (() => new Date());
  const cycleId = options.cycleId ?? randomUUID();
  const note = options.onNote ?? (() => {});
  const maxDocumentFailures = options.maxDocumentFailures ?? 3;
  requireRunning(options.signal, "before acquisition");

  // The baseline is read FIRST, before RECUEIL is even asked. It is half of the
  // run identity, and a city without a canonical graph cannot produce signals at
  // all — re-scraping its whole look-back window before finding that out is the
  // dominant cost of the sweep paid for nothing, on every city that has no
  // baseline yet, on every rotation.
  const read = await readCanonicalCityGraph(options.store, options.citySlug, now);
  if (!read) throw coded(`Missing canonical baseline for ${options.citySlug}`, "REFRESH_NO_BASELINE");
  const readAnchor = read.anchor;
  const baselineJson: unknown = JSON.parse(new TextDecoder().decode(read.body));
  const baseline = graphifyGraphSchema.parse(baselineJson);
  const baselineHash = canonicalHash(baseline);

  const { candidates } = await acquireRefreshPdfCandidates({ citySlug: options.citySlug,
    store: options.store, ...(options.signal ? { signal: options.signal } : {}),
    ...(options.acquire ? { acquire: options.acquire } : {}),
    ...(options.acquisitionLimit ? { limit: options.acquisitionLimit } : {}),
    ...(options.acquisitionWindowDays ? { windowDays: options.acquisitionWindowDays } : {}),
    ...(options.maxDocumentBytes ? { maxDocumentBytes: options.maxDocumentBytes } : {}),
    ...(options.documentTimeoutMs ? { documentTimeoutMs: options.documentTimeoutMs } : {}),
    ...(options.onSetAside ? { onSetAside: options.onSetAside } : {}),
    onSkippedKey: (key) => note("skipped-non-cas-key", { key }) });

  // The coverage ledger — not the run states — decides what this city owes. It
  // is keyed by city and document sha alone, so a change of model, of profile or
  // of force-fallback does not put every document of every city back in the
  // queue; and it is PRIMED on the first visit, so the sweep treats what appears
  // from now on instead of re-extracting a corpus already in the graph.
  const stored = await readRefreshCoverage(options.store, options.citySlug);
  if (stored.unreadable) note("coverage-ledger-unreadable");
  const planned = planRefreshCoverage(stored.ledger, options.citySlug, candidates, {
    primeExisting: options.primeCoverage ?? false, maxFailures: maxDocumentFailures, now });
  let ledger = planned.ledger;
  if (planned.changed) await writeRefreshCoverage(options.store, ledger);
  if (planned.workItems.length === 0) {
    if (options.classification && options.extract !== false) {
      await retryUnclassifiedRefreshSignals({ classification: options.classification,
        db: options.db, citySlug: options.citySlug,
        pipelineRunId: cycleId, now: now(),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.onNote ? { onNote: options.onNote } : {}) });
    }
    const newest = candidates[0];
    return { cycleId, citySlug: options.citySlug,
      ...(newest ? { inputHash: newest.inputHash, documentSha: newest.sha } : {}),
      candidates: candidates.length, status: "up-to-date" as const,
      candidateHash: baselineHash, coverage: summarizeRefreshCoverage(ledger), submissions: 0 };
  }
  const owed = planned.workItems[0]!;
  // A pending document that has dropped out of the source's window is still
  // owed; its bytes are content-addressed, so it is rebuilt from the ledger.
  const selected: RefreshPdfCandidate = candidates.find((candidate) => candidate.sha === owed.sha)
    ?? { sourceId: owed.sourceId, citySlug: options.citySlug, sha: owed.sha,
      representationKey: owed.representationKey, sidecarKey: `${owed.representationKey}.meta.json`,
      ...(owed.publishedAt !== undefined ? { publishedAt: owed.publishedAt } : {}),
      inputHash: refreshCorpusInputHash([{ sourceId: owed.sourceId, citySlug: options.citySlug,
        sha256: owed.sha, representationKey: owed.representationKey }]) };
  if (options.extract === false) {
    note("extraction-deferred", { documentSha: selected.sha, owed: planned.workItems.length });
    return { cycleId, citySlug: options.citySlug, inputHash: selected.inputHash,
      documentSha: selected.sha, candidates: candidates.length, status: "deferred" as const,
      candidateHash: baselineHash, coverage: summarizeRefreshCoverage(ledger), submissions: 0 };
  }

  const scopeOf = (inputHash: string) => ({
    citySlug: options.citySlug, inputHash: `sha256:${inputHash}`,
    profileHash: options.profileHash, registryHash: options.registryHash, packageVersion: options.packageVersion,
    modelPolicy: options.documentModels?.policy ?? options.modelPolicy, exclusions: options.excludedNodeIds ?? [],
  });
  // Read the durable run states only now, for the ONE document being worked on:
  // this is the resume path, not the selection, so cities with nothing to do
  // never pay for the LIST.
  const states = await readRefreshStates(options.store, options.citySlug);
  const scope = scopeOf(selected.inputHash);
  // A document already projected under this exact configuration needs nothing.
  // The ledger normally knows that first; this is the belt-and-braces check for
  // the runs that predate the ledger.
  const alreadyProjected = matchProjectedRefreshState(states, scope);
  if (alreadyProjected) {
    ledger = coverRefreshDocument(ledger, selected.sha, now);
    await writeRefreshCoverage(options.store, ledger);
    if (options.classification) {
      await retryUnclassifiedRefreshSignals({ classification: options.classification,
        db: options.db, citySlug: options.citySlug,
        pipelineRunId: cycleId, now: now(),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.onNote ? { onNote: options.onNote } : {}) });
    }
    return { cycleId, citySlug: options.citySlug, inputHash: selected.inputHash,
      documentSha: selected.sha, candidates: candidates.length, status: "up-to-date" as const,
      candidateHash: baselineHash, stateKey: alreadyProjected.key,
      coverage: summarizeRefreshCoverage(ledger), submissions: 0 };
  }
  // Everything below is PAID work on `selected`. A failure is recorded against
  // the document in the ledger before it is re-thrown: that counter is what
  // eventually sets a document aside instead of letting it hide, for ever, the
  // documents queued behind it and pay primary plus fallback on every rotation.
  let submissions = 0;
  // Last pre-model step entered, so a failure that never reached a model is locatable.
  let stage: "manifest" | "corpus" | "state" | "extract" = "manifest";
  try {
    const result = await extractAndPublish();
    ledger = coverRefreshDocument(ledger, selected.sha, now);
    await writeRefreshCoverage(options.store, ledger);
    return { ...result, coverage: summarizeRefreshCoverage(ledger), submissions };
  } catch (error) {
    // The run-wide fallback cap is not a failure of the city: the document is
    // deferred exactly like a model outage (pending, failure counter unchanged)
    // and the visit ends as `deferred`, so a capped run is neither counted as
    // failing cities nor halted. The next run picks the document up.
    const capped = isRefreshFallbackCap(error);
    const reason = capped ? REFRESH_FALLBACK_CAP_REASON : refreshDocumentFailureReason(error);
    const failed = failRefreshDocument(ledger, selected.sha,
      reason, maxDocumentFailures, now);
    ledger = failed.ledger;
    // A failure to persist the ledger must not mask the failure being recorded.
    try { await writeRefreshCoverage(options.store, ledger); }
    catch { note("coverage-ledger-write-failed", { documentSha: selected.sha }); }
    note(failed.abandoned ? "document-abandoned"
      : failed.deferred ? "document-deferred-unavailable" : "document-failed",
    { documentSha: selected.sha, reason, failures: failed.failures, submissions, stage,
      failureDetail: refreshFailureDetail(error) });
    if (capped) {
      return { cycleId, citySlug: options.citySlug, inputHash: selected.inputHash,
        documentSha: selected.sha, candidates: candidates.length, status: "deferred" as const,
        candidateHash: baselineHash, coverage: summarizeRefreshCoverage(ledger), submissions };
    }
    throw error;
  }

  async function extractAndPublish() {
  // A run may have published its bytes and then failed to project them. When the
  // published bytes are still the canonical ones, finish the projection instead
  // of paying for the extraction a second time.
  const prior = matchPublishedRefreshState(states, { ...scope, publishedHash: baselineHash });
  stage = "manifest";
  const manifestKey = await writeRefreshPdfManifest(options.store, selected);
  stage = "corpus";
  if (prior) {
    const resumed = baselineJson as Graphify34Snapshot;
    if (canonicalHash(resumed) !== baselineHash) throw new Error("Published refresh state no longer matches canonical bytes");
    return { ...await publishSnapshot({ ...options, cycleId }, prior, resumed, readAnchor, now), cycleId,
      inputHash: selected.inputHash, documentSha: selected.sha, candidates: candidates.length,
      status: "published" as const };
  }
  const corpus = bindDocumentSourceIds(await materializeRefreshCorpus({ citySlug: options.citySlug,
    manifestKey, reader: options.store, extractPdf: options.extractPdf,
    ...(options.transcribeScannedPdf ? { transcribeScannedPdf: options.transcribeScannedPdf } : {}),
    publishedAtByKey: new Map(selected.publishedAt ? [[selected.representationKey, selected.publishedAt]] : []) }),
  baseline);
  if (corpus.inputHash !== selected.inputHash) {
    throw coded(`Refresh input identity diverged for ${options.citySlug}`, "REFRESH_CORPUS_READ");
  }
  stage = "state";
  let handle = await openRefreshState(options.store, { ...scope, baselineHash }, options.budgetLimit, now);
  handle = await completeStage(options.store, handle, "corpus", `sha256:${corpus.inputHash}`, now);
  for (const [docSha, receipts] of Object.entries(handle.state.documentModels ?? {})) {
    options.documentModels?.restoreDocument(docSha, receipts);
  }
  stage = "extract";
  const profiled: RefreshProfileChunk[] = [];
  for (const document of corpus.documents) {
    if (document.documentDate?.status === "known") {
      await persistDocumentDate(options.store, document.originalKey, document.documentDate);
    }
    const receipts: RefreshModelReceipt[] = [];
    let submittedAt: Date | undefined;
    let attempts = 0;
    let accepted = false;
    let failure: unknown;
    try {
      for (const chunk of document.chunks) {
        // A chunk that still needs a model call, on a document already known to
        // go straight to the fallback, with the run's fallback cap spent: defer
        // before a call is reserved or sent. Completed chunks need no call.
        if (!handle.state.completedChunks[chunk.id]
          && options.documentModels?.fallbackCapDefers(chunk.docSha)) throw refreshFallbackCapError();
        const reserved = await reserveRefreshChunk(options.store, handle, chunk.id,
          options.maximumAttempts * (options.documentModels?.maximumAttempts ?? 1));
        handle = reserved;
        if (!reserved.shouldCall) {
          profiled.push(await readCompletedRefreshChunk(options.store, handle, chunk.id));
          continue;
        }
        const record = async (receipt: RefreshModelReceipt) => {
          receipts.push(receipt);
          // A SUBMISSION is a call actually sent to a seat — refused, timed out
          // or accepted. Counting only the accepted ones is how a budget sized
          // on published documents let a 15 % quality-refusal rate spend beyond
          // it, silently. A verification skipped for want of an act carries no
          // model and costs nothing, so it is not one.
          if (receipt.modelUsed) submissions += 1;
          handle = await recordRefreshModel(options.store, handle, chunk.docSha, chunk.id, receipt);
          options.onModelReceipt?.(chunk.docSha, chunk.id, receipt);
        };
        const client = options.documentModels?.forDocument(chunk.docSha, record) ?? options.textClient;
        if (!client) throw new Error("Refresh requires a text client or document model policy");
        const textClient: TextJsonGenerationClient = { ...client, generateJson(input) {
          submittedAt ??= now();
          attempts++;
          return client.generateJson(input);
        } };
        const extracted = (await extractRefreshProfile([chunk], { textClient,
          context: options.profileContext, maxOutputTokens: options.maxOutputTokens,
          ...(options.singlePassPrompt ? { singlePassPrompt: options.singlePassPrompt } : {}) }))[0]!;
        const result = options.singlePassPrompt ? extracted
          : await options.documentModels?.verify(extracted, options.maxOutputTokens, record,
            options.citySlug) ?? extracted;
        if (options.singlePassPrompt) {
          const model = receipts.filter((receipt) => receipt.status === "completed"
            && receipt.transition !== "verification").at(-1)?.modelUsed;
          if (!model) throw new Error("Single-pass annotation requires an accepted model receipt");
          attachSinglePassAnnotations(result, { model, prompt: options.singlePassPrompt, pipelineRunId: cycleId });
        }
        handle = await completeRefreshChunk(options.store, handle, chunk.id, result);
        profiled.push(result);
      }
      options.documentModels?.completeDocument(document.sha256);
      accepted = true;
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      // Cache-only resumes are not submissions. One INSERT covers all new chunks/retries,
      // including a refused document; receipts from earlier cycles are never counted again.
      if (submittedAt) await appendRefreshDocumentOutcome(options.db, {
        cycleId, document, createdAt: submittedAt, latencyMs: Math.max(0, now().getTime() - submittedAt.getTime()),
        receipts, attempts, accepted, error: failure,
      });
    }
  }
  const datedDocuments = await recoverRefreshDocumentDates(options.store, corpus.documents, profiled);
  const extraction = profiled.map((item) => item.extraction).reduce(mergeExtractions);
  handle = await completeStage(options.store, handle, "profile", canonicalHash(extraction), now);
  const candidate = extractionToV23Graph(extraction, { municipality: options.citySlug,
    generatedAt: handle.state.createdAt, documents: datedDocuments,
    baseline: await hydrateGraphDocumentDates(options.store, baseline),
    excludedNodeIds: new Set(options.excludedNodeIds ?? []) });
  handle = await writeRefreshCandidate(options.store, handle, candidate);
  handle = await completeStage(options.store, handle, "candidate", canonicalHash(candidate), now);
  const { snapshot } = enrichGraphify34Snapshot(candidate, options.citySlug);
  const snapshotHash = canonicalHash(snapshot);
  handle = await completeStage(options.store, handle, "enriched", snapshotHash, now);
  return { ...await publishSnapshot({ ...options, cycleId }, handle, snapshot, readAnchor, now),
    cycleId, inputHash: corpus.inputHash, documentSha: selected.sha,
    candidates: candidates.length, status: "published" as const };
  }
}

function sourceDocSha(properties: unknown): string | undefined {
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return undefined;
  const values = properties as Record<string, unknown>;
  const sha = values["docSha"] ?? values["sha256"];
  return typeof sha === "string" ? sha : undefined;
}

/**
 * Reuse the documentary Source identity already published for a document, so the existing
 * signal call names the same native Source node instead of minting a second one.
 * The chunk set and the run input identity are unchanged.
 */
export function bindDocumentSourceIds(corpus: RefreshCorpus, baseline: GraphifyGraph): RefreshCorpus {
  const sourceIds = new Map<string, string>();
  for (const node of baseline.nodes) {
    const sha = (node.type ?? node.file_type) === "Source" ? sourceDocSha(node.properties) : undefined;
    if (sha && !sourceIds.has(sha)) sourceIds.set(sha, node.id);
  }
  if (sourceIds.size === 0) return corpus;
  const documents = corpus.documents.map((document) => {
    const documentSourceId = sourceIds.get(document.sha256);
    return documentSourceId
      ? { ...document, chunks: document.chunks.map((chunk) => ({ ...chunk, documentSourceId })) }
      : document;
  });
  return { ...corpus, documents, chunks: documents.flatMap((document) => document.chunks) };
}

/**
 * Persist a documentary date recovered from the native Source of the existing signal extraction,
 * only where the upstream metadata is still missing, and return the documents the graph refs use.
 * Known upstream dates always win (persistDocumentDate never overwrites them).
 */
export async function recoverRefreshDocumentDates(store: ObjectStore,
  documents: readonly RefreshCorpusDocument[], profiled: readonly RefreshProfileChunk[],
): Promise<RefreshCorpusDocument[]> {
  const dated: RefreshCorpusDocument[] = [];
  for (const document of documents) {
    let recovered: DocumentDate | undefined;
    if (document.documentDate?.status !== "known") {
      for (const result of profiled) {
        if (result.chunk.docSha !== document.sha256) continue;
        const date = refreshSourceDocumentDate(result.extraction, result.chunk);
        if (date?.status === "known") { recovered = date; break; }
      }
    }
    const persisted = recovered ? await persistDocumentDate(store, document.originalKey, recovered) : null;
    const date = persisted?.documentDate ?? recovered ?? document.documentDate;
    const next: { -readonly [K in keyof RefreshCorpusDocument]: RefreshCorpusDocument[K] } = { ...document };
    delete next.publishedAt;
    if (date) next.documentDate = date;
    if (date?.status === "known") next.publishedAt = date.value;
    dated.push(next);
  }
  return dated;
}

/**
 * The redacted reason code kept against a failing document. Model-side reasons
 * come from the policy's own closed vocabulary; everything else is `error`.
 * Only `REFRESH_*` codes are read here; `PROJECTION_*` codes (refreshProjectionFailure)
 * are diagnostic only and never become a ledger reason.
 */
export function refreshDocumentFailureReason(error: unknown): string {
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  if (typeof code === "string" && /^REFRESH_[A-Z_]+$/.test(code)) return code.toLowerCase().replace(/_/g, "-");
  if (isRefreshNoRoute(error)) return "no-route";
  return refreshFallbackReason(error);
}
