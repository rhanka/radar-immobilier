import { createHash } from "node:crypto";
import { documentDateFromPublishedAt, documentDateHeader, extractDocumentHeaderDate,
  resolveDocumentDate, type DocumentDate } from "@radar/sources";

import type { ObjectReader } from "../../storage/object-store.js";

const HEADER = "source_id\tcity_slug\tsha\trepresentation_key\tsidecar_key";
const SHA256 = /^[0-9a-f]{64}$/;

export interface RefreshCorpusChunk {
  readonly documentSourceId?: string;
  readonly documentDate?: DocumentDate;
  readonly documentHeader?: { readonly page: number; readonly text: string };
  readonly id: string;
  readonly docSha: string;
  readonly originalKey: string;
  readonly sourceUrl: string;
  readonly pages: readonly number[];
  readonly text: string;
}

// Anchor floor, counted in normalized code points: below it a substring match no longer proves
// the excerpt is the passage on the cited page. The unit differs from the 20 raw code points the
// entity citation floor declares, so callers that own a raw floor must check both (refresh-profile).
export const MIN_ANCHOR_NORMALIZED_CODE_POINTS = 12;

export function normalizePdfExcerpt(value: string): string {
  return value.normalize("NFKC").normalize("NFD")
    .replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

export function containsNormalizedPdfExcerpt(
  pageText: string,
  excerpt: string,
): boolean {
  // The product guarantee is passage-on-page, not typographic equality. This same strict
  // normalized-substring anchor is applied to entity citations, to evidence[] excerpts and to the
  // v2.3 graph build (refresh-v23.ts), which reports its own failure as an ungrounded citation.
  const normalizedExcerpt = normalizePdfExcerpt(excerpt);

  return [...normalizedExcerpt].length >= MIN_ANCHOR_NORMALIZED_CODE_POINTS
    && normalizePdfExcerpt(pageText).includes(normalizedExcerpt);
}

export interface RefreshCorpusDocument {
  readonly documentDate?: DocumentDate;
  readonly publishedAt?: string;
  readonly fetchedAt?: string;
  readonly sourceId: string;
  readonly citySlug: string;
  readonly sha256: string;
  readonly originalKey: string;
  readonly sourceUrl: string;
  readonly pages: readonly { page: number; text: string }[];
  readonly chunks: readonly RefreshCorpusChunk[];
}

export interface RefreshCorpus {
  readonly inputHash: string;
  readonly documents: readonly RefreshCorpusDocument[];
  readonly chunks: readonly RefreshCorpusChunk[];
}

interface ManifestEntry {
  readonly sourceId: string;
  readonly citySlug: string;
  readonly sha256: string;
  readonly representationKey: string;
  readonly sidecarKey: string;
}

/**
 * Identity of a refresh input set, derived from the manifest rows alone.
 *
 * Exported because the run identity must be known BEFORE the PDF text is
 * extracted: that is what lets a cycle ask "is this document already
 * published?" without paying for poppler, and what lets it compare several
 * candidate documents of the same city. Callers must therefore keep using this
 * one formula — a second copy of it would silently split the identity space.
 */
export function refreshCorpusInputHash(
  entries: readonly Pick<ManifestEntry, "sourceId" | "citySlug" | "sha256" | "representationKey">[],
): string {
  return createHash("sha256").update(entries.map((entry) =>
    `${entry.sourceId}\t${entry.citySlug}\t${entry.sha256}\t${entry.representationKey}`).join("\n")).digest("hex");
}

export interface MaterializeRefreshCorpusOptions {
  readonly publishedAtByKey?: ReadonlyMap<string, string>;
  readonly citySlug: string;
  readonly manifestKey: string;
  readonly reader: Pick<ObjectReader, "get">;
  readonly extractPdf: (bytes: Uint8Array, sourceUrl: string) => Promise<string>;
  /**
   * Reads a scanned PDF (no text layer) through a model and returns its
   * text with the same form-feed page separator as `extractPdf`. Called
   * only when `extractPdf` yields no non-whitespace page; without it, a
   * scanned PDF keeps being refused as `REFRESH_PDF_EXTRACT`.
   */
  readonly transcribeScannedPdf?: (bytes: Uint8Array, sourceUrl: string) => Promise<string>;
}

function parseManifest(bytes: Uint8Array): ManifestEntry[] {
  const lines = new TextDecoder().decode(bytes).trimEnd().split("\n");
  if (lines.shift() !== HEADER) throw new Error("Invalid refresh manifest header");
  const seen = new Set<string>();
  return lines.filter(Boolean).map((line, index) => {
    const fields = line.split("\t");
    if (fields.length !== 5) throw new Error(`Invalid refresh manifest row ${index + 2}`);
    const [sourceId, citySlug, sha256, representationKey, sidecarKey] = fields as [string, string, string, string, string];
    if (!SHA256.test(sha256)) throw new Error(`Invalid SHA-256 at manifest row ${index + 2}`);
    const prefix = `raw/${sourceId}/cas/${sha256}`;
    if (!["pdf", "html", "txt"].some((extension) => representationKey === `${prefix}.${extension}`)) {
      throw new Error(`Invalid CAS representation path at manifest row ${index + 2}`);
    }
    if (sidecarKey !== "source-gap" && sidecarKey !== `${representationKey}.meta.json`) {
      throw new Error(`Invalid CAS sidecar path at manifest row ${index + 2}`);
    }
    const identity = `${sourceId}\0${citySlug}\0${sha256}`;
    if (seen.has(identity)) throw new Error(`Duplicate refresh input ${identity.replaceAll("\0", "/")}`);
    seen.add(identity);
    return { sourceId, citySlug, sha256, representationKey, sidecarKey };
  });
}

function splitBounded(text: string, maxBytes: number): string[] {
  const parts: string[] = [];
  let part = "";
  let bytes = 0;
  for (const character of text) {
    const size = Buffer.byteLength(character);
    if (part && bytes + size > maxBytes) {
      parts.push(part);
      part = "";
      bytes = 0;
    }
    part += character;
    bytes += size;
  }
  if (part) parts.push(part);
  return parts;
}

function chunkDocument(doc: Omit<RefreshCorpusDocument, "chunks">): RefreshCorpusChunk[] {
  const totalBytes = doc.pages.reduce((sum, page) => sum + Buffer.byteLength(page.text), 0);
  const maxBytes = totalBytes <= 200_000 ? 200_000 : totalBytes <= 400_000 ? 120_000 : 30_000;
  const chunks: { pages: number[]; parts: string[]; bytes: number }[] = [];
  for (const page of doc.pages) {
    const marker = `[PDF PAGE ${page.page}]\n`;
    for (const part of splitBounded(page.text, maxBytes - Buffer.byteLength(marker) - 2)) {
      const bytes = Buffer.byteLength(marker) + Buffer.byteLength(part) + 2;
      let current = chunks.at(-1);
      if (!current || current.bytes + bytes > maxBytes) {
        current = { pages: [], parts: [], bytes: 0 };
        chunks.push(current);
      }
      current.pages.push(page.page);
      current.parts.push(`${marker}${part}`);
      current.bytes += bytes;
    }
  }
  return chunks.map((chunk, index) => ({
    id: `${doc.sha256}.${index + 1}`,
    docSha: doc.sha256,
    originalKey: doc.originalKey,
    sourceUrl: doc.sourceUrl,
    ...(doc.documentDate ? { documentDate: doc.documentDate } : {}),
    ...(index === 0 && (doc.documentDate?.status === "unknown" || doc.documentDate?.status === "ambiguous") ? {
      documentHeader: { page: 1, text: documentDateHeader(doc.pages[0]?.text ?? "") },
    } : {}),
    pages: [...new Set(chunk.pages)],
    text: chunk.parts.join("\n\n"),
  }));
}

/** Stable reason code for a pre-model failure; the message stays unchanged. */
function codedCorpusError(error: unknown, code: string): Error {
  const base = error instanceof Error ? error : new Error(String(error));
  const existing = (base as { code?: unknown }).code;
  if (typeof existing === "string" && /^REFRESH_[A-Z_]+$/.test(existing)) return base;
  return Object.assign(new Error(base.message, { cause: error }), { code });
}

async function readCorpusObject(reader: Pick<ObjectReader, "get">, key: string): Promise<Uint8Array> {
  try { return await reader.get(key); }
  catch (error) { throw codedCorpusError(error, "REFRESH_CORPUS_READ"); }
}

export async function materializeRefreshCorpus(options: MaterializeRefreshCorpusOptions): Promise<RefreshCorpus> {
  const selected = parseManifest(await readCorpusObject(options.reader, options.manifestKey))
    .filter((entry) => entry.citySlug === options.citySlug)
    .sort((a, b) => a.representationKey.localeCompare(b.representationKey));
  if (selected.length === 0) throw new Error(`No manifest inputs selected for ${options.citySlug}`);
  const documents: RefreshCorpusDocument[] = [];
  for (const entry of selected) {
    if (!entry.representationKey.endsWith(".pdf") || entry.sidecarKey === "source-gap") {
      throw new Error(`Exact-PDF refresh requires a PDF and sidecar: ${entry.representationKey}`);
    }
    const bytes = await readCorpusObject(options.reader, entry.representationKey);
    const digest = createHash("sha256").update(bytes).digest("hex");
    if (digest !== entry.sha256) throw codedCorpusError(new Error(`Checksum mismatch for ${entry.representationKey}`), "REFRESH_CORPUS_READ");
    const sidecar = JSON.parse(new TextDecoder().decode(await readCorpusObject(options.reader, entry.sidecarKey))) as {
      sourceUrl?: unknown; publishedAt?: unknown; documentDate?: unknown; fetchedAt?: unknown };
    if (typeof sidecar.sourceUrl !== "string" || !URL.canParse(sidecar.sourceUrl)) {
      throw codedCorpusError(new Error(`Missing public source URL for ${entry.representationKey}`), "REFRESH_CORPUS_READ");
    }
    let text: string;
    try { text = await options.extractPdf(bytes, sidecar.sourceUrl); }
    catch (error) { throw codedCorpusError(error, "REFRESH_PDF_EXTRACT"); }
    let pageTexts = text.split("\f");
    if (pageTexts.at(-1) === "") pageTexts.pop();
    if (!pageTexts.some((page) => page.trim())) {
      if (!options.transcribeScannedPdf) {
        throw codedCorpusError(new Error(`Unsupported scanned PDF ${entry.representationKey}`), "REFRESH_PDF_EXTRACT");
      }
      try { text = await options.transcribeScannedPdf(bytes, sidecar.sourceUrl); }
      catch (error) { throw codedCorpusError(error, "REFRESH_PDF_TRANSCRIBE"); }
      pageTexts = text.split("\f");
      if (pageTexts.at(-1) === "") pageTexts.pop();
      if (!pageTexts.some((page) => page.trim())) {
        throw codedCorpusError(new Error(`Scanned PDF transcription returned no text ${entry.representationKey}`), "REFRESH_PDF_TRANSCRIBE");
      }
    }
    let documentDate = resolveDocumentDate(sidecar);
    if (documentDate.status === "unknown") documentDate = documentDateFromPublishedAt(
      options.publishedAtByKey?.get(entry.representationKey), "manifest", "session");
    if (documentDate.status === "unknown") documentDate = extractDocumentHeaderDate(pageTexts[0] ?? "");
    const base = { sourceId: entry.sourceId, citySlug: entry.citySlug, sha256: entry.sha256,
      originalKey: entry.representationKey, sourceUrl: sidecar.sourceUrl,
      documentDate, ...(documentDate.status === "known" ? { publishedAt: documentDate.value } : {}),
      ...(typeof sidecar.fetchedAt === "string" && Number.isFinite(Date.parse(sidecar.fetchedAt))
        ? { fetchedAt: sidecar.fetchedAt } : {}),
      pages: pageTexts.map((page, index) => ({ page: index + 1, text: page })) };
    documents.push({ ...base, chunks: chunkDocument(base) });
  }
  const inputHash = refreshCorpusInputHash(selected);
  return { inputHash, documents, chunks: documents.flatMap((document) => document.chunks) };
}
