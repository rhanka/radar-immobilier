import { expect as baseExpect, seed, test } from "./fixtures";
const expect = baseExpect.configure({ timeout: 1800 });

test("metadata: period relevance filters exclusions and city keep exact counts and URLs", async ({ page, network }) => {
  page.setDefaultTimeout(1800);
  await page.goto("/geo/region/quebec?mode=signal&filter.period=all&filter.zonage=1&filter.residentiel=1&filter.precoce=1&filter.excludePiia=1&filter.excludeDerogations=1");
  const total = page.getByText(new RegExp(`${seed.signals.length} signaux · 1 ville`));
  await expect(total).toBeVisible();
  expect(network.filter((r) => r.url.includes("coherent-city"))).toHaveLength(0);
  const metadata = network.filter((r) => r.url.includes("by-city"));
  expect(metadata.length).toBeGreaterThan(0);
  expect(metadata.every((r) => new URL(r.url).searchParams.get("contract") === "metadata-v2")).toBe(true);

  const period = page.getByRole("button", { name: /^Période des signaux/ });
  await period.click();
  await page.getByRole("option", { name: "Dernière semaine", exact: true }).click();
  await expect(page).toHaveURL(/filter.period=7d/);
  // Seeded unknown dates are excluded from bounded periods.
  await expect(page.getByText("0 signaux · 0 villes", { exact: true })).toBeVisible();
  await period.click();
  await page.getByRole("option", { name: "Illimité", exact: true }).click();
  await expect.poll(() => new URL(page.url()).searchParams.get("filter.period")).toBeNull();
  await expect(total).toBeVisible();

  await page.getByTestId("classement-filter-trigger").click();
  const relevance = page.getByTestId("classement-filter-panel");
  const pertinentBox = relevance.getByRole("checkbox", { name: "Pertinent", exact: true });
  const pertinentRow = relevance.locator(".classement-row").filter({
    has: page.getByRole("checkbox", { name: "Pertinent", exact: true }),
  });
  // Derive the pertinent count from the current state — class-feedback may
  // have reclassified a signal to a_surveiller, so the count is not fixed.
  const pertinentText = await pertinentRow.textContent();
  const pertinentCount = Number.parseInt(pertinentText?.match(/\d+/)?.[0] ?? "0", 10);
  await expect(pertinentRow).toHaveText(new RegExp(`Pertinent\\s*${pertinentCount}`));
  await pertinentBox.click();
  await expect(page).toHaveURL(/filter.classement=/);
  // Relevance counters ignore the selected class set.
  await expect(pertinentRow).toHaveText(new RegExp(`Pertinent\\s*${pertinentCount}`));
  const remaining = seed.signals.length - pertinentCount;
  if (remaining === 0) {
    await expect(page.getByText("0 signaux · 0 villes", { exact: true })).toBeVisible();
  } else if (remaining === 1) {
    await expect(page.getByText("1 signal · 1 ville", { exact: true })).toBeVisible();
  } else {
    await expect(page.getByText(`${remaining} signaux · 1 ville`, { exact: true })).toBeVisible();
  }
  await pertinentBox.click();
  await expect(total).toBeVisible();
  await page.getByTestId("classement-filter-trigger").click();
  await expect(relevance).not.toBeVisible();

  await page.getByTestId("filtre-trigger").click();
  const filters = page.getByTestId("filtre-panel");
  for (const [label, key] of [["Zonage", "zonage"], ["Résidentiel", "residentiel"], ["Précoce", "precoce"],
    ["Exclure PIIA sans projet résidentiel", "excludePiia"], ["Exclure dérogations mineures", "excludeDerogations"]]) {
    const checkbox = filters.getByRole("checkbox", { name: label, exact: true });
    await checkbox.click();
    await expect.poll(() => new URL(page.url()).searchParams.has(`filter.${key}`)).toBe(false);
    await expect(total).toBeVisible();
    await checkbox.click();
    await expect.poll(() => new URL(page.url()).searchParams.get(`filter.${key}`)).toBe("1");
    await expect(total).toBeVisible();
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
