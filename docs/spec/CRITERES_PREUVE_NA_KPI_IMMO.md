# N-A PROOF CRITERIA — IMMO KPIs (anti-invention guardrail)

## §0 — Status & scope

> **Status: GOVERNANCE — anti-invention guardrail.** Blocking for attested
> resolution of the "167×20 KPIs with 0-UNKNOWN" grid on the immo side.
> Owner target: every `(muni × KPI)` cell is **COMPLETE** or **PROVEN N-A**;
> **never** an UNKNOWN relabeled N-A without proof.
>
> **Alignment with current main (origin/main @ `3c4b44263`):** this spec is
> normative. Where main code disagrees with a criterion below, the code
> status is stated explicitly and the criterion is marked `not covered` by
> main. No code behavior is invented here.

**Immo scope (this document) = IMMO columns only: 7, 12, 13, 14, 15, 16, 17,
18, 19, 20.** Geo-side "serious" columns 1–11 are out of scope here (owned
geo-side).

**This document is the immo-side twin of**
`tmp/handoff/SPEC_PALIER_RESOLUTION.md` (geo-side). Same 3-state template,
same golden rule, same owner N-A criteria. It does **not** reinvent the
criteria: it takes them from the owner framing (relayed by
`SPEC_PALIER_RESOLUTION.md` §2, the only copy of the owner framing present
in the drafting workspace) and adds the **real KPI→graph-field MAPPING**,
cited verbatim `file:line`, to harden acceptance.

**Strict separation** (this document does not amend any of these):
- **B′ / lexicon**: `packages/radar-domain/src/signals/b-prime.ts` — not amended.
- **Taxonomy crosswalk**: `docs/spec/CROSSWALK_TAXONOMIE_GEO_IMMO.md` (SHA
  `b9c121d`) — **unverified**: file absent from `origin/main`; lives only on
  `spec/crosswalk-taxonomie`. Cited here as a reference, not as a merged contract.
- **Recall**: `docs/spec/CONTRAT_MESURE_RECALL_SET.md` (SHA `2335a7d`, FROZEN) —
  **unverified**: file absent from `origin/main`; lives only on
  `spec/recall-semantics`. Cited here as a reference, not as a merged contract.

**Canonical 20-KPI grid + ownership:** `docs/spec/SPEC_PALIER_OWNERSHIP.md`
§2. **That file is ABSENT from this checkout and from `origin/main`**
(verified: `find … -name SPEC_PALIER_OWNERSHIP.md` → no hit;
`git ls-tree` on `origin/main` → no hit). The only on-hand port of the owner
framing is `SPEC_PALIER_RESOLUTION.md` §2 (geo-side), used as the authority
relay here. **Reconnect as soon as the canonical grid is available in the
worktree** (cf. §5 OPEN). Owner-framing quotes in §2 are reproduced from that
relay and are therefore **unverified against main** until the canonical grid
lands.

---

## §1 — 3-state method (shared geo ↔ immo template)

Each `(muni × KPI)` cell takes **exactly one** state:

- **COMPLETE** — the data is **served AND verified** (real value, not
  invented, traced to its source).
- **PROVEN N-A** — **legitimate absence** demonstrated by a **REPRODUCIBLE
  absence proof**. Every N-A cell carries the triple:

  ```
  { replayable source/query , DATE , RESULT }
  ```

  The query must be **replayable** by a third party and yield the **same
  RESULT** (the absence). Example shape: `{ source: "OGC geo listing
  qc-tod-<slug>", date: "2026-08-02", result: "collection absent (404) →
  no published TOD perimeter" }`.
- **UNKNOWN** — **untested void**. Stays UNKNOWN as long as no reproducible
  absence proof is produced.

**Golden rule (hard) — never "not found".** N-A REQUIRES a reproducible
absence proof. An UNKNOWN relabeled N-A without the triple
`{source,date,result}` = **invention (forbidden)**. This is the central
guardrail.

