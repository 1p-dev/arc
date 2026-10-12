/**
 * A heading over a list with nothing in it draws nothing (lane cards-row-details-2, after DECISIONS 79): method-card's
 * Ingredients and Method, one-thing's Pros, Cons, Where to buy and Sources, a menu section with no rows, and the same in
 * a card the agent built. A day of a pick is not a section: a day with no slots keeps its name, its note or a dash
 * saying so (live check 2026-10-12, R18). The cards are drawn through the real surface with data as a fill stores it (the
 * recipe's components, the agent's data with a list left out); what draws nothing is a rule of the stylesheet,
 * matched here against the drawn elements (test-styles.ts). A full fill keeps every heading.
 */
import fs from "node:fs";
import path from "node:path";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import UiSurface from "../UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord, CardSpec } from "../host/cardRecord";
import ChoiceCards from "./ChoiceCards";
import FactList from "./FactList";
import { host } from "./test-host";
import { drawn } from "./test-styles";

type Recipe = { title: string; components: CardSpec["components"]; data: Record<string, unknown>; finalActions?: string[] };
type Data = Record<string, unknown>;

const recipe = (name: string) =>
  JSON.parse(fs.readFileSync(path.resolve(__dirname, `../../../../../runtime/assets/ui-cards/recipes/${name}.json`), "utf8")) as Recipe;

let serial = 0;
/** The card a fill stores: the recipe's components (less a dropped pick's action), the agent's data and final actions. */
function card(components: CardSpec["components"], data: Data, finalActions: string[] = []): CardRecord {
  serial += 1;
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: `ui_sectionheadings${String(serial).padStart(5, "0")}`,
    sessionKey: "agent:main:aa:test",
    projectId: null,
    title: "A card",
    spec: { components },
    data,
    finalActions,
    wait: finalActions.length > 0,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: null,
    notes: null,
    createdAt: "2026-10-11T00:00:00.000Z",
    updatedAt: "2026-10-11T00:00:00.000Z",
    answeredEntryId: null,
  };
}

const without = (data: Data, ...keys: string[]) => Object.fromEntries(Object.entries(data).filter(([key]) => !keys.includes(key)));
/** The heading's own element: an overline Text, by its words; it is always in the tree, drawn or not. */
function heading(words: string): Element {
  const found = screen.queryAllByText(words).find((element) => element.closest('[data-variant="overline"]'))?.closest('[data-variant="overline"]');
  if (!found) throw new Error(`no overline reads "${words}"`);
  return found;
}
const byId = (r: Recipe, id: string) => r.components.find((component) => component.id === id) as CardSpec["components"][number];

describe("method-card", () => {
  const method = recipe("method-card");

  it("draws Ingredients and Method over their lists when the data gives both", async () => {
    render(<UiSurface card={card(method.components, method.data)} onAction={() => {}} readOnly live />);
    await screen.findByText("Make the dough");
    expect(drawn(heading("Ingredients"))).toBe(true);
    expect(drawn(heading("Method"))).toBe(true);
  });

  it("draws no Ingredients for a how-to with none, and its list draws no box", async () => {
    const { container } = render(<UiSurface card={card(method.components, without(method.data, "ingredients"))} onAction={() => {}} readOnly live />);
    await screen.findByText("Make the dough");
    expect(drawn(heading("Ingredients"))).toBe(false);
    expect(drawn(heading("Method"))).toBe(true);
    const lists = [...container.querySelectorAll(".uc-list")];
    expect(lists.map(drawn)).toEqual([false, true]);
  });

  it("draws no Method with no steps", async () => {
    render(<UiSurface card={card(method.components, without(method.data, "steps"))} onAction={() => {}} readOnly live />);
    await screen.findByText("500 g strong white flour");
    expect(drawn(heading("Ingredients"))).toBe(true);
    expect(drawn(heading("Method"))).toBe(false);
  });
});

