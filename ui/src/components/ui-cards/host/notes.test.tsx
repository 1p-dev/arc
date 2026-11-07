/** @vitest-environment jsdom */
/**
 * A button that asks for notes (`Button.notes`, operator 2026-11-07, the email card's "Suggest changes"):
 * - nothing changed in the email's own fields: the button reads "Suggest changes", and a press with no notes is held
 *   back, the notes box marked Required and focused;
 * - any of them changed: it reads "Review changes" and the notes are optional;
 * - notes alone: it still reads "Suggest changes", and presses.
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import UiSurface from "../UiSurface";
import { describeUiResponse } from "../chat/answerSummary";
import { parseUiResponseEntry } from "../chat/uiResponseEntry";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "./canon";
import type { CardRecord } from "./cardRecord";

const COMPONENTS = [
  { id: "root", component: "Column", children: ["to", "body", "notes", "actions"] },
  { id: "to", component: "TextField", label: "To", value: { path: "/to" } },
  { id: "body", component: "TextField", label: "Message", variant: "longText", value: { path: "/body" } },
  { id: "notes", component: "TextField", label: "Notes", labelStyle: "hidden", variant: "longText", placeholder: "Notes for the review", value: { path: "/notes" } },
  { id: "actions", component: "Row", children: ["revise", "send"] },
  { id: "revise", component: "Button", label: "Suggest changes", changedLabel: "Review changes", notes: "/notes", action: { event: { name: "revise" } } },
  { id: "send", component: "Button", label: "Send", action: { event: { name: "send" } } },
];

function record(): CardRecord {
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: "ui_notesnotesnotesnote",
    sessionKey: "agent:main:main",
    projectId: null,
    title: "Email to Frank",
    spec: { root: "root", components: COMPONENTS } as CardRecord["spec"],
    data: { to: "frank@example.com", body: "Hi Frank", notes: "" },
    finalActions: ["send", "revise"],
    wait: true,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: null,
    notes: null,
    createdAt: "t0",
    updatedAt: "t0",
    answeredEntryId: null,
  };
}

const notes = () => screen.getByRole("textbox", { name: "Notes" });
const field = (name: string) => screen.getByRole("textbox", { name }).closest(".uc-field") as HTMLElement;

beforeEach(() => window.sessionStorage.clear());

describe("a button that asks for notes", () => {
  it("holds a press with nothing changed and no notes: the notes marked Required and focused, nothing sent", () => {
    const onAction = vi.fn();
    render(<UiSurface card={record()} onAction={onAction} readOnly={false} />);
    expect(screen.getByRole("button", { name: "Suggest changes" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Suggest changes" }));
    expect(onAction).not.toHaveBeenCalled();
    expect(notes()).toHaveFocus();
    expect(notes()).toHaveAttribute("aria-invalid", "true");
    expect(notes()).toHaveAttribute("aria-required", "true");
    expect(field("Notes").querySelector("[data-required-line]")).toHaveTextContent("Required");
    // Written, the mark goes and the press goes.
    fireEvent.change(notes(), { target: { value: "Make it shorter" } });
    expect(field("Notes").querySelector("[data-required-line]")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Suggest changes" }));
    expect(onAction).toHaveBeenLastCalledWith(expect.objectContaining({ name: "revise", values: expect.objectContaining({ notes: "Make it shorter" }) }));
  });

  it("reads Suggest changes with notes alone, and Review changes once the email's own fields change, notes optional", () => {
    const onAction = vi.fn();
    render(<UiSurface card={record()} onAction={onAction} readOnly={false} />);
    fireEvent.change(notes(), { target: { value: "Shorter" } });
    expect(screen.getByRole("button", { name: "Suggest changes" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Review changes" })).toBeNull();
    fireEvent.change(notes(), { target: { value: "" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "Hi Frank, numbers attached" } });
    fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
    expect(onAction).toHaveBeenLastCalledWith(expect.objectContaining({ name: "revise" }));
    expect(field("Notes").querySelector("[data-required-line]")).toBeNull();
  });

  it("names a preview of a notes-only press by the button's own words", () => {
    const entry = parseUiResponseEntry("Email to Frank: revise", {
      uiResponse: { uiId: "ui_notesnotesnotesnote", action: "revise", round: 1, revision: 1, values: { to: "frank@example.com", body: "Hi Frank", notes: "Shorter" } },
    })!;
    const card = { ...record(), spec: { components: COMPONENTS.map((c) => (c.id === "revise" ? { ...c, label: undefined, child: "revise-text" } : c)).concat([{ id: "revise-text", component: "Text", text: "Suggest changes" } as never]) } } as CardRecord;
    expect(describeUiResponse(entry, card).lead).toBe("Suggest changes");
  });
});
