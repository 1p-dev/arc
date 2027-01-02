/** @vitest-environment jsdom */
/**
 * The window of one card or to-do list: the real page, menu, list and card over stand-ins for the chat's runtime, the
 * gateway and what the browser's pages share.
 */
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const CHAT = "agent:main:aa:market";
const UI_ID = "ui_marketmarketmarket01";
const mocks = vi.hoisted(() => ({
  runtimeProps: [] as Array<Record<string, unknown>>,
  history: { loading: false, sessionNotFound: false },
  readOnly: false,
  answers: {} as Record<string, unknown>,
  open: vi.fn(),
  toastError: vi.fn(),
  sendMessage: vi.fn(async (..._sent: unknown[]): Promise<void> => undefined),
}));
const gateway = vi.hoisted(() => ({
  httpBaseUrl: "https://gateway.test",
  token: "gateway-token", // secret-scan-ok: a test value
  request: async (method: string) => mocks.answers[method] ?? { ok: true, payload: {} },
  on: () => () => {},
  onStatus: () => () => {},
}));
vi.mock("sonner", () => ({ toast: { error: mocks.toastError } }));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => gateway }));
vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  AgentRuntimeProvider: ({ children, ...props }: { children: ReactNode }) => {
    mocks.runtimeProps.push(props);
    return children;
  },
  useChatHistoryState: () => mocks.history,
  useChatComposer: () => ({ sessionKey: "agent:main:aa:market", sendMessage: mocks.sendMessage, chatIsOpen: () => true }),
}));
vi.mock("@/hooks/useReadOnlyTranscript", () => ({ useReadOnlyTranscript: () => ({ readOnly: mocks.readOnly }) }));
vi.mock("@/contexts/ChatModelContext", () => ({ ChatModelProvider: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/components/panels/usePanels", () => ({ usePanels: () => ({ open: mocks.open }) }));
vi.mock("@assistant-ui/store", () => ({
  useAuiState: (selector: (state: unknown) => unknown) => selector({ thread: { messages: [], isRunning: false } }),
}));

import { closeBrowser, openBrowser } from "@/components/chat-items/browser-windows.test-helpers";
import { holdItemWindow, onItemWindowMessage, sendItemWindowMessage } from "@/components/chat-items/item-windows";
import { GatewayRequestError } from "@/gateway/requestError";
import { resetCardRecordsForTest } from "@/components/ui-cards/chat/cardRecords";
import { reportPressOutcome } from "@/components/ui-cards/chat/pressOutcomes";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "@/components/ui-cards/host/canon";
// The chunk the mount loads with a dynamic import, loaded with the file's imports (as UiCardEntry.test.tsx does).
import "@/components/ui-cards/host/cards-chunk";
import ItemWindowPage from "./ItemWindowPage";

const LIST = `/items/window/todo?chat=${CHAT}&from=c2`;
const CARD = `/items/window/card/${UI_ID}?chat=${CHAT}`;
const GONE = "This is no longer here";

const cardOf = (extra: Record<string, unknown> = {}) => ({
  version: A2UI_VERSION,
  catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
  uiId: UI_ID,
  sessionKey: CHAT,
  projectId: null,
  title: "Price signs",
  spec: { components: [{ id: "root", component: "Text", text: "Ten signs, one for each cake." }] },
  data: {},
  finalActions: [],
  wait: false,
  round: 1,
  revision: 1,
  state: "open",
  allowedSenders: null,
  chatPending: false,
  ownerAgentId: "main",
  notes: null,
  createdAt: "t0",
  updatedAt: "t0",
  answeredEntryId: null,
  ...extra,
});

const openAt = (href: string) =>
  render(
    <MemoryRouter initialEntries={[href]}>
      <Routes>
        <Route path="/items/window/card/:uiId" element={<ItemWindowPage />} />
        <Route path="/items/window/todo" element={<ItemWindowPage />} />
      </Routes>
    </MemoryRouter>,
  );
const move = async (to: string) => {
  const menu = await screen.findByRole("button", { name: /^Show .+ somewhere else$/ });
  menu.focus();
  fireEvent.keyDown(menu, { key: "Enter" });
  fireEvent.click(await screen.findByRole("menuitemradio", { name: to }));
};
const closed = vi.fn();

beforeEach(() => {
  openBrowser();
  resetCardRecordsForTest();
  vi.stubGlobal("close", closed);
  closed.mockClear();
  document.title = "Arc";
  mocks.runtimeProps.length = 0;
  mocks.history = { loading: false, sessionNotFound: false };
  mocks.readOnly = false;
  mocks.answers = {
    "todo.get": { ok: true, payload: { status: "ok", revision: 2, items: [{ id: "a", text: "Book the pitch", status: "completed" }, { id: "b", text: "Order the flour", status: "pending" }] } },
    "ui.cards.get": { ok: true, payload: { card: cardOf() } },
  };
  mocks.open.mockReset();
  mocks.toastError.mockClear();
  mocks.sendMessage.mockReset();
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  closeBrowser();
});

describe("the window of one item", () => {
  it("shows the list alone under its own title, on its chat's runtime, as a page that does not read the chat", async () => {
    openAt(LIST);
    expect(await screen.findByText("1/2 done")).toBeInTheDocument();
    expect(document.title).toBe("To-do");
    expect(mocks.runtimeProps.at(-1)).toMatchObject({ agentName: "main", sessionKey: CHAT, presenceSurface: null, itemWindow: true });
  });

  it("shows a card under its title", async () => {
    openAt(CARD);
    expect(await screen.findByText("Ten signs, one for each cake.")).toBeInTheDocument();
    expect(document.title).toBe("Price signs");
  });

  it("shows nothing of another chat's card", async () => {
    mocks.answers["ui.cards.get"] = { ok: true, payload: { card: cardOf({ sessionKey: "agent:main:aa:other", title: "Payroll" }) } };
    openAt(CARD);
    expect(await screen.findByText(GONE)).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/Payroll|Ten signs/);
    expect(document.title).not.toContain("Payroll");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it("says that a hidden or deleted list, a deleted card, a chat that is gone and an address that names nothing are not here", async () => {
    mocks.answers["todo.get"] = { ok: false, payload: { error: "todo_list_not_found", message: "This conversation has no such list." } };
    openAt(`/items/window/todo?chat=${CHAT}&list=Checks`);
    expect(await screen.findByText(GONE)).toBeInTheDocument();
    expect(document.title).not.toContain("Checks");
    cleanup();
    mocks.answers["ui.cards.get"] = { ok: true, payload: { card: null } };
    openAt(CARD);
    expect(await screen.findByText(GONE)).toBeInTheDocument();
    cleanup();
    openAt("/items/window/todo");
    expect(screen.getByText(GONE)).toBeInTheDocument();
    cleanup();
    mocks.history.sessionNotFound = true;
    openAt(LIST);
    expect(await screen.findByText(GONE)).toBeInTheDocument();
  });

  it("lets go of what it may not show: the chat it names is told nothing of it, and does not say that it is here", async () => {
    const messages: Array<{ type: string }> = [];
    const off = onItemWindowMessage(CHAT, (message) => messages.push(message));
    const held = async () => (await navigator.locks.query()).held;
    // A card of another chat, with something typed into it in this tab.
    sessionStorage.setItem(`uc-draft:${UI_ID}:1`, JSON.stringify({ values: { "/stall": "The corner" }, steps: {} }));
    mocks.answers["ui.cards.get"] = { ok: true, payload: { card: cardOf({ sessionKey: "agent:main:aa:other" }) } };
    openAt(CARD);
    expect(await screen.findByText(GONE)).toBeInTheDocument();
    await waitFor(async () => expect(await held()).toEqual([]));
    sendItemWindowMessage({ type: "ask", chat: CHAT, key: `card:${UI_ID}` });
    await act(async () => {});
    expect(messages.map(({ type }) => type)).toContain("come-back");
    expect(JSON.stringify(messages)).not.toContain("The corner");
    cleanup();

    mocks.answers["todo.get"] = { ok: false, payload: { error: "todo_list_not_found", message: "This conversation has no such list." } };
    openAt(`/items/window/todo?chat=${CHAT}&list=Checks&from=c2`);
    expect(await screen.findByText(GONE)).toBeInTheDocument();
    await waitFor(async () => expect(await held()).toEqual([]));
    off();
  });

  it("is only read where its chat is", async () => {
    mocks.readOnly = true;
    openAt(LIST);
    await screen.findByText("1/2 done");
    expect(mocks.runtimeProps.at(-1)).toMatchObject({ readOnly: true });
  });

  it("says that another window has the item, and shows nothing else", async () => {
    const until = new AbortController();
    void holdItemWindow({ chat: CHAT, key: "todo:" }, until.signal);
    openAt(LIST);
    expect(await screen.findByText("This is already open in another window", undefined, { timeout: 3000 })).toBeInTheDocument();
    expect(mocks.runtimeProps).toEqual([]);
    until.abort();
  });
});

describe("the way out of the window", () => {
  it("closes it for the chat, from its menu or from the chat's line", async () => {
    openAt(LIST);
    await screen.findByText("1/2 done");
    await move("In the chat");
    await waitFor(() => expect(closed).toHaveBeenCalled());
    cleanup();
    closed.mockClear();

    openAt(LIST);
    await screen.findByText("1/2 done");
    act(() => sendItemWindowMessage({ type: "come-back", chat: CHAT, key: "card:ui_other" }));
    await act(async () => {});
    expect(closed).not.toHaveBeenCalled();
    act(() => sendItemWindowMessage({ type: "come-back", chat: CHAT, key: "todo:" }));
    await waitFor(() => expect(closed).toHaveBeenCalled());
  });

  it("closes it for a tab only once the runtime has opened the tab", async () => {
    mocks.open.mockResolvedValueOnce({ ok: false, code: "too_many_tabs" });
    openAt(LIST);
    await screen.findByText("1/2 done");
    await move("Beside the chat");
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("This chat has 12 tabs open. Close one first."));
    expect(closed).not.toHaveBeenCalled();
    expect(screen.getByText("1/2 done")).toBeInTheDocument();

    mocks.open.mockResolvedValueOnce({ ok: true });
    await move("Beside the chat");
    await waitFor(() => expect(closed).toHaveBeenCalled());
    expect(mocks.open).toHaveBeenLastCalledWith({ kind: "todo", title: "To-do", source: { from: "c2" } });
  });
});

describe("answering a card in its window", () => {
  const ASKS = {
    components: [
      { id: "root", component: "Column", children: ["stall", "send"] },
      { id: "stall", component: "TextField", label: "Stall name", value: { path: "/stall" } },
      { id: "send", component: "Button", label: "Send", action: { event: { name: "send" } } },
    ],
  };
  const SECRET = "typed-and-not-sent-5d1c"; // secret-scan-ok: a test value, not a credential
  const TICKET_ID = "vt_abcdefghijklmnopqrst"; // secret-scan-ok: a fixture ticket, never minted
  /** Whether the browser would ask before it closes the window. */
  const asksFirst = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
  const show = (extra: Record<string, unknown> = {}) => {
    mocks.answers["ui.cards.get"] = { ok: true, payload: { card: cardOf({ spec: ASKS, finalActions: ["send"], wait: true, ...extra }) } };
    openAt(CARD);
    return screen.findByRole("textbox", { name: "Stall name" });
  };

  it("sends it as the chat does, and stays until it has gone: the browser asks, the menu is off and a call back waits", async () => {
    let sent: () => void = () => undefined;
    mocks.sendMessage.mockImplementation(() => new Promise<void>((resolve) => (sent = resolve)));
    fireEvent.change(await show(), { target: { value: "The corner" } });
    expect(asksFirst()).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledTimes(1));
    expect(mocks.sendMessage.mock.calls[0][4]).toMatchObject({ uiResponse: { uiId: UI_ID, action: "send", values: { stall: "The corner" } } });
    expect(asksFirst()).toBe(true);
    expect(screen.getByRole("button", { name: /somewhere else$/ })).toBeDisabled();

    act(() => sendItemWindowMessage({ type: "come-back", chat: CHAT, key: `card:${UI_ID}` }));
    await act(async () => {});
    expect(closed).not.toHaveBeenCalled();
    await act(async () => sent());
    await waitFor(() => expect(closed).toHaveBeenCalled());
    expect(asksFirst()).toBe(false);
  });

  it("has the chat say why, when the answer fails after the card was called back", async () => {
    let failed: (error: Error) => void = () => undefined;
    mocks.sendMessage.mockImplementation(() => new Promise<void>((_resolve, reject) => (failed = reject)));
    const messages: unknown[] = [];
    const off = onItemWindowMessage(CHAT, (message) => messages.push(message));
    fireEvent.change(await show(), { target: { value: "The corner" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledTimes(1));
    act(() => sendItemWindowMessage({ type: "come-back", chat: CHAT, key: `card:${UI_ID}` }));
    await act(async () => {});
    await act(async () => failed(new GatewayRequestError("Not connected", "not_connected")));
    await waitFor(() => expect(closed).toHaveBeenCalled());
    await waitFor(() =>
      expect(messages).toContainEqual({ type: "refused", chat: CHAT, key: `card:${UI_ID}`, words: "Price signs: Not connected, so your answer was not sent. Try again in a moment." }),
    );
    off();
  });

  it("stays, and says why on the card alone, when the answer fails and nobody called it back", async () => {
    mocks.sendMessage.mockRejectedValueOnce(new GatewayRequestError("Not connected", "not_connected"));
    const messages: Array<{ type: string }> = [];
    const off = onItemWindowMessage(CHAT, (message) => messages.push(message));
    fireEvent.change(await show(), { target: { value: "The corner" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByText("Not connected, so your answer was not sent. Try again in a moment.")).toBeInTheDocument();
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Stall name" }).value).toBe("The corner");
    expect(asksFirst()).toBe(false);
    expect(closed).not.toHaveBeenCalled();
    expect(messages.map(({ type }) => type)).not.toContain("refused");
    off();
  });

  it("starts with what was typed in the chat, whose page it is a copy of, and tells the chat of each change", async () => {
    sessionStorage.setItem(`uc-draft:${UI_ID}:1`, JSON.stringify({ values: { "/stall": "The corner" }, steps: {} }));
    const messages: unknown[] = [];
    const off = onItemWindowMessage(CHAT, (message) => messages.push(message));
    const field = (await show()) as HTMLInputElement;
    expect(field.value).toBe("The corner");
    fireEvent.change(field, { target: { value: "The corner shop" } });
    await waitFor(() => expect(JSON.stringify(messages)).toContain("The corner shop"));
    off();
  });

  it("never puts a secret, nor where it goes, in the address, in storage or on the way to the chat", async () => {
    const messages: unknown[] = [];
    const off = onItemWindowMessage(CHAT, (message) => messages.push(message));
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ staged: { ticketId: TICKET_ID, name: "reader_key", expiresAt: Date.now() + 60_000 } }) })));
    const field = await show({
      spec: {
        components: [
          { id: "root", component: "FormFlow", action: { event: { name: "send" } }, children: ["body"], title: "Card reader", submitLabel: "Connect" },
          { id: "body", component: "Column", children: ["stall", "secret"] },
          { id: "stall", component: "TextField", label: "Stall name", variant: "shortText", value: { path: "/stall" } },
          { id: "secret", component: "VaultField", label: "Reader key", kind: "api-key", value: { path: "/__vault/reader_key" } },
        ],
      },
      vaultTickets: [{ name: "reader_key", path: "/__vault/reader_key", ticketId: TICKET_ID, ticket: `card:${TICKET_ID}.x`, expiresAt: Date.now() + 60_000 }],
    });
    fireEvent.change(field, { target: { value: "The corner" } });
    const secret = document.querySelector<HTMLInputElement>('input[type="password"]')!;
    secret.value = SECRET;
    fireEvent.input(secret);
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    // It does go, by the vault's own route, and its ticket with the answer.
    await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledTimes(1));
    expect(mocks.sendMessage.mock.calls[0][4]).toMatchObject({ uiResponse: { values: { "__vault/reader_key": TICKET_ID } } });
    await act(async () => {});
    const left = JSON.stringify([messages, { ...sessionStorage }, { ...localStorage }, CARD, document.title]);
    expect(left).toContain("The corner");
    for (const never of [SECRET, "__vault", "reader_key", TICKET_ID]) expect(left).not.toContain(never);
    off();
  });

  it("tells the chat which secret field to ask for again when a secret answer is refused after Bring back, without keeping the secret", async () => {
    let settleSend: () => void = () => undefined;
    mocks.sendMessage.mockImplementation(() => new Promise<void>((resolve) => (settleSend = resolve)));
    const messages: unknown[] = [];
    const off = onItemWindowMessage(CHAT, (message) => messages.push(message));
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ staged: { ticketId: TICKET_ID, name: "reader_key", expiresAt: Date.now() + 60_000 } }) })));
    const field = await show({
      spec: {
        components: [
          { id: "root", component: "FormFlow", action: { event: { name: "send" } }, children: ["body"], title: "Card reader", submitLabel: "Connect" },
          { id: "body", component: "Column", children: ["stall", "secret"] },
          { id: "stall", component: "TextField", label: "Stall name", variant: "shortText", value: { path: "/stall" } },
          { id: "secret", component: "VaultField", label: "Reader key", kind: "api-key", value: { path: "/__vault/reader_key" } },
        ],
      },
      vaultTickets: [{ name: "reader_key", path: "/__vault/reader_key", ticketId: TICKET_ID, ticket: `card:${TICKET_ID}.x`, expiresAt: Date.now() + 60_000 }],
    });
    fireEvent.change(field, { target: { value: "The corner" } });
    const secret = document.querySelector<HTMLInputElement>('input[type="password"]')!;
    secret.value = SECRET;
    fireEvent.input(secret);
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledTimes(1));
    const idempotencyKey = (mocks.sendMessage.mock.calls[0][4] as { uiResponse: { idempotencyKey: string } }).uiResponse.idempotencyKey;

    act(() => sendItemWindowMessage({ type: "come-back", chat: CHAT, key: `card:${UI_ID}` }));
    await act(async () => {});
    expect(closed).not.toHaveBeenCalled();

    const reason = "This chat can't take an answer with a secret right now, so it wasn't sent and your secret wasn't stored.";
    await act(async () => {
      reportPressOutcome(idempotencyKey, { ok: false, reason });
      settleSend();
    });
    await waitFor(() => expect(closed).toHaveBeenCalled());
    await waitFor(() =>
      expect(messages).toContainEqual({
        type: "refused",
        chat: CHAT,
        key: `card:${UI_ID}`,
        words: `Price signs: ${reason}`,
        vaultAgain: { round: 1, revision: 1, names: ["reader_key"] },
      }),
    );
    const left = JSON.stringify([messages, { ...sessionStorage }, { ...localStorage }, CARD, document.title]);
    for (const never of [SECRET, TICKET_ID]) expect(left).not.toContain(never);
    off();
  });

  it("passes only a refused secret's field name to the chat when an answer in the window is refused", async () => {
    const messages: unknown[] = [];
    const off = onItemWindowMessage(CHAT, (message) => messages.push(message));
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ staged: { ticketId: TICKET_ID, name: "reader_key", expiresAt: Date.now() + 60_000 } }) })));
    const field = await show({
      spec: {
        components: [
          { id: "root", component: "FormFlow", action: { event: { name: "send" } }, children: ["body"], title: "Card reader", submitLabel: "Connect" },
          { id: "body", component: "Column", children: ["stall", "secret"] },
          { id: "stall", component: "TextField", label: "Stall name", variant: "shortText", value: { path: "/stall" } },
          { id: "secret", component: "VaultField", label: "Reader key", kind: "api-key", value: { path: "/__vault/reader_key" } },
        ],
      },
      vaultTickets: [{ name: "reader_key", path: "/__vault/reader_key", ticketId: TICKET_ID, ticket: `card:${TICKET_ID}.x`, expiresAt: Date.now() + 60_000 }],
    });
    fireEvent.change(field, { target: { value: "The corner" } });
    const secret = document.querySelector<HTMLInputElement>('input[type="password"]')!;
    secret.value = SECRET;
    fireEvent.input(secret);
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledTimes(1));
    const idempotencyKey = (mocks.sendMessage.mock.calls[0][4] as { uiResponse: { idempotencyKey: string } }).uiResponse.idempotencyKey;

    act(() => reportPressOutcome(idempotencyKey, { ok: false, reason: "Try again." }));
    expect(await screen.findByText("Try again.")).toBeInTheDocument();
    await waitFor(() => expect(JSON.stringify(messages)).toContain(`uc-vault-again:${UI_ID}:1`));
    const left = JSON.stringify([messages, { ...sessionStorage }, { ...localStorage }, CARD, document.title]);
    expect(left).toContain("reader_key");
    for (const never of [SECRET, TICKET_ID]) expect(left).not.toContain(never);
    off();
  });

  it("does not store or ship a stale vaultAgain entry when a secret press is refused because the card moved on", async () => {
    let settleSend: () => void = () => undefined;
    mocks.sendMessage.mockImplementation(() => new Promise<void>((resolve) => (settleSend = resolve)));
    const messages: unknown[] = [];
    const off = onItemWindowMessage(CHAT, (message) => messages.push(message));
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ staged: { ticketId: TICKET_ID, name: "reader_key", expiresAt: Date.now() + 60_000 } }) })));
    const field = await show({
      spec: {
        components: [
          { id: "root", component: "FormFlow", action: { event: { name: "send" } }, children: ["body"], title: "Card reader", submitLabel: "Connect" },
          { id: "body", component: "Column", children: ["stall", "secret"] },
          { id: "stall", component: "TextField", label: "Stall name", variant: "shortText", value: { path: "/stall" } },
          { id: "secret", component: "VaultField", label: "Reader key", kind: "api-key", value: { path: "/__vault/reader_key" } },
        ],
      },
      vaultTickets: [{ name: "reader_key", path: "/__vault/reader_key", ticketId: TICKET_ID, ticket: `card:${TICKET_ID}.x`, expiresAt: Date.now() + 60_000 }],
    });
    fireEvent.change(field, { target: { value: "The corner" } });
    const secret = document.querySelector<HTMLInputElement>('input[type="password"]')!;
    secret.value = SECRET;
    fireEvent.input(secret);
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledTimes(1));
    const idempotencyKey = (mocks.sendMessage.mock.calls[0][4] as { uiResponse: { idempotencyKey: string } }).uiResponse.idempotencyKey;

    act(() => sendItemWindowMessage({ type: "come-back", chat: CHAT, key: `card:${UI_ID}` }));
    await act(async () => {});

    await act(async () => {
      reportPressOutcome(idempotencyKey, { ok: false, reason: "Card changed.", code: "stale_revision" });
      settleSend();
    });
    await waitFor(() => expect(closed).toHaveBeenCalled());
    await waitFor(() =>
      expect(messages).toContainEqual({
        type: "refused",
        chat: CHAT,
        key: `card:${UI_ID}`,
        words: "Price signs: Card changed.",
      }),
    );
    expect(JSON.stringify({ ...sessionStorage })).not.toContain("uc-vault-again:");
    off();
  });
});
