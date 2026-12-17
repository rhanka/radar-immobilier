// Sentropic OIDC relying-party routes + session-protect middleware.
//
//   GET  /api/v1/auth/login            -> 302 to the IdP authorize endpoint
//   GET  /api/v1/auth/enroll           -> drop any session, 302 to /login (IdP)
//   GET  /api/v1/auth/oauth/callback   -> code->token, verify id_token, set session
//   GET  /api/v1/auth/logout           -> clear session, 302 home
//   GET  /api/v1/auth/me               -> { authenticated, user } (UI session probe)
//
// The flow follows sentropic's RP_SESSION_GLUE.md (authorization_code + PKCE,
// id_token verified against the IdP JWKS, radar mints its OWN HttpOnly cookie).
// All of it is gated by AuthConfig.enabled: when auth is not configured (local
// dev / tests), the routes report 503 and `protect` lets every request pass.

import { Hono, type Context, type MiddlewareHandler } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { eq } from "drizzle-orm";
import { createRemoteJWKSet, type JWTVerifyGetKey } from "jose";
import type { AuthConfig } from "../config.js";
import {
  SESSION_COOKIE_NAME,
  signSession,
  verifySession,
  shouldRefreshSession,
  type SessionClaims,
  type VerifiedSession,
} from "../services/auth/session.js";
import {
  buildAuthorizeUrl,
  createAuthFlowState,
  exchangeCode,
  fetchDiscovery,
  verifyAccessToken,
  verifyExchangedSearchToken,
  verifyIdToken,
  type FetchLike,
  type OidcDiscovery,
} from "../services/auth/oidc.js";
import {
  isStrictArmingInvalid,
  isStrictWiringComplete,
  strictRequestPath,
  strictRequiredScopeForRequest,
} from "../artifacts/strict-receiver.js";
import type { Database } from "../db/client.js";
import { accountUsers, accountInvitations } from "../db/schema.js";
import { readerLoginReturn } from "../artifacts/reader-login-return.js";
import { reconcilePreprodSub } from "../admission/jit.js";

/** Transient cookie holding the per-login flow state until the callback. */
const FLOW_COOKIE_NAME = "radar_oauth_flow";

/** Injectable seams so the routes are unit-testable without real network. */
export interface AuthRouteOptions {
  /** Outbound HTTP. Defaults to the Node global `fetch`. */
  fetchImpl?: FetchLike;
  /** JWKS key getter for id_token verification (defaults to remote JWKS). */
  getKey?: JWTVerifyGetKey;
  /** Override discovery (tests); production fetches it from the issuer. */
  discovery?: OidcDiscovery;
  /** Clock injection for deterministic exp checks. */
  now?: () => number;
  /**
   * Database handle for enrollment (optional seam).
   * When absent, the callback skips enrollment (fail-open — maintains
   * backward compatibility for tests without DB).
   */
  db?: Database;
  /**
   * Lot I1 (R1): trusted OIDC issuers for JIT reconciliation of the preprod
   * sub by verified email at login. When set (and non-empty) with `db`, the
   * callback links a prod-approved user before enrollment. Absent/empty keeps
   * the historical behaviour (JIT disabled).
   */
  admissionTrustedIssuers?: string[];
}

/** Is the request a browser navigation (vs. an XHR/fetch from the SPA)? */
function isBrowserNavigation(accept: string | undefined): boolean {
  return (accept ?? "").includes("text/html");
}

/** Whether the session cookie should carry the `Secure` flag. */
function cookieSecure(auth: AuthConfig): boolean {
  return auth.appBaseUrl.startsWith("https://");
}

/**
 * Identity attributes of the session cookie — the tuple the browser uses to
 * MATCH a `Set-Cookie` against an existing cookie (name + path + domain, with
 * secure/sameSite required to match by strict browsers). Login (set) and logout
 * (delete) MUST share these EXACT attributes, otherwise the deletion `Set-Cookie`
 * targets a different cookie and the browser keeps the live session — the root
 * cause of "reconnect lands on the previous user" + "still logged in after
 * clearing the F12 store" (the F12 store is localStorage, NOT this HttpOnly
 * cookie). No `Domain` is set on purpose: the cookie stays host-only on the app
 * origin (immo.sent-tech.ca), matching the deploy contract.
 */
function sessionCookieAttributes(
  auth: AuthConfig,
): { httpOnly: true; secure: boolean; sameSite: "Lax"; path: "/" } {
  return {
    httpOnly: true,
    secure: cookieSecure(auth),
    sameSite: "Lax",
    path: "/",
  };
}

/**
 * Sign a session token and set it on the response with the canonical cookie
 * attributes. Shared by the login/callback mint AND the sliding re-mint, so the
 * `Set-Cookie` is byte-for-byte identical (the logout DELETE must keep matching
 * it). `nowMs` is epoch milliseconds.
 */
