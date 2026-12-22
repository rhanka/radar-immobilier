/**
 * SignauxMapView — deep-link ZONES-ONLY (`?lots=0`).
 *
 * Contrat vérifié (socle carto stubé, clients mockés — aucun WebGL, aucune API) :
 *   (a) avec `?lots=0`, `loadGeoForCity` NE full-fetch PAS les lots (fetchAllLots
 *       non appelé) tout en chargeant les ZONES (loadSignauxZones appelé) ;
 *   (b) sans paramètre, `fetchAllLots` EST appelé (comportement par défaut
 *       STRICTEMENT inchangé).
 *
 * Le deep-link ville est fourni via la prop `geoRoute` (city route) : le réactif
 * `applyGeoRoute` → `selectCity` → `loadGeoForCity` s'enclenche dès que la liste
 * de villes est prête (allEntries dérive de prioritizedCities, donc non vide).
 * Le toggle lots est lu depuis `window.location.search` à l'init du composant.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, cleanup, waitFor, screen, fireEvent, within } from "@testing-library/svelte";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildCityMapEntries } from "$lib/maps/maps-data.js";
import {
  parseGeoQuery,
  type GeoRoute,
} from "$lib/router/geo-route.js";
import type { GeoZonesResponse } from "$lib/maps/geo-zones-client.js";

// ── Socle carto stubé (maplibre indisponible en jsdom) ────────────────────────
vi.mock("$lib/components/maps/GeoCityMapBase.svelte", async () => {
  const stub = await import("./test-stubs/GeoCityMapBaseStub.svelte");
  return { default: stub.default };
});

// ── Satellite PERMIS sur ce host (déterministe) : la préférence 'satellite' est
// restaurée quel que soit le hostname jsdom (§6 — harness « dans les deux modes »).
vi.mock("$lib/maps/geo-sat-basemap.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("$lib/maps/geo-sat-basemap.js")>();
  return { ...actual, isSatelliteBasemapEnabled: () => true };
});

// ── Clients réseau mockés (aucun fetch réel) ──────────────────────────────────
vi.mock("$lib/signals/signal-metadata-client.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("$lib/signals/signal-metadata-client.js")>();
  return {
    ...actual,
    fetchSignalMetadata: vi.fn(async () => ({ contract: "metadata-v2", cities: [] })),
  };
});

vi.mock("$lib/signals/graph-signal-detail-client.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("$lib/signals/graph-signal-detail-client.js")>();
  return {
    ...actual,
    fetchGraphSignalDetail: vi.fn(async (_scope: unknown, citySlug: string) => ({
      citySlug, token: "token", legacyProjection: null, nodes: [], heads: [],
      counts: { total: 0, hidden: 0, visible: 0, selected: 0 },
    })),
  };
});

vi.mock("$lib/signals/workspace-client.js", async (importOriginal) => {
  const { readyWorkspaceModule } = await import("./test-stubs/workspace-context-ready.js");
  return readyWorkspaceModule(await importOriginal());
});

vi.mock("$lib/maps/signaux-zones-loader.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("$lib/maps/signaux-zones-loader.js")>();
  return {
    ...actual,
    loadSignauxZones: vi.fn(async (citySlug: string) => ({
      tier: "collection" as const,
      response: fixtureZones(citySlug),
    })),
  };
});

// §7 R2 — CPTAQ mocké : le clic sur le toggle « Agricole (CPTAQ) » déclenche
// `loadCptaq` → on renvoie une absence propre (aucun fetch réel, aucun WebGL).
vi.mock("$lib/maps/cptaq-client.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("$lib/maps/cptaq-client.js")>();
  return {
    ...actual,
    fetchCptaqConstraints: vi.fn(async () => ({
      ok: false,
      absent: true,
      featureCollection: { type: "FeatureCollection" as const, features: [] },
    })),
  };
});

vi.mock("$lib/maps/lots-client.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("$lib/maps/lots-client.js")>();
  return {
    ...actual,
    fetchAllLots: vi.fn(async (citySlug: string) => ({
      ok: true,
      citySlug,
      source: "donnees-quebec" as const,
      collectionId: actual.lotsCollectionId(citySlug),
      numberMatched: 0,
      numberReturned: 0,
      featureCollection: { type: "FeatureCollection" as const, features: [] },
    })),
  };
});

import SignauxMapView from "./SignauxMapView.svelte";
import { fetchAllLots } from "$lib/maps/lots-client.js";
import { loadSignauxZones } from "$lib/maps/signaux-zones-loader.js";
import { fetchCptaqConstraints } from "$lib/maps/cptaq-client.js";
import { fetchSignalMetadata } from "$lib/signals/signal-metadata-client.js";
import { TEST_WORKSPACE_ID } from "./test-stubs/workspace-context-ready.js";

/** Une zone réelle avec géométrie — le drill zones est alimenté. */
function fixtureZones(citySlug: string): GeoZonesResponse {
  return {
    ok: true,
    citySlug,
    source: "official",
    resolutionStatus: "official",
    geometryStatus: "official",
    zoneCount: 1,
    warnings: [],
    featureCollection: {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [-73.55, 45.37],
                [-73.54, 45.37],
                [-73.54, 45.38],
                [-73.55, 45.38],
                [-73.55, 45.37],
              ],
            ],
          },
          properties: {
            code: "H-01",
            citySlug,
            geometryStatus: "official",
            confidence: 1,
            source: "official-zone",
            lotCount: 0,
            lots: [],
            kind: "habitation",
          },
        },
      ],
    },
  };
}

