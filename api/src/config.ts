import { z } from "zod";

/**
 * Optional string that treats the empty string as absent.
 * K8s ConfigMaps often set a key to "" to "unset" it; Zod's .optional()
 * accepts undefined but rejects "" against .min(1). This helper normalises
 * "" → undefined before the inner schema runs, so `.min(1).optional()` works
 * as intended even when the env var is present but empty.
 */
function optStr(inner: z.ZodString) {
  return z.preprocess((v) => (v === "" ? undefined : v), inner.optional());
}

const envSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  PORT: z.coerce.number().int().positive().default(3000),

  POSTGRES_HOST: z.string().default("postgres"),
  POSTGRES_PORT: z.coerce.number().int().positive().default(5432),
  POSTGRES_USER: z.string().default("radar"),
  POSTGRES_PASSWORD: z.string().default("changeme-dev-only"),
  POSTGRES_DB: z.string().default("radar"),

  S3_ENDPOINT: z.string().url().default("http://minio:9000"),
  S3_REGION: z.string().default("fr-par"),
  S3_BUCKET: z.string().default("radar-immobilier-raw"),
  S3_ACCESS_KEY: z.string().default("minioadmin"),
  S3_SECRET_KEY: z.string().default("minioadmin"),
  /** MinIO needs path-style addressing; deployed OVH S3 uses virtual-host style. */
  S3_FORCE_PATH_STYLE: z
    .enum(["true", "false"])
    .default("true")
    .transform((v) => v === "true"),

  /**
   * Dedicated scraping-document store (OVH S3 `radar-immobilier-docs`
   * in production). Each variable falls back to its S3_* counterpart when absent, so
   * local dev keeps MinIO as the default store without any extra configuration.
   * In production, set these to the OVH bucket credentials (bucket-scoped keys
   * for `radar-immobilier-docs`, region bhs) — NEVER commit real secrets.
   */
  SCRAPE_S3_ENDPOINT: z.string().url().optional(),
  SCRAPE_S3_REGION: z.string().optional(),
  SCRAPE_S3_BUCKET: z.string().optional(),
  SCRAPE_S3_ACCESS_KEY: z.string().optional(),
  SCRAPE_S3_SECRET_KEY: z.string().optional(),
  /** When absent, inherits S3_FORCE_PATH_STYLE. OVH S3 does not need path-style. */
  SCRAPE_S3_FORCE_PATH_STYLE: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === "true")),

  LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
    .default("info"),

  /**
   * Graph object store — OVH bucket that holds graphify `graph/{city}/latest.json`
   * outputs (`radar-immobilier-docs` in prod). Falls back to the SCRAPE_S3_*
   * values when absent; those in turn fall back to S3_* (MinIO locally).
   * In production, point these at the same bucket as SCRAPE_S3_* (both targets
   * the `radar-immobilier-docs` bucket). NEVER commit real secrets.
   */
  GRAPH_S3_ENDPOINT: z.string().url().optional(),
  GRAPH_S3_REGION: z.string().optional(),
  GRAPH_S3_BUCKET: z.string().optional(),
  GRAPH_S3_ACCESS_KEY: z.string().optional(),
  GRAPH_S3_SECRET_KEY: z.string().optional(),
  GRAPH_S3_FORCE_PATH_STYLE: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === "true")),

  /**
   * immo→geo document repoint (zero-copy PV cutover) — see
   * `mapToGeoKey` in the source resolver and `routes/documents.ts`.
   *
   * OFF by default ("0"): `/api/documents/raw` keeps resolving PV PDFs from the
   * immo scrape store → main store, byte-for-byte the current behaviour. Set to
   * "1" ONLY once geo actually holds every `raw/pv-index/cas/<sha>.pdf` object;
   * the api then rewrites each immo PV CAS key to its geo twin and serves the
   * bytes from the geo bucket in strictly READ-ONLY mode (zero-copy: the immo
   * api reads geo, writes nothing there, copies no file). Config-only cutover,
   * reversible by flipping this back to "0".
   */
  GEO_DOCUMENTS_REPOINT: z
    .enum(["0", "1"])
    .default("0")
    .transform((v) => v === "1"),
  GEO_DOCUMENTS_INDEX_PATH: z
    .string()
    .default("work/coverage/geo-pv-cas-sha-slug-index.json"),
  /**
   * Dedicated, read-only geo document store. These values NEVER inherit the
   * immo S3_* / SCRAPE_S3_* config: geo is a distinct bucket reached with its
   * OWN read-only credentials. When GEO_DOCUMENTS_REPOINT=1 every field below is
   * required and `resolveGeoDocumentsS3Config` fails fast if one is missing (it
   * refuses to silently fall back to an immo bucket / write key). NEVER commit a
   * real secret.
   */
  GEO_DOCUMENTS_S3_ENDPOINT: optStr(z.string().url()),
  GEO_DOCUMENTS_S3_REGION: optStr(z.string().min(1)),
  GEO_DOCUMENTS_S3_BUCKET: optStr(z.string().min(1)),
  GEO_DOCUMENTS_S3_ACCESS_KEY: optStr(z.string().min(1)),
  GEO_DOCUMENTS_S3_SECRET_KEY: optStr(z.string().min(1)),
  GEO_DOCUMENTS_S3_FORCE_PATH_STYLE: z
    .preprocess(
      (v) => (v === "" ? undefined : v),
      z.enum(["true", "false"]).optional(),
    )
    .transform((v) => (v === undefined ? undefined : v === "true")),

  /**
   * Shared secret that gates the reconciliation-studio WRITE route
   * (POST /api/ontology/:city/patch). Optional: when unset, the write route is
   * disabled and every patch is refused with 401 (fail-closed — the studio stays
   * read-only). Set per-environment; NEVER commit a real secret.
   */
  RADAR_ONTOLOGY_WRITE_TOKEN: z.string().min(1).optional(),

  /**
   * Master switch for the OPTIONAL @sentropic/llm-mesh semantic (LLM-backed)
   * mention extraction (`services/exploitation/semantic-extract.ts`). OFF by
   * default ("0"): radar runs only its deterministic, anti-invention extraction
   * and never reaches a provider (CI/tests stay offline). Set to "1" — together
   * with at least one provider key below — to augment unstructured docs with
   * semantic mentions. The provider keys themselves are read by the shared mesh
   * (`services/chat/mesh-runtime.ts`), not parsed here, so they live alongside
   * the existing chat keys (ANTHROPIC_API_KEY / OPENAI_API_KEY / MISTRAL_API_KEY
   * / GEMINI_API_KEY|GOOGLE_API_KEY / COHERE_API_KEY). For radar-dev, source
   * `../sentropic/.env.prod` into the api process env (see `.env.example`).
   */
  RADAR_LLM_EXTRACTION: z
    .enum(["0", "1"])
    .default("0")
    .transform((v) => v === "1"),

  // ── Sentropic OIDC relying-party (human auth delegation) ───────────────
  // radar is the OIDC RP to the shared sentropic IdP (auth.sent-tech.ca).
  // The flow is authorization_code + PKCE, the id_token is verified against
  // the IdP JWKS, and the api mints its OWN signed session cookie. See
  // deploy/k8s/80-auth.yaml + README "Auth delegation" and services/auth/.
  //
  // ALL of these are OPTIONAL so local dev / tests stay open by default
  // (fail-open, same posture as RADAR_ONTOLOGY_WRITE_TOKEN). Auth is enabled
  // only when both SESSION_SECRET *and* SENTROPIC_OAUTH_CLIENT_SECRET are set
  // (the two secrets the deployment injects from radar-sentropic-auth).
  //
  // Note: optStr() is used here instead of z.string().min(1).optional() because
  // K8s ConfigMaps may set a key to "" to "disable" it. Zod's .min(1) rejects
  // the empty string even with .optional() (which only allows undefined). The
  // optStr() helper normalises "" → undefined so that an empty ConfigMap key is
  // treated as absent and does not trigger a validation error.
  /** IdP issuer origin, e.g. https://auth.sent-tech.ca. Discovery is at
   * `${issuer}/.well-known/openid-configuration`. */
  SENTROPIC_IDP_ISSUER: optStr(z.string().url()),
  /** Optional explicit JWKS URI of OUR IdP (used to verify user bearer tokens
   * presented on the api, e.g. by the immo-mcp per-user path). Defaults to
   * `${issuer}/.well-known/jwks.json` (the sentropic IdP convention). */
  SENTROPIC_IDP_JWKS_URI: optStr(z.string().url()),
  /** This app's registered oauth_clients id at the IdP. */
  SENTROPIC_OAUTH_CLIENT_ID: optStr(z.string().min(1)),
  /** Confidential client secret (client_secret_basic). Secret. */
  SENTROPIC_OAUTH_CLIENT_SECRET: optStr(z.string().min(1)),
  /** Absolute redirect_uri registered at the IdP, e.g.
   * https://immo.sent-tech.ca/api/v1/auth/oauth/callback. */
  SENTROPIC_OAUTH_REDIRECT_URI: optStr(z.string().url()),
  /** Space-separated scopes; openid is always required. */
  SENTROPIC_OAUTH_SCOPES: z.string().default("openid profile email"),
  /** Public base URL of this app (the Ingress host). Used to scope the
   * session cookie and as the post-login landing default. */
  AUTH_CALLBACK_BASE_URL: optStr(z.string().url()),
  /** Symmetric key the api uses to sign its OWN session cookie (HS256).
   * Secret — distinct from the IdP. */
  SESSION_SECRET: optStr(z.string().min(1)),
  /**
   * Session cookie lifetime in seconds (default 15 days = 1 296 000).
   * Combined with the sliding re-mint in `protect`/`/me` (see
   * services/auth/session.shouldRefreshSession), an active user gets a rolling
   * 15-day window and almost never bounces back to the IdP. The previous 8h
   * default was the main driver of the "re-authorise the app every time"
   * symptom (cf. docs/spec/reports/wp5-plateforme.md §B).
   */
  SESSION_TTL_SECONDS: z.coerce.number().int().positive().default(1_296_000),
  /**
   * Absolute ceiling for the sliding session, in seconds (default 30 days =
   * 2 592 000). The cookie slides (re-mints) only while the ORIGINAL issuance
   * (`iat0` claim) is younger than this; past it, the session is allowed to
   * expire and a real re-login is required. Bounds the lifetime of a stolen
   * cookie even though the user keeps coming back inside the rolling window.
   */
  SESSION_ABSOLUTE_TTL_SECONDS: z
    .coerce
    .number()
    .int()
    .positive()
    .default(2_592_000),
  /**
   * PW identity tier: preprod or prod. Optional for the app, required to
   * open PW. No default and no deduction from NODE_ENV, host, or origin.
   */
  PW_IDENTITY_TIER: z.preprocess((v) => v === "" ? undefined : v, z.enum(["preprod", "prod"]).optional()),

  // Server-only facade activation; deployment qualification must opt in.
  MCP_SIGNAL_SEARCH_ENABLED: z.enum(["0", "1"]).default("0").transform((v) => v === "1"),
  // Server-only facade activation; deployment qualification must opt in.
  MCP_DOCUMENT_LIST_ENABLED: z.enum(["0", "1"]).default("0").transform((v) => v === "1"),

  // ── H4 P5 strict receiver (exchange-first) — non-secret wiring only ─────
  // Arming needs operator intent (STRICT_RECEIVER_ARMED=1) PLUS the A2
  // receipt fields matching the receiver below exactly. Workload sub/client
  // are non-secret references; the confidential credential stays operator-held.
  STRICT_RECEIVER_ARMED: z
    .enum(["0", "1"])
    .default("0")
    .transform((v) => v === "1"),
  STRICT_RECEIVER_WORKLOAD_SUB: optStr(z.string().min(1)),
  STRICT_RECEIVER_WORKLOAD_CLIENT_ID: optStr(z.string().min(1)),
  STRICT_RECEIVER_ENVIRONMENT: optStr(z.string().min(1)),
  STRICT_RECEIVER_RECEIPT_ISSUER: optStr(z.string().url()),
  STRICT_RECEIVER_RECEIPT_API_AUDIENCE: optStr(z.string().min(1)),
  STRICT_RECEIVER_RECEIPT_WORKLOAD_SUB: optStr(z.string().min(1)),
  STRICT_RECEIVER_RECEIPT_WORKLOAD_CLIENT_ID: optStr(z.string().min(1)),
  STRICT_RECEIVER_RECEIPT_ENVIRONMENT: optStr(z.string().min(1)),
  STRICT_RECEIVER_RECEIPT_ROUTE_PROFILE: optStr(z.string().min(1)),
  // Separate qualification for the documents route; absent keeps it closed.
  STRICT_RECEIVER_RECEIPT_DOCUMENTS_ROUTE_PROFILE: optStr(z.string().min(1)),
  STRICT_RECEIVER_RECEIPT_SCHEMA_REVISION: optStr(z.string().min(1)),
  STRICT_RECEIVER_RECEIPT_POLICY_REVISION: optStr(z.string().min(1)),
  STRICT_RECEIVER_API_IMAGE: optStr(z.string().min(1)),
  STRICT_RECEIVER_MCP_IMAGE: optStr(z.string().min(1)),
  STRICT_RECEIVER_RECEIPT_API_IMAGE: optStr(z.string().min(1)),
  STRICT_RECEIVER_RECEIPT_MCP_IMAGE: optStr(z.string().min(1)),

  // ── Ops recipients port v1 (L4, Sentropic port contract) ───────────────
  // `GET /api/v1/ops/recipients?target=...` serves the platform alert
  // service. All three values come from the deployment environment; none
  // is hardcoded in the route. The static opaque bearer is held by
  // Sentropic and mirrored in the immo Secret; absent bearer or target
  // keeps the route closed (503, fail-closed).
  /** This instance's alerting target: `immo-prod` or `immo-preprod`. */
  OPS_TARGET: z.preprocess(
    (v) => (v === "" ? undefined : v),
    z.enum(["immo-prod", "immo-preprod"]).optional(),
  ),
  /** Slug of the reference workspace whose managers are recipients. */
  OPS_REFERENCE_WORKSPACE_SLUG: optStr(z.string().min(1)),
  /** Static opaque bearer (Secret radar-ops-recipients, key OPS_RECIPIENTS_BEARER). */
  OPS_RECIPIENTS_BEARER: optStr(z.string().min(1)),

  // ── Scaleway Transactional Email (TEM) — emails d'invitation ────────────
  // L'egress SMTP est BLOQUÉ au niveau plateforme sur ce cluster (BR-37b), donc
  // le relais smtp.tem.scw.cloud:587 ne délivre jamais. On envoie via l'API HTTP
  // TEM (POST .../transactional-email/v1alpha1/regions/{region}/emails), comme
  // sentropic. Quand SCW_TEM_SECRET_KEY est absent, le mailer log le lien
  // d'invitation sur stdout (mode dégradé — ne bloque pas la démo).
  SCW_TEM_API_BASE_URL: z.string().default("https://api.scaleway.com"),
  SCW_TEM_REGION: z.string().default("fr-par"),
  SCW_TEM_PROJECT_ID: optStr(z.string().min(1)),
  SCW_TEM_FROM_EMAIL: z.string().default("no-reply@sent-tech.ca"),
  SCW_TEM_FROM_NAME: z.string().default("Radar"),
  SCW_TEM_SECRET_KEY: optStr(z.string().min(1)),

  /**
   * I-1A governed geo facade — served-contract pointer (converged r3 P1).
   *
   * These name the READ credential for `exports/immo/geo-served-contract/v1/`
   * in the geo bucket `sentropic-geo`. The credential does NOT exist yet and
   * all five are OPTIONAL: when any is absent the facade reports
   * `missing source` and never fabricates a snapshot. No fallback to another
   * bucket or credential is ever attempted. See
   * `docs/runbooks/geo-governed-facade.md` for the grant procedure (geo
   * tenant operator), rotation, and the negative test.
   */
  GEO_SERVED_CONTRACT_S3_ENDPOINT: optStr(z.string().url()),
  GEO_SERVED_CONTRACT_S3_REGION: optStr(z.string().min(1)),
  GEO_SERVED_CONTRACT_S3_BUCKET: optStr(z.string().min(1)),
  GEO_SERVED_CONTRACT_S3_ACCESS_KEY: optStr(z.string().min(1)),
  GEO_SERVED_CONTRACT_S3_SECRET_KEY: optStr(z.string().min(1)),

  // ── Lot I1 — admission sync prod -> preprod (converged R2 §2.6) ──────
  // Preprod ingestion is fail-closed: the webhook stays 503 unless
  // ADMISSION_SYNC_ENABLED=1 AND at least one prod public key is configured.
  // The prod signing key lives ONLY in prod (k8s Secret, never committed).
  ADMISSION_SYNC_ENABLED: z
    .enum(["0", "1"])
    .default("0")
    .transform((v) => v === "1"),
  // Comma-separated prod Ed25519 public keys, each `kid.base64(jwk-json)`.
  // Two entries during rotation (current + previous); envelope kid selects.
  ADMISSION_PROD_PUBLIC_KEYS: optStr(z.string().min(1)),
  // Comma-separated trusted OIDC issuers for JIT email linking
  // (preprod issuer + prod issuer). Empty = JIT linking disabled.
  ADMISSION_TRUSTED_ISSUERS: optStr(z.string().min(1)),
  // Prod-only Ed25519 private key, `kid.base64(jwk-json)`. Secret.
  ADMISSION_SIGNING_KEY: optStr(z.string().min(1)),
  // Prod-only push target: the preprod ingest webhook URL (https).
  ADMISSION_SYNC_PUSH_URL: optStr(z.string().url()),
});

