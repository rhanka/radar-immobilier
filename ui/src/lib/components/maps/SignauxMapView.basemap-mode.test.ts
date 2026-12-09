/**
 * SignauxMapView — §5 2-modes : FOND de carte (PLAN défaut / SATELLITE switchable).
 *
 * §2 point 1/2 : le groupe Plan/Satellite a MIGRÉ hors de la vue (plus de
 * ContentSwitcher haut-droit) vers les contrôles bas-droit du SOCLE. Ici le socle
 * est stubé (maplibre indisponible en jsdom) ; le stub reflète le mode reçu en
 * `data-basemap-mode`, le gating en `data-show-basemap-control`, et expose une
 * DOUBLURE du groupe (boutons « Afficher le plan/satellite ») qui appelle
 * `onBasemapModeChange` → permet de tester la PERSISTANCE de `setBasemap`. L'a11y
 * des boutons NATIFS réels est couverte dans `GeoCityMapBase.basemap-mode.test.ts`.
 *
 * Contrat vérifié (clients réseau mockés, aucun WebGL/API) :
 *   (1) DÉFAUT sans localStorage → mode résolu 'plan' ;
 *   (1b) clé ABSENTE ou valeur INCONNUE → 'plan' (Point 1, jamais de faux satellite) ;
 *   (2) localStorage 'satellite' + host PERMIS → 'plan' (défaut TOUJOURS plan, jamais restauré au chargement — exigence owner) ;
 *   (3) HOST GATING : groupe Fond de carte passé au socle SSI satellite permis ;
 *   (4) PERSISTENCE : clic « Satellite » (doublure socle) → localStorage + mode ;
 *   (5) PROD-HIDDEN : host NON-permis + localStorage 'satellite' → COERCÉ 'plan' ;
 *   (6) ABSENCE du switch haut-droit (l'ancien ContentSwitcher n'existe plus).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/svelte";
import { tick } from "svelte";

// ── Socle carto stubé (maplibre indisponible en jsdom) ────────────────────────
vi.mock("$lib/components/maps/GeoCityMapBase.svelte", async () => {
  const stub = await import("./test-stubs/GeoCityMapBaseStub.svelte");
  return { default: stub.default };
});

// ── Allowlist satellite MOCKÉE (pilotable par test) ───────────────────────────
vi.mock("$lib/maps/geo-sat-basemap.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("$lib/maps/geo-sat-basemap.js")>();
  return { ...actual, isSatelliteBasemapEnabled: vi.fn(() => true) };
});

// ── Clients réseau mockés (aucun fetch réel) ──────────────────────────────────
vi.mock("$lib/signals/signal-metadata-client.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("$lib/signals/signal-metadata-client.js")>();
  return { ...actual, fetchSignalMetadata: vi.fn(async () => ({ contract: "metadata-v2", cities: [] })) };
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

import SignauxMapView from "./SignauxMapView.svelte";
import { isSatelliteBasemapEnabled } from "$lib/maps/geo-sat-basemap.js";

const BASEMAP_LS_KEY = "signaux-basemap-mode";

function basemapMode(): string | null {
  const stub = document.querySelector("[data-testid='stub-map']");
  return stub?.getAttribute("data-basemap-mode") ?? null;
}

function showBasemapControl(): string | null {
  const stub = document.querySelector("[data-testid='stub-map']");
  return stub?.getAttribute("data-show-basemap-control") ?? null;
}

beforeEach(() => {
  vi.mocked(isSatelliteBasemapEnabled).mockReturnValue(true);
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.clearAllMocks();
});

describe("SignauxMapView — fond de carte (2-modes)", () => {
  it("(1) DÉFAUT sans localStorage → mode 'plan'", async () => {
    render(SignauxMapView);
    await tick();
    expect(basemapMode()).toBe("plan");
  });

  it("(1b) clé ABSENTE / valeur INCONNUE → 'plan' (jamais de satellite fabriqué)", async () => {
    localStorage.setItem(BASEMAP_LS_KEY, "bogus-value");
    render(SignauxMapView);
    await tick();
    // Une valeur persistée non reconnue retombe sur Plan (Point 1).
    expect(basemapMode()).toBe("plan");
  });

  it("(2) localStorage 'satellite' + host permis → 'plan' (défaut TOUJOURS plan, jamais restauré au chargement)", async () => {
    localStorage.setItem(BASEMAP_LS_KEY, "satellite");
    render(SignauxMapView);
    await tick();
    // Exigence owner : le défaut au (re)chargement est TOUJOURS Plan, même si
    // le satellite a été choisi précédemment (pas de restauration comme défaut).
    expect(basemapMode()).toBe("plan");
  });

  it("(3) HOST GATING : groupe Fond de carte transmis au socle SSI satellite permis", async () => {
    vi.mocked(isSatelliteBasemapEnabled).mockReturnValue(true);
    render(SignauxMapView);
    await tick();
    // showBasemapControl={satelliteHostAllowed} → true, groupe rendu côté socle.
    expect(showBasemapControl()).toBe("true");
    expect(document.querySelector("[data-testid='basemap-control']")).not.toBeNull();
  });

  it("(3) HOST GATING : aucun groupe Fond de carte si satellite NON permis (prod plan-only)", async () => {
    vi.mocked(isSatelliteBasemapEnabled).mockReturnValue(false);
    render(SignauxMapView);
    await tick();
    expect(showBasemapControl()).toBe("false");
    expect(document.querySelector("[data-testid='basemap-control']")).toBeNull();
  });

  it("(4) PERSISTENCE : clic « Satellite » persiste en localStorage et change le mode transmis", async () => {
    vi.mocked(isSatelliteBasemapEnabled).mockReturnValue(true);
    render(SignauxMapView);
    await tick();
    expect(basemapMode()).toBe("plan");

    const group = document.querySelector(
      "[data-testid='basemap-control']",
    ) as HTMLElement;
    // §4 R2 — le contrôle de fond est un menu à un trigger : la doublure du socle
    // expose deux options radio ; on sélectionne « Satellite ».
    const satOpt = within(group).getByRole("menuitemradio", { name: "Satellite" });
    await fireEvent.click(satOpt);
    await tick();

    // setBasemap (writer unique) persiste ET change la prop → ré-init socle.
    expect(localStorage.getItem(BASEMAP_LS_KEY)).toBe("satellite");
    await waitFor(() => expect(basemapMode()).toBe("satellite"));
  });

  it("(5) PROD-HIDDEN : host non-permis + localStorage 'satellite' → coercion 'plan' + aucun groupe", async () => {
    vi.mocked(isSatelliteBasemapEnabled).mockReturnValue(false);
    localStorage.setItem(BASEMAP_LS_KEY, "satellite");
    render(SignauxMapView);
    await tick();

    // Mode COERCÉ plan (pas de satellite « dangling »)…
    expect(basemapMode()).toBe("plan");
    // …et aucun groupe de fond (sinon l'utilisateur resterait bloqué en satellite).
    expect(document.querySelector("[data-testid='basemap-control']")).toBeNull();
  });

  it("(6) ABSENCE du switch haut-droit : l'ancien ContentSwitcher n'existe plus dans la vue", async () => {
    vi.mocked(isSatelliteBasemapEnabled).mockReturnValue(true);
    render(SignauxMapView);
    await tick();
    // Le sélecteur de fond haut-droit (ancien ContentSwitcher) a migré dans le socle.
    expect(document.querySelector("[data-testid='basemap-switcher']")).toBeNull();
  });

  // ── Point 1 (ITEM 1) : DÉFAUT Plan TOUJOURS au chargement ; satellite = choix par session ──
  it("(Point 1 b) sélection Satellite s'applique EN SESSION mais un rechargement REVIENT au défaut Plan", async () => {
    vi.mocked(isSatelliteBasemapEnabled).mockReturnValue(true);
    const { unmount } = render(SignauxMapView);
    await tick();
    // Défaut du contrôle = Plan (clé absente).
    expect(basemapMode()).toBe("plan");

    const group = document.querySelector(
      "[data-testid='basemap-control']",
    ) as HTMLElement;
    await fireEvent.click(within(group).getByRole("menuitemradio", { name: "Satellite" }));
    await tick();
    // Le satellite s'applique dans la session courante.
    await waitFor(() => expect(basemapMode()).toBe("satellite"));

    // « Rechargement » (jsdom) : exigence owner — le défaut est TOUJOURS Plan,
    // le satellite n'est PAS restauré au (re)chargement.
    unmount();
    render(SignauxMapView);
    await tick();
    expect(basemapMode()).toBe("plan");
  });

  it("(Point 1 c) un rechargement REVIENT à Plan même avec une préférence 'satellite' persistée", async () => {
    vi.mocked(isSatelliteBasemapEnabled).mockReturnValue(true);
    localStorage.setItem(BASEMAP_LS_KEY, "satellite"); // préférence persistée (ex. session passée)
    const { unmount } = render(SignauxMapView);
    await tick();
    // Défaut TOUJOURS Plan (la préférence n'est plus restaurée comme défaut).
    expect(basemapMode()).toBe("plan");

    // Le satellite reste choisissable dans la session…
    const group = document.querySelector(
      "[data-testid='basemap-control']",
    ) as HTMLElement;
    await fireEvent.click(within(group).getByRole("menuitemradio", { name: "Satellite" }));
    await tick();
    await waitFor(() => expect(basemapMode()).toBe("satellite"));

    // …mais un rechargement revient à Plan.
    unmount();
    render(SignauxMapView);
    await tick();
    expect(basemapMode()).toBe("plan");
  });
});
