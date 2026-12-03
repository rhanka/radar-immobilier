# Move the Radar decision pages before the freeze

The Radar API serves the old artifact host and its reader access flow. When the API stops, links to that host stop working. The proposed destination is `https://pages.sent-tech.ca/immo/`. All destination paths below are proposals. No release or redirect has been published by this lane.

## Reader-facing inventory

Sizes are file bytes as of 3 December 2026, Montréal. `chaperon/` in this section means `/home/antoinefa/src/radar-immobilier/tmp/couts-2026-11/.scratch/chaperon/`. “Offline” describes opening the page. Outbound evidence links may still need network access.

| Dossier and publication record | Source and size | Offline dependencies and links to change | Proposed path under `/immo/` |
| --- | --- | --- | --- |
| Chaperon Immobilier v2. Publication recorded on 15 November in the brief and cost report. The supplied v2 page itself is dated 16 November. [Old reader URL](https://3ad36a97-46aa-4124-ac45-1cbf09b8bfae.pages.immo.sent-tech.ca/) | `chaperon/release-v2/`. HTML 34,888 B, JS 1,352 B, layout CSS 4,780 B. Author notes 10,093 B. | Original requires two stylesheets served by the Radar API. The prepared bundle loads both locally. The LotAI link now targets its proposed sibling. | `chaperon-v2/` |
| Chaperon Immobilier v1, frozen historical edition dated 15 November. Old permalink · `unverified`. Neither `release/NOTES.md` nor the v2 notes give a separate URL for v1. | `chaperon/release/`. HTML 12,287 B, JS 1,352 B, CSS 4,204 B. Author notes 2,145 B. | Original requires the same two root-relative kit stylesheets. If this edition is migrated, vendor both, use relative paths and keep the historical edition distinct. Ask the artifact owner for its old mapping. | `chaperon-v1/` |
| LotAI decision report. Publication recorded in the freeze brief. [Old reader URL](https://3e8d9868-bf48-4763-9f90-8a877c64493c.pages.immo.sent-tech.ca/) | `chaperon/lotai/benchmark-lotai.html`, 9,740,728 B (9.3 MiB). The tracked `docs/reports/benchmark-lotai-dossier-decision-2026-11-03.html` is byte-identical. | Prepared [static archive](migration/lotai.zip). The 41 reader files total 7,440,689 B. The largest is `index.html` at 548,723 B. The archive is 6,376,470 B, SHA-256 `10446d8226e8636483ce924ff73eb813ab9d14cf9678925f607d09fbe18fa475`. Local paths and personal labels were cleaned up. The page opens offline and retains historical API citations. | `lotai/` |

On 3 December, anonymous HEAD requests to both known legacy URLs returned HTTP 303 to `/__reader/start`. That confirms a reader entry point. It does not identify the served edition or grant access to its contents. Preserve the intended readership on the destination and on any staging preview.

## Other checked-in decision pages

Paths are relative to this worktree. The publication state on `pages.immo.sent-tech.ca` is **`unverified` for each row**. None has been bundled. The tracked LotAI page is counted once above.

| Source | Bytes | Offline and link handling | Proposed path under `/immo/` |
| --- | ---: | --- | --- |
| `docs/spec/reports/dossier-m1-refresh/decision-focus.html` | 2,498 | Yes. Inline layout, no links or external fetches. The existing fixed-width drawing scrolls horizontally. | `m1-refresh/` |
| `docs/spec/reports/dossier-retours-steve/decision-focus.html` | 668,969 | Yes. No external load at open. GitHub and Svelte Flow links are outbound. The Radar API routes in the diagram are labels. No old host rewrite identified. | `retours-usage/` |
| `docs/spec/reports/dossier-villes-ecart/decision-focus.html` | 589,488 | Yes. No external load at open. Preserve GitHub evidence links and Svelte Flow attribution. No old host rewrite identified. | `villes-ecart/` |
| `docs/spec/reports/dossier-artefacts-ui/DOSSIER-DECISION.html` | 1,803,265 | Yes. No external load at open. Keep citations and architectural API examples. Its sibling README records publication on another host. | `artefacts-ui/` |

The `focus/index.html` files in the reader-feedback and city-discrepancy source directories are build inputs of 369 B and 311 B. Each points to `/main.js`. Use the compiled `decision-focus.html` in the table. It already contains the runtime.

## Prepared Chaperon bundle

[Download the staged archive](migration/chaperon-v2/chaperon-v2.zip). It is 84,677 B. Extract its five root files directly into `/immo/chaperon-v2/`. The extracted size is 689,666 B. Archive SHA-256 is `8f90b3f42ea1c6b1d17bf1505139a99fd827cdfd3b40ad1506cc842d09e5bf0d`.

- The release HTML, layout CSS and clipboard JS are the reader payload. The two additional files are the checked-in, hash-pinned `sent-tech.css` and `components.css`. Their hashes match the two URLs in the release HTML. Source and digests are in the [kit manifest](../../../../api/src/artifacts/design-assets/README.md). Neither stylesheet imports another resource.
- To rebuild, take those five files, replace the two `/__artifacts/design/…` URLs with `./sent-tech.css` and `./components.css`, and replace the absolute LotAI URL with `../lotai/`. The release HTML already has the real LotAI URL although the author notes still mention a placeholder.
- Use the role names in the response example and review footer. These two edits remove the historical reviewer first names. All options, prices and figures are preserved. Leave `NOTES.md` out of the reader payload. Place the five files at the archive root, with no build directories, working notes or extra metadata.
- The v2 HTML has no embedded files, contact details or form destination. The JS only copies or selects the answer locally. A scan of the supplied HTML, JS, CSS and notes found no email address, private-key header or common credential-token pattern. The bundle introduces no client personal data. The authenticated live payload was not retrieved.

## Prepared LotAI bundle

Upload [lotai.zip](migration/lotai.zip) with `index.html` at the archive root. The 40 original JPEGs are stored byte for byte under `images/` and referenced by relative paths. The bundle fits the stated limits of 4 MiB per extracted file, 16 MiB per upload and 120 files. The two original HTML sources share SHA-256 `f8fa750069c3f07749db9321137483a97a227e3d29607901513e251396d7f958`.

- Absolute local references now show repository-relative paths or evidence filenames. Personal labels for the client’s historical tools and calibration use Chaperon Immobilier. Archival file identifiers and the Radar/Geo API citations remain as evidence. The report has no link back to the Chaperon dossier. A text scan found no email address, private-key header or common credential-token pattern.
- The HTML is served as one document with its CSP in the head and same-origin image loading enabled. Headless Chromium decoded all 40 JPEGs and opened the figure dialog at 1,280 px and 360 px, both from the extracted folder and through a local HTTP server with the destination CSP. The checks found zero failed requests, external requests or console errors.
- To rebuild from `migration/`, run `node tools/split-inline-assets.mjs "$SOURCE_HTML" lotai --lotai`, using the source listed above. Then run `TZ=UTC zip -X -D ../lotai.zip index.html images/*` from `lotai/` with a fresh archive path. Two fresh runs produced identical ZIP bytes.

## Cutover sequence for the operators

1. **Sentropic Pages operator.** Supply the approved publishing mechanism and confirm destination access policy and support for directory-index URLs. The mechanism for `pages.sent-tech.ca` is **`missing source`**. The conductor has requested it from Sentropic.
2. **Artifact owner.** Confirm the edition behind the known Chaperon URL, the frozen v1 mapping and the expected readers. Select which inventory-only dossiers should move. The prepared LotAI bundle is intended for the owner and Chaperon Immobilier.
3. **Pages operator.** Stage the reviewed LotAI page, then the extracted Chaperon files and the freeze page. From a clean browser session, test intended and unauthorised access. Follow the Chaperon-to-LotAI link. Confirm that styles, evidence and the reply control work while requests to the Radar hosts are blocked.
4. **Conductor.** Hand over the verified new URLs before the Radar API stops. If old bookmarks must survive, arrange redirects on infrastructure that runs independently of Radar. If redirects are unavailable, distribute the replacement links while the old reader is still accessible. Keep the old route available until the new reader passes the checks.
