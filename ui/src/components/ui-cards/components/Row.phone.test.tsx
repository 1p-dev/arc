/** @vitest-environment jsdom */
/**
 * What a phone makes of the agent's layout components (planning/ui-cards/lanes/responsive.md, ruling 57). The
 * operator's booking-style card in chat bc30294b kept its picture beside the text at 390 px, so the text became a
 * column about 160 px wide: big pictures usually go on their own line at the top of the information.
 *
 * jsdom lays nothing out and evaluates no container query, so this reads the cascade twice: "wide" is the layout rules
 * at the top of components.css, "phone" adds the bodies of its `@container uic (max-width: 440px)` blocks as plain
 * rules, which is what a card 440 px wide or narrower is drawn with. Each rule is inserted on its own, and one jsdom's
 * selector engine cannot parse is left out (none of the rules these assertions rest on). The gallery's shots at 1280,
 * 768 and 390 cover the layout itself (ui/dev-cards/gallery-responsive.*).
 */
import fs from "node:fs";
import path from "node:path";
import { render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import UiSurface from "../UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord, CardSpec } from "../host/cardRecord";

const STYLES = path.resolve(__dirname, "../styles/components.css");
const FIXTURES = path.resolve(__dirname, "../../../../../runtime/src/ui-cards/recipes/fixtures");
const LAYOUT = /\.uc-(row|column|figure|grid|card|list|facts|text|badge)\b/;

/** The rules of components.css as `[context, rule]`, the context being the at-rule a rule sits in ("" at the top). */
function rulesOf(text: string, context = ""): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  let index = 0;
  for (;;) {
    const open = text.indexOf("{", index);
    if (open < 0) return out;
    const head = text.slice(index, open).trim().replace(/\s+/g, " ");
    let depth = 1;
    let cursor = open + 1;
    for (; depth > 0; cursor += 1) {
      if (text[cursor] === "{") depth += 1;
      if (text[cursor] === "}") depth -= 1;
    }
    const body = text.slice(open + 1, cursor - 1);
    if (head.startsWith("@container") || head.startsWith("@media")) out.push(...rulesOf(body, head));
    else if (!head.startsWith("@")) out.push([context, `${head} {${body}}`]);
    index = cursor;
  }
}

