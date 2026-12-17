import { createHmac, timingSafeEqual } from "node:crypto";
import { ALL_PV_CITIES } from "@radar/sources";
import { and, desc, eq, or, sql } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import { documents, workspaces } from "../../db/schema.js";
import {
  McpDocumentListInput,
  type McpDocumentListArgs,
} from "../../routes/mcp-document-list.js";
import { ScopeError } from "./scope.js";
import { requireCursorKeyring, type CursorKeyring } from "./classification-cursor.js";
import {
  resolveMcpSignalWorkspace,
  revalidateMcpSignalWorkspace,
} from "./mcp-signal-workspace.js";

const PV_PREFIX = "raw/proces-verbaux-";
const PV_CITY = /^raw\/proces-verbaux-([a-z0-9]+(?:-+[a-z0-9]+)*)\//;

/**
 * Workspace city entitlement, the same source `search_signals` resolves
 * through (`workspaces` via `resolveMcpSignalWorkspace`): the only scope
 * this deployment produces is `all-municipalities`, which entitles every
 * city. Any other scope value has no entitlement model and stays closed.
 */
export const ALL_MUNICIPALITIES = "all-municipalities";

export function workspaceEntitlesAllCities(workspaceScope: string | undefined): boolean {
  return workspaceScope === ALL_MUNICIPALITIES;
}

/** SQL predicate: the workspace still entitles cities at query time. */
function entitledWorkspaceSql(workspaceId: string) {
  return sql`EXISTS (SELECT 1 FROM workspaces w WHERE w.id = ${workspaceId} AND w.scope = ${ALL_MUNICIPALITIES})`;
}

/**
 * Page cursor bound to the search context: workspace, city filter and the
 * keyset position (document id + its fetched_at, microsecond text). The server keyring
 * is mandatory (the one the classification cursors use): every cursor is HMAC-signed. The
 * listing also re-checks the binding and the document's fetched_at server
 * side, so a forged or replayed cursor is refused with invalid_cursor.
 */
export interface DocumentCursor {
  fetchedAt: string;
  id: string;
  workspaceId: string;
  city: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function cursorKey(ring: CursorKeyring | undefined, keyId: string | undefined): Buffer | null {
  if (!ring) return null;
  return ring.keys.get(keyId ?? ring.currentKeyId) ?? null;
}

function cursorMac(key: Buffer, body: string): string {
  return createHmac("sha256", key).update(`mcp-document-list-cursor-v1.${body}`).digest("base64url");
}

/**
 * fetched_at as the cursor and the SQL comparison see it: UTC text with
 * microsecond precision, read from PostgreSQL itself (see FETCHED_AT_US_SQL).
 * The same text is bound back as ::timestamptz, so no precision is lost.
 */
const FETCHED_AT_US = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
export const FETCHED_AT_US_SQL = sql<string>`to_char(${documents.fetchedAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** The keyring is mandatory: there is no unsigned cursor, ever. */
function requireRing(ring: CursorKeyring | undefined): { ring: CursorKeyring; key: Buffer } {
  const key = cursorKey(ring, undefined);
  if (!ring || !key) throw new Error("document_cursor_keyring_required");
  return { ring, key };
}

export function encodeDocumentCursor(cursor: DocumentCursor, ring?: CursorKeyring): string {
  const { ring: r, key } = requireRing(ring);
  const payload: Record<string, string> = {
    f: cursor.fetchedAt, i: cursor.id, w: cursor.workspaceId, c: cursor.city, k: r.currentKeyId,
  };
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${body}.${cursorMac(key, body)}`;
}