**Code gap (main does not enforce the guardrail yet — not covered):** main
`ui/src/lib/palier/palier-matrix-client.ts:271` returns `na` for `kpi07` with
source `"structurel"`, with no triple attached. The spec criterion and the
code status therefore disagree; the triple requirement itself is
`not enforced` by main code and remains normative here.

**Immo corollaries (anti-invention already coded):**
- A field **default** is NOT an absence proof. `effet_densifiant` default
  `"inconnu"` (Vivier) = **UNKNOWN**, never N-A (cf. §2 KPI 7).
- An attested-looking `null` served (`superficieM2: null`, `usageCode: null`)
  is UNKNOWN at cell level as long as source-absence is unattested (cf. §2
  KPI 12–17, role/cadastre boundary).
- A default `false` is not N-A: `inTod = false` "if unknown — never
  invented" (`lot-potential.ts:109`) → UNKNOWN, not "proven out of TOD".

---

## §2 — N-A criteria per KPI (owner-aligned + graph-field MAPPING)

Format per KPI: **{3 states}** · **{owner N-A criterion}** · **{real
graph-field MAPPING, `file:line`}**.

MAPPING convention: "immo graph field" = field of the **immo ontological
model** (`packages/radar-domain/src/schemas/ontology/entities.ts`). "Served
geo prop" = key of `feature.properties` served by geo on the OGC data
collections `qc-lots-<slug>` / `qc-tod-<slug>` (consumed by immo, **not** a
field of the immo graph). This distinction IS the anti-double-counting
boundary (§4 of the geo-side contract).

---

### KPI 7 — Densifying effect

- **COMPLETE**: **computed before/after grid delta** — the effect is qualified
  by the old↔new grid delta (densification / reduction / stable).
- **PROVEN N-A**: **0 public notice + 0 MRC certificate 137.3**, no EEV
  (zoning-evolution event) documented, after exhaustive **traced** search
  `{source, date, result}`.
- **UNKNOWN**: effect absent or `"inconnu"` **without proof**. The
  **Vivier `inconnu` default ≠ N-A**.

**Owner (verbatim, `SPEC_PALIER_RESOLUTION.md` §2 — relay only, unverified
against main; file absent from `origin/main`)**: "documented EEV absence:
**0 public notice + 0 MRC certificate 137.3** after exhaustive traced search."

**Code status on main — not covered:** `ui/src/lib/palier/palier-matrix-client.ts:271`
forces `kpi07` to `na` permanently (source `"structurel"`). It can never
return COMPLETE. The grid-delta COMPLETE criterion above therefore has **no
equivalent in main code** and is marked `not covered` (future criterion).
Main's permanent `na` also carries no triple, so it does not meet the §1
guardrail either.

**MAPPING graph field:**
- `packages/radar-domain/src/vivier/vivier-v2.ts:6-12` — enum
  `vivierEffetDensifiantSchema = ["densifie","reduit","stable","inconnu"]`;
  `:63` default `.default("inconnu")`.
- `packages/radar-domain/src/signals/b-prime.ts:18` — `effetDensifiant:
  "inconnu"` (literal type: B′ NEVER qualifies the effect; always `inconnu`).
- Criterion proof in the UI: `ui/src/lib/components/sources-map/
  SourceConsole.svelte:208` — "Ne qualifie pas l'effet densifiant ; delta
  ancien↔nouveau requis."
- **Finding:** the field exists (`effet_densifiant`), but its `"inconnu"`
  value (Vivier default and B′ invariant) is **UNKNOWN**, never N-A.
  COMPLETE requires the computed grid delta, which this field does not
  carry today.

---

### KPI 12 — Lot ↔ zone assignment

- **COMPLETE**: lot **joined to a zone**, join provenance served
  (`zoneCode` + `zoneJoin ∈ {"code","centroid"}`).
- **PROVEN N-A**: **0 lot in the zone**, proven by a replayable
  role/cadastre query (aligned with `SPEC_PALIER_RESOLUTION.md` §3, zone 2:
  "lot-zone coherence N-A = 0 lot in the zone"). **Anti-double-counting
  boundary**: immo records the SERVED N-A citing the geo source; geo attests
  the reproducible source-absence.
