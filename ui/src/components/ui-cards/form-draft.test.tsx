/** @vitest-environment jsdom */
// Fault 2 of the second live check (mai at e09c68255, private-repo/1p/plans/ui-cards/): a half-filled form
// went back to step 1 with empty values when the layout crossed the phone width, and on a reload. Crossing the
// width remounts the whole thread (ChatArtifactWorkspace draws a different Thread on a phone), so the card's
// surface, its engine and the data model holding what was typed are built again from the stored record. The
// draft holds the step and every typed value in sessionStorage, keyed by the card's uiId and revision, written
// on change and cleared on submit, skip or dismiss; a secret typed into a VaultField is never written.
import { StrictMode } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import UiSurface, { type UiPress } from "./UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "./host/canon";
import type { CardRecord, CardSpec } from "./host/cardRecord";

const FORM: CardSpec = {
  root: "root",
  components: [
    { id: "root", component: "FormFlow", action: { event: { name: "submit" } }, children: ["field-0", "field-1", "field-2"], title: "A few details", submitLabel: "Send answers", allowSkip: true },
    { id: "field-0", component: "TextField", label: "Your name", required: true, variant: "shortText", value: { path: "/answers/name" } },
    { id: "field-1", component: "TextField", label: "Your city", required: true, variant: "shortText", value: { path: "/answers/city" } },
    { id: "field-2", component: "TextField", label: "Your favourite colour", required: true, variant: "shortText", value: { path: "/answers/favourite_colour" } },
  ],
};

const VAULT_FORM: CardSpec = {
  root: "root",
  components: [
    { id: "root", component: "FormFlow", action: { event: { name: "connect" } }, children: ["body"], title: "Connect Stripe", submitLabel: "Connect" },
    { id: "body", component: "Column", children: ["who", "secret"] },
    { id: "who", component: "TextField", label: "Account name", required: true, variant: "shortText", value: { path: "/account" } },
    { id: "secret", component: "VaultField", label: "Secret key", kind: "api-key", required: true, value: { path: "/__vault/stripe_secret" } },
  ],
};

const DISMISSABLE: CardSpec = {
  root: "root",
  components: [
    { id: "root", component: "Column", children: ["name", "actions"] },
    { id: "name", component: "TextField", label: "Your name", variant: "shortText", value: { path: "/name" } },
    { id: "actions", component: "Row", children: ["cancel", "ok"] },
    { id: "cancel", component: "Button", label: "Cancel", action: { event: { name: "dismiss" } } },
    { id: "ok", component: "Button", label: "Save", action: { event: { name: "save" } } },
  ],
};

function card(spec: CardSpec, data: Record<string, unknown>, over: Partial<CardRecord> = {}): CardRecord {
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: "ui_draftdraftdraftdraft",
    sessionKey: "agent:main:aa:test",
    projectId: null,
    title: "Tell me about yourself",
    spec,
    data,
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
    ...over,
  };
}

/** The record as `ui.cards.get` hands it over again: a new object with the same content. */
const fetched = (record: CardRecord): CardRecord => JSON.parse(JSON.stringify(record)) as CardRecord;

const liveForm = (over: Partial<CardRecord> = {}) => card(FORM, { answers: { name: "", city: "", favourite_colour: "" } }, over);

const textbox = (name: string) => screen.getByRole("textbox", { name }) as HTMLInputElement;

function draftKeys(): string[] {
  return Object.keys(sessionStorage).filter((key) => key.startsWith("uc-draft:"));
}

function storedText(): string {
  return Object.keys(sessionStorage)
    .map((key) => `${key}=${sessionStorage.getItem(key)}`)
    .join("\n");
}

/** Half a form: the name, Enter to step 2, half the city. */
function halfFill() {
  const name = textbox("Your name");
  act(() => name.focus());
  fireEvent.change(name, { target: { value: "Ada Lovelace" } });
  fireEvent.keyDown(name, { key: "Enter" });
  fireEvent.change(textbox("Your city"), { target: { value: "Vall" } });
}

afterEach(() => {
  sessionStorage.clear();
});

