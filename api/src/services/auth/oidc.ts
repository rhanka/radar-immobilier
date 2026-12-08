// OIDC relying-party glue against the shared sentropic IdP (auth.sent-tech.ca).
// Implements RP_SESSION_GLUE.md steps 1–4: discovery → authorize URL (code +
// PKCE) → token exchange (client_secret_basic) → id_token verification against
// the IdP JWKS (EdDSA). Step 5 (minting radar's own session) lives in
// session.ts. Every outbound call goes through an injectable `fetch` and an
// injectable JWKS resolver so unit tests run fully offline.

import {
  decodeProtectedHeader,
  errors,
  jwtVerify,
  createRemoteJWKSet,
  type JWTPayload,
  type JWTVerifyGetKey,
} from "jose";
import { createHash, randomBytes } from "node:crypto";
import type { AuthConfig } from "../../config.js";

/** OIDC endpoints we need from discovery (`/.well-known/openid-configuration`). */
export interface OidcDiscovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
}

/** Per-login transient state, stashed in a short-lived cookie until callback. */
export interface AuthFlowState {
  /** CSRF token echoed back as the `state` query param. */
  state: string;
  /** Replay-binding nonce, checked against the id_token `nonce` claim. */
  nonce: string;
  /** PKCE code_verifier; its S256 hash is sent as code_challenge. */
  codeVerifier: string;
}

function base64url(buf: Buffer): string {
  return buf
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** Generate fresh state + nonce + PKCE verifier for one login attempt. */
export function createAuthFlowState(): AuthFlowState {
  return {
    state: base64url(randomBytes(32)),
    nonce: base64url(randomBytes(32)),
    codeVerifier: base64url(randomBytes(32)),
  };
}

/** PKCE S256 challenge for a verifier (RFC 7636). */
export function codeChallengeS256(codeVerifier: string): string {
  return base64url(createHash("sha256").update(codeVerifier).digest());
}

/** Minimal `fetch` shape we depend on (Node 24 global / injectable in tests). */
export type FetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  },
) => Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
  text: () => Promise<string>;
}>;

/**
 * Fetch the IdP discovery document. The issuer is trusted from config; we only
 * sanity-check that the returned issuer matches to avoid endpoint confusion.
 */
export async function fetchDiscovery(
  auth: AuthConfig,
  fetchImpl: FetchLike,
): Promise<OidcDiscovery> {
  const url = `${auth.issuer}/.well-known/openid-configuration`;
  const res = await fetchImpl(url);
  if (!res.ok) {
    throw new Error(`discovery failed: ${res.status}`);
  }
  const doc = (await res.json()) as Partial<OidcDiscovery>;
  if (
    !doc.authorization_endpoint ||
    !doc.token_endpoint ||
    !doc.jwks_uri ||
    !doc.issuer
  ) {
    throw new Error("discovery document missing required endpoints");
  }
  if (doc.issuer.replace(/\/$/, "") !== auth.issuer) {
    throw new Error(
      `discovery issuer mismatch: ${doc.issuer} != ${auth.issuer}`,
    );
  }
  return {
    issuer: auth.issuer,
    authorization_endpoint: doc.authorization_endpoint,
    token_endpoint: doc.token_endpoint,
    jwks_uri: doc.jwks_uri,
  };
}

/**
 * Build the 302 target to the IdP authorize endpoint (code + PKCE).
 *
 * `prompt` (OIDC `prompt` parameter, RFC 6749 / OpenID Connect Core §3.1.2.1):
 * when set to `"login"` the IdP MUST re-authenticate the End-User even if it
 * holds an active SSO session, instead of silently re-issuing an id_token for
 * whoever is currently signed in at the IdP. This is what makes
 * "logout → reconnect" re-display a login screen (not the previous user) and
 * makes an invitation link force a real device authentication (not reuse a
 * residual admin SSO session at the IdP). Without it, deleting radar's own
 * cookie is not enough — the IdP's session would silently re-authorize the
 * last user. Omitted (no `prompt`) for ordinary first logins where SSO reuse
 * is desirable.
 *
 * Type is narrowed to `"login"` only: the sentropic IdP's authorize-handler
 * (packages/auth-hono/src/oauth/authorize-handler.ts) honours `login`/`none`/
 * `consent` but has NO account-chooser, so `select_account` is silently
 * ignored — sending it is a no-op and was the cause of a prior regression.
 */
