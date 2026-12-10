import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { Database } from "../db/client.js";
import type { ObjectStore } from "../storage/object-store.js";
import {
  decodeMcpDocumentList,
  MCP_DOCUMENT_LIST_PATH,
  McpDocumentListResponse,
  mcpDocumentListRoute,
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

describe("MCP document list scope gate (deny by default)", () => {
  function routeApp(
    session: unknown,
    overrides: { auth?: { enabled: boolean }; db?: Database } = {},
  ) {
    const app = new Hono();
    app.use("*", (c, next) => {
      c.set("session" as never, session as never);
      return next();
    });
    app.route("/", mcpDocumentListRoute({
      ...(overrides.db ? { db: overrides.db } : {}),
      store: {} as ObjectStore,
      auth: overrides.auth ?? { enabled: true },
      mcpDocumentList: { enabled: true },
    }));
    return app;
  }
  const get = (app: Hono) => app.request(`${MCP_DOCUMENT_LIST_PATH}?city=sutton`);

  it("returns 401 without a verified subject", async () => {
    const res = await get(routeApp(undefined));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthenticated" });
    const disabled = await get(routeApp({ sub: "u" }, { auth: { enabled: false } }));
    expect(disabled.status).toBe(401);
  });

  it.each([
    [{ sub: "u" }, "cookie session without via or scopes"],
    [{ sub: "u", via: "bearer" }, "plain bearer without exchanged proof"],
    [{ sub: "u", via: "exchanged" }, "exchanged session without scopes"],
    [{ sub: "u", via: "exchanged", scopes: [] }, "exchanged session with empty scopes"],
    [{ sub: "u", via: "exchanged", scopes: ["immo:search"] }, "exchanged session with the signals scope"],
    [{ sub: "u", via: "exchanged", scopes: ["immo:documents:read", "extra"] }, "extra scope beside the documents scope is refused by strict verification upstream"],
  ])("returns 403 insufficient_scope for %s", async (session, _label) => {
    const res = await get(routeApp(session));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "insufficient_scope" });
  });

  it("lets the verified delegated scope through to the service gate", async () => {
    // No db is wired: passing the scope gate lands on the capability check.
    const res = await get(routeApp({ sub: "u", via: "exchanged", scopes: ["immo:documents:read"] }));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "capability_unavailable" });
  });

  it("answers the generic 503 document_list_unavailable when enabled without a cursor keyring, never an unsigned cursor", async () => {
    // MCP_DOCUMENT_LIST_ENABLED=1 (mcpDocumentList.enabled) and a db are
    // wired, but no classification cursor keyring is provided: the service
    // refuses before any read (requireCursorKeyring) and the route maps the
    // failure to the generic public 503. No cursor is ever minted unsigned.
    // In production api/src/index.ts provides the keyring to createApp,
    // which forwards deps (incl. classification) to this route.
    const res = await get(routeApp(
      { sub: "u", via: "exchanged", scopes: ["immo:documents:read"] },
      { db: {} as Database },
    ));
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body).toEqual({ error: "document_list_unavailable" });
    expect(JSON.stringify(body)).not.toMatch(/cursor|transport_unavailable/);
  });

  it("never returns an unlisted error message, only fixed public codes", async () => {
    vi.resetModules();
    const { ScopeError } = await import("../services/facets/scope.js");
    vi.doMock("../services/facets/mcp-document-list.js", () => ({
      listMcpDocuments: async () => { throw new ScopeError(403, "internal: pg host db-7 password"); },
    }));
    const { mcpDocumentListRoute: fresh } = await import("./mcp-document-list.js");
    const app = new Hono();
    app.use("*", (c, next) => { c.set("session" as never, { sub: "u", via: "exchanged", scopes: ["immo:documents:read"] } as never); return next(); });
    app.route("/", fresh({ db: {} as Database, store: {} as ObjectStore, auth: { enabled: true }, mcpDocumentList: { enabled: true } }));
    const res = await app.request(`${MCP_DOCUMENT_LIST_PATH}?city=sutton`);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "document_list_unavailable" });
    vi.doUnmock("../services/facets/mcp-document-list.js");
    vi.resetModules();
  });
  it.each([
    ["invalid_document_list", 400], ["invalid_cursor", 400], ["workspace_malformed", 400],
    ["workspace_not_authorized", 403], ["workspace_missing", 403], ["workspace_ambiguous", 409],
    ["workspace_context_changed", 409], ["city_outside_workspace", 403],
  ])("returns the fixed constant and status for %s, not the thrown message or status", async (code, status) => {
    vi.resetModules();
    const { ScopeError } = await import("../services/facets/scope.js");
    // The thrown status deliberately differs: the wire status comes from the constant table.
    vi.doMock("../services/facets/mcp-document-list.js", () => ({
      listMcpDocuments: async () => { throw new ScopeError(400 === status ? 409 : 400, code); },
    }));
    const { mcpDocumentListRoute: fresh, PUBLIC_ERRORS } = await import("./mcp-document-list.js");
    const app = new Hono();
    app.use("*", (c, next) => { c.set("session" as never, { sub: "u", via: "exchanged", scopes: ["immo:documents:read"] } as never); return next(); });
    app.route("/", fresh({ db: {} as Database, store: {} as ObjectStore, auth: { enabled: true }, mcpDocumentList: { enabled: true } }));
    const res = await app.request(`${MCP_DOCUMENT_LIST_PATH}?city=sutton`);
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ error: code });
    expect(PUBLIC_ERRORS[code]?.status).toBe(status);
    vi.doUnmock("../services/facets/mcp-document-list.js");
    vi.resetModules();
  });
  it("answers a prototype-key or non-listed code with the generic 503", async () => {
    vi.resetModules();
    const { ScopeError } = await import("../services/facets/scope.js");
    vi.doMock("../services/facets/mcp-document-list.js", () => ({
      listMcpDocuments: async () => { throw new ScopeError(400, "constructor"); },
    }));
    const { mcpDocumentListRoute: fresh } = await import("./mcp-document-list.js");
    const app = new Hono();
    app.use("*", (c, next) => { c.set("session" as never, { sub: "u", via: "exchanged", scopes: ["immo:documents:read"] } as never); return next(); });
    app.route("/", fresh({ db: {} as Database, store: {} as ObjectStore, auth: { enabled: true }, mcpDocumentList: { enabled: true } }));
    const res = await app.request(`${MCP_DOCUMENT_LIST_PATH}?city=sutton`);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "document_list_unavailable" });
    vi.doUnmock("../services/facets/mcp-document-list.js");
    vi.resetModules();
  });
  it("passes a listed public code through", async () => {
    vi.resetModules();
    const { ScopeError } = await import("../services/facets/scope.js");
    vi.doMock("../services/facets/mcp-document-list.js", () => ({
      listMcpDocuments: async () => { throw new ScopeError(400, "invalid_cursor"); },
    }));
    const { mcpDocumentListRoute: fresh } = await import("./mcp-document-list.js");
    const app = new Hono();
    app.use("*", (c, next) => { c.set("session" as never, { sub: "u", via: "exchanged", scopes: ["immo:documents:read"] } as never); return next(); });
    app.route("/", fresh({ db: {} as Database, store: {} as ObjectStore, auth: { enabled: true }, mcpDocumentList: { enabled: true } }));
    const res = await app.request(`${MCP_DOCUMENT_LIST_PATH}?city=sutton`);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_cursor" });
    vi.doUnmock("../services/facets/mcp-document-list.js");
    vi.resetModules();
  });
});
