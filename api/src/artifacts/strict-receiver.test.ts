import { describe, expect, it } from "vitest";
import { loadConfig, resolveAuthConfig } from "../config.js";
import { MCP_DOCUMENT_LIST_PATH } from "../routes/mcp-document-list.js";
import {
  assertStrictRecoveryEligible,
  isStrictArmingInvalid,
  isStrictDocumentsRequest,
  isStrictReceiverEnforced,
  isStrictSearchRequest,
  isStrictWiringComplete,
  strictReceiverTestAuth,
  strictReceiverTestConfig,
  strictRequestPath,
  strictRequiredScopeForRequest,
} from "./strict-receiver.js";

describe("isStrictSearchRequest", () => {
  const path = "/api/v1/mcp/facets/signals/search";
  it("accepts only the exact GET and the validated search subset", () => {
    expect(isStrictSearchRequest("GET", path, new URLSearchParams("city=sutton&limit=20&showDiscarded=1"))).toBe(true);
    expect(isStrictSearchRequest("GET", path, new URLSearchParams("city=sutton"), "text/event-stream")).toBe(false);
  });
  it.each([
    ["POST", path, "city=sutton"], ["GET", "/api/graph-signals/sutton", ""],
    ["GET", path + "/", "city=sutton"], ["GET", path + "/extra", "city=sutton"],
    ["GET", "/api/v1/mcp/facets/signals/%73earch", "city=sutton"],
    ["GET", path, "city=sutton&city=sutton"], ["GET", path, "city=sutton&limit=1&limit=2"],
    ["GET", path, "city=sutton&sub=other"], ["GET", path, "city=sutton&dateFrom=2026-01-01"],
    ["GET", path, "city=sutton&showDiscarded=true"], ["GET", path, "city=Sutton"],
    ["GET", path, "city=sutton&workspaceId=default"], ["GET", path, "city=sutton&limit=101"],
    ["GET", path, ""], ["GET", "/api/v1/workspaces/anything/signal-facets/coherent-city", "city=sutton"],
  ])("refuses %s %s?%s", (method, route, query) => {
    expect(isStrictSearchRequest(method, route, new URLSearchParams(query))).toBe(false);
  });
});

describe("isStrictDocumentsRequest", () => {
  const path = "/api/v1/mcp/facets/documents";
  it("accepts only the exact GET and the validated documents subset", () => {
    expect(isStrictDocumentsRequest("GET", path, new URLSearchParams("city=sutton&limit=20"))).toBe(true);
    expect(isStrictDocumentsRequest("GET", path, new URLSearchParams(""), "text/event-stream")).toBe(false);
  });
  it.each([
    ["POST", path, "city=sutton"], ["GET", "/api/v1/mcp/facets/signals/search", "city=sutton"],
    ["GET", path + "/", "city=sutton"], ["GET", path + "/extra", "city=sutton"],
    ["GET", "/api/v1/mcp/facets/%64ocuments", "city=sutton"],
    ["GET", path, "city=sutton&city=sutton"], ["GET", path, "city=sutton&limit=1&limit=2"],
    ["GET", path, "city=sutton&sub=other"], ["GET", path, "city=Sutton"],
    ["GET", path, "city=sutton&workspaceId=default"], ["GET", path, "city=sutton&limit=101"],
    ["GET", path, "cursor=a&cursor=b"], ["GET", "/api/graph-signals/sutton", ""],
  ])("refuses %s %s?%s", (method, route, query) => {
    expect(isStrictDocumentsRequest(method, route, new URLSearchParams(query))).toBe(false);
  });
});

