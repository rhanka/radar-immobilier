import { afterEach, expect, it, vi } from "vitest";
import { FakeGraphStore } from "../services/graph/canonical-graph-store.fixture.js";
import type { RunPvRefreshOptions } from "../services/graph/refresh-run.js";

const f = vi.hoisted(() => ({ calls: [] as string[], modes: [] as boolean[],
  info: vi.fn(), end: vi.fn(), store: undefined as unknown }));
vi.mock("../config.js", () => ({ loadConfig: () => ({ LOG_LEVEL: "silent" }) }));
vi.mock("../logger.js", () => ({ createLogger: () => ({ info: f.info, warn: vi.fn() }) }));
vi.mock("../db/client.js", () => ({ createDb: () => ({ db: {}, pool: { end: f.end } }) }));
vi.mock("../storage/s3-object-store.js", () => ({ getScrapeObjectStore: () => f.store }));
vi.mock("@sentropic/llm-mesh-refresh/node", () => ({ EncryptedFileKeyring: class {} }));
vi.mock("../services/sources/live-scrape.js", () => ({ configOnlyCitySlugs: () => ["a", "b"] }));
vi.mock("../services/graph/refresh-profile.js", () => ({ loadRefreshProfileContext: () => ({
  profile: { profile_hash: "profile" }, registryExtraction: {} }) }));
vi.mock("../services/graph/refresh-mesh.js", () => ({ refreshErrorDiagnostic: () => ({}),
  createRefreshMesh: (model: { provider: string; model: string }) => ({ textClient: {
    mode: "mesh", ...model, async generateJson(input: { validateResponse?: (text: string) => void }) {
      f.calls.push(model.model);
      if (model.provider === "openai") throw new TypeError("fetch failed");
      await input.validateResponse?.('{"nodes":[{"id":"act"}]}');
      return { status: "completed", mode: "mesh", ...model, audit: {} };
    },
  } }) }));
vi.mock("../services/graph/refresh-run.js", async (original) => ({
  ...await original<typeof import("../services/graph/refresh-run.js")>(),
  runPvRefresh: async (options: RunPvRefreshOptions) => {
    f.modes.push(options.extract!);
    expect(options.classification).toBeUndefined();
    if (!options.extract) return { status: "deferred" };
    let rendered = "";
    const doc = `doc-${options.citySlug}`;
    await options.documentModels!.forDocument(doc, async (receipt) => {
      options.onModelReceipt?.(doc, "chunk", receipt);
    }).generateJson({ prompt: "unchanged detection B", schema: "{}", maxOutputTokens: 32_768,
      validateResponse: (text) => { rendered = text; } });
    await (f.store as FakeGraphStore).put("rendered.json", rendered);
    return { status: "published" };
  },
}));

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it.each([undefined, "off"])("should preserve main fallback, sweep stops and output with mode %s", async (mode) => {
  vi.clearAllMocks();
  f.calls = []; f.modes = []; f.store = new FakeGraphStore();
  const env = { REFRESH_CLASSIFY_MODE: mode, REFRESH_SINGLE_PASS: "0",
    REFRESH_PROVIDER: "openai", REFRESH_MODEL: "gpt-6-astra", REFRESH_REASONING_EFFORT: "medium",
    REFRESH_FALLBACK_PROVIDER: "gemini", REFRESH_FALLBACK_MODEL: "gemini-3.8-flash",
    REFRESH_FALLBACK_REASONING_EFFORT: "low", REFRESH_PRINCIPAL_REF: "test",
    REFRESH_OWNER_SCOPE_REF: "test", SENTROPIC_LLM_MESH_KEYRING_DIR: "/unused",
    REFRESH_SWEEP_MAX_SUBMISSIONS: "1", REFRESH_RUN_MAX_TOKENS: "invalid-ignored-at-off",
    REFRESH_TIMEOUT_MS: "1000", REFRESH_VERIFY_ENABLED: "0", REFRESH_FORCE_FALLBACK: "0",
    REFRESH_SAVED_PDF_PATH: "", REFRESH_OPS_TARGET: "" };
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  vi.spyOn(process, "argv", "get").mockReturnValue(["node", "test", "--all"]);
  const before = { SIGTERM: process.listeners("SIGTERM"), SIGINT: process.listeners("SIGINT") };
  try {
    const { main } = await import("./refresh-pv.js");
    await main();
    expect(f.calls).toEqual(["gpt-6-astra", "gemini-3.8-flash"]);
    expect(f.modes).toEqual([true, false]);
    expect(new TextDecoder().decode(await (f.store as FakeGraphStore).get("rendered.json")))
      .toBe('{"nodes":[{"id":"act"}]}');
    expect(f.info).toHaveBeenCalledWith(expect.objectContaining({ submissions: 2,
      extractionHaltedBy: "submission-budget", stoppedBy: "exhausted" }), "refresh-pv: sweep completed");
    expect(f.end).toHaveBeenCalledOnce();
  } finally {
    for (const name of ["SIGTERM", "SIGINT"] as const) {
      for (const listener of process.listeners(name)) if (!before[name].includes(listener)) process.removeListener(name, listener);
    }
  }
});

