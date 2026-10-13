/**
 * The recipes steering round 24 found wanting (lane cards-recipe-fixes), drawn through the real surface as an agent
 * fills them: time-slots as days of timed entries (a tap answers with the time, or nothing to answer when the card is
 * to read), sections as rows under headings with no prices, and the rows-that-open card used for hotels, whose link
 * and pick read the data's words or neutral ones, and whose detail draws no restaurant's Menu or Call where the data
 * has none.
 */
import fs from "node:fs";
import path from "node:path";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import UiSurface from "../UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord, CardSpec } from "../host/cardRecord";

type Recipe = { title: string; components: CardSpec["components"]; data: Record<string, unknown>; finalActions?: string[] };
type Data = Record<string, unknown>;

const recipe = (name: string) =>
  JSON.parse(fs.readFileSync(path.resolve(__dirname, `../../../../../runtime/assets/ui-cards/recipes/${name}.json`), "utf8")) as Recipe;

/** The card a fill stores: the recipe's components (less what the fill dropped), the agent's data and final actions. */
function card(r: Recipe, data: Data, uiId: string, components = r.components, finalActions = r.finalActions ?? []): CardRecord {
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId,
    sessionKey: "agent:main:aa:test",
    projectId: null,
    title: r.title,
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

/** A component without its action, as a fill with `finalActions: []` leaves a selector. */
const withoutActions = (components: CardSpec["components"]) =>
  components.map((component) => {
    const { action: _action, ...rest } = component as Record<string, unknown>;
    return rest as CardSpec["components"][number];
  });

describe("time-slots: days of timed entries", () => {
  const slots = recipe("time-slots");

  it("draws a tile per week with its pill, and each day's entries with the time, its pill and its words", async () => {
    const { container } = render(<UiSurface card={card(slots, slots.data, "ui_timeslotsshow0000001")} onAction={() => {}} readOnly={false} live />);
    await screen.findByText("Tue 14 Oct");
    // The demo's week tiles: one tab each, its pill on it (DECISIONS 67).
    expect(screen.getAllByRole("tab")).toHaveLength(3);
    expect(screen.getByRole("tab", { name: /This week/ })).toHaveTextContent("2 left");
    // A day is its overline over a group of entries named by the day; an entry carries its time, title, pill and words.
    const days = screen.getAllByRole("radiogroup");
    expect(days.map((day) => day.getAttribute("aria-label"))).toEqual(["Tue 14 Oct", "Thu 16 Oct"]);
    const [radio] = screen.getAllByRole("radio");
    // The entry's words name its radio, which sits beside them (lane cards-a11y).
    expect(radio).toHaveAccessibleName(/^16:00 to 16:30/);
    const entry = radio?.closest(".uc-choice");
    expect(entry).toHaveTextContent("16:00 to 16:30");
    expect(entry).toHaveTextContent("Stage 3");
    expect(entry).toHaveTextContent("1 space");
    expect(entry).toHaveTextContent("Pool 2, with Sam.");
    // Nothing of the approval plan the recipe used to draw.
    expect(container.textContent).not.toMatch(/Approve|Suggest changes/);
    expect(container.querySelector(".uc-btn")).toBeNull();
  });

  it("answers with the time a tap picks, as a one-tap question does", async () => {
    const onAction = vi.fn();
    render(<UiSurface card={card(slots, slots.data, "ui_timeslotspick0000001")} onAction={onAction} readOnly={false} live />);
    await screen.findByText("Thu 16 Oct");
    fireEvent.click(screen.getAllByRole("radio")[1] as HTMLElement);
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onAction.mock.calls[0]?.[0]).toMatchObject({ name: "choose" });
    expect(JSON.stringify(onAction.mock.calls[0]?.[0])).toContain("thu16-1730");
  });

  it("answers nothing as a card to read (finalActions [])", async () => {
    const onAction = vi.fn();
    const week = { weeks: (slots.data.weeks as Data[]).slice(1, 2) };
    const components = withoutActions(slots.components).map((component) =>
      component.component === "Tabs" ? { ...component, tabs: (component.tabs as Data[]).slice(0, 1) } : component,
    );
    const { container } = render(<UiSurface card={card(slots, week, "ui_timeslotsread0000001", components, [])} onAction={onAction} readOnly={false} live />);
    await screen.findByText("Mon 20 Oct");
    expect(screen.getAllByRole("tab")).toHaveLength(1);
    fireEvent.click(screen.getAllByRole("radio")[0] as HTMLElement);
    expect(onAction).not.toHaveBeenCalled();
    expect(container.querySelector(".uc-foot, .uc-btn")).toBeNull();
  });
});

describe("sections: rows under headings with no prices", () => {
  it("draws each row's name and line under its heading, with no price, picture or marks drawn where there are none", async () => {
    const sections = recipe("sections");
    const changelog = {
      sections: [
        { name: "2.4 · 8 Oct", items: [{ title: "Added", description: "Dark mode for the reader." }, { title: "Fixed", description: "Sync keeps highlights once." }] },
        { name: "2.3 · 24 Sep", items: [{ title: "Changed", description: "Faster search." }] },
      ],
      href: "https://example.com/changelog",
      link: "The full changelog",
    };
    const { container } = render(<UiSurface card={card(sections, changelog, "ui_sectionsplain0000001")} onAction={() => {}} readOnly={false} live />);
    await screen.findByText("2.4 · 8 Oct");
    const rows = [...container.querySelectorAll('[data-view="Card"]')];
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      // The name and the line, nothing else: no picture box, no pill, no empty price text.
      expect(row.querySelector(".uc-figure, .uc-img-box, .uc-badge")).toBeNull();
      expect([...row.querySelectorAll(".uc-text")].map((text) => text.textContent)).toEqual([expect.any(String), expect.any(String)]);
    }
    expect(screen.getByRole("link", { name: /The full changelog/ })).toHaveAttribute("href", "https://example.com/changelog");
  });
});

describe("rows-that-open used for hotels", () => {
  it("reads the data's words on each link, and draws no Menu or Call where the data has no menu or phone", async () => {
    const places = recipe("rows-that-open");
    const rows = (places.data.rows as Data[]).map((row, index) => {
      const { menu: _menu, phone: _phone, link: _link, ...rest } = row;
      return { ...rest, title: ["The Lindenhof", "Hotel Isarblick", "Kronprinz"][index], link: index === 0 ? "Rooms at the Lindenhof" : "See the page" };
    });
    const { container } = render(<UiSurface card={card(places, { rows }, "ui_placeshotels00000001")} onAction={() => {}} readOnly={false} live />);
    await screen.findByText("The Lindenhof");
    expect(screen.getByRole("link", { name: /Rooms at the Lindenhof/ })).toBeInTheDocument();
    expect(screen.getAllByRole("link", { name: /See the page/ })).toHaveLength(2);
    expect(container.textContent).not.toMatch(/See the restaurant|See the hotel/);
    // The pick's words: none given, so the footer's own, never the restaurant's "Book a table" or "Choose one to book".
    expect(container.textContent).not.toMatch(/Book a table|to book/);
    expect(screen.getByText("Choose one")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Continue/ })).toBeInTheDocument();
    // A row's detail: the map, and no dead Menu or Call words for a hotel that has neither.
    fireEvent.click(screen.getAllByRole("radio")[0] as HTMLElement);
    const detail = screen.getAllByRole("radio")[0]?.closest(".uc-choice")?.querySelector(".uc-detail") as HTMLElement;
    expect(detail).not.toBeNull();
    expect(detail.textContent).toContain("Map");
    expect(detail.textContent).not.toMatch(/Menu|Call/);
  });
});