- **UNKNOWN**: zone unresolved **without** proof (`ZoneVersionProvider`
  returns `null` → score 0 — this is a join UNKNOWN, not an N-A).

**MAPPING graph field:**
- **NO DEDICATED IMMO GRAPH FIELD.** Assignment is a **geo join** computed on
  the fly, exposed as served geo props:
  `api/src/routes/geo-collections.ts:60-61` — `zoneCode`, `zoneJoin` ("code"
  = zone code carried by the lot | "centroid" = lot centroid inside the zone
  polygon).
- Immo provider: `api/src/routes/geo-lots.ts:65-68` `ZoneVersionProvider(noLot,
  citySlug) → ZoneVersionInput | null`; `:62` "In production without
  `lot_zone_resolution`: returns null → score 0".
- Enrichment: `api/src/services/geo/lot-zone-enrichment.ts` (lot↔zone join).

---

### KPI 13 — Zoning norms folded to the lot

- **COMPLETE**: **≥ 1** norm value served (finite number / real text) folded
  to the lot.
- **PROVEN N-A**: muni **without grid / without structural regulation** —
  norm stock exhausted and **traced** (aligned with owner "5 Regulation / 3
  Norms / 6 Usage-dom: without grid / without structural regulation — stock
  exhausted and traced", `SPEC_PALIER_RESOLUTION.md` §2 — relay only,
  unverified against main).
- **UNKNOWN**: no value served **without** proof of stock exhaustion.

**Granularity gap in main code — not covered per-KPI:** `geoCellFor`
(`ui/src/lib/palier/palier-matrix-client.ts:312-317`) maps KPI 13, 15, 16, 17
to a single bulk `lotFields` state. The per-KPI criterion above is therefore
not individually reflected in main code. The gap is assumed as-is; this spec
keeps one criterion per KPI and marks the per-KPI code status `not covered`.

**MAPPING graph field:**
- **NO IMMO GRAPH FIELD.** Norms are **folded to the lot by geo**, measured
  via `LOT_NORM_VALUE_KEYS` (served geo props):
  `api/src/services/geo/lot-fields-coverage.ts:37-45` —
  `hauteur_max_value`, `densite_value`, `frontage_min_value`,
  `superficie_min_value`, `marge_avant_min_value`, `marge_laterale_min_value`,
  `marge_arriere_min_value`. Presence = **at least ONE** non-null value
  (`:141`).
- Norm-zone source: `qc-zonage-norms-<slug>` (`geo-collections.ts:58`).
- UI render (norms ≠ real values): `ui/src/lib/components/maps/
  lot-fiche-utils.ts:333-343` — "VERBATIM — never an invented value; these
  GRID NORMS are distinct from the real facade/surface".

---

### KPI 14 — Lots (immo-lots)

- **COMPLETE**: lot **served** (real cadastral identity `noLot`).
- **PROVEN N-A**: **reproducible attested source-absence** (the role /
  cadastre carries no lot for this perimeter) — **boundary §4**: immo
  records the SERVED N-A citing geo/role/cadastre; geo attests the
  source-absence. **No double counting.**
- **UNKNOWN**: no lot served **without** a source-absence attestation.

**Code status on main — not covered:** `ui/src/lib/palier/palier-matrix-client.ts:273`
forces `kpi14` to `unknown` permanently (source `"structurel"`). It can never
return COMPLETE or N-A. The COMPLETE / N-A criteria above therefore have **no
equivalent in main code** and are marked `not covered` (normative).

**MAPPING graph field:**
- **`noLot`** — immo graph field:
  `packages/radar-domain/src/schemas/ontology/entities.ts:176` —
  `OntoLot.noLot: z.string().min(1)` (authoritative cadastre key, NO_LOT).
