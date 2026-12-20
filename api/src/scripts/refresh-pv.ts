/**
 * refresh-pv — RAFRAÎCHISSEMENT des procès-verbaux municipaux → signaux.
 *
 * Usage:
 *   node dist/scripts/refresh-pv.js --all          # toutes les villes configurées
 *   node dist/scripts/refresh-pv.js waterloo       # une seule ville (diagnostic)
 *
 * `--all` est le mode du CronJob, joué QUATRE fois par jour. Il balaie la liste
 * déterministe des villes config-only, reprend au curseur durable du passage
 * précédent, et traite au plus un document par ville et par passage. Le mode
 * mono-ville reste disponible pour un diagnostic ciblé et pour le rejeu d'un PDF
 * figé (REFRESH_SAVED_PDF_PATH).
 *
 * Ce que `--all` traite : ce qui APPARAÎT. La première visite d'une ville amorce
 * son registre de couverture — tout ce que la source offre alors est réputé
 * couvert, sans un seul appel modèle — et les passages suivants ne paient que
 * les documents publiés depuis. Les procès-verbaux déjà projetés par le
 * traitement en masse ne sont pas ré-extraits (décision owner, 2026-09-20).
 * Il n'y a PAS de plafond quotidien de documents : ce qu'un passage ne peut pas
 * traiter reste `pending` dans le registre de sa ville et revient au suivant.
 *
 * Le balayage partage UNE instance de politique de modèle entre toutes les
 * villes : c'est ce qui fait que le circuit de quota, une fois ouvert, épargne
 * aux villes suivantes l'appel primaire voué au 429 et les envoie directement
 * au repli. Et il partage UN `cycleId`, si bien que l'avancement d'un passage se
 * lit d'un seul GROUP BY sur `refresh_document_outcomes`.
 */

import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { pdfToTextViaPoppler } from "@radar/sources";
import { EncryptedFileKeyring } from "@sentropic/llm-mesh-refresh/node";

import { loadConfig } from "../config.js";
import { createDb } from "../db/client.js";
import { createLogger } from "../logger.js";
import {
  createRefreshMesh, refreshErrorDiagnostic, type RefreshProvider,
} from "../services/graph/refresh-mesh.js";
import { createRefreshFallbackGate, refreshFallbackGateOptions } from "../services/graph/refresh-fallback-gate.js";
import { createRefreshModelPolicy, refreshFailureDetail, type RefreshModel } from "../services/graph/refresh-model-policy.js";
import { loadRefreshProfileContext } from "../services/graph/refresh-profile.js";
import { createScannedPdfTranscriber } from "../services/graph/refresh-scanned-pdf.js";
import { loadSinglePassPrompt } from "../services/graph/refresh-single-pass.js";
import { refreshClassifyConfig, refreshClassifyMode } from "../services/graph/refresh-classify-config.js";
import { RefreshRunBudget } from "../services/graph/refresh-run-budget.js";
import { DEFAULT_REFRESH_DOCUMENT_TIMEOUT_MS, DEFAULT_REFRESH_MAX_DOCUMENT_BYTES, runPvRefresh,
  type RefreshAcquire } from "../services/graph/refresh-run.js";
import { assessRefreshSweepHealth, parseRefreshTarget,
  runRefreshSweep, writeRefreshSweepReport } from "../services/graph/refresh-sweep.js";
import {
  StdoutOpsFailureSink,
  decideOpsEmission,
  readOpsTarget,
  type OpsFailureSink,
} from "../services/graph/ops-failure.js";
import type { LlmMeshHooks } from "@sentropic/llm-mesh-refresh";
import { parseRefreshMaximumAttempts, refreshAccountLogFields,
  refreshAccountServedLogFields } from "../services/graph/refresh-attempts.js";
