/** @vitest-environment jsdom */
/**
 * A card composed from components drawn as finished as the demo's (ruling 59, planning/ui-cards/lanes/polish.md): the
 * operator's hotel card (a header picture, the name and a badge in a Row, the place, the words, two facts, a note and
 * a link) and the shapes beside it, drawn by the real `UiSurface` with the card stylesheet's rules in a jsdom sheet.
 *
 * jsdom lays nothing out and drops a `calc()` over `var()`, so the rhythm is read as the rules that reach each part:
 * the gap a card's body column carries (`--uc-col-gap`, which jsdom does compute) and which of the pull rules (the
 * rules that set `margin-top` from `--uc-gap-line` or `--uc-gap-words`) a part matches. The token values themselves
 * are pinned in styles/cards.test.ts; the gallery's shots measure the result (ui/dev-cards/gallery-polish.*).
 */
import fs from "node:fs";
import path from "node:path";
import { render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import UiSurface from "../UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord, CardSpec } from "../host/cardRecord";

const STYLES = path.resolve(__dirname, "../styles/components.css");

/** The top-level rules of a stylesheet as `{ selector, body }`, comments stripped; at-rule blocks are left out. */
function topRules(file: string): Array<{ selector: string; body: string }> {
  const text = fs.readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const out: Array<{ selector: string; body: string }> = [];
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
    if (!head.startsWith("@")) out.push({ selector: head, body: text.slice(open + 1, cursor - 1) });
    index = cursor;
  }
}

const RULES = topRules(STYLES);
/** Each selector of the rules whose body matches `pattern`, one per list item. */
const selectorsOf = (pattern: RegExp) => RULES.filter((rule) => pattern.test(rule.body)).flatMap((rule) => rule.selector.split(/,(?![^(]*\))/).map((part) => part.trim()));
const PULL_LINE = selectorsOf(/margin-top:\s*calc\(var\(--uc-gap-line\) - var\(--uc-col-gap\)\)/);
const PULL_WORDS = selectorsOf(/margin-top:\s*calc\(var\(--uc-gap-words\) - var\(--uc-col-gap\)\)/);
const matchesAny = (el: Element, selectors: string[]) => selectors.some((selector) => el.matches(selector));

let style: HTMLStyleElement | null = null;
beforeEach(() => {
  style = document.createElement("style");
  document.head.appendChild(style);
  const sheet = style.sheet as CSSStyleSheet;
  for (const rule of RULES) {
    try {
      document.querySelector(rule.selector);
      sheet.insertRule(`${rule.selector} {${rule.body}}`, sheet.cssRules.length);
    } catch {
      // A selector jsdom's engine cannot parse; none of the rules these assertions rest on.
    }
  }
});
afterEach(() => {
  style?.remove();
  style = null;
});

let serial = 0;
function card(spec: CardSpec, data: Record<string, unknown> = {}): CardRecord {
  serial += 1;
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: `ui_polish${String(serial).padStart(4, "0")}`,
    sessionKey: "agent:main:aa:test",
    projectId: null,
    title: "A card",
    spec,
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
    createdAt: "2026-10-09T00:00:00.000Z",
    updatedAt: "2026-10-09T00:00:00.000Z",
    answeredEntryId: null,
  };
}
let ids = 0;
/** Draws a card; every element gets a plain id first, as jsdom's selector engine anchors a :has() at the element's id. */
const draw = (record: CardRecord) => {
  const view = render(<UiSurface card={record} onAction={() => {}} />);
  for (const el of view.container.querySelectorAll("*")) el.id = `uc-polish-${(ids += 1)}`;
  return view;
};

