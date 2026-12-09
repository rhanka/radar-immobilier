import { contractInteger } from "@radar/domain";
import { Hono } from "hono";
import { z } from "zod";
import type { Database } from "../db/client.js";
import type { ObjectStore } from "../storage/object-store.js";
import { ScopeError } from "../services/facets/scope.js";
import { WorkspaceError } from "../services/workspaces/types.js";
import { listMcpDocuments } from "../services/facets/mcp-document-list.js";
import type { CursorKeyring } from "../services/facets/classification-cursor.js";
// Same contract as McpWorkspaceId in mcp-signal-search.ts. Kept local: importing it
// closes the cycle strict-receiver → mcp-document-list → mcp-signal-search → auth.
const McpWorkspaceId = z.string().guid().transform((value) => value.toLowerCase());

export const MCP_DOCUMENT_LIST_PATH = "/api/v1/mcp/facets/documents";
/** Delegated scope this facade requires; missing or different scope refuses. */
export const MCP_DOCUMENT_LIST_SCOPE = "immo:documents:read";
const city = z.string().min(1).max(128).regex(/^[a-z0-9]+(?:-+[a-z0-9]+)*$/);

export const McpDocumentListInput = z.object({
  city: city.optional(),
  limit: contractInteger().min(1).max(100).default(20),
  workspaceId: McpWorkspaceId.optional(),
  cursor: z.string().min(1).max(2048).optional(),
}).strict();
export type McpDocumentListArgs = z.infer<typeof McpDocumentListInput>;

export const McpDocumentSummary = z.object({
  id: z.string().min(1),
  city,
  docType: z.string().min(1),
  title: z.string().nullable(),
  publishedAt: z.string().nullable(),
  sourceUrl: z.string().nullable(),
  mimeType: z.string().nullable(),
}).strict();

export const McpDocumentListResponse = z.object({
  ok: z.literal(true),
  workspaceId: McpWorkspaceId,
  citySlug: city.nullable(),
  nextCursor: z.string().nullable(),
  documents: z.array(McpDocumentSummary),
}).strict();

const PUBLIC_ERROR_CODES: ReadonlySet<string> = new Set([
  "invalid_document_list",
  "invalid_cursor",
  "workspace_malformed",
  "workspace_not_authorized",
  "workspace_missing",
  "workspace_ambiguous",
  "workspace_context_changed",
  "city_outside_workspace",
]);

export function decodeMcpDocumentList(params: URLSearchParams): McpDocumentListArgs {
  const values: Record<string, unknown> = {};
  for (const [key, value] of params) {
    if (!Object.hasOwn(McpDocumentListInput.shape, key) || Object.hasOwn(values, key)) {
      throw new ScopeError(400, "invalid_document_list");
    }
    values[key] = value;
  }
  if (values.workspaceId !== undefined && !McpWorkspaceId.safeParse(values.workspaceId).success) {
    throw new ScopeError(400, "workspace_malformed");
  }
  if (values.limit !== undefined) {
    if (!/^[1-9][0-9]*$/.test(String(values.limit))) {
      throw new ScopeError(400, "invalid_document_list");
    }
    values.limit = Number(values.limit);
  }
  const parsed = McpDocumentListInput.safeParse(values);
  if (!parsed.success) throw new ScopeError(400, "invalid_document_list");
  return parsed.data;
}

export function mcpDocumentListRoute(deps: {
  db?: Database;
  store: ObjectStore;
  auth?: { enabled: boolean };
  mcpDocumentList?: { enabled: boolean };
  classification?: { cursorKeyring?: CursorKeyring };
}): Hono {
  const app = new Hono();
  app.get(MCP_DOCUMENT_LIST_PATH, async (c) => {
    const session = c.get("session" as never) as
      | { sub?: string; via?: string; scopes?: readonly string[] }
      | undefined;
    if (!deps.auth?.enabled || !session?.sub) {
      return c.json({ error: "unauthenticated" }, 401);
    }
    // Deny by default: this facade only accepts the delegated exchanged
    // presentation whose single scope the strict receiver verified. A
    // cookie session, a plain bearer, or a session without scopes is
    // refused; the profile allows exactly this scope and no other.
    if (
      session.via !== "exchanged" ||
      !Array.isArray(session.scopes) ||
      session.scopes.length !== 1 ||
      session.scopes[0] !== MCP_DOCUMENT_LIST_SCOPE
    ) {
      return c.json({ error: "insufficient_scope" }, 403);
    }
    if (!deps.mcpDocumentList?.enabled || !deps.db) {
      return c.json({ error: "capability_unavailable" }, 503);
    }
    try {
      const args = decodeMcpDocumentList(new URL(c.req.url).searchParams);
      const result = await listMcpDocuments(
        { db: deps.db, ...(deps.classification?.cursorKeyring ? { cursorKeyring: deps.classification.cursorKeyring } : {}) },
        session.sub, args,
      );
      c.header("Cache-Control", "private, no-store");
      return c.json(result);
    } catch (error) {
      if (error instanceof ScopeError || error instanceof WorkspaceError) {
        // Fixed public codes only: an unlisted message never reaches the wire.
        if (PUBLIC_ERROR_CODES.has(error.message)) {
          return c.json({ error: error.message }, error.status);
        }
        return c.json({ error: "document_list_unavailable" }, 503);
      }
      return c.json({ error: "document_list_unavailable" }, 503);
    }
  });
  return app;
}