async function signAndSetSessionCookie(
  c: Context,
  auth: AuthConfig,
  claims: SessionClaims,
  nowMs: number,
): Promise<void> {
  const sessionToken = await signSession(claims, {
    sessionSecret: auth.sessionSecret,
    ttlSeconds: auth.sessionTtlSeconds,
    now: nowMs,
  });
  setCookie(c, SESSION_COOKIE_NAME, sessionToken, {
    ...sessionCookieAttributes(auth),
    maxAge: auth.sessionTtlSeconds,
  });
}

/**
 * Sliding session: re-mint the cookie when the verified session has crossed its
 * half-life (and is still within the absolute ceiling). This keeps an active
 * user on a rolling TTL window without ANY round-trip to the IdP — the core fix
 * for the "re-authorise every time" symptom (wp5-plateforme §B). `iat0` is
 * preserved so the ceiling is honoured; all other claims are carried verbatim.
 * No-op when no re-mint is due, so it is safe to call on every protected
 * request / `/me` probe.
 */
async function maybeSlideSession(
  c: Context,
  auth: AuthConfig,
  session: VerifiedSession,
  nowMs: number,
): Promise<void> {
  const due = shouldRefreshSession(session, {
    ttlSeconds: auth.sessionTtlSeconds,
    absoluteMaxSeconds: auth.sessionAbsoluteTtlSeconds,
    now: nowMs,
  });
  if (!due) return;
  const claims: SessionClaims = {
    sub: session.sub,
    ...(session.name !== undefined ? { name: session.name } : {}),
    ...(session.email !== undefined ? { email: session.email } : {}),
    ...(session.emailVerified !== undefined ? { emailVerified: session.emailVerified } : {}),
    ...(session.idpIssuer !== undefined ? { idpIssuer: session.idpIssuer } : {}),
    ...(session.iat0 !== undefined ? { iat0: session.iat0 } : {}),
  };
  await signAndSetSessionCookie(c, auth, claims, nowMs);
}

/**
 * Build the OIDC RP routes. When `auth.enabled` is false the routes are still
 * mounted but answer 503 (so the wiring is greppable and the contract stable).
 */