export function decodeDocumentCursor(raw: string, ring?: CursorKeyring): DocumentCursor {
  requireRing(ring);
  if (raw.length === 0 || raw.length > 2048) {
    throw new ScopeError(400, "invalid_cursor");
  }
  const parts = raw.split(".");
  if (parts.length !== 2) throw new ScopeError(400, "invalid_cursor");
  const body = parts[0]!;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    throw new ScopeError(400, "invalid_cursor");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ScopeError(400, "invalid_cursor");
  }
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record).sort().join(",");
  if (
    typeof record.f !== "string" || typeof record.i !== "string" ||
    typeof record.w !== "string" || typeof record.c !== "string" ||
    typeof record.k !== "string" || keys !== "c,f,i,k,w"
  ) {
    throw new ScopeError(400, "invalid_cursor");
  }
  // Only a cursor carrying a known key id and a valid HMAC is accepted.
  const key = cursorKey(ring, record.k);
  if (!key) throw new ScopeError(400, "invalid_cursor");
  const expected = Buffer.from(cursorMac(key, body));
  const actual = Buffer.from(parts[1]!);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    throw new ScopeError(400, "invalid_cursor");
  }
  if (!FETCHED_AT_US.test(record.f) || Number.isNaN(new Date(record.f).getTime())) {
    throw new ScopeError(400, "invalid_cursor");
  }
  if (!UUID.test(record.i) || !UUID.test(record.w) || record.c.length > 128) {
    throw new ScopeError(400, "invalid_cursor");
  }
  return {
    fetchedAt: record.f,
    id: record.i.toLowerCase(),
    workspaceId: record.w.toLowerCase(),
    city: record.c,
  };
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

/**
 * Per-city source-host allowlist, derived from the generic PV city registry
 * (`ALL_PV_CITIES`: the index page the city's documents are collected from).
 * A document URL is exposed only when its host matches a registry host
 * exactly (a leading "www." on either side is ignored; subdomains are NOT
 * accepted). A city absent from the registry, or a document hosted
 * elsewhere (subdomain, CDN, other domain), exposes null.
 */
let cityHosts: Map<string, string[]> | undefined;
function hostsForCity(city: string): readonly string[] {
  if (!cityHosts) {
    cityHosts = new Map();
    for (const entry of ALL_PV_CITIES) {
      const bases = new Set<string>();
      for (const u of [entry.config.pvIndexUrl, entry.config.sitemapUrl]) {
        if (!u) continue;
        try {
          bases.add(new URL(u).hostname.toLowerCase().replace(/^www\./, ""));
        } catch { /* a malformed registry URL grants nothing */ }
      }
      cityHosts.set(entry.config.citySlug, [...bases]);
    }
  }
  return cityHosts.get(city) ?? [];
}

/**
 * The only query parameters a real municipal document URL needs: the PV
 * registry shows `download.php?filename=...` and `show.php?id=...` styles.
 * Everything else (signatures, tokens, tracking, cache busters) is dropped.
 */
const PUBLIC_QUERY_PARAMS: ReadonlySet<string> = new Set(["filename", "id"]);
const PUBLIC_QUERY_VALUE = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * Public source URL for a document of `city`, or null (allowlist): https
 * only, default port, no userinfo, host exactly equal to one of the city's
 * registry hosts (a leading "www." ignored on either side, subdomains
 * refused), fragment dropped and only `PUBLIC_QUERY_PARAMS` kept.
 */
export function publicSourceUrl(raw: string | null | undefined, city: string): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048 || city === "") return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.port !== "") return null;
  if (url.username !== "" || url.password !== "") return null;
  // Exact host match only: registry bases already have any leading "www."
  // stripped (hostsForCity); strip it on the candidate side too. A subdomain
  // of a registry host (docs.<base>, deep.sub.<base>) is refused.
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  if (!hostsForCity(city).some((base) => host === base)) return null;
  const kept = new URLSearchParams();
  for (const [name, value] of url.searchParams) {
    if (PUBLIC_QUERY_PARAMS.has(name) && PUBLIC_QUERY_VALUE.test(value)) kept.append(name, value);
  }
  url.search = kept.toString();
  url.hash = "";
  return url.toString();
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
    sourceUrl: publicSourceUrl(row.sourceUrl, city),
    mimeType: row.contentType ?? null,
  };
}

/**
 * Metadata-only catalogue read. Only the allowlisted columns are selected:
 * never sha256, extracted, ingestion_id or bytes. The external projection
 * drops s3Key entirely; it is read only to derive the city.
 */
