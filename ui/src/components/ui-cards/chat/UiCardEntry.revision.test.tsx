/** @vitest-environment jsdom */
/**
 * A card's new revision draws in place (private-repo/1p/plans/ui-cards/, fault 2). On mai the agent closed its
 * turn-1 card with `ui_update { close: true }`: the card dropped to its 96 px placeholder for 560 ms, then came back
 * wearing "Closed", though it never asked anything.
 *
 * Two rules. A revision swaps the card's content in the same engine and the same mount, and nothing the move brings
 * (the answered tag's first draw on the page included) puts the placeholder back. And the answered or closed tag is
 * for a card that waited for input (final actions, or fields to fill), never for a card that only shows something.
 *
 * Its own file on purpose: the tag was a lazy view, and the first one a page drew was the one that suspended, so
 * the cases run on a page that has drawn none yet, the tag's first draw first. It now comes from the chunk the card
 * is drawn from (chat/cardsChunk.ts), and these keep it so.
 */
import { useSyncExternalStore } from "react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayContext } from "@/gateway/store";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord, CardSpec } from "../host/cardRecord";
import { resetDrawnForTest } from "./arrival";
import { resetCardRecordsForTest } from "./cardRecords";
import { UiCardEntry } from "./UiCardEntry";
// Pre-transform the dynamic card chunk at collection time, matching UiCardEntry.test.tsx.
// Its cold load transforms 80+ modules and regularly exceeds Testing Library's 1 s findByRole
// budget inside the first test; static import leaves chat/cardsChunk.ts idle so the mount
// still runs loadCardsChunk() itself and still tests AnsweredTag arriving without a placeholder.
import "../host/cards-chunk";

const SESSION_KEY = "agent:main:aa:layout-3";

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ sessionKey: "agent:main:aa:layout-3", sendMessage: async () => {} }),
}));
const aui = vi.hoisted(() => ({ state: { thread: { messages: [] as unknown[], isRunning: false } } }));
vi.mock("@assistant-ui/store", () => ({
  useAuiState: (selector: (state: typeof aui.state) => unknown) => useSyncExternalStore(() => () => {}, () => selector(aui.state)),
}));

/** The least of a gateway the mount uses: the record by id, and the runtime's word that a card moved. */
class FakeGateway {
  status = "connected";
  error = null;
  card: CardRecord;
  private subs = new Map<string, Set<(payload: unknown) => void>>();
  constructor(card: CardRecord) {
    this.card = card;
  }
  request = vi.fn(async (method: string) => (method === "ui.cards.get" ? { ok: true, payload: { card: this.card } } : { ok: true, payload: {} }));
  on(event: string, cb: (payload: unknown) => void) {
    const set = this.subs.get(event) ?? new Set();
    this.subs.set(event, set);
    set.add(cb);
    return () => set.delete(cb);
  }
  onStatus() {
    return () => {};
  }
  /** The runtime moves the card: the record changes, and the event says so. */
  move(next: Partial<CardRecord>) {
    this.card = { ...this.card, ...next };
    const { uiId, state, round, revision } = this.card;
    for (const cb of [...(this.subs.get("ui.cards.changed") ?? [])]) cb({ uiId, sessionKey: SESSION_KEY, state, round, revision });
  }
}

function record(uiId: string, extra: Partial<CardRecord>): CardRecord {
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId,
    sessionKey: SESSION_KEY,
    projectId: null,
    title: "A card",
    spec: { components: [] },
    data: {},
    finalActions: [],
    wait: false,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: null,
    notes: null,
    createdAt: "2026-10-08T10:58:00.000Z",
    updatedAt: "2026-10-08T10:58:00.000Z",
    answeredEntryId: null,
    ...extra,
  };
}

/** Turn 1 on mai, cut down: two stays as tiles, nothing to fill in and nothing to press. */
const STAYS: CardSpec = {
  components: [
    { id: "root", component: "Grid", columns: 2, children: { componentId: "stay", path: "/stays" } },
    { id: "stay", component: "Card", child: "body" },
    { id: "body", component: "Column", children: ["name", "area"] },
    { id: "name", component: "Text", variant: "h4", text: { path: "name" } },
    { id: "area", component: "Text", variant: "caption", text: { path: "area" } },
  ],
};
const STAY_DATA = {
  stays: [
    { name: "Iniala Valletta", area: "Grand Harbour side" },
    { name: "Casa Ellul", area: "Central Valletta, nine suites" },
  ],
};

