/** @vitest-environment jsdom */
// The live card from mai on 2026-10-08, drawn through the real engine and
// registry: "A little about you", a FormFlow holding a Tabs with a required
// TextField in each tab. It submitted with both fields empty, because a tab's
// `child` reached the view as a bare component id, so neither panel drew
// anything and no field registered with the form. The engine now resolves a
// record list's component references (`Tabs.tabs[].child`, from the canon's
// RECORD_FIELDS) and the binding draws them; every panel stays mounted, and a
// held-back submit brings the first missing field's tab forward.
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import UiSurface from "./UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "./host/canon";
import type { CardRecord, CardSpec } from "./host/cardRecord";
import { VIEWS } from "./host/registry";
import { refFields } from "./host/engine";

function card(spec: CardSpec, data: Record<string, unknown>): CardRecord {
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: "ui_tabsformtabsform01",
    sessionKey: "agent:main:aa:test",
    projectId: null,
    title: "A little about you",
    spec,
    data,
    finalActions: ["submit"],
    wait: true,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: null,
    notes: null,
    createdAt: "2026-10-08T00:00:00.000Z",
    updatedAt: "2026-10-08T00:00:00.000Z",
    answeredEntryId: null,
  };
}

const SPEC = {
  components: [
    { id: "root", component: "FormFlow", title: "A little about you", description: "Complete both steps, then submit.", action: { event: { name: "submit" } }, children: ["tabs"] },
    // The second title is bound, as the plan review card binds its week names.
    { id: "tabs", component: "Tabs", tabs: [{ title: "1. Your name", child: "name" }, { title: { path: "/labels/city" }, child: "city" }] },
    { id: "name", component: "TextField", label: "Your name", required: true, value: { path: "/name" } },
    { id: "city", component: "TextField", label: "Favourite city", required: true, value: { path: "/city" } },
  ],
} as unknown as CardSpec;

const input = (name: RegExp) => screen.getByRole("textbox", { name }) as HTMLInputElement;
/** What an answered field reads back, found by its question. */
const readBack = (question: RegExp) => screen.getByText(question, { selector: ".uc-field-label" }).closest(".uc-field")?.querySelector(".uc-field-answer") as HTMLElement;

describe("a FormFlow holding a Tabs, drawn through the engine", () => {
  it("resolves a tab's child as the engine's nested reference", () => {
    const tabs = VIEWS.find((view) => view.name === "Tabs")!;
    expect(tabs.nested.get("tabs")).toEqual(["child"]);
    expect(refFields(tabs.schema).get("tabs")).toEqual({ kind: "nested", keys: new Set(["child"]) });
  });

  it("draws every tab's panel, a bound title, and holds the submit until both required fields are filled", async () => {
    const onAction = vi.fn();
    render(<UiSurface card={card(SPEC, { name: "", city: "", labels: { city: "2. Favourite city" } })} onAction={onAction} readOnly={false} />);
    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((tab) => tab.textContent)).toEqual(["1. Your name", "2. Favourite city"]);
    expect(input(/Your name/)).toBeVisible();
    // The second tab's field is drawn and registered, out of view.
    expect(screen.getByLabelText(/Favourite city/, { selector: "input" })).not.toBeVisible();

    const send = screen.getByRole("button", { name: "Send" });
    fireEvent.click(send);
    expect(onAction).not.toHaveBeenCalled();
    await waitFor(() => expect(input(/Your name/)).toHaveFocus());

    fireEvent.change(input(/Your name/), { target: { value: "Frank" } });
    fireEvent.click(send);
    expect(onAction).not.toHaveBeenCalled();
    await waitFor(() => expect(tabs[1]).toHaveAttribute("aria-selected", "true"));
    await waitFor(() => expect(input(/Favourite city/)).toHaveFocus());

    fireEvent.change(input(/Favourite city/), { target: { value: "Lisbon" } });
    fireEvent.click(send);
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onAction.mock.calls[0][0]).toMatchObject({ name: "submit", values: { name: "Frank", city: "Lisbon" } });
  });

  it("once answered, keeps both tabs for reading the answers, read back as plain text, and no press is sent", async () => {
    const onAction = vi.fn();
    render(<UiSurface card={{ ...card(SPEC, { name: "Frank", city: "Lisbon", labels: { city: "2. Favourite city" } }), state: "answered" }} onAction={onAction} readOnly={false} answered="submit" />);
    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((tab) => tab.tabIndex)).toEqual([0, -1]);
    // Each field reads its answer back (the form-keys-2 port): no control is left to look locked.
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(readBack(/Your name/)).toHaveTextContent(/^Frank$/);
    // Nothing in the panel takes focus, so the panel itself is the tab stop to read from.
    expect(screen.getByRole("tabpanel").tabIndex).toBe(0);
    fireEvent.mouseDown(tabs[1], { button: 0 });
    await waitFor(() => expect(tabs[1]).toHaveAttribute("aria-selected", "true"));
    // The panel brought forward fades in over 160 ms.
    await waitFor(() => expect(readBack(/Favourite city/)).toBeVisible());
    expect(readBack(/Favourite city/)).toHaveTextContent(/^Lisbon$/);
    expect(onAction).not.toHaveBeenCalled();
  });
});
