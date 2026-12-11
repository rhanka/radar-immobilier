/**
 * Small, dependency-free helpers of the refresh mesh wiring: the route attempt
 * budget (account-by-account failover needs at least 2) and the per-call log
 * fields that identify the seat without leaking anything about its owner.
 */
import type { AccountServedEvent, AuthDescriptor } from "@sentropic/llm-mesh-refresh";

export const REFRESH_MAXIMUM_ATTEMPTS_ENV = "REFRESH_MAXIMUM_ATTEMPTS";
export const DEFAULT_REFRESH_MAXIMUM_ATTEMPTS = 2;
export const MAX_REFRESH_MAXIMUM_ATTEMPTS = 5;

/** Route attempts per request. Read ONCE at start; unset or blank means the default. */
export function parseRefreshMaximumAttempts(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env[REFRESH_MAXIMUM_ATTEMPTS_ENV]?.trim();
  if (!raw) return DEFAULT_REFRESH_MAXIMUM_ATTEMPTS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > MAX_REFRESH_MAXIMUM_ATTEMPTS) {
    throw new Error(`${REFRESH_MAXIMUM_ATTEMPTS_ENV} must be an integer from 1 to ${MAX_REFRESH_MAXIMUM_ATTEMPTS}`);
  }
  return value;
}

export interface RefreshAccountLogFields {
  readonly providerId: string;
  readonly modelId: string;
  /** Stable, opaque account id of the seat that served the call (never its label or e-mail). */
  readonly accountId?: string;
}

/**
 * Whitelist projection of a mesh lifecycle event. `accountLabel` (an e-mail),
 * tokens and every other descriptor field are dropped by construction.
 */
export function refreshAccountLogFields(
  event: { readonly providerId: string; readonly modelId: string; readonly auth?: Pick<AuthDescriptor, "accountId"> },
): RefreshAccountLogFields {
  const accountId = event.auth?.accountId;
  return { providerId: event.providerId, modelId: event.modelId,
    ...(typeof accountId === "string" && accountId ? { accountId } : {}) };
}

export interface RefreshAccountServedLogFields {
  readonly provider: string;
  readonly model: string;
  /** Stable, opaque id of the seat that served; never a label, an e-mail or a token. */
  readonly accountId: string;
}

/**
 * Whitelist projection of the mesh `account-served` event: the requested route
 * (which the event does not carry) and `accountId`. The event's `type` is
 * dropped, and nothing else is ever read from it.
 */
export function refreshAccountServedLogFields(
  route: { readonly provider: string; readonly model: string },
  event: AccountServedEvent,
): RefreshAccountServedLogFields {
  return { provider: route.provider, model: route.model, accountId: event.accountId };
}
