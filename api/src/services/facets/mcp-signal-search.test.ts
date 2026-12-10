import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "../../db/client.js";
import type { ObjectStore } from "../../storage/object-store.js";
import { getSignalNodesForCity } from "../graph/graph-store.js";
import { toGraphSignalCard, toDegradedSignalCard, type GraphSignalCard } from "../../routes/graph-signals.js";
import { readWorkspaceArchiveCity } from "./workspace-reader.js";
import { resolveMcpSignalWorkspace, revalidateMcpSignalWorkspace } from "./mcp-signal-workspace.js";
import { readMcpSignalCards } from "./mcp-signal-search.js";

vi.mock("../graph/graph-store.js", () => ({ getSignalNodesForCity: vi.fn() }));
vi.mock("./workspace-reader.js", () => ({ readWorkspaceArchiveCity: vi.fn() }));
vi.mock("./mcp-signal-workspace.js", () => ({
  resolveMcpSignalWorkspace: vi.fn(), revalidateMcpSignalWorkspace: vi.fn(),
}));
/** Coherent attempts the stub replays; a drift makes the real reader retry. */
const coherent = vi.hoisted(() => ({ attempts: 1 }));
vi.mock("./projection-revisions.js", () => ({ readCoherentProjection: async (
  _db: unknown, _sub: unknown, _workspace: unknown, _city: unknown, _mode: unknown,
  read: () => Promise<unknown>,
) => {
  let payload: unknown = undefined;
  for (let attempt = 0; attempt < coherent.attempts; attempt += 1) payload = await read();
  return { payload };
} }));
vi.mock("../../routes/graph-signals.js", () => ({
  createDocEnrichmentContext: () => ({ cache: new Map(), deadlineAt: Date.now() + 2_000, exceeded: false }),
  toGraphSignalCard: vi.fn(async (_store: unknown, node: { id: string }) => node),
  toDegradedSignalCard: vi.fn((node: { id: string }) => node),
}));
const db = {} as Database, store = {} as ObjectStore;
const args = { city: "city", limit: 20, showDiscarded: false };
const node = (id: string) => ({ id, type: "Signal", citySlug: "city",
  label: id, props: {}, sourceRef: null, createdAt: new Date("2026-01-01T00:00:00Z"),
  effectiveDocumentDates: [], effectiveScrapDates: [] });
