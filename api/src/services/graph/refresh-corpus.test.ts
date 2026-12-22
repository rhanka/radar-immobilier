import { createHash } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import { containsNormalizedPdfExcerpt, materializeRefreshCorpus } from "./refresh-corpus.js";

const HEADER = "source_id\tcity_slug\tsha\trepresentation_key\tsidecar_key";
const encoder = new TextEncoder();

function sha(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function fixture(bytes: Uint8Array, text = "page one\fpage two\f") {
  const digest = sha(bytes);
  const pdfKey = `raw/pv-waterloo/cas/${digest}.pdf`;
  const metaKey = `${pdfKey}.meta.json`;
  const manifest = `${HEADER}\npv-waterloo\twaterloo\t${digest}\t${pdfKey}\t${metaKey}\n`;
  return {
    digest,
    pdfKey,
    manifest,
    reader: {
      async get(key: string) {
        if (key === "manifest.tsv") return encoder.encode(manifest);
        if (key === pdfKey) return bytes;
        if (key === metaKey) return encoder.encode(JSON.stringify({
          sourceUrl: "https://ville.waterloo.qc.ca/pv.pdf",
        }));
        throw new Error(`missing ${key}`);
      },
    },
    extractPdf: async () => text,
  };
}

async function materialize(input: ReturnType<typeof fixture>) {
  return materializeRefreshCorpus({
    citySlug: "waterloo",
    manifestKey: "manifest.tsv",
    reader: input.reader,
    extractPdf: input.extractPdf,
  });
}

describe("refresh corpus", () => {
  it("should resolve a manifest-only date before requesting LLM metadata", async () => {
    const input = fixture(encoder.encode("manifest-dated"), "undated header\f");
    const corpus = await materializeRefreshCorpus({ citySlug: "waterloo", manifestKey: "manifest.tsv",
      reader: input.reader, extractPdf: input.extractPdf,
      publishedAtByKey: new Map([[input.pdfKey, "2026-09-29"]]) });
    expect(corpus.documents[0]).toMatchObject({ publishedAt: "2026-09-29",
      documentDate: { status: "known", method: "manifest" } });
    expect(corpus.chunks[0]?.documentHeader).toBeUndefined();
  });

  it("should attach documentHeader for model fallback when header extraction is ambiguous", async () => {
    const ambiguousHeader = "Procès-verbal de la séance du 12 octobre 2026 — adoption du PV du 14 septembre 2026";
    const input = fixture(encoder.encode("ambiguous-header-pdf"), `${ambiguousHeader}\fpage two\f`);
    const corpus = await materialize(input);
    expect(corpus.documents[0]?.documentDate).toMatchObject({
      status: "ambiguous",
      candidates: ["2026-09-14", "2026-10-12"],
    });
    expect(corpus.chunks[0]?.documentHeader).toEqual({ page: 1, text: ambiguousHeader });
  });

  it("should attach documentHeader for model fallback when the sidecar stores an ambiguous date", async () => {
    const header = "Séance ordinaire du conseil municipal du 9 novembre 2026";
    const bytes = encoder.encode("ambiguous-sidecar-pdf");
    const digest = sha(bytes);
    const pdfKey = `raw/pv-waterloo/cas/${digest}.pdf`;
    const metaKey = `${pdfKey}.meta.json`;
    const manifest = `${HEADER}\npv-waterloo\twaterloo\t${digest}\t${pdfKey}\t${metaKey}\n`;
    const corpus = await materializeRefreshCorpus({
      citySlug: "waterloo",
      manifestKey: "manifest.tsv",
      reader: {
        async get(key: string) {
          if (key === "manifest.tsv") return encoder.encode(manifest);
          if (key === pdfKey) return bytes;
          if (key === metaKey) return encoder.encode(JSON.stringify({
            sourceUrl: "https://ville.waterloo.qc.ca/pv.pdf",
            documentDate: {
              status: "ambiguous",
              candidates: ["2026-10-12", "2026-11-09"],
              reason: "Multiple candidate dates in PDF page 1 header",
            },
          }));
          throw new Error(`missing ${key}`);
        },
      },
      extractPdf: async () => `${header}\f`,
    });
    expect(corpus.documents[0]?.documentDate).toMatchObject({ status: "ambiguous" });
    expect(corpus.chunks[0]?.documentHeader).toEqual({ page: 1, text: header });
  });
  it("should anchor excerpts after typographic normalization without allowing paraphrases", () => {
    const page = "La demande de M. YvesMalouin vise la propriété désignée.";
    expect(containsNormalizedPdfExcerpt(page, "YVES-MALOUÏN vise la propriété")).toBe(true);
    expect(containsNormalizedPdfExcerpt(page, "Yves Malouin demande un changement de zonage")).toBe(false);
  });

  it("should keep excerpt anchors page-local and reject trivial normalized forms", () => {
    const firstPage = "Le conseil autorise la construction de douze logements.";
    const secondPage = "Le conseil reporte la demande au mois suivant.";
    expect(containsNormalizedPdfExcerpt(firstPage, "autorise la construction")).toBe(true);
    expect(containsNormalizedPdfExcerpt(secondPage, "autorise la construction")).toBe(false);
    expect(containsNormalizedPdfExcerpt(firstPage, "construc")).toBe(false);
  });

  it("should preserve original PDF identity and physical page mapping", async () => {
    const input = fixture(encoder.encode("pdf-a"));
    const corpus = await materialize(input);
    expect(corpus.documents[0]).toMatchObject({
      sha256: input.digest,
      originalKey: input.pdfKey,
      sourceUrl: "https://ville.waterloo.qc.ca/pv.pdf",
      pages: [{ page: 1, text: "page one" }, { page: 2, text: "page two" }],
    });
    expect(corpus.chunks[0]).toMatchObject({
      id: `${input.digest}.1`,
      pages: [1, 2],
    });
    expect(corpus.chunks[0]?.text).toContain("[PDF PAGE 2]\npage two");
  });

  it("should reject bytes that do not match the immutable manifest checksum", async () => {
    const input = fixture(encoder.encode("pdf-a"));
    const otherDigest = sha(encoder.encode("pdf-b"));
    const badManifest = input.manifest.replaceAll(input.digest, otherDigest);
    const reader = {
      async get(key: string) {
        if (key === "manifest.tsv") return encoder.encode(badManifest);
        return input.reader.get(key.replace(otherDigest, input.digest));
      },
    };
    await expect(materializeRefreshCorpus({
      citySlug: "waterloo", manifestKey: "manifest.tsv", reader,
      extractPdf: input.extractPdf,
    })).rejects.toThrow("Checksum mismatch");
  });

  it("should code a checksum mismatch as REFRESH_CORPUS_READ", async () => {
    const input = fixture(encoder.encode("pdf-a"));
    const otherDigest = sha(encoder.encode("pdf-b"));
    const badManifest = input.manifest.replaceAll(input.digest, otherDigest);
    const reader = {
      async get(key: string) {
        if (key === "manifest.tsv") return encoder.encode(badManifest);
        return input.reader.get(key.replace(otherDigest, input.digest));
      },
    };
    await expect(materializeRefreshCorpus({
      citySlug: "waterloo", manifestKey: "manifest.tsv", reader, extractPdf: input.extractPdf,
    })).rejects.toMatchObject({ code: "REFRESH_CORPUS_READ" });
  });

  it("should code a pdftotext failure as REFRESH_PDF_EXTRACT and keep the cause", async () => {
    const input = fixture(encoder.encode("pdf-a"));
    const boom = new Error("pdftotext timed out");
    await expect(materializeRefreshCorpus({
      citySlug: "waterloo", manifestKey: "manifest.tsv", reader: input.reader,
      extractPdf: async () => { throw boom; },
    })).rejects.toMatchObject({ code: "REFRESH_PDF_EXTRACT", message: "pdftotext timed out", cause: boom });
  });

  it("should code an empty (scanned) extraction as REFRESH_PDF_EXTRACT", async () => {
    const input = fixture(encoder.encode("pdf-a"));
    await expect(materializeRefreshCorpus({
      citySlug: "waterloo", manifestKey: "manifest.tsv", reader: input.reader,
      extractPdf: async () => "  \f",
    })).rejects.toMatchObject({ code: "REFRESH_PDF_EXTRACT" });
  });

  it("should not transcribe a PDF that already has a text layer", async () => {
    const input = fixture(encoder.encode("pdf-text"));
    const transcribeScannedPdf = vi.fn(async () => "transcribed\f");
    const corpus = await materializeRefreshCorpus({
      citySlug: "waterloo", manifestKey: "manifest.tsv", reader: input.reader,
      extractPdf: input.extractPdf, transcribeScannedPdf,
    });
    expect(transcribeScannedPdf).not.toHaveBeenCalled();
    expect(corpus.documents[0]?.pages).toEqual([{ page: 1, text: "page one" }, { page: 2, text: "page two" }]);
  });

  it("should transcribe a scanned PDF and fill pageTexts from the transcription", async () => {
    const bytes = encoder.encode("pdf-scanned");
    const input = fixture(bytes);
    const transcribeScannedPdf = vi.fn(async () => "Séance ordinaire\fPage deux\f");
    const corpus = await materializeRefreshCorpus({
      citySlug: "waterloo", manifestKey: "manifest.tsv", reader: input.reader,
      extractPdf: async () => "  \f", transcribeScannedPdf,
    });
    expect(transcribeScannedPdf).toHaveBeenCalledTimes(1);
    expect(transcribeScannedPdf).toHaveBeenCalledWith(bytes, "https://ville.waterloo.qc.ca/pv.pdf");
    expect(corpus.documents[0]?.pages).toEqual([
      { page: 1, text: "Séance ordinaire" },
      { page: 2, text: "Page deux" },
    ]);
    expect(corpus.chunks[0]?.text).toContain("[PDF PAGE 2]\nPage deux");
  });

  it("should code a transcription failure as REFRESH_PDF_TRANSCRIBE and keep the cause", async () => {
    const input = fixture(encoder.encode("pdf-scanned"));
    const boom = new Error("model seat refused");
    await expect(materializeRefreshCorpus({
      citySlug: "waterloo", manifestKey: "manifest.tsv", reader: input.reader,
      extractPdf: async () => "\f",
      transcribeScannedPdf: async () => { throw boom; },
    })).rejects.toMatchObject({ code: "REFRESH_PDF_TRANSCRIBE", cause: boom });
  });

  it("should code a blank transcription as REFRESH_PDF_TRANSCRIBE", async () => {
    const input = fixture(encoder.encode("pdf-scanned"));
    await expect(materializeRefreshCorpus({
      citySlug: "waterloo", manifestKey: "manifest.tsv", reader: input.reader,
      extractPdf: async () => "\f",
      transcribeScannedPdf: async () => "  \f",
    })).rejects.toMatchObject({ code: "REFRESH_PDF_TRANSCRIBE" });
  });

  it("should code an S3 read failure as REFRESH_CORPUS_READ", async () => {
    const input = fixture(encoder.encode("pdf-a"));
    await expect(materializeRefreshCorpus({
      citySlug: "waterloo", manifestKey: "manifest.tsv",
      reader: { async get(key: string) { if (key === "manifest.tsv") return input.reader.get(key); throw new Error("S3 down"); } },
      extractPdf: input.extractPdf,
    })).rejects.toMatchObject({ code: "REFRESH_CORPUS_READ" });
  });

  it("should reject a CAS path outside its declared source and digest", async () => {
    const input = fixture(encoder.encode("pdf-a"));
    const invalid = input.manifest.replace("raw/pv-waterloo/", "raw/pv-other/");
    await expect(materializeRefreshCorpus({
      citySlug: "waterloo",
      manifestKey: "manifest.tsv",
      reader: { async get() { return encoder.encode(invalid); } },
      extractPdf: input.extractPdf,
    })).rejects.toThrow("Invalid CAS representation path");
  });

  it("should change the input hash with the immutable input bytes", async () => {
    const first = await materialize(fixture(encoder.encode("pdf-a")));
    const second = await materialize(fixture(encoder.encode("pdf-b")));
    expect(first.inputHash).toMatch(/^[0-9a-f]{64}$/);
    expect(second.inputHash).not.toBe(first.inputHash);
  });

  it("should reject duplicate manifest inputs before reading documents", async () => {
    const input = fixture(encoder.encode("pdf-a"));
    const row = input.manifest.trimEnd().split("\n")[1];
    const duplicated = `${input.manifest}${row}\n`;
    await expect(materializeRefreshCorpus({
      citySlug: "waterloo",
      manifestKey: "manifest.tsv",
      reader: { async get() { return encoder.encode(duplicated); } },
      extractPdf: input.extractPdf,
    })).rejects.toThrow("Duplicate refresh input");
  });

  it("should keep every UTF-8 chunk within the PR678 large-input bound", async () => {
    const input = fixture(encoder.encode("pdf-large"), `${"é".repeat(70_000)}\f${"x".repeat(80_000)}\f`);
    const corpus = await materialize(input);
    expect(corpus.chunks.length).toBeGreaterThan(1);
    expect(corpus.chunks.every((chunk) => Buffer.byteLength(chunk.text) <= 120_000)).toBe(true);
    expect(corpus.chunks.flatMap((chunk) => chunk.pages)).toContain(2);
  });
});