const ALL = rulesOf(fs.readFileSync(STYLES, "utf8").replace(/\/\*[\s\S]*?\*\//g, ""));
const PHONE = "@container uic (max-width: 440px)";

let style: HTMLStyleElement | null = null;
/** Draws with the wide rules, or the wide rules plus the phone's. */
function use(kind: "wide" | "phone") {
  style?.remove();
  style = document.createElement("style");
  document.head.appendChild(style);
  const sheet = style.sheet as CSSStyleSheet;
  for (const [context, rule] of ALL) {
    if (!(context === "" || (kind === "phone" && context === PHONE))) continue;
    const selector = rule.slice(0, rule.indexOf("{"));
    if (!LAYOUT.test(selector)) continue;
    try {
      document.querySelector(selector);
      sheet.insertRule(rule, sheet.cssRules.length);
    } catch {
      // A selector jsdom cannot parse (a comma inside :is beside a :has): left out, see the header.
    }
  }
}
afterEach(() => {
  style?.remove();
  style = null;
});

let serial = 0;
function card(spec: CardSpec, data: Record<string, unknown> = {}, recipe?: string): CardRecord {
  serial += 1;
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: `ui_rowphone${String(serial).padStart(4, "0")}`,
    sessionKey: "agent:main:aa:test",
    projectId: null,
    title: "A card",
    spec,
    data,
    ...(recipe ? { recipe: { name: recipe } } : {}),
    finalActions: [],
    wait: false,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: null,
    notes: null,
    createdAt: "2026-10-09T00:00:00.000Z",
    updatedAt: "2026-10-09T00:00:00.000Z",
    answeredEntryId: null,
  };
}
const fixture = (file: string): { spec: CardSpec; data: Record<string, unknown> } =>
  (JSON.parse(fs.readFileSync(path.join(FIXTURES, file), "utf8")) as { expected: { spec: CardSpec; data: Record<string, unknown> } }).expected;
let ids = 0;
/** Draws a card. jsdom's selector engine anchors a :has() at the element's id: on an element without one it reads
 * `:has(> a)` as if it looked at every descendant, and React's ids (`radix-:r2:`) carry colons it cannot parse. So
 * every element gets a plain id before any style is read. */
const draw = (record: CardRecord) => {
  const view = render(<UiSurface card={record} onAction={() => {}} />);
  for (const el of view.container.querySelectorAll("*")) el.id = `uc-test-${(ids += 1)}`;
  return view;
};
const css = (el: Element | null | undefined) => {
  expect(el).toBeTruthy();
  return getComputedStyle(el as Element);
};

/** The operator's card in chat bc30294b, trimmed: a row card per hotel, the picture beside its details. */
const BOOKING: CardSpec = {
  components: [
    { id: "root", component: "List", direction: "vertical", children: { componentId: "photo-card", path: "/hotels" } },
    { id: "photo-card", component: "Card", child: "photo-row" },
    { id: "photo-row", component: "Row", align: "center", children: ["hotel-image", "hotel-details"] },
    { id: "hotel-image", component: "Image", url: { path: "image" }, description: { path: "alt" }, variant: "mediumFeature" },
    { id: "hotel-details", component: "Column", children: ["hotel-name", "hotel-appeal"] },
    { id: "hotel-name", component: "Text", variant: "h4", text: { path: "name" } },
    { id: "hotel-appeal", component: "Text", variant: "body", text: { path: "appeal" } },
  ],
};
const HOTELS = {
  hotels: [
    { name: "Santa Lucia Boutique Hotel", appeal: "Small countryside stay with field-view suites.", image: "https://images.example.com/santa-lucia.jpg", alt: "Santa Lucia" },
    { name: "The Segond Hotel", appeal: "Contemporary village hotel near Ġgantija.", image: "https://images.example.com/segond.jpg", alt: "The Segond" },
  ],
};

/** A Row with its picture after its text, on a card of its own. */
const PICTURE_AFTER: CardSpec = {
  components: [
    { id: "root", component: "Card", child: "row" },
    { id: "row", component: "Row", children: ["text", "pic"] },
    { id: "text", component: "Column", children: ["name"] },
    { id: "name", component: "Text", text: "Ta' Cenc Hotel & Spa, on the cliffs above Mġarr ix-Xini." },
    { id: "pic", component: "Image", url: "https://images.example.com/ta-cenc.jpg", description: "Ta' Cenc", variant: "largeFeature" },
  ],
};

/** A Row of pictures only: two pictures side by side, nothing to put under them. */
const PICTURES_ONLY: CardSpec = {
  components: [
    { id: "root", component: "Row", children: ["a", "b"] },
    { id: "a", component: "Image", url: "https://images.example.com/a.jpg", description: "A", variant: "mediumFeature" },
    { id: "b", component: "Image", url: "https://images.example.com/b.jpg", description: "B", variant: "mediumFeature" },
  ],
};

describe("a feature picture beside other things in a Row", () => {
  it("takes its own line at the top on a phone, full width, and what was beside it follows under it", () => {
    use("phone");
    const { container } = draw(card(BOOKING, HOTELS));
    const rows = [...container.querySelectorAll(".uc-row")].filter((row) => row.querySelector(':scope > .uc-figure[data-variant="mediumFeature"]'));
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(css(row).flexWrap).toBe("wrap");
      const figure = row.querySelector(":scope > .uc-figure");
      expect(css(figure).order).toBe("-1");
      expect(css(figure).flexBasis).toBe("100%");
      expect(css(figure).maxWidth).toBe("none");
      // The details column grows to the whole line under the picture.
      expect(css(row.querySelector(":scope > .uc-column")).flexGrow).toBe("1");
    }
  });

  it("leads even when the agent put it after the text", () => {
    use("phone");
    const { container } = draw(card(PICTURE_AFTER));
    const figure = container.querySelector('.uc-row > .uc-figure[data-variant="largeFeature"]');
    expect(css(figure).order).toBe("-1");
    expect(css(figure).flexBasis).toBe("100%");
  });

  it("stays beside the text above the phone width, the row card's row unwrapped", () => {
    use("wide");
    const { container } = draw(card(BOOKING, HOTELS));
    const figure = container.querySelector('.uc-row > .uc-figure[data-variant="mediumFeature"]');
    expect(css(figure).order).not.toBe("-1");
    expect(css(figure).flexBasis).not.toBe("100%");
    expect(css(figure?.parentElement).flexWrap).toBe("nowrap");
  });

  it("leaves a list row's thumbnail and its strip beside the text on a phone (the lists lane's rows)", () => {
    use("phone");
    const { spec, data } = fixture("picture-tiles.strip.json");
    const { container } = draw(card(spec, data, "hotels"));
    const thumbs = container.querySelectorAll('.uc-card[data-tier="row"] > .uc-row > .uc-figure[data-variant="smallFeature"]');
    expect(thumbs.length).toBeGreaterThan(0);
    for (const thumb of thumbs) {
      expect(css(thumb).order).not.toBe("-1");
      expect(css(thumb.parentElement).flexWrap).toBe("nowrap");
    }
  });

  it("leaves a Row of pictures only as it is: there is no text to put under them", () => {
    use("phone");
    const { container } = draw(card(PICTURES_ONLY));
    for (const figure of container.querySelectorAll(".uc-row > .uc-figure")) {
      expect(css(figure).order).not.toBe("-1");
      expect(css(figure).flexBasis).not.toBe("100%");
    }
  });
});

