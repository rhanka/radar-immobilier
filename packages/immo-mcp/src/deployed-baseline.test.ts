import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { SignJWT, generateKeyPair, type KeyLike } from "jose";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createImmoHttpApp } from "./server-http.js";
import { buildImmoServer } from "./server.js";
import { HttpDataSource } from "./data-source.js";
import { signalSearchBody, signalSearchItem } from "./signal-search-test-fixture.js";
import { HttpRawDataSource } from "./raw-data.js";
import { createIsolatedExchangeFixture, exchangeDepsFor } from "./test-exchange-fixtures.js";

type ToolResult = { content: { type: string; text?: string }[]; isError?: boolean };
type Capture = {
  calls: Record<string, { args: Record<string, unknown>; result: ToolResult }>;
  limitedScope: { calls: Record<string, ToolResult> };
  missingCoarseScope: { code: number };
};
const fixtureBytes = readFileSync(new URL("./fixtures/immo-tools.v1.json", import.meta.url));
const fixture = JSON.parse(fixtureBytes.toString("utf8")) as {
  serverVersion: { name: string; version: string };
  serverCapabilities: unknown;
  tools: Record<string, unknown>[];
  captures: { http: Capture; simulation: Capture };
};
// Explicit discovery evolution; retain the captured fixture and its receipt hash.
const expectedTools = fixture.tools.map((tool) => ({ ...tool, annotations: {
  readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true,
} }));
const receipt = JSON.parse(readFileSync(
  new URL("./fixtures/immo-deployed-baseline.v1.json", import.meta.url), "utf8",
)) as {
  toolFixtureSha256: string;
  toolCount: number;
  versions: Record<string, string>;
};
const RESOURCE = "https://immo.test.local/mcp";
const ISSUER = "https://auth.test.local";
const BASE_URL = "https://radar-api.example.test";
const SCOPES = "immo:read immo:search immo:documents:read";
let publicKey: KeyLike;
let privateKey: KeyLike;

beforeAll(async () => {
  ({ publicKey, privateKey } = await generateKeyPair("RS256"));
});

// Preserve JSON formatting and all error fields; only the random UUID is variable.
// #1063 amendment: responses now carry `source: "live" | "fixture"` and the
// unwired error prefix is `not_wired:` — the historical capture predates both,
// so canonicalise them away here (the new contract is asserted directly by
// source-provenance.test.ts) while keeping every other byte anchored.
function normalize(result: ToolResult): ToolResult {
  return {
    ...result,
    content: result.content.map((block) => {
      if (block.type !== "text" || !block.text) return block;
      const payload = JSON.parse(block.text) as { correlationId?: unknown; source?: unknown; workspaceId?: unknown };
      let text = block.text;
      let rewritten = false;
      if (payload.source !== undefined) {
        expect(payload.source).toMatch(/^(live|fixture)$/);
        delete payload.source;
        rewritten = true;
      }
      if (payload.workspaceId !== undefined) {
        expect(payload.workspaceId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
        delete payload.workspaceId;
        rewritten = true;
      }
      if (rewritten) {
        text = text.includes("\n") ? JSON.stringify(payload, null, 2) : JSON.stringify(payload);
      }
      text = text.replace("not_wired:http_data_source", "not_wired_yet:http_data_source");
    // I1 evolution: the live message no longer leaks the internal base URL
    // and points to get_pv_pdf / query_zoning_events; the historical capture
    // predates it, so map the new trailer back for byte equality.
    text = text.replace(
      " (only search_signals is wired to the real radar API in this seam; for PV documents use get_pv_pdf, for zoning events use query_zoning_events)",
      " base=https://radar-api.example.test (only search_signals is wired to the real radar API in this seam)",
    );
      if (payload.correlationId === undefined) return { ...block, text };
      expect(payload.correlationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      return {
        ...block,
        text: text.replace(String(payload.correlationId), "00000000-0000-4000-8000-000000000000"),
      };
    }),
  };
}

async function connectHttp(mode: "http" | "simulation", scope = SCOPES) {
  const exchange = await createIsolatedExchangeFixture();
  const upstream: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe(BASE_URL);
    if (url.pathname === "/api/v1/mcp/facets/documents") {
      const delegated = new Headers(init?.headers).get("authorization")?.replace(/^Bearer [REDACTED], "");
      expect(exchange.issuedExchangedTokens).toContain(delegated);
      return Response.json({
        ok: true,
        workspaceId: "12345678-1234-4234-9234-123456789abc",
        citySlug: null,
        nextCursor: null,
        documents: [{
          id: "doc-synthetique-1", city: "longueuil", docType: "proces_verbal",
          title: null, publishedAt: "2026-04-14", sourceUrl: null, mimeType: "application/pdf",
        }],
      });
    }
    if (url.pathname === "/api/v1/mcp/facets/signals/search") {
      const delegated = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "");
      expect(exchange.issuedExchangedTokens).toContain(delegated);
      return Response.json(signalSearchBody("longueuil", [signalSearchItem("longueuil", {
        etape: "", regulatoryStatus: "anticipation", etape_date: "", reglement_number: "",
        zone_ref: "", summary: "", source_document_id: "",
      })]));
    }
    if (url.pathname.startsWith("/api/geo/collections/") || url.pathname === "/api/documents/raw") {
      return new Response(null, { status: 404 });
    }
    throw new Error(`unexpected upstream route: ${url.pathname}`);
  };
  const app = createImmoHttpApp({
    issuer: ISSUER, resource: RESOURCE, requiredScopes: ["immo:read"],
    scopesSupported: SCOPES.split(" "), port: 0, dataMode: mode === "http" ? "real" : "simulation",
  }, {
    keySource: { resolveKey: async () => publicKey },
    authorize: async () => true,
    exchange: exchangeDepsFor(exchange),
    ...(mode === "http" ? {
      data: new HttpDataSource({ baseUrl: BASE_URL, fetchImpl: upstream }),
      raw: new HttpRawDataSource({ baseUrl: BASE_URL, publicBaseUrl: BASE_URL, fetchImpl: upstream }),
    } : {}),
  });
  const token = await new SignJWT({ scope, client_id: "immo-mcp" })
    .setProtectedHeader({ alg: "RS256" }).setIssuer(ISSUER).setAudience(RESOURCE)
    .setSubject("synthetic-user").setIssuedAt().setExpirationTime("5m").sign(privateKey);
  const transport = new StreamableHTTPClientTransport(new URL(RESOURCE), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    fetch: async (input, init) => app.request(input, init),
  });
  const client = new Client({ name: "deployed-baseline-test", version: "0.0.0" });
  try {
    await client.connect(transport);
  } catch (error) {
    await client.close();
    throw error;
  }
  return {
    client,
    close: async () => {
      try { await transport.terminateSession(); } finally { await client.close(); }
    },
  };
}