describe("strictRequiredScopeForRequest", () => {
  const qualified = { requiredScope: "immo:search", documentsQualified: true };
  const signalsOnly = { requiredScope: "immo:search" };
  const q = (p: string) => new URLSearchParams(p);
  it("keeps one scope per profile and refuses every other request", () => {
    expect(strictRequiredScopeForRequest(qualified, "GET", "/api/v1/mcp/facets/signals/search", q("city=sutton"))).toBe("immo:search");
    expect(strictRequiredScopeForRequest(qualified, "GET", "/api/v1/mcp/facets/documents", q("city=sutton"))).toBe("immo:documents:read");
    expect(strictRequiredScopeForRequest(qualified, "GET", "/api/graph-signals/by-city", q(""))).toBeNull();
    expect(strictRequiredScopeForRequest(qualified, "POST", "/api/v1/mcp/facets/documents", q("city=sutton"))).toBeNull();
    expect(strictRequiredScopeForRequest(qualified, "GET", "/api/v1/mcp/facets/documents", q("city=sutton"), "text/event-stream")).toBeNull();
  });
  it("returns the configured signals scope verbatim", () => {
    expect(strictRequiredScopeForRequest({ requiredScope: "immo:custom" }, "GET",
      "/api/v1/mcp/facets/signals/search", q("city=sutton"))).toBe("immo:custom");
  });
  it("keeps documents closed without its own qualification", () => {
    expect(strictRequiredScopeForRequest(signalsOnly, "GET", "/api/v1/mcp/facets/documents", q("city=sutton"))).toBeNull();
    expect(strictRequiredScopeForRequest({ ...signalsOnly, documentsQualified: false }, "GET",
      "/api/v1/mcp/facets/documents", q("city=sutton"))).toBeNull();
  });
});

describe("strictRequestPath", () => {
  it("preserves percent sequences verbatim", () => {
    expect(strictRequestPath("https://x.test/api/graph-signals/%64rummondville")).toBe(
      "/api/graph-signals/%64rummondville",
    );
  });

  it("returns null on an unparsable URL", () => {
    expect(strictRequestPath("::not-a-url")).toBeNull();
  });
});

describe("isStrictReceiverEnforced", () => {
  it("requires an armed config (absent or disabled stays pre-strict)", () => {
    expect(isStrictReceiverEnforced(undefined)).toBe(false);
    expect(
      isStrictReceiverEnforced(strictReceiverTestAuth(strictReceiverTestConfig())),
    ).toBe(true);
    expect(
      isStrictReceiverEnforced(
        strictReceiverTestAuth(strictReceiverTestConfig({ enabled: false })),
      ),
    ).toBe(false);
    expect(isStrictReceiverEnforced({ enabled: true } as never)).toBe(false);
  });
});

describe("strict arming helpers", () => {
  it("distinguishes disarmed from requested-but-invalid wiring", () => {
    const armed = strictReceiverTestAuth(strictReceiverTestConfig());
    expect(isStrictArmingInvalid(armed)).toBe(false);
    const disarmed = strictReceiverTestAuth(
      strictReceiverTestConfig({ enabled: false }),
    );
    expect(isStrictArmingInvalid(disarmed)).toBe(false);
    expect(isStrictReceiverEnforced(disarmed)).toBe(false);
    const invalid = strictReceiverTestAuth(
      strictReceiverTestConfig({ enabled: false, armingRequested: true }),
    );
    expect(isStrictArmingInvalid(invalid)).toBe(true);
    expect(isStrictReceiverEnforced(invalid)).toBe(false);
  });

  it("reports wiring completeness for exchanged verification", () => {
    const complete = strictReceiverTestAuth(strictReceiverTestConfig());
    expect(isStrictWiringComplete(complete)).toBe(true);
    const incomplete = strictReceiverTestAuth({
      ...strictReceiverTestConfig(),
      workloadSub: "",
    });
    expect(isStrictWiringComplete(incomplete)).toBe(false);
    expect(isStrictWiringComplete(undefined)).toBe(false);
  });
});

describe("assertStrictRecoveryEligible", () => {
  const eligible = { strictEnforced: true, exchangeCapable: true, preservesData: true };

  it("accepts a strict, exchange-capable, data-preserving target", () => {
    expect(() => assertStrictRecoveryEligible(eligible)).not.toThrow();
  });

  it("refuses permissive, forwarding or data-losing targets", () => {
    for (const target of [
      { ...eligible, strictEnforced: false },
      { ...eligible, exchangeCapable: false },
      { ...eligible, preservesData: false },
    ]) {
      expect(() => assertStrictRecoveryEligible(target)).toThrow("strict_recovery_refused");
    }
  });
});

describe("annotated fixtures", () => {
  it("derives the MCP audience and the bearer allowlist from the API origin", () => {
    const strict = strictReceiverTestConfig({ apiAudience: "https://preprod.example.test" });
    expect(strict.mcpAudience).toBe("https://preprod.example.test/mcp");
    const auth = strictReceiverTestAuth(strict);
    expect(auth.bearerAudiences).toEqual([
      "https://preprod.example.test",
      "https://preprod.example.test/mcp",
    ]);
    expect(auth.strict).toBe(strict);
  });
});

