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
const GAP = 16;

/** The arranged keys, each spanning one marked with the columns it spans ("key*2"). */
function rows(tracks: number[], from = widths) {
  return arrangeLinks(links, measureLinkGrid(tracks, GAP, from)).map(({ link, span }) => (span > 1 ? `${link.key}*${span}` : link.key));
}

describe("the About card's grid of pages", () => {
  it("spans a link too wide for its column over as few columns as hold it, after the links that fit", () => {
    // Across the desktop modal: four 184px columns. Only the longest label needs two of them.
    expect(rows([184, 184, 184, 184])).toEqual([
      "models",
      "pricing",
      "deprecations",
      "changelog",
      "docs",
      "keys",
      "terms",
      "dataUse",
      "subscriptionTerms",
      "subscriptionDataUse*2",
    ]);
  });

  it("decides by the measured column, so a phone's two narrower columns span more", () => {
    expect(rows([135, 135])).toEqual([
      "models",
      "pricing",
      "deprecations",
      "changelog",
      "docs",
      "keys",
      "terms",
      "dataUse*2",
      "subscriptionTerms*2",
      "subscriptionDataUse*2",
    ]);
  });

  it("never spans more columns than the grid has", () => {
    const long = new Map([...widths, ["models", 700]]);
    const models = (tracks: number[]) => rows(tracks, long).filter((key) => key.startsWith("models"));
    expect(models([150, 150, 150])).toEqual(["models*3"]);
    expect(models([150, 150])).toEqual(["models*2"]);
  });

  it("keeps the catalogue's order and spans nothing when every link fits", () => {
    expect(rows([210, 210, 210])).toEqual(CLAUDE.map(([key]) => key));
  });

  it("spans nothing before the grid is measured, or in a single column", () => {
    expect(rows([]).some((key) => key.includes("*"))).toBe(false);
    expect(rows([300]).some((key) => key.includes("*"))).toBe(false);
  });
});