describe("one-thing", () => {
  const one = recipe("one-thing");
  /** The pick taken out, as a fill with `finalActions: []` leaves a selector. */
  const toRead = one.components.map((component) => {
    if (component.id !== "offers") return component;
    const { action: _action, ...rest } = component as Record<string, unknown>;
    return rest as CardSpec["components"][number];
  });

  it("draws Pros, Cons, Where to buy and Sources when the data gives all four", async () => {
    render(<UiSurface card={card(one.components, one.data, one.finalActions)} onAction={() => {}} readOnly={false} live />);
    await screen.findByText("Longest range");
    for (const words of ["Pros", "Cons", "Where to buy", "Sources"]) expect(drawn(heading(words)), words).toBe(true);
  });

  it("draws no Cons and no Sources when the data leaves them out, and their blocks take no room", async () => {
    const { container } = render(<UiSurface card={card(one.components, without(one.data, "cons", "sources"), one.finalActions)} onAction={() => {}} readOnly={false} live />);
    await screen.findByText("Longest range");
    expect(drawn(heading("Pros"))).toBe(true);
    expect(drawn(heading("Where to buy"))).toBe(true);
    expect(drawn(heading("Cons"))).toBe(false);
    expect(drawn(heading("Sources"))).toBe(false);
    // A block that is only the heading and its empty list draws nothing, so the column's gap does not open for it.
    const blocks = [...container.querySelectorAll(".uc-column")].filter((column) => ["Pros", "Cons", "Sources"].includes(column.firstElementChild?.textContent ?? ""));
    expect(blocks.map((block) => [block.firstElementChild?.textContent, drawn(block)])).toEqual([
      ["Pros", true],
      ["Cons", false],
      ["Sources", false],
    ]);
  });

  it("draws no Where to buy, and no footer to choose from nothing, when there are no offers", async () => {
    for (const [components, finalActions] of [
      [toRead, []],
      [one.components, one.finalActions],
    ] as const) {
      const { unmount } = render(<UiSurface card={card(components, without(one.data, "rows"), [...(finalActions ?? [])])} onAction={() => {}} readOnly={false} live />);
      await screen.findByText("Longest range");
      expect(drawn(heading("Where to buy"))).toBe(false);
      expect(screen.queryByRole("button", { name: /Choose|Continue/ })).toBeNull();
      expect(drawn(heading("Sources"))).toBe(true);
      unmount();
    }
  });
});