const nodes = ["hidden", "visible"].map(node);
/** Production card shape: the city travels as `citySlug`, never as `city`. */
const card = (source: { id: string; type: string; citySlug: string | null; label: string;
  sourceRef: string | null }) => ({
  id: source.id, type: source.type, citySlug: source.citySlug, label: source.label,
  sourceRef: source.sourceRef, facetFingerprint: "synthetic", createdAt: null, description: null,
  publishedAt: null, docRefs: [], evidence: {}, classification: {}, legacySubset: {}, bPrime: {},
  etape: null, regulatoryStatus: "anticipation", props: {},
}) as unknown as GraphSignalCard;
/** One archived target, as the city archive projection reports it. */
const archived = (id: string) => ({
  target: { citySlug: "city", type: "Signal" as const, id }, effectiveDiscarded: true,
  personal: null, workspace: null, capabilities: { discardPersonally: true, moderateArchive: false },
});
beforeEach(() => {
  vi.clearAllMocks();
  coherent.attempts = 1;
  vi.mocked(resolveMcpSignalWorkspace).mockResolvedValue("workspace");
  vi.mocked(revalidateMcpSignalWorkspace).mockResolvedValue();
  vi.mocked(getSignalNodesForCity).mockResolvedValue(nodes);
  vi.mocked(readWorkspaceArchiveCity).mockResolvedValue([archived("hidden")]);
});
describe("MCP coherent card read authority and masking", () => {
  it("never enriches a masked target", async () => {
    const result = await readMcpSignalCards({ db, store }, "human", args);
    expect(result.cards.map((node) => node.id)).toEqual(["visible"]);
    expect(toGraphSignalCard).toHaveBeenCalledTimes(1);
    expect(vi.mocked(toGraphSignalCard).mock.calls[0]![1].id).toBe("visible");
  });
  it("reapplies common archive masking after an archive changes during enrichment", async () => {
    const late = node("late");
    vi.mocked(getSignalNodesForCity).mockResolvedValue([late]);
    vi.mocked(readWorkspaceArchiveCity).mockResolvedValueOnce([]);
    vi.mocked(toGraphSignalCard).mockImplementationOnce(async (_store, target) => {
      // The common archive commits while the card's documents resolve.
      vi.mocked(readWorkspaceArchiveCity).mockResolvedValue([archived(target.id)]);
      return card(target);
    });
    const result = await readMcpSignalCards({ db, store }, "human", args);
    expect(result.cards).toEqual([]);
    expect(toGraphSignalCard).toHaveBeenCalledTimes(1);
    // One mask sample before the enrichment, one after it: the late one wins.
    expect(readWorkspaceArchiveCity).toHaveBeenCalledTimes(2);
  });
  it("re-samples the archive mask on the retried coherent attempt", async () => {
    const late = node("late");
    // The archive write drifts the workspace projection revision: the reader
    // re-runs its payload instead of serving the pre-archive one. The mask
    // belongs to the attempt, so a request-level cache would hide nothing here.
    coherent.attempts = 2;
    vi.mocked(getSignalNodesForCity).mockResolvedValue([late]);
    vi.mocked(readWorkspaceArchiveCity).mockResolvedValueOnce([]).mockResolvedValue([archived(late.id)]);
    vi.mocked(toGraphSignalCard).mockImplementationOnce(async (_store, target) => card(target));
    const result = await readMcpSignalCards({ db, store }, "human", args);
    expect(result.cards).toEqual([]);
    // Attempt 1 masked its built card; attempt 2 saw the archive before cards.
    expect(toGraphSignalCard).toHaveBeenCalledTimes(1);
    expect(getSignalNodesForCity).toHaveBeenCalledTimes(2);
    expect(readWorkspaceArchiveCity).toHaveBeenCalledTimes(4);
  });
  it("reveals only after authority and archive guards", async () => {
    expect((await readMcpSignalCards({ db, store }, "human", { ...args, showDiscarded: true })).cards)
      .toHaveLength(2);
    vi.mocked(resolveMcpSignalWorkspace).mockRejectedValueOnce(new Error("workspace_missing"));
    vi.mocked(toGraphSignalCard).mockClear();
    await expect(readMcpSignalCards({ db, store }, "human", { ...args, showDiscarded: true }))
      .rejects.toThrow("workspace_missing");
    expect(toGraphSignalCard).not.toHaveBeenCalled();
  });
  it("propagates archive authority errors even when revealing", async () => {
    vi.mocked(readWorkspaceArchiveCity).mockRejectedValueOnce(new Error("personal_history_unresolved"));
    await expect(readMcpSignalCards({ db, store }, "human", { ...args, showDiscarded: true }))
      .rejects.toThrow("personal_history_unresolved");
    expect(toGraphSignalCard).not.toHaveBeenCalled();
  });
  it("degrades a failed card while retaining final authority checks", async () => {
    vi.mocked(toGraphSignalCard).mockRejectedValueOnce(new Error("synthetic document fault"));
    expect((await readMcpSignalCards({ db, store }, "human", args)).cards).toHaveLength(1);
    expect(toDegradedSignalCard).toHaveBeenCalledTimes(1);
    vi.mocked(revalidateMcpSignalWorkspace).mockRejectedValueOnce(new Error("workspace_context_changed"));
    await expect(readMcpSignalCards({ db, store }, "human", args)).rejects.toThrow("workspace_context_changed");
  });
});
