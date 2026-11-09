/**
 * The compare's rows from the data through the real surface (lane cards-compare-rows): the spec-table recipe as an agent
 * fills it, its `specs` List repeating one Row per item of `/rows`, each Row bound to its own item (the label, then a
 * value and a best cell per product), as many rows as the data has, between the pictured head and the Choose buttons.
 * The DOM is the one the table's rules in components.css read: the rows' List sits in the table's own item after the
 * head, its first row taking the table's hairline at the cells' 9 px.
 */
import fs from "node:fs";
import path from "node:path";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { vi } from "vitest";
import UiSurface from "../UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord, CardSpec } from "../host/cardRecord";

type Row = { label: string; cells: Array<{ value?: string; best?: string }> };
const recipe = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../../../runtime/assets/ui-cards/recipes/spec-table.json"), "utf8")) as {
  title: string;
  components: CardSpec["components"];
  data: { products: Array<{ value: string; title: string }>; rows: Row[]; verdict: string };
  finalActions: string[];
};

function compareCard(rows: Row[] = recipe.data.rows): CardRecord {
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: "ui_comparerowsabcdefgh",
    sessionKey: "agent:main:aa:test",
    projectId: null,
    title: recipe.title,
    // The recipe holds nothing the canon normalises, so its components are the stored spec.
    spec: { components: recipe.components },
    data: { ...recipe.data, rows },
    finalActions: recipe.finalActions,
    wait: true,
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

/** The table: the head's item, the rows' item holding their own List, the pick's item. */
function table(container: HTMLElement) {
  const outer = container.querySelector("ul.uc-list") as HTMLElement;
  const items = [...outer.children] as HTMLElement[];
  const rows = [...(items[1]?.querySelector(":scope > ul.uc-list")?.children ?? [])] as HTMLElement[];
  const cells = (row: HTMLElement) => [...row.querySelectorAll(":scope > .uc-row > .uc-text")].map((cell) => [cell.textContent, cell.getAttribute("data-tone")]);
  return { outer, items, rows, cells };
}

describe("the compare's rows from the data, through the real surface", () => {
  it("keeps a blank cell's column, so the cells after it stay under their own product", async () => {
    // mai, 2026-11-09: an agent left unknown specs blank, as the layout rule asks, and each blank cell drew
    // nothing, so the row's later values slid one product left.
    const rows: Row[] = [
      { label: "Heat-up", cells: [{ best: "3 seconds" }, { value: "" }, { value: "" }] },
      { label: "Built-in grinder", cells: [{ value: "" }, { value: "" }, { best: "Yes" }] },
    ];
    const { container } = render(<UiSurface card={compareCard(rows)} onAction={vi.fn()} readOnly={false} live />);
    await screen.findByText("Corvo Book 14");
    const { rows: drawn, cells } = table(container);
    expect(cells(drawn[0] as HTMLElement)).toEqual([
      ["Heat-up", null],
      ["3 seconds", "success"],
      ["", null],
      ["", null],
    ]);
    expect(cells(drawn[1] as HTMLElement)).toEqual([
      ["Built-in grinder", null],
      ["", null],
      ["", null],
      ["Yes", "success"],
    ]);
    expect(drawn[0]?.querySelector('[data-blank][aria-hidden="true"]')).not.toBeNull();
  });

  it("draws a row per spec, eight for eight, each its label then a cell per product, the best in green", async () => {
    const { container } = render(<UiSurface card={compareCard()} onAction={vi.fn()} readOnly={false} live />);
    await screen.findByText("Corvo Book 14");
    const { items, rows, cells } = table(container);
    expect(items).toHaveLength(3);
    expect(rows).toHaveLength(8);
    expect(rows.map((row) => row.querySelector(".uc-text")?.textContent)).toEqual(["Price", "Processor", "Memory", "Storage", "Screen", "Weight", "Battery", "Ports"]);
    // A cell left out of the item draws nothing: three cells a row, whichever of value or best each has.
    expect(cells(rows[0] as HTMLElement)).toEqual([
      ["Price", null],
      ["£1,099", "success"],
      ["£1,449", null],
      ["£1,299", null],
    ]);
    expect(cells(rows[7] as HTMLElement)).toEqual([
      ["Ports", null],
      ["2 USB-C", null],
      ["2 USB-C, 2 USB-A, HDMI", "success"],
      ["2 USB-C, USB-A", null],
    ]);
    expect(container.querySelector('[data-ui-cards="diagnostics"]')).toBeNull();
  });

  it("draws three rows for three specs and none for none, the head and the buttons as they were", async () => {
    for (const count of [3, 0]) {
      const { container, unmount } = render(<UiSurface card={compareCard(recipe.data.rows.slice(0, count))} onAction={vi.fn()} readOnly={false} live />);
      await screen.findByText("Fenwick Air 13");
      const { items, rows } = table(container);
      expect(rows, String(count)).toHaveLength(count);
      expect(items[0]?.querySelectorAll(".uc-img-box")).toHaveLength(3);
      expect(screen.getAllByRole("button", { name: /^Choose / })).toHaveLength(3);
      unmount();
    }
  });

  it("puts the rows' List in the table's item after the head, its first row led by a text: the shape the table's 9 px rule reads", async () => {
    const { container } = render(<UiSurface card={compareCard()} onAction={vi.fn()} readOnly={false} live />);
    await screen.findByText("Corvo Book 14");
    const { outer, items } = table(container);
    const second = items[1] as HTMLElement;
    expect(outer).toHaveAttribute("data-direction", "vertical");
    expect(second.previousElementSibling).toBe(items[0]);
    const inner = second.querySelector(":scope > ul.uc-list") as HTMLElement;
    expect(inner).toHaveAttribute("data-direction", "vertical");
    expect(inner.querySelector(":scope > li:first-child > .uc-row > .uc-text")?.textContent).toBe("Price");
    // Nothing else in the item: the hairline over the first row is the item's own.
    expect(second.children).toHaveLength(1);
  });

  it("answers a Choose under a column with that product", async () => {
    const onAction = vi.fn();
    render(<UiSurface card={compareCard()} onAction={onAction} readOnly={false} live />);
    await screen.findByText("Corvo Book 14");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Choose Corvo Book 14" }));
    });
    expect(onAction).toHaveBeenCalledWith(expect.objectContaining({ name: "choose", values: { selection: "corvo" } }));
  });
});
