import {
  type EngramGraph,
  type EngramLink,
  type EngramNode,
  type Subgraph,
} from "./graph-store.js";
import {
  ENGRAM34_ONTOLOGY_VERSION,
  ENGRAM34_PASS,
  type Engram34Snapshot,
} from "./engram-34-enrichment.js";

export interface Engram34Manifest {
  municipality: string;
  graphify_pass: typeof ENGRAM34_PASS;
  ontology_version: typeof ENGRAM34_ONTOLOGY_VERSION;
  snapshot_key: string;
  snapshot_mode: "complete-city";
  source: "graph_nodes";
  node_count: number;
  edge_count: number;
}

export interface Engram34SnapshotStore {
  list(prefix: string): Promise<string[]>;
  get(key: string): Promise<Uint8Array>;
  put(key: string, body: Uint8Array | string, contentType?: string): Promise<unknown>;
}

export interface Engram34SnapshotTarget {
  municipality: string;
  snapshot: Engram34Snapshot;
  manifest: Engram34Manifest;
}

export interface Engram34BackupReceipt {
  municipality: string;
  source_prefix: string;
  backup_prefix: string;
  object_count: number;
}

const encoder = new TextEncoder();

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function sortedRecord(properties: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(properties).sort(([left], [right]) => left.localeCompare(right)),
  );
}

function nodeFromDb(row: Subgraph["nodes"][number]): EngramNode {
  const stored = record(row.props);
  const properties = record(stored.properties);
  return {
    id: row.id,
    type: row.type,
    label: row.label,
    ...(row.sourceRef !== null ? { source_file: row.sourceRef } : {}),
    ...(stored.community !== undefined ? { community: Number(stored.community) } : {}),
    ...(stringValue(stored.community_name) !== null
      ? { community_name: stringValue(stored.community_name)! }
      : {}),
    ...(stringValue(stored.status) !== null ? { status: stringValue(stored.status)! } : {}),
    ...(stringValue(stored.description) !== null
      ? { description: stringValue(stored.description)! }
      : {}),
    ...(Array.isArray(stored.refs) ? { refs: stored.refs as EngramNode["refs"] } : {}),
    properties: sortedRecord(properties),
  };
}

function edgeFromDb(row: Subgraph["edges"][number]): EngramLink {
  const stored = record(row.props);
  return {
    source: row.srcId,
    target: row.dstId,
    type: row.kind,
    ...(typeof stored.confidence === "string" ? { confidence: stored.confidence } : {}),
    ...(typeof stored.confidence_score === "number"
      ? { confidence_score: stored.confidence_score }
      : {}),
    ...(typeof stored.source_file === "string" ? { source_file: stored.source_file } : {}),
    ...(Array.isArray(stored.refs) ? { refs: stored.refs as EngramLink["refs"] } : {}),
    properties: sortedRecord(record(stored.properties)),
  };
}

/** Build the complete city snapshot from the existing graph projection. */
export function snapshotFromExistingCity(subgraph: Subgraph): EngramGraph {
  return {
    nodes: subgraph.nodes.map(nodeFromDb).sort((left, right) => left.id.localeCompare(right.id)),
    edges: subgraph.edges
      .map(edgeFromDb)
      .sort((left, right) => {
        const leftKey = `${left.source}\u0000${left.target}\u0000${left.type ?? left.relation ?? ""}`;
        const rightKey = `${right.source}\u0000${right.target}\u0000${right.type ?? right.relation ?? ""}`;
        return leftKey.localeCompare(rightKey);
      }),
  };
}

export function buildEngram34Manifest(
  municipality: string,
  snapshot: Engram34Snapshot,
): Engram34Manifest {
  return {
    municipality,
    graphify_pass: ENGRAM34_PASS,
    ontology_version: ENGRAM34_ONTOLOGY_VERSION,
    snapshot_key: `graph/${municipality}/latest.json`,
    snapshot_mode: "complete-city",
    source: "graph_nodes",
    node_count: snapshot.nodes.length,
    edge_count: (snapshot.edges ?? []).length + (snapshot.links ?? []).length,
  };
}

function graphPrefix(municipality: string): string {
  return `graph/${municipality}/`;
}

function backupPrefix(backupId: string, municipality: string): string {
  return `graphify-34-backups/${backupId}/${graphPrefix(municipality)}`;
}

/** Copy all existing selected city prefixes before a Engram 3.4 apply. */
export async function backupEngram34SnapshotPrefixes(
  store: Engram34SnapshotStore,
  municipalities: readonly string[],
  backupId: string,
): Promise<Engram34BackupReceipt[]> {
  const receipts: Engram34BackupReceipt[] = [];
  const uniqueMunicipalities = [...new Set(municipalities)].sort();

  for (const municipality of uniqueMunicipalities) {
    const sourcePrefix = graphPrefix(municipality);
    const destinationPrefix = backupPrefix(backupId, municipality);
    const sourceKeys = (await store.list(sourcePrefix))
      .filter((key) => key.startsWith(sourcePrefix))
      .sort();

    for (const sourceKey of sourceKeys) {
      const contents = await store.get(sourceKey);
      await store.put(
        `${destinationPrefix}${sourceKey.slice(sourcePrefix.length)}`,
        contents,
        "application/json",
      );
    }

    const receipt: Engram34BackupReceipt = {
      municipality,
      source_prefix: sourcePrefix,
      backup_prefix: destinationPrefix,
      object_count: sourceKeys.length,
    };
    await store.put(
      `${destinationPrefix}_backup-complete.json`,
      encoder.encode(JSON.stringify(receipt)),
      "application/json",
    );
    receipts.push(receipt);
  }

  return receipts;
}

async function writeEngram34Snapshot(
  store: Engram34SnapshotStore,
  target: Engram34SnapshotTarget,
): Promise<void> {
  await store.put(
    target.manifest.snapshot_key,
    encoder.encode(JSON.stringify(target.snapshot)),
    "application/json",
  );
  await store.put(
    `graph/${target.municipality}/graphify-3.4.manifest.json`,
    encoder.encode(JSON.stringify(target.manifest)),
    "application/json",
  );
}

/**
 * Fail closed: all target prefixes finish copying to a timestamped archive
 * before this function writes a canonical latest.json or projects anything.
 */
export async function applyEngram34Snapshots(
  store: Engram34SnapshotStore,
  targets: readonly Engram34SnapshotTarget[],
  backupId: string,
  project: (target: Engram34SnapshotTarget) => Promise<void>,
): Promise<Engram34BackupReceipt[]> {
  const receipts = await backupEngram34SnapshotPrefixes(
    store,
    targets.map((target) => target.municipality),
    backupId,
  );

  for (const target of targets) {
    await writeEngram34Snapshot(store, target);
    await project(target);
  }

  return receipts;
}