/** Two text columns side by side, weighted as agents write them. */
const TWO_COLUMNS: CardSpec = {
  components: [
    { id: "root", component: "Card", child: "row" },
    { id: "row", component: "Row", children: ["left", "right"] },
    { id: "left", component: "Column", weight: 1, children: ["left-head", "left-body"] },
    { id: "left-head", component: "Text", variant: "h4", text: "Staying in the country" },
    { id: "left-body", component: "Text", text: "A quiet farmhouse on the edge of the village, with a shaded courtyard and a small pool." },
    { id: "right", component: "Column", weight: 1, children: ["right-head", "right-body"] },
    { id: "right-head", component: "Text", variant: "h4", text: "Staying by the harbour" },
    { id: "right-body", component: "Text", text: "The ferry, the buses and a dozen restaurants are at the door." },
  ],
};

/** The operator's second card in chat bc30294b, trimmed: a two-column Grid of hotel tiles, each with words and facts. */
const TEXT_TILES: CardSpec = {
  components: [
    { id: "root", component: "Grid", columns: 2, accessibility: { label: "Hotels" }, children: { componentId: "tile", path: "/hotels" } },
    { id: "tile", component: "Card", child: "body" },
    { id: "body", component: "Column", children: ["pic", "name", "about", "facts"] },
    { id: "pic", component: "Image", url: { path: "image" }, description: { path: "name" }, variant: "largeFeature" },
    { id: "name", component: "Text", variant: "h4", text: { path: "name" } },
    { id: "about", component: "Text", text: { path: "about" } },
    { id: "facts", component: "FactList", facts: { path: "facts" }, columns: 2 },
  ],
};
/** Small picture tiles: a picture and a short label each (layout-3's tiles that stay two-up on a phone). */
const SMALL_TILES: CardSpec = {
  components: [
    { id: "root", component: "Grid", columns: 2, accessibility: { label: "Hotels" }, children: { componentId: "tile", path: "/hotels" } },
    { id: "tile", component: "Card", child: "body" },
    { id: "body", component: "Column", children: ["pic", "name", "price"] },
    { id: "pic", component: "Image", url: { path: "image" }, description: { path: "name" }, variant: "mediumFeature" },
    { id: "name", component: "Text", variant: "h4", text: { path: "name" } },
    { id: "price", component: "Text", variant: "caption", text: { path: "price" } },
  ],
};
const TILE_DATA = {
  hotels: ["Hotel Calypso", "Reef Hotel & Spa", "Grand Hotel Gozo", "Hotel San Andrea"].map((name, i) => ({
    name,
    about: "A seafront hotel by the bay, with dining and bars a short walk away.",
    price: "From €120",
    facts: [
      { label: "Setting", value: "Marsalforn seafront" },
      { label: "On site", value: "Spa · three restaurants" },
    ],
    image: `https://images.example.com/tile-${i}.jpg`,
  })),
};

