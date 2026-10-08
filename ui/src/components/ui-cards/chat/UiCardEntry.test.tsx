/** @vitest-environment jsdom */
// The chat mount end to end against a fake gateway and the real `useChatSync`:
// the record is read once by the `uiId` in the tool result and shared by the
// page, answered state comes from the record and follows the transcript (a
// row about the card makes the mount read it again; a streaming reply, a new
// entry or a parent re-render changes nothing), a press sends the S5 envelope
// through the real `sendMessage` to `gateway.request("agent", ...)` beside the
// runtime's own readable lines, a refused press shows the door's sentence and
// reopens the inputs, only the owning chat may answer, the reopen cross and a
// dismiss travel the same path, and a card new to the person moves in while
// one from history, or any card under reduced motion, sits still.
import fs from "node:fs";
import path from "node:path";
import { useSyncExternalStore, type ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayContext } from "@/gateway/store";
import { useChatSync } from "@/hooks/useChatSync";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord, CardSpec } from "../host/cardRecord";
import { CHAT_LOADED_AT, resetDrawnForTest } from "./arrival";
import { readCardRecord, resetCardRecordsForTest } from "./cardRecords";
import { UI_RESPONSE_MARKER } from "./transcript";
import { UiCardEntry, readUiId } from "./UiCardEntry";

const mocks = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: mocks.toastError } }));

/** What the mount reads from the chat: the composer context, published by the harness below. */
const composer = vi.hoisted(() => ({
  current: null as { sessionKey: string; sendMessage: (...args: unknown[]) => Promise<void> } | null,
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
  onStatus() {
    return () => {};
  }
  calls(method: string): Record<string, unknown>[] {
    return this.request.mock.calls.filter(([name]) => name === method).map(([, params]) => params as Record<string, unknown>);
  }
}

/** Runs the real hook for the chat and publishes its composer to the mount, the way AgentRuntimeProvider does. */
function Harness({ children }: { children: ReactNode }) {
  const sync = useChatSync(SESSION_KEY, { agentId: "wanda" });
  composer.current = { sessionKey: SESSION_KEY, sendMessage: sync.sendMessage as never };
  return sync.isLoadingHistory ? null : <>{children}</>;
}

const FIXTURES = path.resolve(__dirname, "../../../../../runtime/src/ui-cards/templates/fixtures");
type Fixture = { spec: CardSpec; data: Record<string, unknown>; finalActions: string[]; title?: string };
const fixture = (file: string): Fixture => (JSON.parse(fs.readFileSync(path.join(FIXTURES, file), "utf8")) as { expected: Fixture }).expected;

const OLD = new Date(CHAT_LOADED_AT - 60_000);
const NEW = new Date(CHAT_LOADED_AT + 60_000);

function tree(gateway: FakeGateway, result: unknown, createdAt: Date, args: Record<string, unknown> = { template: "confirm" }) {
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

const PREVIEW = "Delete the draft?: confirm\nname: Ada";

const confirmButton = () => screen.findByRole("button", { name: "Confirm" });
const answerRow = (uiId = UI_ID) => ({ role: "user", content: `Confirmed.\n\n${UI_RESPONSE_MARKER}${uiId} {"action":"confirm"} -->` });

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
      uiResponse: { uiId: UI_ID, round: 1, revision: 1, action: "confirm", values: { name: "Ada" }, idempotencyKey: expect.any(String) },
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

  it("carries the selection made through the real ChoiceCards view in the envelope's values, keyed as the acceptor keys them", async () => {
    // The merged choice-cards template: ChoiceCards with value bound to /selection and the footer action choose.
    const cards = fixture("choice-cards.maximal.json");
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

  it("answers the option-list template's one choice with a string, the shape it is seeded with", async () => {
    // The template seeds a single choice as "" (user-prompt does the same), and ChoicePicker answers in that shape.
    const list = fixture("option-list.minimal.json");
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
    // Composed from the user-prompt fixtures: the choice fixture's ChoicePicker and the text fixture's TextField under one FormFlow.
    const choice = fixture("user-prompt.choice.json");
    const text = fixture("user-prompt.text.json");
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
    // One choice answers with a string, the type the user-prompt template seeds (`answers.account: ""`), so the acceptor's seeded-type check takes it.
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

  it("locks the card when the transcript carries its answer: the row makes the mount re-read the record", async () => {
    const gateway = new FakeGateway();
    mount(gateway);
    expect(await confirmButton()).toBeEnabled();
    expect(gateway.calls("ui.cards.get")).toHaveLength(1);

    // Another tab answered: the runtime's row arrives on the thread, the record is answered.
    gateway.card = record({ state: "answered", answeredEntryId: "entry-9" });
    act(() => {
      aui.set({ messages: [answerRow()] });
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
    rerender(tree(gateway, JSON.stringify({ uiId: UI_ID, status: "waiting" }), OLD, { template: "confirm", again: true }));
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
          <UiCardEntry args={{ template: "confirm" }} toolCallId="call-2" result={JSON.stringify({ uiId: "ui_bcdefghijklmnopqrstu", status: "waiting" })} isRunning={false} createdAt={NEW} />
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

  it("holds the card's place while the call runs, draws nothing for a refused call or a card the runtime no longer knows, and a note when the read fails", async () => {
    const gateway = new FakeGateway();
    const { unmount } = render(
      <GatewayContext.Provider value={gateway as never}>
        <Harness>
          <UiCardEntry args={{}} result={undefined} isRunning />
        </Harness>
      </GatewayContext.Provider>,
    );
    await waitFor(() => expect(document.querySelector('[data-ui-cards="mount"] [data-ui-cards="skeleton"]')).not.toBeNull());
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
