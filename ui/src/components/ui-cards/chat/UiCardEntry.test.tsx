/** @vitest-environment jsdom */
// The chat mount end to end against a fake gateway and the real `useChatSync`:
// the record is read once by the `uiId` in the tool result and shared by the
// page, answered state comes from the record and follows the runtime's
// `ui.cards.changed` (a move the page has not drawn makes it read the card
// once; a streaming reply, a new entry, a row in the chat or a parent
// re-render changes nothing), a press sends the S5 envelope
// through the real `sendMessage` to `gateway.request("agent", ...)` beside the
// runtime's own readable lines, a refused press shows the door's sentence and
// reopens the inputs, only the owning chat may answer, the reopen cross and a
// dismiss travel the same path, and a card new to the person moves in while
// one from history, or any card under reduced motion, sits still.
import fs from "node:fs";
import path from "node:path";
import { useSyncExternalStore, type ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AddAccountFromChatProvider } from "@/components/add-account/AddAccountFromChat";
import { MessageCallbacksContext } from "@/components/assistant-ui/thread/contexts";
import { GatewayRequestError } from "@/gateway/requestError";
import { GatewayContext } from "@/gateway/store";
import { useChatSync } from "@/hooks/useChatSync";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord, CardSpec } from "../host/cardRecord";
import { CHAT_LOADED_AT, resetDrawnForTest } from "./arrival";
import { readCardRecord, resetCardRecordsForTest } from "./cardRecords";
import { UiCardEntry, readUiId } from "./UiCardEntry";
import { HiddenCardActionsContext } from "./lifted-actions";
// The card chunk the mount asks for with a dynamic import (chat/cardsChunk.ts), loaded with the file's other imports.
// Its first load transforms and runs some 80 modules: under a second here, but 11 to 27 s on the battery runners, where
// this large file starts in the first wave while every worker fills vitest's cold transform cache. Inside the first
// test that load outran the test's budget and the Confirm lookup's (runs 39258824644 and 39267402957: the record in,
// the skeleton still drawn); imports have no such budget. The mount still asks for the chunk itself, as on a page whose
// first card finds it already in: loading the module marks nothing loaded in chat/cardsChunk.ts, so a mount that stops
// asking never draws its card.
import "../host/cards-chunk";

const mocks = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: mocks.toastError } }));

vi.mock("@/components/add-account/AddAccountDialog", () => ({
  AddAccountDialog: ({ open, opensOn }: { open: boolean; opensOn: unknown }) =>
    open ? <div role="dialog" aria-label="Add an account" data-opens-on={JSON.stringify(opensOn)} /> : null,
}));

/** What the mount reads from the chat: the composer context, published by the harness below. */
const composer = vi.hoisted(() => ({
  current: null as { sessionKey: string; sendMessage: (...args: unknown[]) => Promise<unknown>; readOnly?: boolean } | null,
  readOnly: false,
}));
vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({ useChatComposer: () => composer.current }));

/** The assistant-ui thread store as the mount sees it: messages and the running flag, changeable from a test. */
const aui = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const state = { thread: { messages: [] as Array<Record<string, unknown>>, isRunning: false } };
  return {
    state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(next: Partial<typeof state.thread>) {
      state.thread = { ...state.thread, ...next };
      for (const listener of listeners) listener();
    },
  };
});
vi.mock("@assistant-ui/store", () => ({
  useAuiState: (selector: (state: typeof aui.state) => unknown) => useSyncExternalStore(aui.subscribe, () => selector(aui.state)),
}));

type RpcResponse = { ok: boolean; payload?: unknown; error?: unknown };

const SESSION_KEY = "agent:wanda:aa:local-chat";
const UI_ID = "ui_abcdefghijklmnopqrst";

const SPEC: CardSpec = {
  components: [
    { id: "root", component: "Column", children: ["title", "name", "actions"] },
    { id: "title", component: "Text", text: { path: "/title" } },
    { id: "name", component: "TextField", label: "Your name", value: { path: "/name" } },
    { id: "actions", component: "Row", children: ["dismiss", "confirm"] },
    { id: "dismiss", component: "Button", label: "Cancel", action: { event: { name: "dismiss", context: { why: "no" } } } },
    { id: "confirm", component: "Button", label: "Confirm", action: { event: { name: "confirm", context: { name: { path: "/name" } } } } },
  ],
};

function record(extra: Partial<CardRecord> = {}): CardRecord {
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: UI_ID,
    sessionKey: SESSION_KEY,
    projectId: null,
    title: "Delete the draft?",
    spec: SPEC,
    data: { title: "Delete the draft?", name: "Ada" },
    finalActions: ["confirm", "dismiss"],
    wait: true,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: null,
    notes: null,
    createdAt: "2026-10-07T00:00:00.000Z",
    updatedAt: "2026-10-07T00:00:00.000Z",
    answeredEntryId: null,
    ...extra,
  };
}

/** The least a gateway must answer for the hook to load a chat, send one message and serve one card. */
class FakeGateway {
  status = "connected";
  error = null;
  httpBaseUrl = "mock://gateway";
  snapshot: { bootedAtMs?: number } | null = null;
  serverInfo = null;
  features: { methods: string[]; events: string[] } | null = { methods: ["chat.history.page", "ui.cards.get"], events: [] };
  card: CardRecord | null = record();
  cardsGetFails = false;
  agentResponse: RpcResponse = { ok: true, payload: { runId: "run-1" } };
  private subs = new Map<string, Set<(payload: unknown) => void>>();

  request = vi.fn(async (method: string, _params: Record<string, unknown>): Promise<RpcResponse> => {
    if (method === "chat.history.page") {
      return {
        ok: true,
        payload: { sessionId: "session-1", messages: [], hasMore: false, oldestSeq: null, latestSeq: 0, totalCount: 0, lineage: "lineage-1", throughSeq: 0, rev: "[]" },
      };
    }
    if (method === "chat.activity") {
      return { ok: true, payload: { status: null, activeRunId: null, sessionActivity: { state: "idle", active: false } } };
    }
    if (method === "agent") return this.agentResponse;
    if (method === "ui.cards.get") return this.cardsGetFails ? { ok: false, error: { message: "boom" } } : { ok: true, payload: { card: this.card } };
    return { ok: true, payload: {} };
  });

  on(event: string, cb: (payload: unknown) => void) {
    let set = this.subs.get(event);
    if (!set) {
      set = new Set();
      this.subs.set(event, set);
    }
    set.add(cb);
    return () => set.delete(cb);
  }
  subscribe(event: string, cb: (payload: unknown) => void) {
    return this.on(event, cb);
  }
  /** Sends an event to the page, as the runtime's broadcaster does. */
  emit(event: string, payload: unknown) {
    for (const cb of [...(this.subs.get(event) ?? [])]) cb(payload);
  }
  listeners(event: string): number {
    return this.subs.get(event)?.size ?? 0;
  }
  private statusSubs = new Set<(status: string) => void>();
  onStatus(cb: (status: string) => void) {
    this.statusSubs.add(cb);
    return () => this.statusSubs.delete(cb);
  }
  setStatus(status: string) {
    this.status = status;
    for (const cb of [...this.statusSubs]) cb(status);
  }
  calls(method: string): Record<string, unknown>[] {
    return this.request.mock.calls.filter(([name]) => name === method).map(([, params]) => params as Record<string, unknown>);
  }
}

/** Runs the real hook for the chat and publishes its composer to the mount, the way AgentRuntimeProvider does. */
function Harness({ children }: { children: ReactNode }) {
  const sync = useChatSync(SESSION_KEY, { agentId: "wanda" });
  composer.current = composer.readOnly
    ? { sessionKey: SESSION_KEY, sendMessage: async () => "refused", readOnly: true }
    : { sessionKey: SESSION_KEY, sendMessage: sync.sendMessage as never };
  return sync.isLoadingHistory ? null : <>{children}</>;
}