export function authRoute(
  auth: AuthConfig,
  options: AuthRouteOptions = {},
): Hono {
  const app = new Hono();
  const fetchImpl: FetchLike =
    options.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  const nowFn = options.now ?? (() => Date.now());

  async function discover(): Promise<OidcDiscovery> {
    return options.discovery ?? fetchDiscovery(auth, fetchImpl);
  }

  /**
   * Mint and set the RP session cookie for an authenticated user.
   *
   * Non-approved users keep a session for `/me` to render their account status.
   * Protected routes still require approval. Previously the callback
   * redirected non-approved users to `/pending` (or `/rejected`)
   * WITHOUT setting the session cookie. The SPA then probed `/api/v1/auth/me`,
   * got `authenticated:false` (no cookie), and the auth guard bounced back to
   * `/login` — which the IdP silently re-authorized — producing an infinite
   * ping-pong on mobile. Setting the cookie regardless of status lets `/me`
   * report `authenticated:true` + the real `status`, so the SPA renders the
   * static Pending/Rejected screen instead of looping.
   */
  async function mintSessionCookie(c: Context, claims: SessionClaims): Promise<void> {
    // First mint: no `iat0` passed → signSession anchors it to the current iat.
    await signAndSetSessionCookie(c, auth, claims, nowFn());
  }

  app.get("/api/v1/auth/login", async (c) => {
    if (!auth.enabled) return c.json({ error: "auth_disabled" }, 503);

    let discovery: OidcDiscovery;
    try {
      discovery = await discover();
    } catch (e) {
      return c.json({ error: "idp_unreachable", detail: String(e) }, 502);
    }

    const returnTo = readerLoginReturn(c.req.query("returnTo"), auth.appBaseUrl);
    const flow = { ...createAuthFlowState(), ...(returnTo ? { returnTo } : {}) };
    // Stash the flow state (state/nonce/PKCE verifier) in a short-lived,
    // HttpOnly cookie; it is consumed and cleared at the callback.
    setCookie(c, FLOW_COOKIE_NAME, JSON.stringify(flow), {
      httpOnly: true,
      secure: cookieSecure(auth),
      sameSite: "Lax",
      path: "/",
      maxAge: 600,
    });

    // `prompt=login` forces the IdP to RE-AUTHENTICATE rather than reuse an
    // active SSO session. Only `login` is whitelisted: the sentropic IdP's
    // authorize-handler honours `login`/`none`/`consent` but IGNORES
    // `select_account` (it has no account-chooser screen), and `none` must not
    // be smuggled in to silently bypass the re-auth. So we forward `login` and
    // drop anything else. The invitation sas (`/enroll`) and logout-then-
    // reconnect both arrive here with `?prompt=login`: even after radar's own
    // cookie is gone, without this the IdP would silently re-issue a token for
    // whoever is still signed in there.
    const requestedPrompt = c.req.query("prompt");
    const prompt = requestedPrompt === "login" ? "login" : undefined;

    return c.redirect(
      buildAuthorizeUrl(auth, discovery, flow, prompt ? { prompt } : {}),
      302,
    );
  });

  // Entrée d'un lien d'invitation. SÉCURITÉ : un lien d'invitation ne doit
  // JAMAIS réutiliser une session existante ni en créer une sans passer par
  // l'IdP. Le lien (mailer) pointe ici ; on DÉTRUIT toute session courante puis
  // on renvoie vers `/login` (flux OIDC device sur l'IdP sentropic). Ainsi
  // l'invité s'authentifie réellement (enrôlement device requis), et c'est le
  // callback OIDC — pas le clic sur le lien — qui décide approved/pending via
  // l'invitation. Sans ce sas, cliquer le lien chargeait directement le SPA qui
  // s'appuyait sur le cookie résiduel (p.ex. une session admin), accordant un
  // accès non authentifié (la faille rapportée).
  app.get("/api/v1/auth/enroll", (c) => {
    if (!auth.enabled) return c.json({ error: "auth_disabled" }, 503);
    deleteCookie(c, SESSION_COOKIE_NAME, sessionCookieAttributes(auth));
    // `prompt=login` is REQUIRED here: destroying radar's own cookie is not
    // enough if the IdP still holds an SSO session (e.g. a residual admin).
    // Forcing re-authentication guarantees the invitee proves their identity on
    // the IdP (device challenge) instead of silently riding the last user's
    // IdP session — the reported "invite link → logged in as admin" leak.
    return c.redirect("/api/v1/auth/login?prompt=login", 302);
  });

  app.get("/api/v1/auth/oauth/callback", async (c) => {
    if (!auth.enabled) return c.json({ error: "auth_disabled" }, 503);

    const code = c.req.query("code");
    const state = c.req.query("state");
    const idpError = c.req.query("error");
    if (idpError) {
      return c.json({ error: "idp_error", detail: idpError }, 400);
    }
    if (!code || !state) {
      return c.json({ error: "missing_code_or_state" }, 400);
    }

    const flowRaw = getCookie(c, FLOW_COOKIE_NAME);
    if (!flowRaw) return c.json({ error: "missing_flow_state" }, 400);
    // The flow cookie is single-use regardless of outcome.
    deleteCookie(c, FLOW_COOKIE_NAME, { path: "/" });

    let flow: { state: string; nonce: string; codeVerifier: string; returnTo?: string };
    try {
      flow = JSON.parse(flowRaw);
    } catch {
      return c.json({ error: "bad_flow_state" }, 400);
    }
    if (flow.state !== state) {
      return c.json({ error: "state_mismatch" }, 400);
    }

    let discovery: OidcDiscovery;
    try {
      discovery = await discover();
    } catch (e) {
      return c.json({ error: "idp_unreachable", detail: String(e) }, 502);
    }

    let idToken: string;
    try {
      const tokens = await exchangeCode(
        auth,
        discovery,
        code,
        flow.codeVerifier,
        fetchImpl,
      );
      idToken = tokens.id_token;
    } catch (e) {
      return c.json({ error: "token_exchange_failed", detail: String(e) }, 502);
    }

    let user;
    try {
      user = await verifyIdToken(idToken, {
        auth,
        discovery,
        expectedNonce: flow.nonce,
        ...(options.getKey ? { getKey: options.getKey } : {}),
        now: nowFn(),
      });
    } catch (e) {
      return c.json({ error: "id_token_invalid", detail: String(e) }, 401);
    }

    // Claims carried in the RP session cookie. Built once and reused for the
    // success path and the non-approved paths (limited session for the status
    // screen — see mintSessionCookie's note on the ping-pong bug).
    const sessionClaims = {
      sub: user.sub,
      ...(user.name !== undefined ? { name: user.name } : {}),
      ...(user.email !== undefined ? { email: user.email } : {}),
      // Lot I1: carry the login-time verification so the reader opening flow
      // can JIT-reconcile before getRights without re-contacting the IdP.
      ...(user.emailVerified === true ? { emailVerified: true as const } : {}),
      ...(typeof user.iss === "string" ? { idpIssuer: user.iss } : {}),
    };

    // Enrollment: create or look up the account when DB is available.
    // When db is absent (tests without DB), skip enrollment (fail-open).
    if (options.db) {
      // Lot I1 (R1/b): JIT reconciliation BEFORE enrollment, so a user
      // approved in prod — unknown in preprod, different sub — links (or is
      // created approved) instead of landing pending. JIT never blocks: it
      // only links, and enrollment below decides the landing.
      if (options.admissionTrustedIssuers && options.admissionTrustedIssuers.length > 0) {
        await reconcilePreprodSub(
          options.db,
          {
            sub: user.sub,
            ...(user.email !== undefined ? { email: user.email } : {}),
            emailVerified: user.emailVerified === true,
            issuer: user.iss,
          },
          { trustedIssuers: options.admissionTrustedIssuers, now: nowFn },
        );
      }
      const existing = await options.db
        .select()
        .from(accountUsers)
        .where(eq(accountUsers.sub, user.sub))
        .limit(1);

      if (existing.length === 0) {
        // First login: create account. Auto-approve for the designated admin
        // or for users with a valid (pending, unexpired) invitation matching
        // their email. Only the retained invitation is consumed, by its id.
        const isAdmin = user.email === "admin@sent-tech.ca";

        // Check invitation by email
        let validInvitation: RetainedInvitation | null = null;
        if (!isAdmin && user.email) {
          const invitations = await options.db
            .select()
            .from(accountInvitations)
            .where(eq(accountInvitations.email, user.email));
          validInvitation = pickValidInvitation(
            invitations as RetainedInvitation[],
            nowFn(),
          );

          if (validInvitation) {
            // Mark ONLY the retained invitation as accepted (by id — never
            // by email, which would also consume revoked/expired rows).
            await options.db
              .update(accountInvitations)
              .set({ status: "accepted", acceptedAt: new Date(nowFn()) })
              .where(eq(accountInvitations.id, validInvitation.id));
          }
        }

        const autoApproved = isAdmin || validInvitation !== null;
        await options.db.insert(accountUsers).values({
          sub: user.sub,
          email: user.email ?? null,
          name: user.name ?? null,
          status: autoApproved ? "approved" : "pending",
          isAdmin,
          ...(autoApproved ? { approvedAt: new Date(nowFn()), approvedBy: "invitation" } : {}),
        });
        if (!autoApproved) {
          // Set the session cookie BEFORE redirecting so the SPA's /me probe
          // recognises the user (status:pending) and renders PendingView.
          await mintSessionCookie(c, sessionClaims);
          return c.redirect(`${auth.appBaseUrl}/pending`, 302);
        }
      } else {
        const account = existing[0]!;

        if (account.status !== "approved") {
          // Only `pending`/`invited` accounts can be auto-approved by a valid
          // invitation. A `suspended`/`rejected` account is NEVER reactivated
          // by an invitation: only an explicit admin status change reactivates
          // it. Revoked/expired invitations are ignored, and only the retained
          // invitation is consumed, by its id.
          if (account.status === "pending" || account.status === "invited") {
            let validInvitation: RetainedInvitation | null = null;
            if (user.email) {
              const invitations = await options.db
                .select()
                .from(accountInvitations)
                .where(eq(accountInvitations.email, user.email));
              validInvitation = pickValidInvitation(
                invitations as RetainedInvitation[],
                nowFn(),
              );
            }

            if (validInvitation && user.email) {
              const now = new Date(nowFn());
              await options.db
                .update(accountUsers)
                .set({ status: "approved", approvedAt: now, approvedBy: "invitation" })
                .where(eq(accountUsers.sub, user.sub));
              await options.db
                .update(accountInvitations)
                .set({ status: "accepted", acceptedAt: now })
                .where(eq(accountInvitations.id, validInvitation.id));
              // continue to session minting (approved)
            } else {
              await mintSessionCookie(c, sessionClaims);
              return c.redirect(`${auth.appBaseUrl}/pending`, 302);
            }
          } else {
            // Keep the session only for the status screen; an invitation
            // cannot reactivate this account, even without an email claim.
            await mintSessionCookie(c, sessionClaims);
            return c.redirect(`${auth.appBaseUrl}/rejected`, 302);
          }
        }
      }
    }

    // Approved user (or DB-less fail-open path): set the session and land home.
    await mintSessionCookie(c, sessionClaims);
    const returnTo = readerLoginReturn(flow.returnTo, auth.appBaseUrl);
    return c.redirect(returnTo ? new URL(returnTo, auth.appBaseUrl).href : auth.appBaseUrl || "/", 302);
  });

  app.get("/api/v1/auth/logout", (c) => {
    // Efface le cookie de session avec EXACTEMENT les mêmes attributs que ceux
    // posés par `mintSessionCookie` (httpOnly/secure/sameSite/path). Le
    // navigateur n'applique un `Set-Cookie` de suppression que s'il cible le
    // même cookie (name + path + domain, secure/sameSite alignés sur les
    // navigateurs stricts) ; le moindre écart laisse la session vivante — d'où
    // « reconnect = compte précédent » et « encore logué après vidage du store
    // F12 » (le store F12 = localStorage, PAS ce cookie HttpOnly).
    //
    // NB — PAS de RP-initiated logout (OIDC end-session) : l'IdP sentropic
    // N'EXPOSE PAS d'`end_session_endpoint` (ni annoncé dans la discovery, ni
    // existant dans son code). Son seul logout est `DELETE /api/v1/auth/session`
    // (révoque la session + efface le cookie SSO host-only `session`), une route
    // fetch MÊME-ORIGINE non navigable cross-site : radar (immo.sent-tech.ca) ne
    // peut donc PAS détruire la session SSO de l'IdP (auth.sent-tech.ca). On
    // n'efface QUE le cookie radar. Le réemploi de la session SSO de l'IdP est
    // atténué en aval, à la reconnexion, via `prompt=login` sur l'authorize (cf.
    // /login + auth-store.ts) — la SEULE valeur `prompt` honorée par l'IdP, qui
    // force le ré-affichage du login. LIMITE : sans destruction du cookie SSO,
    // ça ne permet pas encore de CHANGER d'identité (l'IdP n'a pas de sélecteur
    // de comptes) — un vrai switch dépend d'une évolution IdP (cf. rapport auth).
    deleteCookie(c, SESSION_COOKIE_NAME, sessionCookieAttributes(auth));
    if (isBrowserNavigation(c.req.header("accept"))) {
      return c.redirect(auth.appBaseUrl || "/", 302);
    }
    return c.json({ ok: true });
  });

  app.get("/api/v1/auth/me", async (c) => {
    // The session probe MUST never be cached: a cached `/me` would let the
    // browser (HTTP cache / bfcache) or any intermediary replay a stale user
    // identity after a logout/reconnect — the "reconnect lands on the previous
    // user" symptom. `no-store` forbids any storage of the response.
    c.header("Cache-Control", "no-store");
    if (!auth.enabled) {
      // Auth not configured -> open mode. Report so the SPA can adapt.
      return c.json({ authenticated: false, authDisabled: true });
    }
    const token = getCookie(c, SESSION_COOKIE_NAME);
    if (!token) return c.json({ authenticated: false });
    const session = await verifySession(token, {
      sessionSecret: auth.sessionSecret,
      now: nowFn(),
    });
    if (!session) return c.json({ authenticated: false });

    let status: string | undefined;
    let isAdmin: boolean | undefined;
    if (options.db) {
      let rows = await options.db
        .select()
        .from(accountUsers)
        .where(eq(accountUsers.sub, session.sub))
        .limit(1);
      // Lot I1 (R1/b): a session minted before the prod snapshot was
      // ingested carries no usable account yet. Reconcile by verified email
      // before refusing, so an already-logged-in user lands approved after
      // the next sync instead of staying stuck on `/pending`.
      if (
        (rows.length === 0 || rows[0]!.status !== "approved") &&
        session.emailVerified === true &&
        typeof session.email === "string" &&
        session.email.trim() !== "" &&
        typeof session.idpIssuer === "string" &&
        options.admissionTrustedIssuers &&
        options.admissionTrustedIssuers.length > 0
      ) {
        await reconcilePreprodSub(
          options.db,
          { sub: session.sub, email: session.email, emailVerified: true, issuer: session.idpIssuer },
          { trustedIssuers: options.admissionTrustedIssuers, now: nowFn },
        );
        rows = await options.db
          .select()
          .from(accountUsers)
          .where(eq(accountUsers.sub, session.sub))
          .limit(1);
      }
      if (rows.length === 0) {
        return c.json(
          { error: "account_not_approved", status: "unknown" },
          403,
        );
      }
      status = rows[0]!.status;
      isAdmin = status === "approved" && rows[0]!.isAdmin;
    }

    // Keep the identity in a refused response for the SPA's status screen.
    // Only approved accounts extend their session window.
    const refused = status !== undefined && status !== "approved";
    if (!refused) await maybeSlideSession(c, auth, session, nowFn());

    return c.json({
      ...(refused ? { error: "account_not_approved", status } : {}),
      authenticated: true,
      user: {
        sub: session.sub,
        ...(session.name !== undefined ? { name: session.name } : {}),
        ...(session.email !== undefined ? { email: session.email } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(isAdmin !== undefined ? { isAdmin } : {}),
      },
    }, refused ? 403 : 200);
  });

  return app;
}

/**
 * Path prefixes that stay public even when auth is enabled.
 *
 * The two data prefixes serve PUBLIC data by construction and are consumed
 * server-side by the immo-mcp pod (no browser session to present):
 *  - `/api/geo/collections` — OGC passthrough of public zonage/lots layers
 *    (collections qc-zonage-<ville> et qc-lots-<ville> only, anti-SSRF;
 *    « Loi 25 : zonage/lots publics,
 *    aucune PII propriétaire » — see routes/geo-collections.ts). Session-gating
 *    it would 401 the in-cluster immo-mcp raw tools (get_zones_geojson/
 *    get_lots_geojson) which fetch it with a plain server-side fetch.
 *  - `/api/documents/raw` — archived PUBLIC municipal documents (PV) from the
 *    scrape CAS; refs are bounded to `raw/` keys by normalizeRawRef (no meta
 *    sidecars, no traversal — see services/sources/document-resolver.ts).
 *    Public so the URL handed out by immo-mcp `get_pv_pdf` is fetchable by the
 *    MCP client, mirroring the geo-owned S3 archive direction.
 *
 * `/api/graph-signals` is DELIBERATELY NOT public: it stays session-protected
 * so the MCP serves signals under the REAL, per-user identity (D4). The
 * immo-mcp `search_signals` tool forwards the current user's own bearer token
 * (see packages/immo-mcp/src/data-source.ts) rather than a shared machine
 * credential, and `protect` (below) ACCEPTS that user bearer — verified against
 * OUR IdP JWKS, audience-bounded, approved-account — so the call is per-user
 * end-to-end. An unauthenticated caller still gets 401.
 */
const PUBLIC_PREFIXES = [
  // k8s probes must be reachable WITHOUT auth: the (unauthenticated) kubelet
  // probe hits these directly. /livez behind the OIDC guard returned 401 → the
  // startupProbe failed → pod killed in a loop (poc-k8s diag 2026-07-03). Both
  // /health (readiness) and /livez (liveness/startup) stay public.
  "/livez",
  "/health",
  "/api/v1/auth/login",
  "/api/v1/auth/enroll",
  "/api/v1/auth/oauth/callback",
  "/api/v1/auth/logout",
  "/api/v1/auth/me",
  "/api/geo/collections",
  "/api/documents/raw",
  // Lot I1: the prod -> preprod ingest webhook authenticates by Ed25519
  // signature, not by preprod session (prod holds none).
  "/api/v1/admission/ingest",
];

function isPublicPath(path: string): boolean {
  return PUBLIC_PREFIXES.some(
    (p) => path === p || path.startsWith(p + "/"),
  );
}

/** Extract the raw bearer token from an `Authorization: Bearer <jwt>` header. */
function extractBearerToken(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1]!.trim() : undefined;
}