export type AppConfig = z.infer<typeof envSchema>;

/**
 * Resolved, effective configuration for the scraping-document S3 store.
 * Each field falls back to the corresponding S3_* value when the SCRAPE_S3_*
 * override is absent, so local dev keeps MinIO without any extra setup.
 */
export interface ScrapeS3Config {
  readonly endpoint: string;
  readonly region: string;
  readonly bucket: string;
  readonly accessKey: string;
  readonly secretKey: string;
  readonly forcePathStyle: boolean;
}

/**
 * Derive the effective scraping-store config from a parsed AppConfig.
 * OVH production values (bhs, radar-immobilier-docs) are the intended
 * overrides; MinIO local defaults are inherited when SCRAPE_S3_* are absent.
 */
export function resolveScrapeS3Config(config: AppConfig): ScrapeS3Config {
  return {
    endpoint: config.SCRAPE_S3_ENDPOINT ?? config.S3_ENDPOINT,
    region: config.SCRAPE_S3_REGION ?? config.S3_REGION,
    bucket: config.SCRAPE_S3_BUCKET ?? "radar-immobilier-docs",
    accessKey: config.SCRAPE_S3_ACCESS_KEY ?? config.S3_ACCESS_KEY,
    secretKey: config.SCRAPE_S3_SECRET_KEY ?? config.S3_SECRET_KEY,
    forcePathStyle:
      config.SCRAPE_S3_FORCE_PATH_STYLE ?? config.S3_FORCE_PATH_STYLE,
  };
}