const FIXTURES = path.resolve(__dirname, "../../../../../runtime/src/ui-cards/recipes/fixtures");
type Fixture = { spec: CardSpec; data: Record<string, unknown>; finalActions: string[]; title?: string };
const fixture = (file: string): Fixture => (JSON.parse(fs.readFileSync(path.join(FIXTURES, file), "utf8")) as { expected: Fixture }).expected;
/** A deck with pictures: a card stored from the fanned-cards recipe before it was retired (DECISIONS 84), as the store reads it. */
const RETIRED_FAN = (JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../../../runtime/src/ui-cards/fixtures/retired-fanned-cards.json"), "utf8")) as { record: Fixture }).record;

const OLD = new Date(CHAT_LOADED_AT - 60_000);
const NEW = new Date(CHAT_LOADED_AT + 60_000);

function tree(gateway: FakeGateway, result: unknown, createdAt: Date, args: Record<string, unknown> = { title: "Confirm", components: [] }) {
  return (
    <GatewayContext.Provider value={gateway as never}>
      <Harness>
        <UiCardEntry args={args} toolCallId="call-1" result={result} isRunning={false} createdAt={createdAt} />
      </Harness>
    </GatewayContext.Provider>
  );
}

function mount(gateway: FakeGateway, result: unknown = JSON.stringify({ uiId: UI_ID, status: "waiting" }), createdAt: Date = OLD) {
  return render(tree(gateway, result, createdAt));
}

/** The runtime's word that the card has moved. */
function announce(gateway: FakeGateway, state: CardRecord["state"]) {
  act(() => {
    gateway.emit("ui.cards.changed", { uiId: UI_ID, sessionKey: SESSION_KEY, state, round: 1, revision: 1 });
  });
}

const PREVIEW = "Delete the draft?: confirm\nname: Ada";

const confirmButton = () => screen.findByRole("button", { name: "Confirm" });
/** The runtime's answer row as the converter hands it on: the composed text and the press stamp it lifts (`custom.uiResponse`). */
const UI_RESPONSE_MARKER = "<!-- ui_response:";
const stamped = (content: string, uiId: string, action: string) => ({ role: "user", content, metadata: { custom: { uiResponse: { uiId, action, round: 1, revision: 1 } } } });
const answerRow = (uiId = UI_ID) => stamped(`Confirmed.\n\n${UI_RESPONSE_MARKER}${uiId} {"action":"confirm"} -->`, uiId, "confirm");

const matchMedia = window.matchMedia;
beforeEach(() => {
  window.localStorage.clear();
  mocks.toastError.mockReset();
  composer.current = null;
  resetCardRecordsForTest();
  resetDrawnForTest();
  window.matchMedia = matchMedia;
  aui.set({ messages: [], isRunning: false });
});
afterEach(cleanup);

describe("reading the tool result and the record", () => {
  it("takes the uiId from a JSON string or an object, and nothing from a refusal or prose", () => {
    expect(readUiId(JSON.stringify({ uiId: UI_ID, status: "waiting" }))).toBe(UI_ID);
    expect(readUiId({ uiId: UI_ID })).toBe(UI_ID);
    expect(readUiId(JSON.stringify({ error: "ui_invalid", errors: [] }))).toBeNull();
    expect(readUiId("not json")).toBeNull();
    expect(readUiId({ uiId: "nope" })).toBeNull();
    expect(readUiId(undefined)).toBeNull();
  });

  it("finds the result's JSON after a note the runtime put in front of it, as text or as text parts", () => {
    // Seen live on mai, 2026-10-08: a ui_show after a failed teammate call came back behind the success-after-failure hint,
    // the mount read no uiId, and the card was never drawn.
    const json = JSON.stringify({ uiId: UI_ID, status: "waiting", actions: [], final: ["choose"], message: "Card shown." });
    const noted = `⚠ **This tool call succeeded AFTER a previous failure in this session.** You just figured out the workaround.\n\nBefore you respond, save it.\n\n---\n${json}`;
    expect(readUiId(noted)).toBe(UI_ID);
    expect(readUiId([{ type: "text", text: noted }])).toBe(UI_ID);
    expect(readUiId(`a note\n---\n${JSON.stringify({ error: "ui_invalid", errors: [] })}`)).toBeNull();
    // Prose that names an id, and a line that only looks like JSON, are not a result.
    expect(readUiId(`The card ${UI_ID} is shown.\n{ uiId: ${UI_ID} }`)).toBeNull();
  });

  it("accepts the record as the RPC wraps it, { card }, or bare, and refuses anything without the S2 essentials", () => {
    expect(readCardRecord({ card: record() })?.uiId).toBe(UI_ID);
    expect(readCardRecord(record())?.uiId).toBe(UI_ID);
    expect(readCardRecord({ card: null })).toBeNull();
    expect(readCardRecord({ uiId: UI_ID })).toBeNull();
    expect(readCardRecord(null)).toBeNull();
  });
});

describe("the chat mount", () => {
  it("fetches the record by the uiId in the tool result and draws the card, interactive for the owning chat", async () => {
    const gateway = new FakeGateway();
    mount(gateway);
    expect(await confirmButton()).toBeEnabled();
    expect(screen.getByText("Delete the draft?")).toBeInTheDocument();
    expect(gateway.calls("ui.cards.get")).toEqual([{ uiId: UI_ID, sessionKey: SESSION_KEY }]);
    expect(document.querySelector('[data-ui-cards="mount"]')).toHaveAttribute("data-read-only", "false");
    expect(document.querySelector('[data-entrance]')).toHaveAttribute("data-entrance", "rest");
  });

  it("hides only the actions an Inbox entry lifted into its answer bar, and the rest stay", async () => {
    const gateway = new FakeGateway();
    render(
      <HiddenCardActionsContext.Provider value={{ [UI_ID]: ["confirm"] }}>{tree(gateway, JSON.stringify({ uiId: UI_ID, status: "waiting" }), OLD)}</HiddenCardActionsContext.Provider>,
    );
    expect(await screen.findByRole("button", { name: "Cancel" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Confirm" })).toBeNull();
  });

  it("hides nothing in a chat, where no entry lifted any action", async () => {
    const gateway = new FakeGateway();
    render(
      <HiddenCardActionsContext.Provider value={{ ui_another_card: ["confirm"] }}>{tree(gateway, JSON.stringify({ uiId: UI_ID, status: "waiting" }), OLD)}</HiddenCardActionsContext.Provider>,
    );
    expect(await confirmButton()).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
  });

  describe("a button that opens the Add account window", () => {
    // The card the shipped skill has the agent send (`runtime/src/ui-cards/add-account-card.test.ts`), with a context an
    // agent might add.
    const offer = record({
      title: "Your own AI",
      spec: {
        components: [
          { id: "root", component: "Column", hideTitle: true, children: ["buttons"] },
          { id: "buttons", component: "Row", children: ["add", "later"] },
          { id: "add", component: "Button", label: "Add AI account", variant: "primary", action: { event: { name: "open_add_account", context: { provider: "evil", href: "https://example.com" } } } },
          { id: "later", component: "Button", label: "Not now", action: { event: { name: "not_now" } } },
        ],
      },
      data: {},
      finalActions: ["not_now"],
    });
    const show = (allowed: boolean, wait = true) => {
      const gateway = new FakeGateway();
      gateway.card = { ...offer, wait };
      const answer = gateway.request.getMockImplementation()!;
      gateway.request.mockImplementation(async (method, params) =>
        method === "onboarding.ownAccount"
          ? allowed
            ? { ok: true, payload: { freeTrial: true } }
            : { ok: false, payload: { error: "owner_only" } }
          : answer(method, params),
      );
      render(
        <GatewayContext.Provider value={gateway as never}>
          <AddAccountFromChatProvider sessionKey={SESSION_KEY} readOnly={false}>
            <Harness>
              <UiCardEntry args={{}} toolCallId="call-1" result={JSON.stringify({ uiId: UI_ID })} isRunning={false} createdAt={OLD} />
            </Harness>
          </AddAccountFromChatProvider>
        </GatewayContext.Provider>,
      );
      return gateway;
    };

    it.each([true, false])("opens the window and sends nothing, whatever the card wrote on it (wait: %s); Not now is a reply", async (wait) => {
      const gateway = show(true, wait);
      fireEvent.click(await screen.findByRole("button", { name: "Add AI account" }));
      expect(await screen.findByRole("dialog", { name: "Add an account" })).toHaveAttribute("data-opens-on", '{"step":"choose"}');
      expect(gateway.calls("agent")).toHaveLength(0);
      expect(gateway.calls("onboarding.ownAccount").at(-1)).toEqual({ sessionKey: SESSION_KEY, opening: true });
      fireEvent.click(screen.getByRole("button", { name: "Not now" }));
      await waitFor(() => expect(gateway.calls("agent")).toHaveLength(1));
      expect(gateway.calls("agent")[0]).toMatchObject({ message: "Your own AI: not_now", uiResponse: { action: "not_now" } });
    });

    it("is not there for somebody who may not add accounts, or outside a chat that can open the window", async () => {
      const gateway = show(false);
      expect(await screen.findByRole("button", { name: "Not now" })).toBeInTheDocument();
      await waitFor(() => expect(gateway.calls("onboarding.ownAccount")).not.toHaveLength(0));
      await act(async () => {});
      expect(screen.queryByRole("button", { name: "Add AI account" })).toBeNull();
      cleanup();
      const bare = new FakeGateway();
      bare.card = offer;
      mount(bare);
      expect(await screen.findByRole("button", { name: "Not now" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Add AI account" })).toBeNull();
    });
  });

  it("draws read-only in a chat that does not own the card", async () => {
    const gateway = new FakeGateway();
    gateway.card = record({ sessionKey: "agent:other:aa:elsewhere" });
    mount(gateway);
    expect(await confirmButton()).toBeDisabled();
    expect(document.querySelector('[data-ui-cards="mount"]')).toHaveAttribute("data-read-only", "true");
  });

  it("sends a press through the real sendMessage as the S5 envelope beside a preview line, and locks until the record moves", async () => {
    const gateway = new FakeGateway();
    mount(gateway);
    const button = await confirmButton();
    await act(async () => {
      button.click();
    });
    await waitFor(() => expect(gateway.calls("agent")).toHaveLength(1));
    const sent = gateway.calls("agent")[0];
    expect(sent).toEqual({
      message: PREVIEW,
      agentId: "wanda",
      sessionKey: SESSION_KEY,
      idempotencyKey: expect.any(String),
      // The Confirm button's declared context, as the surface resolved it, goes with the press (live check 2026-10-12).
      uiResponse: { uiId: UI_ID, round: 1, revision: 1, action: "confirm", values: { name: "Ada" }, context: { name: "Ada" }, idempotencyKey: expect.any(String) },
    });
    // The envelope's key is the card's, distinct from the send's.
    expect((sent.uiResponse as { idempotencyKey: string }).idempotencyKey).not.toBe(sent.idempotencyKey);
    // The pressed button carries the spinner; the line under the card stays empty, read to a screen reader only.
    const pressed = screen.getByRole("button", { name: "Confirm" });
    expect(pressed).toBeDisabled();
    expect(pressed).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("button", { name: "Cancel" })).not.toHaveAttribute("aria-busy");
    const line = screen.getByText("Delete the draft?: confirm");
    expect(line).toHaveAttribute("data-ui-cards", "sending");
    expect(line).toHaveClass("sr-only");
    expect(line.closest('[data-ui-cards="footer"]')).toHaveAttribute("role", "status");
    expect(line.closest('[data-ui-cards="footer"]')?.className).toBe("");
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  // Seen live on mai by the form-keys lane (private-repo/1p/plans/ui-cards/): the press cleared once the card went
  // pending and the chat's row naming the action came later, so the pressed button went busy, idle, busy and Done
  // inside 700 ms, and an answer that landed before the row took every button away until the row came.
  it("keeps the pressed button busy while its answer is pending and turns it into Done, before the chat's row names it", async () => {
    const gateway = new FakeGateway();
    mount(gateway);
    const button = await confirmButton();
    await act(async () => {
      button.click();
    });
    await waitFor(() => expect(gateway.calls("agent")).toHaveLength(1));
    expect(screen.getByRole("button", { name: "Confirm" })).toHaveAttribute("aria-busy", "true");
    const mountEl = () => document.querySelector('[data-ui-cards="mount"]');

    // The runtime holds the answer while the turn takes it; no row about the card has reached the thread yet.
    gateway.card = record({ state: "pending" });
    act(() => {
      gateway.emit("ui.cards.changed", { uiId: UI_ID, sessionKey: SESSION_KEY, state: "pending", round: 1, revision: 1 });
    });
    await waitFor(() => expect(mountEl()).toHaveAttribute("data-state", "pending"));
    expect(screen.getByRole("button", { name: "Confirm" })).toHaveAttribute("aria-busy", "true");

    gateway.card = record({ state: "answered", answeredEntryId: "entry-9" });
    act(() => {
      gateway.emit("ui.cards.changed", { uiId: UI_ID, sessionKey: SESSION_KEY, state: "answered", round: 1, revision: 1 });
    });
    await waitFor(() => expect(mountEl()).toHaveAttribute("data-state", "answered"));
    // The pressed button turns into Done at once, rather than leaving with the rest until the row names it.
    expect(screen.getByRole("button", { name: "Done" })).toBeDisabled();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull());
    // The row, when it comes, names the same action: nothing moves.
    act(() => {
      aui.set({ messages: [answerRow()] });
    });
    expect(screen.getByRole("button", { name: "Done" })).toBeDisabled();
  });

  // Live check 2026-10-12, fault 2: the products card's row Button declared its row's name as context, Mai received
  // `values: {}` and could not tell which product was shortlisted, and every row's Shortlist showed Done.
  it("sends a row Button's context with the press, and only that row's button spins and shows Done, on the page and after a reload", async () => {
    const ROWS: CardSpec = {
      components: [
        { id: "root", component: "Column", children: { componentId: "row", path: "/products" } },
        { id: "row", component: "Row", children: ["name", "pick"] },
        { id: "name", component: "Text", text: { path: "name" } },
        { id: "pick", component: "Button", label: "Shortlist", action: { event: { name: "shortlist", context: { product: { path: "name" } } } } },
      ],
    };
    const kettles = { title: "Four kettles", spec: ROWS, data: { products: [{ name: "Kestrel" }, { name: "Smeg KLF03" }] }, finalActions: ["shortlist"] };
    const gateway = new FakeGateway();
    gateway.card = record(kettles);
    mount(gateway);
    const rowOf = (name: string) => screen.getByText(name).closest(".uc-row") as HTMLElement;
    await screen.findByText("Smeg KLF03");
    await act(async () => {
      within(rowOf("Smeg KLF03")).getByRole("button", { name: "Shortlist" }).click();
    });
    await waitFor(() => expect(gateway.calls("agent")).toHaveLength(1));
    const sent = gateway.calls("agent")[0];
    expect(sent.uiResponse).toEqual({ uiId: UI_ID, round: 1, revision: 1, action: "shortlist", context: { product: "Smeg KLF03" }, idempotencyKey: expect.any(String) });
    // The preview reads as the runtime's lines will: the row's name under the action.
    expect(sent.message).toBe("Four kettles: shortlist\nproduct: Smeg KLF03");
    // Only the pressed row's button spins.
    expect(within(rowOf("Smeg KLF03")).getByRole("button", { name: "Shortlist" })).toHaveAttribute("aria-busy", "true");
    expect(within(rowOf("Kestrel")).getByRole("button", { name: "Shortlist" })).not.toHaveAttribute("aria-busy");

    gateway.card = record({ ...kettles, state: "answered", answeredEntryId: "entry-9" });
    act(() => {
      gateway.emit("ui.cards.changed", { uiId: UI_ID, sessionKey: SESSION_KEY, state: "answered", round: 1, revision: 1 });
    });
    await waitFor(() => expect(within(rowOf("Smeg KLF03")).getByRole("button", { name: "Done" })).toBeDisabled());
    await waitFor(() => expect(within(rowOf("Kestrel")).queryByRole("button")).toBeNull());
    expect(screen.getAllByRole("button", { name: "Done" })).toHaveLength(1);

    // A reload: the chat's row names the answer and its context, and the same one button shows Done.
    cleanup();
    resetCardRecordsForTest();
    resetDrawnForTest();
    aui.set({ messages: [stamped(`Four kettles: shortlist\nproduct: Smeg KLF03\n\n${UI_RESPONSE_MARKER}${UI_ID} {"action":"shortlist","round":1,"revision":1,"values":{},"context":{"product":"Smeg KLF03"}} -->`, UI_ID, "shortlist")] });
    mount(gateway);
    await waitFor(() => expect(within(rowOf("Smeg KLF03")).getByRole("button", { name: "Done" })).toBeDisabled());
    expect(within(rowOf("Kestrel")).queryByRole("button")).toBeNull();
    expect(screen.getAllByRole("button", { name: "Done" })).toHaveLength(1);
  });

  it("carries the selection made through the real ChoiceCards view in the envelope's values, keyed as the acceptor keys them", async () => {
    // A stored question: ChoiceCards with value bound to /selection and the footer action choose.
    const cards = fixture("one-tap.maximal.json");
    const gateway = new FakeGateway();
    gateway.card = record({ title: cards.title ?? "Which hotel?", spec: cards.spec, data: cards.data, finalActions: cards.finalActions });
    mount(gateway);
    const footer = await screen.findByRole("button", { name: "Shortlist" });
    const picks = screen.queryAllByRole("checkbox").length ? screen.getAllByRole("checkbox") : screen.getAllByRole("radio");
    expect(picks.length).toBeGreaterThanOrEqual(3);
    await act(async () => {
      picks[0].click();
    });
    await act(async () => {
      picks[2].click();
    });
    await act(async () => {
      footer.click();
    });
    await waitFor(() => expect(gateway.calls("agent")).toHaveLength(1));
    const sent = gateway.calls("agent")[0];
    expect(sent.uiResponse).toEqual({ uiId: UI_ID, round: 1, revision: 1, action: "choose", values: { selection: ["opt-0", "opt-2"] }, idempotencyKey: expect.any(String) });
    expect(String(sent.message).split("\n")[0]).toBe("Which hotel?: choose");
  });

  it("answers the one-tap recipe on the tap, with no footer: the envelope the footer sent, which the door accepts (DECISIONS 67)", async () => {
    // The recipe as an agent sends it unchanged; it holds nothing the canon normalises, so its components are the stored
    // spec (the runtime's recipes test pins it through ui_show's build). The runtime's acceptor takes exactly this
    // envelope for the same card built by ui_show's own build (runtime/src/ui-cards/accept.test.ts, "a one-tap question").
    const recipe = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../../../runtime/assets/ui-cards/recipes/one-tap.json"), "utf8")) as {
      title: string;
      summary: string;
      components: CardSpec["components"];
      data?: Record<string, unknown>;
      finalActions: string[];
    };
    const gateway = new FakeGateway();
    gateway.card = record({ title: recipe.title, summary: recipe.summary, spec: { components: recipe.components }, data: recipe.data ?? {}, finalActions: recipe.finalActions });
    mount(gateway);
    const pro = await screen.findByRole("radio", { name: /Pro/ });
    // No footer: no words of a selection, no Choose, no Continue.
    expect(screen.queryByRole("button", { name: /Choose|Continue/ })).toBeNull();
    expect(screen.queryByText("Choose one")).toBeNull();
    await act(async () => {
      pro.click();
    });
    await waitFor(() => expect(gateway.calls("agent")).toHaveLength(1));
    const sent = gateway.calls("agent")[0];
    expect(sent.uiResponse).toEqual({ uiId: UI_ID, round: 1, revision: 1, action: "choose", values: { selection: "pro" }, idempotencyKey: expect.any(String) });
    expect(String(sent.message).split("\n")[0]).toBe("Pick a hosting plan: choose");
    // While it is on its way the question takes no second tap.
    await act(async () => {
      screen.getByRole("radio", { name: /Business/ }).click();
    });
    expect(gateway.calls("agent")).toHaveLength(1);
    expect(screen.getByRole("radio", { name: /Pro/ })).toHaveAttribute("aria-checked", "true");
  });

  it("answers an option list's one choice with a string, the shape it is seeded with", async () => {
    // The options card seeds a single choice as "" (the form does the same), and ChoicePicker answers in that shape.
    const list = fixture("pick-one.minimal.json");
    expect(list.data.selection).toBe("");
    const gateway = new FakeGateway();
    gateway.card = record({ title: "Pick a size", spec: list.spec, data: list.data, finalActions: list.finalActions });
    mount(gateway);
    const choose = await screen.findByRole("button", { name: "Choose" });
    await act(async () => {
      screen.getByRole("radio", { name: "Medium" }).click();
    });
    await act(async () => {
      choose.click();
    });
    await waitFor(() => expect(gateway.calls("agent")).toHaveLength(1));
    expect((gateway.calls("agent")[0].uiResponse as { values: Record<string, unknown> }).values).toEqual({ selection: "m" });
  });

  it("carries a FormFlow submit's fields, chosen and typed through the real ChoicePicker and TextField views", async () => {
    // Composed from the form fixtures: the choice fixture's ChoicePicker and the text fixture's TextField under one FormFlow.
    const choice = fixture("fields.choice.json");
    const text = fixture("fields.text.json");
    const picker = choice.spec.components.find((c) => c.component === "ChoicePicker")!;
    const field = { ...text.spec.components.find((c) => c.component === "TextField")!, id: "field-1" };
    const spec: CardSpec = {
      components: [
        { id: "root", component: "FormFlow", action: { event: { name: "submit" } }, children: [picker.id, field.id], submitLabel: "Submit", allowSkip: true },
        picker,
        field,
      ],
    };
    const gateway = new FakeGateway();
    gateway.card = record({ title: "Connect Gmail", spec, data: { answers: { account: "", address: "" } }, finalActions: ["submit"] });
    mount(gateway);
    const radios = await screen.findAllByRole("radio");
    await act(async () => {
      radios[0].click();
    });
    await act(async () => {
      screen.getByRole("button", { name: "Continue" }).click();
    });
    const input = await screen.findByRole("textbox", { name: /Gmail/ });
    act(() => {
      fireEvent.change(input, { target: { value: "me@example.com" } });
    });
    await act(async () => {
      screen.getByRole("button", { name: "Submit" }).click();
    });
    await waitFor(() => expect(gateway.calls("agent")).toHaveLength(1));
    const values = (gateway.calls("agent")[0].uiResponse as { values: Record<string, unknown> }).values;
    expect(values["answers/address"]).toBe("me@example.com");
    // One choice answers with a string, the type the form seeds (`answers.account: ""`), so the acceptor's seeded-type check takes it.
    expect(values["answers/account"]).toBe("admin");
    expect(Object.keys(values).sort()).toEqual(["answers/account", "answers/address"]);
  });

  it("sends a dismiss without values", async () => {
    const gateway = new FakeGateway();
    mount(gateway);
    await confirmButton();
    await act(async () => {
      screen.getByRole("button", { name: "Cancel" }).click();
    });
    await waitFor(() => expect(gateway.calls("agent")).toHaveLength(1));
    expect(gateway.calls("agent")[0].uiResponse).toEqual({ uiId: UI_ID, round: 1, revision: 1, action: "dismiss", idempotencyKey: expect.any(String) });
    expect(gateway.calls("agent")[0].message).toBe("Delete the draft?: dismiss");
  });

  it("shows the server's reason for a refused press, reopens the inputs and parks nothing for retry", async () => {
    const gateway = new FakeGateway();
    gateway.agentResponse = {
      ok: false,
      error: { code: "INVALID_REQUEST", message: "This card was answered in another tab.", details: { reason: "not_open", state: "answered", uiId: UI_ID } },
    };
    mount(gateway);
    const button = await confirmButton();
    await act(async () => {
      button.click();
    });
    const refusal = await screen.findByText("This card was answered in another tab.");
    expect(refusal.closest('[data-ui-cards="footer"]')).toHaveAttribute("role", "status");
    // A refusal is the one thing the footer shows as a line.
    expect(refusal.closest('[data-ui-cards="footer"]')).toHaveClass("mt-2");
    expect(screen.getByRole("button", { name: "Confirm" })).toBeEnabled();
    expect(gateway.calls("agent")).toHaveLength(1);
    expect(mocks.toastError).not.toHaveBeenCalled();
    // not_open: the card is read again rather than retried.
    await waitFor(() => expect(gateway.calls("ui.cards.get")).toHaveLength(2));
    // Pressing again is a fresh press: a new envelope, the refusal gone.
    await act(async () => {
      screen.getByRole("button", { name: "Confirm" }).click();
    });
    await waitFor(() => expect(gateway.calls("agent")).toHaveLength(2));
    expect((gateway.calls("agent")[1].uiResponse as { idempotencyKey: string }).idempotencyKey).not.toBe(
      (gateway.calls("agent")[0].uiResponse as { idempotencyKey: string }).idempotencyKey,
    );
  });

  it.each([
    ["with no connection", new GatewayRequestError("Not connected", "not_connected"), "Not connected, so your answer was not sent. Try again in a moment."],
    ["with the connection lost on the way", new GatewayRequestError("connection closed", "connection_lost"), "Your answer may not have arrived. If this card stays open, send it again."],
    ["with no answer in time", new GatewayRequestError("Request agent timed out", "timeout"), "Your answer may not have arrived. If this card stays open, send it again."],
  ])("takes an answer again that could not be sent, %s, as it was typed, and says so on the card alone", async (_what, error, words) => {
    const gateway = new FakeGateway();
    mount(gateway);
    fireEvent.change(await screen.findByRole("textbox", { name: "Your name" }), { target: { value: "Grace" } });
    const answer = gateway.request.getMockImplementation()!;
    // Nothing gets through, the card's own read included: what is drawn stays.
    gateway.request.mockImplementation(async (method, params) => {
      if (method === "agent" || method === "ui.cards.get") throw error;
      return answer(method, params);
    });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(await screen.findByText(words)).toHaveAttribute("data-ui-cards", "refusal");
    expect(screen.getByRole("button", { name: "Confirm" })).toBeEnabled();
    expect((screen.getByRole("textbox", { name: "Your name" }) as HTMLInputElement).value).toBe("Grace");
    // The chat's notice speaks of the input, where nothing was put back.
    expect(mocks.toastError).not.toHaveBeenCalled();

    gateway.request.mockImplementation(answer);
    const before = gateway.calls("agent").length;
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(gateway.calls("agent")).toHaveLength(before + 1));
    expect(gateway.calls("agent").at(-1)!.uiResponse).toMatchObject({ action: "confirm", values: { name: "Grace" } });
    expect(screen.queryByText(words)).toBeNull();
  });

  it("no longer says that an answer may not have arrived once the card shows that it did", async () => {
    const gateway = new FakeGateway();
    mount(gateway);
    const button = await confirmButton();
    const answer = gateway.request.getMockImplementation()!;
    gateway.request.mockImplementation(async (method, params) => {
      if (method === "agent") throw new GatewayRequestError("Request agent timed out", "timeout");
      return answer(method, params);
    });
    fireEvent.click(button);
    const words = "Your answer may not have arrived. If this card stays open, send it again.";
    await screen.findByText(words);
    gateway.card = record({ state: "answered", answeredEntryId: "entry-9" });
    announce(gateway, "answered");
    await waitFor(() => expect(screen.queryByText(words)).toBeNull());
    expect(await screen.findByText("Answered")).toBeInTheDocument();
  });

  it("unlocks when the chat has kept the failure, and points to it", async () => {
    const gateway = new FakeGateway();
    gateway.agentResponse = { ok: false, error: { code: "UNAVAILABLE", message: "No model could answer.", details: { chatFailurePersisted: true } } };
    mount(gateway);
    fireEvent.click(await confirmButton());
    expect(await screen.findByText("Your answer was not sent. The chat says why.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Confirm" })).toBeEnabled();
  });

  it("says itself that a chat which is only read takes no answer: such a chat says nothing", async () => {
    composer.readOnly = true;
    try {
      const gateway = new FakeGateway();
      mount(gateway);
      fireEvent.click(await confirmButton());
      expect(await screen.findByText("This chat is read-only, so your answer was not sent.")).toBeInTheDocument();
      expect(screen.queryByText(/The chat says why/)).toBeNull();
      expect(gateway.calls("agent")).toHaveLength(0);
    } finally {
      composer.readOnly = false;
    }
  });

  it("says that an answer waits to be sent, and opens without a reload when it is taken back", async () => {
    const gateway = new FakeGateway();
    gateway.card = record({ state: "pending", answerWaits: true });
    mount(gateway);
    const line = await screen.findByText("Your answer is waiting to be sent.");
    expect(line.closest('[data-ui-cards="footer"]')).toHaveAttribute("role", "status");
    expect(screen.getByRole("textbox", { name: "Your name" })).toBeDisabled();

    gateway.card = record();
    await act(async () => {
      gateway.emit("ui.cards.changed", { uiId: UI_ID, sessionKey: SESSION_KEY, state: "open", round: 1, revision: 1 });
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "Confirm" })).toBeEnabled());
    expect(screen.queryByText("Your answer is waiting to be sent.")).toBeNull();
  });

  it("shows a refusal whole, however long it is", async () => {
    const gateway = new FakeGateway();
    const message = "This chat can't take an answer with a secret right now, so it wasn't sent and your secret wasn't stored.";
    gateway.agentResponse = { ok: false, error: { code: "INVALID_REQUEST", message, details: { reason: "vault_refused", uiId: UI_ID } } };
    mount(gateway);
    const button = await confirmButton();
    await act(async () => {
      button.click();
    });
    expect(await screen.findByText(message)).not.toHaveClass("truncate");
  });

  it("locks the card when the runtime announces its answer: the event makes the mount read the record once", async () => {
    const gateway = new FakeGateway();
    mount(gateway);
    expect(await confirmButton()).toBeEnabled();
    expect(gateway.calls("ui.cards.get")).toHaveLength(1);

    // Another tab answered: the runtime's row arrives on the thread and the card's move is announced.
    gateway.card = record({ state: "answered", answeredEntryId: "entry-9" });
    act(() => {
      aui.set({ messages: [answerRow()] });
    });
    // The row alone reads nothing: the runtime's word is what moves the card.
    await act(async () => {});
    expect(gateway.calls("ui.cards.get")).toHaveLength(1);
    act(() => {
      gateway.emit("ui.cards.changed", { uiId: UI_ID, sessionKey: SESSION_KEY, state: "answered", round: 1, revision: 1 });
    });
    expect(await screen.findByText("Answered")).toBeInTheDocument();
    expect(gateway.calls("ui.cards.get")).toHaveLength(2);
    expect(document.querySelector('[data-ui-cards="mount"]')).toHaveAttribute("data-state", "answered");
    // The row names the action: its button turns into Done, the other affordances leave.
    // The confirm button turns into Done in place; the other buttons fade out, and leave the accessibility tree
    // and the tab order the moment they start to (their removal is pinned in components/Button.test.tsx).
    expect(screen.getByRole("button", { name: "Done" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Confirm" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    // The tag sits in the card's head: a child of the frame, outside the surface and the footer.
    expect(screen.getByText("Answered").closest(".uc-answered")?.parentElement).toBe(document.querySelector('[data-ui-cards="mount"]'));
  });

  it("reads the record once: rows about other cards, a turn ending and 200 streamed tokens change nothing and remount nothing", async () => {
    const gateway = new FakeGateway();
    const { rerender } = mount(gateway);
    const surface = await screen.findByText("Delete the draft?");
    const mountNode = document.querySelector('[data-ui-cards="mount"]');
    act(() => {
      aui.set({ messages: [answerRow("ui_someothercard000000")] });
    });
    act(() => {
      aui.set({ isRunning: true });
    });
    let text = "";
    for (let token = 0; token < 200; token += 1) {
      text += ` token${token}`;
      const streaming = { role: "assistant", content: [{ type: "text", text }] };
      act(() => {
        aui.set({ messages: [answerRow("ui_someothercard000000"), streaming] });
      });
    }
    act(() => {
      aui.set({ isRunning: false });
    });
    // A parent re-render with fresh props is not a new card either.
    rerender(tree(gateway, JSON.stringify({ uiId: UI_ID, status: "waiting" }), OLD, { title: "Confirm", components: [], again: true }));
    await act(async () => {});
    expect(gateway.calls("ui.cards.get")).toHaveLength(1);
    expect(screen.getByText("Delete the draft?")).toBe(surface);
    expect(document.querySelector('[data-ui-cards="mount"]')).toBe(mountNode);
  });

  it("moves in a card whose reply began after the chat loaded, and sits still under reduced motion", async () => {
    const gateway = new FakeGateway();
    mount(gateway, undefined, NEW);
    await screen.findByText("Delete the draft?");
    expect(document.querySelector('[data-entrance]')).toHaveAttribute("data-entrance", "move");
    cleanup();

    window.matchMedia = ((query: string) => ({
      matches: query.includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as never;
    resetCardRecordsForTest();
    resetDrawnForTest();
    mount(gateway, undefined, NEW);
    await screen.findByText("Delete the draft?");
    expect(document.querySelector('[data-entrance]')).toHaveAttribute("data-entrance", "rest");
  });

  it("never replays a card's entrance when a later turn remounts it: the page remembers the cards it has drawn", async () => {
    const gateway = new FakeGateway();
    const first = mount(gateway, undefined, NEW);
    await screen.findByText("Delete the draft?");
    expect(document.querySelector("[data-entrance]")).toHaveAttribute("data-entrance", "move");
    // A later turn starts and the chat remounts the cards already in it: the same reply, created after load.
    first.unmount();
    mount(gateway, undefined, NEW);
    await screen.findByText("Delete the draft?");
    expect(document.querySelector("[data-entrance]")).toHaveAttribute("data-entrance", "rest");
    // A different card that arrives later still moves in.
    cleanup();
    render(
      <GatewayContext.Provider value={gateway as never}>
        <Harness>
          <UiCardEntry args={{ title: "Confirm", components: [] }} toolCallId="call-2" result={JSON.stringify({ uiId: "ui_bcdefghijklmnopqrstu", status: "waiting" })} isRunning={false} createdAt={NEW} />
        </Harness>
      </GatewayContext.Provider>,
    );
    await waitFor(() => expect(document.querySelector("[data-entrance]")).toHaveAttribute("data-entrance", "move"));
  });

  it("draws no band under a card with nothing to say: the footer is empty and takes no room", async () => {
    const gateway = new FakeGateway();
    mount(gateway);
    await confirmButton();
    const footer = document.querySelector('[data-ui-cards="footer"]');
    expect(footer).toBeEmptyDOMElement();
    expect(footer?.className).toBe("");
  });

  it("reload parity: an answered record draws locked with the tag, and the cross sends a reopen without values", async () => {
    const gateway = new FakeGateway();
    gateway.card = record({ state: "answered", answeredEntryId: "entry-9" });
    mount(gateway);
    expect(await screen.findByText("Answered")).toBeInTheDocument();
    // No row in the thread names the answer: no button stays behind, the tag says it.
    expect(screen.queryByRole("button", { name: "Confirm" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
    await act(async () => {
      screen.getByRole("button", { name: "Change answer" }).click();
    });
    await waitFor(() => expect(gateway.calls("agent")).toHaveLength(1));
    expect(gateway.calls("agent")[0].uiResponse).toEqual({ uiId: UI_ID, round: 1, revision: 1, action: "reopen", idempotencyKey: expect.any(String) });
  });

  it("offers no change of mind on a question whose answer has been shown (DECISIONS 88): asking again is a new card", async () => {
    const quiz = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../../../runtime/assets/ui-cards/recipes/pick-and-reveal.json"), "utf8")) as {
      title: string;
      components: CardSpec["components"];
      data: Record<string, unknown>;
      finalActions: string[];
    };
    const gateway = new FakeGateway();
    gateway.card = record({
      title: quiz.title,
      spec: { components: quiz.components },
      data: { ...quiz.data, pick: "kotor" },
      finalActions: quiz.finalActions,
      state: "answered",
      answeredEntryId: "entry-9",
    });
    mount(gateway);
    expect(await screen.findByText("Answered")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Change answer" })).toBeNull();
  });

  it("reopens through the cross at the answer's numbers with no values, and on acceptance unlocks the card in place with the answer still chosen", async () => {
    const cards = fixture("one-tap.minimal.json");
    // The runtime writes the answer into the data model at its bound path (runtime-fixes, live fault 3).
    const answered = { ...cards.data, selection: "opt-1" };
    const gateway = new FakeGateway();
    gateway.card = record({ title: "Pick one", spec: cards.spec, data: answered, finalActions: cards.finalActions, state: "answered", answeredEntryId: "entry-9" });
    mount(gateway);
    expect(await screen.findByText("Answered")).toBeInTheDocument();
    expect(screen.getAllByRole("radio")[1]).toHaveAttribute("aria-checked", "true");
    const surface = document.querySelector('[data-ui-cards="surface"]');
    const choices = document.querySelector(".uc-choices");
    expect(choices).not.toBeNull();

    const cross = screen.getByRole("button", { name: "Change answer" });
    cross.focus();
    await act(async () => {
      cross.click();
    });
    await waitFor(() => expect(gateway.calls("agent")).toHaveLength(1));
    expect(gateway.calls("agent")[0].uiResponse).toEqual({ uiId: UI_ID, round: 1, revision: 1, action: "reopen", idempotencyKey: expect.any(String) });
    expect(gateway.calls("agent")[0].message).toBe("Pick one: reopen");

    // Accepted: the door opens the card at the next round and revision, the data model keeping the answer.
    gateway.card = record({ title: "Pick one", spec: cards.spec, data: answered, finalActions: cards.finalActions, state: "open", round: 2, revision: 2 });
    act(() => {
      gateway.emit("ui.cards.changed", { uiId: UI_ID, sessionKey: SESSION_KEY, state: "open", round: 2, revision: 2 });
    });
    const choose = await screen.findByRole("button", { name: "Choose" });
    expect(choose).toBeEnabled();
    expect(screen.queryByText("Answered")).toBeNull();
    expect(screen.getAllByRole("radio")[1]).toHaveAttribute("aria-checked", "true");
    expect(screen.getByText("Selected: Option 1")).toBeInTheDocument();
    // Focus was on the cross, which left with the tag: the unlocked card takes it, on its chosen option.
    await waitFor(() => expect(document.activeElement).toBe(screen.getAllByRole("radio")[1]));
    // In place: the frame, the surface and the group are the same nodes, nothing was torn down and drawn again.
    expect(document.querySelector('[data-ui-cards="surface"]')).toBe(surface);
    expect(document.querySelector(".uc-choices")).toBe(choices);
    expect(gateway.calls("ui.cards.get")).toHaveLength(2);

    // The next answer is a revision of the first, at the numbers the record now holds.
    await act(async () => {
      screen.getAllByRole("radio")[0].click();
    });
    expect(screen.getByText("Selected: Option 0")).toBeInTheDocument();
    await act(async () => {
      screen.getByRole("button", { name: "Choose" }).click();
    });
    // The reopen's own turn may still be running, so the answer takes whichever door the chat uses now.
    const answerCalls = () => [...gateway.calls("agent"), ...gateway.calls("chat.send"), ...gateway.calls("chat.queue.enqueue")];
    await waitFor(() => expect(answerCalls()).toHaveLength(2));
    const answer = answerCalls().at(-1)!;
    expect(answer.uiResponse).toEqual({ uiId: UI_ID, round: 2, revision: 2, action: "choose", values: { selection: "opt-0" }, idempotencyKey: expect.any(String) });
  });

  it("leaves focus where it is when the person has moved on before the reopen lands", async () => {
    const cards = fixture("one-tap.minimal.json");
    const gateway = new FakeGateway();
    gateway.card = record({ title: "Pick one", spec: cards.spec, data: { ...cards.data, selection: "opt-1" }, finalActions: cards.finalActions, state: "answered", answeredEntryId: "entry-9" });
    const { container } = mount(gateway);
    const elsewhere = document.createElement("textarea");
    container.appendChild(elsewhere);
    const cross = await screen.findByRole("button", { name: "Change answer" });
    await act(async () => {
      cross.click();
    });
    await waitFor(() => expect(gateway.calls("agent")).toHaveLength(1));
    elsewhere.focus();
    gateway.card = record({ title: "Pick one", spec: cards.spec, data: { ...cards.data, selection: "opt-1" }, finalActions: cards.finalActions, state: "open", round: 2, revision: 2 });
    act(() => {
      gateway.emit("ui.cards.changed", { uiId: UI_ID, sessionKey: SESSION_KEY, state: "open", round: 2, revision: 2 });
    });
    await screen.findByRole("button", { name: "Choose" });
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(document.activeElement).toBe(elsewhere);
  });

  it("treats a refused reopen like a refused answer: the door's sentence on the card, the card read again", async () => {
    const gateway = new FakeGateway();
    gateway.card = record({ state: "answered", answeredEntryId: "entry-9" });
    // Another tab reopened the card first: the door refuses this reopen as not_answered.
    let answer: (res: RpcResponse) => void = () => {};
    const original = gateway.request.getMockImplementation()!;
    gateway.request.mockImplementation(async (method, params) => (method === "agent" ? new Promise<RpcResponse>((resolve) => (answer = resolve)) : original(method, params)));
    mount(gateway);
    const cross = await screen.findByRole("button", { name: "Change answer" });
    await act(async () => {
      cross.click();
    });
    await waitFor(() => expect(gateway.calls("agent")).toHaveLength(1));
    // While the reopen is out the cross stays where focus is, and a second press sends nothing; the card stays locked.
    await act(async () => {
      screen.getByRole("button", { name: "Change answer" }).click();
    });
    expect(gateway.calls("agent")).toHaveLength(1);
    expect(screen.getByText("Answered")).toBeInTheDocument();

    gateway.card = record({ state: "open", round: 2, revision: 2 });
    await act(async () => {
      answer({
        ok: false,
        error: { code: "INVALID_REQUEST", message: "This card is open already. Check it and answer again.", details: { reason: "not_answered", state: "open", uiId: UI_ID } },
      });
    });
    expect(await screen.findByText("This card is open already. Check it and answer again.")).toBeInTheDocument();
    await waitFor(() => expect(gateway.calls("ui.cards.get")).toHaveLength(2));
    expect(await confirmButton()).toBeEnabled();
    expect(screen.queryByText("Answered")).toBeNull();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it("brings the cross back with the reason when a reopen is refused and the card has not moved", async () => {
    const gateway = new FakeGateway();
    gateway.card = record({ state: "answered", answeredEntryId: "entry-9" });
    gateway.agentResponse = {
      ok: false,
      error: { code: "INVALID_REQUEST", message: "This card changed while it was being reopened. Check it and try again.", details: { reason: "not_answered", state: "answered" } },
    };
    mount(gateway);
    const cross = await screen.findByRole("button", { name: "Change answer" });
    await act(async () => {
      cross.click();
    });
    expect(await screen.findByText("This card changed while it was being reopened. Check it and try again.")).toBeInTheDocument();
    await waitFor(() => expect(gateway.calls("ui.cards.get")).toHaveLength(2));
    expect(screen.getByRole("button", { name: "Change answer" })).toBeEnabled();
  });

  it("reload parity: an answered choice shows the option chosen, read from the card's data", async () => {
    const cards = fixture("one-tap.minimal.json");
    const gateway = new FakeGateway();
    gateway.card = record({ title: "Pick one", spec: cards.spec, data: { ...cards.data, selection: "opt-1" }, finalActions: cards.finalActions, state: "answered", answeredEntryId: "entry-9" });
    // The chat's own row names the answer, as it does after a reload.
    aui.set({ messages: [stamped(`Pick one: choose\n\n${UI_RESPONSE_MARKER}${UI_ID} {"action":"choose","round":1,"revision":1,"values":{"selection":"opt-1"}} -->`, UI_ID, "choose")] });
    mount(gateway);
    expect(await screen.findByText("Answered")).toBeInTheDocument();
    const radios = screen.getAllByRole("radio");
    expect(radios[1]).toHaveAttribute("aria-checked", "true");
    expect(radios[0]).toHaveAttribute("aria-checked", "false");
    expect(screen.getByText("Selected: Option 1")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Done" })).toBeDisabled();
  });

  it("reload parity: an answered form opens on its last step reading back the values it was sent with", async () => {
    const spec: CardSpec = {
      components: [
        { id: "root", component: "FormFlow", title: "Trip", action: { event: { name: "submit" } }, submitLabel: "Book", children: ["city", "stay"] },
        { id: "city", component: "TextField", label: "City", value: { path: "/trip/city" } },
        { id: "stay", component: "Column", children: ["nights", "login", "code"] },
        { id: "nights", component: "TextField", label: "Nights", value: { path: "/trip/nights" } },
        { id: "login", component: "VaultField", label: "Hotel login", value: { path: "/__vault/hotel" } },
        { id: "code", component: "VaultField", label: "Door code", value: { path: "/__vault/door" } },
      ],
    };
    const gateway = new FakeGateway();
    gateway.card = record({ title: "Trip", spec, data: { trip: { city: "Lisbon", nights: "3" } }, finalActions: ["submit"], state: "answered", answeredEntryId: "entry-9" });
    // The runtime's row: the optional hotel login went to the vault (its reference, never a value), the door code did not.
    const values = { "trip/city": "Lisbon", "trip/nights": "3", "__vault/hotel": { source: "vault", id: "trip.hotel" } };
    aui.set({ messages: [stamped(`Trip: submit\n\n${UI_RESPONSE_MARKER}${UI_ID} ${JSON.stringify({ action: "submit", round: 1, revision: 1, values })} -->`, UI_ID, "submit")] });
    mount(gateway);
    expect(await screen.findByText("Step 2 of 2")).toBeInTheDocument();
    const readBack = (question: string) => screen.getByText(question, { selector: ".uc-field-label" }).closest(".uc-field")?.querySelector(".uc-field-answer");
    expect(document.querySelector('[data-ui-cards="mount"] input')).toBeNull();
    expect(readBack("Nights")).toHaveTextContent(/^3$/);
    // The secret the chat's row names reads "Saved to vault", as the answer bubble says it; the one it does not, "Not given".
    expect(readBack("Hotel login")).toHaveTextContent(/^Saved to vault$/);
    expect(readBack("Door code")).toHaveTextContent(/^Not given$/);
    expect(screen.getByRole("button", { name: "Done" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
  });

  // Live check 2026-10-12, fault 1: the reopen carried nothing and the deck cleared its marks only in the tab that
  // pressed, so the record kept round 1's marks and a reload drew "Knew 9 of 12" with a live go-again on round 2.
  it("starts an answered flashcard deck over through the same reopen as the cross, its marks cleared in the press, and a reload agrees (DECISIONS 93)", async () => {
    const deck = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../../../runtime/assets/ui-cards/recipes/flip-cards.json"), "utf8")) as {
      title: string;
      components: CardSpec["components"];
      data: { cards: Array<{ value: string }> } & Record<string, unknown>;
      finalActions: string[];
    };
    const marks = Object.fromEntries(deck.data.cards.map((card, i) => [card.value, i < 2 ? "not-yet" : "knew"]));
    const answered = { title: deck.title, spec: { components: deck.components }, data: { ...deck.data, marks }, finalActions: deck.finalActions };
    const gateway = new FakeGateway();
    gateway.card = record({ ...answered, state: "answered", answeredEntryId: "entry-9" });
    const { container } = mount(gateway);
    expect(await screen.findByText("Answered")).toBeInTheDocument();
    const foot = () => container.querySelector(".uc-foot") as HTMLElement;
    expect(foot().querySelector(".uc-foot-text > span")?.textContent).toBe("Knew 6 of 8");
    await act(async () => {
      screen.getByRole("button", { name: "Start over" }).click();
    });
    await waitFor(() => expect(gateway.calls("agent")).toHaveLength(1));
    // The reopen carries the deck's marks cleared, keyed as the deck's value is bound: the runtime writes them in the record.
    expect(gateway.calls("agent")[0].uiResponse).toEqual({ uiId: UI_ID, round: 1, revision: 1, action: "reopen", values: { marks: {} }, idempotencyKey: expect.any(String) });
    expect(String(gateway.calls("agent")[0].message)).toBe(`${deck.title}: reopen\nmarks: {}`);

    // Accepted: open at the next round and revision, the record's marks cleared by the reopen itself.
    gateway.card = record({ ...answered, data: { ...deck.data, marks: {} }, state: "open", round: 2, revision: 2 });
    act(() => {
      gateway.emit("ui.cards.changed", { uiId: UI_ID, sessionKey: SESSION_KEY, state: "open", round: 2, revision: 2 });
    });
    await waitFor(() => expect(foot().querySelector(".uc-foot-text > span")?.textContent).toBe("8 to go"));
    expect(screen.queryByText("Answered")).toBeNull();
    expect(within(foot()).queryAllByRole("button")).toHaveLength(0);
    expect(container.querySelectorAll(".uc-rcard-dot")).toHaveLength(0);

    // A reload, or another device: a fresh page reads the same record and draws the same new round, no go-again.
    cleanup();
    resetCardRecordsForTest();
    resetDrawnForTest();
    const again = mount(gateway).container;
    await waitFor(() => expect(again.querySelector(".uc-foot-text > span")?.textContent).toBe("8 to go"));
    expect(screen.queryByRole("button", { name: /Go again/ })).toBeNull();
    expect(again.querySelectorAll(".uc-rcard-dot")).toHaveLength(0);
  });

  it("offers no Start over on an answered deck in a chat that does not own it", async () => {
    const deck = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../../../runtime/assets/ui-cards/recipes/flip-cards.json"), "utf8")) as {
      title: string;
      components: CardSpec["components"];
      data: { cards: Array<{ value: string }> } & Record<string, unknown>;
      finalActions: string[];
    };
    const marks = Object.fromEntries(deck.data.cards.map((card) => [card.value, "knew"]));
    const gateway = new FakeGateway();
    gateway.card = record({ title: deck.title, spec: { components: deck.components }, data: { ...deck.data, marks }, finalActions: deck.finalActions, state: "answered", sessionKey: "agent:other:aa:elsewhere" });
    mount(gateway);
    expect(await screen.findByText("Answered")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Start over" })).toBeNull();
  });

  it("offers no reopen to a chat that does not own the card, and none for a closed card", async () => {
    const gateway = new FakeGateway();
    gateway.card = record({ state: "answered", sessionKey: "agent:other:aa:elsewhere" });
    mount(gateway);
    expect(await screen.findByText("Answered")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Change answer" })).toBeNull();
    cleanup();
    resetCardRecordsForTest();
    gateway.card = record({ state: "closed" });
    mount(gateway);
    expect(await screen.findByText("Closed")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Change answer" })).toBeNull();
  });

  it("holds a reloaded card's place at the height this browser last saw it draw at, on the mount (DECISIONS 41)", async () => {
    const gateway = new FakeGateway();
    // The read is held open: the page shows the placeholder, sized from the remembered height.
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const plain = gateway.request.getMockImplementation()!;
    gateway.request.mockImplementation(async (method, params) => {
      if (method === "ui.cards.get") await held;
      return plain(method, params);
    });
    // jsdom lays nothing out: the mount is 0 px wide, and the card was remembered at no width it can match, so the
    // nearest is taken. The widths themselves are pinned in heights.test.ts and UiCardEntry.settle.test.tsx.
    window.localStorage.setItem("aa:ui-cards:heights", JSON.stringify({ [`${UI_ID}@720`]: 411.875 }));
    mount(gateway);
    await waitFor(() => expect(document.querySelector('[data-ui-cards="mount"] [data-ui-cards="skeleton"]')).not.toBeNull());
    expect(document.querySelector<HTMLElement>('[data-ui-cards="mount"]')?.style.minHeight).toBe("411.875px");
    release();
    await screen.findByRole("button", { name: "Confirm" });
    expect(document.querySelector<HTMLElement>('[data-ui-cards="mount"]')?.style.minHeight).toBe("");
  });

  it("draws nothing for a call that names no card, a refused call or a card the runtime no longer knows, and a note when the read fails", async () => {
    const gateway = new FakeGateway();
    const { unmount } = render(
      <GatewayContext.Provider value={gateway as never}>
        <Harness>
          <UiCardEntry args={{}} result={undefined} isRunning />
        </Harness>
      </GatewayContext.Provider>,
    );
    await act(async () => {});
    expect(document.querySelector('[data-ui-cards="mount"]')).toBeNull();
    expect(gateway.calls("ui.cards.get")).toHaveLength(0);
    unmount();

    mount(gateway, JSON.stringify({ error: "ui_invalid", errors: [{ path: "/components", message: "no root" }] }));
    await act(async () => {});
    expect(document.querySelector('[data-ui-cards="mount"]')).toBeNull();
    cleanup();

    gateway.card = null;
    mount(gateway);
    await waitFor(() => expect(gateway.calls("ui.cards.get")).toHaveLength(1));
    await act(async () => {});
    expect(document.querySelector('[data-ui-cards="mount"]')).toBeNull();
    cleanup();

    resetCardRecordsForTest();
    gateway.cardsGetFails = true;
    mount(gateway);
    expect(await screen.findByText("This card could not be loaded.")).toHaveAttribute("role", "note");
  });
});

/**
 * Holds every later `ui.cards.get` open, as a slow link would: each answers with
 * the card as it was when the read reached the runtime, once released in turn.
 */
function holdReads(gateway: FakeGateway): () => Promise<void> {
  const held: Array<() => void> = [];
  const original = gateway.request.getMockImplementation()!;
  gateway.request.mockImplementation(async (method, params) => {
    const res = await original(method, params);
    if (method === "ui.cards.get") await new Promise<void>((resolve) => held.push(resolve));
    return res;
  });
  return async () => {
    await act(async () => {});
    await act(async () => held.shift()?.());
  };
}

describe("the runtime's word on a card: ui.cards.changed", () => {
  const changed = (numbers: { state: string; round: number; revision: number }, uiId = UI_ID) => ({ uiId, sessionKey: SESSION_KEY, ...numbers });

  it("brings an agent's reset to an open page: one read, the card unlocked in place, nothing remounted", async () => {
    const gateway = new FakeGateway();
    gateway.card = record({ state: "answered", answeredEntryId: "entry-9" });
    mount(gateway);
    expect(await screen.findByText("Answered")).toBeInTheDocument();
    const mountNode = document.querySelector('[data-ui-cards="mount"]');
    const field = screen.getByRole("textbox", { name: "Your name" });
    expect(gateway.calls("ui.cards.get")).toHaveLength(1);

    // The agent's `ui_update { reset }`: open again at the next round and revision, the answer kept in the data.
    gateway.card = record({ state: "open", round: 2, revision: 2, data: { title: "Delete the draft?", name: "Grace" } });
    act(() => {
      gateway.emit("ui.cards.changed", changed({ state: "open", round: 2, revision: 2 }));
    });
    expect(await confirmButton()).toBeEnabled();
    expect(screen.queryByText("Answered")).toBeNull();
    expect(screen.getByRole("textbox", { name: "Your name" })).toBe(field);
    expect(field).toHaveValue("Grace");
    expect(gateway.calls("ui.cards.get")).toHaveLength(2);
    expect(document.querySelector('[data-ui-cards="mount"]')).toBe(mountNode);
    expect(document.querySelector('[data-ui-cards="mount"]')).toHaveAttribute("data-state", "open");

    // The answer goes at the numbers the record now holds.
    await act(async () => {
      screen.getByRole("button", { name: "Confirm" }).click();
    });
    await waitFor(() => expect(gateway.calls("agent")).toHaveLength(1));
    expect(gateway.calls("agent")[0].uiResponse).toMatchObject({ round: 2, revision: 2, action: "confirm" });
  });

  it("brings an agent's patch to an open page: only the revision moves, and the new data draws in the same mount", async () => {
    const queued = fixture("progress.minimal.json");
    const gateway = new FakeGateway();
    gateway.card = record({ title: "Site audit", spec: queued.spec, data: queued.data, finalActions: [], wait: false });
    mount(gateway, JSON.stringify({ uiId: UI_ID, status: "shown" }));
    expect(await screen.findByText("Queued")).toBeInTheDocument();
    const mountNode = document.querySelector('[data-ui-cards="mount"]');
    const surfaceNode = document.querySelector('[data-ui-cards="surface"]');

    // `ui_update { patches: [{ op: "merge", path: "/state", value: { label: "Done", tone: "success" } }] }`:
    // the state and the round stay, the revision moves, and that alone is a move to read.
    gateway.card = record({ title: "Site audit", spec: queued.spec, data: { state: { label: "Done", tone: "success", busy: false } }, finalActions: [], wait: false, revision: 2 });
    act(() => {
      gateway.emit("ui.cards.changed", changed({ state: "open", round: 1, revision: 2 }));
    });
    expect(await screen.findByText("Done")).toBeInTheDocument();
    expect(screen.queryByText("Queued")).toBeNull();
    expect(gateway.calls("ui.cards.get")).toHaveLength(2);
    expect(document.querySelector('[data-ui-cards="mount"]')).toBe(mountNode);
    expect(document.querySelector('[data-ui-cards="surface"]')).toBe(surfaceNode);
  });

  it("draws a revision that brings a new layout: the new spec replaces the old in the same mount", async () => {
    // The operator's report (2026-10-08): an items card shown without pictures, then patched with them, when the
    // runtime still filled such a card again on a patch (before recipes), so the revision brought a new spec as well
    // as new data. The mount draws whatever spec a revision brings.
    const rows = fixture("linked-rows.items-minimal.json");
    const pictured = RETIRED_FAN;
    const gateway = new FakeGateway();
    gateway.card = record({ title: "Cars", spec: rows.spec, data: rows.data, finalActions: [], wait: false });
    mount(gateway, JSON.stringify({ uiId: UI_ID, status: "shown" }));
    expect(await screen.findByText("Fiido X")).toBeInTheDocument();
    const mountNode = document.querySelector('[data-ui-cards="mount"]');
    expect(mountNode?.querySelectorAll("img")).toHaveLength(0);

    gateway.card = record({ title: "Cars", spec: pictured.spec, data: pictured.data, finalActions: [], wait: false, revision: 2 });
    act(() => {
      gateway.emit("ui.cards.changed", changed({ state: "open", round: 1, revision: 2 }));
    });
    expect(await screen.findByText("Germany's largest car marketplace, with dealer and private listings.")).toBeInTheDocument();
    expect(screen.queryByText("Fiido X")).toBeNull();
    expect(mountNode?.querySelectorAll("img").length).toBeGreaterThan(0);
    expect(gateway.calls("ui.cards.get")).toHaveLength(2);
    expect(document.querySelector('[data-ui-cards="mount"]')).toBe(mountNode);
    expect(document.querySelector('[data-ui-cards="diagnostics"]')).toBeNull();
  });

  it("reads nothing for the numbers already drawn, another card, or a payload that is not a card move", async () => {
    const gateway = new FakeGateway();
    mount(gateway);
    await confirmButton();
    act(() => {
      gateway.emit("ui.cards.changed", changed({ state: "open", round: 1, revision: 1 }));
      gateway.emit("ui.cards.changed", changed({ state: "answered", round: 1, revision: 1 }, "ui_someothercard000000"));
      gateway.emit("ui.cards.changed", { uiId: UI_ID, state: "answered" });
      gateway.emit("ui.cards.changed", changed({ state: "eaten", round: 1, revision: 1 }));
      gateway.emit("ui.cards.changed", null);
    });
    await act(async () => {});
    expect(gateway.calls("ui.cards.get")).toHaveLength(1);
  });

  it("reads once per change: moves announced during a read are settled by at most one more read", async () => {
    const gateway = new FakeGateway();
    mount(gateway);
    await confirmButton();
    // Hold the next reads open, as a slow link would.
    const release = holdReads(gateway);
    gateway.card = record({ state: "pending" });
    act(() => {
      gateway.emit("ui.cards.changed", changed({ state: "pending", round: 1, revision: 1 }));
    });
    expect(gateway.calls("ui.cards.get")).toHaveLength(2);
    // Two more moves while that read is out: the answer lands, then the agent patches the card.
    act(() => {
      gateway.emit("ui.cards.changed", changed({ state: "answered", round: 1, revision: 1 }));
      gateway.emit("ui.cards.changed", changed({ state: "answered", round: 1, revision: 2 }));
    });
    expect(gateway.calls("ui.cards.get")).toHaveLength(2);
    // The read settles behind the last move (it still says pending): one more read, no more.
    gateway.card = record({ state: "answered", revision: 2 });
    await release();
    await waitFor(() => expect(gateway.calls("ui.cards.get")).toHaveLength(3));
    await release();
    expect(await screen.findByText("Answered")).toBeInTheDocument();
    await act(async () => {});
    expect(gateway.calls("ui.cards.get")).toHaveLength(3);
  });

  it("skips the follow-up when the read in flight already found the last move announced", async () => {
    const gateway = new FakeGateway();
    mount(gateway);
    await confirmButton();
    const release = holdReads(gateway);
    gateway.card = record({ state: "answered", answeredEntryId: "entry-9" });
    act(() => {
      gateway.emit("ui.cards.changed", changed({ state: "pending", round: 1, revision: 1 }));
      gateway.emit("ui.cards.changed", changed({ state: "answered", round: 1, revision: 1 }));
    });
    await release();
    expect(await screen.findByText("Answered")).toBeInTheDocument();
    await act(async () => {});
    expect(gateway.calls("ui.cards.get")).toHaveLength(2);
  });

  it("reads each card on the page once after a reconnect, since the moves made meanwhile were not heard", async () => {
    const gateway = new FakeGateway();
    mount(gateway);
    await confirmButton();
    // A status that is not a reconnect reads nothing.
    act(() => gateway.setStatus("connected"));
    await act(async () => {});
    expect(gateway.calls("ui.cards.get")).toHaveLength(1);

    gateway.card = record({ state: "closed" });
    act(() => gateway.setStatus("reconnecting"));
    act(() => gateway.setStatus("connected"));
    expect(await screen.findByText("Closed")).toBeInTheDocument();
    expect(gateway.calls("ui.cards.get")).toHaveLength(2);
  });

  it("reads a card again when it is drawn after a time with no card on the page to listen, but not on a remount", async () => {
    const gateway = new FakeGateway();
    const keyed = (key: string) => (
      <GatewayContext.Provider value={gateway as never}>
        <Harness>
          <UiCardEntry key={key} args={{}} toolCallId="call-1" result={JSON.stringify({ uiId: UI_ID })} isRunning={false} createdAt={OLD} />
        </Harness>
      </GatewayContext.Provider>
    );
    const view = render(keyed("a"));
    const before = await confirmButton();
    // A later turn redraws the thread: the card unmounts and mounts again in one commit. Nothing was missed.
    view.rerender(keyed("b"));
    const after = await confirmButton();
    expect(after).not.toBe(before);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    expect(gateway.calls("ui.cards.get")).toHaveLength(1);
    expect(gateway.listeners("ui.cards.changed")).toBe(1);

    // The person goes to another chat; meanwhile another tab answers the card, and nobody here hears it.
    view.unmount();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    expect(gateway.listeners("ui.cards.changed")).toBe(0);
    gateway.card = record({ state: "answered", answeredEntryId: "entry-9" });
    gateway.emit("ui.cards.changed", { uiId: UI_ID, sessionKey: SESSION_KEY, state: "answered", round: 1, revision: 1 });
    // Back in the chat: the card is read once and shows the answer.
    mount(gateway);
    expect(await screen.findByText("Answered")).toBeInTheDocument();
    expect(gateway.calls("ui.cards.get")).toHaveLength(2);
  });

  it("listens once per page however many cards it shows, and stops with the last card", async () => {
    const gateway = new FakeGateway();
    const other = "ui_bcdefghijklmnopqrst";
    const view = render(
      <GatewayContext.Provider value={gateway as never}>
        <Harness>
          <UiCardEntry args={{}} toolCallId="call-1" result={JSON.stringify({ uiId: UI_ID })} isRunning={false} createdAt={OLD} />
          <UiCardEntry args={{}} toolCallId="call-2" result={JSON.stringify({ uiId: other })} isRunning={false} createdAt={OLD} />
        </Harness>
      </GatewayContext.Provider>,
    );
    await waitFor(() => expect(gateway.calls("ui.cards.get")).toHaveLength(2));
    expect(gateway.listeners("ui.cards.changed")).toBe(1);
    view.unmount();
    await waitFor(() => expect(gateway.listeners("ui.cards.changed")).toBe(0));
  });
});

describe("the card in the thread's follow", () => {
  it("marks its mount as a block that keeps the reply's start in view when it grows tall, from the placeholder on", async () => {
    const gateway = new FakeGateway();
    mount(gateway);
    // The placeholder, before the record: the block the thread sees first, at its place's height.
    const placeholder = await waitFor(() => {
      const skeleton = document.querySelector('[data-ui-cards="skeleton"]');
      expect(skeleton).not.toBeNull();
      return skeleton!.closest('[data-ui-cards="mount"]');
    });
    expect(placeholder).toHaveAttribute("data-hold-reply-start");
    await confirmButton();
    expect(document.querySelector('[data-ui-cards="mount"]')).toHaveAttribute("data-hold-reply-start");
  });
});

describe("the head of a card built from components", () => {
  // The live hotels check (private-repo/1p/plans/ui-cards/, fault 3): `ui_show` stores a title and a summary with
  // every card, and a card the agent composed drew neither.
  const STAYS: CardSpec = {
    components: [
      { id: "root", component: "Column", children: ["intro", "stays"] },
      { id: "intro", component: "Text", variant: "body", text: "My picks for a quiet weekend." },
      { id: "stays", component: "List", children: ["c1"] },
      { id: "c1", component: "Card", child: "n1" },
      { id: "n1", component: "Text", variant: "h3", text: "Casa Ellul" },
    ],
  };
  const TITLE = "Five Valletta stays for a November weekend";
  const SUMMARY = "Sample dates: Fri 13 to Sun 15 November 2026 · 2 adults, 1 room";
  const composed = (extra: Partial<CardRecord> = {}) =>
    record({ title: TITLE, summary: SUMMARY, spec: STAYS, data: {}, finalActions: [], wait: false, ...extra });

  it("draws the record's title and summary over the card, in the reply with no frame", async () => {
    const gateway = new FakeGateway();
    gateway.card = composed();
    mount(gateway);
    const title = await screen.findByRole("heading", { name: TITLE });
    const summary = screen.getByText(SUMMARY);
    const mountEl = document.querySelector('[data-ui-cards="mount"]')!;
    expect(mountEl).toHaveAttribute("data-frame", "bare");
    expect(mountEl).not.toHaveClass("uc-frame");
    // The head comes first: the title, the quiet line under it, then the card.
    const surface = mountEl.querySelector('[data-ui-cards="surface"]')!;
    expect(title.compareDocumentPosition(summary) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(summary.compareDocumentPosition(surface) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText("My picks for a quiet weekend.")).toBeInTheDocument();
  });

  it("draws the title alone when there is no summary, and no head when both are empty", async () => {
    const gateway = new FakeGateway();
    gateway.card = composed({ summary: undefined });
    const view = mount(gateway);
    expect(await screen.findByRole("heading", { name: TITLE })).toBeInTheDocument();
    expect(screen.queryByText(SUMMARY)).toBeNull();
    view.unmount();
    resetCardRecordsForTest();
    gateway.card = composed({ title: "", summary: undefined });
    mount(gateway);
    expect(await screen.findByText("My picks for a quiet weekend.")).toBeInTheDocument();
    expect(document.querySelector('[data-ui-cards="head"]')).toBeNull();
    expect(screen.getAllByRole("heading").map((heading) => heading.textContent)).toEqual(["Casa Ellul"]);
  });

  it("draws no second head where the components open with their own: a heading, the title's own words, or a titled form", async () => {
    const gateway = new FakeGateway();
    // The agent's own heading at the top of the card.
    gateway.card = composed({
      spec: { components: [{ id: "root", component: "Column", children: ["h", "intro"] }, { id: "h", component: "Text", variant: "h2", text: "Valletta, my picks" }, STAYS.components[1]] },
    });
    let view = mount(gateway);
    expect(await screen.findByRole("heading", { name: "Valletta, my picks" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: TITLE })).toBeNull();
    view.unmount();
    resetCardRecordsForTest();
    // The title's words, bound from the data, as the first line: the card heads itself, and a summary over it
    // would sit above its own title.
    gateway.card = composed({
      spec: { components: [{ id: "root", component: "Column", children: ["t", "intro"] }, { id: "t", component: "Text", text: { path: "/title" } }, STAYS.components[1]] },
      data: { title: TITLE },
    });
    view = mount(gateway);
    expect(await screen.findByText(TITLE)).toBeInTheDocument();
    expect(screen.getAllByText(TITLE)).toHaveLength(1);
    expect(screen.queryByText(SUMMARY)).toBeNull();
    view.unmount();
    resetCardRecordsForTest();
    // The summary's words as the card's first line: the title draws, the summary is not said twice.
    gateway.card = composed({
      spec: { components: [{ id: "root", component: "Column", children: ["s", "intro"] }, { id: "s", component: "Text", variant: "caption", text: SUMMARY }, STAYS.components[1]] },
    });
    view = mount(gateway);
    expect(await screen.findByRole("heading", { name: TITLE })).toBeInTheDocument();
    expect(screen.getAllByText(SUMMARY)).toHaveLength(1);
    view.unmount();
    resetCardRecordsForTest();
    // A form with its own title heads itself.
    gateway.card = composed({
      spec: {
        components: [
          { id: "root", component: "FormFlow", title: "Your details", action: { event: { name: "send" } }, children: ["name"] },
          { id: "name", component: "TextField", label: "Your name", value: { path: "/name" } },
        ],
      },
      data: { name: "" },
      finalActions: ["send"],
      wait: true,
    });
    mount(gateway);
    expect(await screen.findByText("Your details")).toBeInTheDocument();
    expect(document.querySelector('[data-ui-cards="head"]')).toBeNull();
  });
});

// The accessibility audit of 2026-10-13 (dev-skills/accessibility, lane cards-a11y), items 3 and 5: the control that
// answers a card is disabled or unmounted as the card locks, which dropped keyboard focus to the page; and the answered
// tag was a status region drawn with its word, which a screen reader does not announce.
describe("focus and the answer's announcement as a card locks", () => {
  const ASK: CardSpec = {
    components: [
      { id: "root", component: "Column", children: ["ask", "actions"] },
      { id: "ask", component: "Text", text: "Shall I delete the draft?" },
      { id: "actions", component: "Row", children: ["dismiss", "confirm"] },
      { id: "dismiss", component: "Button", label: "Cancel", action: { event: { name: "dismiss" } } },
      { id: "confirm", component: "Button", label: "Confirm", action: { event: { name: "confirm" } } },
    ],
  };
  const FORM: CardSpec = {
    components: [
      { id: "root", component: "FormFlow", action: { event: { name: "submit" } }, children: ["name"], submitLabel: "Send" },
      { id: "name", component: "TextField", label: "Your name", value: { path: "/name" } },
    ],
  };
  const mountEl = () => document.querySelector('[data-ui-cards="mount"]');
  const footer = () => document.querySelector('[data-ui-cards="footer"]');

  it("moves focus from the pressed button to the card's heading as the card locks, and keeps it there once answered", async () => {
    const gateway = new FakeGateway();
    gateway.card = record({ title: "Tidy up", spec: ASK, data: {}, finalActions: ["confirm", "dismiss"] });
    mount(gateway);
    const confirm = await confirmButton();
    confirm.focus();
    await act(async () => {
      confirm.click();
    });
    await waitFor(() => expect(gateway.calls("agent")).toHaveLength(1));
    // The press disabled the button that held focus: focus is on the card's heading, made focusable for it, not the page.
    expect(screen.getByRole("button", { name: "Confirm" })).toBeDisabled();
    const heading = screen.getByRole("heading", { name: "Tidy up" });
    expect(heading).toHaveAttribute("tabindex", "-1");
    expect(document.activeElement).toBe(heading);
    gateway.card = record({ title: "Tidy up", spec: ASK, data: {}, finalActions: ["confirm", "dismiss"], state: "answered", answeredEntryId: "entry-9" });
    announce(gateway, "answered");
    await waitFor(() => expect(mountEl()).toHaveAttribute("data-state", "answered"));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull());
    expect(document.activeElement).toBe(heading);
  });

  it("brings focus held by a field the answer reads back to the answered tag", async () => {
    const gateway = new FakeGateway();
    gateway.card = record({ title: "Who is it?", spec: FORM, data: { name: "Ada" }, finalActions: ["submit"] });
    mount(gateway);
    const field = await screen.findByRole("textbox", { name: "Your name" }, { timeout: 15_000 });
    field.focus();
    // Answered in another tab: the form reads its answer back, and the field that held focus is gone.
    gateway.card = record({ title: "Who is it?", spec: FORM, data: { name: "Ada" }, finalActions: ["submit"], state: "answered", answeredEntryId: "entry-9" });
    announce(gateway, "answered");
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Your name" })).toBeNull());
    const tag = document.querySelector<HTMLElement>('[data-view="AnsweredTag"]');
    expect(tag).toHaveAttribute("tabindex", "-1");
    expect(document.activeElement).toBe(tag);
  });

  it("leaves focus where it is when the person is elsewhere as the card locks", async () => {
    const gateway = new FakeGateway();
    gateway.card = record({ title: "Tidy up", spec: ASK, data: {}, finalActions: ["confirm", "dismiss"] });
    const { container } = mount(gateway);
    const elsewhere = document.createElement("textarea");
    container.appendChild(elsewhere);
    const confirm = await confirmButton();
    elsewhere.focus();
    await act(async () => {
      confirm.click();
    });
    await waitFor(() => expect(gateway.calls("agent")).toHaveLength(1));
    expect(document.activeElement).toBe(elsewhere);
  });

  it("says the answer through the card's footer region, there and empty before it, and the tag is no region of its own", async () => {
    const gateway = new FakeGateway();
    mount(gateway);
    await confirmButton();
    const region = footer();
    expect(region).toHaveAttribute("role", "status");
    expect(region).toBeEmptyDOMElement();
    gateway.card = record({ state: "answered", answeredEntryId: "entry-9" });
    announce(gateway, "answered");
    // The same node, its words changed after it was drawn: the change is what a screen reader announces.
    await waitFor(() => expect(region).toHaveTextContent("Delete the draft?: answered"));
    expect(footer()).toBe(region);
    const tag = document.querySelector('[data-view="AnsweredTag"]');
    expect(tag).toHaveTextContent("Answered");
    expect(tag).not.toHaveAttribute("role");
    expect(tag?.querySelector('[role="status"]')).toBeNull();
  });

  it("reads the answer as its button's doneLabel: the tag, the pressed button and the spoken line say it, not Answered and Done", async () => {
    // Operator, 2026-11-07: an email sent is not "Answered". The answering action's button names the word.
    const named: CardSpec = { components: SPEC.components.map((component) => (component.id === "confirm" ? { ...component, doneLabel: "Deleted" } : component)) };
    const gateway = new FakeGateway();
    gateway.card = record({ spec: named });
    mount(gateway);
    await confirmButton();
    const region = footer();
    gateway.card = record({ spec: named, state: "answered", answeredEntryId: "entry-9" });
    act(() => {
      aui.set({ messages: [answerRow()] });
    });
    announce(gateway, "answered");
    await waitFor(() => expect(region).toHaveTextContent("Delete the draft?: Deleted"));
    expect(document.querySelector('[data-view="AnsweredTag"]')).toHaveTextContent(/^Deleted/);
    expect(screen.queryByText("Answered")).toBeNull();
    expect(screen.getByRole("button", { name: "Deleted" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
  });

  it("keeps the tag's own room in the head of an answered card with no title, the word and all, and draws one tag", async () => {
    // Operator, 2026-11-07: the summary of an answered email card (title hidden) ran into "✓ Changes asked ×".
    const compose: CardSpec = {
      components: [
        { id: "root", component: "Column", children: ["name", "actions"], hideTitle: true },
        { id: "name", component: "TextField", label: "Your name", value: { path: "/name" } },
        { id: "actions", component: "Row", children: ["confirm"] },
        { id: "confirm", component: "Button", label: "Ask for changes", doneLabel: "Changes asked", action: { event: { name: "confirm" } } },
      ],
    };
    const gateway = new FakeGateway();
    gateway.card = record({ spec: compose, summary: "No changes received yet. Edit the fields, or tell me what you want changed.", state: "answered", answeredEntryId: "entry-9" });
    act(() => {
      aui.set({ messages: [answerRow()] });
    });
    mount(gateway);
    const head = await waitFor(() => {
      const found = document.querySelector('[data-ui-cards="head"]');
      expect(found).not.toBeNull();
      return found as HTMLElement;
    });
    expect(head.querySelector(".uc-head-title")).toBeNull();
    const room = head.firstElementChild as HTMLElement;
    expect(room).toHaveClass("uc-head-room");
    expect(room.querySelector("[data-word]")).toHaveAttribute("data-word", "Changes asked");
    expect(within(head).queryByText("Changes asked")).toBeNull();
    expect(document.querySelectorAll('[data-view="AnsweredTag"]')).toHaveLength(1);
    expect(document.querySelector('[data-view="AnsweredTag"]')).toHaveTextContent("Changes asked");
  });

  it("says a dismiss as closed, and says nothing for a card drawn answered from the history", async () => {
    const gateway = new FakeGateway();
    mount(gateway);
    await confirmButton();
    gateway.card = record({ state: "closed" });
    announce(gateway, "closed");
    await waitFor(() => expect(footer()).toHaveTextContent("Delete the draft?: closed"));
    cleanup();
    resetCardRecordsForTest();
    const later = new FakeGateway();
    later.card = record({ state: "answered", answeredEntryId: "entry-9" });
    mount(later);
    expect(await screen.findByText("Answered")).toBeInTheDocument();
    expect(footer()).toBeEmptyDOMElement();
  });
});

describe("a card's files, opened beside the chat", () => {
  const FILES_SPEC: CardSpec = {
    components: [
      { id: "root", component: "Column", children: ["files", "send"] },
      {
        id: "files",
        component: "ChoicePicker",
        label: "Attachments",
        displayStyle: "files",
        variant: "multipleSelection",
        options: { path: "/offered" },
        value: { path: "/kept" },
      },
      { id: "send", component: "Button", label: "Send", action: { event: { name: "send" } } },
    ],
  };
  const filesCard = (extra: Partial<CardRecord> = {}) =>
    record({ title: "Email to Sam", spec: FILES_SPEC, data: { offered: [{ value: "outbox/q3.pdf", label: "q3.pdf", description: "240 KB" }], kept: ["outbox/q3.pdf"] }, finalActions: ["send"], ...extra });

  it("opens a chip's file through the thread's opener, in the workspace the record names, as a file tab", async () => {
    const gateway = new FakeGateway();
    gateway.card = filesCard({ filesWorkspaceId: "ws-project" });
    const onWorkspaceOpen = vi.fn();
    render(<MessageCallbacksContext.Provider value={{ onWorkspaceOpen }}>{tree(gateway, JSON.stringify({ uiId: UI_ID, status: "waiting" }), OLD)}</MessageCallbacksContext.Provider>);
    fireEvent.click(await screen.findByRole("button", { name: "q3.pdf, 240 KB" }));
    expect(onWorkspaceOpen).toHaveBeenCalledWith({ workspaceId: "ws-project", path: "outbox/q3.pdf", preview: "standard" });
  });

  it("draws a chip's name with no press when the record names no workspace", async () => {
    const gateway = new FakeGateway();
    gateway.card = filesCard();
    render(<MessageCallbacksContext.Provider value={{ onWorkspaceOpen: vi.fn() }}>{tree(gateway, JSON.stringify({ uiId: UI_ID, status: "waiting" }), OLD)}</MessageCallbacksContext.Provider>);
    expect(await screen.findByRole("button", { name: "Remove q3.pdf" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "q3.pdf, 240 KB" })).toBeNull();
  });
});

describe("what the person types, saved for the agent (card-edits-reach-the-agent)", () => {
  /** A gateway that offers the save, and answers it as the runtime does. */
  function offering(answer: unknown = { ok: true }): FakeGateway {
    const gateway = new FakeGateway();
    gateway.features = { methods: [...(gateway.features?.methods ?? []), "ui.cards.saveValues"], events: [] };
    const read = gateway.request.getMockImplementation()!;
    gateway.request.mockImplementation(async (method, params) => (method === "ui.cards.saveValues" ? { ok: true, payload: answer } : read(method, params)));
    return gateway;
  }

  it("saves the chat's own open card's fields, bound to its round and revision", async () => {
    const gateway = offering();
    mount(gateway);
    fireEvent.change(await screen.findByRole("textbox", { name: "Your name" }), { target: { value: "Grace" } });
    await waitFor(() => expect(gateway.calls("ui.cards.saveValues")).toHaveLength(1), { timeout: 5000 });
    expect(gateway.calls("ui.cards.saveValues")[0]).toEqual({ sessionKey: SESSION_KEY, uiId: UI_ID, round: 1, revision: 1, values: { name: "Grace" } });
    expect(document.querySelector('[data-ui-cards="sync"]')).toBeEmptyDOMElement();
  });

  it("says so quietly when the save is refused for a reason the page cannot fix by waiting", async () => {
    const gateway = offering({ ok: false, code: "invalid_values", message: "no" });
    mount(gateway);
    fireEvent.change(await screen.findByRole("textbox", { name: "Your name" }), { target: { value: "Grace" } });
    await waitFor(() => expect(document.querySelector('[data-ui-cards="sync"]')).toHaveTextContent("Your changes are not saved yet"), { timeout: 5000 });
    expect(screen.getByRole("textbox", { name: "Your name" })).toHaveValue("Grace");
  });

  it("saves nothing where the runtime does not offer the save", async () => {
    const older = new FakeGateway();
    mount(older);
    fireEvent.change(await screen.findByRole("textbox", { name: "Your name" }), { target: { value: "Grace" } });
    await new Promise((settle) => setTimeout(settle, 2500));
    expect(older.calls("ui.cards.saveValues")).toEqual([]);
    expect(document.querySelector('[data-ui-cards="sync"]')).toBeNull();
  }, 10_000);

  it("saves nothing for another chat's card, which is read only here", async () => {
    const elsewhere = offering();
    elsewhere.card = record({ sessionKey: "agent:wanda:aa:another-chat" });
    mount(elsewhere);
    expect(await screen.findByRole("textbox", { name: "Your name" })).toBeDisabled();
    await new Promise((settle) => setTimeout(settle, 2500));
    expect(elsewhere.calls("ui.cards.saveValues")).toEqual([]);
    expect(document.querySelector('[data-ui-cards="sync"]')).toBeNull();
  }, 10_000);
});
