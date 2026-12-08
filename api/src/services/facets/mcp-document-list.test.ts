import { describe, expect, it, vi } from "vitest";
import type { Database } from "../../db/client.js";
import {
  cityFromS3Key,
  decodeDocumentCursor,
  docTypeFromS3Key,
  encodeDocumentCursor,
  projectDocumentRow,
  workspaceEntitlesAllCities,
} from "./mcp-document-list.js";

vi.mock("./mcp-signal-workspace.js", () => ({
  resolveMcpSignalWorkspace: vi.fn(),
  revalidateMcpSignalWorkspace: vi.fn(),
}));

describe("MCP document cursor codec", () => {
  it("round-trips a keyset cursor", () => {
    const cursor = { fetchedAt: "2026-04-14T10:00:00.000Z", id: "12345678-1234-4234-9234-123456789abc" };
    expect(decodeDocumentCursor(encodeDocumentCursor(cursor))).toEqual(cursor);
  });
  it.each(["", "not-base64-json", "e30=", Buffer.from(JSON.stringify({ fetchedAt: "nope", id: "x" })).toString("base64url")])(
    "rejects an invalid cursor %s", (raw) => {
      expect(() => decodeDocumentCursor(raw)).toThrow("invalid_cursor");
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
