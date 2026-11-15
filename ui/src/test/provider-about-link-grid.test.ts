import { describe, expect, it } from "vitest";
import { arrangeLinks, measureLinkGrid } from "@/components/provider-detail/link-grid";

// Claude's pages in the catalogue's order, with their one-line widths in px as Inter draws them at 14px.
const CLAUDE: Array<[key: string, width: number]> = [
  ["models", 64],
  ["pricing", 55],
  ["deprecations", 133],
  ["changelog", 86],
  ["docs", 105],
  ["keys", 68],
  ["terms", 56],
  ["dataUse", 159],
  ["subscriptionTerms", 137],
  ["subscriptionDataUse", 205],
];
const links = CLAUDE.map(([key]) => ({ key }));
const widths = new Map(CLAUDE);

/** The arranged keys, a spanning one marked with a trailing "*". */
function rows(tracks: number[]) {
  return arrangeLinks(links, measureLinkGrid(tracks, widths)).map(({ link, span }) => (span ? `${link.key}*` : link.key));
}

describe("the About card's grid of pages", () => {
  it("spans a link too wide for its column under the even rows, so its label stays on one line", () => {
    // The desktop facts column: two 174px columns. Nine fit, so the odd one left over spans as well.
    expect(rows([174, 174])).toEqual([
      "models",
      "pricing",
      "deprecations",
      "changelog",
      "docs",
      "keys",
      "terms",
      "dataUse",
      "subscriptionTerms*",
      "subscriptionDataUse*",
    ]);
  });

  it("decides by the measured column, so a phone's narrower columns span more", () => {
    expect(rows([135, 135])).toEqual([
      "models",
      "pricing",
      "deprecations",
      "changelog",
      "docs",
      "keys",
      "terms*",
      "dataUse*",
      "subscriptionTerms*",
      "subscriptionDataUse*",
    ]);
  });

  it("keeps the catalogue's order and spans nothing when every link fits and the rows are even", () => {
    const fits = arrangeLinks(links.slice(0, 8), measureLinkGrid([174, 174], widths));
    expect(fits.map(({ link }) => link.key)).toEqual(CLAUDE.slice(0, 8).map(([key]) => key));
    expect(fits.some(({ span }) => span)).toBe(false);
  });

  it("spans nothing before the grid is measured, or in a single column", () => {
    expect(rows([]).some((key) => key.endsWith("*"))).toBe(false);
    expect(rows([300]).filter((key) => key.endsWith("*"))).toEqual([]);
  });
});