/** Slug d'une vraie ville priorisée (garantit la correspondance geoRoute↔entry). */
const CITY_SLUG = buildCityMapEntries([])[0]!.municipality.slug;

function cityRoute(): GeoRoute {
  return {
    level: "city",
    citySlug: CITY_SLUG,
    state: parseGeoQuery(window.location.search),
  };
}

function cptaqResponse(present: boolean) {
  return {
    ok: present,
    citySlug: CITY_SLUG,
    source: present ? ("geo-ogc" as const) : ("none" as const),
    absent: present ? undefined : true,
    featureCollection: {
      type: "FeatureCollection" as const,
      features: present
        ? [{ type: "Feature" as const, geometry: null, properties: {} }]
        : [],
    },
  };
}

/** Positionne `window.location.search` (lu à l'init du composant). */
function setSearch(search: string): void {
  window.history.replaceState({}, "", `/geo/city/${CITY_SLUG}${search}`);
}

afterEach(() => {
  cleanup();
  setSearch("");
  localStorage.clear();
});

beforeEach(() => {
  // jsdom has no scrollIntoView; SelPanel scrolls the focused entity into view.
  HTMLElement.prototype.scrollIntoView = vi.fn();
  vi.mocked(fetchAllLots).mockClear();
  vi.mocked(loadSignauxZones).mockClear();
  vi.mocked(fetchCptaqConstraints).mockReset();
  vi.mocked(fetchCptaqConstraints).mockResolvedValue(cptaqResponse(false));
});