describe("a section with no rows, and a day with no slots", () => {
  it("sections: a section with no items draws no name", async () => {
    const menu = recipe("sections");
    const sections = menu.data.sections as Array<{ name: string; items: unknown[] }>;
    const data = { ...menu.data, sections: [sections[0], { name: "Desserts", items: [] }, { name: "Drinks" }] };
    render(<UiSurface card={card(menu.components, data)} onAction={() => {}} readOnly live />);
    await screen.findByText("Crispy squid");
    expect(drawn(heading(sections[0]?.name as string))).toBe(true);
    expect(drawn(heading("Desserts"))).toBe(false);
    expect(drawn(heading("Drinks"))).toBe(false);
  });

  /** The dash an empty pick closing a day draws under its name (components.css), as a selector the test can match. */
  const DASH = '.ui-card .uc-text[data-variant="overline"] + .uc-choices-wrap:empty:last-child';
  const dayOf = (name: string) => heading(name).parentElement as HTMLElement;

  it("time-slots: a day with no entries keeps its name, with its note when it has one and a dash when it has none", async () => {
    const slots = recipe("time-slots");
    const weeks = slots.data.weeks as Array<{ name: string; badge: unknown; days: Array<{ name: string; note?: string; entries?: unknown[] }> }>;
    const first = weeks[0] as (typeof weeks)[number];
    const data = { ...slots.data, weeks: [{ ...first, days: [...first.days, { name: "Sat 18 Oct", entries: [] }] }] };
    const components = slots.components.map((component) =>
      component.id === "weeks" ? { ...component, tabs: (component.tabs as unknown[]).slice(0, 1) } : component,
    ).filter((component) => component.id !== "week2" && component.id !== "week3");
    render(<UiSurface card={card(components, data, slots.finalActions)} onAction={() => {}} readOnly={false} live />);
    await screen.findByText("Tue 14 Oct");
    expect(drawn(heading("Tue 14 Oct"))).toBe(true);
    // The sample's own full day: its name and its note, and no dash (the note says it).
    expect(first.days.find((day) => day.name === "Wed 15 Oct")).toEqual({ name: "Wed 15 Oct", note: "Fully booked", entries: [] });
    expect(drawn(heading("Wed 15 Oct"))).toBe(true);
    expect(drawn(dayOf("Wed 15 Oct"))).toBe(true);
    expect(drawn(screen.getByText("Fully booked"))).toBe(true);
    expect(dayOf("Wed 15 Oct").querySelector(".uc-choices-wrap")?.matches(DASH)).toBe(false);
    // A day with neither: its name, and the dash under it.
    expect(drawn(heading("Sat 18 Oct"))).toBe(true);
    expect(drawn(dayOf("Sat 18 Oct"))).toBe(true);
    expect(dayOf("Sat 18 Oct").querySelector(".uc-choices-wrap")?.matches(DASH)).toBe(true);
    expect(dayOf("Tue 14 Oct").querySelector(".uc-choices-wrap")?.matches(DASH)).toBe(false);
  });

  it("time-slots as mai filled it in the recheck: the news in a day's name is kept, Thursday fully booked and Sunday closed", async () => {
    // Card ui_vdjv64jc5z2dtkw64uzl: the recipe's components before the note, the days' news in their names.
    const slots = recipe("time-slots");
    const components = slots.components
      .filter((component) => !["week2", "week3", "day-note"].includes(component.id))
      .map((component) => (component.id === "weeks" ? { ...component, tabs: (component.tabs as unknown[]).slice(0, 1) } : component.id === "day" ? { ...component, children: ["day-name", "day-entries"] } : component));
    const days = [
      { name: "Thursday 16 October · Fully booked (no tasting slots)", entries: [] },
      { name: "Friday 17 October", entries: [{ value: "fri17-1000", title: "Tasting at the hamper shop", meta: "10:00" }] },
      { name: "Sunday 19 October · Shop closed (no tasting slots)", entries: [] },
    ];
    render(<UiSurface card={card(components, { weeks: [{ name: "16–19 October", badge: { label: "1 slot", tone: "info" }, days }] }, ["choose"])} onAction={() => {}} readOnly={false} live />);
    await screen.findByText("Friday 17 October");
    for (const name of ["Thursday 16 October · Fully booked (no tasting slots)", "Sunday 19 October · Shop closed (no tasting slots)"]) {
      expect(drawn(heading(name)), name).toBe(true);
      expect(drawn(dayOf(name)), name).toBe(true);
    }
  });
});

