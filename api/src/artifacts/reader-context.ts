/**
 * Reader-context adaptation (ARTEFACTS A6/H5).
 *
 * Adapts a verified H5 grant to the verified API reader context, separately
 * from H4's delegated search token. Effective rights are the intersection of
 * the artifact profile, the reader's current rights and the receiving API's
 * own checks. Fixed Geo/Radar routing: no Radar Bearer token is sent to Geo.
 */
import type { GrantClaims } from "./preview-grant.js";
import {
  fingerprintReaderProfile,
  intersectCapabilities,
  type AuthorityReader,
  type ReaderCapability,
} from "./reader-profile.js";

export interface ApiReaderContext {
  readonly readerSub: string;
  readonly sessionId: string;
  readonly artifactId: string;
  readonly releaseId: string;
  readonly profileName: string;
  readonly policyRevision: string;
  readonly capabilities: readonly ReaderCapability[];
  /**
   * Lot I2: true only when the grant was minted from a consented session.
   * H5 basket operations require it; the document itself never does.
   */
  readonly basketScope: boolean;
  readonly source: "h5-grant";
}

export async function adaptGrantToReader(
  grant: GrantClaims,
  authority: AuthorityReader,
): Promise<ApiReaderContext | null> {
  try {
  const version = await authority.getAuthorizationVersion(grant.artifactId, grant.readerSub, grant.releaseId);
  if (!version) return null;
  const release = await authority.getRelease(grant.artifactId, grant.releaseId);
  if (!release || release.artifactId !== grant.artifactId || release.releaseId !== grant.releaseId) return null;
  const profile = await authority.getProfile(grant.artifactId);
  if (!profile || profile.name !== grant.profileName) return null;
  if (profile.policyRevision !== grant.policyRevision) return null;
  if (fingerprintReaderProfile(profile) !== grant.profileFingerprint) return null;
  const rights = await authority.getRights(grant.readerSub, grant.artifactId);
  if (!rights || !rights.approved || rights.readerSub !== grant.readerSub) return null;
  if (rights.artifactId !== grant.artifactId) return null;
  if (await authority.getAuthorizationVersion(grant.artifactId, grant.readerSub, grant.releaseId) !== version) return null;
  return {
    readerSub: grant.readerSub,
    sessionId: grant.sessionId,
    artifactId: grant.artifactId,
    releaseId: grant.releaseId,
    profileName: profile.name,
    policyRevision: profile.policyRevision,
    capabilities: intersectCapabilities(profile, rights),
    basketScope: grant.basketScope === true,
    source: "h5-grant",
  };
  } catch { return null; }
}

export function canInvoke(
  context: ApiReaderContext,
  capability: ReaderCapability,
  releaseId: string,
): boolean {
  return context.releaseId === releaseId && context.capabilities.includes(capability);
}

/** Fixed upstream routing table: content never supplies a URL. */
const FIXED_ROUTES = {
  geo: "https://geo.example.test",
  radar: "https://api.example.test",
} as const;

export function fixedUpstream(kind: "geo" | "radar"): string {
  return FIXED_ROUTES[kind];
}