export function buildAuthorizeUrl(
  auth: AuthConfig,
  discovery: OidcDiscovery,
  flow: AuthFlowState,
  opts: { prompt?: "login" } = {},
): string {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: auth.clientId,
    redirect_uri: auth.redirectUri,
    scope: auth.scopes,
    state: flow.state,
    nonce: flow.nonce,
    code_challenge: codeChallengeS256(flow.codeVerifier),
    code_challenge_method: "S256",
  });
  if (opts.prompt) params.set("prompt", opts.prompt);
  return `${discovery.authorization_endpoint}?${params.toString()}`;
}

/** Raw token response from the IdP token endpoint. */
export interface TokenResponse {
  id_token: string;
  access_token?: string;
  token_type?: string;
  expires_in?: number;
}

/**
 * Exchange an authorization code for tokens. Confidential client:
 * client_secret_basic (HTTP Basic with client_id:client_secret), plus the
 * PKCE code_verifier so the IdP can confirm the challenge.
 */
export async function exchangeCode(
  auth: AuthConfig,
  discovery: OidcDiscovery,
  code: string,
  codeVerifier: string,
  fetchImpl: FetchLike,
): Promise<TokenResponse> {
  const basic = Buffer.from(
    `${encodeURIComponent(auth.clientId)}:${encodeURIComponent(auth.clientSecret)}`,
  ).toString("base64");
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: auth.redirectUri,
    code_verifier: codeVerifier,
  });
  const res = await fetchImpl(discovery.token_endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      authorization: `Basic ${basic}`,
      accept: "application/json",
    },
    body: body.toString(),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`token exchange failed: ${res.status} ${detail}`.trim());
  }
  const json = (await res.json()) as Partial<TokenResponse>;
  if (!json.id_token) {
    throw new Error("token response missing id_token");
  }
  return json as TokenResponse;
}

/** Verified id_token claims we care about (Phase A0: sub/name/email + I1 JIT). */
export interface VerifiedIdToken {
  sub: string;
  name?: string;
  email?: string;
  /** IdP `email_verified` claim; absent means unverified for JIT purposes. */
  emailVerified?: boolean;
  /** Verified token issuer (matches the configured IdP issuer). */
  iss: string;
}

/**
 * Verify the id_token signature against the IdP JWKS and check
 * iss / aud / exp / nonce. The JWKS key-getter is injectable so tests pass a
 * local key set instead of hitting the network; production defaults to
 * `createRemoteJWKSet(jwks_uri)` (which caches and rotates keys).
 */
export async function verifyIdToken(
  idToken: string,
  opts: {
    auth: AuthConfig;
    discovery: OidcDiscovery;
    expectedNonce: string;
    getKey?: JWTVerifyGetKey;
    now?: number;
  },
): Promise<VerifiedIdToken> {
  const getKey =
    opts.getKey ?? createRemoteJWKSet(new URL(opts.discovery.jwks_uri));
  const { payload } = await jwtVerify(idToken, getKey, {
    issuer: opts.auth.issuer,
    audience: opts.auth.clientId,
    // Only set `currentDate` when an explicit clock is injected (tests); the
    // project's exactOptionalPropertyTypes forbids passing an explicit
    // `undefined`, so we omit the key entirely otherwise (jose uses Date.now()).
    ...(opts.now !== undefined ? { currentDate: new Date(opts.now) } : {}),
  });
  const claims = payload as JWTPayload & {
    name?: unknown;
    email?: unknown;
    email_verified?: unknown;
    nonce?: unknown;
  };
  if (claims.nonce !== opts.expectedNonce) {
    throw new Error("id_token nonce mismatch");
  }
  if (typeof claims.sub !== "string" || claims.sub === "") {
    throw new Error("id_token missing sub");
  }
  const out: VerifiedIdToken = {
    sub: claims.sub,
    iss: typeof payload.iss === "string" ? payload.iss : opts.auth.issuer,
  };
  if (typeof claims.name === "string") out.name = claims.name;
  if (typeof claims.email === "string") out.email = claims.email;
  if (claims.email_verified === true) out.emailVerified = true;
  return out;
}

