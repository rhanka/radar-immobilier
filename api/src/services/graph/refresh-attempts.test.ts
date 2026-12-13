import { describe, expect, it } from "vitest";
import { parseRefreshMaximumAttempts, refreshAccountLogFields,
  refreshAccountServedLogFields } from "./refresh-attempts.js";

describe("parseRefreshMaximumAttempts", () => {
  it("should default to 2 when unset or blank", () => {
    expect(parseRefreshMaximumAttempts({})).toBe(2);
    expect(parseRefreshMaximumAttempts({ REFRESH_MAXIMUM_ATTEMPTS: "  " })).toBe(2);
  });
  it.each(["1", "2", "5"])("should accept %s", (value) => {
    expect(parseRefreshMaximumAttempts({ REFRESH_MAXIMUM_ATTEMPTS: value })).toBe(Number(value));
  });
  it.each(["0", "6", "-1", "1.5", "abc", "NaN"])("should reject %s", (value) => {
    expect(() => parseRefreshMaximumAttempts({ REFRESH_MAXIMUM_ATTEMPTS: value }))
      .toThrow("REFRESH_MAXIMUM_ATTEMPTS must be an integer from 1 to 5");
  });
});

describe("refreshAccountLogFields", () => {
  it("should expose the account id and never the label, e-mail or token", () => {
    const fields = refreshAccountLogFields({ providerId: "muse", modelId: "m",
      auth: { sourceType: "account-transport", accountId: "acct-1", accountLabel: "someone@example.org",
        label: "someone@example.org", redactedFingerprint: "fp", metadata: { token: "secret" } } as never });
    expect(fields).toEqual({ providerId: "muse", modelId: "m", accountId: "acct-1" });
    expect(JSON.stringify(fields)).not.toMatch(/@|secret|fp/);
  });
  it("should keep the onRequest log shape to provider, model and account id", () => {
    const fields = refreshAccountLogFields({ providerId: "openai", modelId: "gpt-6.2-astra",
      auth: { accountId: "acct-1", accountLabel: "someone@example.org", label: "someone@example.org" } as never,
      request: { prompt: "secret" } } as never);
    expect(Object.keys(fields)).toEqual(["providerId", "modelId", "accountId"]);
    expect(JSON.stringify(fields)).not.toMatch(/@|secret|label/i);
  });
  it("should omit accountId when the descriptor carries none", () => {
    expect(refreshAccountLogFields({ providerId: "muse", modelId: "m" })).toEqual({ providerId: "muse", modelId: "m" });
    expect(refreshAccountLogFields({ providerId: "muse", modelId: "m", auth: { accountId: null } }))
      .toEqual({ providerId: "muse", modelId: "m" });
  });
});

describe("refreshAccountServedLogFields", () => {
  it("should log the route and the opaque account id only", () => {
    const fields = refreshAccountServedLogFields({ provider: "cloud-code", model: "gemini-3.8-flash" },
      { type: "account-served", accountId: "acct-secondary", accountLabel: "someone@example.org",
        accessToken: "secret-token", metadata: { email: "someone@example.org" } } as never);
    expect(fields).toEqual({ provider: "cloud-code", model: "gemini-3.8-flash", accountId: "acct-secondary" });
    expect(Object.keys(fields)).toEqual(["provider", "model", "accountId"]);
    expect(JSON.stringify(fields)).not.toMatch(/@|secret|token/);
  });
});
