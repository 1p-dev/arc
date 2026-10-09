/** @vitest-environment jsdom */
// Fault 1 of the second live check (mai at e09c68255, chat 355b0c4b, planning/ui-cards/lanes/live-check-2.md):
// Enter moved the live form on, but focus landed on the page body after every step, at both widths. Rulings 43
// and 51: Enter in a one-line field moves the form on with no slide and focus lands in the next field at once; a
// step held by a missing field keeps focus there. The card is the live one, drawn through the real engine,
// binding and registry, so a cause anywhere between the stored spec and the field (the head, the Markdown
// description, a remount of the step) would show here too.
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import UiSurface, { type UiPress } from "./UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "./host/canon";
import type { CardRecord, CardSpec } from "./host/cardRecord";

const SPEC: CardSpec = {
  root: "root",
  components: [
    {
      id: "root",
      component: "FormFlow",
      action: { event: { name: "submit" } },
      children: ["field-0", "field-1", "field-2"],
      title: "A few details",
      description: "Three quick ones, **then** we are done.",
      submitLabel: "Send answers",
      allowSkip: true,
    },
    { id: "field-0", component: "TextField", label: "Your name", required: true, placeholder: "What should I call you?", variant: "shortText", value: { path: "/answers/name" } },
    { id: "field-1", component: "TextField", label: "Your city", required: true, placeholder: "City", variant: "shortText", value: { path: "/answers/city" } },
    { id: "field-2", component: "TextField", label: "Your favourite colour", required: true, placeholder: "Colour", variant: "shortText", value: { path: "/answers/favourite_colour" } },
  ],
};

function liveForm(): CardRecord {
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: "ui_gnojzcyj2rjxidkfenter",
    sessionKey: "agent:main:aa:test",
    projectId: null,
    title: "Tell me about yourself",
    spec: SPEC,
    data: { answers: { name: "", city: "", favourite_colour: "" } },
    finalActions: ["submit"],
    wait: true,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: "main",
    notes: null,
    createdAt: "2026-10-08T11:05:30.910Z",
    updatedAt: "2026-10-08T11:05:30.910Z",
    answeredEntryId: null,
  };
}

const WIDTHS = [
  { name: "desktop", width: 1280, density: "comfortable" },
  { name: "phone", width: 390, density: "compact" },
] as const;

function atWidth(width: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  window.dispatchEvent(new Event("resize"));
}

afterEach(() => {
  sessionStorage.clear();
  atWidth(1024);
});

/** The focused element, and that nothing hides it: not inert, not hidden, not on a step that is still sliding. */
function focusedField(): HTMLElement {
  const active = document.activeElement as HTMLElement | null;
  expect(active).not.toBe(document.body);
  expect(active?.closest("[inert], [hidden], [aria-hidden='true']")).toBeNull();
  const step = active?.closest<HTMLElement>(".uc-form-step");
  expect(step).not.toBeNull();
  // DECISIONS 51: a keyboard move does not animate; the arriving step is in place when focus lands in it.
  expect(["", "none"]).toContain(step!.style.transform);
  expect(["", "1"]).toContain(step!.style.opacity);
  return active!;
}

function type(into: HTMLElement, text: string) {
  fireEvent.change(into, { target: { value: text } });
}

describe.each(WIDTHS)("Enter through the live three-step form at $name width ($width px)", ({ width, density }) => {
  it("moves on at once and focus lands in the next field each time, then sends", () => {
    atWidth(width);
    const onAction = vi.fn<(press: UiPress) => void>();
    render(<UiSurface card={liveForm()} onAction={onAction} readOnly={false} density={density} live />);

    const name = screen.getByRole("textbox", { name: "Your name" });
    act(() => name.focus());
    type(name, "Ada Lovelace");
    fireEvent.keyDown(document.activeElement!, { key: "Enter" });
    expect(screen.getByText("Step 2 of 3")).toBeInTheDocument();
    expect(focusedField()).toBe(screen.getByRole("textbox", { name: "Your city" }));

    type(document.activeElement as HTMLElement, "Valletta");
    fireEvent.keyDown(document.activeElement!, { key: "Enter" });
    expect(screen.getByText("Step 3 of 3")).toBeInTheDocument();
    expect(focusedField()).toBe(screen.getByRole("textbox", { name: "Your favourite colour" }));

    type(document.activeElement as HTMLElement, "Blue");
    fireEvent.keyDown(document.activeElement!, { key: "Enter" });
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onAction.mock.calls[0][0]).toMatchObject({
      name: "submit",
      values: { "answers/name": "Ada Lovelace", "answers/city": "Valletta", "answers/favourite_colour": "Blue" },
    });
  });

  it("holds a step whose required field is empty and keeps focus in that field", () => {
    atWidth(width);
    const onAction = vi.fn();
    render(<UiSurface card={liveForm()} onAction={onAction} readOnly={false} density={density} live />);

    const name = screen.getByRole("textbox", { name: "Your name" });
    act(() => name.focus());
    fireEvent.keyDown(name, { key: "Enter" });
    expect(screen.getByText("Step 1 of 3")).toBeInTheDocument();
    expect(focusedField()).toBe(name);
    // ... and says so: "Required" under the field, the one line on the card (the form-keys-2 port).
    expect(name.closest(".uc-field")?.querySelector("[data-required-line]")?.textContent).toBe("Required");
    expect(document.querySelectorAll("[data-required-line]")).toHaveLength(1);

    // Filled, the same Enter goes on; the next step's empty field holds it the same way.
    type(name, "Ada");
    expect(document.querySelectorAll("[data-required-line]")).toHaveLength(0);
    fireEvent.keyDown(name, { key: "Enter" });
    const city = screen.getByRole("textbox", { name: "Your city" });
    expect(focusedField()).toBe(city);
    expect(document.querySelectorAll("[data-required-line]")).toHaveLength(0);
    fireEvent.keyDown(city, { key: "Enter" });
    expect(screen.getByText("Step 2 of 3")).toBeInTheDocument();
    expect(focusedField()).toBe(city);
    expect(city.closest(".uc-field")?.querySelector("[data-required-line]")?.textContent).toBe("Required");
    expect(onAction).not.toHaveBeenCalled();
  });
});