/**
 * Derive the effective graph object store config from a parsed AppConfig.
 * GRAPH_S3_* override SCRAPE_S3_* which override S3_*. In production the
 * graph snapshots (`graph/{city}/latest.json`) live in the same OVH bucket as
 * the scraped documents (`radar-immobilier-docs`), so the GRAPH_S3_*
 * vars can simply be left unset and the SCRAPE_S3_* fallback is correct.
 */
export function resolveGraphS3Config(config: AppConfig): ScrapeS3Config {
  const scrape = resolveScrapeS3Config(config);
  return {
    endpoint: config.GRAPH_S3_ENDPOINT ?? scrape.endpoint,
    region: config.GRAPH_S3_REGION ?? scrape.region,
    bucket: config.GRAPH_S3_BUCKET ?? scrape.bucket,
    accessKey: config.GRAPH_S3_ACCESS_KEY ?? scrape.accessKey,
    secretKey: config.GRAPH_S3_SECRET_KEY ?? scrape.secretKey,
    forcePathStyle:
      config.GRAPH_S3_FORCE_PATH_STYLE ?? scrape.forcePathStyle,
  };
}

/** Effective config for the read-only geo document store (same shape as S3). */
export type GeoDocumentsS3Config = ScrapeS3Config;

/**
 * Resolve the isolated geo-document reader config for the immo→geo repoint.
 *
 * Unlike the graph/scrape resolvers, this one performs NO implicit fallback to
 * the immo S3_* / SCRAPE_S3_* values: geo is a separate bucket reached with its
 * own read-only credentials, and silently borrowing an immo endpoint/bucket or a
 * write key would defeat the zero-copy, read-only contract. Every field is
 * therefore mandatory and a missing one throws — this resolver is only ever
 * called when GEO_DOCUMENTS_REPOINT=1 (see index.ts), so a gap is a real
 * misconfiguration that must fail fast rather than degrade to immo.
 */