describe("deployed twelve-tool baseline", () => {
  it("anchors the tool fixture to the captured image and build receipt", () => {
    expect(receipt).toMatchObject({
      schemaVersion: 1,
      image: "ghcr.io/rhanka/radar-api@sha256:96a0f646b1316bce58231252cf45a766b31c46fdd7fb49ab359ada8834d3f221",
      buildCommit: "4dc37c8bc6d067af1c8c7a5a3643e113cf7e86e1",
      production: {
        image: "ghcr.io/rhanka/radar-api@sha256:73dc465bbe579932fcb644ee9e2538d6bb716542776d912dc7cbc19c25792f10",
        buildCommit: "ea90951ca253bd300c26daa44ce0ce416602a271",
      },
      toolFixture: "immo-tools.v1.json",
      toolFixtureSha256: "82226c698e108ee71fb75fd06069160af90bd41c193efeba5e574fc48de6d936",
      toolCount: 12,
      versions: { "@sentropic/mcp-auth": "0.1.0" },
    });
    expect(createHash("sha256").update(fixtureBytes).digest("hex")).toBe(receipt.toolFixtureSha256);
    expect(fixture.tools).toHaveLength(receipt.toolCount);
    expect(fixture.serverVersion.version).toBe(receipt.versions["@radar/immo-mcp"]);
  });

  it.each(["http", "simulation"] as const)(
    "matches complete discovery and representative results over HTTP in %s mode",
    async (mode) => {
      const { client, close } = await connectHttp(mode);
      try {
        expect(client.getServerVersion()).toEqual(fixture.serverVersion);
        expect(client.getServerCapabilities()).toEqual(fixture.serverCapabilities);
        const { tools } = await client.listTools();
        // No signal binding in this baseline app: the five signal tools
        // are not registered, so discovery stays at the deployed twelve.
        expect(tools).toHaveLength(receipt.toolCount);
        expect(tools.filter((tool) => fixture.tools.some((captured) => captured.name === tool.name))).toEqual(expectedTools);
        for (const [name, call] of Object.entries(fixture.captures[mode].calls)) {
          const result = await client.callTool({ name, arguments: call.args }) as ToolResult;
          expect(normalize(result), name).toEqual(normalize(call.result));
        }
      } finally {
        await close();
      }
    },
  );

  it.each(["http", "simulation"] as const)(
    "preserves the captured missing-coarse-scope 401 with mcp-auth 0.1.0 in %s mode",
    async (mode) => {
      const capturedCode = fixture.captures[mode].missingCoarseScope.code;
      expect(receipt.versions["@sentropic/mcp-auth"]).toBe("0.1.0");
      expect(capturedCode).toBe(401);
      await expect(connectHttp(mode, "immo:search")).rejects.toMatchObject({ code: capturedCode });
    },
  );

  it.each(["http", "simulation"] as const)(
    "preserves captured narrow-scope results in %s mode",
    async (mode) => {
      const { client, close } = await connectHttp(mode, "immo:read");
      try {
        const capture = fixture.captures[mode];
        for (const [name, expected] of Object.entries(capture.limitedScope.calls)) {
          const result = await client.callTool({
            name, arguments: capture.calls[name]!.args,
          }) as ToolResult;
          expect(normalize(result), name).toEqual(normalize(expected));
        }
      } finally {
        await close();
      }
    },
  );

  it("matches the complete discovery of the current stdio server factory", async () => {
    const server = await buildImmoServer({
      IMMO_MCP_AUTH_STUB_SUB: "synthetic-user", IMMO_MCP_AUTH_STUB_TENANT: "radar",
      IMMO_MCP_AUTH_STUB_SCOPES: SCOPES,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "factory-baseline-test", version: "0.0.0" });
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      expect((await client.listTools()).tools.filter((tool) => fixture.tools.some((captured) => captured.name === tool.name))).toEqual(expectedTools);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

