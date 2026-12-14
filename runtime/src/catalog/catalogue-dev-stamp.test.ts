/**
 * A dev build stamped on main (`<base>-dev.<UTC>.<sha>`) satisfies every
 * catalogue floor, whereas an off-main dev build (`<base>-dev.<UTC>+<sha>`)
 * is compared by its base version number (T-3b8e6c1d4f27).
 *
 * Host-side stamp computation tests for the bare-metal deploy script live in
 * the private deploy companion repository.
 */
import { describe, expect, it, vi } from "vitest";
import { devDateFromStamp } from "../platform/component-versions.js";
import { runtimeSatisfiesMinimum } from "./catalogue-format.js";

vi.mock("../knowledge/fold-manager.js", () => ({
  foldStatus: () => ({ configured: false }),
  foldHealth: async () => ({}),
}));
vi.mock("../search/search-indexer.js", () => ({
  getSearchIndexerStatus: () => undefined,
}));

/** The M.D.HHMM date the Settings page should show for a stamp's UTC part. */
function expectedDate(stamp: string): string {
  const utc = /-dev\.(\d{12})[.+]/.exec(stamp)?.[1] ?? "";
  expect(utc).toHaveLength(12);
  return `${Number(utc.slice(4, 6))}.${Number(utc.slice(6, 8))}.${utc.slice(8, 10)}${utc.slice(10, 12)}`;
}

describe("a dev build of main (`<base>-dev.<UTC>.<sha>`)", () => {
  const mainStamp = "4.0.43-dev.202612141200.abcdef1";

  it("satisfies a newer floor, while a release of the older tag still drops the row", () => {
    expect(runtimeSatisfiesMinimum(mainStamp, "4.0.45")).toBe(true);
    expect(runtimeSatisfiesMinimum(mainStamp, "4.0.46")).toBe(true);
    expect(runtimeSatisfiesMinimum("4.0.43", "4.0.45")).toBe(false);
  });

  it("keeps the Settings 'last built' date readable", () => {
    expect(devDateFromStamp(mainStamp)).toBe(expectedDate(mainStamp));
  });
});

describe("a dev build off main (`<base>-dev.<UTC>+<sha>`)", () => {
  const offMainStamp = "4.0.45-dev.202612141200+abcdef1";

  it("is held to its own base version: no row floored at the next release", () => {
    expect(runtimeSatisfiesMinimum(offMainStamp, "4.0.45")).toBe(true);
    expect(runtimeSatisfiesMinimum(offMainStamp, "4.0.46")).toBe(false);
  });

  it("keeps the Settings 'last built' date readable", () => {
    expect(devDateFromStamp(offMainStamp)).toBe(expectedDate(offMainStamp));
  });
});