/** The operator's card (ruling 59), with the Grand Hotel Gozo data. */
function operatorCard(prefix = ""): CardSpec["components"] {
  return [
    { id: `${prefix}body`, component: "Column", children: [`${prefix}image`, `${prefix}head`, `${prefix}place`, `${prefix}desc`, `${prefix}facts`, `${prefix}note`, `${prefix}link`] },
    { id: `${prefix}image`, component: "Image", url: "https://grandhotelmalta.com/wp-content/uploads/2024/12/grand-hotel-gozo-1.jpg", description: "Grand Hotel Gozo", variant: "header", fit: "contain" },
    { id: `${prefix}head`, component: "Row", justify: "spaceBetween", align: "center", children: [`${prefix}name`, `${prefix}badge`] },
    { id: `${prefix}name`, component: "Text", variant: "h4", text: "Grand Hotel Gozo" },
    { id: `${prefix}badge`, component: "Badge", label: "Harbour convenience", tone: "brand" },
    { id: `${prefix}place`, component: "Text", variant: "caption", text: "Mġarr · Gozo" },
    { id: `${prefix}desc`, component: "Text", variant: "body", text: "A four-star hotel overlooking the harbour, with many sea-view rooms, indoor and outdoor pools, a spa and summer rooftop dining." },
    { id: `${prefix}facts`, component: "FactList", columns: 2, facts: [{ label: "Setting", value: "Mġarr harbour" }, { label: "Standout", value: "Sea views & pools" }] },
    { id: `${prefix}note`, component: "Text", variant: "caption", text: "Handy for the ferry; less secluded than a countryside hotel." },
    { id: `${prefix}link`, component: "Link", href: "https://grandhotelmalta.com/", label: "Explore hotel", icon: "external-link" },
  ];
}
const OPERATOR: CardSpec = { components: [{ id: "root", component: "Card", child: "body" }, ...operatorCard()] };
/** The preferred card's order (chat e57f9f8b): picture, badge, h2 name, words, a hairline, facts, note, link. */
const PREFERRED: CardSpec = {
  components: [
    { id: "root", component: "Card", child: "body" },
    { id: "body", component: "Column", children: ["image", "badge", "name", "desc", "rule", "facts", "note", "link"] },
    { id: "image", component: "Image", url: "https://example.org/a.jpg", variant: "header" },
    { id: "badge", component: "Badge", label: "BEST FIT FOR THREE", tone: "success" },
    { id: "name", component: "Text", variant: "h2", text: "Dar ta' Betta · Għarb" },
    { id: "desc", component: "Text", variant: "body", text: "A small private farmhouse by the village square." },
    { id: "rule", component: "Divider" },
    { id: "facts", component: "FactList", columns: 2, facts: [{ label: "Beds", value: "1 double + 1 twin" }] },
    { id: "note", component: "Text", variant: "caption", text: "KNOW BEFORE GOING · Coin-operated A/C." },
    { id: "link", component: "Link", href: "https://example.org/", label: "See rooms and property", icon: "external-link" },
  ],
};

describe("the rhythm inside a Card's body (item 1)", () => {
  it("gives a surface card's body the block gap, a tile's and a card in a card's the tile gap, a stat tile's the line gap", () => {
    const { container } = draw(
      card({
        components: [
          { id: "root", component: "Column", children: ["hero", "grid"] },
          { id: "hero", component: "Card", child: "hero-body" },
          { id: "hero-body", component: "Column", children: ["hero-name", "inner"] },
          { id: "hero-name", component: "Text", variant: "h3", text: "A card" },
          { id: "inner", component: "Card", child: "inner-body" },
          { id: "inner-body", component: "Column", children: ["inner-name"] },
          { id: "inner-name", component: "Text", variant: "h4", text: "A card in a card" },
          { id: "grid", component: "Grid", columns: 2, children: ["tile", "stat"] },
          { id: "tile", component: "Card", child: "tile-body" },
          { id: "tile-body", component: "Column", children: ["tile-name"] },
          { id: "tile-name", component: "Text", variant: "h4", text: "A tile" },
          { id: "stat", component: "Card", child: "stat-body" },
          { id: "stat-body", component: "Column", children: ["stat-label", "stat-value"] },
          { id: "stat-label", component: "Text", variant: "overline", text: "Rows" },
          { id: "stat-value", component: "Text", variant: "h2", text: "1,200" },
        ],
      }),
    );
    const bodyOf = (name: string) => [...container.querySelectorAll(".uc-card > .uc-column")].find((column) => column.textContent?.startsWith(name)) as Element;
    const gap = (name: string) => getComputedStyle(bodyOf(name)).getPropertyValue("--uc-col-gap").trim();
    expect(gap("A card")).toBe("var(--uc-gap-block)");
    expect(gap("A card in a card")).toBe("var(--uc-gap-tile)");
    expect(gap("A tile")).toBe("var(--uc-gap-tile)");
    expect(gap("Rows")).toBe("var(--uc-gap-line)");
  });

  it("pulls the operator's place line under its heading row, and leaves every block after it a block's gap apart", () => {
    const { container } = draw(card(OPERATOR));
    const column = container.querySelector(".uc-card > .uc-column") as Element;
    const kids = [...column.children];
    const [picture, head, place, words, facts, note, link] = kids;
    expect(kids).toHaveLength(7);
    expect(matchesAny(place, PULL_LINE)).toBe(true);
    for (const part of [picture, head, words, facts, note, link]) {
      expect(matchesAny(part, PULL_LINE), part.className).toBe(false);
      expect(matchesAny(part, PULL_WORDS), part.className).toBe(false);
    }
  });

  it("pulls a badge's heading up under it and the heading's words close under the heading, in the preferred card's order", () => {
    const { container } = draw(card(PREFERRED));
    const [, badge, name, words, rule, facts] = [...(container.querySelector(".uc-card > .uc-column") as Element).children];
    expect(badge.classList.contains("uc-badge")).toBe(true);
    expect(matchesAny(name, PULL_LINE)).toBe(true);
    expect(matchesAny(words, PULL_WORDS)).toBe(true);
    for (const part of [badge, rule, facts]) expect(matchesAny(part, [...PULL_LINE, ...PULL_WORDS])).toBe(false);
  });

  it("leaves a list's row cards to the lists' own tight lines", () => {
    const { container } = draw(card({ components: [{ id: "root", component: "List", direction: "vertical", children: ["row"] }, { id: "row", component: "Card", child: "body" }, ...operatorCard()] }));
    const column = container.querySelector('.uc-card[data-tier="row"] > .uc-column') as Element;
    expect(getComputedStyle(column).getPropertyValue("--uc-col-gap").trim()).toBe("");
    for (const part of column.children) expect(matchesAny(part, [...PULL_LINE, ...PULL_WORDS])).toBe(false);
  });
});

