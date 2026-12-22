import { describe, expect, it } from "vitest";

import { pdfToTextTimeoutMs } from "./refresh-pv.js";

// Defaults as read by main() from REFRESH_PDFTOTEXT_* (refresh-pv.ts runOptions).
const defaults = { floorMs: 30_000, floorBytes: 5_000_000, msPerMB: 1_000, ceilingMs: 300_000 };

describe("pdfToTextTimeoutMs", () => {
  it("keeps the floor for small documents", () => {
    expect(pdfToTextTimeoutMs(0, defaults)).toBe(30_000);
    expect(pdfToTextTimeoutMs(1_000_000, defaults)).toBe(30_000);
    expect(pdfToTextTimeoutMs(5_000_000, defaults)).toBe(30_000);
  });

  it("scales linearly above the floor", () => {
    // 6 MB -> 30 s + 1 MB x 1000 ms/MB
    expect(pdfToTextTimeoutMs(6_000_000, defaults)).toBe(31_000);
    // 10 MB -> 30 s + 5 MB x 1000 ms/MB
    expect(pdfToTextTimeoutMs(10_000_000, defaults)).toBe(35_000);
  });

  it("covers the 61 MB bylaw that the fixed 30 s abandoned (52 s measured under 150m CPU)", () => {
    const timeout = pdfToTextTimeoutMs(60_973_853, defaults);
    expect(timeout).toBeGreaterThan(52_000);
    expect(timeout).toBe(30_000 + 55_974);
  });

  it("never exceeds the ceiling", () => {
    expect(pdfToTextTimeoutMs(500_000_000, defaults)).toBe(300_000);
    expect(pdfToTextTimeoutMs(2_000_000_000, defaults)).toBe(300_000);
  });

  it("honours custom bounds", () => {
    const custom = { floorMs: 10_000, floorBytes: 1_000_000, msPerMB: 500, ceilingMs: 60_000 };
    expect(pdfToTextTimeoutMs(500_000, custom)).toBe(10_000);
    expect(pdfToTextTimeoutMs(3_000_000, custom)).toBe(11_000);
    expect(pdfToTextTimeoutMs(1_000_000_000, custom)).toBe(60_000);
  });

  it("scales from the first byte above floorBytes (Math.ceil boundary)", () => {
    expect(pdfToTextTimeoutMs(5_000_001, defaults)).toBe(30_001);
    expect(pdfToTextTimeoutMs(5_001_000, defaults)).toBe(30_001);
    expect(pdfToTextTimeoutMs(5_001_001, defaults)).toBe(30_002);
  });

  it("crosses the ceiling exactly at the computed byte size", () => {
    // ceiling reached when floorMs + ceil((bytes - floorBytes) * msPerMB / 1e6) >= ceilingMs
    // 30_000 + ceil((bytes - 5_000_000) / 1_000) >= 300_000  =>  bytes >= 275_000_000
    expect(pdfToTextTimeoutMs(274_999_000, defaults)).toBe(299_999);
    expect(pdfToTextTimeoutMs(275_000_000, defaults)).toBe(300_000);
    expect(pdfToTextTimeoutMs(275_000_001, defaults)).toBe(300_000);
  });

  it("clamps the floor branch to the ceiling when floorMs > ceilingMs", () => {
    const inconsistent = { floorMs: 600_000, floorBytes: 5_000_000, msPerMB: 1_000, ceilingMs: 300_000 };
    expect(pdfToTextTimeoutMs(1_000_000, inconsistent)).toBe(300_000);
    expect(pdfToTextTimeoutMs(5_000_000, inconsistent)).toBe(300_000);
    expect(pdfToTextTimeoutMs(10_000_000, inconsistent)).toBe(300_000);
  });

  it("guards NaN and negative byte counts", () => {
    expect(pdfToTextTimeoutMs(Number.NaN, defaults)).toBe(30_000);
    expect(pdfToTextTimeoutMs(-1, defaults)).toBe(30_000);
    expect(pdfToTextTimeoutMs(Number.POSITIVE_INFINITY, defaults)).toBe(300_000);
  });
});
