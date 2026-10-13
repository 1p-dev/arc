/**
 * What opens under a row, through the real surface (DECISIONS 79, lane cards-row-details): route-rows' disclosure says
 * the data's words (a fill gives "Details" where the data has something to open and no words), and draws nothing for a
 * fare with nothing behind it, as the operator's screenshot showed a "Fare rules" chevron opening onto nothing; the
 * rows-that-open detail draws nothing under a picked place with no hours and no links. Rows that have something to
 * open draw as they did. What draws nothing is a rule of the stylesheet, matched here against the drawn elements.
 */
import fs from "node:fs";
import path from "node:path";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import UiSurface from "../UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord, CardSpec } from "../host/cardRecord";
import { drawn } from "./test-styles";

/** An option round its own control: the radio or the checkbox sits beside the option's words and links (lane cards-a11y). */
const optionOf = (control: Element | undefined) => control?.closest(".uc-choice") as HTMLElement;

type Recipe = { title: string; components: CardSpec["components"]; data: Record<string, unknown>; finalActions?: string[] };
type Data = Record<string, unknown>;

const recipe = (name: string) =>
  JSON.parse(fs.readFileSync(path.resolve(__dirname, `../../../../../runtime/assets/ui-cards/recipes/${name}.json`), "utf8")) as Recipe;

/** The card a fill stores: the recipe's components with the data as the fill gave it. */
function card(r: Recipe, data: Data, uiId: string, revision = 1): CardRecord {
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId,
    sessionKey: "agent:main:aa:test",
    projectId: null,
    title: r.title,
    spec: { components: r.components },
    data,
    finalActions: r.finalActions ?? [],
    wait: true,
    round: 1,
    revision,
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

const route = recipe("route-rows");
const fares = route.data.flights as Data[];
/** A fare as an agent sends it with nothing more to say: no rules and no words for them. */
const bare = (fare: Data) => {
  const { rules: _rules, detailsLabel: _label, ...rest } = fare;
  return rest;
};
/** The disclosure toggles a person sees: in the tree, and no rule of the stylesheet hiding them. */
const toggles = () => screen.queryAllByRole("button", { name: /Fare rules|Details|Bags and changes/ }).filter(drawn);

describe("route-rows: the disclosure under a fare", () => {
  it("draws the sample's three Fare rules, each opening its own facts, as before", async () => {
    render(<UiSurface card={card(route, route.data, "ui_rowdetailssample0001")} onAction={() => {}} readOnly={false} live />);
    await screen.findByText("£142");
    expect(toggles().map((toggle) => toggle.textContent)).toEqual(["Fare rules", "Fare rules", "Fare rules"]);
    fireEvent.click(toggles()[0] as HTMLElement);
    const body = document.getElementById(toggles()[0]?.getAttribute("aria-controls") as string) as HTMLElement;
    expect(within(body).getByText("Bags")).toBeInTheDocument();
  });

  it("says the data's words, else Details, and draws nothing for a fare with nothing behind it", async () => {
    // As the fill stores it: words given on one fare, Details on one with rules and none, nothing on the bare fare.
    const data = { ...route.data, flights: [{ ...fares[0], detailsLabel: "Bags and changes" }, { ...fares[1], detailsLabel: "Details" }, bare(fares[2] as Data)] };
    const { container } = render(<UiSurface card={card(route, data, "ui_rowdetailsmixed00001")} onAction={() => {}} readOnly={false} live />);
    await screen.findByText("£176");
    expect(toggles().map((toggle) => toggle.textContent)).toEqual(["Bags and changes", "Details"]);
    const rows = screen.getAllByRole("radio").map(optionOf);
    expect(rows.map((row) => [...row.querySelectorAll('[data-view="Disclosure"]')].filter(drawn).length)).toEqual([1, 1, 0]);
    // The bare fare's row draws no chevron and no label: nothing of a disclosure is left in it.
    expect(rows[2]?.querySelector(".uc-disc-chev")).toBeNull();
    expect(rows[2]).not.toHaveTextContent(/Fare rules|Details/);
    expect([...container.querySelectorAll(".uc-disc")].filter(drawn)).toHaveLength(2);
  });

  it("draws nothing for words with nothing behind them: an empty list of rules under the agent's own label", async () => {
    // The operator's screenshot: the chevron and the label, and nothing to open.
    const data = { ...route.data, flights: [{ ...fares[0], rules: [] }, { ...bare(fares[1] as Data), detailsLabel: "Fare rules" }, fares[2]] };
    render(<UiSurface card={card(route, data, "ui_rowdetailsempty00001")} onAction={() => {}} readOnly={false} live />);
    await screen.findByText("£176");
    expect(toggles().map((toggle) => toggle.textContent)).toEqual(["Fare rules"]);
    const rows = screen.getAllByRole("radio").map(optionOf);
    expect(rows.map((row) => drawn(within(row).queryByRole("button", { name: "Fare rules" })))).toEqual([false, false, true]);
  });

  it("comes back when an update gives the fare something to open", async () => {
    const before = { ...route.data, flights: [fares[0], { ...fares[1], rules: [] }, fares[2]] };
    const { rerender } = render(<UiSurface card={card(route, before, "ui_rowdetailsupdate0001")} onAction={() => {}} readOnly={false} live />);
    await screen.findByText("£98");
    expect(toggles()).toHaveLength(2);
    const after = { ...before, flights: [fares[0], fares[1], fares[2]] };
    rerender(<UiSurface card={card(route, after, "ui_rowdetailsupdate0001", 2)} onAction={() => {}} readOnly={false} live />);
    await screen.findByText("£98");
    expect(toggles()).toHaveLength(3);
    expect(drawn(within(optionOf(screen.getAllByRole("radio")[1])).getByRole("button", { name: "Fare rules" }))).toBe(true);
  });
});

describe("rows-that-open: the detail under a picked place", () => {
  const places = recipe("rows-that-open");
  const rows = places.data.rows as Data[];
  /** The rows with the second place bare: no hours, no menu, no map, no phone. */
  const data = {
    ...places.data,
    rows: rows.map((row, index) => {
      if (index !== 1) {
        return row;
      }
      const { hours: _hours, menu: _menu, map: _map, phone: _phone, ...rest } = row;
      return rest;
    }),
  };

  it("opens a picked place's hours and links, and nothing under a picked place that has none", async () => {
    render(<UiSurface card={card(places, data, "ui_rowdetailsplaces0001")} onAction={() => {}} readOnly={false} live />);
    await screen.findByText("Little Saffron");
    const [ember, saffron] = screen.getAllByRole("radio") as HTMLElement[];
    const detailOf = (row: HTMLElement) => optionOf(row).querySelector(".uc-detail") as HTMLElement;
    // A row with something to open keeps its detail, folded until picked, as before.
    expect(drawn(detailOf(ember as HTMLElement))).toBe(true);
    fireEvent.click(ember as HTMLElement);
    expect(detailOf(ember as HTMLElement)).not.toHaveAttribute("data-collapsed");
    expect(within(detailOf(ember as HTMLElement)).getByText("Mon to Sat 12:00 to 23:00, Sun 12:00 to 21:00")).toBeInTheDocument();
    // The bare place has no detail to draw, picked or not.
    expect(drawn(detailOf(saffron as HTMLElement))).toBe(false);
    fireEvent.click(saffron as HTMLElement);
    expect(saffron).toHaveAttribute("aria-checked", "true");
    expect(drawn(detailOf(saffron as HTMLElement))).toBe(false);
  });
});
