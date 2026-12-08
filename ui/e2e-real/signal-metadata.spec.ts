import { expect as baseExpect, seed, test } from "./fixtures";
const expect = baseExpect.configure({ timeout: 1800 });

/** Rail total line for a count pair (SignauxRail: singular signal/ville at 1). */
function totalLine(signals: number, cities: number): string {
  return `${signals} ${signals !== 1 ? "signaux" : "signal"} · ${cities} ville${cities !== 1 ? "s" : ""}`;
}

/** Parse the rail total line "N signaux · M villes". */
function parseTotal(raw: string): { signals: number; cities: number } {
  const match = raw.match(/(\d+)\s+signaux?\s*·\s*(\d+)\s+villes?/);
  if (!match) throw new Error(`total line not parseable: ${JSON.stringify(raw)}`);
  return { signals: Number.parseInt(match[1]!, 10), cities: Number.parseInt(match[2]!, 10) };
}

test("metadata: period relevance filters exclusions and city keep exact counts and URLs", async ({ page, network }) => {
  page.setDefaultTimeout(1800);
  await page.goto("/geo/region/quebec?mode=signal&filter.period=all&filter.zonage=1&filter.residentiel=1&filter.precoce=1&filter.excludePiia=1&filter.excludeDerogations=1");
  // Order-independent baseline: earlier specs (class-feedback) may have
  // reclassified seeded signals, so never assume seed.signals.length.
  // Read the actual total from the UI and assert relative changes only.
  // The count line is split across spans (SignauxRail count slot), so a
  // getByText regex never matches it; anchor on the container instead and
  // assert its normalized text (toHaveText stitches the fragments).
  const totalAnchor = page.getByTestId("rail-global-count");
  // First paint waits for the rail data (loading state first); later steps keep the short timeout.
  await expect(totalAnchor).toHaveText(/\d+\s+signaux?\s*·\s*\d+\s+villes?/, { timeout: 15000 });
  await expect(totalAnchor).toBeVisible();
  const baseline = parseTotal((await totalAnchor.textContent()) ?? "");
  // Guard: an empty or multi-city baseline would make the relative checks vacuous.
  expect(baseline.signals).toBeGreaterThan(0);
  expect(baseline.signals).toBeLessThanOrEqual(seed.signals.length);
  expect(baseline.cities).toBe(1);
  const total = totalAnchor;
  const baselineLine = totalLine(baseline.signals, baseline.cities);
  const expectTotalLine = async (line: string) => {
    await expect(total).toHaveText(line);
    await expect(total).toBeVisible();
  };
  const expectTotal = () => expectTotalLine(baselineLine);
  await expectTotal();
  expect(network.filter((r) => r.url.includes("coherent-city"))).toHaveLength(0);
  const metadata = network.filter((r) => r.url.includes("by-city"));
  expect(metadata.length).toBeGreaterThan(0);
  expect(metadata.every((r) => new URL(r.url).searchParams.get("contract") === "metadata-v2")).toBe(true);

  const period = page.getByRole("button", { name: /^Période des signaux/ });
  await period.click();
  await page.getByRole("option", { name: "Dernière semaine", exact: true }).click();
  await expect(page).toHaveURL(/filter.period=7d/);
  // Seeded unknown dates are excluded from bounded periods.
  await expectTotalLine("0 signaux · 0 villes");
  await period.click();
  await page.getByRole("option", { name: "Illimité", exact: true }).click();
  await expect.poll(() => new URL(page.url()).searchParams.get("filter.period")).toBeNull();
  await expectTotal();

  await page.getByTestId("classement-filter-trigger").click();
  const relevance = page.getByTestId("classement-filter-panel");
  const pertinentBox = relevance.getByRole("checkbox", { name: "Pertinent", exact: true });
  // Snapshot every visible relevance counter before acting: earlier specs
  // may have moved signals between classes, so counts are baseline-relative.
  const classRow = (name: string) =>
    relevance.locator(".classement-row").filter({ has: page.getByRole("checkbox", { name, exact: true }) });
  const countsBefore = new Map<string, number>();
  for (const name of ["Pertinent", "À surveiller", "Non classé", "Écarté"]) {
    const row = classRow(name);
    if ((await row.count()) === 0) continue;
    const raw = (await row.textContent()) ?? "";
    countsBefore.set(name, Number.parseInt(raw.match(/\d+/)?.[0] ?? "0", 10));
  }
  // The Pertinent row must exist: a missing row would make the relative checks vacuous.
  expect(countsBefore.has("Pertinent")).toBe(true);
  const pertinentCount = countsBefore.get("Pertinent") ?? 0;
  await pertinentBox.click();
  await expect(page).toHaveURL(/filter.classement=/);
  // Relevance counters ignore the selected class set.
  for (const [name, count] of countsBefore) {
    await expect(classRow(name)).toHaveText(new RegExp(`${name}\\s*${count}`));
  }
  const remaining = baseline.signals - pertinentCount;
  const expectedLine = remaining === 0 ? "0 signaux · 0 villes" : totalLine(remaining, baseline.cities);
  await expectTotalLine(expectedLine);
  await pertinentBox.click();
  await expectTotal();
  await page.getByTestId("classement-filter-trigger").click();
  await expect(relevance).not.toBeVisible();

  await page.getByTestId("filtre-trigger").click();
  const filters = page.getByTestId("filtre-panel");
  for (const [label, key] of [["Zonage", "zonage"], ["Résidentiel", "residentiel"], ["Précoce", "precoce"],
    ["Exclure PIIA sans projet résidentiel", "excludePiia"], ["Exclure dérogations mineures", "excludeDerogations"]]) {
    const checkbox = filters.getByRole("checkbox", { name: label, exact: true });
    await checkbox.click();
    await expect.poll(() => new URL(page.url()).searchParams.has(`filter.${key}`)).toBe(false);
    await expectTotal();
    await checkbox.click();
    await expect.poll(() => new URL(page.url()).searchParams.get(`filter.${key}`)).toBe("1");
    await expectTotal();
  }
  await page.getByTestId("filtre-trigger").click();
  const urlBeforeCity = new URL(page.url());
  const countsBeforeCity = await total.textContent();
  const cityResponse = page.waitForResponse((r) => r.url().includes("coherent-city") && r.status() === 200, { timeout: 1800 });
  await page.getByRole("button", { name: /Salaberry-de-Valleyfield/ }).first().click();
  await cityResponse;
  await expect(page).toHaveURL(new RegExp(`/geo/city/${seed.city}`));
  await expect(total).toHaveText(countsBeforeCity!);
  const urlAfterCity = new URL(page.url());
  expect(urlAfterCity.searchParams.get("filter.period")).toBe(urlBeforeCity.searchParams.get("filter.period"));
  expect(network.some((r) => r.url.includes("coherent-city") && r.status === 200)).toBe(true);
});