export async function listMcpDocuments(
  deps: { db: Database; cursorKeyring?: CursorKeyring },
  sub: string,
  input: McpDocumentListArgs,
) {
  const args = McpDocumentListInput.parse(input);
  // Fail closed before any read: paging needs the signing keyring.
  const ring = requireCursorKeyring(deps.cursorKeyring);
  const workspaceId = await resolveMcpSignalWorkspace(deps.db, sub, args.workspaceId);
  // City entitlement comes from the resolved workspace row itself, the same
  // `workspaces` source signal search resolves through. A workspace that
  // does not entitle every city cannot name or list any city.
  const [workspace] = await deps.db
    .select({ scope: workspaces.scope })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .limit(1);
  if (!workspace || !workspaceEntitlesAllCities(workspace.scope)) {
    throw new ScopeError(403, "city_outside_workspace");
  }
  const entitled = entitledWorkspaceSql(workspaceId);

  const limit = args.limit;
  // The catalogue read itself stays inside the workspace's entitlement: the
  // predicate is evaluated by the query, not only by the check above.
  const conditions = [sql`${documents.s3Key} LIKE 'raw/proces-verbaux-%/cas/%'`, entitled];
  if (args.city !== undefined) {
    conditions.push(sql`${documents.s3Key} LIKE ${`raw/proces-verbaux-${args.city}/%`}`);
  }
  if (args.cursor !== undefined) {
    const cursor = decodeDocumentCursor(args.cursor, ring);
    // The cursor is bound to this workspace and city filter, and to the
    // fetched_at of the document it names (checked against the row below).
    if (cursor.workspaceId !== workspaceId.toLowerCase() || cursor.city !== (args.city ?? "")) {
      throw new ScopeError(400, "invalid_cursor");
    }
    // Re-verify the cursor against the same entitled set: a cursor minted
    // for a document outside it (or forged) is refused, never used as a
    // keyset bound into another city or workspace.
    const [cursorRow] = await deps.db
      .select({ id: documents.id })
      .from(documents)
      .where(and(
        sql`${documents.id} = ${cursor.id}::uuid`,
        sql`${documents.s3Key} LIKE 'raw/proces-verbaux-%/cas/%'`,
        // The cursor's fetched_at must be the named document's own value, at
        // full microsecond precision (the text the cursor carries).
        sql`${documents.fetchedAt} = ${cursor.fetchedAt}::timestamptz`,
        ...(args.city !== undefined
          ? [sql`${documents.s3Key} LIKE ${`raw/proces-verbaux-${args.city}/%`}`]
          : []),
        entitled,
      ))
      .limit(1);
    if (!cursorRow) throw new ScopeError(400, "invalid_cursor");
    const fetchedAt = cursor.fetchedAt;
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
      fetchedAtUs: FETCHED_AT_US_SQL,
      sourceUrl: documents.sourceUrl,
    })
    .from(documents)
    .where(and(...conditions))
    .orderBy(desc(documents.fetchedAt), desc(documents.id))
    .limit(limit + 1);

  // Revalidate workspace membership on every page (authorization may change
  // between pages; a stale cursor never widens the set). City entitlement
  // is re-read the same way: a workspace whose scope changed mid-pagination
  // no longer entitles the page that was just read.
  await revalidateMcpSignalWorkspace(deps.db, sub, workspaceId, args.workspaceId);
  const [currentWorkspace] = await deps.db
    .select({ scope: workspaces.scope })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .limit(1);
  if (!currentWorkspace || !workspaceEntitlesAllCities(currentWorkspace.scope)) {
    throw new ScopeError(409, "workspace_context_changed");
  }

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const documentsOut = page
    .map((row) => projectDocumentRow(row))
    .filter((doc) => doc.city !== "");

  let nextCursor: string | null = null;
  if (hasMore && page.length > 0) {
    const last = page[page.length - 1]!;
    nextCursor = encodeDocumentCursor({
      fetchedAt: last.fetchedAtUs,
      id: last.id.toLowerCase(),
      workspaceId: workspaceId.toLowerCase(),
      city: args.city ?? "",
    }, ring);
  }

  return {
    ok: true as const,
    workspaceId,
    citySlug: args.city ?? null,
    nextCursor,
    documents: documentsOut,
  };
}

