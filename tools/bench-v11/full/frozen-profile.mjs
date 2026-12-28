// bench-v11: read the frozen v9 ontology profile under the graphify-era names.
// The v101b prompts were frozen with @sentropic/graphify 0.18.0. engram, its
// renamed successor, changes only two product strings inside them: the
// extraction prompt heading, and outputs.ontology.artifact_schema, which
// profile_hash is derived from. Pinning the artifact schema before
// normalization keeps profile_hash and the heading byte-identical, so step 2
// of the README still rebuilds the frozen prompts exactly; it fails loudly if
// the frozen profile or the prompt layer ever drifts.
import { readFile } from "node:fs/promises";

const FROZEN_HEADING = "# Graphify Ontology Dataprep Extraction Prompt";
const ENGRAM_HEADING = "# Engram Ontology Dataprep Extraction Prompt";
const FROZEN_ARTIFACT_SCHEMA = "graphify_ontology_outputs_v1";
const ONTOLOGY_OUTPUTS_ANCHOR = "outputs:\n  ontology:\n    enabled: true\n";

export async function loadFrozenProfile(engram, profilePath) {
  const source = await readFile(profilePath, "utf8");
  if (/^\s*artifact_schema\s*:/m.test(source)) {
    throw new Error(`frozen profile drift: artifact_schema already present in ${profilePath}`);
  }
  const yaml = source.replace(ONTOLOGY_OUTPUTS_ANCHOR,
    `${ONTOLOGY_OUTPUTS_ANCHOR}    artifact_schema: ${FROZEN_ARTIFACT_SCHEMA}\n`);
  if (yaml === source) throw new Error(`frozen profile drift: no outputs.ontology block in ${profilePath}`);
  return engram.normalizeOntologyProfile(engram.parseOntologyProfile(yaml, profilePath), profilePath);
}

export const restoreFrozenNames = (prompt) => {
  if (!prompt.includes(ENGRAM_HEADING)) {
    throw new Error("frozen profile drift: engram heading not found in prompt");
  }
  return prompt.replace(ENGRAM_HEADING, FROZEN_HEADING);
};