const HEADLINE = selectorsOf(/font-size:\s*19px;\s*font-weight:\s*700/);

describe("the type scale (item 2)", () => {
  it("draws the operator's name, an h4 leading the Row under the header picture, as the card's headline", () => {
    const { container } = draw(card(OPERATOR));
    const name = container.querySelector(".uc-card > .uc-column > .uc-row > .uc-text") as Element;
    expect(name.getAttribute("data-variant")).toBe("h4");
    expect(matchesAny(name, HEADLINE)).toBe(true);
    // The place line and the badge are not headlines.
    for (const other of container.querySelectorAll('.uc-badge, .uc-text[data-variant="caption"]')) expect(matchesAny(other, HEADLINE)).toBe(false);
  });

  it("makes a heading the headline after a header picture alone or after its badge, never an h1 and never in a tile", () => {
    const shapes: Array<[CardSpec["components"], boolean]> = [
      [[{ id: "root", component: "Card", child: "b" }, { id: "b", component: "Column", children: ["p", "h"] }, { id: "p", component: "Image", url: "https://example.org/a.jpg", variant: "header" }, { id: "h", component: "Text", variant: "h3", text: "Name" }], true],
      [[{ id: "root", component: "Card", child: "b" }, { id: "b", component: "Column", children: ["p", "t", "h"] }, { id: "p", component: "Image", url: "https://example.org/a.jpg", variant: "header" }, { id: "t", component: "Badge", label: "Pick" }, { id: "h", component: "Text", variant: "h4", text: "Name" }], true],
      [[{ id: "root", component: "Card", child: "b" }, { id: "b", component: "Column", children: ["p", "h"] }, { id: "p", component: "Image", url: "https://example.org/a.jpg", variant: "header" }, { id: "h", component: "Text", variant: "h1", text: "Name" }], false],
      [[{ id: "root", component: "Card", child: "b" }, { id: "b", component: "Column", children: ["p", "h"] }, { id: "p", component: "Image", url: "https://example.org/a.jpg", variant: "mediumFeature" }, { id: "h", component: "Text", variant: "h4", text: "Name" }], false],
      [[{ id: "root", component: "Grid", columns: 2, children: ["c"] }, { id: "c", component: "Card", child: "b" }, { id: "b", component: "Column", children: ["p", "h"] }, { id: "p", component: "Image", url: "https://example.org/a.jpg", variant: "header" }, { id: "h", component: "Text", variant: "h4", text: "Name" }], false],
    ];
    for (const [components, headline] of shapes) {
      const { container, unmount } = draw(card({ components }));
      const heading = [...container.querySelectorAll(".uc-text")].find((el) => el.textContent === "Name") as Element;
      expect(matchesAny(heading, HEADLINE), JSON.stringify(components.map((c) => c.variant ?? c.component))).toBe(headline);
      unmount();
    }
  });
});