- Served geo data: `qc-lots-<slug>` (`geo-lots.ts:21` `noLot`;
  `lots-client.ts:27,436` `LotProperties.noLot`). "Served lots" denominator =
  exact `numberMatched` (`lot-fields-coverage.ts:9,82`).

**Canonical population (conductor + geo-archi decision) = (B)
`OntoLot.noLot`** (SERVED lot entity, `qc-lots` coverage). **COMPLETE** =
present + served `OntoLot.noLot`. **N-A** = cadastre source-absence
attestation (see `CONTRAT_ATTESTATION_ABSENCE_SOURCE`, PR #461 — **merge
order: this spec first, PR #461 second**; see §5). **Measured via the Lot
entity dump / `qc-lots`, NOT the `DesignationEvent` dump.** **(A)
`no_lot@DesignationEvent`** = **event** axis (event → lot assignment) →
**KPI 12 (assignment) / recall**, **NEVER** measured under 14 (semantic
drift). **INVARIANT**: same population on both sides (COMPLETE / N-A /
attestation), never a proxy. **CAVEAT**: `OntoLot` unpopulated on the
cohort → **UNKNOWN**, never (A).

**Axis (A) status on main — not covered:** `OntoDesignationEvent`
(`entities.ts:120-133`) carries no `no_lot` field. The (A) axis does not exist
in main and is not claimed as implemented; it is retained here only to forbid
proxy misuse.

---

### KPI 15 — Surface (real lot surface)

- **COMPLETE**: real surface served (finite number **> 0**).
- **PROVEN N-A**: **boundary §4** — attested source-absence (role RL0302A
  does not carry the surface, and public geometry is absent/non-polygon) via
  replayable query; immo cites the geo source.
- **UNKNOWN**: `superficieM2: null` **without** attestation.

**Granularity gap in main code — not covered per-KPI:** grouped under the
bulk `lotFields` state with KPI 13, 16, 17 (`palier-matrix-client.ts:312-317`).

**MAPPING graph field:**
- **`surface_m2`** (served geo prop) → surfaced in immo as
  **`superficieM2`**:
  - measurement: `api/src/services/geo/lot-fields-coverage.ts:49,136` —
    `surface_m2` "real lot area (finite number > 0)".
  - UI client: `ui/src/lib/maps/lots-client.ts:87,500-502` — `superficieM2` ←
    `superficieM2 | surface_m2`.
  - lots route: `api/src/routes/geo-lots.ts:23` — `superficieM2` **computed
    from GeoJSON geometry** (lightweight MRNF cadastre, polygon); "Role
    surfaces (RL0302A) are not available in this stream"; `null` when
    geometry absent/non-polygon.
  - scoring: `api/src/services/scoring/lot-potential.ts:82-83`
    `LotVersionInput.superficieM2: number | null`.
- **Finding:** **NO IMMO GRAPH FIELD** in the ontology — this is a served geo
  prop (`surface_m2`), computed geometrically on the geo/route side,
  consumed by immo. Boundary §4 applies.

---

### KPI 16 — Postal code

- **COMPLETE**: `code_postal` (FSA) served, non-empty string.
- **PROVEN N-A**: **boundary §4** — the role/source addresses carry no
  postal code for this lot, attested by a replayable query; immo cites the
  geo source.
- **UNKNOWN**: empty/absent `code_postal` **without** attestation.

**Granularity gap in main code — not covered per-KPI:** grouped under the
bulk `lotFields` state with KPI 13, 15, 17 (`palier-matrix-client.ts:312-317`).

**MAPPING graph field:**
- **`code_postal`** (served geo prop, FSA) → **`codePostal`**:
  - measurement: `api/src/services/geo/lot-fields-coverage.ts:54,140` —
    `code_postal` "non-empty string (FSA)".
  - UI client: `ui/src/lib/maps/lots-client.ts:73,514` — `codePostal` ←
    `code_postal`.
  - UI render: `ui/src/lib/components/maps/CadastreMapView.svelte:359`
    `data-testid="lot-detail-code-postal"`.
- **Finding:** **NO IMMO GRAPH FIELD** in the ontology
  (`OntoLot`/`OntoAdresse` carry no `codePostal`). This is a **served geo
  prop** on `qc-lots-<slug>`, consumed by immo. See §3 (CP scope).

---

### KPI 17 — Address

- **COMPLETE**: `adresse` (civic) served, non-empty string.
- **PROVEN N-A**: **boundary §4** — "the role-evaluation carries no civic
  address for this lot" (geo-side owner example, `SPEC_PALIER_RESOLUTION.md`
  §4 — relay only, unverified against main) → replayable `<source>` query;
  immo cites the geo source.