export function resolveGeoDocumentsS3Config(
  config: AppConfig,
): GeoDocumentsS3Config {
  const required = (name: string, value: string | undefined): string => {
    if (value !== undefined) return value;
    throw new Error(`${name} is required when GEO_DOCUMENTS_REPOINT=1`);
  };
  // force-path-style is required too: its default differs per backend (MinIO
  // needs true, OVH virtual-hosted `sentropic-geo` needs false), so a silent
  // default would misroute geo reads. All SIX fields fail closed.
  const requiredBool = (name: string, value: boolean | undefined): boolean => {
    if (value !== undefined) return value;
    throw new Error(`${name} is required when GEO_DOCUMENTS_REPOINT=1`);
  };
  return {
    endpoint: required("GEO_DOCUMENTS_S3_ENDPOINT", config.GEO_DOCUMENTS_S3_ENDPOINT),
    region: required("GEO_DOCUMENTS_S3_REGION", config.GEO_DOCUMENTS_S3_REGION),
    bucket: required("GEO_DOCUMENTS_S3_BUCKET", config.GEO_DOCUMENTS_S3_BUCKET),
    accessKey: required("GEO_DOCUMENTS_S3_ACCESS_KEY", config.GEO_DOCUMENTS_S3_ACCESS_KEY),
    secretKey: required("GEO_DOCUMENTS_S3_SECRET_KEY", config.GEO_DOCUMENTS_S3_SECRET_KEY),
    forcePathStyle: requiredBool(
      "GEO_DOCUMENTS_S3_FORCE_PATH_STYLE",
      config.GEO_DOCUMENTS_S3_FORCE_PATH_STYLE,
    ),
  };
}

