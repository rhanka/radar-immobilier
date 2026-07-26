import { describe, expect, it } from "vitest";
import { classifyVivierSignal } from "./vivier-v2.js";
import {
  enrichEngram34Snapshot,
  ENGRAM34_ONTOLOGY_VERSION,
  ENGRAM34_PASS,
} from "./engram-34-enrichment.js";
import { buildEngram34Manifest, snapshotFromExistingCity } from "./engram-34-snapshot.js";

describe("Engram 3.4 deterministic enrichment", () => {
  it("enriches a complete 48-node witness without reading raw data", () => {
    const graph = {
      nodes: Array.from({ length: 48 }, (_, index) => ({
        id: `witness:signal:${String(index).padStart(2, "0")}`,
        type: "Signal",
        label: index % 2 === 0 ? "Avis de motion — habitation" : "Adoption du règlement",
        properties: {
          category: index % 2 === 0 ? "rezonage" : "modification_zonage",
          description: "Projet de règlement de zonage résidentiel",
        },
      })),
    };

    const first = enrichEngram34Snapshot(graph, "__test_g34_witness__");

    expect(first.stats).toEqual({
      node_count: 48,
      signal_node_count: 48,
      fields: {
        effet_densifiant: { before_missing: 48, after_present: 48, added_or_canonicalized: 48 },
        etape: { before_missing: 48, after_present: 48, added_or_canonicalized: 48 },
        instrument: { before_missing: 48, after_present: 48, added_or_canonicalized: 48 },
      },
    });
    expect(first.snapshot.ontology_version).toBe(ENGRAM34_ONTOLOGY_VERSION);
    expect(first.snapshot.graphify_pass).toBe(ENGRAM34_PASS);
    expect(first.snapshot.nodes.every((node) => {
      const props = node.properties as Record<string, unknown>;
      return props.effet_densifiant === "inconnu" &&
        typeof props.etape === "string" &&
        typeof props.instrument === "string";
    })).toBe(true);
  });

  it("reuses the live classifier's instrument function contract", () => {
    const graph = {
      nodes: [{
        id: "witness:ppcmoi",
        type: "Signal",
        label: "Projet particulier de construction",
        properties: { description: "PPCMOI pour habitation" },
      }],
    };
    const node = graph.nodes[0]!;
    const expected = classifyVivierSignal({
      id: "witness:ppcmoi",
      type: "Signal",
      label: node.label,
      description: node.properties.description,
      props: { properties: node.properties },
    }).instrument;
    const actual = enrichEngram34Snapshot(graph, "witness").snapshot.nodes[0]!
      .properties?.instrument;

    expect(actual).toBe(expected);
    expect(actual).toBe("ppcmoi");
  });

  it("is strictly idempotent on replay", () => {
    const graph = {
      nodes: [{
        id: "witness:signal",
        type: "DesignationEvent",
        label: "Avis de motion",
        properties: { description: "Avis de motion pour un règlement" },
      }],
    };
    const first = enrichEngram34Snapshot(graph, "witness");
    const second = enrichEngram34Snapshot(first.snapshot, "witness");

    expect(JSON.stringify(second.snapshot)).toBe(JSON.stringify(first.snapshot));
    expect(second.stats.fields).toEqual({
      effet_densifiant: { before_missing: 0, after_present: 1, added_or_canonicalized: 0 },
      etape: { before_missing: 0, after_present: 1, added_or_canonicalized: 0 },
      instrument: { before_missing: 0, after_present: 1, added_or_canonicalized: 0 },
    });
  });

  it("builds a sorted complete-city snapshot and a compatible manifest", () => {
    const subgraph = {
      citySlug: "witness",
      nodes: [
        { id: "b", type: "Signal", label: "B", citySlug: "witness", props: {}, sourceRef: null },
        { id: "a", type: "Signal", label: "A", citySlug: "witness", props: {}, sourceRef: null },
      ],
      edges: [{ id: 1, srcId: "b", dstId: "a", kind: "related", props: {} }],
    } as never;
    const graph = snapshotFromExistingCity(subgraph);
    const enriched = enrichEngram34Snapshot(graph, "witness").snapshot;
    const manifest = buildEngram34Manifest("witness", enriched);

    expect(enriched.nodes.map((node) => node.id)).toEqual(["a", "b"]);
    expect(manifest).toEqual({
      municipality: "witness",
      graphify_pass: "3.4",
      ontology_version: "2.3",
      snapshot_key: "graph/witness/latest.json",
      snapshot_mode: "complete-city",
      source: "graph_nodes",
      node_count: 2,
      edge_count: 1,
    });
  });
});
