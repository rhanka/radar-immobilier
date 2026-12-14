import type {
  FileContentPart,
  ImageContentPart,
  TextContentPart,
} from "@sentropic/llm-mesh-refresh";

import type { RefreshModel } from "./refresh-model-policy.js";
import type { RefreshRoutedMesh } from "./refresh-routed-mesh.js";

/**
 * Transcribes a PDF that has no text layer (a scan) into plain text, through
 * the same refresh mesh as classification. The returned string uses the
 * form-feed page separator `pdftotext` produces, so the corpus splits it
 * into `pageTexts` exactly like the poppler path.
 */
export type ScannedPdfTranscriber = (bytes: Uint8Array, sourceUrl: string) => Promise<string>;

/**
 * Largest scanned PDF handed to a model as inline base64. Gemini inline
 * requests cap at 20 MB upstream; llm-mesh itself declares no size cap, so
 * the tighter bound is enforced here and surfaces as a transcription
 * failure instead of an upstream 400.
 */
export const MAX_SCANNED_PDF_TRANSCRIPTION_BYTES = 20 * 1024 * 1024;

export const REFRESH_PDF_TRANSCRIBE_CODE = "REFRESH_PDF_TRANSCRIBE";

export interface ScannedPdfTranscriberOptions {
  readonly primary: RefreshModel;
  readonly fallback: RefreshModel;
  /** Send the document straight to the fallback model, as the model policy does. */
  readonly forceFallback?: boolean;
  readonly timeoutMs: number;
  readonly maxBytes?: number;
  /** Output-token cap sent with the request; transports that ignore it keep their own. */
  readonly maxOutputTokens?: number;
  readonly signal?: AbortSignal;
  /** Builds the routed refresh mesh for one model attempt. */
  readonly createMesh: (model: RefreshModel, signal: AbortSignal) => Pick<RefreshRoutedMesh, "generate">;
}

const SYSTEM_PROMPT = "You transcribe scanned documents. Return only the transcription: no commentary, no summary, no markdown.";
const TRANSCRIBE_PROMPT = "Transcribe every page of the attached document verbatim, in order, keeping the original language, line breaks and typography. Do not summarize, translate or correct anything. Separate pages with exactly one form-feed character (U+000C) and nothing else. Output only the transcription.";

/**
 * The PDF part for one provider. llm-mesh projects a `file` part to an
 * `input_file` item on the Codex/OpenAI wire, while its catalogue declares
 * `image` but not `file` for the Gemini models, whose Cloud Code wire
 * projects both part types to the same `inlineData` payload. Gemini
 * therefore receives the PDF as an `image` part carrying the PDF media
 * type — the only shape its model profile admits, with an identical wire.
 */
function pdfPart(provider: RefreshModel["provider"], dataBase64: string): FileContentPart | ImageContentPart {
  return provider === "gemini"
    ? { type: "image", mediaType: "application/pdf", data: dataBase64 }
    : { type: "file", mediaType: "application/pdf", data: dataBase64, filename: "document.pdf" };
}

function transcribeError(message: string, cause?: unknown): Error & { code: string } {
  return Object.assign(new Error(message, cause === undefined ? undefined : { cause }), {
    code: REFRESH_PDF_TRANSCRIBE_CODE,
  });
}

/**
 * Primary-then-fallback transcription over one routed mesh per attempt,
 * mirroring the model policy's route order without its per-chunk receipts:
 * transcription happens before any chunk state exists. A failed or empty
 * primary attempt falls through to the fallback; if both fail, the error
 * carries `REFRESH_PDF_TRANSCRIBE` and the last failure as its cause.
 */
export function createScannedPdfTranscriber(options: ScannedPdfTranscriberOptions): ScannedPdfTranscriber {
  const maxBytes = options.maxBytes ?? MAX_SCANNED_PDF_TRANSCRIPTION_BYTES;
  const maxOutputTokens = options.maxOutputTokens ?? 65_536;
  return async (bytes, sourceUrl) => {
    options.signal?.throwIfAborted();
    if (bytes.length > maxBytes) {
      throw transcribeError(`Scanned PDF exceeds the ${maxBytes}-byte transcription limit: ${sourceUrl}`);
    }
    const dataBase64 = Buffer.from(bytes).toString("base64");
    const models = options.forceFallback ? [options.fallback] : [options.primary, options.fallback];
    let lastFailure: unknown;
    for (const model of models) {
      const controller = new AbortController();
      const abort = () => controller.abort(options.signal?.reason);
      options.signal?.addEventListener("abort", abort, { once: true });
      const timeout = setTimeout(
        () => controller.abort(new DOMException("Refresh scanned-PDF transcription timeout", "TimeoutError")),
        options.timeoutMs,
      );
      try {
        const promptPart: TextContentPart = { type: "text", text: TRANSCRIBE_PROMPT };
        const response = await options.createMesh(model, controller.signal).generate({
          providerId: model.provider,
          modelId: model.model,
          messages: [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: [promptPart, pdfPart(model.provider, dataBase64)] },
          ],
          maxOutputTokens,
          signal: controller.signal,
        });
        const text = response.text ?? "";
        if (!text.trim()) throw new Error("Model returned an empty scanned-PDF transcription");
        return text;
      } catch (error) {
        lastFailure = error;
      } finally {
        clearTimeout(timeout);
        options.signal?.removeEventListener("abort", abort);
      }
      // A caller abort is not a model failure: never fall through to the
      // fallback seat with a dead signal.
      options.signal?.throwIfAborted();
    }
    throw transcribeError(`Scanned PDF transcription failed: ${sourceUrl}`, lastFailure);
  };
}
