import { and, desc, or, sql } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import { documents } from "../../db/schema.js";
import {
  McpDocumentListInput,
  type McpDocumentListArgs,
} from "../../routes/mcp-document-list.js";
import { ScopeError } from "./scope.js";
import {
  resolveMcpSignalWorkspace,
  revalidateMcpSignalWorkspace,
} from "./mcp-signal-workspace.js";

const PV_PREFIX = "raw/proces-verbaux-";
const PV_CITY = /^raw\/proces-verbaux-([a-z0-9]+(?:-+[a-z0-9]+)*)\//;

export interface DocumentCursor {
  fetchedAt: string;
  id: string;
}

export function encodeDocumentCursor(cursor: DocumentCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

export function decodeDocumentCursor(raw: string): DocumentCursor {
  if (raw.length === 0 || raw.length > 2048) {
    throw new ScopeError(400, "invalid_cursor");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw new ScopeError(400, "invalid_cursor");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ScopeError(400, "invalid_cursor");
  }
  const record = parsed as Record<string, unknown>;
  if (
    typeof record.fetchedAt !== "string" ||
    typeof record.id !== "string" ||
    Object.keys(record).length !== 2
  ) {
    throw new ScopeError(400, "invalid_cursor");
  }
  const fetchedAt = new Date(record.fetchedAt);
  if (Number.isNaN(fetchedAt.getTime())) {
    throw new ScopeError(400, "invalid_cursor");
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(record.id)) {
    throw new ScopeError(400, "invalid_cursor");
  }
  return { fetchedAt: fetchedAt.toISOString(), id: record.id.toLowerCase() };
}

export function cityFromS3Key(s3Key: string): string | null {
  const match = PV_CITY.exec(s3Key);
  return match?.[1] ?? null;
}

export function docTypeFromS3Key(s3Key: string): string {
  return s3Key.startsWith(PV_PREFIX) ? "proces_verbal" : "document";
}

function publishedAtFromFetchedAt(fetchedAt: unknown): string | null {
  if (fetchedAt instanceof Date) {
    if (Number.isNaN(fetchedAt.getTime())) return null;
    return fetchedAt.toISOString().slice(0, 10);
  }
  if (typeof fetchedAt === "string" && fetchedAt.length >= 10) {
    const date = new Date(fetchedAt);
    return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
  }
  return null;
}

export function projectDocumentRow(row: {
  id: string;
  s3Key: string;
  contentType: string | null;
  fetchedAt: Date | string;
  sourceUrl: string | null;
}) {
  const city = cityFromS3Key(row.s3Key) ?? "";
  return {
    id: row.id,
    city,
    docType: docTypeFromS3Key(row.s3Key),
    title: null as string | null,
    publishedAt: publishedAtFromFetchedAt(row.fetchedAt),
    sourceUrl: row.sourceUrl ?? null,
    mimeType: row.contentType ?? null,
  };
}

/**
 * Metadata-only catalogue read. Only the allowlisted columns are selected:
 * never s3Key, sha256, extracted, ingestion_id or bytes.
 */
export async function listMcpDocuments(
  deps: { db: Database },
  sub: string,
  input: McpDocumentListArgs,
) {
  const args = McpDocumentListInput.parse(input);
  const workspaceId = await resolveMcpSignalWorkspace(deps.db, sub, args.workspaceId);

  const limit = args.limit;
  const conditions = [sql`${documents.s3Key} LIKE 'raw/proces-verbaux-%/cas/%'`];
  if (args.city !== undefined) {
    conditions.push(sql`${documents.s3Key} LIKE ${`raw/proces-verbaux-${args.city}/%`}`);
  }
  if (args.cursor !== undefined) {
    const cursor = decodeDocumentCursor(args.cursor);
    const fetchedAt = new Date(cursor.fetchedAt);
    conditions.push(
      or(
        sql`${documents.fetchedAt} < ${fetchedAt}::timestamptz`,
        and(
          sql`${documents.fetchedAt} = ${fetchedAt}::timestamptz`,
          sql`${documents.id} < ${cursor.id}::uuid`,
        ),
      )!,
    );
  }

  const rows = await deps.db
    .select({
      id: documents.id,
      s3Key: documents.s3Key,
      contentType: documents.contentType,
      fetchedAt: documents.fetchedAt,
      sourceUrl: documents.sourceUrl,
    })
    .from(documents)
    .where(and(...conditions))
    .orderBy(desc(documents.fetchedAt), desc(documents.id))
    .limit(limit + 1);

  // Revalidate workspace membership on every page (authorization may change
  // between pages; a stale cursor never widens the set).
  await revalidateMcpSignalWorkspace(deps.db, sub, workspaceId, args.workspaceId);

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const documentsOut = page
    .map((row) => projectDocumentRow(row))
    .filter((doc) => doc.city !== "");

  let nextCursor: string | null = null;
  if (hasMore && page.length > 0) {
    const last = page[page.length - 1]!;
    const fetchedAt =
      last.fetchedAt instanceof Date
        ? last.fetchedAt.toISOString()
        : new Date(last.fetchedAt).toISOString();
    nextCursor = encodeDocumentCursor({ fetchedAt, id: last.id.toLowerCase() });
  }

  return {
    ok: true as const,
    workspaceId,
    citySlug: args.city ?? null,
    nextCursor,
    documents: documentsOut,
  };
}