/**
 * Effective OIDC relying-party configuration, derived from the SENTROPIC_ /
 * SESSION_ env. `enabled` is true only when the deployment injected BOTH the
 * client secret and the session secret (and the non-secret wiring is present),
 * so local dev / tests stay open by default (fail-open). When disabled, the
 * auth routes return 503 and the protect middleware lets every request through.
 */
export interface AuthConfig {
  readonly enabled: boolean;
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly redirectUri: string;
  readonly scopes: string;
  /** Public app origin; the cookie + post-login landing default. */
  readonly appBaseUrl: string;
  readonly sessionSecret: string;
  readonly sessionTtlSeconds: number;
  /** Absolute ceiling (seconds) past which the session stops sliding. */
  readonly sessionAbsoluteTtlSeconds: number;
  /**
   * JWKS URI of OUR IdP, used to verify a USER access token presented as a
   * bearer on the api (per-user MCP path, D4). Defaults to
   * `${issuer}/.well-known/jwks.json`. Empty when auth is disabled.
   */
  readonly jwksUri: string;
  /**
   * Allowlist of `aud` values accepted on a user bearer token: the api origin
   * AND `${origin}/mcp` (the immo-mcp resource). Bounded to our own origin so a
   * token minted for another audience/resource is rejected. Empty when auth is
   * disabled.
   */
  readonly bearerAudiences: string[];
  /**
   * H4 P5 strict receiver wiring. Always attached by `resolveAuthConfig`;
   * `enabled` is true only after exchange-first arming (intent plus an exact
   * A2 receipt match). Hand-built configs without it mean pre-strict.
   */
  readonly strict?: StrictReceiverConfig | undefined;
}