describe("real resolved config: a signals-only receipt does not qualify documents", () => {
  const issuer = "https://idp.example.test";
  const appBase = "https://immo.example.test";
  const BASE = {
    NODE_ENV: "test",
    POSTGRES_HOST: "localhost", POSTGRES_USER: "radar", POSTGRES_PASSWORD: "pw", POSTGRES_DB: "radar",
    S3_ENDPOINT: "http://localhost:9000", S3_ACCESS_KEY: "minio", S3_SECRET_KEY: "minio",
    SENTROPIC_IDP_ISSUER: issuer,
    SENTROPIC_OAUTH_CLIENT_ID: "radar-immobilier",
    SENTROPIC_OAUTH_CLIENT_SECRET: "super-secret",
    SENTROPIC_OAUTH_REDIRECT_URI: `${appBase}/api/v1/auth/oauth/callback`,
    AUTH_CALLBACK_BASE_URL: appBase,
    SESSION_SECRET: "session-signing-key-min-32-chars-x",
    STRICT_RECEIVER_WORKLOAD_SUB: "immo-mcp-workload",
    STRICT_RECEIVER_WORKLOAD_CLIENT_ID: "immo-mcp-workload",
    STRICT_RECEIVER_ENVIRONMENT: "test",
    STRICT_RECEIVER_ARMED: "1",
    STRICT_RECEIVER_RECEIPT_ISSUER: issuer,
    STRICT_RECEIVER_RECEIPT_API_AUDIENCE: appBase,
    STRICT_RECEIVER_RECEIPT_WORKLOAD_SUB: "immo-mcp-workload",
    STRICT_RECEIVER_RECEIPT_WORKLOAD_CLIENT_ID: "immo-mcp-workload",
    STRICT_RECEIVER_RECEIPT_ENVIRONMENT: "test",
    STRICT_RECEIVER_RECEIPT_ROUTE_PROFILE: "mcp-signals-search.get.v1",
    STRICT_RECEIVER_RECEIPT_SCHEMA_REVISION: "scoped-signal-search.v1",
    STRICT_RECEIVER_RECEIPT_POLICY_REVISION: "a2base-search-v1",
    STRICT_RECEIVER_API_IMAGE: `sha256:${"a".repeat(64)}`,
    STRICT_RECEIVER_MCP_IMAGE: `sha256:${"b".repeat(64)}`,
    STRICT_RECEIVER_RECEIPT_API_IMAGE: `sha256:${"a".repeat(64)}`,
    STRICT_RECEIVER_RECEIPT_MCP_IMAGE: `sha256:${"b".repeat(64)}`,
  };
  const docs = new URLSearchParams("city=sutton");
  const signals = new URLSearchParams("city=sutton");

  it("signals-only receipt arms signals but leaves the documents path closed", () => {
    const strict = resolveAuthConfig(loadConfig(BASE)).strict!;
    expect(strict.enabled).toBe(true);
    expect(strict.documentsQualified).toBe(false);
    expect(strictRequiredScopeForRequest(strict, "GET", MCP_DOCUMENT_LIST_PATH, docs)).toBeNull();
    expect(strictRequiredScopeForRequest(strict, "GET", "/api/v1/mcp/facets/signals/search", signals)).toBe("immo:search");
  });
  it("the documents route profile in the receipt is what opens documents", () => {
    const strict = resolveAuthConfig(loadConfig({
      ...BASE, STRICT_RECEIVER_RECEIPT_DOCUMENTS_ROUTE_PROFILE: "mcp-document-list.get.v1",
    })).strict!;
    expect(strict.documentsQualified).toBe(true);
    expect(strictRequiredScopeForRequest(strict, "GET", MCP_DOCUMENT_LIST_PATH, docs)).toBe("immo:documents:read");
    const wrong = resolveAuthConfig(loadConfig({
      ...BASE, STRICT_RECEIVER_RECEIPT_DOCUMENTS_ROUTE_PROFILE: "mcp-signals-search.get.v1",
    })).strict!;
    expect(wrong.documentsQualified).toBe(false);
  });
});
