import type { GenerateRequest, GenerateResponse } from "@sentropic/llm-mesh-refresh";
import { describe, expect, it, vi } from "vitest";

import type { RefreshModel } from "./refresh-model-policy.js";
import {
  createScannedPdfTranscriber,
  MAX_SCANNED_PDF_TRANSCRIPTION_BYTES,
} from "./refresh-scanned-pdf.js";

const primary: RefreshModel = { provider: "openai", model: "gpt-6.2-astra", effort: "low" };
const fallback: RefreshModel = { provider: "gemini", model: "gemini-4-hydrogen", effort: "low" };
const pdfBytes = new TextEncoder().encode("%PDF-1.4 scanned-bytes");

function responseFor(model: RefreshModel, text: string): GenerateResponse {
  return {
    id: "response-1",
    providerId: model.provider,
    modelId: model.model,
    message: { role: "assistant", content: text },
    text,
    toolCalls: [],
    finishReason: "stop",
  };
}

function harness(behaviour: (model: RefreshModel, request: GenerateRequest) => Promise<GenerateResponse>) {
  const calls: { model: RefreshModel; request: GenerateRequest }[] = [];
  const createMesh = vi.fn((model: RefreshModel) => ({
    async generate(request: GenerateRequest): Promise<GenerateResponse> {
      calls.push({ model, request });
      return behaviour(model, request);
    },
  }));
  return { calls, createMesh };
}

function contentParts(request: GenerateRequest) {
  const content = request.messages.at(-1)?.content;
  if (!Array.isArray(content)) throw new Error("expected content parts");
  return content;
}

describe("refresh scanned PDF transcription", () => {
  it("should send the PDF as a file part to the primary model", async () => {
    const { calls, createMesh } = harness(async (model) =>
      responseFor(model, "Séance ordinaire\fPage deux\f"));
    const transcribe = createScannedPdfTranscriber({
      primary, fallback, timeoutMs: 1_000, createMesh,
    });

    await expect(transcribe(pdfBytes, "https://ville.example/pv.pdf"))
      .resolves.toBe("Séance ordinaire\fPage deux\f");

    expect(createMesh).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.request).toMatchObject({ providerId: "openai", modelId: "gpt-6.2-astra" });
    const parts = contentParts(calls[0]!.request);
    expect(parts[0]).toMatchObject({ type: "text" });
    expect(parts[1]).toEqual({
      type: "file",
      mediaType: "application/pdf",
      data: Buffer.from(pdfBytes).toString("base64"),
      filename: "document.pdf",
    });
  });

  it("should fall back to the fallback model with an image part carrying the PDF", async () => {
    const primaryBoom = new Error("primary seat refused");
    const { calls, createMesh } = harness(async (model) => {
      if (model.provider === "openai") throw primaryBoom;
      return responseFor(model, "Transcribed by the fallback\f");
    });
    const transcribe = createScannedPdfTranscriber({
      primary, fallback, timeoutMs: 1_000, createMesh,
    });

    await expect(transcribe(pdfBytes, "https://ville.example/pv.pdf"))
      .resolves.toBe("Transcribed by the fallback\f");

    expect(calls.map((call) => call.model.provider)).toEqual(["openai", "gemini"]);
    const parts = contentParts(calls[1]!.request);
    expect(parts[1]).toEqual({
      type: "image",
      mediaType: "application/pdf",
      data: Buffer.from(pdfBytes).toString("base64"),
    });
  });

  it("should fall back when the primary returns empty text", async () => {
    const { calls, createMesh } = harness(async (model) =>
      responseFor(model, model.provider === "openai" ? "  " : "Fallback text\f"));
    const transcribe = createScannedPdfTranscriber({
      primary, fallback, timeoutMs: 1_000, createMesh,
    });

    await expect(transcribe(pdfBytes, "https://ville.example/pv.pdf"))
      .resolves.toBe("Fallback text\f");
    expect(calls).toHaveLength(2);
  });

  it("should code a double failure as REFRESH_PDF_TRANSCRIBE with the fallback failure as cause", async () => {
    const fallbackBoom = new Error("fallback seat refused");
    const { createMesh } = harness(async (model) => {
      throw model.provider === "openai" ? new Error("primary seat refused") : fallbackBoom;
    });
    const transcribe = createScannedPdfTranscriber({
      primary, fallback, timeoutMs: 1_000, createMesh,
    });

    await expect(transcribe(pdfBytes, "https://ville.example/pv.pdf"))
      .rejects.toMatchObject({ code: "REFRESH_PDF_TRANSCRIBE", cause: fallbackBoom });
  });

  it("should skip the primary when fallback is forced", async () => {
    const { calls, createMesh } = harness(async (model) => responseFor(model, "Fallback only\f"));
    const transcribe = createScannedPdfTranscriber({
      primary, fallback, forceFallback: true, timeoutMs: 1_000, createMesh,
    });

    await expect(transcribe(pdfBytes, "https://ville.example/pv.pdf"))
      .resolves.toBe("Fallback only\f");
    expect(calls.map((call) => call.request.providerId)).toEqual(["gemini"]);
  });

  it("should refuse an oversize PDF before any model call", async () => {
    const { calls, createMesh } = harness(async (model) => responseFor(model, "never\f"));
    const transcribe = createScannedPdfTranscriber({
      primary, fallback, timeoutMs: 1_000, maxBytes: 8, createMesh,
    });

    await expect(transcribe(pdfBytes, "https://ville.example/pv.pdf"))
      .rejects.toMatchObject({ code: "REFRESH_PDF_TRANSCRIBE" });
    expect(calls).toHaveLength(0);
    expect(MAX_SCANNED_PDF_TRANSCRIPTION_BYTES).toBeGreaterThan(0);
  });
});