/** Delegated scope the strict receiver accepts on the search route. */
export const STRICT_RECEIVER_REQUIRED_SCOPE = "immo:search";
/** Delegated scope the strict receiver accepts on the documents route. */
export const STRICT_RECEIVER_DOCUMENTS_REQUIRED_SCOPE = "immo:documents:read";
/** Upper bound of an exchanged search-token lifetime, in seconds. */
export const STRICT_RECEIVER_MAX_LIFETIME_S = 300;
export const STRICT_RECEIVER_ROUTE_PROFILE = "mcp-signals-search.get.v1";
export const STRICT_RECEIVER_DOCUMENTS_ROUTE_PROFILE = "mcp-document-list.get.v1";
export const STRICT_RECEIVER_SCHEMA_REVISION = "scoped-signal-search.v1";
export const STRICT_RECEIVER_POLICY_REVISION = "a2base-search-v1";

/**
 * H4 P5 strict receiver wiring (exchange-first activation).
 *
 * `enabled` is true only when the operator armed the receiver AND the recorded
 * A2 receipt matches this receiver exactly (issuer, API audience, workload
 * subject, environment). A code merge alone never enables enforcement.
 * `armingRequested` records operator intent (`STRICT_RECEIVER_ARMED=1`).
 * Requested-but-invalid wiring never falls back to permissive: the resolver
 * throws instead of returning a disabled config.
 */