/** A long heading and its badge in a Row, on a row card in a List (whose rows do not wrap). */
const HEADING_BADGE: CardSpec = {
  components: [
    { id: "root", component: "List", direction: "vertical", children: ["row-card"] },
    { id: "row-card", component: "Card", child: "row-body" },
    { id: "row-body", component: "Column", children: ["row-head", "row-area"] },
    { id: "row-head", component: "Row", justify: "spaceBetween", align: "center", children: ["row-name", "row-badge"] },
    { id: "row-name", component: "Text", variant: "h4", text: "Kempinski Hotel San Lawrenz Resort & Spa" },
    { id: "row-badge", component: "Badge", label: "Nature escape", tone: "brand" },
    { id: "row-area", component: "Text", variant: "caption", text: "San Lawrenz" },
  ],
};

/** The rule that honours a Grid's `columns` through the cell minimum Grid.tsx sets (Grid.tiles.test.tsx). */
const OWN_COLUMNS = /repeat\(auto-fill, minmax\(min\(var\(--uc-grid-min/;

describe("a Row of two text columns", () => {
  it("stacks on a phone: the second column takes a line of its own under the first", () => {
    use("phone");
    const { container } = draw(card(TWO_COLUMNS));
    const row = container.querySelector(".uc-row") as HTMLElement;
    const [first, second] = [...row.querySelectorAll(":scope > .uc-column")] as HTMLElement[];
    expect(css(row).flexWrap).toBe("wrap");
    // The weight is inline (flex: 1 1 0%), so the line is taken by the minimum width, which no inline style sets.
    expect(second.style.flex).toBe("1 1 0%");
    expect(css(second).minWidth).toBe("100%");
    expect(css(first).minWidth).not.toBe("100%");
  });

  it("stays side by side above the phone width", () => {
    use("wide");
    const { container } = draw(card(TWO_COLUMNS));
    const [, second] = [...container.querySelectorAll(".uc-row > .uc-column")];
    expect(css(second).minWidth).not.toBe("100%");
  });

  it("leaves the list rows' end column, the compare table and the flights grid side by side on a phone", () => {
    for (const [file, name] of [
      ["picture-tiles.strip.json", "hotels"],
      ["spec-table.demo.json", "spec-table"],
      ["route-rows.to-read.json", "route-rows"],
    ] as const) {
      const { spec, data } = fixture(file);
      // Drawn before the rules go in: the flights' Fare rules measure themselves on mount, under React's colon ids.
      style?.remove();
      const view = draw(card(spec, data, name));
      use("phone");
      const columns = [...view.container.querySelectorAll(".uc-row > .uc-column")];
      expect(columns.length, file).toBeGreaterThan(1);
      for (const column of columns) expect(css(column).minWidth, `${file} ${column.textContent?.slice(0, 30)}`).not.toBe("100%");
      view.unmount();
    }
  });
});

describe("a Grid of tiles on a phone", () => {
  it("goes to one column when its tiles carry words (a paragraph or facts)", () => {
    use("phone");
    const { container } = draw(card(TEXT_TILES, TILE_DATA));
    expect(css(container.querySelector(".uc-grid")).gridTemplateColumns).toBe("minmax(0, 1fr)");
  });

  it("keeps the agent's columns above the phone width", () => {
    use("wide");
    const { container } = draw(card(TEXT_TILES, TILE_DATA));
    expect(css(container.querySelector(".uc-grid")).gridTemplateColumns).toMatch(OWN_COLUMNS);
  });

  it("keeps small picture tiles two-up, and the stat tiles two to a row", () => {
    use("phone");
    const small = draw(card(SMALL_TILES, TILE_DATA));
    expect(css(small.container.querySelector(".uc-grid")).gridTemplateColumns).toMatch(OWN_COLUMNS);
    small.unmount();
    const { spec, data } = fixture("figures.demo.json");
    const stats = draw(card(spec, data, "stats"));
    expect(css(stats.container.querySelector(".uc-grid")).gridTemplateColumns).toBe("repeat(2, minmax(0, 1fr))");
  });
});

describe("a heading and its badge in a Row", () => {
  it("lets the badge wrap under the heading rather than squeeze it, even on a row card whose rows do not wrap", () => {
    use("wide");
    const { container } = draw(card(HEADING_BADGE));
    const row = container.querySelector(".uc-row:has(> .uc-badge)") as HTMLElement;
    expect(css(row).flexWrap).toBe("wrap");
  });

  it("leaves a numbered step's row alone: its number badge leads, it is not a heading's badge", () => {
    use("wide");
    const { spec, data } = fixture("checklist.numbered.json");
    const { container } = draw(card(spec, data, "steps"));
    const rows = [...container.querySelectorAll('.uc-card[data-tier="row"] > .uc-row')].filter((row) => row.firstElementChild?.matches(".uc-badge"));
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(css(row).flexWrap).toBe("nowrap");
  });
});

/** The live check's method card (2026-10-12, fault 4, card ui_qogpkaoeg54zh5wnylgl): a row card per step, its number
 * badge and its words. At 390 the words were drawn on one line and ran 100 px past the card. */
const METHOD_STEPS: CardSpec = {
  components: [
    { id: "root", component: "List", children: { componentId: "step", path: "/steps" } },
    { id: "step", component: "Card", child: "step-row" },
    { id: "step-row", component: "Row", children: ["step-number", "step-text"], align: "start" },
    { id: "step-number", component: "Badge", label: { path: "number" } },
    { id: "step-text", component: "Text", text: { path: "text" } },
  ],
};
const STEPS = {
  steps: [
    { number: "1", text: "Crush the juniper berries and stir them into the cure." },
    { number: "4", text: "Cover, weigh it down and chill for 48 hours, turning it every 12 hours." },
  ],
};
/** A menu: a dish's name, or its name over its note, and its price at the row's end. */
const MENU: CardSpec = {
  components: [
    { id: "root", component: "List", children: { componentId: "dish", path: "/dishes" } },
    { id: "dish", component: "Card", child: "dish-row" },
    { id: "dish-row", component: "Row", children: ["dish-main", "dish-price"] },
    { id: "dish-main", component: "Column", children: ["dish-name", "dish-note"] },
    { id: "dish-name", component: "Text", text: { path: "name" }, variant: "h4" },
    { id: "dish-note", component: "Text", text: { path: "note" }, variant: "caption" },
    { id: "dish-price", component: "Text", text: { path: "price" } },
  ],
};
const DISHES = { dishes: [{ name: "Pastizzi", note: "Ricotta or peas", price: "€1.20" }] };
const PLAIN_MENU: CardSpec = {
  components: [
    { id: "root", component: "List", children: { componentId: "dish", path: "/dishes" } },
    { id: "dish", component: "Card", child: "dish-row" },
    { id: "dish-row", component: "Row", children: ["dish-name", "dish-price"] },
    { id: "dish-name", component: "Text", text: { path: "name" } },
    { id: "dish-price", component: "Text", text: { path: "price" } },
  ],
};

/** The same steps written with a Text for the number, and a day's column before its words: a sentence after a Text or a
 * Column is no more a price than one after a badge. */
const TEXT_STEPS: CardSpec = {
  components: [
    { id: "root", component: "List", children: { componentId: "step", path: "/steps" } },
    { id: "step", component: "Card", child: "step-row" },
    { id: "step-row", component: "Row", children: ["step-number", "step-text"], align: "start" },
    { id: "step-number", component: "Text", text: { path: "number" }, variant: "h4" },
    { id: "step-text", component: "Text", text: { path: "text" } },
  ],
};
const COLUMN_STEPS: CardSpec = {
  components: [
    { id: "root", component: "List", children: { componentId: "step", path: "/steps" } },
    { id: "step", component: "Card", child: "step-row" },
    { id: "step-row", component: "Row", children: ["step-day", "step-text"], align: "start" },
    { id: "step-day", component: "Column", children: ["step-number"] },
    { id: "step-number", component: "Text", text: { path: "number" }, variant: "caption" },
    { id: "step-text", component: "Text", text: { path: "text" } },
  ],
};
const DAYS = { steps: STEPS.steps.map((step) => ({ ...step, number: `Day ${step.number}` })) };

describe("a row card's last Text (live check 2026-10-12, fault 4)", () => {
  it("wraps a sentence after a Text or a Column too, at every width: only a figure is kept on one line", () => {
    for (const [spec, data] of [
      [TEXT_STEPS, { steps: STEPS.steps.map((step) => ({ ...step, number: `${step.number}.` })) }],
      [COLUMN_STEPS, DAYS],
    ] as const) {
      for (const kind of ["wide", "phone"] as const) {
        use(kind);
        const { container, unmount } = draw(card(spec, data));
        const words = [...container.querySelectorAll('.uc-card[data-tier="row"] > .uc-row > .uc-text:last-child:not(:first-child)')];
        expect(words, kind).toHaveLength(2);
        for (const text of words) {
          expect(css(text).whiteSpace, `${kind} ${text.textContent?.slice(0, 20)}`).not.toBe("nowrap");
          expect(css(text).flexShrink, kind).not.toBe("0");
          // What leads keeps its width rather than being squeezed to a letter a line by the words.
          const lead = text.parentElement!.firstElementChild!;
          if (lead.matches(".uc-text")) expect(css(lead).flexShrink, `${kind} ${lead.textContent}`).toBe("0");
        }
        unmount();
      }
    }
  });

  it("keeps a longer amount on one line: a price with its words", () => {
    use("phone");
    const { container } = draw(card(MENU, { dishes: [{ name: "Gozo farmhouse", note: "Sleeps six", price: "From €120 a night" }] }));
    const price = [...container.querySelectorAll(".uc-text")].find((el) => el.textContent === "From €120 a night");
    expect(css(price).whiteSpace).toBe("nowrap");
    expect(css(price).flexShrink).toBe("0");
  });

  it("wraps a step's words after its number badge, at every width: they are not a price", () => {
    for (const kind of ["wide", "phone"] as const) {
      use(kind);
      const { container, unmount } = draw(card(METHOD_STEPS, STEPS));
      const words = [...container.querySelectorAll('.uc-card[data-tier="row"] > .uc-row > .uc-badge:first-child + .uc-text:last-child')];
      expect(words).toHaveLength(2);
      for (const text of words) {
        expect(css(text).whiteSpace, kind).not.toBe("nowrap");
        expect(css(text).flexShrink, kind).not.toBe("0");
      }
      unmount();
    }
  });

  it("keeps a price at the end of a dish's row on one line and at its own width, after a name or a column", () => {
    for (const spec of [MENU, PLAIN_MENU]) {
      use("phone");
      const { container, unmount } = draw(card(spec, DISHES));
      const price = [...container.querySelectorAll(".uc-text")].find((el) => el.textContent === "€1.20");
      expect(css(price).whiteSpace).toBe("nowrap");
      expect(css(price).flexShrink).toBe("0");
      unmount();
    }
  });
});

describe("the live check's smaller look faults (2026-10-12)", () => {
  it("keeps a side column's link and button where the column's own align puts them, and an unaligned column's at the start", () => {
    // The products card (links-rows group, ui_z7cv2idte33mtzwii775): the side column asked for align end.
    const SIDE: CardSpec = {
      components: [
        { id: "root", component: "Column", children: ["product-card"] },
        { id: "product-card", component: "Card", child: "product-row" },
        { id: "product-row", component: "Row", children: ["product-main", "product-side", "plain"], align: "start" },
        { id: "product-main", component: "Column", children: ["product-name"], weight: 1 },
        { id: "product-name", component: "Text", text: "Formica Ant Habitat", variant: "h4" },
        { id: "product-side", component: "Column", children: ["product-link", "product-shortlist"], align: "end" },
        { id: "product-link", component: "Link", href: "https://example.com/ants", label: "Product page" },
        { id: "product-shortlist", component: "Button", variant: "primary", action: { event: { name: "shortlist" } }, child: "shortlist-label" },
        { id: "shortlist-label", component: "Text", text: "Shortlist" },
        { id: "plain", component: "Column", children: ["plain-link"] },
        { id: "plain-link", component: "Link", href: "https://example.com/more", label: "More" },
      ],
    };
    use("wide");
    const { container } = draw(card(SIDE));
    const side = container.querySelector('.uc-column[data-align="end"]') as HTMLElement;
    expect(side).toBeTruthy();
    expect(side.style.alignItems).toBe("flex-end");
    for (const child of side.children) expect(css(child).alignSelf).not.toBe("flex-start");
    const plain = [...container.querySelectorAll(".uc-column:not([data-align]) > .uc-link")];
    expect(plain).toHaveLength(1);
    expect(css(plain[0]).alignSelf).toBe("flex-start");
  });

  it("draws no empty band under a stat tile's value when its change row has nothing in it", () => {
    // The quiz's score card on a first round (ui_f2oovx6u6tucfxmwcuqh): the change badge and its words unbound.
    const TILE: CardSpec = {
      components: [
        { id: "root", component: "Column", children: ["stats"] },
        { id: "stats", component: "Grid", children: { componentId: "stat", path: "/stats" } },
        { id: "stat", component: "Card", child: "stat-body" },
        { id: "stat-body", component: "Column", children: ["stat-label", "stat-value", "stat-change"] },
        { id: "stat-label", component: "Text", text: { path: "label" }, variant: "overline" },
        { id: "stat-value", component: "Text", text: { path: "value" }, variant: "h2" },
        { id: "stat-change", component: "Row", children: ["stat-change-badge", "stat-change-label"] },
        { id: "stat-change-badge", component: "Badge", label: { path: "change/label" }, tone: { path: "change/tone" } },
        { id: "stat-change-label", component: "Text", text: { path: "changeLabel" }, variant: "caption" },
      ],
    };
    use("wide");
    const { container } = draw(card(TILE, { stats: [{ label: "Retry score", value: "1 / 1" }, { label: "Score", value: "4 / 5", change: { label: "+1", tone: "success" }, changeLabel: "since 4 Oct" }] }));
    const rows = [...container.querySelectorAll('.uc-card[data-tier="tile"] .uc-row')];
    expect(rows).toHaveLength(2);
    expect(rows[0].children).toHaveLength(0);
    expect(css(rows[0]).display).toBe("none");
    expect(css(rows[1]).display).not.toBe("none");
  });
});
