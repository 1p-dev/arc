/**
 * Table (DECISIONS 86): records with a figure per column, drawn whole, figures to the end, a pill and a mark in a
 * cell, and on a phone each row a labelled block when the columns do not fit.
 *
 * jsdom lays nothing out, so the browser's part is stood in for: the table needs NEED pixels as columns, its room is
 * whatever the test sets, and the observer reports a size change when the test says the browser would.
 */
import { act, render, screen, within } from "@testing-library/react";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import UiSurface from "../UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord, CardSpec } from "../host/cardRecord";
import Table from "./Table";
import { host } from "./test-host";

type Observed = { callback: ResizeObserverCallback; targets: Set<Element>; observer: ResizeObserver };
const observers = new Set<Observed>();

class ResizeObserverFake {
  private readonly entry: Observed;
  constructor(callback: ResizeObserverCallback) {
    this.entry = { callback, targets: new Set(), observer: this as unknown as ResizeObserver };
    observers.add(this.entry);
  }
  observe(target: Element) {
    this.entry.targets.add(target);
  }
  unobserve(target: Element) {
    this.entry.targets.delete(target);
  }
  disconnect() {
    this.entry.targets.clear();
    observers.delete(this.entry);
  }
}

/** The browser's report after a layout that changed the watched boxes. */
function report() {
  act(() => {
    for (const { callback, targets, observer } of [...observers]) {
      if (targets.size) callback([...targets].map((target) => ({ target }) as ResizeObserverEntry), observer);
    }
  });
}

/** What the table needs as columns, and the room it has (the card's width). */
const NEED = 520;
let room = 720;
const original = {
  observer: globalThis.ResizeObserver,
  clientWidth: Object.getOwnPropertyDescriptor(Element.prototype, "clientWidth"),
  offsetWidth: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth"),
};

beforeAll(() => {
  globalThis.ResizeObserver = ResizeObserverFake as unknown as typeof ResizeObserver;
  Object.defineProperty(Element.prototype, "clientWidth", {
    configurable: true,
    get(this: Element) {
      return this.classList.contains("uc-table") ? room : 0;
    },
  });
  // As columns the table is as wide as it needs, or its room when that is more; stacked it is its room.
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
    configurable: true,
    get(this: HTMLElement) {
      if (this.tagName !== "TABLE") return 0;
      return this.closest(".uc-table")?.getAttribute("data-layout") === "stacked" ? room : Math.max(NEED, room);
    },
  });
});

afterAll(() => {
  globalThis.ResizeObserver = original.observer;
  if (original.clientWidth) Object.defineProperty(Element.prototype, "clientWidth", original.clientWidth);
  if (original.offsetWidth) Object.defineProperty(HTMLElement.prototype, "offsetWidth", original.offsetWidth);
});

beforeEach(() => {
  room = 720;
});

const COLUMNS = [
  { label: "Pos", key: "pos" },
  { label: "Team", key: "team" },
  { label: "P", key: "played" },
  { label: "GD", key: "gd", align: "end" as const },
  { label: "Pts", key: "pts" },
];
const LEAGUE = [
  { pos: 1, team: { value: "Arsenal", mark: "ARS" }, played: 30, gd: "+45", pts: 72 },
  { pos: 2, team: "Liverpool", played: 30, gd: "+38", pts: 70 },
  { pos: 3, team: { value: "Aston Villa", tone: "success" }, played: 30, gd: "+19", pts: null },
];

const texts = (cells: Element[]) => cells.map((cell) => cell.textContent);

