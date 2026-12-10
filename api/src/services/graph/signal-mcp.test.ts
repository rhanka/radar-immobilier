/**
 * Personal writers must consult MCP shared archives only. A human workspace
 * archive is a facet head: it keeps hiding the target without refusing the
 * personal class (D(viewer) = D(workspace) ∪ D(personal viewer)).
 * Synthetic states only: the guard reads one `signal_mcp_read` payload.
 */
import { describe, expect, it } from "vitest";
import type { Database } from "../../db/client.js";
import { assertNoMcpSharedArchive, type SignalMcpEntry, type SignalMcpState } from "./signal-mcp.js";

const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";
const TARGET = { citySlug: "synthetic-city", type: "Signal" as const, id: "synthetic-signal" };

function entry(overrides: Partial<SignalMcpEntry> = {}): SignalMcpEntry {
  return { id: "synthetic-entry", source: "manual", model: null, validation: "human",
    created_at: "2026-01-01T00:00:00.000Z", ...overrides };
}

function state(overrides: Partial<SignalMcpState> = {}): SignalMcpState {
  return { version: "synthetic-version", current: null, notes: [], feedback: [],
    mcpHistory: [], history: [], ...overrides };
}

/** The guard only reads through `signal_mcp_read`; stub its JSON payload. */
function dbReturning(payload: SignalMcpState): Database {
  return { execute: async () => ({ rows: [{ state: payload }] }) } as unknown as Database;
}

async function guard(payload: SignalMcpState) {
  return assertNoMcpSharedArchive(dbReturning(payload), "synthetic-sub", WORKSPACE_ID, TARGET);
}

describe("MCP shared archive guard on personal writes", () => {
  it("should allow a personal class on a human workspace archive", async () => {
    // A moderator's workspace discard lives in facet_events, never in the MCP
    // journal, so the effective state is not an MCP shared archive.
    const archive = entry({ id: "synthetic-facet-event", classe: "ecarte", scope: "workspace" });
    await expect(guard(state({ current: archive }))).resolves.toBeUndefined();
  });

  it("should refuse a personal class on a confirmed MCP shared archive", async () => {
    const archive = entry({ id: "synthetic-mcp-event", classe: "ecarte", scope: "workspace" });
    await expect(guard(state({ current: archive, mcpHistory: [archive] })))
      .rejects.toMatchObject({ status: 403, message: "workspace_capability_required" });
  });

  it("should ask a moderator to restore the MCP shared archive first", async () => {
    const archive = entry({ id: "synthetic-mcp-event", classe: "ecarte", scope: "workspace" });
    await expect(guard(state({ current: archive, mcpHistory: [archive], moderateArchive: true })))
      .rejects.toMatchObject({ status: 409, message: "workspace_archive_restore_required" });
  });

  it("should allow a personal class while no workspace archive is effective", async () => {
    const personal = entry({ id: "synthetic-personal-event", classe: "pertinent", scope: "personal" });
    await expect(guard(state({ current: personal, mcpHistory: [personal] }))).resolves.toBeUndefined();
    await expect(guard(state({ current: null, mcpHistory: [] }))).resolves.toBeUndefined();
  });
});
