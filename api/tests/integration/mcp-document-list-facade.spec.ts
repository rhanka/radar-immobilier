import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { MCP_DOCUMENT_LIST_PATH } from "../../src/routes/mcp-document-list.js";
import { describeDb, workspaceFixture, type WorkspaceFixture } from "../../src/services/facets/workspace-archive-fixture.js";
import type { ObjectStore } from "../../src/storage/object-store.js";
import { baseAuth, baseCookie } from "./base-api-fixture.js";

async function seedDocument(f: WorkspaceFixture, city: string, fetchedAt: string) {
  const suffix = randomUUID().replaceAll("-", "").slice(0, 8);
  const [source] = await f.pool.query(
    `INSERT INTO sources (kind, city, url, config) VALUES ($1, $2, $3, $4::jsonb) RETURNING id`,
    ["proces-verbaux", city, `https://example.test/${city}/${suffix}`, {}],
  );
  const [ingestion] = await f.pool.query(
    `INSERT INTO ingestions (source_id, status, stats) VALUES ($1, 'completed', '{}'::jsonb) RETURNING id`,
    [source.rows[0].id],
  );
  const s3Key = `raw/proces-verbaux-${city}/cas/${suffix}${suffix}ab.pdf`;
  const [doc] = await f.pool.query(
    `INSERT INTO documents (ingestion_id, s3_key, content_type, fetched_at, sha256, source_url, extracted)
     VALUES ($1, $2, 'application/pdf', $3::timestamptz, $4, $5, '{"secret":"must-not-leak"}'::jsonb) RETURNING id`,
    [ingestion.rows[0].id, s3Key, fetchedAt, suffix.repeat(8), `https://example.test/pv-${suffix}.pdf`],
  );
  return { id: doc.rows[0].id, s3Key };
}

function documentFixture(f: WorkspaceFixture, enabled = true) {
  const app = createApp({
    checkDb: async () => ({ ok: true }),
    checkObjectStore: async () => ({ ok: true }),
    store: {} as ObjectStore,
    db: f.db,
    auth: baseAuth,
    ...(enabled ? { mcpDocumentList: { enabled: true } } : {}),
  });
  const request = async (url: string, sub = f.contributor.sub, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (!headers.has("authorization")) headers.set("cookie", await baseCookie(sub));
    return app.request(url, { ...init, headers });
  };
  const list = (query = "", sub = f.contributor.sub) =>
    request(`${MCP_DOCUMENT_LIST_PATH}?${query.replace(/^\?/, "")}`, sub);
  return { app, request, list };
}

describeDb("MCP document list facade", () => {
  it("returns 503 when the capability is disabled", async () => {
    const f = await workspaceFixture();
    const { list } = documentFixture(f, false);
    const res = await list("city=synthetic-city");
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "capability_unavailable" });
  });

  it("returns 401 without a session and 400 on a bad query", async () => {
    const f = await workspaceFixture();
    const { app, list } = documentFixture(f);
    const noCookie = await app.request(`${MCP_DOCUMENT_LIST_PATH}?city=synthetic-city`);
    expect(noCookie.status).toBe(401);
    expect(await noCookie.json()).toEqual({ error: "unauthenticated" });
    const bad = await list("city=synthetic-city&limit=0");
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "invalid_document_list" });
    const badCursor = await list("city=synthetic-city&cursor=not-a-cursor");
    expect(badCursor.status).toBe(400);
    expect(await badCursor.json()).toEqual({ error: "invalid_cursor" });
  });

  it("enforces workspace isolation and city filtering without PII columns", async () => {
    const f = await workspaceFixture();
    await seedDocument(f, "synthetic-city", "2026-04-14T10:00:00Z");
    await seedDocument(f, "synthetic-city", "2026-05-12T10:00:00Z");
    await seedDocument(f, "other-city", "2026-06-01T10:00:00Z");
    const { list } = documentFixture(f);

    const res = await list("city=synthetic-city");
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
      sourceUrl: expect.stringMatching(/^https:\/\/example\.test\//),
      mimeType: "application/pdf",
    });
    const raw = JSON.stringify(body);
    expect(raw).not.toMatch(/s3Key|s3_key|sha256|extracted|secret|must-not-leak|catalogue/);

    const outsider = await list(`city=synthetic-city&workspaceId=${f.workspaceId}`, f.outsider.sub);
    expect(outsider.status).toBe(403);
    expect(await outsider.json()).toEqual({ error: "workspace_not_authorized" });
  });

  it("paginates with a keyset cursor and requires no city filter", async () => {
    const f = await workspaceFixture();
    await seedDocument(f, "synthetic-city", "2026-04-01T10:00:00Z");
    await seedDocument(f, "synthetic-city", "2026-04-02T10:00:00Z");
    await seedDocument(f, "synthetic-city", "2026-04-03T10:00:00Z");
    const { list } = documentFixture(f);

    const page1 = await list("city=synthetic-city&limit=2");
    expect(page1.status).toBe(200);
    const body1 = await page1.json();
    expect(body1.documents).toHaveLength(2);
    expect(body1.nextCursor).toEqual(expect.any(String));
    expect(body1.documents[0].publishedAt).toBe("2026-04-03");

    const page2 = await list(`city=synthetic-city&limit=2&cursor=${encodeURIComponent(body1.nextCursor)}`);
    expect(page2.status).toBe(200);
    const body2 = await page2.json();
    expect(body2.documents).toHaveLength(1);
    expect(body2.documents[0].publishedAt).toBe("2026-04-01");
    expect(body2.nextCursor).toBeNull();
    expect(body2.documents[0].id).not.toBe(body1.documents[0].id);

    const all = await list("");
    expect(all.status).toBe(200);
    const allBody = await all.json();
    expect(allBody.citySlug).toBeNull();
    expect(allBody.documents.length).toBeGreaterThanOrEqual(3);
  });
});