/** A question: a field and the button that answers it. */
const QUESTION: CardSpec = {
  components: [
    { id: "root", component: "Column", children: ["name", "send"] },
    { id: "name", component: "TextField", label: "Your name", value: { path: "/name" } },
    { id: "send", component: "Button", label: "Send", action: { event: { name: "send" } } },
  ],
};

/** Records every placeholder that appears once the card has drawn: a revision must never bring one back. */
function watchPlaceholders(): { seen: () => number; stop: () => void } {
  let seen = 0;
  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (node instanceof HTMLElement && (node.matches('[data-ui-cards="skeleton"]') || node.querySelector('[data-ui-cards="skeleton"]'))) seen += 1;
      }
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
  return { seen: () => seen, stop: () => observer.disconnect() };
}

function mount(gateway: FakeGateway) {
  return render(
    <GatewayContext.Provider value={gateway as never}>
      <UiCardEntry args={{}} toolCallId={`call-${gateway.card.uiId}`} result={JSON.stringify({ uiId: gateway.card.uiId, status: "shown" })} isRunning={false} createdAt={new Date(0)} />
    </GatewayContext.Provider>,
  );
}

beforeEach(() => {
  window.localStorage.clear();
  resetCardRecordsForTest();
  resetDrawnForTest();
});
afterEach(cleanup);

describe("a card's new revision, drawn in place", () => {
  it("brings the answered tag of the page's first answer without the placeholder: the surface stays drawn throughout", async () => {
    const gateway = new FakeGateway(record("ui_questionquestionque", { title: "Your name", spec: QUESTION, data: { name: "Ada" }, finalActions: ["send"], wait: true }));
    mount(gateway);
    const field = await screen.findByRole("textbox", { name: "Your name" });
    const surface = document.querySelector('[data-ui-cards="surface"]');
    const placeholders = watchPlaceholders();

    act(() => gateway.move({ state: "answered", revision: 1, answeredEntryId: "entry-1" }));
    expect(await screen.findByText("Answered")).toBeInTheDocument();
    placeholders.stop();

    expect(placeholders.seen()).toBe(0);
    expect(document.querySelector('[data-ui-cards="surface"]')).toBe(surface);
    expect(screen.getByRole("textbox", { name: "Your name" })).toBe(field);
    expect(document.querySelector('[data-ui-cards="mount"]')).toHaveAttribute("data-tag", "answered");
  });

  it("closes a card that only shows something in place: no placeholder, no Closed tag, the same surface", async () => {
    const gateway = new FakeGateway(record("ui_staysstaysstaysstay", { title: "A weekend in Valletta", spec: STAYS, data: STAY_DATA }));
    mount(gateway);
    expect(await screen.findByRole("heading", { name: "Casa Ellul" })).toBeInTheDocument();
    const mountNode = document.querySelector('[data-ui-cards="mount"]');
    const surface = document.querySelector('[data-ui-cards="surface"]');
    const placeholders = watchPlaceholders();

    // The runtime as it was on mai: the agent's `ui_update { close: true }` stamped the display card closed.
    act(() => gateway.move({ state: "closed", revision: 2 }));
    await waitFor(() => expect(gateway.request.mock.calls.filter(([method]) => method === "ui.cards.get")).toHaveLength(2));
    await waitFor(() => expect(document.querySelector('[data-ui-cards="mount"]')).toHaveAttribute("data-state", "closed"));
    placeholders.stop();

    expect(placeholders.seen()).toBe(0);
    expect(screen.queryByText("Closed")).toBeNull();
    expect(screen.queryByRole("status", { name: /closed/i })).toBeNull();
    expect(document.querySelector('[data-ui-cards="mount"]')).toBe(mountNode);
    expect(document.querySelector('[data-ui-cards="surface"]')).toBe(surface);
    expect(document.querySelector('[data-ui-cards="mount"]')).not.toHaveAttribute("data-tag");
    expect(screen.getByRole("heading", { name: "Casa Ellul" })).toBeInTheDocument();
  });
});
