import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWK, type JWTVerifyGetKey } from "jose";
import { expect, it } from "vitest";
import {
  strictReceiverTestAuth,
  strictReceiverTestConfig,
} from "../../src/artifacts/strict-receiver.js";
import { cursorKeyringFromParts } from "../../src/artifacts/reader-cursor-keyring.js";
import { protect } from "../../src/routes/auth.js";
import {
  MCP_DOCUMENT_LIST_PATH,
  mcpDocumentListRoute,
} from "../../src/routes/mcp-document-list.js";
import { signSession } from "../../src/services/auth/session.js";
import { describeDb, workspaceFixture, type WorkspaceFixture } from "../../src/services/facets/workspace-archive-fixture.js";
import type { ObjectStore } from "../../src/storage/object-store.js";

async function seedDocument(f: WorkspaceFixture, city: string, fetchedAt: string) {
  const suffix = randomUUID().replaceAll("-", "").slice(0, 8);
  // pg returns a Result object, not an array: read `.rows[0]`, never destructure.
  const source = await f.pool.query(
    `INSERT INTO sources (kind, city, url, config) VALUES ($1, $2, $3, $4::jsonb) RETURNING id`,
    ["proces-verbaux", city, `https://example.test/${city}/${suffix}`, {}],
  );
  const ingestion = await f.pool.query(
    `INSERT INTO ingestions (source_id, status, stats) VALUES ($1, 'completed', '{}'::jsonb) RETURNING id`,
    [source.rows[0].id],
  );
  const s3Key = `raw/proces-verbaux-${city}/cas/${suffix}${suffix}ab.pdf`;
  const doc = await f.pool.query(
    `INSERT INTO documents (ingestion_id, s3_key, content_type, fetched_at, sha256, source_url, extracted)
     VALUES ($1, $2, 'application/pdf', $3::timestamptz, $4, $5, '{"secret":"must-not-leak"}'::jsonb) RETURNING id`,
    [ingestion.rows[0].id, s3Key, fetchedAt, suffix.repeat(8), `https://example.test/pv-${suffix}.pdf`],
  );
  return { id: doc.rows[0].id, s3Key };
}

type Exchanged = { presented: string; getKey: JWTVerifyGetKey };

async function signExchanged(
  auth: ReturnType<typeof strictReceiverTestAuth>,
  sub: string,
  scope: string,
): Promise<Exchanged> {
  const { publicKey, privateKey } = await generateKeyPair("EdDSA", { crv: "Ed25519" });
  const pubJwk: JWK = await exportJWK(publicKey);
  pubJwk.kid = "doc-1";
  pubJwk.alg = "EdDSA";
  const presented = await new SignJWT({
    scope,
    client_id: auth.strict!.workloadClientId,
    act: { sub: auth.strict!.workloadSub },
  })
    .setProtectedHeader({ alg: "EdDSA", kid: "doc-1", typ: "at+jwt" })
    .setIssuer(auth.strict!.issuer)
    .setAudience(auth.strict!.apiAudience)
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
  return { presented, getKey: createLocalJWKSet({ keys: [pubJwk] }) };
}

async function signPlainBearer(
  auth: ReturnType<typeof strictReceiverTestAuth>,
  sub: string,
): Promise<Exchanged> {
  const { publicKey, privateKey } = await generateKeyPair("EdDSA", { crv: "Ed25519" });
  const pubJwk: JWK = await exportJWK(publicKey);
  pubJwk.kid = "doc-1";
  pubJwk.alg = "EdDSA";
  const presented = await new SignJWT({ scope: "immo:search" })
    .setProtectedHeader({ alg: "EdDSA", kid: "doc-1", typ: "at+jwt" })
    .setIssuer(auth.issuer)
    .setAudience(auth.strict!.apiAudience)
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
  return { presented, getKey: createLocalJWKSet({ keys: [pubJwk] }) };
}