describe("Table (DECISIONS 86)", () => {
  it("draws a table a screen reader reads as one: headings, a row per record, a cell per column, the caption naming it", () => {
    render(<Table {...host()} columns={COLUMNS} rows={LEAGUE} caption="After 30 games" />);
    const table = screen.getByRole("table", { name: "After 30 games" });
    expect(texts(within(table).getAllByRole("columnheader"))).toEqual(["Pos", "Team", "P", "GD", "Pts"]);
    const rows = within(table).getAllByRole("row");
    expect(rows).toHaveLength(4);
    expect(texts(within(rows[1]).getAllByRole("cell"))).toEqual(["1", "ARSArsenal", "30", "+45", "72"]);
    expect(texts(within(rows[3]).getAllByRole("cell"))).toEqual(["3", "Aston Villa", "30", "+19", ""]);
  });

  it("sets figures to the end in tabular figures, text to the start, and a column's own alignment over either", () => {
    const { container } = render(<Table {...host()} columns={COLUMNS} rows={LEAGUE} />);
    const head = [...container.querySelectorAll("th")].map((th) => th.getAttribute("data-align"));
    expect(head).toEqual(["end", null, "end", "end", "end"]);
    const first = [...container.querySelectorAll("tbody tr:first-child td")];
    expect(first.map((td) => td.getAttribute("data-align"))).toEqual(["end", null, "end", "end", "end"]);
    expect(first[0].querySelector(".uc-tnum")).toHaveTextContent("1");
    // "+45" is text written as a figure: aligned by its column, not drawn in tabular figures.
    expect(first[3].querySelector(".uc-tnum")).toBeNull();
  });

  it("draws a pill in its tone and a mark before its text, both on the cell's line", () => {
    const { container } = render(<Table {...host()} columns={COLUMNS} rows={LEAGUE} />);
    const mark = screen.getByRole("img", { name: "ARS" });
    expect(mark).toHaveClass("uc-mark");
    expect(mark.closest(".uc-table-value")).toHaveTextContent("ARSArsenal");
    const pill = container.querySelector("tbody tr:nth-child(3) .uc-badge") as HTMLElement;
    expect(pill).toHaveAttribute("data-tone", "success");
    expect(pill).toHaveTextContent("Aston Villa");
  });

  it("gives the room left to the column of the longest text, or to the one the card names, and never to figures", () => {
    const { container, rerender } = render(<Table {...host()} columns={COLUMNS} rows={LEAGUE} />);
    const filled = () => [...container.querySelectorAll("th")].map((th) => th.getAttribute("data-fill"));
    expect(filled()).toEqual([null, "true", null, null, null]);
    const named = COLUMNS.map((column) => (column.key === "gd" ? { ...column, width: "fill" as const } : column));
    rerender(<Table {...host()} columns={named} rows={LEAGUE} />);
    expect(filled()).toEqual([null, null, null, "true", null]);
    rerender(<Table {...host()} columns={[{ label: "Year", key: "y" }, { label: "Sales", key: "s" }]} rows={[{ y: 2024, s: 10 }]} />);
    expect(filled()).toEqual([null, null]);
  });

  it("draws every row it is given: the gate holds the cap, nothing is cut here", () => {
    const rows = Array.from({ length: 140 }, (_, i) => ({ pos: i + 1, team: `Team ${i + 1}`, played: 30, gd: "0", pts: 1 }));
    const { container } = render(<Table {...host()} columns={COLUMNS} rows={rows} />);
    expect(container.querySelectorAll("tbody tr")).toHaveLength(140);
  });

  it("draws nothing for no rows, no columns or rows it cannot read", () => {
    for (const [columns, rows] of [
      [COLUMNS, []],
      [[], LEAGUE],
      [COLUMNS, "Arsenal 72"],
      [undefined, undefined],
    ] as const) {
      const { container, unmount } = render(<Table {...host()} columns={columns as never} rows={rows as never} />);
      expect(container.innerHTML, JSON.stringify(rows)).toBe("");
      unmount();
    }
  });

  it("keeps the columns while they fit, and makes each row a labelled block when they do not, as the webchat rule says", () => {
    room = 390;
    const { container } = render(<Table {...host()} columns={COLUMNS} rows={LEAGUE} caption="After 30 games" />);
    const box = container.querySelector(".uc-table") as HTMLElement;
    expect(box).toHaveAttribute("data-layout", "stacked");
    // The headings stay for a screen reader; each cell after the row's name says its heading.
    expect(container.querySelector("thead")).toHaveClass("uc-sr");
    const first = [...container.querySelectorAll("tbody tr:first-child td")];
    expect(first.map((td) => td.getAttribute("data-lead"))).toEqual(["true", "true", null, null, null]);
    expect(texts(first)).toEqual(["1", "ARSArsenal", "P30", "GD+45", "Pts72"]);
    for (const label of container.querySelectorAll(".uc-table-label")) {
      expect(label).toHaveAttribute("aria-hidden", "true");
    }
    // An empty cell says nothing, not even its heading.
    const third = [...container.querySelectorAll("tbody tr:nth-child(3) td")];
    expect(third[4]).toHaveAttribute("data-empty", "true");
    expect(third[4].textContent).toBe("");
    expect(screen.getByRole("table", { name: "After 30 games" })).toBeInTheDocument();
  });

  it("goes back to columns when the room grows to what they need, and stacks again when it shrinks", () => {
    room = 390;
    const { container } = render(<Table {...host()} columns={COLUMNS} rows={LEAGUE} />);
    const box = () => container.querySelector(".uc-table") as HTMLElement;
    expect(box()).toHaveAttribute("data-layout", "stacked");
    room = NEED - 1;
    report();
    expect(box()).toHaveAttribute("data-layout", "stacked");
    room = NEED;
    report();
    expect(box()).not.toHaveAttribute("data-layout");
    expect(container.querySelector(".uc-table-label")).toBeNull();
    expect(container.querySelector("thead")).not.toHaveClass("uc-sr");
    room = 400;
    report();
    expect(box()).toHaveAttribute("data-layout", "stacked");
  });

  it("measures new rows as columns first: a narrower table that fits draws as one again", () => {
    room = 390;
    const { container, rerender } = render(<Table {...host()} columns={COLUMNS} rows={LEAGUE} />);
    expect(container.querySelector(".uc-table")).toHaveAttribute("data-layout", "stacked");
    room = 600;
    rerender(<Table {...host()} columns={COLUMNS.slice(0, 2)} rows={LEAGUE} />);
    expect(container.querySelector(".uc-table")).not.toHaveAttribute("data-layout");
  });

  it("takes the card's accessible name over the caption, and a flex weight", () => {
    const { container } = render(<Table {...host()} columns={COLUMNS} rows={LEAGUE} caption="After 30 games" accessibility={{ label: "Premier League table" }} weight={2} />);
    expect(screen.getByRole("table", { name: "Premier League table" })).toBeInTheDocument();
    expect((container.querySelector(".uc-table") as HTMLElement).style.flex).toBe("2 1 0%");
  });
});