/** Verified USER access-token claims we act on (per-user MCP path). */
export interface VerifiedAccessToken {
  sub: string;
  /**
   * True when the verified payload carries delegation markers (`act`): an
   * exchanged token that reached the plain user-bearer path. The strict
   * receiver refuses it there — delegation is search-route-only.
   */
  delegated: boolean;
  /**
   * Lot I1: email carried by the access token when the IdP includes it.
   * Enables opportunistic JIT reconciliation on the MCP path; absent means
   * the token alone cannot link (a first MCP login then needs a prior app
   * login, which runs the full JIT).
   */
  email?: string;
  /** Lot I1: access-token `email_verified` claim (true only when asserted). */
  emailVerified: boolean;
}

/**
 * Verify a USER access token (bearer) presented on the api against OUR IdP JWKS.
 *
 * Mandatory checks (D4, option A): valid signature (`getKey`, the IdP JWKS),
 * `iss` == our IdP, `exp` not passed (both enforced by `jose.jwtVerify`), `aud`
 * in the bounded allowlist `audiences` (jose matches ANY aud value), and a
 * non-empty `sub`. Unlike `verifyIdToken` there is NO nonce and the audience is
 * the resource allowlist (api origin + `${origin}/mcp`), NOT the client_id.
 *
 * The token is NEVER logged. `getKey` is injectable so tests verify a
 * test-signed JWT against a local key; production passes a cached
 * `createRemoteJWKSet(<jwksUri>)`.
 */
export async function verifyAccessToken(
  accessToken: string,
  opts: {
    issuer: string;
    audiences: string[];
    getKey: JWTVerifyGetKey;
    now?: number;
  },
): Promise<VerifiedAccessToken> {
  const { payload } = await jwtVerify(accessToken, opts.getKey, {
    issuer: opts.issuer,
    audience: opts.audiences,
    ...(opts.now !== undefined ? { currentDate: new Date(opts.now) } : {}),
  });
  if (typeof payload.sub !== "string" || payload.sub === "") {
    throw new Error("access_token missing sub");
  }
  const act = (payload as JWTPayload & Record<string, unknown>)["act"];
  const claims = payload as JWTPayload & Record<string, unknown>;
  const out: VerifiedAccessToken = {
    sub: payload.sub,
    delegated: act !== undefined,
    emailVerified: claims["email_verified"] === true,
  };
  if (typeof claims["email"] === "string") out.email = claims["email"];
  return out;
}

/** Scope values carried by an exchanged search token (`scope` or `scp`). */
function exchangedScopes(payload: JWTPayload): string[] {
  const raw = (payload as JWTPayload & Record<string, unknown>)["scope"] ??
    (payload as JWTPayload & Record<string, unknown>)["scp"];
  if (Array.isArray(raw)) {
    if (!raw.every((v) => typeof v === "string")) return [];
    return raw
      .filter((v): v is string => typeof v === "string")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }
  if (typeof raw === "string") {
    return raw.split(/\s+/).map((s) => s.trim()).filter((s) => s.length > 0);
  }
  return [];
}

/**
 * Verify an EXCHANGED search token on the H4 P5 strict receiver.
 *
 * Stricter than `verifyAccessToken`: the audience must be EXACTLY the API
 * origin (single value — MCP and foreign audiences fail), `act.sub` and the
 * top-level `client_id` must equal the configured workload, the scope must be
 * exactly the route profile's scope (`immo:search` on the search route,
 * `immo:documents:read` on the documents route), the lifetime must be positive and within
 * `maxLifetimeS` (and never outlive the call clock), proof-bound keys (`cnf`)
 * and service-user subjects fail. Error codes use the `strict_*` namespace.
 */
/**
 * Verified exchanged-search identity. `email`/`emailVerified` are surfaced
 * only when the (already signature-, issuer- and audience-verified) token
 * carries them, so the strict path can JIT-reconcile a first-time MCP user;
 * absent email claims keep the historical closed behaviour.
 */
export interface VerifiedExchangedSearch {
  sub: string;
  /** The single delegated scope the token carried, already verified. */
  scope: string;
  email?: string;
  emailVerified: boolean;
}