/** A retained invitation: the single row an acceptance may consume. */
export interface RetainedInvitation {
  id: string;
  status: string;
  expiresAt: Date | string | null;
}

/**
 * Pick a valid invitation among rows for one email (`pending` and unexpired).
 * `revoked`/`accepted`/`expired`
 * rows and rows past `expires_at` are ignored. Returns null when none is
 * valid. Pure (testable): `nowMs` is epoch milliseconds.
 */
export function pickValidInvitation<T extends RetainedInvitation>(
  invitations: T[],
  nowMs: number,
): T | null {
  return invitations.find((inv) => {
    if (inv.status !== "pending") return false;
    if (inv.expiresAt === null || inv.expiresAt === undefined) return true;
    const exp = new Date(inv.expiresAt).getTime();
    return Number.isFinite(exp) && exp > nowMs;
  }) ?? null;
}

/** Radar account status for a `sub`, or `null` when no account row exists. */
async function fetchAccountStatus(db: Database, sub: string): Promise<string | null> {
  const rows = await db
    .select({ status: accountUsers.status })
    .from(accountUsers)
    .where(eq(accountUsers.sub, sub))
    .limit(1);
  return rows.length > 0 ? rows[0]!.status : null;
}

/**
 * Session attached after an exchanged presentation is verified. The signals
 * profile keeps the pre-existing shape byte for byte; `scopes` is set only
 * on a profile whose scope differs from the configured signals scope (the
 * documents route reads it as proof of its own delegated scope).
 */