import { canonicalHash } from "../services/graph/replay/canonical-json.js";
import { configOnlyCitySlugs } from "../services/sources/live-scrape.js";
import type { RecueilSetAsideDocument } from "../services/sources/recueil.js";
import { canonicalGraphKey } from "../storage/object-store.js";
import { getScrapeObjectStore, type S3ObjectStore } from "../storage/s3-object-store.js";

const profilePath = fileURLToPath(new URL("../../../radar/ontology/ontology-profile.yaml", import.meta.url));

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function positive(name: string, fallback: number, maximum: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1 || value > maximum) {
    throw new Error(`${name} must be an integer from 1 to ${maximum}`);
  }
  return value;
}

/** Same, but 0 is a legal value and means "no ceiling". */
function optionalCeiling(name: string, fallback: number, maximum: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 0 || value > maximum) {
    throw new Error(`${name} must be an integer from 0 to ${maximum}`);
  }
  return value;
}

function rate(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isFinite(value) || value <= 0 || value > 1) {
    throw new Error(`${name} must be a rate in (0, 1]`);
  }
  return value;
}


const REFRESH_PROVIDER_IDS: readonly string[] = ["openai", "gemini", "muse"];

function selectedModel(prefix: string): RefreshModel {
  const provider = required(`${prefix}_PROVIDER`);
  if (!REFRESH_PROVIDER_IDS.includes(provider)) throw new Error(`${prefix}_PROVIDER must be openai, gemini or muse`);
  const effort = required(`${prefix}_REASONING_EFFORT`);
  if (!["minimal", "low", "medium", "high", "xhigh"].includes(effort)) {
    throw new Error(`${prefix}_REASONING_EFFORT is invalid`);
  }
  return { provider: provider as RefreshProvider, model: required(`${prefix}_MODEL`), effort };
}

async function seedSavedInput(store: S3ObjectStore, city: string): Promise<RefreshAcquire | undefined> {
  const pdfPath = process.env.REFRESH_SAVED_PDF_PATH?.trim();
  if (!pdfPath) return undefined;
  const expectedSha = required("REFRESH_SAVED_PDF_SHA256");
  const sourceUrl = required("REFRESH_SAVED_PDF_URL");
  const bytes = await readFile(pdfPath);
  const sha = createHash("sha256").update(bytes).digest("hex");
  if (sha !== expectedSha) throw new Error("Saved PDF checksum does not match REFRESH_SAVED_PDF_SHA256");
  const sourceId = `proces-verbaux-${city}`;
  const key = `raw/${sourceId}/cas/${sha}.pdf`;
  await store.put(key, bytes, "application/pdf");
  await store.put(`${key}.meta.json`, JSON.stringify({ sourceUrl }), "application/json");
  const canonicalKey = canonicalGraphKey(city);
  if ((await store.head(canonicalKey)) === null) {
    const baseline = await readFile(required("REFRESH_SAVED_BASELINE_PATH"));
    JSON.parse(new TextDecoder().decode(baseline));
    await store.putCanonicalGraph(canonicalKey, baseline, "application/json", { ifMatch: null });
  }
  return async () => [{ city, sourceId, status: "seen", casKeys: [key], count: 1 }];
}

/**
 * pdftotext timeout for one document, scaled by its byte size.
 *
 * A fixed 30 s cap abandoned real documents: the 61 MB / 354-page
 * PROJET_Regl-262-Zonage.pdf of saint-gabriel-de-valcartier needed ~52 s per
 * attempt under the CronJob's 150m CPU limit (measured 2026-12-20), so every
 * pass failed REFRESH_PDF_EXTRACT and the document was abandoned after 3
 * failures. poppler's CPU time grows with the document, so the cap does too:
 * `floorMs` below `floorBytes`, then `msPerMB` per megabyte above it, capped
 * at `ceilingMs`. Defaults are read from the env (REFRESH_PDFTOTEXT_*) by the
 * caller; this function is pure for testing. The result is always clamped to
 * `ceilingMs` — including the floor branch — so an inconsistent configuration
 * (floorMs > ceilingMs) can never give a small PDF a longer timeout than a
 * large one; main() additionally refuses such a configuration at startup.
 */
