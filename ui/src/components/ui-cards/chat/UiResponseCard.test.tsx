/** @vitest-environment jsdom */
// The answer bubble a card press leaves in the chat: the marker never shows,
// a choice reads by its option's title and a text field by its label when the
// page has the card's record, the chip carries the card's own button label,
// a dismiss and a reopen have their own words, and a later reopen or revision
// marks the answer as changed.
import { useSyncExternalStore } from "react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord } from "../host/cardRecord";
import { ensureCardRecord, resetCardRecordsForTest } from "./cardRecords";
import { describeUiResponse, UiResponseCard } from "./UiResponseCard";
import { parseUiResponseEntry } from "./uiResponseEntry";

const aui = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const state = { thread: { messages: [] as Array<Record<string, unknown>>, isRunning: false } };
  return {
    state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(messages: Array<Record<string, unknown>>) {
      state.thread = { ...state.thread, messages };
      for (const listener of listeners) listener();
    },
  };
});
vi.mock("@assistant-ui/store", () => ({
  useAuiState: (selector: (state: typeof aui.state) => unknown) => useSyncExternalStore(aui.subscribe, () => selector(aui.state)),
}));

const ID = "ui_abcdefghijklmnopqrst";
const marker = (body: Record<string, unknown>) => `<!-- ui_response:${ID} ${JSON.stringify(body)} -->`;

const record: CardRecord = {
  version: A2UI_VERSION,
  catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
  uiId: ID,
  sessionKey: "agent:main:aa:test",
  projectId: null,
  title: "Which hotel?",
  spec: {
    components: [
      { id: "root", component: "Column", children: ["choices", "name", "ok"] },
      { id: "choices", component: "ChoiceCards", options: { path: "/options" }, value: { path: "/selection" }, chooseLabel: { path: "/chooseLabel" }, action: { event: { name: "choose" } } },
      { id: "name", component: "TextField", label: "Your name", value: { path: "/answers/name" } },
      { id: "ok", component: "Button", child: "okLabel", action: { event: { name: "confirm" } } },
      { id: "okLabel", component: "Text", text: "Book it" },
    ],
  },
  data: { options: [{ value: "opt-0", title: "Harbour House" }, { value: "opt-1", title: "The Old Mill" }], chooseLabel: "Shortlist", answers: { name: "" } },
  finalActions: ["choose", "confirm"],
  wait: true,
  round: 1,
  revision: 1,
  state: "answered",
  allowedSenders: null,
  chatPending: false,
  ownerAgentId: null,
  notes: null,
  createdAt: "2026-10-08T00:00:00.000Z",
  updatedAt: "2026-10-08T00:00:00.000Z",
  answeredEntryId: "e1",
};

const gateway = { request: vi.fn(async () => ({ ok: true, payload: { card: record } })) };

const chooseText = `Which hotel?: choose\nselection: opt-0, opt-1\n\n${marker({ action: "choose", round: 1, revision: 1, values: { selection: ["opt-0", "opt-1"], "answers/name": "Ada" } })}`;

beforeEach(() => {
  resetCardRecordsForTest();
  aui.set([]);
});
afterEach(cleanup);

describe("describing a press", () => {
  it("falls back to the keys and values the runtime wrote when the page has no record", () => {
    const entry = parseUiResponseEntry(chooseText)!;
    expect(describeUiResponse(entry, null)).toEqual({ title: "Which hotel?", lines: ["Selection: opt-0, opt-1", "Name: Ada"], chip: "Answered" });
    expect(describeUiResponse(parseUiResponseEntry(`T: confirm\n\n${marker({ action: "confirm", round: 1, revision: 1, values: {} })}`)!, null).chip).toBe("Confirmed");
  });

  it("reads a choice by its option titles, a field by its label and the chip by the card's own button label", () => {
    const entry = parseUiResponseEntry(chooseText)!;
    expect(describeUiResponse(entry, record)).toEqual({ title: "Which hotel?", lines: ["Chose: Harbour House, The Old Mill", "Your name: Ada"], chip: "Shortlist" });
    const confirm = parseUiResponseEntry(`Which hotel?: confirm\n\n${marker({ action: "confirm", round: 1, revision: 1, values: { "answers/name": "Ada" } })}`)!;
    expect(describeUiResponse(confirm, record).chip).toBe("Book it");
  });

  it("has its own words for a dismiss and a reopen, never the action name", () => {
    expect(describeUiResponse(parseUiResponseEntry(`T: dismiss\n\n${marker({ action: "dismiss", round: 1, revision: 1, values: {} })}`)!, record).chip).toBe("Dismissed");
    expect(describeUiResponse(parseUiResponseEntry(`T: reopen\n\n${marker({ action: "reopen", round: 1, revision: 1, values: {} })}`)!, record).chip).toBe("Changed the answer");
  });
});

describe("the answer bubble", () => {
  it("never shows the marker, fills in the card's words once the page holds the record, and marks a superseded answer as changed", async () => {
    const entry = parseUiResponseEntry(chooseText)!;
    aui.set([{ id: "m1", role: "user", content: chooseText }]);
    render(<UiResponseCard entry={entry} messageId="m1" />);
    const bubble = document.querySelector('[data-ui-cards="response"]') as HTMLElement;
    expect(bubble.textContent).not.toContain("ui_response");
    expect(bubble.textContent).not.toContain("<!--");
    expect(screen.getByText("Selection: opt-0, opt-1")).toBeInTheDocument();

    ensureCardRecord(gateway, ID, "agent:main:aa:test", 0);
    await waitFor(() => expect(screen.getByText("Chose: Harbour House, The Old Mill")).toBeInTheDocument());
    expect(screen.getByText("Your name: Ada")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Shortlist");
    expect(bubble).toHaveAttribute("data-superseded", "false");

    act(() => {
      aui.set([
        { id: "m1", role: "user", content: chooseText },
        { id: "m2", role: "user", content: `x\n\n${marker({ action: "reopen", round: 1, revision: 1, values: {} })}` },
      ]);
    });
    expect(bubble).toHaveAttribute("data-superseded", "true");
    expect(screen.getByRole("status")).toHaveTextContent("Changed");
  });
});
