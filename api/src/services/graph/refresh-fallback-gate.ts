/**
 * Run-wide limiter of the FALLBACK route (owner decision 2026-12-04).
 *
 * The fallback seat is a single cloud-code account. While the primary is out of
 * quota every document would go to it, and burst headless traffic is what got
 * such an account banned. One gate instance is created per run and shared by
 * the detection (B) and classification (C) model policies, so both draw on the
 * same two limits:
 *
 *   - `maxDocuments`: how many distinct DOCUMENTS may call the fallback route in
 *     this run. A document keeps its slot for every later fallback call (its
 *     other chunks, the classification of its acts). Once the cap is reached a
 *     new document is refused BEFORE any fallback call is made; the caller
 *     defers it, it stays pending and the next run picks it up.
 *   - `concurrency`: how many fallback calls may be in flight at once.
 *
 * Both are optional. An absent limit changes nothing.
 */
export const REFRESH_FALLBACK_CAP_CODE = "REFRESH_FALLBACK_CAP";

/** Ledger reason of a document deferred by the cap; an availability reason, never a failure. */
export const REFRESH_FALLBACK_CAP_REASON = "fallback-cap";

export const REFRESH_FALLBACK_MAX_DOCUMENTS_CEILING = 100_000;
export const REFRESH_FALLBACK_CONCURRENCY_CEILING = 16;

export interface RefreshFallbackGateOptions {
  readonly maxDocuments?: number;
  readonly concurrency?: number;
}

export interface RefreshFallbackGateStats {
  readonly maxDocuments: number | null;
  readonly concurrency: number | null;
  /** Distinct documents that were given a fallback slot in this run (not tracked without a cap). */
  readonly documents: number;
  /** Distinct documents refused because the cap was already reached. */
  readonly refused: number;
  /** Highest number of fallback calls observed in flight at once. */
  readonly peakInFlight: number;
}

export interface RefreshFallbackGate {
  /** Take, or keep, the fallback slot of one document. False once the cap is reached. */
  admit(unit: string): boolean;
  /** Read-only: would {@link admit} refuse this document right now? */
  wouldRefuse(unit: string): boolean;
  /** Record a document deferred before any fallback call. Stats only. */
  notePredeferred(unit: string): void;
  /** Run one fallback call inside the concurrency limit. A waiter leaves the queue when aborted. */
  run<T>(call: () => Promise<T>, signal?: AbortSignal): Promise<T>;
  stats(): RefreshFallbackGateStats;
}

function limit(name: string, value: number | undefined, ceiling: number): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value < 1 || value > ceiling) {
    throw new Error(`${name} must be an integer from 1 to ${ceiling}`);
  }
  return value;
}

/**
 * Read both knobs from the environment. Unset means "no limit"; anything else
 * must be a positive integer — an empty or zero value is refused at startup
 * rather than silently read as "no limit".
 */
export function refreshFallbackGateOptions(env: NodeJS.ProcessEnv = process.env): RefreshFallbackGateOptions {
  const read = (name: string, ceiling: number) => {
    const raw = env[name];
    return raw === undefined ? undefined : limit(name, raw.trim() === "" ? Number.NaN : Number(raw), ceiling);
  };
  const maxDocuments = read("REFRESH_FALLBACK_MAX_DOCUMENTS", REFRESH_FALLBACK_MAX_DOCUMENTS_CEILING);
  const concurrency = read("REFRESH_FALLBACK_CONCURRENCY", REFRESH_FALLBACK_CONCURRENCY_CEILING);
  return { ...(maxDocuments !== undefined ? { maxDocuments } : {}),
    ...(concurrency !== undefined ? { concurrency } : {}) };
}

/** The error a capped document throws in place of a fallback call. */
export function refreshFallbackCapError(): Error & { code: string } {
  return Object.assign(new Error("Refresh fallback document cap reached"), { code: REFRESH_FALLBACK_CAP_CODE });
}

/** True when the error, or anything on its cause chain, is the fallback cap. */
export function isRefreshFallbackCap(error: unknown, seen = new Set<unknown>()): boolean {
  if (!error || typeof error !== "object" || seen.has(error)) return false;
  seen.add(error);
  const record = error as Record<string, unknown>;
  if (record["code"] === REFRESH_FALLBACK_CAP_CODE) return true;
  return record["cause"] ? isRefreshFallbackCap(record["cause"], seen) : false;
}

/** One instance per run, shared by every model policy of that run. */
export function createRefreshFallbackGate(options: RefreshFallbackGateOptions = {}): RefreshFallbackGate {
  const maxDocuments = limit("Refresh fallback maxDocuments", options.maxDocuments,
    REFRESH_FALLBACK_MAX_DOCUMENTS_CEILING);
  const concurrency = limit("Refresh fallback concurrency", options.concurrency,
    REFRESH_FALLBACK_CONCURRENCY_CEILING);
  const admitted = new Set<string>();
  const refused = new Set<string>();
  const waiters: Array<{ enter: () => void }> = [];
  let inFlight = 0;
  let peakInFlight = 0;

  const wouldRefuse = (unit: string) =>
    maxDocuments !== undefined && !admitted.has(unit) && admitted.size >= maxDocuments;

  const notePredeferred = (unit: string) => {
    if (wouldRefuse(unit)) refused.add(unit);
  };

  const acquire = (signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    if (concurrency === undefined || inFlight < concurrency) { inFlight += 1; resolve(); return; }
    const waiter = { enter: () => {} };
    const onAbort = () => {
      const index = waiters.indexOf(waiter);
      if (index >= 0) waiters.splice(index, 1);
      reject(signal?.reason);
    };
    // The releasing call hands its place over directly: `inFlight` is unchanged.
    waiter.enter = () => { signal?.removeEventListener("abort", onAbort); resolve(); };
    signal?.addEventListener("abort", onAbort, { once: true });
    waiters.push(waiter);
  });
  const release = () => {
    const next = waiters.shift();
    if (next) next.enter(); else inFlight -= 1;
  };

  return {
    wouldRefuse,
    notePredeferred,
    admit(unit) {
      if (wouldRefuse(unit)) { refused.add(unit); return false; }
      // Without a cap nothing is remembered: one gate spans a whole-list sweep.
      if (maxDocuments !== undefined) admitted.add(unit);
      return true;
    },
    async run(call, signal) {
      await acquire(signal);
      peakInFlight = Math.max(peakInFlight, inFlight);
      try { return await call(); } finally { release(); }
    },
    stats() {
      return { maxDocuments: maxDocuments ?? null, concurrency: concurrency ?? null,
        documents: admitted.size, refused: refused.size, peakInFlight };
    },
  };
}