export function pdfToTextTimeoutMs(
  bytes: number,
  options: { floorMs: number; floorBytes: number; msPerMB: number; ceilingMs: number },
): number {
  const size = Number.isNaN(bytes) ? 0 : Math.max(0, bytes);
  if (size <= options.floorBytes) return Math.min(options.floorMs, options.ceilingMs);
  return Math.min(
    options.floorMs + Math.ceil((size - options.floorBytes) * options.msPerMB / 1_000_000),
    options.ceilingMs,
  );
}

export async function main(): Promise<void> {
  const classifyMode = refreshClassifyMode();
  const classifyConfig = classifyMode !== "off" ? refreshClassifyConfig() : undefined;
  const classifyPrompt = classifyMode !== "off" ? await loadSinglePassPrompt() : undefined;
  const singlePassPrompt = classifyMode === "single-pass" ? classifyPrompt : undefined;
  const target = parseRefreshTarget(process.argv.slice(2));
  const city = target.citySlug;
  if (!target.all && !city) throw new Error("Usage: refresh-pv.ts --all | <city-slug>");
  const config = loadConfig();
  const logger = createLogger(config.LOG_LEVEL);
  const store = getScrapeObjectStore(config);
  const { db, pool } = createDb(config);
  const timeoutMs = positive("REFRESH_TIMEOUT_MS", 900_000, 3_600_000);
  const primary = singlePassPrompt ? classifyConfig!.primary : selectedModel("REFRESH");
  const fallback = singlePassPrompt ? classifyConfig!.fallback : selectedModel("REFRESH_FALLBACK");
  const verifyEnabled = process.env.REFRESH_VERIFY_ENABLED ?? "0";
  if (verifyEnabled !== "0" && verifyEnabled !== "1") throw new Error("REFRESH_VERIFY_ENABLED must be 0 or 1");
  const verification = verifyEnabled === "1" && !singlePassPrompt ? selectedModel("REFRESH_VERIFY") : undefined;
  // Route attempts per request: at least 2 so a refused seat fails over to the next account.
  // The explicit policy still owns bounded quality retries.
  const maximumAttempts = parseRefreshMaximumAttempts(process.env);
  const primaryQualityAttempts = positive("REFRESH_PRIMARY_QUALITY_ATTEMPTS", 2, 10);
  const profileContext = loadRefreshProfileContext({ root: process.cwd(), profilePath,
    unregisteredOnly: true });
  // A frozen PDF pins ONE city's input, so it is meaningless — and misleading —
  // over the whole list. Refuse rather than silently seed every city with it.
  if (target.all && process.env.REFRESH_SAVED_PDF_PATH?.trim()) {
    throw new Error("REFRESH_SAVED_PDF_PATH is a single-city replay and cannot be combined with --all");
  }
  const acquire = city ? await seedSavedInput(store, city) : undefined;
  const common = {
    routingSubject: { principalRef: required("REFRESH_PRINCIPAL_REF"),
      ownerScopeRef: required("REFRESH_OWNER_SCOPE_REF") },
    configResolver: { async resolveConfig() { return {}; } },
    keyring: new EncryptedFileKeyring(required("SENTROPIC_LLM_MESH_KEYRING_DIR")),
    maximumAttempts,
    hooks: <LlmMeshHooks>{
      onRequest(event) { logger.info(refreshAccountLogFields(event), "refresh-pv: mesh request"); },
      onError(event) { logger.warn(refreshAccountLogFields(event), "refresh-pv: mesh error"); },
    },
  };
  const controller = new AbortController();
  // ONE gate for the whole run, given to BOTH policies below: detection (B) and
  // classification (C) share its document cap and its in-flight limit. Both
  // knobs are optional; unset, the gate limits nothing.
  const fallbackLimits = refreshFallbackGateOptions();
  const fallbackGate = createRefreshFallbackGate(fallbackLimits);
  // ONE instance for the whole run: the quota circuit it carries is what spares
  // the cities that follow a primary call already known to be refused.
  const documentModels = createRefreshModelPolicy({ primary, fallback, primaryQualityAttempts, timeoutMs,
    ...(classifyMode !== "off" ? { signal: controller.signal } : {}),
    ...(city ? { citySlug: city } : {}),
    ...(verification ? { verification } : {}),
    forceFallback: process.env.REFRESH_FORCE_FALLBACK === "1",
    fallbackGate,
    createClient: (model, signal) => {
      const client = createRefreshMesh({ ...common, provider: model.provider, model: model.model,
        reasoning: { effort: model.effort as "low" }, signal,
        // The serving seat of the request, once llm-mesh accepted its response:
        // the only place a failover that happened is visible afterwards.
        onAccountServed: (event) => logger.info(refreshAccountServedLogFields(model, event),
          "refresh-pv: account served") }).textClient;
      return classifyMode === "single-pass" ? runBudget!.wrap(client, signal) : client;
    },
  });
  // Scanned PDFs (no text layer for pdftotext) are read by the same primary
  // and fallback models, through the same routed mesh. Built lazily per
  // attempt inside the transcriber, like the document policy's clients.
  const transcribeScannedPdf = createScannedPdfTranscriber({ primary, fallback,
    forceFallback: process.env.REFRESH_FORCE_FALLBACK === "1",
    timeoutMs, signal: controller.signal,
    createMesh: (model, signal) => createRefreshMesh({ ...common, provider: model.provider,
      model: model.model, reasoning: { effort: model.effort as "low" }, signal }).mesh });
  let modelCalls = 0;
  let submissions = 0;
  // Calls actually SENT to a seat, refusals included. `modelCalls` counts every
  // receipt, including the verification skipped for want of an act, which costs
  // nothing; a budget must be spent against what was paid.
  // One cycle id for the whole run: it is the key that makes the progress of a
  // sweep readable as one GROUP BY over refresh_document_outcomes.
  const cycleId = randomUUID();
  const cities = target.all ? configOnlyCitySlugs() : [city!];
  // Read and validate the whole configuration ONCE, before the first city. Read
  // inside the per-city call, a single bad value would be re-thrown 528 times and
  // reported as 528 refused cities instead of one refused startup.
  const runOptions = {
    budgetLimit: positive("REFRESH_BUDGET_LIMIT", 20_000, 1_000_000),
    maxOutputTokens: positive("REFRESH_MAX_OUTPUT_TOKENS", 32_768, 65_536),
    // NEW CAS writes per city and per pass. RECUEIL stops listing as soon as it
    // has written this many, so a value of 1 truncates the candidate list at the
    // first unseen document: on an index page ordered oldest-first, a city would
    // reveal its window one document per pass. Five bounds the per-pass writes
    // while letting a city that published several documents at once be seen in
    // one visit. Documents already collected do not consume it.
    acquisitionLimit: positive("REFRESH_ACQUISITION_LIMIT", 5, 100),
    // The adapter's own six-month default. The one measured whole-list sweep
    // (528 cities, 2026-09-05) ran at this window, so it is the window whose
    // cost is known; narrowing it would be a behaviour change with no measure.
    acquisitionWindowDays: positive("REFRESH_WINDOW_DAYS", 183, 3_650),
    // Largest document body downloaded, and longest it may take to arrive
    // (issue #805). Above the cap the document is refused before it is
    // buffered and deferred, instead of OOM-killing the pod on every pass. The
    // defaults live in code, not in the manifests.
    maxDocumentBytes: positive("REFRESH_MAX_DOCUMENT_BYTES", DEFAULT_REFRESH_MAX_DOCUMENT_BYTES, 1_073_741_824),
    documentTimeoutMs: positive("REFRESH_DOCUMENT_TIMEOUT_MS", DEFAULT_REFRESH_DOCUMENT_TIMEOUT_MS, 3_600_000),
    // pdftotext timeout scaled by document size (see pdfToTextTimeoutMs): a
    // fixed 30 s abandoned a 61 MB bylaw that needs ~52 s under the CronJob's
    // 150m CPU limit. Floor for small PDFs, per-MB slope above 5 MB, ceiling
    // so one monster cannot hold a pass hostage.
    pdfToTextTimeout: {
      floorMs: positive("REFRESH_PDFTOTEXT_FLOOR_MS", 30_000, 600_000),
      floorBytes: positive("REFRESH_PDFTOTEXT_FLOOR_BYTES", 5_000_000, 1_073_741_824),
      msPerMB: positive("REFRESH_PDFTOTEXT_MS_PER_MB", 1_000, 60_000),
      ceilingMs: positive("REFRESH_PDFTOTEXT_CEILING_MS", 300_000, 3_600_000),
    },
  };
  // Fail fast on an inconsistent pdftotext configuration: a floor above the
  // ceiling would give small PDFs a longer timeout than large ones. Note that
  // REFRESH_DOCUMENT_TIMEOUT_MS (default 120 s) bounds only the document
  // DOWNLOAD (readBodyWithinCap), not pdftotext or the model calls — the
  // pdftotext cap applies through its own timer in runPdftotext, so no
  // cross-invariant between the two is required.
  if (runOptions.pdfToTextTimeout.floorMs > runOptions.pdfToTextTimeout.ceilingMs) {
    throw new Error("REFRESH_PDFTOTEXT_FLOOR_MS must not exceed REFRESH_PDFTOTEXT_CEILING_MS");
  }
  const sweepOptions = {
    // The sweep must stop itself, cursor up to date, before the Job's own
    // activeDeadlineSeconds SIGKILLs the pod. The value belongs to the manifest,
    // which knows the schedule; this default is the Job deadline minus a slot's
    // margin. The only duration figure available for a 528-city acquisition is
    // 2 h 41, measured on `worker-live` — a PROXY for this code path, not a
    // measurement of it (see the status report).
    deadlineMs: positive("REFRESH_SWEEP_DEADLINE_MS", 18_000_000, 86_400_000),
    // NO daily ceiling by default (owner decision, 2026-09-20): the volume is
    // what the municipalities publish. A non-zero value does not END the run —
    // it switches extraction off and keeps visiting, so the documents passed
    // over stay pending and the next pass picks them up.
    maxSubmissions: optionalCeiling("REFRESH_SWEEP_MAX_SUBMISSIONS", 0, 100_000),
    // A city may turn out to owe a document, so the reserve has to cover one
    // model call; 120 s used to guarantee a SIGKILL mid-document instead.
    cityReserveMs: positive("REFRESH_SWEEP_CITY_RESERVE_MS", timeoutMs, 3_600_000),
    maxFailureRate: rate("REFRESH_SWEEP_MAX_FAILURE_RATE", 0.9),
    maxDocumentFailures: positive("REFRESH_MAX_DOCUMENT_FAILURES", 3, 100),
  };
  // The Job is SIGTERMed before it is SIGKILLed, and the sweep's own deadline is
  // a second, independent guard. Without either, the `aborted` branch of the
  // sweep was dead code and the pod died in the middle of a document.
  const runBudget = classifyMode === "off" ? undefined : new RefreshRunBudget({
    calls: sweepOptions.maxSubmissions || runOptions.budgetLimit,
    tokens: positive("REFRESH_RUN_MAX_TOKENS", 100_000_000, 1_000_000_000), durationMs: sweepOptions.deadlineMs });
  const classification = classifyMode === "two-step" ? {
    ...classifyConfig!, prompt: classifyPrompt!, budget: runBudget!,
    onReceipt(receipt: import("../services/graph/refresh-model-policy.js").RefreshModelReceipt) {
      modelCalls++;
      logger.info({ stage: "classification", ...receipt, modelCalls, submissions: runBudget!.calls,
        reservedTokens: runBudget!.reservedTokens }, "refresh-pv: model receipt");
    },
    models: createRefreshModelPolicy({ primary: classifyConfig!.primary, fallback: classifyConfig!.fallback,
      primaryQualityAttempts: 1, timeoutMs, signal: controller.signal, forceFallback: false,
      fallbackGate,
      createClient: (model, signal) => runBudget!.wrap(createRefreshMesh({ ...common,
        provider: model.provider, model: model.model,
        reasoning: { effort: model.effort as "low" }, signal }).textClient, signal) }),
  } : undefined;
  const stop = (reason: string) => () => {
    if (!controller.signal.aborted) {
      logger.warn({ reason }, "refresh-pv: stopping");
      controller.abort(new Error(`Refresh stopped: ${reason}`));
    }
  };
  process.once("SIGTERM", stop("sigterm"));
  process.once("SIGINT", stop("sigint"));
  const hardStop = setTimeout(stop("deadline"), sweepOptions.deadlineMs);
  hardStop.unref();
  const refreshCity = (citySlug: string, mode: { extract: boolean } = { extract: true },
    onSetAside?: (document: RecueilSetAsideDocument) => void) =>
    runPvRefresh({ cycleId, citySlug, store, db, profileContext,
      ...(singlePassPrompt ? { singlePassPrompt } : {}),
      ...(classification ? { classification } : {}),
      documentModels,
      // What the radar does NOT read, one line per document, every pass that
      // meets it: the PO's view of deferred-oversize and interrupted-repeatedly
      // documents.
      onSetAside(document) {
        logger.warn({ citySlug, ...document }, "refresh-pv: document set aside");
        onSetAside?.(document);
      },
      onModelReceipt(docSha, chunkId, receipt) {
        modelCalls += 1;
        if (receipt.modelUsed) submissions += 1;
        logger.info({ citySlug, docSha, chunkId, modelCalls, submissions, ...receipt },
          "refresh-pv: model receipt");
      },
      onNote: (note, detail) => logger.info({ citySlug, ...detail }, `refresh-pv: ${note}`),
      // poppler's CPU time grows with the document: scale the cap with the
      // byte size instead of a fixed 30 s that abandoned large bylaws.
      extractPdf: async (bytes, url) => pdfToTextViaPoppler(url)(bytes,
        pdfToTextTimeoutMs(bytes.length, runOptions.pdfToTextTimeout)),
      transcribeScannedPdf,
      profileHash: profileContext.profile.profile_hash,
      registryHash: canonicalHash(profileContext.registryExtraction), packageVersion: "0.18.0",
      modelPolicy: singlePassPrompt ? `${documentModels.policy}:single-pass:${singlePassPrompt.sha256}` : documentModels.policy,
      maximumAttempts,
      // The whole-list sweep takes a city's existing corpus as covered on its
      // first visit; a targeted single-city run does not, because the operator
      // asked for that city on purpose.
      primeCoverage: target.all,
      maxDocumentFailures: sweepOptions.maxDocumentFailures,
      extract: mode.extract,
      signal: controller.signal,
      ...runOptions,
      ...(acquire ? { acquire } : {}) });

  logger.info({ mode: target.all ? "all" : "city", city, cities: cities.length, cycleId,
    modelPolicy: documentModels.policy, maximumAttempts, primaryQualityAttempts, timeoutMs,
    maxDocumentBytes: runOptions.maxDocumentBytes, documentTimeoutMs: runOptions.documentTimeoutMs,
    fallbackMaxDocuments: fallbackLimits.maxDocuments ?? null,
    fallbackConcurrency: fallbackLimits.concurrency ?? null },
  "refresh-pv: starting");
  const startedAt = new Date().toISOString();
  try {
    if (!target.all) {
      // `status` carries the outcome: `up-to-date` when the index answered and
      // the city owed nothing — no document downloaded, no model called, exit 0.
      logger.info({ ...await refreshCity(city!), modelCalls, submissions, fallback: fallbackGate.stats() },
        "refresh-pv: completed");
      return;
    }
    const report = await runRefreshSweep({
      cities, store,
      async refreshCity(citySlug, mode, onSetAside) {
        try {
          return await refreshCity(citySlug, mode, onSetAside);
        } catch (error) {
          // The sweep keeps only a reason code; the redacted diagnostic is
          // logged here, where the error is still in hand.
          logger.warn({ citySlug, ...refreshErrorDiagnostic(error), failureDetail: refreshFailureDetail(error) },
            "refresh-pv: city refused");
          throw error;
        }
      },
      deadlineMs: sweepOptions.deadlineMs,
      maxSubmissions: sweepOptions.maxSubmissions,
      submissions: () => submissions,
      // The primary's quota circuit already spares the following cities a call
      // known to be refused. Nothing covered the FALLBACK: once it too is out of
      // quota, every remaining city would pay a 429 and fail.
      // Same for a fallback with no eligible route at all (account needing
      // re-authorization): every remaining extraction would fail in milliseconds
      // and the run would still take hours. Stop extracting and fail loudly.
      haltExtraction: () => classifyMode === "single-pass" && runBudget?.haltedBy ? "submission-budget"
        : documentModels.fallbackQuotaExhausted() ? "fallback-quota-exhausted"
        : documentModels.fallbackUnroutable() ? "fallback-no-route" : null,
      cityReserveMs: sweepOptions.cityReserveMs,
      onCity: (entry) => logger.info(entry, "refresh-pv: city"),
      onNote: (note, detail) => logger.warn({ ...detail }, `refresh-pv: ${note}`),
      signal: controller.signal,
    });
    // The per-city entries are already streamed above; the summary stays small
    // enough to read in one log line even with 528 cities.
    const { entries: _entries, ...summary } = report;
    const health = assessRefreshSweepHealth(report, sweepOptions.maxFailureRate);
    logger.info({ cycleId, ...summary, modelCalls, ...health, fallback: fallbackGate.stats() },
      "refresh-pv: sweep completed");
    // The pod's logs are collected for a day; the rotation they describe takes
    // longer than that to come round. Persist the report or the question "which
    // cities were visited, and when" has no answer.
    try {
      await writeRefreshSweepReport(store, cycleId,
        { ...report, startedAt, finishedAt: new Date().toISOString() });
    } catch (error) {
      logger.warn(refreshErrorDiagnostic(error), "refresh-pv: sweep report not persisted");
    }
    // Ops emission (L4): systemic city failures alert the platform, a
    // healthy sweep emits `succeeded` for recovery. Sweep-scoped by
    // contract: only this `--all` path emits (it is the
    // `radar-refresh-pv` CronJob shape); single-city runs never emit.
    // Behind OpsFailureSink
    // until the Sentropic L1 `OpsJobFailureV1` contract is published;
    // until then one stdout JSON line. Emission never changes the exit
    // code decided above.
    const opsSink: OpsFailureSink = new StdoutOpsFailureSink();
    const opsEvent = decideOpsEmission({
      health,
      counts: report.counts,
      target: readOpsTarget(),
      cycleId,
      at: new Date(),
    });
    if (opsEvent) {
      try {
        await opsSink.emit(opsEvent);
      } catch (error) {
        logger.warn(refreshErrorDiagnostic(error), "refresh-pv: ops emission failed");
      }
    }
    if (health.exitCode === 1) process.exitCode = 1;
  } finally {
    clearTimeout(hardStop);
    await pool.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch((error: unknown) => {
  console.error("refresh-pv: failed", refreshErrorDiagnostic(error));
  process.exitCode = 1;
});
