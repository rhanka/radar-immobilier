/**
 * Single predicate for the MCP signal-search capability.
 *
 * The scoped facade answers 503 `capability_unavailable` exactly when this is
 * false, and /health reports the same boolean. The prod CD reads it there,
 * without any credential, to prove after a rollout that the served API matches
 * the operator-owned activation flag (incident 2026-11-18: the flag never
 * reached the prod pod and nothing reported it).
 */
export interface McpSignalSearchCapabilityDeps {
  db?: unknown;
  mcpSignalSearch?: { enabled: boolean };
}

export function mcpSignalSearchAvailable(deps: McpSignalSearchCapabilityDeps): boolean {
  return Boolean(deps.mcpSignalSearch?.enabled && deps.db);
}
