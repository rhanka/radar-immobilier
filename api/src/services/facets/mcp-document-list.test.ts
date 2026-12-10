import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SQL } from "drizzle-orm";
import type { CursorKeyring } from "./classification-cursor.js";
import type { Database } from "../../db/client.js";
import {
  cityFromS3Key,
  decodeDocumentCursor,
  docTypeFromS3Key,
  encodeDocumentCursor,
  listMcpDocuments,
  projectDocumentRow,
  publicSourceUrl,
  workspaceEntitlesAllCities,
} from "./mcp-document-list.js";

import { resolveMcpSignalWorkspace, revalidateMcpSignalWorkspace } from "./mcp-signal-workspace.js";

vi.mock("./mcp-signal-workspace.js", () => ({
  resolveMcpSignalWorkspace: vi.fn(),
  revalidateMcpSignalWorkspace: vi.fn(),
}));

const WS = "aaaaaaaa-1234-4234-9234-123456789abc";
const cur = {
  fetchedAt: "2026-04-14T10:00:00.123456Z", id: "12345678-1234-4234-9234-123456789abc",
  workspaceId: WS, city: "sutton",
};
const RING = ring0("a");
function ring0(secret: string): CursorKeyring {
  return { currentKeyId: "k1", keys: new Map([["k1", Buffer.alloc(32, secret)]]) };
}
const ring = (secret: string): CursorKeyring => ({
  currentKeyId: "k1", keys: new Map([["k1", Buffer.alloc(32, secret)]]),
});

describe("MCP document cursor codec", () => {
  it("round-trips a keyset cursor bound to workspace and city", () => {
    expect(decodeDocumentCursor(encodeDocumentCursor(cur, ring("a")), ring("a"))).toEqual(cur);
  });
  it.each(["", "not-base64-json", "e30=", Buffer.from(JSON.stringify({ f: "nope", i: "x", w: "x", c: "" })).toString("base64url"),
    Buffer.from(JSON.stringify({ fetchedAt: cur.fetchedAt, id: cur.id })).toString("base64url")])(
    "rejects an invalid cursor %s", (raw) => {
      expect(() => decodeDocumentCursor(raw, RING)).toThrow("invalid_cursor");
    });
  it("rejects a tampered, unsigned or foreign-key cursor when a keyring is configured", () => {
    const signed = encodeDocumentCursor(cur, ring("a"));
    const [body, mac] = signed.split(".") as [string, string];
    const forged = Buffer.from(JSON.stringify({
      f: "2020-01-01T00:00:00.000Z", i: cur.id, w: WS, c: "sutton", k: "k1",
    })).toString("base64url");
    expect(() => decodeDocumentCursor(`${forged}.${mac}`, ring("a"))).toThrow("invalid_cursor");
    expect(() => decodeDocumentCursor(body, ring("a"))).toThrow("invalid_cursor");
    expect(() => decodeDocumentCursor(signed, ring("b"))).toThrow("invalid_cursor");
  });
  it("has no unsigned path: encoding and decoding without a current key throw explicitly", () => {
    const signed = encodeDocumentCursor(cur, ring("a"));
    const noKey: CursorKeyring = { currentKeyId: "k1", keys: new Map() };
    expect(() => encodeDocumentCursor(cur)).toThrow("document_cursor_keyring_required");
    expect(() => encodeDocumentCursor(cur, noKey)).toThrow("document_cursor_keyring_required");
    expect(() => decodeDocumentCursor(signed)).toThrow("document_cursor_keyring_required");
    expect(() => decodeDocumentCursor(signed, noKey)).toThrow("document_cursor_keyring_required");
    // A hand-built unsigned cursor (no signature segment) is refused even with a keyring.
    const body = signed.split(".")[0]!;
    expect(() => decodeDocumentCursor(body, ring("a"))).toThrow("invalid_cursor");
    expect(() => decodeDocumentCursor(`${body}.`, ring("a"))).toThrow("invalid_cursor");
  });
  it("carries fetched_at at microsecond precision and refuses coarser text", () => {
    const out = decodeDocumentCursor(encodeDocumentCursor(cur, ring("a")), ring("a"));
    expect(out.fetchedAt).toBe("2026-04-14T10:00:00.123456Z");
    for (const coarse of ["2026-04-14T10:00:00.123Z", "2026-04-14T10:00:00Z", "2026-04-14T10:00:00.123456+00:00"]) {
      expect(() => decodeDocumentCursor(encodeDocumentCursor({ ...cur, fetchedAt: coarse }, ring("a")), ring("a")))
        .toThrow("invalid_cursor");
    }
  });
  it("compares fetched_at in SQL at the same precision as the cursor (no millisecond truncation)", async () => {
    const { PgDialect } = await import("drizzle-orm/pg-core");
    const sqls: string[] = [];
    const queue: unknown[][] = [[{ scope: "all-municipalities" }], [{ id: cur.id }], [{ scope: "all-municipalities" }]];
    const chain: Record<string, unknown> = {};
    for (const m of ["select", "from"]) chain[m] = () => chain;
    chain.where = (w: unknown) => { sqls.push(new PgDialect().sqlToQuery(w as SQL).sql); return chain; };
    chain.limit = () => Promise.resolve(queue.shift() ?? []);
    chain.orderBy = () => ({ limit: () => Promise.resolve([]) });
    vi.mocked(resolveMcpSignalWorkspace).mockResolvedValue(WS);
    vi.mocked(revalidateMcpSignalWorkspace).mockResolvedValue(undefined as never);
    await listMcpDocuments({ db: chain as unknown as Database, cursorKeyring: RING }, "u",
      { limit: 20, cursor: encodeDocumentCursor({ ...cur, city: "" }, RING) });
    const all = sqls.join("\n");
    expect(all).not.toContain("date_trunc");
    expect(all).toContain("\"fetched_at\" = $");
    expect(all).toContain("\"fetched_at\" < $");
  });
});

