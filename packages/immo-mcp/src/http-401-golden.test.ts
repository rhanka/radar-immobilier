import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SESSION_IDLE_TIMEOUT_MS,
  DEFAULT_SESSION_MAX_LIFETIME_MS,
  createImmoHttpApp,
  rsGuardRefusalLog,
  type ImmoHttpConfig,
} from "./server-http.js";

// Group 1a: full 401 golden on 0.1.0 (status, challenge, body) for every /mcp method.
const RESOURCE = "https://immo.test.local/mcp";
const ISSUER = "https://auth.test.local";
const CANONICAL_METADATA_URL = "https://immo.test.local/.well-known/oauth-protected-resource/mcp";
const MISSING_AUTH_BODY = '{"error":{"code":"invalid_token","message":"Authorization header is required."}}';
const MISSING_AUTH_CHALLENGE = 'Bearer error="invalid_token", error_description="Authorization header is required.", ' +
  `resource_metadata="${CANONICAL_METADATA_URL}"`;

const config: ImmoHttpConfig = {
  issuer: ISSUER,
  resource: RESOURCE,
  requiredScopes: ["immo:read"],
  scopesSupported: ["immo:read", "immo:search", "immo:documents:read"],
  port: 0,
  dataMode: "simulation",
  sessionIdleTimeoutMs: DEFAULT_SESSION_IDLE_TIMEOUT_MS,
  sessionMaxLifetimeMs: DEFAULT_SESSION_MAX_LIFETIME_MS,
};

const INIT_BODY = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "t", version: "0" },
  },
});

function createApp() {
  return createImmoHttpApp(config, {
    // Missing-auth must never reach the JWKS lookup.
    keySource: {
      resolveKey: async () => {
        throw new Error("unexpected JWKS lookup on the missing-auth path");
      },
    },
  });
}

async function unauthenticated(method: "POST" | "GET" | "DELETE") {
  const res = await createApp().request("/mcp", {
    method,
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: method === "POST" ? INIT_BODY : undefined,
  });
  return {
    status: res.status,
    challenge: res.headers.get("www-authenticate") ?? "",
    body: await res.text(),
  };
}

describe("401 golden on 0.1.0", () => {
  it.each(["POST", "GET", "DELETE"] as const)(
    "refuses %s /mcp without auth (401 + invalid_token challenge)",
    async (method) => {
      const res = await unauthenticated(method);
      expect(res).toEqual({
        status: 401,
        challenge: MISSING_AUTH_CHALLENGE,
        body: MISSING_AUTH_BODY,
      });
    },
  );

  it("logs status + WWW-Authenticate error on 401 without any bearer material", async () => {
    const sentinel = "sentinel-bearer-8f3a2c";
    const writes: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    try {
      const res = await createApp().request("/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${sentinel}`,
        },
        body: INIT_BODY,
      });
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate") ?? "").toContain('error="invalid_token"');
      const lines = writes.filter((w) => w.includes('"kind":"immo-mcp.rs-guard"'));
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!)).toMatchObject({ status: 401, error: "invalid_token" });
      expect(writes.join("")).not.toContain(sentinel);
      expect(writes.join("")).not.toContain("Bearer");
    } finally {
      spy.mockRestore();
    }
  });

  it("logs 403 insufficient_scope through the same refusal audit (no bearer material)", () => {
    // No 403 is reachable through the RS guard under the pinned
    // @sentropic/mcp-auth 0.2.1 + @sentropic/oauth-verify 0.1.0 (a valid
    // token missing the required scope yields 401 invalid_token there), so
    // the 403 branch of the middleware is covered at the unit that owns it.
    const challenge =
      'Bearer error="insufficient_scope", error_description="Missing required scope: immo:read.", ' +
      `scope="immo:read", resource_metadata="${CANONICAL_METADATA_URL}"`;
    expect(rsGuardRefusalLog(403, challenge)).toBe(
      `${JSON.stringify({ kind: "immo-mcp.rs-guard", status: 403, error: "insufficient_scope" })}\n`,
    );
  });

  it("logs 401 invalid_token and stays silent off the refusal branch", () => {
    expect(rsGuardRefusalLog(401, MISSING_AUTH_CHALLENGE)).toBe(
      `${JSON.stringify({ kind: "immo-mcp.rs-guard", status: 401, error: "invalid_token" })}\n`,
    );
    expect(rsGuardRefusalLog(403, "Bearer")).toBe(
      `${JSON.stringify({ kind: "immo-mcp.rs-guard", status: 403, error: "unknown" })}\n`,
    );
    expect(rsGuardRefusalLog(200, MISSING_AUTH_CHALLENGE)).toBeNull();
    expect(rsGuardRefusalLog(404, MISSING_AUTH_CHALLENGE)).toBeNull();
    expect(rsGuardRefusalLog(503, MISSING_AUTH_CHALLENGE)).toBeNull();
  });

  it("keeps the POST, GET and DELETE 401 responses identical", async () => {
    const [post, get, del] = await Promise.all([
      unauthenticated("POST"),
      unauthenticated("GET"),
      unauthenticated("DELETE"),
    ]);
    expect(get.status).toBe(post.status);
    expect(del.status).toBe(post.status);
    expect(get.challenge).toBe(post.challenge);
    expect(del.challenge).toBe(post.challenge);
    expect(get.body).toBe(post.body);
    expect(del.body).toBe(post.body);
  });
});