- **UNKNOWN**: empty/absent address **without** attestation.

**Granularity gap in main code — not covered per-KPI:** grouped under the
bulk `lotFields` state with KPI 13, 15, 16 (`palier-matrix-client.ts:312-317`).

**MAPPING graph field:**
- **TWO distinct bearers** (do not confuse):
  1. **served geo prop `adresse`** (address folded to the lot): measurement
     `lot-fields-coverage.ts:53,139`; client `lots-client.ts:67,506`.
  2. **immo graph field `adresseComplete`**: `entities.ts:192` —
     `OntoAdresse.adresseComplete: z.string().min(1)` (registry
     `adresses_qc`, `idAdresse` provincial key, `LOCATED_AT` `lotIds`
     projection).
- **Finding:** the KPI 17 SERVED value measured on the lot-coverage side is
  the **geo `adresse`** prop; the immo ontology additionally carries an
  `OntoAdresse` entity (registry). N-A falls under boundary §4
  (role/addresses source-absence).

---

### KPI 18 & 19 — TOD (transit-oriented development)

- **COMPLETE**: TOD membership served (lot inside a documented TOD perimeter).
- **PROVEN N-A**: **documented out-of-scope TOD** (immo-side; geo attests the
  membership data when required). Owner verbatim
  (`SPEC_PALIER_RESOLUTION.md` §2 — relay only, unverified against main):
  "TOD (18/19): **out of perimeter** of documented TOD (immo-side; geo
  attests the membership data when required)."
- **UNKNOWN**: absent `tod`/`inTod` **without** documented perimeter. The
  **default `inTod = false` ≠ N-A** ("false if unknown — never invented",
  `lot-potential.ts:109`).

**MAPPING graph field:**
- **NO IMMO GRAPH FIELD.** TOD is a **geo layer/prop**:
  - layer: geo data **`qc-tod-<slug>`** —
    `api/src/routes/source-coverage.ts:320` (`id.startsWith("qc-tod-")`),
    `:971-974` ("served" = `qc-tod-<slug>` collection in the LIVE listing;
    otherwise `absent`).
  - lot prop: `api/src/routes/geo-collections.ts:67-69` — `tod` boolean
    "ONLY if the lots source already carries the data (`tod`/`inTod`/
    `in_tod`). **Never fabricated: today's live data has no TOD perimeter →
    field absent.**"
  - client: `ui/src/lib/maps/lots-client.ts:52,486` — `tod?` ←
    `[tod, inTod, in_tod]`.
  - scoring: `api/src/services/scoring/lot-potential.ts:106-109,238` — `inTod`
    (+1.0 bonus), `false` default, "never invented".
- **Finding:** GEO-SPATIAL KPI (TOD perimeter = geo geometry), **not** a
  field of the immo graph. See §3 (TOD scope).

---

### KPI 20 — Recall (+ precision) v3.4

- **COMPLETE**: recall measured **with its precision** and `over_split` per
  group, per the frozen contract (recall = Σ matched / 85; honest cap 81/85).
- **PROVEN N-A**: **0 reference events on the ODJ** → **null immo
  denominator**. Owner (`SPEC_PALIER_RESOLUTION.md` §3 — relay only,
  unverified against main): "20 Recall-v3.4: N-A if 0 reference events on the
  ODJ (null immo denominator)".
- **UNKNOWN**: recall unmeasured while ≥ 1 reference event exists.

