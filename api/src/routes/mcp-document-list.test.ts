import { describe, expect, it } from "vitest";
import {
  decodeMcpDocumentList,
  McpDocumentListResponse,
} from "./mcp-document-list.js";

const workspace = "12345678-1234-4234-9234-123456789abc";
const decode = (query: string) => decodeMcpDocumentList(new URLSearchParams(query));
describe("reserved MCP document list GET contract", () => {
  it("defaults only the list controls and canonicalizes an explicit UUID", () => {
    expect(decode("")).toEqual({ limit: 20 });
    expect(decode("city=quebec")).toEqual({ city: "quebec", limit: 20 });
    expect(decode(`city=quebec&workspaceId=${workspace.toUpperCase()}&limit=100`))
      .toEqual({ city: "quebec", workspaceId: workspace, limit: 100 });
    expect(decode("city=saint-stanislas--des-chenaux").city).toBe("saint-stanislas--des-chenaux");
  });
  it.each(["sub=x", "tenant=x", "roles=x", "unknown=x", "limit=1&limit=2",
    "city=quebec&city=montreal", "workspaceId=" + workspace + "&workspaceId=" + workspace,
    "constructor=x", "__proto__=x", "cursor=a&cursor=b",
    "limit=0", "limit=101", "limit=1.5", "limit=1e1", "limit=+1", "limit=01", "limit=",
    "city=quebec&unknown=x"])(
    "rejects ambiguous or non-wire input %s", (suffix) => {
      expect(() => decode(suffix)).toThrow("invalid_document_list");
    });
  it.each(["Quebec", "québec", "quebec/../x", "-quebec", "quebec-"])(
    "requires the normalized city slug %s", (city) => {
      expect(() => decode(`city=${encodeURIComponent(city)}`)).toThrow("invalid_document_list");
    });
  it("rejects a malformed selector without a default destination", () => {
    expect(() => decode("workspaceId=default")).toThrow("workspace_malformed");
    expect(() => decode("workspaceId=")).toThrow("workspace_malformed");
  });
  it("rejects an overlong cursor as a list error", () => {
    expect(() => decode(`cursor=${"a".repeat(2049)}`)).toThrow("invalid_document_list");
  });
  it("reserves an explicit successful empty collection and rejects missing collections", () => {
    const result = { ok: true, citySlug: null, workspaceId: workspace, nextCursor: null, documents: [] };
    expect(McpDocumentListResponse.parse(result)).toEqual(result);
    expect(McpDocumentListResponse.safeParse({ ...result, documents: undefined }).success).toBe(false);
    expect(McpDocumentListResponse.safeParse({ ...result, nodes: [] }).success).toBe(false);
  });
  it("rejects PII-shaped extra fields on a summary", () => {
    const result = {
      ok: true, citySlug: "quebec", workspaceId: workspace, nextCursor: null,
      documents: [{
        id: "doc-1", city: "quebec", docType: "proces_verbal", title: null,
        publishedAt: "2026-04-14", sourceUrl: "https://example.test/pv.pdf",
        mimeType: "application/pdf", extracted: "{}",
      }],
    };
    expect(McpDocumentListResponse.safeParse(result).success).toBe(false);
  });
});
