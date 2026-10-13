/**
 * A row with no picture draws no box (DECISIONS 73: an absent picture is never a miss, a placeholder box is). The
 * places recipe drew an empty grey thumbnail for every row the agent left without a picture (Opus's researched
 * dinner, steering rounds 14 to 19), and the menu's dish rows and ChoiceCards' own rows did the same; a missing
 * picture now draws nothing at every variant, and the row's text takes the width. The recipes as an agent fills them,
 * through the real surface, with their own sample data and with some or all pictures taken out.
 */
import fs from "node:fs";
import path from "node:path";
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import UiSurface from "../UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord, CardSpec } from "../host/cardRecord";

type Recipe = { title: string; components: CardSpec["components"]; data: Record<string, unknown>; finalActions?: string[] };
type Data = Record<string, unknown>;

const recipe = (name: string) =>
  JSON.parse(fs.readFileSync(path.resolve(__dirname, `../../../../../runtime/assets/ui-cards/recipes/${name}.json`), "utf8")) as Recipe;

/** A deck with pictures and site marks: a card stored from the fanned-cards recipe before it was retired (DECISIONS 84). */
const storedDeck = (): Recipe => {
  const { record } = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../../../runtime/src/ui-cards/fixtures/retired-fanned-cards.json"), "utf8")) as {
    record: { title: string; spec: { components: CardSpec["components"] }; data: Record<string, unknown> };
  };
  return { title: record.title, components: record.spec.components, data: record.data };
};

/** A picture's fields, as the recipes name them: the picture, the pictures, a site's mark and the words for them. */
const PICTURE_FIELDS = new Set(["image", "images", "picture", "favicon", "alt"]);

/** The data with every picture taken out, at any depth. */
function withoutPictures(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutPictures);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).filter(([key]) => !PICTURE_FIELDS.has(key)).map(([key, inner]) => [key, withoutPictures(inner)]));
  }
  return value;
}

function draw(r: Recipe, data: Data, uiId: string) {
  const card: CardRecord = {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId,
    sessionKey: "agent:main:aa:test",
    projectId: null,
    title: r.title,
    spec: { components: r.components },
    data,
    finalActions: r.finalActions ?? [],
    wait: (r.finalActions ?? []).length > 0,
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
  return render(<UiSurface card={card} onAction={() => {}} readOnly={false} live />).container;
}

/** A box drawn with no picture in it: the placeholder this file is about. */
const emptyBoxes = (root: Element) => [...root.querySelectorAll(".uc-img-box")].filter((box) => !box.querySelector("img"));

describe("a row with no picture", () => {
  it("draws no box in the rows-that-open card, and its text takes the row", () => {
    const places = recipe("rows-that-open");
    const rows = (places.data.rows as Data[]).map((row, index) => (index === 0 ? row : (withoutPictures(row) as Data)));
    const container = draw(places, { ...places.data, rows }, "ui_placesnopicture0001");

    // Each option round its own radio, which sits beside its words (lane cards-a11y).
    const options = [...container.querySelectorAll('[role="radio"]')].map((radio) => radio.closest(".uc-choice") as Element);
    expect(options).toHaveLength(3);
    // The row that has a picture keeps its thumbnail as before.
    const pictured = options[0].querySelector('figure.uc-figure[data-variant="smallFeature"]');
    expect(pictured?.querySelector("img")?.getAttribute("alt")).toBe("Food at Ember & Rye");
    for (const option of options.slice(1)) {
      expect(option.querySelector(".uc-figure, .uc-img-box")).toBeNull();
      // The row's text is its first part and grows to fill it.
      const row = option.querySelector(".uc-row") as HTMLElement;
      const text = row.firstElementChild as HTMLElement;
      expect(text).toHaveClass("uc-column");
      expect(text.style.flex).toBe("1 1 0%");
    }
    expect(emptyBoxes(container)).toEqual([]);
  });

  it("draws no box beside a dish with no picture in the sections", () => {
    const menu = recipe("sections");
    const sections = (menu.data.sections as Data[]).map((section, index) =>
      index === 0 ? { ...section, items: (section.items as Data[]).map((item, i) => (i === 1 ? withoutPictures(item) : item)) } : section,
    );
    const container = draw(menu, { ...menu.data, sections }, "ui_menunopicture000001");

    expect(container.querySelectorAll("figure.uc-figure img").length).toBeGreaterThan(0);
    expect(emptyBoxes(container)).toEqual([]);
  });

  // The recipes whose items carry a picture, and a deck: with their own sample data every box holds a picture (the deck
  // has an item with no site mark, which drew an empty 24 px box), and with every picture taken out none is drawn.
  it.each(["rows-that-open", "sections", "picture-tiles", "tabbed-detail", "linked-rows", "product-tiles", "a stored deck"])("draws only pictures, never a box, in %s", (name) => {
    const r = name === "a stored deck" ? storedDeck() : recipe(name);
    const sample = draw(r, r.data, `ui_${name.replace(/[^a-z]/g, "")}sample`);
    expect(sample.querySelectorAll(".uc-figure img").length).toBeGreaterThan(0);
    expect(emptyBoxes(sample)).toEqual([]);

    const bare = draw(r, withoutPictures(r.data) as Data, `ui_${name.replace(/[^a-z]/g, "")}bare`);
    expect(bare.querySelectorAll(".uc-figure, .uc-img-box")).toHaveLength(0);
  });
});