**Reference contract (FROZEN per its own branch, not amended here;
UNVERIFIED — absent from `origin/main`, lives on `spec/recall-semantics`):**
`docs/spec/CONTRAT_MESURE_RECALL_SET.md` (SHA `2335a7d`) —
- exact identity key `(muni, source_url_norm, date_iso, crosswalked_type)` (§1);
- **fixed denominator = 85 immo DesignationEvents** (§2, §3.2);
- **recall and precision reported TOGETHER** — never recall alone (§4);
- type via crosswalk `b9c121d` (living on `spec/crosswalk-taxonomie`,
  also unverified until merged).

**MAPPING graph field:** N/A "field" — this is a **join measure**, not an
attribute. The denominator covers **immo DesignationEvents** (graph entity
`OntoDesignationEvent`, cf. `entities.ts`), counted per the contract.

---

## §3 — Scope resolution: CP (16) and TOD (18/19)

Question: do these KPIs have a **field in the immo graph**?

| KPI | Immo graph field? | Where the data lives | Nature |
|---|---|---|---|
| **16 Postal code** | **NO** (absent from `entities.ts`) | served geo prop `code_postal` (FSA) on `qc-lots-<slug>`; surfaced as `codePostal` (`lots-client.ts:73`) | **Served geo attribute** (role/source addresses), boundary §4 |
| **18/19 TOD** | **NO** (absent from `entities.ts`) | geo layer `qc-tod-<slug>` + lot prop `tod`/`inTod`/`in_tod` | **GEO-SPATIAL KPI** (perimeter = geometry, computed geo-side) |

**Ruling (code-grounded):**

- **TOD (18/19) = GEO-SPATIAL KPI, computed geo-side, OUT of the immo
  graph.** The code is explicit: the perimeter is the `qc-tod-<slug>`
  geographic data (`source-coverage.ts:971`), and the lot `tod` prop is
  served only when the lots source already carries it, **never fabricated**
  (`geo-collections.ts:67-69`). Immo owns NO TOD graph field and must not
  fabricate one. N-A = "documented out of TOD perimeter" ATTESTED geo-side
  (owner §2, relay only). **The code RULES: geo-spatial, not a missing field
  to populate immo-side.**

- **CP (16) = served geo attribute, OUT of the immo graph.** `code_postal`
  is served by geo on the lots data and consumed by immo (measurement + UI);
  it does not exist in the immo ontology. It is not a geo-spatial
  computation (it is a role/addresses attribute) → falls under **boundary
  §4** (immo records the SERVED N-A citing geo; geo attests the
  source-absence). **Scope note — UNVERIFIED until geo-archi/conductor
  confirms**: persist `codePostal` in the immo graph (`OntoLot`/
  `OntoAdresse`) or stay on **served-geo consumption**? The code alone shows
  served-geo consumption but does not say whether immo persistence is a
  target; to be decided owner/geo-archi.

---

## §4 — Summary table (KPI → field → N-A criterion)

