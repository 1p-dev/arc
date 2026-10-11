/** @vitest-environment jsdom */
/**
 * The picture strip is keyed on its pictures (planning/ui-cards/lanes/fixes-4.md, fault 2). The strip (DECISIONS 53:
 * small squares under a row's text, four shown, a count on a deck face) took every Row of pictures only inside a list
 * row, whatever the pictures were, so the headphones card in chat 97342039 on mai drew the agent's medium main picture
 * and its small second picture as 40 px squares. A strip is now a Row of icons or avatars only, or of four or more
 * small pictures; a Row of medium or large feature pictures, or of up to three thumbnails, keeps the size asked. On a
 * deck face a Row of small pictures still folds into the count.
 *
 * jsdom lays nothing out, so this reads which of the strip's rules reach each picture: the selectors of the rule that
 * draws a strip square (40 px) and of the rule that counts a face's pictures, matched against the pictures of cards
 * drawn by the real `UiSurface`. The sizes themselves are pinned in styles/cards.test.ts and shot in
 * ui/dev-cards/gallery-fixes-4.*.
 */
import fs from "node:fs";
import path from "node:path";
import { render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import UiSurface from "../UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord, CardSpec } from "../host/cardRecord";

const STYLES = fs.readFileSync(path.resolve(__dirname, "../styles/components.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const FIXTURES = path.resolve(__dirname, "../../../../../runtime/src/ui-cards/recipes/fixtures");

/** The top-level rules of components.css as `{ selector, body }`; at-rule blocks are left out. */
function topRules(text: string): Array<{ selector: string; body: string }> {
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
const selectorsOf = (pattern: RegExp) => RULES.filter((rule) => pattern.test(rule.body)).flatMap((rule) => rule.selector.split(/,(?![^(]*\))/).map((part) => part.trim()));
/** A strip square: the 40 px picture of a list row's strip. */
const SQUARE = selectorsOf(/width:\s*40px;\s*counter-increment:\s*uc-pictures/);
/** A deck face's count of the pictures it folds away. */
const FOLDED = selectorsOf(/width:\s*0;\s*height:\s*0;\s*overflow:\s*hidden/);
const matchesAny = (el: Element, selectors: string[]) => selectors.some((selector) => el.matches(selector));

let serial = 0;
function card(spec: CardSpec, data: Record<string, unknown> = {}): CardRecord {
  serial += 1;
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: `ui_rowstrip${String(serial).padStart(5, "0")}`,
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
/** jsdom anchors a :has() at the element's id and cannot parse React's ids, so every element gets a plain one. */
const draw = (record: CardRecord) => {
  const view = render(<UiSurface card={record} onAction={() => {}} />);
  for (const el of view.container.querySelectorAll("*")) el.id = `uc-strip-${(ids += 1)}`;
  return view;
};
afterEach(() => {
  document.body.innerHTML = "";
});

const pic = (id: string, variant: string) => ({ id, component: "Image", url: `https://images.example.com/${id}.jpg`, description: id, variant });
/** A list row (a Card in a List) whose body opens with a Row of the given pictures, then the item's name. */
const listRow = (pictures: Array<ReturnType<typeof pic>>): CardSpec => ({
  components: [
    { id: "root", component: "List", direction: "vertical", children: ["item"] },
    { id: "item", component: "Card", child: "body" },
    { id: "body", component: "Column", children: ["pictures", "name"] },
    { id: "pictures", component: "Row", align: "center", children: pictures.map((p) => p.id) },
    { id: "name", component: "Text", variant: "h4", text: "Sony WH-1000XM6" },
    ...pictures,
  ],
});

/** The headphones card from chat 97342039 (live-check-3), trimmed to one product: a medium main picture and a small second one. */
const HEADPHONES: CardSpec = {
  components: [
    { id: "root", component: "Column", children: ["results"] },
    { id: "results", component: "List", children: { componentId: "item", path: "/results" } },
    { id: "item", component: "Card", child: "item-content" },
    { id: "item-content", component: "Column", children: ["pictures", "title", "meta"] },
    { id: "pictures", component: "Row", children: ["image", "image2"], align: "center" },
    { id: "image", component: "Image", url: { path: "image" }, description: { path: "alt" }, variant: "mediumFeature", weight: 2 },
    { id: "image2", component: "Image", url: { path: "image2" }, description: { path: "alt2" }, variant: "smallFeature", weight: 1 },
    { id: "title", component: "Text", text: { path: "title" }, variant: "h4" },
    { id: "meta", component: "Text", text: { path: "meta" }, variant: "h5" },
  ],
} as CardSpec;
const PRODUCTS = {
  results: [
    { title: "Sony WH-1000XM6", meta: "€399", image: "https://images.example.com/sony-1.jpg", image2: "https://images.example.com/sony-2.jpg", alt: "Sony, front", alt2: "Sony, side" },
    { title: "Bose QuietComfort Ultra", meta: "€399", image: "https://images.example.com/bose-1.jpg", image2: "https://images.example.com/bose-2.jpg", alt: "Bose, front", alt2: "Bose, side" },
  ],
};

describe("a Row of pictures only in a list row", () => {
  it("draws the agent's medium and small feature pictures at the size asked, not as strip squares (the headphones)", () => {
    const { container } = draw(card(HEADPHONES, PRODUCTS));
    const figures = [...container.querySelectorAll(".uc-figure")];
    expect(figures.map((f) => f.getAttribute("data-variant"))).toEqual(["mediumFeature", "smallFeature", "mediumFeature", "smallFeature"]);
    for (const figure of figures) expect(matchesAny(figure, SQUARE), figure.getAttribute("data-variant") ?? "").toBe(false);
  });

  it("leaves a Row of medium or large feature pictures at their size, and up to three thumbnails at theirs", () => {
    for (const pictures of [
      [pic("a", "mediumFeature"), pic("b", "mediumFeature"), pic("c", "mediumFeature")],
      [pic("a", "largeFeature"), pic("b", "largeFeature")],
      [pic("a", "smallFeature"), pic("b", "smallFeature"), pic("c", "smallFeature")],
    ]) {
      const { container, unmount } = draw(card(listRow(pictures)));
      for (const figure of container.querySelectorAll(".uc-figure")) expect(matchesAny(figure, SQUARE), pictures.map((p) => p.variant).join()).toBe(false);
      unmount();
    }
  });

  it("is a strip of squares when it holds icons or avatars only, or four or more small pictures", () => {
    for (const pictures of [
      [pic("a", "icon"), pic("b", "icon")],
      [pic("a", "avatar"), pic("b", "avatar"), pic("c", "avatar")],
      [pic("a", "smallFeature"), pic("b", "smallFeature"), pic("c", "smallFeature"), pic("d", "smallFeature"), pic("e", "smallFeature")],
    ]) {
      const { container, unmount } = draw(card(listRow(pictures)));
      const figures = [...container.querySelectorAll(".uc-figure")];
      expect(figures).toHaveLength(pictures.length);
      for (const figure of figures) expect(matchesAny(figure, SQUARE), pictures.map((p) => p.variant).join()).toBe(true);
      unmount();
    }
  });

  it("still folds a deck face's small pictures into its count (a card stored from the retired fanned-cards recipe, DECISIONS 84)", () => {
    const { record } = JSON.parse(fs.readFileSync(path.resolve(FIXTURES, "../../fixtures/retired-fanned-cards.json"), "utf8")) as { record: { spec: CardSpec; data: Record<string, unknown> } };
    const { container } = draw(card(record.spec, record.data));
    const strips = [...container.querySelectorAll(".uc-rcard-face .uc-row")].filter((row) => row.querySelector(':scope > .uc-figure[data-variant="smallFeature"]'));
    expect(strips.length).toBeGreaterThan(0);
    for (const strip of strips) for (const figure of strip.querySelectorAll(":scope > .uc-figure")) expect(matchesAny(figure, FOLDED)).toBe(true);
  });
});
