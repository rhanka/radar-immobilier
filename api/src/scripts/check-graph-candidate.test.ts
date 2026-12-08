// Exit-code tests for check-graph-candidate (read-only cohort pre-flight).
//
// The header promises `exit 1` when a candidate is invalid/unreadable: an S3
// GET failure and an invalid-JSON body must count as ERRORS (exit 1), not as
// skipped (exit 0). Only "no `nodes` field" is skipped. `main` is exported and
// sets `process.exitCode` (the reannotate-signals pattern) so the exit code is
// assertable here; the module auto-run stays behind its entry-point guard.
import { afterEach, expect, it, vi } from "vitest";

const f = vi.hoisted(() => ({
  getImpl: (_key: string): Promise<Uint8Array> => {
    throw new Error("getImpl not set");
  },
  rows: [] as Array<{ id: string; type: string; props: Record<string, unknown> }>,
  end: vi.fn(),
}));

vi.mock("../config.js", () => ({
  loadConfig: () => ({ LOG_LEVEL: "silent" }),
  resolveGraphS3Config: () => ({ endpoint: "http://s3.test", bucket: "b", region: "r" }),
}));
vi.mock("../logger.js", () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, debug: () => {}, error: () => {} }),
}));
vi.mock("../db/client.js", () => ({
  createDb: () => ({
    db: { select: () => ({ from: () => ({ where: async () => f.rows }) }) },
    pool: { end: f.end },
  }),
}));
vi.mock("../storage/s3-object-store.js", () => ({
  createScrapeS3Client: () => ({}),
  S3ObjectStore: class {
    async get(key: string): Promise<Uint8Array> {
      return f.getImpl(key);
    }
    async list(_prefix?: string): Promise<string[]> {
      return [];
    }
  },
}));

const encoder = new TextEncoder();

async function runMain(): Promise<void> {
  vi.spyOn(process, "argv", "get").mockReturnValue(["node", "check-graph-candidate", "city-x"]);
  process.exitCode = 0;
  const { main } = await import("./check-graph-candidate.js");
  await main();
}

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = 0;
});

it("exits 1 when the candidate cannot be fetched from S3 (GET failure)", async () => {
  f.getImpl = async () => {
    throw new Error("NoSuchKey");
  };
  await runMain();
  expect(process.exitCode).toBe(1);
});

it("exits 1 when the candidate body is not valid JSON", async () => {
  f.getImpl = async () => encoder.encode("{not-json");
  await runMain();
  expect(process.exitCode).toBe(1);
});

it("exits 0 for a clean candidate with no PG rows (control)", async () => {
  f.getImpl = async () => encoder.encode(JSON.stringify({ nodes: [] }));
  f.rows = [];
  await runMain();
  expect(process.exitCode).toBe(0);
});

it("exits 0 when the candidate has no `nodes` field (skipped, not an error)", async () => {
  f.getImpl = async () => encoder.encode(JSON.stringify({ municipality: "city-x" }));
  await runMain();
  expect(process.exitCode).toBe(0);
});
