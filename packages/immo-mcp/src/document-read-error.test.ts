import { describe, expect, it } from "vitest";
import { decodeDocumentReadError, RadarDocumentReadError } from "./document-read-error.js";

describe("public document-list failures", () => {
  it.each([
    [503, "capability_unavailable", "document_capability_unavailable", false, "contact_operator"],
    [503, "document_list_unavailable", "document_list_unavailable", true, "retry_later"],
    [404, "anything", "document_endpoint_unavailable", false, "contact_operator"],
    [401, "secret", "unauthenticated", false, "reconnect_account"],
    [403, "secret", "forbidden", false, "contact_operator"],
    [403, "insufficient_scope", "insufficient_scope", false, "contact_operator"],
    [400, "invalid_cursor", "invalid_cursor", false, "contact_operator"],
    [409, "workspace_ambiguous", "workspace_ambiguous", false, "contact_operator"],
    [500, "capability_unavailable", "radar_api_unavailable", true, "retry_later"],
  ] as const)("decodes %s/%s to a bounded public error", async (status, upstream, code, retryable, action) => {
    const error = await decodeDocumentReadError(Response.json({ error: upstream,
      successor: "https://internal/secret-token", detail: "private-subject" }, { status }));
    expect(error).toBeInstanceOf(RadarDocumentReadError);
    expect(error.toPublicPayload("list_documents", "request-id")).toMatchObject({
      error: code, retryable, action, upstreamStatus: status, tool: "list_documents", correlationId: "request-id",
    });
    expect(JSON.stringify(error.toPublicPayload("list_documents", "request-id")))
      .not.toMatch(/internal|secret-token|private-subject/);
  });
  it("uses fixed fallbacks for malformed upstream bodies and payload errors", async () => {
    expect((await decodeDocumentReadError(new Response("secret", { status: 503 }))).code).toBe("radar_api_unavailable");
    expect(new RadarDocumentReadError("radar_api_bad_payload").toPublicPayload("list_documents", "id"))
      .toMatchObject({ error: "radar_api_bad_payload", retryable: false, action: "contact_operator" });
  });
});
