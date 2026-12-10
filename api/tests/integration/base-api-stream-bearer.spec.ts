import { describe, expect, it } from "vitest";
// Keep this import FIRST: the fixture registers the `services/auth/oidc.ts`
// mock. Any module loaded before it that reaches `routes/auth.ts` (for
// instance through `projection-invalidation`) pins the real oidc module in the
// module cache, the mock never applies, and `protect` answers a valid bearer
// with 401 `unauthenticated` instead of the typed 403. The first test below is
// the guard for that ordering.
import { verifiedBearer } from "./base-api-http-fixture.js";
import { createApp } from "../../src/app.js";
import type { Database } from "../../src/db/client.js";
import type { ObjectStore } from "../../src/storage/object-store.js";
import { EMPTY_DISCARDED_SIGNALS } from "../../src/services/graph/discarded-signals.js";
import { baseAuth } from "./base-api-fixture.js";

/**
 * Minimal account-status seam for `protect`: the composed app only asks the
 * database whether the bearer's sub is an approved account. The stream guards
 * under test never touch another table, so a single-row stub keeps this suite
 * database-free (`base-api-middleware.spec.ts` stubs `db` the same way).
 */
const approvedAccounts = {
  select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ status: "approved" }] }) }) }),
} as unknown as Database;

const STREAM = "/api/v1/workspaces/6b1c1e0a-1f2b-4c3d-8e4f-000000000001"
  + "/signal-facets/projection-events?citySlug=synthetic-city&mode=signal";

function composed() {
  return createApp({
    checkDb: async () => ({ ok: true }),
    checkObjectStore: async () => ({ ok: true }),
    store: {} as ObjectStore, db: approvedAccounts, discarded: EMPTY_DISCARDED_SIGNALS, auth: baseAuth,
  });
}

describe("base-api composed stream bearer refusal", () => {
  it("answers a verified bearer without a browser session with 403 browser_session_required", async () => {
    const response = await composed().request(STREAM, { headers: verifiedBearer("synthetic-reader") });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "browser_session_required" });
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });

  it("keeps the anonymous refusal distinguishable from the bearer refusal", async () => {
    const response = await composed().request(STREAM);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthenticated" });
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });
});