export interface StrictReceiverConfig {
  readonly enabled: boolean;
  readonly armingRequested: boolean;
  readonly issuer: string;
  readonly apiAudience: string;
  readonly mcpAudience: string;
  readonly workloadSub: string;
  readonly workloadClientId: string;
  readonly requiredScope: string;
  /**
   * True only when an armed receipt also qualifies the documents route
   * explicitly. A signals-only receipt leaves it false (closed by default);
   * hand-built configs without the field are closed too.
   */
  readonly documentsQualified?: boolean;
  readonly maxLifetimeS: number;
  readonly environment: string;
}

/**
 * Resolve the strict receiver wiring from the app config plus the already
 * derived issuer/app origins (no trailing slash, exact match semantics).
 */
export function resolveStrictReceiverConfig(
  config: AppConfig,
  issuerNoSlash: string,
  appBaseUrlNoSlash: string,
): StrictReceiverConfig {
  const workloadSub = config.STRICT_RECEIVER_WORKLOAD_SUB ?? "";
  const workloadClientId = config.STRICT_RECEIVER_WORKLOAD_CLIENT_ID ?? "";
  const environment = config.STRICT_RECEIVER_ENVIRONMENT ?? "";
  const apiAudience = appBaseUrlNoSlash !== "" ? new URL(appBaseUrlNoSlash).origin : "";
  const armingRequested = config.STRICT_RECEIVER_ARMED === true;
  const receiptMatches =
    armingRequested &&
    issuerNoSlash !== "" &&
    appBaseUrlNoSlash !== "" &&
    workloadSub !== "" &&
    workloadClientId !== "" &&
    environment !== "" &&
    config.STRICT_RECEIVER_RECEIPT_ISSUER === issuerNoSlash &&
    config.STRICT_RECEIVER_RECEIPT_API_AUDIENCE === apiAudience &&
    config.STRICT_RECEIVER_RECEIPT_WORKLOAD_SUB === workloadSub &&
    config.STRICT_RECEIVER_RECEIPT_WORKLOAD_CLIENT_ID === workloadClientId &&
    config.STRICT_RECEIVER_RECEIPT_ENVIRONMENT === environment &&
    config.STRICT_RECEIVER_RECEIPT_ROUTE_PROFILE === STRICT_RECEIVER_ROUTE_PROFILE &&
    config.STRICT_RECEIVER_RECEIPT_SCHEMA_REVISION === STRICT_RECEIVER_SCHEMA_REVISION &&
    config.STRICT_RECEIVER_RECEIPT_POLICY_REVISION === STRICT_RECEIVER_POLICY_REVISION &&
    /^sha256:[a-f0-9]{64}$/.test(config.STRICT_RECEIVER_API_IMAGE ?? "") &&
    /^sha256:[a-f0-9]{64}$/.test(config.STRICT_RECEIVER_MCP_IMAGE ?? "") &&
    config.STRICT_RECEIVER_RECEIPT_API_IMAGE === config.STRICT_RECEIVER_API_IMAGE &&
    config.STRICT_RECEIVER_RECEIPT_MCP_IMAGE === config.STRICT_RECEIVER_MCP_IMAGE;
  if (armingRequested && !receiptMatches) {
    throw new Error("strict_receiver_receipt_invalid");
  }
  return {
    enabled: receiptMatches,
    armingRequested,
    issuer: issuerNoSlash,
    apiAudience,
    mcpAudience: apiAudience !== "" ? `${apiAudience}/mcp` : "",
    workloadSub,
    workloadClientId,
    requiredScope: STRICT_RECEIVER_REQUIRED_SCOPE,
    documentsQualified:
      receiptMatches &&
      config.STRICT_RECEIVER_RECEIPT_DOCUMENTS_ROUTE_PROFILE === STRICT_RECEIVER_DOCUMENTS_ROUTE_PROFILE,
    maxLifetimeS: STRICT_RECEIVER_MAX_LIFETIME_S,
    environment,
  };
}

/**
 * Derive the effective auth config from a parsed AppConfig. Returns
 * `{ enabled: false, ... }` (with empty strings) unless every required field
 * is present — that is the single switch the routes/middleware read.
 */