const cappedEnv = { REFRESH_CLASSIFY_MODE: "off", REFRESH_SINGLE_PASS: "0",
  REFRESH_PROVIDER: "openai", REFRESH_MODEL: "gpt-6.2-astra", REFRESH_REASONING_EFFORT: "low",
  REFRESH_FALLBACK_PROVIDER: "gemini", REFRESH_FALLBACK_MODEL: "gemini-4-hydrogen",
  REFRESH_FALLBACK_REASONING_EFFORT: "low", REFRESH_PRINCIPAL_REF: "test",
  REFRESH_OWNER_SCOPE_REF: "test", SENTROPIC_LLM_MESH_KEYRING_DIR: "/unused",
  REFRESH_SWEEP_MAX_SUBMISSIONS: "0", REFRESH_TIMEOUT_MS: "1000", REFRESH_VERIFY_ENABLED: "0",
  REFRESH_FORCE_FALLBACK: "0", REFRESH_SAVED_PDF_PATH: "", REFRESH_OPS_TARGET: "" };

it("should give the run ONE fallback gate read from REFRESH_FALLBACK_MAX_DOCUMENTS", async () => {
  vi.clearAllMocks();
  f.calls = []; f.modes = []; f.store = new FakeGraphStore();
  for (const [key, value] of Object.entries({ ...cappedEnv, REFRESH_FALLBACK_MAX_DOCUMENTS: "1",
    REFRESH_FALLBACK_CONCURRENCY: "1" })) vi.stubEnv(key, value);
  vi.spyOn(process, "argv", "get").mockReturnValue(["node", "test", "--all"]);
  const before = { SIGTERM: process.listeners("SIGTERM"), SIGINT: process.listeners("SIGINT") };
  try {
    const { main } = await import("./refresh-pv.js");
    await main();
    // City a: primary refused, fallback serves it (slot 1 of 1). City b: primary
    // refused, the cap is spent — the fallback is NOT called a second time.
    expect(f.calls).toEqual(["gpt-6.2-astra", "gemini-4-hydrogen", "gpt-6.2-astra"]);
    // Extraction is never switched off by the cap: both cities were visited in extract mode.
    expect(f.modes).toEqual([true, true]);
    expect(f.info).toHaveBeenCalledWith(expect.objectContaining({ fallbackMaxDocuments: 1, fallbackConcurrency: 1 }),
      "refresh-pv: starting");
    const completed = f.info.mock.calls.find(([, message]) => message === "refresh-pv: sweep completed")?.[0] as
      Record<string, unknown>;
    expect(completed).toMatchObject({ exitCode: 0,
      fallback: { maxDocuments: 1, concurrency: 1, documents: 1, refused: 1, peakInFlight: 1 } });
    expect(completed).not.toHaveProperty("extractionHaltedBy");
  } finally {
    for (const name of ["SIGTERM", "SIGINT"] as const) {
      for (const listener of process.listeners(name)) if (!before[name].includes(listener)) process.removeListener(name, listener);
    }
  }
});

it.each([["REFRESH_FALLBACK_MAX_DOCUMENTS", "0", "from 1 to 100000"],
  ["REFRESH_FALLBACK_CONCURRENCY", "many", "from 1 to 16"]])(
  "should refuse an invalid %s=%j at startup, before any city", async (name, value, range) => {
    vi.clearAllMocks();
    f.calls = []; f.modes = []; f.store = new FakeGraphStore();
    for (const [key, entry] of Object.entries({ ...cappedEnv, [name]: value })) vi.stubEnv(key, entry);
    vi.spyOn(process, "argv", "get").mockReturnValue(["node", "test", "--all"]);
    const { main } = await import("./refresh-pv.js");
    await expect(main()).rejects.toThrow(`${name} must be an integer ${range}`);
    expect(f.modes).toEqual([]);
    expect(f.calls).toEqual([]);
  });
