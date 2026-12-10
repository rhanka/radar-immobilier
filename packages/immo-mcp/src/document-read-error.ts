/** Public document-list errors contain only fixed messages and allowlisted codes. */
const definitions = {
  document_capability_unavailable: [false, "contact_operator", "Document list is unavailable for this context."],
  document_list_unavailable: [true, "retry_later", "The document list is temporarily unavailable."],
  workspace_missing: [false, "contact_operator", "No authorized workspace is available."],
  workspace_ambiguous: [false, "contact_operator", "Multiple workspaces require operator configuration."],
  workspace_malformed: [false, "contact_operator", "The workspace identifier is invalid."],
  workspace_not_authorized: [false, "contact_operator", "The requested workspace is not authorized."],
  workspace_context_changed: [true, "retry_later", "The workspace context changed. Invoke the list again."],
  unauthenticated: [false, "reconnect_account", "The API credential was refused. Reconnect your account."],
  forbidden: [false, "contact_operator", "Document access was refused."],
  insufficient_scope: [false, "contact_operator", "The delegated request is outside the authorized profile."],
  access_denied: [false, "contact_operator", "Document access was refused."],
  document_endpoint_unavailable: [false, "contact_operator", "The document endpoint is unavailable."],
  invalid_document_list: [false, "contact_operator", "The document list request is invalid."],
  invalid_cursor: [false, "contact_operator", "The document list cursor is invalid."],
  radar_api_bad_payload: [false, "contact_operator", "The document API response is invalid."],
  radar_api_unavailable: [true, "retry_later", "The document API is temporarily unavailable."],
  radar_api_unreachable: [true, "retry_later", "The document API could not be reached."],
} as const;
export type RadarDocumentReadCode = keyof typeof definitions;

export class RadarDocumentReadError extends Error {
  readonly retryable: boolean;
  readonly action: string;
  constructor(readonly code: RadarDocumentReadCode, readonly upstreamStatus?: number) {
    const [retryable, action, message] = definitions[code];
    super(message);
    this.name = "RadarDocumentReadError";
    this.retryable = retryable;
    this.action = action;
  }
  toPublicPayload(tool: string, correlationId: string) {
    return { error: this.code, message: this.message, retryable: this.retryable,
      action: this.action, ...(this.upstreamStatus === undefined ? {} : { upstreamStatus: this.upstreamStatus }),
      tool, correlationId };
  }
}

/** Decode only recognized status/code pairs; never follow successor text. */
export async function decodeDocumentReadError(response: Response): Promise<RadarDocumentReadError> {
  const status = response.status;
  let code: unknown;
  try { code = (await response.json() as { error?: unknown } | null)?.error; } catch { /* Fixed fallback below. */ }
  if (status === 401) return new RadarDocumentReadError("unauthenticated", status);
  if (status === 404) return new RadarDocumentReadError("document_endpoint_unavailable", status);
  if (status === 503) {
    if (code === "capability_unavailable") {
      return new RadarDocumentReadError("document_capability_unavailable", status);
    }
    if (code === "document_list_unavailable") {
      return new RadarDocumentReadError("document_list_unavailable", status);
    }
  }
  const allowed: Record<number, readonly RadarDocumentReadCode[]> = {
    400: ["workspace_malformed", "invalid_document_list", "invalid_cursor"],
    403: ["workspace_missing", "workspace_not_authorized", "insufficient_scope", "access_denied"],
    409: ["workspace_ambiguous", "workspace_context_changed"],
  };
  if (typeof code === "string" && allowed[status]?.includes(code as RadarDocumentReadCode)) {
    return new RadarDocumentReadError(code as RadarDocumentReadCode, status);
  }
  return new RadarDocumentReadError(status === 403 ? "forbidden" : "radar_api_unavailable", status);
}