| KPI | Real field / bearer (`file:line`) | Immo graph field? | PROVEN N-A criterion (owner-aligned) |
|---|---|---|---|
| **7 Densifying effect** | `vivier-v2.ts:6-12,63` `effet_densifiant` (default `inconnu`); `b-prime.ts:18` (`inconnu` invariant) | yes (value ≠ COMPLETE) | 0 public notice + 0 MRC certificate 137.3, no EEV, traced. **Code: KPI07 always `na` on main — `not covered`** |
| **12 Lot↔zone** | `geo-collections.ts:60-61` `zoneCode`/`zoneJoin`; `geo-lots.ts:65` `ZoneVersionProvider` | **no** (geo join) | 0 lot in the zone, replayable role/cadastre query (boundary §4) |
| **13 Folded norms** | `lot-fields-coverage.ts:37-45` `LOT_NORM_VALUE_KEYS` | **no** (geo prop) | muni without grid/structural regulation, stock exhausted + traced. **Code: bulk `lotFields` state — per-KPI `not covered`** |
| **14 Lots** | `entities.ts:176` `OntoLot.noLot` | **YES** `noLot` | reproducible role/cadastre attested source-absence (boundary §4). **Code: KPI14 always `unknown` on main — `not covered`** |
| **15 Surface** | `lot-fields-coverage.ts:49` `surface_m2` → `lots-client.ts:87` `superficieM2`; `geo-lots.ts:23` (geometry calc) | **no** (geo prop) | attested source-absence (RL0302A + absent geometry) (boundary §4). **Code: bulk state — per-KPI `not covered`** |
| **16 Postal code** | `lot-fields-coverage.ts:54` `code_postal` → `lots-client.ts:73` `codePostal` | **no** (geo prop, ⚠ §3) | attested source-absence (role/addresses without CP) (boundary §4). **Code: bulk state — per-KPI `not covered`** |
| **17 Address** | geo prop `adresse` (`lot-fields-coverage.ts:53`) **+** `entities.ts:192` `OntoAdresse.adresseComplete` | geo prop **and** `OntoAdresse` entity | attested source-absence (role without civic address) (boundary §4). **Code: bulk state — per-KPI `not covered`** |
| **18/19 TOD** | geo layer `qc-tod-<slug>` (`source-coverage.ts:320,971`); prop `tod` (`geo-collections.ts:67-69`) | **no** (geo-spatial) | documented out of TOD perimeter, geo-attested (owner §2, relay only) |
| **20 Recall v3.4** | `CONTRAT_MESURE_RECALL_SET.md` (`2335a7d`, **unverified** — absent from main), denom. 85 | measure (DesignationEvent) | 0 reference events on the ODJ (null immo denominator) |

---

## §5 — OPEN (owner / geo-archi / conductor decisions)

1. **RESOLVED (geo-archi/conductor) — CP (16):** **served-geo consumption
   confirmed** (`code_postal` on `qc-lots-<slug>`); immo **persistence**
   (`OntoLot`/`OntoAdresse`) is **NOT required** by the contract.
2. **SCOPE — TOD (18/19):** confirm TOD stays **geo-spatial geo-side** (this
   document's position, grounded on `qc-tod-<slug>` +
   `geo-collections.ts:67-69`) and that immo has **no** TOD field to
   populate. The code RULES in this direction; owner confirmation required to
   freeze.
3. **UNVERIFIED — Canonical grid:** grid =
   `SPEC_PALIER_OWNERSHIP.md` §2/§3 (**numbering confirmed**; immo produces
   **14** + **`OntoAdresse` 17**; **12,13,15,16,17,18,19** geo-served). The
   file is **absent from `origin/main`**; the owner framing stays relayed by
   `SPEC_PALIER_RESOLUTION.md` §2/§3/§4 (geo-side) until the canonical copy
   is physically in the checkout. The earlier "RESOLVED" wording overstated
   this; corrected to UNVERIFIED.
4. **RESOLVED (geo-archi/conductor) — KPI 7 COMPLETE (grid delta):**
   COMPLETE = **`4a-grid-delta`** artefact (old↔new grid delta), **NOT** the
   `effet_densifiant = inconnu` field (B′/Vivier default, stays **UNKNOWN**).
   **Code gap:** main has no such artefact; the criterion is `not covered`
   by main (KPI07 always `na` — see §2).
5. **PENDING — Boundary §4 (14–17), source-absence attestation:** the
   validity form (authoritative source + replayable query + result + date) is
   **drafted** in `docs/spec/CONTRAT_ATTESTATION_ABSENCE_SOURCE.md` (PR #461,
   **draft — merge order: this spec first, PR #461 second**). **Residual
   TBD**: geo (LOT/ZONES) appends the **exact concrete query** + **dataset
   version** per KPI (does not alter the validity form).
6. **Recall (20):** the `2335a7d` contract freezes the denominator at **85**
   (**unverified — absent from `origin/main`**); each muni's ODJ must expose
   its local immo denominator to distinguish N-A (null denominator) from
   UNKNOWN (unmeasured) at cell level.