describe("listMcpDocuments cursor binding", () => {
  const sub = "u";
  function fakeDb(rows: unknown[][]) {
    const queue = [...rows];
    const chain: Record<string, unknown> = {};
    const next = () => Promise.resolve(queue.shift() ?? []);
    for (const m of ["select", "from", "where", "orderBy"]) chain[m] = () => chain;
    chain.limit = () => next();
    return chain as unknown as Database;
  }
  beforeEach(() => {
    vi.mocked(resolveMcpSignalWorkspace).mockResolvedValue(WS);
    vi.mocked(revalidateMcpSignalWorkspace).mockResolvedValue(undefined as never);
  });
  it("refuses a cursor minted for another workspace or another city before reading", async () => {
    const other = encodeDocumentCursor({ ...cur, workspaceId: "bbbbbbbb-1234-4234-9234-123456789abc" }, RING);
    await expect(listMcpDocuments({ db: fakeDb([[{ scope: "all-municipalities" }]]), cursorKeyring: RING }, sub,
      { city: "sutton", limit: 20, cursor: other })).rejects.toThrow("invalid_cursor");
    const otherCity = encodeDocumentCursor({ ...cur, city: "quebec" }, RING);
    await expect(listMcpDocuments({ db: fakeDb([[{ scope: "all-municipalities" }]]), cursorKeyring: RING }, sub,
      { city: "sutton", limit: 20, cursor: otherCity })).rejects.toThrow("invalid_cursor");
    await expect(listMcpDocuments({ db: fakeDb([[{ scope: "all-municipalities" }]]), cursorKeyring: RING }, sub,
      { limit: 20, cursor: encodeDocumentCursor(cur, RING) })).rejects.toThrow("invalid_cursor");
  });
  it("refuses a cursor whose document is absent or whose fetched_at does not match the row", async () => {
    await expect(listMcpDocuments({ db: fakeDb([[{ scope: "all-municipalities" }], []]), cursorKeyring: RING }, sub,
      { city: "sutton", limit: 20, cursor: encodeDocumentCursor(cur, RING) })).rejects.toThrow("invalid_cursor");
  });
});

