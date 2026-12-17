import { z } from "zod";
import { RadarDocumentReadError } from "./document-read-error.js";

export const DOCUMENT_LIST_PATH = "/api/v1/mcp/facets/documents";
const city = z.string().regex(/^[a-z0-9]+(?:-+[a-z0-9]+)*$/).max(128);
const workspace = z.string().guid().refine((value) => value === value.toLowerCase());
const documentSummary = z.object({
  id: z.string().min(1),
  city,
  docType: z.string().min(1),
  title: z.string().nullable(),
  publishedAt: z.string().nullable(),
  sourceUrl: z.string().nullable(),
  mimeType: z.string().nullable(),
}).strict();
const envelope = z.object({
  ok: z.literal(true),
  workspaceId: workspace,
  citySlug: city.nullable(),
  nextCursor: z.string().nullable(),
  documents: z.array(documentSummary),
}).strict();

export type DocumentSummary = z.infer<typeof documentSummary>;

export interface ParsedDocumentListResponse {
  documents: DocumentSummary[];
  nextCursor: string | null;
  workspaceId: string;
}

/** API owns filtering; the MCP validates without reclassifying. */
export function parseDocumentListResponse(body: unknown, expected: {
  city?: string | undefined;
  limit: number;
  workspaceId?: string | undefined;
}): ParsedDocumentListResponse {
  const parsed = envelope.safeParse(body);
  if (!parsed.success || parsed.data.documents.length > expected.limit) {
    throw new RadarDocumentReadError("radar_api_bad_payload", 200);
  }
  if (expected.city !== undefined) {
    if (parsed.data.citySlug !== expected.city) {
      throw new RadarDocumentReadError("radar_api_bad_payload", 200);
    }
    if (parsed.data.documents.some((item) => item.city !== expected.city)) {
      throw new RadarDocumentReadError("radar_api_bad_payload", 200);
    }
  } else if (parsed.data.citySlug !== null) {
    throw new RadarDocumentReadError("radar_api_bad_payload", 200);
  }
  if (expected.workspaceId !== undefined
    && parsed.data.workspaceId !== expected.workspaceId.toLowerCase()) {
    throw new RadarDocumentReadError("radar_api_bad_payload", 200);
  }
  if (parsed.data.nextCursor !== null
    && (parsed.data.nextCursor.length === 0 || parsed.data.nextCursor.length > 2048)) {
    throw new RadarDocumentReadError("radar_api_bad_payload", 200);
  }
  return {
    documents: parsed.data.documents,
    nextCursor: parsed.data.nextCursor,
    workspaceId: parsed.data.workspaceId,
  };
}
