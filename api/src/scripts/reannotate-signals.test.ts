import { afterEach, expect, it, vi } from "vitest";
import type { ReannotationRepository, ReannotationSignal } from "../services/graph/reannotate-signals.js";

const f = vi.hoisted(() => ({
  calls: [] as string[],
  fallbackInFlight: 0,
  peakFallbackInFlight: 0,
  signals: [] as ReannotationSignal[],
  createDb: vi.fn(),
  end: vi.fn(),
}));

vi.mock("../config.js", () => ({ loadConfig: () => ({ LOG_LEVEL: "silent" }) }));
vi.mock("../db/client.js", () => ({
  createDb: () => {
    f.createDb();
    return { db: {}, pool: { end: f.end } };
  },
}));
vi.mock("@sentropic/llm-mesh-refresh/node", () => ({ EncryptedFileKeyring: class {} }));
vi.mock("../services/graph/reannotate-repository.js", () => ({
  createReannotationRepository: (): ReannotationRepository => ({
    list: async () => f.signals,
    annotation: async () => undefined,
    write: async () => "written",
  }),
}));
vi.mock("../services/graph/refresh-mesh.js", () => ({
  refreshErrorDiagnostic: () => ({}),
  createRefreshMesh: (model: { provider: string; model: string }) => ({
    textClient: {
      mode: "mesh",
      ...model,
      async generateJson(input: { validateResponse?: (text: string) => void | Promise<void> }) {
        f.calls.push(model.model);
        if (model.provider === "openai") throw Object.assign(new Error("quota exceeded"), { status: 429 });
        f.fallbackInFlight += 1;
        f.peakFallbackInFlight = Math.max(f.peakFallbackInFlight, f.fallbackInFlight);
        try {
          await new Promise<void>((resolve) => setImmediate(resolve));
          await input.validateResponse?.(JSON.stringify({
            classe: "pertinent",
            reason: "Residential density signal",
            reasonCode: "P-DENSITE",
            ambiguous: false,
          }));
          return { status: "completed", mode: "mesh", ...model, audit: {} };
        } finally {
          f.fallbackInFlight -= 1;
        }
      },
    },
  }),
}));

const baseEnv: Record<string, string | undefined> = {
  REFRESH_CLASSIFY_PROVIDER: "openai",
  REFRESH_CLASSIFY_MODEL: "gpt-6.2-astra",
  REFRESH_CLASSIFY_REASONING_EFFORT: "low",
  REFRESH_CLASSIFY_FALLBACK_PROVIDER: "gemini",
  REFRESH_CLASSIFY_FALLBACK_MODEL: "gemini-4-hydrogen",
  REFRESH_CLASSIFY_FALLBACK_REASONING_EFFORT: "low",
  REFRESH_CLASSIFY_CONCURRENCY: "2",
  REFRESH_PRINCIPAL_REF: "test",
  REFRESH_OWNER_SCOPE_REF: "test",
  SENTROPIC_LLM_MESH_KEYRING_DIR: "/unused",
  REFRESH_TIMEOUT_MS: "1000",
  REFRESH_SWEEP_DEADLINE_MS: "10000",
  REFRESH_FORCE_FALLBACK: "0",
  REANNOTATION_SINCE_DAYS: "30",
  PIPELINE_RUN_ID: "reannotate-cap-test",
  REFRESH_FALLBACK_MAX_DOCUMENTS: undefined,
  REFRESH_FALLBACK_CONCURRENCY: undefined,
};

const sampleSignals: ReannotationSignal[] = [
  { citySlug: "test-city", id: "sig-1", type: "Signal", label: "Act 1", props: { n: 1 }, sourceRef: "doc-a" },
  { citySlug: "test-city", id: "sig-2", type: "Signal", label: "Act 2", props: { n: 2 }, sourceRef: "doc-a" },
  { citySlug: "test-city", id: "sig-3", type: "Signal", label: "Act 3", props: { n: 3 }, sourceRef: "doc-b" },
];

function resetState(env: Record<string, string | undefined>) {
  vi.clearAllMocks();
  f.calls = [];
  f.fallbackInFlight = 0;
  f.peakFallbackInFlight = 0;
  f.signals = sampleSignals;
  process.exitCode = 0;
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  vi.spyOn(process, "argv", "get").mockReturnValue(["node", "test", "--dry-run"]);
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  process.exitCode = 0;
});

it("should honour REFRESH_FALLBACK_MAX_DOCUMENTS and REFRESH_FALLBACK_CONCURRENCY with one gate per run", async () => {
  resetState({ ...baseEnv, REFRESH_FALLBACK_MAX_DOCUMENTS: "1", REFRESH_FALLBACK_CONCURRENCY: "1" });
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const { main } = await import("./reannotate-signals.js");
  await main();

  // Both acts of doc-a share slot 1 of 1; sig-3 (doc-b) is over the cap with no fallback call.
  expect(f.calls.filter((model) => model === "gemini-4-hydrogen")).toHaveLength(2);
  expect(f.peakFallbackInFlight).toBe(1);
  expect(process.exitCode).toBe(1);
  expect(f.end).toHaveBeenCalledOnce();
  const payload = JSON.parse(String(log.mock.calls.at(-1)?.[0] ?? "")) as Record<string, unknown>;
  expect(payload).toMatchObject({
    kind: "signal-reannotation",
    candidates: 3,
    classified: 2,
    failed: 1,
    failures: [{ citySlug: "test-city", nodeType: "Signal", nodeId: "sig-3", code: "REFRESH_FALLBACK_CAP" }],
    fallback: { maxDocuments: 1, concurrency: 1, documents: 1, refused: 1, peakInFlight: 1 },
  });
});

it("should leave reannotation uncapped when fallback cap env vars are unset", async () => {
  resetState(baseEnv);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const { main } = await import("./reannotate-signals.js");
  await main();

  expect(f.calls.filter((model) => model === "gemini-4-hydrogen")).toHaveLength(3);
  expect(process.exitCode).toBe(0);
  expect(f.end).toHaveBeenCalledOnce();
  const payload = JSON.parse(String(log.mock.calls.at(-1)?.[0] ?? "")) as Record<string, unknown>;
  expect(payload).toMatchObject({
    kind: "signal-reannotation",
    candidates: 3,
    classified: 3,
    failed: 0,
    failures: [],
    fallback: { maxDocuments: null, concurrency: null, documents: 0, refused: 0 },
  });
});

it.each([
  ["REFRESH_FALLBACK_MAX_DOCUMENTS", "0", "from 1 to 100000"],
  ["REFRESH_FALLBACK_CONCURRENCY", "many", "from 1 to 16"],
])("should refuse an invalid %s=%j at startup, before DB or model calls", async (name, value, range) => {
  resetState({ ...baseEnv, [name]: value });
  const { main } = await import("./reannotate-signals.js");
  await expect(main()).rejects.toThrow(`${name} must be an integer ${range}`);
  expect(f.createDb).not.toHaveBeenCalled();
  expect(f.calls).toEqual([]);
});