function documentFixture(f: WorkspaceFixture, armed: boolean, enabled = true) {
  const auth = strictReceiverTestAuth(
    strictReceiverTestConfig({ enabled: armed }),
  );
  const secured = (bearerGetKey?: JWTVerifyGetKey) => {
    const app = new Hono();
    app.use("*", protect(auth, { db: f.db, ...(bearerGetKey ? { bearerGetKey } : {}) }));
    app.route("/", mcpDocumentListRoute({
      db: f.db,
      store: {} as ObjectStore,
      auth,
      classification: { cursorKeyring: cursorKeyringFromParts(Buffer.alloc(32, 7).toString("base64url"), "doc-k1")! },
      ...(enabled ? { mcpDocumentList: { enabled: true } } : {}),
    }));
    return app;
  };
  const request = async (
    url: string, token: Exchanged, init: RequestInit = {},
  ) => {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token.presented}`);
    return secured(token.getKey).request(url, { ...init, headers });
  };
  const delegated = async (sub: string, scope = "immo:documents:read") =>
    signExchanged(auth, sub, scope);
  const list = (query: string, token: Exchanged) =>
    request(`${MCP_DOCUMENT_LIST_PATH}?${query.replace(/^\?/, "")}`, token);
  const cookie = async (sub: string) =>
    `radar_session=${await signSession({ sub }, { sessionSecret: auth.sessionSecret, ttlSeconds: 3600 })}`;
  return { app: secured(), auth, secured, request, delegated, list, cookie };
}

describeDb("MCP document list facade", () => {
  it("returns 503 when the capability is disabled, after the scope gate", async () => {
    const f = await workspaceFixture();
    const fx = documentFixture(f, true, false);
    const token = await fx.delegated(f.contributor.sub);
    const res = await fx.list("city=synthetic-city", token);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "capability_unavailable" });
  });

  it("returns 401 without a session; a malformed query is refused before scope proof", async () => {
    const f = await workspaceFixture();
    const fx = documentFixture(f, true);
    const token = await fx.delegated(f.contributor.sub);
    const noIdentity = await fx.app.request(`${MCP_DOCUMENT_LIST_PATH}?city=synthetic-city`);
    expect(noIdentity.status).toBe(401);
    const bad = await fx.list("city=synthetic-city&limit=0", token);
    // A malformed query leaves the strict documents profile, so the token is proven against the
    // signals scope and refused: deny-by-default answers 403 before any decoding error.
    expect(bad.status).toBe(403);
    const badCursor = await fx.list("city=synthetic-city&cursor=not-a-cursor", token);
    expect(badCursor.status).toBe(400);
    expect(await badCursor.json()).toEqual({ error: "invalid_cursor" });
  });

  it("refuses a cookie session: the delegated scope is missing", async () => {
    const f = await workspaceFixture();
    await seedDocument(f, "synthetic-city", "2026-04-14T10:00:00Z");
    const fx = documentFixture(f, true);
    const res = await fx.app.request(
      `${MCP_DOCUMENT_LIST_PATH}?city=synthetic-city`,
      { headers: { cookie: await fx.cookie(f.contributor.sub) } },
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "insufficient_scope" });
  });

  it("refuses the signals scope on the documents path (strict receiver armed)", async () => {
    const f = await workspaceFixture();
    const fx = documentFixture(f, true);
    const token = await fx.delegated(f.contributor.sub, "immo:search");
    const res = await fx.list("city=synthetic-city", token);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "delegated_scope_refused" });
  });

  it("refuses a plain bearer: armed 401, disarmed 403 at the scope gate", async () => {
    const f = await workspaceFixture();
    const armed = documentFixture(f, true);
    const armedToken = await signPlainBearer(armed.auth, f.contributor.sub);
    const armedRes = await armed.list("city=synthetic-city", armedToken);
    expect(armedRes.status).toBe(401);

    const disarmed = documentFixture(f, false);
    const disarmedToken = await signPlainBearer(disarmed.auth, f.contributor.sub);
    const disarmedRes = await disarmed.list("city=synthetic-city", disarmedToken);
    expect(disarmedRes.status).toBe(403);
    expect(await disarmedRes.json()).toEqual({ error: "insufficient_scope" });
  });

  it("serves the delegated flow with the documents scope, receiver armed", async () => {
    const f = await workspaceFixture();
    await seedDocument(f, "synthetic-city", "2026-04-14T10:00:00Z");
    await seedDocument(f, "synthetic-city", "2026-05-12T10:00:00Z");
    await seedDocument(f, "other-city", "2026-06-01T10:00:00Z");
    const fx = documentFixture(f, true);
    const token = await fx.delegated(f.contributor.sub);

    const res = await fx.list("city=synthetic-city", token);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.workspaceId).toBe(f.workspaceId);
    expect(body.citySlug).toBe("synthetic-city");
    expect(body.nextCursor).toBeNull();
    expect(body.documents).toHaveLength(2);
    expect(body.documents.every((d: { city: string }) => d.city === "synthetic-city")).toBe(true);
    expect(body.documents[0].publishedAt).toBe("2026-05-12");
    expect(body.documents[0]).toEqual({
      id: body.documents[0].id,
      city: "synthetic-city",
      docType: "proces_verbal",
      title: null,
      publishedAt: "2026-05-12",
      // synthetic-city is absent from the per-city source registry: allowlist => null.
      sourceUrl: null,
      mimeType: "application/pdf",
    });
    const raw = JSON.stringify(body);
    expect(raw).not.toMatch(/s3Key|s3_key|sha256|extracted|secret|must-not-leak|catalogue/);
  });

  it("serves the delegated flow with the documents scope, receiver disarmed", async () => {
    const f = await workspaceFixture();
    await seedDocument(f, "synthetic-city", "2026-04-14T10:00:00Z");
    const fx = documentFixture(f, false);
    const token = await fx.delegated(f.contributor.sub);
    const res = await fx.list("city=synthetic-city", token);
    expect(res.status).toBe(200);
    expect((await res.json()).documents).toHaveLength(1);
  });

  it("shares the all-municipalities catalogue across workspace members", async () => {
    const f = await workspaceFixture();
    await seedDocument(f, "synthetic-city", "2026-04-14T10:00:00Z");
    await seedDocument(f, "other-city", "2026-06-01T10:00:00Z");
    const fx = documentFixture(f, true);
    const token = await fx.delegated(f.contributor.sub);

    // Workspaces are all-municipalities: every city is entitled, and an
    // unfiltered listing spans them by design.
    const res = await fx.list("", token);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.citySlug).toBeNull();
    expect(new Set(body.documents.map((d: { city: string }) => d.city)))
      .toEqual(new Set(["synthetic-city", "other-city"]));

    // An explicit foreign workspace is still refused, city included.
    const outsider = await fx.delegated(f.outsider.sub);
    const cross = await fx.list(
      `city=synthetic-city&workspaceId=${f.workspaceId}`, outsider,
    );
    expect(cross.status).toBe(403);
    expect(await cross.json()).toEqual({ error: "workspace_not_authorized" });
  });

  it("refuses a city outside the workspace entitlement", async () => {
    const f = await workspaceFixture();
    await seedDocument(f, "synthetic-city", "2026-04-14T10:00:00Z");
    await f.pool.query(
      "UPDATE workspaces SET scope='restricted' WHERE id=$1", [f.workspaceId],
    );
    const fx = documentFixture(f, true);
    const token = await fx.delegated(f.contributor.sub);
    const res = await fx.list("city=synthetic-city", token);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "city_outside_workspace" });
    const unfiltered = await fx.list("", token);
    expect(unfiltered.status).toBe(403);
  });

  it("refuses a forged cursor that points outside the entitled set", async () => {
    const f = await workspaceFixture();
    await seedDocument(f, "synthetic-city", "2026-04-14T10:00:00Z");
    const fx = documentFixture(f, true);
    const token = await fx.delegated(f.contributor.sub);
    const forged = Buffer.from(JSON.stringify({
      fetchedAt: "2026-04-14T10:00:00.000Z",
      id: randomUUID(),
    }), "utf8").toString("base64url");
    const res = await fx.list(`city=synthetic-city&cursor=${forged}`, token);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_cursor" });
  });

  it("paginates with a keyset cursor and requires no city filter", async () => {
    const f = await workspaceFixture();
    await seedDocument(f, "synthetic-city", "2026-04-01T10:00:00Z");
    await seedDocument(f, "synthetic-city", "2026-04-02T10:00:00Z");
    await seedDocument(f, "synthetic-city", "2026-04-03T10:00:00Z");
    const fx = documentFixture(f, true);
    const token = await fx.delegated(f.contributor.sub);

    const page1 = await fx.list("city=synthetic-city&limit=2", token);
    expect(page1.status).toBe(200);
    const body1 = await page1.json();
    expect(body1.documents).toHaveLength(2);
    expect(body1.nextCursor).toEqual(expect.any(String));
    expect(body1.documents[0].publishedAt).toBe("2026-04-03");

    const page2 = await fx.list(
      `city=synthetic-city&limit=2&cursor=${encodeURIComponent(body1.nextCursor)}`, token,
    );
    expect(page2.status).toBe(200);
    const body2 = await page2.json();
    expect(body2.documents).toHaveLength(1);
    expect(body2.documents[0].publishedAt).toBe("2026-04-01");
    expect(body2.nextCursor).toBeNull();
    expect(body2.documents[0].id).not.toBe(body1.documents[0].id);
  });

  it("pages across rows that differ only below the millisecond, skipping none", async () => {
    const f = await workspaceFixture();
    const insertedAt = [
      "2026-04-01T10:00:00.123456Z",
      "2026-04-01T10:00:00.123789Z",
      "2026-04-01T10:00:00.123123Z",
    ];
    const seeded = [
      await seedDocument(f, "synthetic-city", insertedAt[0]!),
      await seedDocument(f, "synthetic-city", insertedAt[1]!),
      await seedDocument(f, "synthetic-city", insertedAt[2]!),
    ];
    // (a) PostgreSQL really keeps the distinct microseconds: read fetched_at
    // back as microsecond text (the same shape the cursor carries) and
    // compare it, row by row, with the inserted values. A millisecond-
    // truncating store would collapse all three to .123000.
    const stored = await f.pool.query<{ id: string; fetched_at_us: string }>(
      `SELECT id::text AS id,
              to_char(fetched_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS fetched_at_us
       FROM documents WHERE id = ANY($1::uuid[])`,
      [seeded.map((d) => d.id)],
    );
    const storedById = new Map(stored.rows.map((r) => [r.id, r.fetched_at_us]));
    expect(storedById.size).toBe(3);
    expect(seeded.map((d) => storedById.get(d.id))).toEqual(insertedAt);
    expect(new Set(storedById.values()).size).toBe(3);
    for (const text of storedById.values()) {
      expect(text).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    }
    // Distinct below the millisecond, not only in the string form.
    expect(new Set([...storedById.values()].map((t) => t.slice(20, 26))).size).toBe(3);
    const fx = documentFixture(f, true);
    const token = await fx.delegated(f.contributor.sub);
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 5; i++) {
      const res: Response = await fx.list(
        `city=synthetic-city&limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, token);
      expect(res.status).toBe(200);
      const body = await res.json();
      seen.push(...body.documents.map((d: { id: string }) => d.id));
      cursor = body.nextCursor;
      if (!cursor) break;
    }
    expect(new Set(seen)).toEqual(new Set(seeded.map((d) => d.id)));
    expect(seen).toHaveLength(3);
    // (b) The concatenated pages follow the route's documented ordering
    // strictly (fetched_at DESC, then id DESC — see listMcpDocuments),
    // with no duplicate and no gap: the sequence equals the seeded rows
    // sorted by that ordering, and each consecutive pair strictly
    // decreases on the (fetched_at_us, id) tuple read back from PostgreSQL.
    const byRouteOrder = [...seeded].sort((a, b) => {
      const fa = storedById.get(a.id)!;
      const fb = storedById.get(b.id)!;
      if (fa !== fb) return fa < fb ? 1 : -1;
      if (a.id === b.id) return 0;
      return a.id < b.id ? 1 : -1;
    });
    expect(seen).toEqual(byRouteOrder.map((d) => d.id));
    expect(new Set(seen).size).toBe(seen.length);
    expect(cursor).toBeNull();
    for (let i = 1; i < seen.length; i++) {
      const prev = seen[i - 1]!;
      const curr = seen[i]!;
      const fp = storedById.get(prev)!;
      const fc = storedById.get(curr)!;
      expect(fp > fc || (fp === fc && prev > curr)).toBe(true);
    }
  });

  it("refuses the next page after membership revocation", async () => {
    const f = await workspaceFixture();
    await seedDocument(f, "synthetic-city", "2026-04-01T10:00:00Z");
    await seedDocument(f, "synthetic-city", "2026-04-02T10:00:00Z");
    await seedDocument(f, "synthetic-city", "2026-04-03T10:00:00Z");
    const fx = documentFixture(f, true);
    const token = await fx.delegated(f.contributor.sub);

    const page1 = await fx.list("city=synthetic-city&limit=2", token);
    expect(page1.status).toBe(200);
    const body1 = await page1.json();
    expect(body1.nextCursor).toEqual(expect.any(String));

    await f.pool.query(
      "UPDATE workspace_memberships SET status='revoked', revoked_at=now() WHERE workspace_id=$1 AND account_id=(SELECT id FROM account_users WHERE sub=$2)",
      [f.workspaceId, f.contributor.sub],
    );
    const page2 = await fx.list(
      `city=synthetic-city&limit=2&cursor=${encodeURIComponent(body1.nextCursor)}`, token,
    );
    expect(page2.status).toBe(403);
  });
});