describe("a card the agent built", () => {
  const built = (components: CardSpec["components"], data: Data = {}) => render(<UiSurface card={card(components, data)} onAction={() => {}} readOnly live />);

  it("draws no overline over an empty list, grid, fact list or choice, and keeps one over a list with items", async () => {
    built(
      [
        { id: "root", component: "Column", children: ["h-list", "list", "h-grid", "grid", "h-facts", "facts", "h-pick", "pick", "h-kept", "kept"] },
        { id: "h-list", component: "Text", text: "Amenities", variant: "overline" },
        { id: "list", component: "List", children: { componentId: "item", path: "/amenities" } },
        { id: "item", component: "Text", text: { path: "text" } },
        { id: "h-grid", component: "Text", text: "Figures", variant: "overline" },
        { id: "grid", component: "Grid", children: { componentId: "item", path: "/figures" } },
        { id: "h-facts", component: "Text", text: "Specs", variant: "overline" },
        { id: "facts", component: "FactList", facts: { path: "/specs" } },
        { id: "h-pick", component: "Text", text: "Rooms", variant: "overline" },
        { id: "pick", component: "ChoiceCards", options: { path: "/rooms" }, columns: 1 },
        { id: "h-kept", component: "Text", text: "Nearby", variant: "overline" },
        { id: "kept", component: "List", children: { componentId: "item", path: "/nearby" } },
      ] as CardSpec["components"],
      { nearby: [{ text: "The harbour, 5 min on foot" }] },
    );
    await screen.findByText("The harbour, 5 min on foot");
    for (const words of ["Amenities", "Figures", "Specs", "Rooms"]) expect(drawn(heading(words)), words).toBe(false);
    expect(drawn(heading("Nearby"))).toBe(true);
  });

  it("keeps a name over an empty strip of pictures, and an overline over its figure: only an overline over a list is a heading", async () => {
    built(
      [
        { id: "root", component: "Column", children: ["name", "strip", "label", "value"] },
        { id: "name", component: "Text", text: "Hotel Isarblick", variant: "h4" },
        { id: "strip", component: "List", direction: "horizontal", children: { componentId: "pic", path: "/pictures" } },
        { id: "pic", component: "Image", url: { path: "url" }, variant: "smallFeature" },
        { id: "label", component: "Text", text: "Rating", variant: "overline" },
        { id: "value", component: "Text", text: "4.6", variant: "h2" },
      ] as CardSpec["components"],
    );
    await screen.findByText("Hotel Isarblick");
    expect(drawn(screen.getByText("Hotel Isarblick"))).toBe(true);
    expect(drawn(heading("Rating"))).toBe(true);
    expect(drawn(screen.getByText("4.6"))).toBe(true);
  });
});

describe("an empty list draws an empty box", () => {
  it("a choice with no options draws no rows and no footer, even with an action", () => {
    const { container } = render(
      <div className="ui-card">
        <ChoiceCards {...host()} options={[]} columns={1} action={{ event: { name: "choose" } }} />
      </div>,
    );
    expect(container.querySelector(".uc-choices-wrap")).toBeEmptyDOMElement();
    expect(screen.queryByRole("button")).toBeNull();
    expect(drawn(container.querySelector(".uc-choices-wrap"))).toBe(false);
  });

  it("a fact list with no facts draws no list, and one with facts draws them", () => {
    const { container, rerender } = render(
      <div className="ui-card">
        <FactList {...host()} facts={[]} />
      </div>,
    );
    expect(container.querySelector(".uc-facts-wrap")).toBeEmptyDOMElement();
    rerender(
      <div className="ui-card">
        <FactList {...host()} facts={[{ label: "Bags", value: "Cabin only" }]} />
      </div>,
    );
    expect(drawn(screen.getByText("Bags"))).toBe(true);
  });
});

// The recipes' own headings named in the brief are overlines over a list, so the rule reaches them all.
describe("the recipes' headings", () => {
  it("are overlines directly over their list in method-card and one-thing", () => {
    const method = recipe("method-card");
    const one = recipe("one-thing");
    for (const [r, label, list] of [
      [method, "ingredients-label", "ingredients"],
      [method, "method-label", "steps"],
      [one, "pros-label", "pros-list"],
      [one, "cons-label", "cons-list"],
      [one, "offers-label", "offers"],
      [one, "sources-label", "sources"],
    ] as const) {
      expect(byId(r, label)).toMatchObject({ component: "Text", variant: "overline" });
      expect(["List", "Grid", "FactList", "ChoiceCards"]).toContain(byId(r, list).component);
      const parent = r.components.find((component) => Array.isArray(component.children) && (component.children as string[]).includes(label));
      const siblings = parent?.children as string[];
      expect(siblings[siblings.indexOf(label) + 1], label).toBe(list);
    }
  });
});