describe("SignauxMapView — deep-link zones-only (?lots=0)", () => {
  it("restores lot focus inside its zone and clears it on city navigation", async () => {
    vi.mocked(fetchAllLots).mockResolvedValueOnce({
      ok: true, citySlug: CITY_SLUG, source: "donnees-quebec", collectionId: `qc-lots-${CITY_SLUG}`,
      numberMatched: 1, numberReturned: 1,
      featureCollection: { type: "FeatureCollection", features: [{ type: "Feature", geometry: null,
        properties: { noLot: "1000001", citySlug: CITY_SLUG, zoneCode: "H-01" } }] },
    });
    const state = parseGeoQuery(`?filter.zonage=1&focused=lot:${CITY_SLUG}/1000001`);
    const view = render(SignauxMapView, { props: { geoRoute: {
      level: "zone", citySlug: CITY_SLUG, zoneKey: "H-01", state,
    } } });
    expect((await screen.findByTestId("sel-lot-drawer")).textContent).toContain("1000001");
    await view.rerender({ geoRoute: { level: "city", citySlug: CITY_SLUG, state: parseGeoQuery("?filter.zonage=1") } });
    await waitFor(() => expect(screen.queryByTestId("sel-lot-drawer")).toBeNull());
    // Filtre checkboxes live in the (closed by default) Filtre dropdown panel.
    if (!screen.queryByTestId("filtre-panel")) await fireEvent.click(screen.getByTestId("filtre-trigger"));
    expect((screen.getByLabelText("Zonage") as HTMLInputElement).checked).toBe(true);
  });

  it("restores a dates-only request in the same city without inheriting restrictions", async () => {
    localStorage.setItem("signaux-cptaq-enabled", "1");
    vi.mocked(fetchCptaqConstraints).mockResolvedValue(cptaqResponse(true));
    setSearch("?filter.zonage=1&filter.excludePiia=1&filter.cptaq=1&filter.citySearch=Valleyfield&filter.lots=0");
    const view = render(SignauxMapView, { props: { geoRoute: cityRoute() } });
    const cptaq = await screen.findByTestId("legend-cptaq-toggle");
    await waitFor(() => expect(cptaq.getAttribute("aria-pressed")).toBe("true"));
    if (!screen.queryByTestId("filtre-panel")) await fireEvent.click(screen.getByTestId("filtre-trigger"));
    expect((screen.getByLabelText("Zonage") as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText("Rechercher une ville") as HTMLInputElement).value).toBe("Valleyfield");
    expect(fetchAllLots).not.toHaveBeenCalled();

    await fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(window.location.search).not.toContain("filter.citySearch");
    expect((screen.getByLabelText("Rechercher une ville") as HTMLInputElement).value).toBe("");

    setSearch("?filter.dateFrom=2026-05-01&filter.dateTo=2026-05-31");
    await view.rerender({ geoRoute: cityRoute() });
    await waitFor(() => expect(fetchAllLots).toHaveBeenCalled());
    if (!screen.queryByTestId("filtre-panel")) await fireEvent.click(screen.getByTestId("filtre-trigger"));
    for (const label of ["Zonage", "Résidentiel", "Précoce", "Exclure PIIA sans projet résidentiel", "Exclure dérogations mineures"]) {
      expect((screen.getByLabelText(label) as HTMLInputElement).checked).toBe(false);
    }
    expect(cptaq.getAttribute("aria-pressed")).toBe("false");
    expect((screen.getByLabelText("Rechercher une ville") as HTMLInputElement).value).toBe("");
    expect(screen.getByText("2026-05-01 – 2026-05-31")).toBeTruthy();
  });

  it("opens a filterless link on the defaults and an all-unchecked link with nothing checked", async () => {
    const labels = ["Zonage", "Résidentiel", "Précoce", "Exclure PIIA sans projet résidentiel", "Exclure dérogations mineures"];
    setSearch("?mode=signal");
    const view = render(SignauxMapView, { props: { geoRoute: cityRoute() } });
    if (!screen.queryByTestId("filtre-panel")) await fireEvent.click(await screen.findByTestId("filtre-trigger"));
    await waitFor(() => expect((screen.getByLabelText("Zonage") as HTMLInputElement).checked).toBe(true));
    for (const label of labels) expect((screen.getByLabelText(label) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText("Dernière semaine")).toBeTruthy();

    setSearch("?mode=signal&filter.period=all");
    await view.rerender({ geoRoute: cityRoute() });
    await waitFor(() => expect((screen.getByLabelText("Zonage") as HTMLInputElement).checked).toBe(false));
    for (const label of labels) expect((screen.getByLabelText(label) as HTMLInputElement).checked).toBe(false);
    expect(screen.getByText("Illimité")).toBeTruthy();
  });

  it("loads the rail and map counts of a filterless link on the last-week document window", async () => {
    vi.mocked(fetchSignalMetadata).mockClear();
    setSearch("?mode=signal");
    render(SignauxMapView, { props: { geoRoute: cityRoute() } });
    await waitFor(() => expect(vi.mocked(fetchSignalMetadata)).toHaveBeenCalled());
    const civil = (date: Date) =>
      `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
    const today = new Date();
    const weekAgo = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 7);
    expect(vi.mocked(fetchSignalMetadata)).toHaveBeenLastCalledWith({ workspaceId: TEST_WORKSPACE_ID }, expect.objectContaining({
      dateBasis: "document", dateFrom: civil(weekAgo),
    }));
    expect(vi.mocked(fetchSignalMetadata).mock.lastCall?.[1]?.dateTo).toBeUndefined();
  });

  it("(a) ?lots=0 : fetchAllLots N'EST PAS appelé, les zones se chargent quand même", async () => {
    setSearch("?lots=0");
    render(SignauxMapView, { props: { geoRoute: cityRoute() } });

    // Preuve que loadGeoForCity a bien tourné pour cette ville : les zones sont
    // chargées. Les deux tâches (zones + lots) sont créées dans le MÊME corps de
    // fonction : si les lots devaient être fetchés, fetchAllLots aurait déjà été
    // appelé au moment où loadSignauxZones l'est. L'assertion est donc fiable.
    await waitFor(() =>
      expect(vi.mocked(loadSignauxZones)).toHaveBeenCalledWith(
        CITY_SLUG,
        expect.anything(),
      ),
    );
    expect(vi.mocked(fetchAllLots)).not.toHaveBeenCalled();
  });

  it("(b) sans paramètre : fetchAllLots EST appelé (défaut inchangé)", async () => {
    setSearch("");
    render(SignauxMapView, { props: { geoRoute: cityRoute() } });

    await waitFor(() =>
      expect(vi.mocked(fetchAllLots)).toHaveBeenCalledWith(
        CITY_SLUG,
        expect.anything(),
      ),
    );
    expect(vi.mocked(loadSignauxZones)).toHaveBeenCalled();
  });

  it("should hide the Lots legend when the displayed collection is empty", async () => {
    setSearch("");
    render(SignauxMapView, { props: { geoRoute: cityRoute() } });

    await waitFor(() => expect(vi.mocked(fetchAllLots)).toHaveBeenCalled());
    expect(screen.queryByTestId("map-legend-lots")).toBeNull();
  });

  it("should show only winning lot categories present in displayedLots", async () => {
    vi.mocked(fetchAllLots).mockResolvedValueOnce({
      ok: true,
      citySlug: CITY_SLUG,
      source: "donnees-quebec",
      collectionId: `qc-lots-${CITY_SLUG}`,
      numberMatched: 2,
      numberReturned: 2,
      featureCollection: {
        type: "FeatureCollection",
        features: [
          { type: "Feature", geometry: null, properties: { noLot: "1", priorite: true } },
          { type: "Feature", geometry: null, properties: { noLot: "2", tod: true } },
        ],
      },
    });
    setSearch("");
    render(SignauxMapView, { props: { geoRoute: cityRoute() } });

    const legend = await screen.findByTestId("map-legend-lots");
    const queries = within(legend);
    expect(queries.getByText("Priorité (4+ ∧ TOD)")).toBeTruthy();
    expect(queries.getByText("Périmètre TOD")).toBeTruthy();
    expect(queries.queryByText("Multifamilial 4+")).toBeNull();
    expect(queries.queryByText("Sans indicateur")).toBeNull();
    expect(queries.queryByText("Zone citée par un signal")).toBeNull();

    const referenceItem = queries.getByText("Priorité (4+ ∧ TOD)").closest("li")!;
    expect(referenceItem.classList.contains("text-xs")).toBe(true);
    expect(referenceItem.classList.contains("text-slate-600")).toBe(true);
    for (const label of ["N° de zone", "N° de lot"]) {
      const checkboxRoot = screen.getByLabelText(label).closest("label")!;
      const visibleLabel = checkboxRoot.querySelector<HTMLElement>(".st-choice__label")!;
      const styleHost = checkboxRoot.closest<HTMLElement>(".legend-number-toggle")!;
      expect(visibleLabel.tagName).toBe("SPAN");
      expect(visibleLabel.textContent).toBe(label);
      expect(styleHost.contains(visibleLabel)).toBe(true);
      expect(
        styleHost.style.getPropertyValue("--st-component-selection-choiceLabelFontSize"),
      ).toBe("0.75rem");
      expect(
        styleHost.style.getPropertyValue("--st-component-selection-choiceLabelColor"),
      ).toBe("rgb(71 85 105)");
    }
  });

  it("hides only the neutral lot entry when every displayed lot is neutral", async () => {
    vi.mocked(fetchAllLots).mockResolvedValueOnce({
      ok: true,
      citySlug: CITY_SLUG,
      source: "donnees-quebec",
      collectionId: `qc-lots-${CITY_SLUG}`,
      numberMatched: 1,
      numberReturned: 1,
      featureCollection: {
        type: "FeatureCollection",
        features: [
          { type: "Feature", geometry: null, properties: { noLot: "neutral-1" } },
        ],
      },
    });
    render(SignauxMapView, { props: { geoRoute: cityRoute() } });

    const legend = await screen.findByTestId("map-legend-lots");
    expect(within(legend).getByText("Lots")).toBeTruthy();
    expect(within(legend).queryByText("Sans indicateur")).toBeNull();
    expect(within(legend).getByLabelText("N° de lot")).toBeTruthy();
  });

  it("keeps the neutral lot entry when another category is present", async () => {
    vi.mocked(fetchAllLots).mockResolvedValueOnce({
      ok: true,
      citySlug: CITY_SLUG,
      source: "donnees-quebec",
      collectionId: `qc-lots-${CITY_SLUG}`,
      numberMatched: 2,
      numberReturned: 2,
      featureCollection: {
        type: "FeatureCollection",
        features: [
          { type: "Feature", geometry: null, properties: { noLot: "priority-1", priorite: true } },
          { type: "Feature", geometry: null, properties: { noLot: "neutral-1" } },
        ],
      },
    });
    render(SignauxMapView, { props: { geoRoute: cityRoute() } });

    const legend = await screen.findByTestId("map-legend-lots");
    expect(within(legend).getByText("Priorité (4+ ∧ TOD)")).toBeTruthy();
    expect(within(legend).getByText("Sans indicateur")).toBeTruthy();
  });

  it("?layers=zones (alias) : fetchAllLots N'EST PAS appelé", async () => {
    setSearch("?layers=zones");
    render(SignauxMapView, { props: { geoRoute: cityRoute() } });

    await waitFor(() =>
      expect(vi.mocked(loadSignauxZones)).toHaveBeenCalled(),
    );
    expect(vi.mocked(fetchAllLots)).not.toHaveBeenCalled();
  });

  // §6 — harness « dans les deux modes » : le fond SATELLITE ne change rien au
  // pipeline Région → Ville → Zone → Lot. La sélection ville (deep-link) pilote
  // les fetchs zones + lots exactement comme en plan ; le mode transmis au socle
  // reste 'satellite'. (Les assertions de PAINT par mode sont couvertes par le
  // socle — GeoCityMapBase.basemap-mode.test.ts — et l'e2e recette.)
  // §7 R2 — CPTAQ is probed at city selection. When available, its row is a
  // persistent toggle under zoning; when absent, agriculture stays static.
  it("probes CPTAQ before activation and keeps its label stable after toggling", async () => {
    setSearch("");
    vi.mocked(fetchCptaqConstraints).mockResolvedValue(cptaqResponse(true));
    render(SignauxMapView, { props: { geoRoute: cityRoute() } });

    const toggle = await screen.findByTestId("legend-cptaq-toggle");
    expect(toggle.tagName).toBe("BUTTON");
    expect(toggle.textContent).toContain("Agricole (CPTAQ)");
    expect(fetchCptaqConstraints).toHaveBeenCalledTimes(1);
    expect(fetchCptaqConstraints).toHaveBeenCalledWith(
      CITY_SLUG,
      expect.objectContaining({ limit: 1, signal: expect.any(AbortSignal) }),
    );
    // L'encadré autonome + sa case à cocher ont disparu.
    expect(screen.queryByTestId("map-legend-cptaq")).toBeNull();
    // Désactivé par défaut → aria-pressed false + libellé rayé.
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(toggle.querySelector(".line-through")).not.toBeNull();

    // Clic → chargement complet, activation et persistance.
    await fireEvent.click(toggle);
    await waitFor(() =>
      expect(screen.getByTestId("legend-cptaq-toggle").getAttribute("aria-pressed")).toBe("true"),
    );
    expect(fetchCptaqConstraints).toHaveBeenLastCalledWith(
      CITY_SLUG,
      expect.objectContaining({ limit: 2000 }),
    );
    expect(screen.getByTestId("legend-cptaq-toggle").textContent).toContain("Agricole (CPTAQ)");
    expect(
      screen.getByTestId("legend-cptaq-toggle").querySelector(".line-through"),
    ).toBeNull();

    await fireEvent.click(screen.getByTestId("legend-cptaq-toggle"));
    expect(screen.getByTestId("legend-cptaq-toggle").getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByTestId("legend-cptaq-toggle").textContent).toContain("Agricole (CPTAQ)");
    expect(screen.getByTestId("legend-cptaq-toggle").querySelector(".line-through")).not.toBeNull();
    expect(localStorage.getItem("signaux-cptaq-enabled")).toBe("0");
  });

  it("shows unavailable CPTAQ as normal agriculture without a strike-through", async () => {
    const response = fixtureZones(CITY_SLUG);
    response.featureCollection.features[0]!.properties.kind = "agricole";
    vi.mocked(loadSignauxZones).mockResolvedValueOnce({ tier: "collection", response });
    vi.mocked(fetchCptaqConstraints).mockResolvedValueOnce(cptaqResponse(false));
    render(SignauxMapView, { props: { geoRoute: cityRoute() } });

    await waitFor(() =>
      expect(fetchCptaqConstraints).toHaveBeenCalledWith(
        CITY_SLUG,
        expect.objectContaining({ limit: 1 }),
      ),
    );
    const legend = await screen.findByTestId("map-legend-zonage");
    const agriculturalRow = await within(legend).findByText("Agricole", { exact: true });
    expect(agriculturalRow.closest("button")).toBeNull();
    expect(agriculturalRow.classList.contains("line-through")).toBe(false);
    expect(screen.queryByTestId("legend-cptaq-toggle")).toBeNull();
    expect(within(legend).queryByText("Agricole (CPTAQ)")).toBeNull();
  });

  it("should render a single agricultural entry when the CPTAQ toggle is shown", async () => {
    const response = fixtureZones(CITY_SLUG);
    response.featureCollection.features[0]!.properties.kind = "agricole";
    vi.mocked(loadSignauxZones).mockResolvedValueOnce({ tier: "collection", response });
    vi.mocked(fetchCptaqConstraints).mockResolvedValueOnce(cptaqResponse(true));
    setSearch("");
    render(SignauxMapView, { props: { geoRoute: cityRoute() } });

    const legend = await screen.findByTestId("map-legend-zonage");
    await waitFor(() =>
      expect(within(legend).getByText("Agricole (CPTAQ)")).toBeTruthy(),
    );
    expect(within(legend).queryByText("Agricole", { exact: true })).toBeNull();
    expect(within(legend).queryByText("Affectation (source)")).toBeNull();
  });

  it("(deux modes) préférence 'satellite' persistée : le mode défaut reste 'plan', le deep-link ville charge zones + lots (harness inchangé)", async () => {
    localStorage.setItem("signaux-basemap-mode", "satellite");
    setSearch("");
    render(SignauxMapView, { props: { geoRoute: cityRoute() } });

    await waitFor(() =>
      expect(vi.mocked(fetchAllLots)).toHaveBeenCalledWith(
        CITY_SLUG,
        expect.anything(),
      ),
    );
    expect(vi.mocked(loadSignauxZones)).toHaveBeenCalledWith(
      CITY_SLUG,
      expect.anything(),
    );
    // Exigence owner : défaut TOUJOURS Plan, même avec une préférence 'satellite'
    // persistée (jamais restaurée comme défaut au chargement).
    const stub = document.querySelector("[data-testid='stub-map']");
    expect(stub?.getAttribute("data-basemap-mode")).toBe("plan");
    localStorage.clear();
  });
});

/**
 * §5 R2 point 2 — GUARD de câblage du DÉCLENCHEUR CHAT (lecture SOURCE).
 *
 * Le rendu réel du bouton passe par le slot terminal `controls-bottom-right-end`
 * du VRAI socle GeoCityMapBase ; or les tests d'intégration ci-dessus stubent le
 * socle (`GeoCityMapBaseStub`, qui n'expose pas ce slot) et maplibre est indispo
 * en jsdom. On lit donc la SOURCE et on prouve que le câblage est en place ;
 * l'interaction visuelle (position « tout à droite », ouverture) est couverte en
 * e2e / recette owner. Pur : aucun composant monté, aucun réseau.
 */
describe("SignauxMapView — déclencheur chat (câblage source, store #564)", () => {
  const HERE = dirname(fileURLToPath(import.meta.url));
  const source = readFileSync(resolve(HERE, "./SignauxMapView.svelte"), "utf8");

  it("remplit le slot terminal `controls-bottom-right-end` du socle", () => {
    expect(source).toContain('slot="controls-bottom-right-end"');
  });

  it("bouton = IconButton DS carré (sm/secondary) + glyph lucide MessageSquare", () => {
    expect(source).toContain("IconButton");
    // Bulle DANS un carré : glyph rendu = <MessageSquare>, JAMAIS <MessageCircle>.
    expect(source).toContain("<MessageSquare");
    expect(source).not.toContain("<MessageCircle");
    expect(source).toMatch(/size="sm"/);
    expect(source).toMatch(/variant="secondary"/);
  });

  it("ARIA dialog + état ouvert reflété, clic → requestChatToggle (store #564)", () => {
    expect(source).toContain('aria-haspopup="dialog"');
    expect(source).toContain('aria-controls="chat-dock-dialog"');
    expect(source).toContain("aria-expanded={chatOpen}");
    expect(source).toContain("requestChatToggle()");
    // L'état ouvert est LU depuis le layout publié par le dock (pas dupliqué).
    expect(source).toContain("$chatWidgetLayout.isOpen");
  });

  // ── GATE feature-flag (décision owner 2026-09-07) ──────────────────────────
  // Le déclencheur (tout le câblage Lot 2 ci-dessus) est GARDÉ mais GATÉ par le
  // flag chat : OFF par défaut ⇒ le bouton n'est pas rendu. Le rendu réel du slot
  // n'est atteignable qu'avec le VRAI socle (stubé ici) → on prouve le GATE en
  // source (parité avec les guards ci-dessus) ; l'ABSENCE réelle quand OFF est
  // vérifiée en unit (ChatWidgetHost.test.ts, état OFF) et en e2e (chat-disabled).
  it("le déclencheur chat est GATÉ par le feature-flag (isChatEnabled, défaut OFF)", () => {
    // Helper flag importé + évalué (constante build-time locale).
    expect(source).toContain('import { isChatEnabled } from "$lib/chat/chat-feature"');
    expect(source).toContain("isChatEnabled()");
    // Le bouton (IconButton chat) est rendu SOUS condition du flag.
    expect(source).toMatch(/\{#if chatEnabled\}[\s\S]*?data-testid="chat-toggle"[\s\S]*?\{\/if\}/);
  });
});

describe("SignauxMapView — design-system Checkbox contract", () => {
  const designSystemEntry = createRequire(import.meta.url).resolve(
    "@sentropic/design-system-svelte",
  );
  const checkboxSource = readFileSync(
    resolve(dirname(designSystemEntry), "Checkbox.svelte"),
    "utf8",
  );

  it("consumes the inherited choice label font-size and color variables", () => {
    expect(checkboxSource).toContain(
      "var(--st-component-selection-choiceLabelFontSize",
    );
    expect(checkboxSource).toContain(
      "var(--st-component-selection-choiceLabelColor",
    );
  });
});
