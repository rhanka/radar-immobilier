import { describe, expect, it, vi } from "vitest";
import { HttpDataSource, MockDataSource } from "./data-source.js";
import { DOCUMENT_LIST_PATH } from "./document-list-response.js";
import { invokeTool } from "./tools.js";
import { captureInvocationContext } from "./invocation-context.js";
import { MockRawDataSource } from "./raw-data.js";

const BASE = "https://api.test.local";
const WORKSPACE = "12345678-1234-4234-9234-123456789abc";

function documentListBody(city: string | null, documents: unknown[], nextCursor: string | null = null) {
  return { ok: true, workspaceId: WORKSPACE, citySlug: city, nextCursor, documents };
}

function documentItem(city: string, overrides: Record<string, unknown> = {}) {
  return {
    id: "doc-live-1", city, docType: "proces_verbal", title: null,
    publishedAt: "2026-04-14", sourceUrl: "https://example.test/pv.pdf",
    mimeType: "application/pdf", ...overrides,
  };
}

describe("scoped document HTTP adapter", () => {
  it("forwards filters exactly once under the exchanged token", async () => {
    const item = documentItem("mont-tremblant");
    const fetchImpl = vi.fn(async () => Response.json(documentListBody("mont-tremblant", [item])));
    const data = new HttpDataSource({ baseUrl: BASE, fetchImpl });
    expect(await data.listDocuments({ city: "Mont-Tremblant", limit: 1, cursor: "opaque", workspaceId: WORKSPACE }, { accessToken: "exchanged" }))
      .toEqual({ documents: [item], nextCursor: null, workspaceId: WORKSPACE });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [input, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    const url = new URL(input);
    expect(url.pathname).toBe(DOCUMENT_LIST_PATH);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      city: "mont-tremblant", limit: "1", cursor: "opaque", workspaceId: WORKSPACE,
    });
    expect(init).toMatchObject({ method: "GET", redirect: "error",
      headers: { authorization: "Bearer [REDACTED]" } });
  });

  it("omits city when unfiltered and validates the empty collection", async () => {
    const fetchImpl = vi.fn(async () => Response.json(documentListBody(null, [])));
    const data = new HttpDataSource({ baseUrl: BASE, fetchImpl });
    expect(await data.listDocuments({ limit: 20 }))
      .toEqual({ documents: [], nextCursor: null, workspaceId: WORKSPACE });
    const [input] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(new URL(input).searchParams.has("city")).toBe(false);
  });

  it.each([
    {}, { ok: true, citySlug: "longueuil", documents: [] },
    { ...documentListBody("longueuil", []), citySlug: "other" },
    { ...documentListBody("longueuil", []), workspaceId: "default" },
    { ...documentListBody("longueuil", []), extra: "private" },
    documentListBody("longueuil", [{}]),
    documentListBody("longueuil", [documentItem("other")]),
    documentListBody("longueuil", [documentItem("longueuil"), documentItem("longueuil")]),
    documentListBody("longueuil", [documentItem("longueuil", { extracted: "private" })]),
  ])("refuses an invalid envelope without fallback: %j", async (body) => {
    const fetchImpl = vi.fn(async () => Response.json(body));
    const data = new HttpDataSource({ baseUrl: BASE, fetchImpl });
    await expect(data.listDocuments({ city: "longueuil", limit: 1 }))
      .rejects.toMatchObject({ code: "radar_api_bad_payload" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([
    [503, "capability_unavailable", "document_capability_unavailable"],
    [503, "document_list_unavailable", "document_list_unavailable"],
    [404, "no_documents", "document_endpoint_unavailable"],
    [403, "insufficient_scope", "insufficient_scope"],
  ])("keeps HTTP %s an error with no retry", async (status, error, code) => {
    const fetchImpl = vi.fn(async () => Response.json({ error }, { status: Number(status) }));
    await expect(new HttpDataSource({ baseUrl: BASE, fetchImpl }).listDocuments({ city: "longueuil", limit: 1 }))
      .rejects.toMatchObject({ code, upstreamStatus: status });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("rejects malformed JSON and network failures with no fallback", async () => {
    const fetchImpl = vi.fn(async () => new Response("secret"));
    const data = new HttpDataSource({ baseUrl: BASE, fetchImpl });
    await expect(data.listDocuments({ limit: 1 })).rejects.toMatchObject({ code: "radar_api_bad_payload" });
    fetchImpl.mockRejectedValue(new Error("https://internal/token=secret"));
    await expect(data.listDocuments({ limit: 1 })).rejects.toMatchObject({ code: "radar_api_unreachable" });
  });
});

describe("MockDataSource.listDocuments pagination", () => {
  it("paginates in published_at/id order with a keyset cursor", async () => {
    const mock = new MockDataSource();
    const page1 = await mock.listDocuments({ limit: 1 });
    expect(page1.documents).toHaveLength(1);
    expect(page1.documents[0]!.publishedAt).toBe("2026-05-12");
    expect(page1.nextCursor).toEqual(expect.any(String));
    const page2 = await mock.listDocuments({ limit: 20, cursor: page1.nextCursor! });
    expect(page2.documents.map((d) => d.id)).toContain("doc-longueuil-pv-2026-04-14");
    expect(page2.documents[0]!.title).toBeNull();
    expect(page2.workspaceId).toBeUndefined();
  });

  it("exposes live source in http mode and fixture source in mock mode", async () => {
    const item = documentItem("longueuil");
    const httpData = new HttpDataSource({
      baseUrl: BASE,
      fetchImpl: async () => Response.json(documentListBody("longueuil", [item])),
    });
    const auth = {
      sub: "user-1", userId: "user-1", tenantId: "radar", roles: ["viewer"],
      scopes: ["immo:documents:read"], workspaces: [WORKSPACE],
      dataMode: "real" as const, audience: "mcp/immo",
    };
    const liveCtx = captureInvocationContext({ auth, data: httpData, raw: new MockRawDataSource() });
    const liveResult = await invokeTool("list_documents", { city: "longueuil", limit: 10 }, liveCtx);
    const livePayload = JSON.parse(liveResult.content[0]!.text) as Record<string, unknown>;
    expect(livePayload).toMatchObject({
      source: "live", workspaceId: WORKSPACE, count: 1, nextCursor: null,
    });

    const mockCtx = captureInvocationContext({
      auth: { ...auth, dataMode: "simulation" as const },
      data: new MockDataSource(), raw: new MockRawDataSource(),
    });
    const mockResult = await invokeTool("list_documents", { city: "longueuil", limit: 10 }, mockCtx);
    const mockPayload = JSON.parse(mockResult.content[0]!.text) as Record<string, unknown>;
    expect(mockPayload.source).toBe("fixture");
    expect(mockPayload).not.toHaveProperty("workspaceId");
    expect(mockPayload.count).toBe(2);
  });
});