export async function verifyExchangedSearchToken(
  presented: string,
  opts: {
    issuer: string;
    apiAudience: string;
    workloadSub: string;
    workloadClientId: string;
    requiredScope?: string | undefined;
    maxLifetimeS?: number | undefined;
    getKey: JWTVerifyGetKey;
    now?: number | undefined;
  },
): Promise<VerifiedExchangedSearch> {
  const requiredScope = opts.requiredScope ?? "immo:search";
  const maxLifetimeS = opts.maxLifetimeS ?? 300;
  const nowS = Math.floor((opts.now ?? Date.now()) / 1000);
  let headerTyp: string | undefined;
  try {
    const header = decodeProtectedHeader(presented) as Record<string, unknown>;
    if (typeof header["typ"] === "string") headerTyp = header["typ"];
  } catch {
    throw new Error("strict_invalid_signature");
  }
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(presented, opts.getKey, {
      issuer: opts.issuer,
      audience: opts.apiAudience,
      ...(opts.now !== undefined ? { currentDate: new Date(opts.now) } : {}),
    }));
  } catch (err) {
    if (err instanceof errors.JWTClaimValidationFailed && err.claim === "aud") {
      throw new Error("strict_invalid_audience");
    }
    if (err instanceof errors.JWTClaimValidationFailed && err.claim === "iss") {
      throw new Error("strict_invalid_issuer");
    }
    if (err instanceof errors.JWTExpired) throw new Error("strict_invalid_lifetime");
    throw new Error("strict_invalid_signature");
  }
  const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (audiences.length !== 1 || audiences[0] !== opts.apiAudience) throw new Error("strict_invalid_audience");
  const claims = payload as JWTPayload & Record<string, unknown>;
  if (claims["cnf"] !== undefined) throw new Error("strict_proof_binding_refused");
  const declaredType = typeof claims["token_type"] === "string"
    ? (claims["token_type"] as string).toLowerCase()
    : headerTyp?.toLowerCase();
  if (
    declaredType !== undefined &&
    declaredType !== "bearer" &&
    declaredType !== "at+jwt" &&
    declaredType !== "jwt"
  ) {
    throw new Error("strict_invalid_token_type");
  }
  if (typeof claims.sub !== "string" || claims.sub.trim() === "") {
    throw new Error("strict_invalid_subject");
  }
  if (claims.sub === opts.workloadSub) throw new Error("strict_service_user_refused");
  const actRecord =
    typeof claims["act"] === "object" && claims["act"] !== null && !Array.isArray(claims["act"])
      ? (claims["act"] as Record<string, unknown>)
      : undefined;
  const actSub =
    actRecord !== undefined && typeof actRecord["sub"] === "string"
      ? actRecord["sub"]
      : undefined;
  if (actSub !== opts.workloadSub || Object.keys(actRecord ?? {}).length !== 1) throw new Error("strict_invalid_actor");
  if (typeof claims["client_id"] !== "string" || claims["client_id"] !== opts.workloadClientId) {
    throw new Error("strict_invalid_client");
  }
  const scopes = exchangedScopes(payload);
  if (scopes.length !== 1 || scopes[0] !== requiredScope) {
    throw new Error("strict_scope_refused");
  }
  const exp = typeof claims.exp === "number" ? claims.exp : NaN;
  const iat = typeof claims.iat === "number" ? claims.iat : NaN;
  if (!Number.isFinite(exp) || !Number.isFinite(iat)) {
    throw new Error("strict_invalid_lifetime");
  }
  const lifetime = Math.floor(exp) - Math.floor(iat);
  if (lifetime <= 0 || lifetime > maxLifetimeS) throw new Error("strict_invalid_lifetime");
  if (Math.floor(iat) > nowS || Math.floor(exp) <= nowS) {
    throw new Error("strict_invalid_lifetime");
  }
  const exchangedEmail = typeof claims["email"] === "string" ? claims["email"] : undefined;
  return {
    sub: claims.sub,
    // Verification above proved exactly this scope and no other.
    scope: requiredScope,
    ...(exchangedEmail !== undefined ? { email: exchangedEmail } : {}),
    emailVerified: claims["email_verified"] === true,
  };
}