describe("MCP document sourceUrl exposure (allowlist)", () => {
  it.each([
    ["https://www.drummondville.ca/wp-content/uploads/2026/09/pv.pdf", "drummondville", "https://www.drummondville.ca/wp-content/uploads/2026/09/pv.pdf"],
    ["https://drummondville.ca/pv.pdf#page=2", "drummondville", "https://drummondville.ca/pv.pdf"],
    ["https://www.drummondville.ca/pv.pdf?X-Amz-Signature=abc&token=b&ver=1&utm_source=x", "drummondville", "https://www.drummondville.ca/pv.pdf"],
    ["https://www.ville.lassomption.qc.ca/download.php?filename=pv20260512.pdf&token=zz", "lassomption", "https://www.ville.lassomption.qc.ca/download.php?filename=pv20260512.pdf"],
    ["https://ville.lassomption.qc.ca/show.php?id=12345", "lassomption", "https://ville.lassomption.qc.ca/show.php?id=12345"],
  ])("keeps an https URL on the city's registry host, only allowlisted params: %s", (raw, city, expected) => {
    expect(publicSourceUrl(raw, city)).toBe(expected);
  });
  it.each([
    ["https://evil.example/pv.pdf", "drummondville"],
    // Exact host match only: any subdomain of the registry host is refused.
    ["https://docs.drummondville.ca/pv.pdf", "drummondville"],
    ["https://www.docs.drummondville.ca/pv.pdf", "drummondville"],
    ["https://deep.sub.drummondville.ca/pv.pdf", "drummondville"],
    ["https://docs.ville.lassomption.qc.ca/download.php?filename=pv.pdf", "lassomption"],
    ["https://drummondville.ca.evil.example/pv.pdf", "drummondville"],
    ["https://notdrummondville.ca/pv.pdf", "drummondville"],
    ["https://www.drummondville.ca/pv.pdf", "unknown-city"],
    ["https://www.drummondville.ca/pv.pdf", ""],
    ["http://www.drummondville.ca/pv.pdf", "drummondville"],
    ["https://www.drummondville.ca:8443/pv.pdf", "drummondville"],
    ["https://user:pw@www.drummondville.ca/pv.pdf", "drummondville"],
    ["s3://bucket/key.pdf", "drummondville"], ["file:///etc/passwd", "drummondville"],
    ["javascript:alert(1)", "drummondville"], ["https://127.0.0.1/a", "drummondville"],
    ["https://[::1]/a", "drummondville"], ["not a url", "drummondville"],
  ])("drops anything outside the allowlist: %s (%s)", (raw, city) => {
    expect(publicSourceUrl(raw, city)).toBeNull();
  });
  it("drops an allowlisted param whose value is not a plain token", () => {
    expect(publicSourceUrl("https://www.ville.lassomption.qc.ca/download.php?filename=a%2F..%2Fb", "lassomption"))
      .toBe("https://www.ville.lassomption.qc.ca/download.php");
  });
  it("applies the filter in the row projection", () => {
    const row = { id: "i", s3Key: "raw/proces-verbaux-drummondville/cas/a.pdf", contentType: null,
      fetchedAt: "2026-04-14T10:00:00Z", sourceUrl: "https://www.drummondville.ca/a.pdf?token=zzz" };
    expect(projectDocumentRow(row).sourceUrl).toBe("https://www.drummondville.ca/a.pdf");
    expect(projectDocumentRow({ ...row, sourceUrl: "https://evil.example/a.pdf" }).sourceUrl).toBeNull();
    expect(projectDocumentRow({ ...row, sourceUrl: "s3://b/k" }).sourceUrl).toBeNull();
    expect(projectDocumentRow({ ...row, sourceUrl: null }).sourceUrl).toBeNull();
  });
});

describe("workspace city entitlement", () => {
  it("entitles every city only for the all-municipalities scope", () => {
    expect(workspaceEntitlesAllCities("all-municipalities")).toBe(true);
    expect(workspaceEntitlesAllCities("restricted")).toBe(false);
    expect(workspaceEntitlesAllCities("")).toBe(false);
    expect(workspaceEntitlesAllCities(undefined)).toBe(false);
  });
});

describe("MCP document projection", () => {
  it("derives city and type from the CAS key without PII columns", () => {
    expect(cityFromS3Key("raw/proces-verbaux-longueuil/cas/ab.pdf")).toBe("longueuil");
    expect(cityFromS3Key("raw/proces-verbaux-saint-stanislas--des-chenaux/cas/ab.pdf"))
      .toBe("saint-stanislas--des-chenaux");
    expect(cityFromS3Key("raw/other/cas/ab.pdf")).toBeNull();
    expect(docTypeFromS3Key("raw/proces-verbaux-longueuil/cas/ab.pdf")).toBe("proces_verbal");
    expect(docTypeFromS3Key("raw/other/ab.pdf")).toBe("document");
  });
  it("projects metadata only with a null title", () => {
    const row = projectDocumentRow({
      id: "12345678-1234-4234-9234-123456789abc",
      s3Key: "raw/proces-verbaux-longueuil/cas/ab.pdf",
      contentType: "application/pdf",
      fetchedAt: new Date("2026-04-14T12:00:00.000Z"),
      sourceUrl: "https://evil.example/pv.pdf",
    });
    expect(row).toEqual({
      id: "12345678-1234-4234-9234-123456789abc",
      city: "longueuil",
      docType: "proces_verbal",
      title: null,
      publishedAt: "2026-04-14",
      sourceUrl: null,
      mimeType: "application/pdf",
    });
    expect(JSON.stringify(row)).not.toMatch(/s3Key|sha256|extracted|ingestion/);
  });
});