describe("a half-filled form's draft", () => {
  it("survives the remount that crossing the phone width makes: same step, same values", () => {
    const record = liveForm();
    const first = render(<UiSurface card={record} onAction={vi.fn()} readOnly={false} density="comfortable" live />);
    halfFill();
    first.unmount();

    // The thread drawn again for the phone, the card's surface with it, compact.
    render(<UiSurface card={record} onAction={vi.fn()} readOnly={false} density="compact" live />);
    expect(screen.getByText("Step 2 of 3")).toBeInTheDocument();
    expect(textbox("Your city").value).toBe("Vall");
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByText("Step 1 of 3")).toBeInTheDocument();
    expect(textbox("Your name").value).toBe("Ada Lovelace");
  });

  it("keeps writing under StrictMode, whose rehearsal of a remount runs every effect's cleanup once", () => {
    const record = liveForm();
    const first = render(<UiSurface card={record} onAction={vi.fn()} readOnly={false} live />, { wrapper: StrictMode });
    halfFill();
    expect(JSON.parse(sessionStorage.getItem("uc-draft:ui_draftdraftdraftdraft:1") ?? "{}")).toEqual({
      values: { "/answers/name": "Ada Lovelace", "/answers/city": "Vall", "/answers/favourite_colour": "" },
      steps: { root: 1 },
    });
    first.unmount();
    render(<UiSurface card={fetched(record)} onAction={vi.fn()} readOnly={false} live />, { wrapper: StrictMode });
    expect(screen.getByText("Step 2 of 3")).toBeInTheDocument();
    expect(textbox("Your city").value).toBe("Vall");
  });

  it("comes back after a reload, from sessionStorage, keyed by the card's uiId and revision, and sends what was typed", () => {
    const record = liveForm();
    const first = render(<UiSurface card={record} onAction={vi.fn()} readOnly={false} live />);
    halfFill();
    first.unmount();
    expect(draftKeys()).toEqual(["uc-draft:ui_draftdraftdraftdraft:1"]);

    const onAction = vi.fn<(press: UiPress) => void>();
    render(<UiSurface card={fetched(record)} onAction={onAction} readOnly={false} live />);
    expect(screen.getByText("Step 2 of 3")).toBeInTheDocument();
    const city = textbox("Your city");
    expect(city.value).toBe("Vall");
    fireEvent.change(city, { target: { value: "Valletta" } });
    fireEvent.keyDown(city, { key: "Enter" });
    fireEvent.change(textbox("Your favourite colour"), { target: { value: "Blue" } });
    fireEvent.click(screen.getByRole("button", { name: "Send answers" }));
    // The answers still go through the data model, as before.
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onAction.mock.calls[0][0].values).toEqual({ "answers/name": "Ada Lovelace", "answers/city": "Valletta", "answers/favourite_colour": "Blue" });
  });

  it("never writes a secret typed into a VaultField, and a remount asks for it again", () => {
    const record = card(VAULT_FORM, { account: "" }, { finalActions: ["connect"] });
    const first = render(<UiSurface card={record} onAction={vi.fn()} readOnly={false} live captureSecret={vi.fn(async () => ({ ok: true })) /* secret-scan-ok: the host service, not a value */} />);
    fireEvent.change(textbox("Account name"), { target: { value: "Acme Ltd" } });
    const secret = document.querySelector<HTMLInputElement>('input[type="password"]')!; // secret-scan-ok: the input element
    fireEvent.input(secret, { target: { value: "sk_live_never_stored_51H" } });
    expect(storedText()).toContain("Acme Ltd");
    expect(storedText()).not.toContain("sk_live_never_stored_51H");
    expect(storedText()).not.toContain("__vault");
    first.unmount();

    render(<UiSurface card={fetched(record)} onAction={vi.fn()} readOnly={false} live />);
    expect(textbox("Account name").value).toBe("Acme Ltd");
    expect(document.querySelector<HTMLInputElement>('input[type="password"]')!.value).toBe("");
    expect(storedText()).not.toContain("sk_live_never_stored_51H");
  });

  it("is cleared on submit", () => {
    render(<UiSurface card={liveForm()} onAction={vi.fn()} readOnly={false} live />);
    halfFill();
    expect(draftKeys()).toHaveLength(1);
    fireEvent.change(textbox("Your city"), { target: { value: "Valletta" } });
    fireEvent.keyDown(textbox("Your city"), { key: "Enter" });
    fireEvent.change(textbox("Your favourite colour"), { target: { value: "Blue" } });
    fireEvent.keyDown(textbox("Your favourite colour"), { key: "Enter" });
    expect(draftKeys()).toEqual([]);
  });

  it("is cleared on skip", () => {
    const onAction = vi.fn();
    render(<UiSurface card={liveForm()} onAction={onAction} readOnly={false} live />);
    halfFill();
    expect(draftKeys()).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    expect(onAction).toHaveBeenCalledWith(expect.objectContaining({ values: { skipped: true } }));
    expect(draftKeys()).toEqual([]);
  });

  it("is cleared on dismiss, and kept by a press that does not settle the card", () => {
    render(<UiSurface card={card(DISMISSABLE, { name: "" }, { finalActions: ["dismiss"] })} onAction={vi.fn()} readOnly={false} live />);
    fireEvent.change(textbox("Your name"), { target: { value: "Ada" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(draftKeys()).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(draftKeys()).toEqual([]);
  });

  it("belongs to its revision: a reopened card (a new revision) starts from its own data", () => {
    const first = render(<UiSurface card={liveForm()} onAction={vi.fn()} readOnly={false} live />);
    halfFill();
    first.unmount();
    expect(draftKeys()).toEqual(["uc-draft:ui_draftdraftdraftdraft:1"]);
    render(<UiSurface card={liveForm({ revision: 2, data: { answers: { name: "Grace", city: "", favourite_colour: "" } } })} onAction={vi.fn()} readOnly={false} live />);
    expect(screen.getByText("Step 1 of 3")).toBeInTheDocument();
    expect(textbox("Your name").value).toBe("Grace");
    // The older revision's draft is gone with it.
    expect(draftKeys().filter((key) => key.endsWith(":1"))).toEqual([]);
  });

  it("discards the earlier revision's draft instead of keeping it as sent when a new revision arrives in place", () => {
    const view = render(<UiSurface card={liveForm()} onAction={vi.fn()} readOnly={false} live />);
    halfFill();
    expect(draftKeys()).toEqual(["uc-draft:ui_draftdraftdraftdraft:1"]);
    view.rerender(<UiSurface card={liveForm({ revision: 2, data: { answers: { name: "Grace", city: "", favourite_colour: "" } } })} onAction={vi.fn()} readOnly={false} live />);
    expect(draftKeys().filter((key) => key.endsWith(":1"))).toEqual([]);
    expect(Object.keys(sessionStorage).filter((key) => key.startsWith("uc-sent:"))).toEqual([]);
    view.unmount();
    render(<UiSurface card={liveForm()} onAction={vi.fn()} readOnly={false} live />);
    expect(textbox("Your name").value).toBe("");
  });

  it("is never laid over a card that is no longer open", () => {
    const first = render(<UiSurface card={liveForm()} onAction={vi.fn()} readOnly={false} live />);
    halfFill();
    first.unmount();
    render(
      <UiSurface
        card={liveForm({ state: "answered", data: { answers: { name: "Ada", city: "Lisbon", favourite_colour: "Red" } } })}
        onAction={vi.fn()}
        readOnly
        answered="submit"
        live
      />,
    );
    // Opened where it was submitted, reading back the answers the card holds; the draft is not laid over them.
    expect(screen.getByText("Step 3 of 3")).toBeInTheDocument();
    expect(document.querySelector(".uc-form input")).toBeNull();
    expect([...document.querySelectorAll(".uc-form .uc-field-answer")].map((answer) => answer.textContent)).toEqual(["Ada", "Lisbon", "Red"]);
  });

  it("takes only the card's own declared fields from storage, whatever is written there", () => {
    const shown: CardSpec = {
      root: "root",
      components: [
        { id: "root", component: "FormFlow", action: { event: { name: "submit" } }, children: ["one", "two"], title: "Two steps" },
        { id: "one", component: "Column", children: ["note", "name"] },
        { id: "note", component: "Text", text: { path: "/title" } },
        { id: "name", component: "TextField", label: "Your name", variant: "shortText", value: { path: "/answers/name" } },
        { id: "two", component: "TextField", label: "Your city", variant: "shortText", value: { path: "/answers/city" } },
      ],
    };
    sessionStorage.setItem(
      "uc-draft:ui_draftdraftdraftdraft:1",
      JSON.stringify({
        values: { "/answers/name": "Ada", "/title": "Planted", "/__vault/stripe_secret": "sk_planted", "/__proto__/polluted": "yes" },
        steps: { root: 99, other: "x" },
      }),
    );
    const onAction = vi.fn<(press: UiPress) => void>();
    const first = render(<UiSurface card={card(shown, { title: "Your details", answers: { name: "", city: "" } })} onAction={onAction} readOnly={false} live />);
    // A step out of range is clamped to the last; only the declared field is laid over the card's data.
    expect(screen.getByText("Step 2 of 2")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(textbox("Your name").value).toBe("Ada");
    expect(screen.getByText("Your details")).toBeInTheDocument();
    expect(screen.queryByText("Planted")).toBeNull();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    first.unmount();

    // Not JSON, or not a draft's shape: the card draws from its own data.
    for (const junk of ["{not json", "[1,2]", JSON.stringify({ values: "Ada", steps: [] })]) {
      sessionStorage.setItem("uc-draft:ui_draftdraftdraftdraft:1", junk);
      const again = render(<UiSurface card={liveForm()} onAction={vi.fn()} readOnly={false} live />);
      expect(screen.getByText("Step 1 of 3")).toBeInTheDocument();
      expect(textbox("Your name").value).toBe("");
      again.unmount();
    }
  });
});
