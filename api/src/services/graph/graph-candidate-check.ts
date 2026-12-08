/**
 * graph-candidate-check — read-only pre-flight predictor for a grounded graph
 * candidate BEFORE it is projected into Postgres.
 *
 * The §7 grounding pipeline publishes `graph/<city>/latest.json` (a candidate)
 * to MinIO, then `project-graph-from-s3` calls `upsertGraphAtomic`, which aborts
 * the whole city (0 data loss) if the candidate would REGRESS the city graph.
 * Two gates can abort:
 *   1. business-property regression — an existing key under `props.properties`
 *      (reglement_number, effet_densifiant, etape, instrument, …) disappears or
 *      degrades on a node (upsertGraphAtomic step 4);
 *   2. completeness regression — fewer "complete" Signal/DesignationEvent nodes
 *      (citation + rawRef) after than before (upsertGraphAtomic step 5).
 *
 * For a 98-city cohort, discovering an abort only when the projection runs is
 * expensive. `predictProjectionAbort` replays BOTH gates read-only against the
 * current PG snapshot, so an operator can validate every candidate before the
 * cohort writes anything. It is drift-proof by construction: it calls the SAME
 * exported guard functions upsertGraphAtomic uses — it does not reimplement them.
 *
 * REPLACE semantics make gate 2 computable without a write: the post-projection
 * city node set == the candidate node set, so `completeAfter` is counted directly
 * over the candidate.
 */
import {
  countCompleteSignals,
  evaluateProjectionGuards,
  findMissingBusinessProperties,
  findMissingSourceRefs,
  prepareCityProjection,
  type BusinessPropertyRegression,
  type SourceRefRegression,
} from "./graph-store.js";

/** A single current-PG node snapshot row for the city under test. */
export interface CandidatePreflightSnapshotRow {
  id: string;
  type: string;
  props: Record<string, unknown>;
}

export interface CandidatePreflightResult {
  citySlug: string;
  /** true if `upsertGraphAtomic` would abort this city (either gate fires). */
  wouldAbort: boolean;
  /** Gate 1 findings: nodes whose business-properties would disappear/degrade. */
  propertyRegressions: BusinessPropertyRegression[];
  /** Gate 3 findings: nodes whose source docSha (provenance) would disappear. */
  sourceRefRegressions: SourceRefRegression[];
  /** Gate 2: complete signals in the current PG snapshot. */
  completeBefore: number;
  /** Gate 2: complete signals the candidate would leave (REPLACE → == candidate). */
  completeAfter: number;
  /** Gate 2 verdict: completeAfter < completeBefore. */
  completenessRegression: boolean;
  /** Number of (merged) nodes in the candidate. */
  candidateNodeCount: number;
  /** Human-readable abort reasons (empty when wouldAbort is false). */
  reasons: string[];
}

/**
 * Predict whether `upsertGraphAtomic(db, citySlug, graphJson, intendedRemovals)`
 * would abort — read-only, no DB write. Mirrors the guard's two gates exactly by
 * reusing its exported functions.
 *
 * Throws (like upsertGraphAtomic) if the candidate fails `graphifyGraphSchema`:
 * a structurally invalid candidate would fail projection with an ERROR, not an
 * abort — the caller distinguishes the two.
 *
 * @param citySlug        City scope (injected on candidate nodes, as the projection does).
 * @param beforeRows      Current PG node snapshot for this city ({id, type, props}).
 * @param graphJson       The candidate (parsed graph/<city>/latest.json).
 * @param intendedRemovals Node ids removed ON PURPOSE (out of the guard baseline), as upsertGraphAtomic.
 */
export function predictProjectionAbort(
  citySlug: string,
  beforeRows: readonly CandidatePreflightSnapshotRow[],
  graphJson: unknown,
  intendedRemovals: ReadonlySet<string> = new Set(),
): CandidatePreflightResult {
  // SHARED projection shape: schema parse, node/edge row builders, duplicate
  // collapse AND the severed-source materialization (a Signal/DesignationEvent
  // whose source was severed by the projection gets its conforming ref rebuilt
  // from its edge evidence) — exactly the rows the real projection writes.
  const { nodeRows } = prepareCityProjection(citySlug, graphJson);

  // Nodes deleted ON PURPOSE are out of the guard baseline (as upsertGraphAtomic's
  // baselineExcludeIds): their disappearance is intended, not a silent data loss.
  const baselineRows =
    intendedRemovals.size > 0 ? beforeRows.filter((row) => !intendedRemovals.has(row.id)) : beforeRows;

  // SHARED guard verdict: gates 1 + 3 + 2 in one evaluator, the same pure path
  // the city-key repair's "before" verdict uses (evaluateProjectionGuards).
  // REPLACE makes the post-projection city node set == the candidate, so gate 2
  // is evaluated with the candidate rows as the projected state. wouldAbort is
  // this verdict — it cannot drift from the shared gate sequencing.
  const verdict = evaluateProjectionGuards(citySlug, baselineRows, nodeRows);
  const wouldAbort = verdict.verdict === "refused";

  // Detail views of the SAME evaluation for the operator report: the evaluator
  // returns only a verdict, so the pure sub-guards are called over the identical
  // inputs to expose the per-gate findings (they cannot disagree: same rows,
  // same functions). Same calls as before, now over the materialized rows.
  const propertyRegressions = findMissingBusinessProperties(baselineRows, nodeRows, citySlug);
  const sourceRefRegressions = findMissingSourceRefs(baselineRows, nodeRows, citySlug);
  const completeBefore = countCompleteSignals(baselineRows, { ignoreProvisional: true });
  const completeAfter = countCompleteSignals(nodeRows, { ignoreProvisional: true });
  const completenessRegression = completeAfter < completeBefore;

  const reasons: string[] = [];
  if (propertyRegressions.length > 0) {
    const details = propertyRegressions
      .map(({ nodeId, missingKeys }) => `${nodeId}: ${missingKeys.join(", ")}`)
      .join("; ");
    reasons.push(
      `business-property regression for ${citySlug}: existing values would ` +
        `disappear or degrade (${details})`,
    );
  }
  if (sourceRefRegressions.length > 0) {
    const details = sourceRefRegressions
      .map(({ nodeId, missingDocShas }) => `${nodeId}: ${missingDocShas.join(", ")}`)
      .join("; ");
    reasons.push(
      `source-ref provenance regression for ${citySlug}: existing source ` +
        `docSha(s) would disappear (${details})`,
    );
  }
  if (completenessRegression) {
    reasons.push(
      `completeness regression for ${citySlug}: complete signals ` +
        `${completeBefore} → ${completeAfter}`,
    );
  }

  return {
    citySlug,
    wouldAbort,
    propertyRegressions,
    sourceRefRegressions,
    completeBefore,
    completeAfter,
    completenessRegression,
    candidateNodeCount: nodeRows.length,
    reasons,
  };
}
