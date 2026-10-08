/** @vitest-environment jsdom */
/**
 * A Grid's columns against its tiles (planning/ui-cards/lanes/layout-3.md, fault 1). The live check on mai drew the
 * agent's `Grid` with `columns: 2` of picture tiles four to a row with a lone fifth, because one rule made every Card
 * in a Grid a stat tile. A stat tile is the figure the status, stats and recipe templates draw (its name on an
 * overline, the figure under it): those grids keep the demo's four to a row. Any other grid of tiles honours the
 * columns it was given.
 *
 * jsdom lays nothing out, so this reads the cascade: the grid rules of the real stylesheet are injected (jsdom's
 * parser stops at the rest of the family's modern syntax) and the grid's computed `grid-template-columns` says which
 * rule won. The phone width lives in a container query jsdom does not evaluate; the gallery's shots cover it.
 */
import fs from "node:fs";
import path from "node:path";
import { render, screen } from "@testing-library/react";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import UiSurface from "../UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord, CardSpec } from "../host/cardRecord";

const STYLES = path.resolve(__dirname, "../styles/components.css");
const FIXTURES = path.resolve(__dirname, "../../../../../runtime/src/ui-cards/templates/fixtures");

/** The top-level rules of components.css that place a grid or style a tile; at-rules are left out. */
function gridRules(): string {
  const text = fs.readFileSync(STYLES, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const out: string[] = [];
  let index = 0;
  for (;;) {
    const open = text.indexOf("{", index);
    if (open < 0) break;
    const head = text.slice(index, open).trim();
    let depth = 1;
    let cursor = open + 1;
    for (; depth > 0; cursor += 1) {
      if (text[cursor] === "{") depth += 1;
      if (text[cursor] === "}") depth -= 1;
    }
    if (!head.startsWith("@") && /\.uc-grid|\.uc-card\[data-tier="tile"\]/.test(head)) out.push(text.slice(index, cursor).trim());
    index = cursor;
  }
  return out.join("\n");
}

let sheet: HTMLStyleElement;
beforeAll(() => {
  sheet = document.createElement("style");
  sheet.textContent = gridRules();
  document.head.appendChild(sheet);
});
afterAll(() => sheet.remove());

let serial = 0;
function card(spec: CardSpec, data: Record<string, unknown>, template?: string): CardRecord {
  serial += 1;
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: `ui_gridtiles${serial}`,
    sessionKey: "agent:main:aa:test",
    projectId: null,
    title: "A card",
    spec,
    data,
    ...(template ? { template: { name: template, version: 1, args: {} } } : {}),
    finalActions: [],
    wait: false,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: null,
    notes: null,
    createdAt: "2026-10-08T00:00:00.000Z",
    updatedAt: "2026-10-08T00:00:00.000Z",
    answeredEntryId: null,
  };
}

const fixture = (file: string): { spec: CardSpec; data: Record<string, unknown> } =>
  (JSON.parse(fs.readFileSync(path.join(FIXTURES, file), "utf8")) as { expected: { spec: CardSpec; data: Record<string, unknown> } }).expected;

/** The agent's turn-1 card on mai (ui-call-01): a two-column Grid of Cards, each its picture first, then the name and a badge. */
const STAYS: CardSpec = {
  components: [
    { id: "root", component: "Grid", columns: 2, accessibility: { label: "Stays" }, children: { componentId: "stay", path: "/stays" } },
    { id: "stay", component: "Card", child: "body" },
    { id: "body", component: "Column", children: ["hero", "head", "area", "description"] },
    { id: "hero", component: "Image", url: { path: "image" }, description: { path: "alt" }, variant: "largeFeature" },
    { id: "head", component: "Row", justify: "spaceBetween", align: "center", children: ["name", "badge"] },
    { id: "name", component: "Text", variant: "h4", text: { path: "name" } },
    { id: "badge", component: "Badge", label: { path: "badge" } },
    { id: "area", component: "Text", variant: "caption", text: { path: "area" } },
    { id: "description", component: "Text", text: { path: "description" } },
  ],
};
const STAY_DATA = {
  stays: ["Iniala Valletta", "Casa Ellul", "The Embassy", "Palazzo Consiglia", "La Falconeria"].map((name, i) => ({
    name,
    badge: "Quiet romance",
    area: "Central Valletta",
    description: "Restored palazzo rooms over the harbour.",
    image: `https://images.example.com/stay-${i}.jpg`,
    alt: name,
  })),
};

/** The four-to-a-row rule the demo's stat tiles use (two to a row on a phone). */
const FOUR_UP = /repeat\(auto-fit, minmax\(max\(130px, calc\(\(100% - 30px\) \/ 4\)\), 1fr\)\)/;
/** The rule that honours a Grid's `columns` through the cell minimum Grid.tsx sets. */
const OWN_COLUMNS = /repeat\(auto-fill, minmax\(min\(var\(--uc-grid-min/;

const columnsOf = (grid: Element) => getComputedStyle(grid).gridTemplateColumns;
const draw = (record: CardRecord) => render(<UiSurface card={record} onAction={() => {}} />);

describe("a Grid of tiles", () => {
  it("honours the agent's columns for picture tiles: two to a row, not the stat tiles' four", () => {
    draw(card(STAYS, STAY_DATA));
    const grid = screen.getByRole("group", { name: "Stays" });
    expect(grid).toHaveAttribute("data-columns", "2");
    expect(grid.style.getPropertyValue("--uc-grid-min")).toContain("calc((100% - 10px) / 2)");
    // Each stay is still a tile (the tile's padding and surface), only not a stat.
    expect([...grid.children].filter((cell) => cell.matches('.uc-card[data-tier="tile"]'))).toHaveLength(5);
    expect(columnsOf(grid)).toMatch(OWN_COLUMNS);
    expect(columnsOf(grid)).not.toMatch(FOUR_UP);
  });

  it("keeps the stat tiles of the stats, status and recipe templates four to a row", () => {
    for (const [file, name, label] of [
      ["stats.demo.json", "stats", "Orders"],
      ["status.demo.json", "status", "Photos"],
      ["recipe.demo.json", "recipe", "Prep"],
    ] as const) {
      const { spec, data } = fixture(file);
      const view = draw(card(spec, data, name));
      const grid = screen.getByText(label).closest(".uc-grid");
      expect(grid, file).not.toBeNull();
      expect(columnsOf(grid!), file).toMatch(FOUR_UP);
      view.unmount();
    }
  });

  it("lets a grid with no columns fill as many cells as fit, its tiles as narrow as a phone's two-up allows", () => {
    const spec: CardSpec = { components: STAYS.components.map((c) => (c.id === "root" ? { ...c, columns: undefined } : c)) };
    draw(card(spec, STAY_DATA));
    const grid = screen.getByRole("group", { name: "Stays" });
    expect(grid.style.getPropertyValue("--uc-grid-min")).toBe("");
    expect(columnsOf(grid)).toMatch(OWN_COLUMNS);
  });
});