export function resolveAuthConfig(config: AppConfig): AuthConfig {
  const issuer = config.SENTROPIC_IDP_ISSUER ?? "";
  const clientId = config.SENTROPIC_OAUTH_CLIENT_ID ?? "";
  const clientSecret = config.SENTROPIC_OAUTH_CLIENT_SECRET ?? "";
  const redirectUri = config.SENTROPIC_OAUTH_REDIRECT_URI ?? "";
  const appBaseUrl = config.AUTH_CALLBACK_BASE_URL ?? "";
  const sessionSecret = config.SESSION_SECRET ?? "";

  const enabled =
    issuer !== "" &&
    clientId !== "" &&
    clientSecret !== "" &&
    redirectUri !== "" &&
    sessionSecret !== "";
  if (config.STRICT_RECEIVER_ARMED && !enabled) {
    throw new Error("strict_receiver_requires_auth");
  }

  const issuerNoSlash = issuer.replace(/\/$/, "");
  const appBaseUrlNoSlash = appBaseUrl.replace(/\/$/, "");
  const jwksUri =
    config.SENTROPIC_IDP_JWKS_URI ??
    (issuerNoSlash !== "" ? `${issuerNoSlash}/.well-known/jwks.json` : "");
  // Bounded to OUR origin: the api itself and the immo-mcp resource `${origin}/mcp`.
  const bearerAudiences =
    appBaseUrlNoSlash !== "" ? [appBaseUrlNoSlash, `${appBaseUrlNoSlash}/mcp`] : [];

  return {
    enabled,
    issuer: issuerNoSlash,
    clientId,
    clientSecret,
    redirectUri,
    scopes: config.SENTROPIC_OAUTH_SCOPES,
    appBaseUrl: appBaseUrlNoSlash,
    sessionSecret,
    sessionTtlSeconds: config.SESSION_TTL_SECONDS,
    sessionAbsoluteTtlSeconds: config.SESSION_ABSOLUTE_TTL_SECONDS,
    jwksUri,
    bearerAudiences,
    strict: resolveStrictReceiverConfig(config, issuerNoSlash, appBaseUrlNoSlash),
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return envSchema.parse(env);
}

/** Alerting target of one deployed instance (port contract v1). */
export type OpsTarget = "immo-prod" | "immo-preprod";

/**
 * Ops recipients wiring derived from the environment. Fields stay absent
 * when unconfigured so the route fails closed instead of guessing a
 * bearer, a target, or a reference workspace.
 */
export interface OpsConfig {
  readonly expectedTarget?: OpsTarget;
  readonly referenceWorkspaceSlug?: string;
  readonly recipientsBearer?: string;
}

export function resolveOpsConfig(config: AppConfig): OpsConfig {
  return {
    ...(config.OPS_TARGET ? { expectedTarget: config.OPS_TARGET } : {}),
    ...(config.OPS_REFERENCE_WORKSPACE_SLUG
      ? { referenceWorkspaceSlug: config.OPS_REFERENCE_WORKSPACE_SLUG }
      : {}),
    ...(config.OPS_RECIPIENTS_BEARER
      ? { recipientsBearer: config.OPS_RECIPIENTS_BEARER }
      : {}),
  };
}

/**
 * Effective Scaleway TEM mailer configuration, derived from AppConfig.
 * When SCW_TEM_SECRET_KEY is absent, `enabled` is false and the mailer falls
 * back to logging the invitation link on stdout (fail-open for demo/dev).
 * SMTP is intentionally NOT used: egress on :587 is blocked at the platform
 * level (BR-37b), so all mail goes through the TEM HTTP API.
 */
export interface TemConfig {
  readonly enabled: boolean;
  readonly apiBaseUrl: string;
  readonly region: string;
  readonly projectId?: string | undefined;
  readonly fromEmail: string;
  readonly fromName: string;
  readonly secretKey?: string | undefined;
}

export function resolveTemConfig(config: AppConfig): TemConfig {
  const secretKey = config.SCW_TEM_SECRET_KEY ?? "";
  const tem: TemConfig = {
    enabled: secretKey !== "",
    apiBaseUrl: config.SCW_TEM_API_BASE_URL,
    region: config.SCW_TEM_REGION,
    fromEmail: config.SCW_TEM_FROM_EMAIL,
    fromName: config.SCW_TEM_FROM_NAME,
  };
  // exactOptionalPropertyTypes: only include projectId/secretKey when defined.
  return {
    ...tem,
    ...(config.SCW_TEM_PROJECT_ID !== undefined
      ? { projectId: config.SCW_TEM_PROJECT_ID }
      : {}),
    ...(config.SCW_TEM_SECRET_KEY !== undefined
      ? { secretKey: config.SCW_TEM_SECRET_KEY }
      : {}),
  };
}