function exchangedSession(
  exchanged: { sub: string; scope: string },
  profileScope: string | null,
  signalsScope: string,
): { sub: string; via: "exchanged"; scopes?: string[] } {
  if (profileScope === null || profileScope === signalsScope) {
    return { sub: exchanged.sub, via: "exchanged" };
  }
  return { sub: exchanged.sub, via: "exchanged", scopes: [exchanged.scope] };
}

/**
 * Session-protect middleware. When `auth.enabled` is false it is a no-op
 * (local dev / tests stay open). When enabled, every non-public route requires
 * an authenticated identity, resolved in this priority:
 *   1. a valid radar session cookie (browsers), OR
 *   2. a per-user IdP bearer token (D4, option A) — the immo-mcp pod forwards
 *      the CURRENT user's OWN access token (`Authorization: Bearer`), verified
 *      against OUR IdP JWKS, audience bounded to our origin + `${origin}/mcp`,
 *      then authorised against the approved-accounts table. This NEVER opens a
 *      route publicly; the token is never logged.
 * Browser navigations without an identity get a 302 to /login; API/XHR get a
 * 401 JSON. The verified identity is exposed on the context as `c.get("session")`.
 */
export function protect(
  auth: AuthConfig,
  options: {
    now?: () => number;
    db?: Database;
    /**
     * Lot I1 (R1): trusted OIDC issuers for opportunistic JIT reconciliation
     * on the per-user path. Absent/empty keeps the historical behaviour.
     */
    admissionTrustedIssuers?: string[];
    /**
     * JWKS key getter used to verify a USER bearer token. Defaults to a cached
     * remote JWKS off `auth.jwksUri`. Injectable so tests verify a test-signed
     * JWT against a local key without hitting the network.
     */
    bearerGetKey?: JWTVerifyGetKey;
  } = {},
): MiddlewareHandler {
  const nowFn = options.now ?? (() => Date.now());
  // Lazily built + cached across requests. Never constructed for a disabled or
  // empty-issuer config (the bearer path is unreachable then).
  let bearerKeyGetter = options.bearerGetKey;
  const resolveBearerKeyGetter = (): JWTVerifyGetKey | null => {
    if (bearerKeyGetter) return bearerKeyGetter;
    if (auth.jwksUri === "") return null;
    bearerKeyGetter = createRemoteJWKSet(new URL(auth.jwksUri));
    return bearerKeyGetter;
  };

  return async (c, next) => {
    if (!auth.enabled) return next();

    const path = c.req.path;
    if (isPublicPath(path)) return next();

    const token = getCookie(c, SESSION_COOKIE_NAME);
    const session = token
      ? await verifySession(token, {
          sessionSecret: auth.sessionSecret,
          now: nowFn(),
        })
      : null;

    if (session) {
      if (options.db) {
        let status = await fetchAccountStatus(options.db, session.sub);
        // Lot I1 (R1/b): same pre-sync session repair as `/me` — a cookie
        // minted before ingestion must not stay 403 after the sync lands.
        if (
          status !== "approved" &&
          session.emailVerified === true &&
          typeof session.email === "string" &&
          session.email.trim() !== "" &&
          typeof session.idpIssuer === "string" &&
          options.admissionTrustedIssuers &&
          options.admissionTrustedIssuers.length > 0
        ) {
          await reconcilePreprodSub(
            options.db,
            { sub: session.sub, email: session.email, emailVerified: true, issuer: session.idpIssuer },
            { trustedIssuers: options.admissionTrustedIssuers, now: nowFn },
          );
          status = await fetchAccountStatus(options.db, session.sub);
        }
        if (status !== "approved") {
          return c.json(
            { error: "account_not_approved", status: status ?? "unknown" },
            403,
          );
        }
      }
      // Sliding re-mint on every approved protected request: a user actively
      // navigating the app keeps their 15-day window rolling without ever
      // returning to the IdP. No-op until the session crosses its half-life.
      await maybeSlideSession(c, auth, session, nowFn());
      c.set("session" as never, session as never);
      return next();
    }

    // No valid radar session cookie — try a per-user IdP bearer (D4, option A).
    const bearer = extractBearerToken(c.req.header("authorization"));
    if (bearer) {
      const getKey = resolveBearerKeyGetter();
      if (!getKey) return c.json({ error: "unauthenticated" }, 401);
      // H4 P5: verify a delegated (exchanged) presentation against the strict
      // receiver before considering the plain user path.
      if (auth.strict) {
        if (isStrictArmingInvalid(auth)) {
          return c.json({ error: "strict_receiver_receipt_invalid" }, 401);
        }
        try {
          const rawPath = strictRequestPath(c.req.url) ?? "";
          const query = new URL(c.req.url).searchParams;
          // Each receiver profile keeps its own scope: the documents path
          // (only when separately qualified) verifies `immo:documents:read`;
          // every other request keeps exactly `auth.strict.requiredScope`
          // and requests outside every profile are refused below.
          const profileScope = strictRequiredScopeForRequest(
            auth.strict, c.req.method, rawPath, query, c.req.header("accept"),
          );
          const exchanged = await verifyExchangedSearchToken(bearer, {
            issuer: auth.strict.issuer,
            apiAudience: auth.strict.apiAudience,
            workloadSub: auth.strict.workloadSub,
            workloadClientId: auth.strict.workloadClientId,
            requiredScope: profileScope ?? auth.strict.requiredScope,
            maxLifetimeS: auth.strict.maxLifetimeS,
            getKey,
            now: nowFn(),
          });
          if (profileScope === null) {
            return c.json({ error: "delegated_scope_refused" }, 403);
          }
          if (!options.db) return c.json({ error: "unauthenticated" }, 401);
          const exchangedStatus = await fetchAccountStatus(options.db, exchanged.sub);
          if (exchangedStatus !== "approved") {
            // Lot I1 (R1/b): first-time MCP users arrive with no preprod row.
            // When the (verified) exchanged token carries a verified email AND
            // the exchange issuer is trusted for JIT, reconcile before
            // refusing — otherwise the MCP path can never link on its own.
            if (
              exchanged.email !== undefined &&
              exchanged.emailVerified &&
              options.admissionTrustedIssuers &&
              options.admissionTrustedIssuers.length > 0 &&
              options.admissionTrustedIssuers.includes(auth.strict.issuer)
            ) {
              await reconcilePreprodSub(
                options.db,
                { sub: exchanged.sub, email: exchanged.email, emailVerified: true, issuer: auth.strict.issuer },
                { trustedIssuers: options.admissionTrustedIssuers, now: nowFn },
              );
              const retryStatus = await fetchAccountStatus(options.db, exchanged.sub);
              if (retryStatus === "approved") {
                c.set("session" as never, exchangedSession(exchanged, profileScope, auth.strict.requiredScope) as never);
                return next();
              }
              return c.json(
                { error: "account_not_approved", status: retryStatus ?? "unknown" },
                403,
              );
            }
            return c.json(
              { error: "account_not_approved", status: exchangedStatus ?? "unknown" },
              403,
            );
          }
          c.set("session" as never, exchangedSession(exchanged, profileScope, auth.strict.requiredScope) as never);
          return next();
        } catch (err) {
          if (err instanceof Error && err.message === "strict_scope_refused") {
            return c.json({ error: "delegated_scope_refused" }, 403);
          }
          // Once armed, every protected bearer must meet the exchanged profile.
          // This also refuses original MCP tokens on admin/facet routes (#865).
          if (auth.strict.enabled) {
            return c.json({ error: "unauthenticated" }, 401);
          }
        }
      }
      let sub: string | null = null;
      let jitEmail: string | undefined;
      let jitEmailVerified = false;
      try {
        // Signature (JWKS) + iss + exp + aud-allowlist + sub are all enforced.
        const claims = await verifyAccessToken(bearer, {
          issuer: auth.issuer,
          audiences: auth.bearerAudiences,
          getKey,
          now: nowFn(),
        });
        // A delegated presentation that reached the plain path is refused except
        // for disarmed wiring without verification references (A2 continuity
        // via the plain account check); complete or armed wiring stays strict.
        const disarmedIncomplete =
          auth.strict !== undefined &&
          auth.strict.enabled !== true &&
          auth.strict.armingRequested !== true &&
          !isStrictWiringComplete(auth);
        if (claims.delegated && !disarmedIncomplete) {
          return c.json({ error: "delegated_scope_refused" }, 403);
        }
        sub = claims.sub;
        jitEmail = claims.email;
        jitEmailVerified = claims.emailVerified;
      } catch {
        sub = null; // invalid / expired / wrong iss / wrong aud → treat as no id
      }
      if (!sub) return c.json({ error: "unauthenticated" }, 401);

      // Lot I1 (R1/b): opportunistic JIT on the per-user path when the token
      // carries a verified email. Without email claims the token alone cannot
      // link (a first login then needs a prior app login); the approved check
      // below decides as before.
      if (
        options.db &&
        jitEmail !== undefined &&
        options.admissionTrustedIssuers &&
        options.admissionTrustedIssuers.length > 0
      ) {
        await reconcilePreprodSub(
          options.db,
          { sub, email: jitEmail, emailVerified: jitEmailVerified, issuer: auth.issuer },
          { trustedIssuers: options.admissionTrustedIssuers, now: nowFn },
        );
      }

      // Per-user authorisation: a bearer may carry ANY IdP user, so require an
      // APPROVED radar account (stricter than the cookie path, where an unknown
      // sub cannot exist because the session was minted for an enrolled user).
      if (!options.db) return c.json({ error: "unauthenticated" }, 401);
      const status = await fetchAccountStatus(options.db, sub);
      if (status !== "approved") {
        return c.json({ error: "account_not_approved", status: status ?? "unknown" }, 403);
      }
      c.set("session" as never, { sub, via: "bearer" } as never);
      return next();
    }

    if (isBrowserNavigation(c.req.header("accept")) && !path.startsWith("/api/v1/signal-facets/")) {
      return c.redirect("/api/v1/auth/login", 302);
    }
    return c.json({ error: "unauthenticated" }, 401);
  };
}

/**
 * Viewer for the graph-signals discard predicate, read from the session set
 * by `protect` (`c.get("session")`): the verified session `sub`, else `null`
 * (open mode — auth disabled — or session-less tests). A missing session
 * while auth is enabled is a wiring error, never an anonymous viewer:
 * callers must reject it instead of serving unfiltered data.
 */
export function resolveGraphSignalsViewer(c: Context): string | null {
  const session = c.get("session" as never) as unknown;
  if (typeof session !== "object" || session === null) return null;
  const sub = (session as Record<string, unknown>).sub;
  return typeof sub === "string" && sub.length > 0 ? sub : null;
}
