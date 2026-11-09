/**
 * A product's picture is square and filled (DECISIONS 70). The products card drew its picture contained in the stay
 * tile's short wide band (132 px, `fit: "contain"`), a small image in "a horizontal little bar". Now the products
 * recipe's picture is a large feature asked to cover its box (`variant: "largeFeature"`, `fit: "cover"`, both canon
 * props), and a tile that opens with such a picture draws it square at the tile's full width, the picture filling it,
 * centred. Since 2026-11-09 (Frank: the 132 px band was too short) every tile's opening picture is square: one left at
 * the default (the skill's stays example), a header picture, or a large feature asked to contain.
 *
 * jsdom cannot parse the card family's stylesheet, so the rules are read from components.css and their selectors
 * matched against the real DOM the surface draws.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import UiSurface from "../UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord, CardSpec } from "../host/cardRecord";
import Image from "./Image";
import { host } from "./test-host-b";

type Recipe = { title: string; components: Array<Record<string, unknown>>; data: Record<string, unknown> };
const PRODUCTS = JSON.parse(readFileSync(path.resolve(__dirname, "../../../../../runtime/assets/ui-cards/recipes/product-tiles.json"), "utf8")) as Recipe;

/** Every top-level rule of components.css (at-rules left out), its selector split into its parts. */
const RULES = (() => {
  const text = readFileSync(path.resolve(__dirname, "../styles/components.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const out: Array<{ parts: string[]; body: string }> = [];
  let index = 0;
  for (;;) {
    const open = text.indexOf("{", index);
    if (open < 0) break;
    const head = text.slice(index, open).trim().replace(/\s+/g, " ");
    let depth = 1;
    let cursor = open + 1;
    for (; depth > 0; cursor += 1) {
      if (text[cursor] === "{") depth += 1;
      if (text[cursor] === "}") depth -= 1;
    }
    if (!head.startsWith("@")) out.push({ parts: head.split(/,(?![^(]*\))/).map((part) => part.trim()), body: text.slice(open + 1, cursor - 1) });
    index = cursor;
  }
  return out;
})();

const matching = (element: Element, declaration: RegExp) => RULES.filter((rule) => declaration.test(rule.body) && rule.parts.some((part) => element.matches(part)));
/** The stay band: a tile's opening picture drawn 132 px tall. */
const band = (box: Element) => matching(box, /height:\s*132px/);
/** A square box: the tile's own, which a shape the card names (Image.aspect, --uc-aspect) replaces. */
const square = (box: Element) => matching(box, /aspect-ratio:\s*var\(--uc-aspect,\s*1\);/);

function card(components: Array<Record<string, unknown>>, data: Record<string, unknown>, uiId: string): CardRecord {
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId,
    sessionKey: "agent:main:aa:test",
    projectId: null,
    title: "Pictures",
    spec: { components } as CardSpec,
    data,
    finalActions: [],
    wait: false,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: null,
    notes: null,
    createdAt: "2026-10-10T00:00:00.000Z",
    updatedAt: "2026-10-10T00:00:00.000Z",
    answeredEntryId: null,
  };
}

/** A grid of tiles, each opening with a picture drawn with the given Image props, then its name. */
const tiles = (image: Record<string, unknown>) => [
  { id: "root", component: "Grid", columns: 2, children: { componentId: "tile", path: "/items" } },
  { id: "tile", component: "Card", child: "tile-body" },
  { id: "tile-body", component: "Column", children: ["tile-image", "tile-name"] },
  { id: "tile-image", component: "Image", url: { path: "image" }, description: { path: "alt" }, ...image },
  { id: "tile-name", component: "Text", text: { path: "name" }, variant: "h4" },
];
const ITEMS = {
  items: [
    { name: "Rosselli", image: "https://images.example.com/rosselli-pool.jpg", alt: "The rooftop pool" },
    { name: "The Phoenicia", image: "https://images.example.com/phoenicia-garden.jpg", alt: "The gardens" },
  ],
};

describe("a product's picture is square and filled (DECISIONS 70)", () => {
  it("the products recipe asks for a large feature that covers its box, never one contained in it", () => {
    const image = PRODUCTS.components.find((component) => component.id === "product-image")!;
    expect(image).toMatchObject({ component: "Image", variant: "largeFeature", fit: "cover" });
  });

  it("names an authored fit on the figure, and only an authored one", () => {
    const { container, rerender } = render(<Image {...host("i")} url="https://images.example.com/a.jpg" description="A" fit="cover" />);
    expect(container.querySelector(".uc-figure")).toHaveAttribute("data-fit", "cover");
    expect((container.querySelector("img") as HTMLImageElement).style.objectFit).toBe("cover");
    rerender(<Image {...host("i")} url="https://images.example.com/a.jpg" description="A" />);
    expect(container.querySelector(".uc-figure")).not.toHaveAttribute("data-fit");
    expect((container.querySelector("img") as HTMLImageElement).style.objectFit).toBe("cover");
    // A missing picture draws nothing, a thumbnail included (a filled recipe with no pictures drew a blank box per
    // row; DECISIONS 73: a placeholder box is a miss).
    rerender(<Image {...host("i")} url="" fit="cover" />);
    expect(container.querySelector(".uc-figure")).toBeNull();
    rerender(<Image {...host("i")} url="" fit="cover" variant="smallFeature" />);
    expect(container.querySelector(".uc-figure")).toBeNull();
  });

  it("draws each product's picture square at the tile's full width, filling it, and not in the stay's 132 px band", async () => {
    const { container } = render(<UiSurface card={card(PRODUCTS.components, PRODUCTS.data, "ui_settle70products00001")} onAction={() => {}} live />);
    await screen.findByText("Mac Studio, M5 Ultra");
    expect(container.querySelector('[data-ui-cards="diagnostics"]')).toBeNull();
    const tilesDrawn = [...container.querySelectorAll('.uc-card[data-tier="tile"]')];
    expect(tilesDrawn.length).toBe((PRODUCTS.data.products as unknown[]).length);
    for (const tile of tilesDrawn) {
      const figure = tile.querySelector(":scope > .uc-column > .uc-figure:first-child") as HTMLElement;
      expect(figure).toHaveAttribute("data-variant", "largeFeature");
      expect(figure).toHaveAttribute("data-fit", "cover");
      expect((figure.querySelector("img") as HTMLImageElement).style.objectFit).toBe("cover");
      const box = figure.querySelector(".uc-img-box") as HTMLElement;
      expect(band(box)).toEqual([]);
      const squares = square(box);
      expect(squares).toHaveLength(1);
      // Its top corners the tile's own, as the stay tile's picture.
      expect(squares[0].body).toMatch(/border-radius:\s*var\(--uc-radius-tile-picture\) var\(--uc-radius-tile-picture\) 0 0/);
      // Flush with the tile's top and sides: the tile's full width.
      expect(matching(figure, /margin:\s*calc\(-1 \* var\(--uc-pad-tile\)\)/)).toHaveLength(1);
    }
  });

  it("draws the shape a card names on its picture, wide or tall, over the tile's square", async () => {
    const shapes: Array<[string, RegExp]> = [
      ["wide", /--uc-aspect:\s*16 \/ 9;/],
      ["tall", /--uc-aspect:\s*3 \/ 4;/],
      ["square", /--uc-aspect:\s*1;/],
    ];
    for (const [serial, [aspect, shape]] of shapes.entries()) {
      const { container, unmount } = render(<UiSurface card={card(tiles({ aspect }), ITEMS, `ui_settle70aspect000000${serial}`)} onAction={() => {}} live />);
      await screen.findByText("Rosselli");
      expect(container.querySelector('[data-ui-cards="diagnostics"]')).toBeNull();
      const figures = container.querySelectorAll('.uc-card[data-tier="tile"] > .uc-column > .uc-figure:first-child');
      expect(figures.length).toBeGreaterThan(0);
      for (const figure of figures) {
        expect(figure).toHaveAttribute("data-aspect", aspect);
        // The figure sets the shape, and the tile's box reads it before its own square.
        expect(matching(figure, shape)).toHaveLength(1);
        expect(square(figure.querySelector(".uc-img-box") as Element)).toHaveLength(1);
      }
      unmount();
    }
  });

  it("draws a tile's opening picture square too at the default, as a header, or as a large feature asked to contain", async () => {
    for (const [serial, image] of [{}, { variant: "header" }, { variant: "largeFeature", fit: "contain" }, { variant: "mediumFeature", fit: "cover" }].entries()) {
      const { container, unmount } = render(<UiSurface card={card(tiles(image), ITEMS, `ui_settle70stays0000000${serial}`)} onAction={() => {}} live />);
      await screen.findByText("Rosselli");
      expect(container.querySelector('[data-ui-cards="diagnostics"]')).toBeNull();
      for (const box of container.querySelectorAll('.uc-card[data-tier="tile"] > .uc-column > .uc-figure:first-child .uc-img-box')) {
        expect(band(box), JSON.stringify(image)).toEqual([]);
        expect(square(box), JSON.stringify(image)).toHaveLength(1);
      }
      unmount();
    }
  });
});