describe("Table through the real surface", () => {
  const spec = {
    version: A2UI_VERSION,
    root: "root",
    components: [{ id: "root", component: "Table", columns: COLUMNS, rows: { path: "/standings" }, caption: { path: "/note" } }],
  } as CardSpec;
  const record = (data: Record<string, unknown>, revision = 1): CardRecord => ({
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: "ui_table0000000000000001",
    sessionKey: "agent:main:aa:test",
    projectId: null,
    title: "Premier League",
    spec,
    data,
    finalActions: [],
    wait: false,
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
  });

  it("binds the rows and the caption, and a ui_update to the data moves a score and adds a row", async () => {
    const { container, rerender } = render(<UiSurface card={record({ standings: LEAGUE, note: "After 30 games" })} onAction={() => {}} live />);
    const table = await screen.findByRole("table", { name: "After 30 games" });
    expect(within(table).getAllByRole("row")).toHaveLength(4);
    const moved = [...LEAGUE.slice(0, 2), { ...LEAGUE[2], pts: 61 }, { pos: 4, team: "Spurs", played: 30, gd: "+12", pts: 58 }];
    rerender(<UiSurface card={record({ standings: moved, note: "After 31 games" }, 2)} onAction={() => {}} live />);
    const updated = await screen.findByRole("table", { name: "After 31 games" });
    const rows = within(updated).getAllByRole("row");
    expect(rows).toHaveLength(5);
    expect(texts(within(rows[3]).getAllByRole("cell")).at(-1)).toBe("61");
    expect(texts(within(rows[4]).getAllByRole("cell"))).toEqual(["4", "Spurs", "30", "+12", "58"]);
    expect(container.querySelector('[data-ui-cards="diagnostics"]')).toBeNull();
  });
});
