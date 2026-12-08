import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  assertScope,
  auditToolCall,
  hashInput,
  type ImmoMcpAuthContext,
} from "./auth-context.js";
import type { ImmoDataSource } from "./data-source.js";
import type { RawDataSource } from "./raw-data.js";
import {
  captureInvocationContext,
  getInvocationContext,
  type InvocationContext,
} from "./invocation-context.js";
import { ALL_TOOL_DEFINITIONS, IMMO_READ_ANNOTATIONS } from "./tool-definitions.js";
import { RadarSignalReadError } from "./signal-read-error.js";
import { RadarDocumentReadError } from "./document-read-error.js";
import { TOOL_HANDLERS, type ToolTextResult } from "./tool-handlers.js";
import { installNormalizedListHandler } from "./zod4-list-handler.js";
import { isSignalWrite, SIGNAL_WRITE_ANNOTATIONS, SIGNAL_TOOL_DEFINITIONS } from "./signal-contract.js";
import type { SignalRuntime } from "./signal-store.js";
import { auditSignalResult, signalAttempt } from "./signal-audit.js";

export interface ToolContext {
  signals?: SignalRuntime;
  auth: ImmoMcpAuthContext;
  data: ImmoDataSource;
  /** Raw-data seam (zones/lots GeoJSON, grille & PV PDFs) — see raw-data.ts. */
  raw: RawDataSource;
}

/**
 * SDK contract harness for baseline and handler-binding tests. Production HTTP
 * and fixture stdio install the cluster-mesh bridge instead. Both paths call
 * the same native handler function below with an immutable invocation snapshot.
 */
export function registerTools(server: McpServer, ctx: ToolContext): void {
  const registrations = [];
  // The five signal tools exist only while the signal binding is active.
  const definitions = ctx.signals ? ALL_TOOL_DEFINITIONS
    : ALL_TOOL_DEFINITIONS.filter((def) => !SIGNAL_TOOL_DEFINITIONS.some((signal) => signal.name === def.name));
  for (const def of definitions) {
    const handler = TOOL_HANDLERS[def.name];
    if (!handler) throw new Error(`missing_handler:${def.name}`);
    const registered = server.registerTool(
      def.name,
      { title: def.title, description: def.description, inputSchema: def.inputSchema,
        annotations: isSignalWrite(def.name) ? SIGNAL_WRITE_ANNOTATIONS : IMMO_READ_ANNOTATIONS },
      async (args): Promise<ToolTextResult> => {
        const snapshot =
          getInvocationContext() ??
          captureInvocationContext(ctx);
        return invokeTool(def.name, args as Record<string, unknown>, snapshot);
      },
    );
    registrations.push({ definition: def, registered });
  }
  installNormalizedListHandler(server, registrations);
}

/** Native wire result shared by composition and the contract-test registrar. */
export async function invokeTool(name: string, args: Record<string, unknown>, snapshot: InvocationContext): Promise<ToolTextResult> {
        const def = ALL_TOOL_DEFINITIONS.find((entry) => entry.name === name);
        const handler = TOOL_HANDLERS[name];
        if (!def || !handler) throw new Error(`missing_handler:${name}`);
        const correlationId = randomUUID();
        try {
          if (!isSignalWrite(def.name)) assertScope(snapshot.auth, def.scope);
          auditToolCall(snapshot.auth, def.name, hashInput(args), correlationId);
          const outcome = await handler(args as Record<string, unknown>, snapshot);
          const attempt = signalAttempt(name, args);
          auditSignalResult(snapshot, attempt, outcome.isError ? String(JSON.parse(outcome.content[0]!.text).error ?? "refused") : "written");
          return outcome;
        } catch (err) {
          auditSignalResult(snapshot, signalAttempt(name, args), "failed");
          if (err instanceof RadarSignalReadError || err instanceof RadarDocumentReadError) {
            const payload = {
              ...err.toPublicPayload(def.name, correlationId),
              source: snapshot.data.mode === "http" ? "live" : "fixture",
            };
            process.stderr.write(`${JSON.stringify({ kind: "immo-mcp.error", ...payload })}\n`);
            return { isError: true, content: [{ type: "text", text: JSON.stringify(payload) }] };
          }
          const message = err instanceof Error ? err.message : String(err);
          // stderr only — never leak to the protocol stdout channel.
          process.stderr.write(
            `${JSON.stringify({
              at: new Date().toISOString(),
              kind: "immo-mcp.error",
              tool: def.name,
              correlationId,
              message,
            })}\n`,
          );
          const isRawTool = (RAW_TOOL_NAMES as readonly string[]).includes(def.name);
          const sourceMode = isRawTool ? snapshot.raw.mode : snapshot.data.mode;
          const result: ToolTextResult = {
            content: [{ type: "text", text: JSON.stringify({ error: message, source: sourceMode === "http" ? "live" : "fixture", tool: def.name, correlationId }, null, 2) }],
          };
          result.isError = true;
          return result;
        }
}

/** Names of the tools registered in v0 (used by tests + docs). */
export const V0_TOOL_NAMES = [
  "search_lots",
  "get_lot_card",
  "search_signals",
  "get_opportunity_dossier",
  "list_documents",
  "read_document_excerpt",
] as const;

/** Names of the raw-data tools (zones/lots GeoJSON, grille & PV PDFs). */
export const RAW_TOOL_NAMES = [
  "get_reglement_provenance",
  "query_zoning_events",
  "get_zones_geojson",
  "get_lots_geojson",
  "get_grille_pdf",
  "get_pv_pdf",
] as const;

/** Every tool registered by `registerTools` (used by tests + docs). */
export const ALL_TOOL_NAMES = [...V0_TOOL_NAMES, ...RAW_TOOL_NAMES, ...SIGNAL_TOOL_DEFINITIONS.map((def) => def.name)] as const;
