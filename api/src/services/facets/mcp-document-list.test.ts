import { beforeEach, describe, expect, it, vi } from "vitest";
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
  fetchedAt: "2026-04-14T10:00:00.000Z", id: "12345678-1234-4234-9234-123456789abc",
  workspaceId: WS, city: "sutton",
};
const ring = (secret: string): CursorKeyring => ({
  currentKeyId: "k1", keys: new Map([["k1", Buffer.alloc(32, secret)]]),
});

describe("MCP document cursor codec", () => {
  it("round-trips a keyset cursor bound to workspace and city", () => {
    expect(decodeDocumentCursor(encodeDocumentCursor(cur))).toEqual(cur);
    expect(decodeDocumentCursor(encodeDocumentCursor(cur, ring("a")), ring("a"))).toEqual(cur);
  });
  it.each(["", "not-base64-json", "e30=", Buffer.from(JSON.stringify({ f: "nope", i: "x", w: "x", c: "" })).toString("base64url"),
    Buffer.from(JSON.stringify({ fetchedAt: cur.fetchedAt, id: cur.id })).toString("base64url")])(
    "rejects an invalid cursor %s", (raw) => {
      expect(() => decodeDocumentCursor(raw)).toThrow("invalid_cursor");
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
    expect(() => decodeDocumentCursor(encodeDocumentCursor(cur), ring("a"))).toThrow("invalid_cursor");
    expect(() => decodeDocumentCursor(signed)).toThrow("invalid_cursor");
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
    const other = encodeDocumentCursor({ ...cur, workspaceId: "bbbbbbbb-1234-4234-9234-123456789abc" });
    await expect(listMcpDocuments({ db: fakeDb([[{ scope: "all-municipalities" }]]) }, sub,
      { city: "sutton", limit: 20, cursor: other })).rejects.toThrow("invalid_cursor");
    const otherCity = encodeDocumentCursor({ ...cur, city: "quebec" });
    await expect(listMcpDocuments({ db: fakeDb([[{ scope: "all-municipalities" }]]) }, sub,
      { city: "sutton", limit: 20, cursor: otherCity })).rejects.toThrow("invalid_cursor");
    await expect(listMcpDocuments({ db: fakeDb([[{ scope: "all-municipalities" }]]) }, sub,
      { limit: 20, cursor: encodeDocumentCursor(cur) })).rejects.toThrow("invalid_cursor");
  });
  it("refuses a cursor whose document is absent or whose fetched_at does not match the row", async () => {
    await expect(listMcpDocuments({ db: fakeDb([[{ scope: "all-municipalities" }], []]) }, sub,
      { city: "sutton", limit: 20, cursor: encodeDocumentCursor(cur) })).rejects.toThrow("invalid_cursor");
  });
});

describe("MCP document sourceUrl exposure", () => {
  it.each([
    ["https://example.test/pv.pdf", "https://example.test/pv.pdf"],
    ["http://example.test/pv.pdf?page=2", "http://example.test/pv.pdf?page=2"],
    ["https://example.test/pv.pdf?X-Amz-Signature=abc&X-Amz-Credential=c&page=2#frag", "https://example.test/pv.pdf?page=2"],
    ["https://example.test/pv.pdf?Signature=a&token=b&Expires=1", "https://example.test/pv.pdf"],
  ])("keeps a public URL and strips signed params: %s", (raw, expected) => {
    expect(publicSourceUrl(raw)).toBe(expected);
  });
  it.each([
    "s3://bucket/key.pdf", "file:///etc/passwd", "javascript:alert(1)", "ftp://example.test/a.pdf",
    "https://user:pw@example.test/a.pdf", "http://localhost/a", "http://127.0.0.1/a", "http://10.0.0.5/a",
    "http://192.168.1.2/a", "http://169.254.169.254/latest", "http://[::1]/a", "http://minio:9000/a.pdf",
    "http://api.svc.cluster.local/a", "not a url", "",
  ])("drops a non-public or non-http(s) URL: %s", (raw) => {
    expect(publicSourceUrl(raw)).toBeNull();
  });
  it("applies the filter in the row projection", () => {
    const row = { id: "i", s3Key: "raw/proces-verbaux-sutton/cas/a.pdf", contentType: null,
      fetchedAt: "2026-04-14T10:00:00Z", sourceUrl: "https://example.test/a.pdf?token=zzz" };
    expect(projectDocumentRow(row).sourceUrl).toBe("https://example.test/a.pdf");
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
      sourceUrl: "https://example.test/pv.pdf",
    });
    expect(row).toEqual({
      id: "12345678-1234-4234-9234-123456789abc",
      city: "longueuil",
      docType: "proces_verbal",
      title: null,
      publishedAt: "2026-04-14",
      sourceUrl: "https://example.test/pv.pdf",
      mimeType: "application/pdf",
    });
    expect(JSON.stringify(row)).not.toMatch(/s3Key|sha256|extracted|ingestion/);
  });
});
