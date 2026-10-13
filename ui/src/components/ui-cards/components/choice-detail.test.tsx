/**
 * A choice row's detail through the real surface (DECISIONS 67): the rows-that-open recipe as an agent sends it, its `detail`
 * template expanded by the engine once per row and bound to that row's item as the row template is, opened under the
 * picked row and pressed through to the footer's answer.
 */
import fs from "node:fs";
import path from "node:path";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { vi } from "vitest";
import UiSurface from "../UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord, CardSpec } from "../host/cardRecord";

/** An option round its own control: the radio or the checkbox sits beside the option's words and links (lane cards-a11y). */
const optionOf = (control: Element | undefined) => control?.closest(".uc-choice") as HTMLElement;

const recipe = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../../../runtime/assets/ui-cards/recipes/rows-that-open.json"), "utf8")) as {
  title: string;
  components: CardSpec["components"];
  data: Record<string, unknown>;
  finalActions: string[];
};

function placesCard(): CardRecord {
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: "ui_placesdetailabcdefg",
    sessionKey: "agent:main:aa:test",
    projectId: null,
    title: recipe.title,
    // The recipe holds nothing the canon normalises, so its components are the stored spec.
    spec: { components: recipe.components },
    data: recipe.data,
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

describe("a choice row's detail through the real surface", () => {
  it("draws each row's own hours and Menu, Map and Call, folded until its row is picked, and answers through the footer", async () => {
    const onAction = vi.fn();
    const { container } = render(<UiSurface card={placesCard()} onAction={onAction} readOnly={false} live />);
    await screen.findByText("Little Saffron");
    const rows = screen.getAllByRole("radio");
    expect(rows).toHaveLength(3);
    const details = rows.map((row) => optionOf(row).querySelector(".uc-detail") as HTMLElement);
    // Bound per row, as the row template is: each row's own hours and its own call.
    expect(details.map((detail) => detail.querySelector('.uc-text[data-variant="caption"]')?.textContent)).toEqual([
      "Mon to Sat 12:00 to 23:00, Sun 12:00 to 21:00",
      "Every day 17:00 to 22:30",
      "Mon to Fri 11:30 to 21:30",
    ]);
    expect([...details[1].querySelectorAll("a")].map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
      ["Menu", "https://www.littlesaffron.co.uk/menus"],
      ["Map", "https://www.google.com/maps/search/?api=1&query=Little+Saffron+Borough+London"],
      ["Call", "tel:+44 20 7946 0456"],
    ]);
    expect(details.map((detail) => detail.getAttribute("aria-hidden"))).toEqual(["true", "true", "true"]);
    await act(async () => {
      fireEvent.click(rows[1]);
    });
    expect(details[1]).not.toHaveAttribute("aria-hidden");
    expect(screen.getByText("Selected: Little Saffron")).toBeInTheDocument();
    expect(onAction).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Book a table" }));
    });
    expect(onAction).toHaveBeenCalledWith(expect.objectContaining({ name: "choose", values: { selection: "saffron" } }));
    expect(container.querySelector('[data-ui-cards="diagnostics"]')).toBeNull();
  });
});
