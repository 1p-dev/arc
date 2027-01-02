/** @vitest-environment jsdom */
/**
 * A card moved from the chat to a tab and back, with what was typed into it: the real card mount, surface, menu, line and
 * tab body over the chat's tabs as the runtime would answer them. Only the gateway, the chat's composer and the message
 * store are stand-ins.
 */
import fs from "node:fs";
import path from "node:path";
import { useMemo, useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const KEY = "agent:main:aa:market";
const UI_ID = "ui_marketmarketmarket01";
const makeGateway = (changed: Set<(payload: unknown) => void>) => ({
  httpBaseUrl: "https://gateway.test",
  token: "gateway-token", // secret-scan-ok: a test value
  request: async (method: string) => (method === "ui.cards.get" ? { ok: true, payload: { card: mocks.card } } : { ok: true, payload: {} }),
  on: (event: string, listener: (payload: unknown) => void) => {
    if (event !== "ui.cards.changed") return () => {};
    changed.add(listener);
    return () => changed.delete(listener);
  },
  subscribe: () => () => {},
  onStatus: () => () => {},
});
const mocks = vi.hoisted(() => ({
  card: null as Record<string, unknown> | null,
  messages: [] as Array<{ id: string; role: string; content: unknown }>,
  sendMessage: vi.fn(async (..._sent: unknown[]) => undefined),
  chatIsOpen: true,
  changed: new Set<(payload: unknown) => void>(),
  gateway: null as ReturnType<typeof makeGateway> | null,
  toastError: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { error: mocks.toastError } }));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => mocks.gateway }));
vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ sessionKey: "agent:main:aa:market", sendMessage: mocks.sendMessage, chatIsOpen: () => mocks.chatIsOpen }),
}));
vi.mock("@assistant-ui/store", () => ({
  useAuiState: (selector: (state: unknown) => unknown) => selector({ thread: { messages: mocks.messages, isRunning: false } }),
}));

import { GLIDE_BODY } from "@/components/assistant-ui/thread/glide-units";
import { CardTabBody } from "@/components/panels/CardTabBody";
import { PanelControlsSlotProvider } from "@/components/panels/panel-controls-slot";
import type { PanelsState, PanelTab } from "@/components/panels/types";
import type { PanelsApi } from "@/components/panels/usePanels";
import { resetCardRecordsForTest } from "@/components/ui-cards/chat/cardRecords";
import { reportPressOutcome } from "@/components/ui-cards/chat/pressOutcomes";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "@/components/ui-cards/host/canon";
// The chunk the mount loads with a dynamic import, loaded with the file's imports (as UiCardEntry.test.tsx does).
import "@/components/ui-cards/host/cards-chunk";
import { CardInChat } from "./CardInChat";
import { closeBrowser, openBrowser } from "./browser-windows.test-helpers";
import { ChatItemsProvider } from "./ChatItemsProvider";
import { holdItemWindow, sendItemWindowMessage } from "./item-windows";

const SECRET = "typed-and-not-sent-5d1c"; // secret-scan-ok: a test value, not a credential

const TITLED = {
  components: [
    { id: "root", component: "Column", children: ["stall", "send"] },
    { id: "stall", component: "TextField", label: "Stall name", value: { path: "/stall" } },
    { id: "send", component: "Button", label: "Send", action: { event: { name: "send" } } },
  ],
};
/** A form that names itself, so the card has no title line, with a secret field. */
const UNTITLED = {
  root: "root",
  components: [
    { id: "root", component: "FormFlow", action: { event: { name: "send" } }, children: ["body"], title: "Card reader", submitLabel: "Connect" },
    { id: "body", component: "Column", children: ["stall", "secret"] },
    { id: "stall", component: "TextField", label: "Stall name", variant: "shortText", value: { path: "/stall" } },
    { id: "secret", component: "VaultField", label: "Reader key", kind: "api-key", value: { path: "/__vault/reader_key" } },
  ],
};

function cardOf(spec: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: UI_ID,
    sessionKey: KEY,
    projectId: null,
    title: "Saturday's stall",
    spec,
    data: {},
    finalActions: ["send"],
    wait: true,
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
  };
}

const inReply = { uiId: UI_ID, status: "waiting" };
const inTab = { ...inReply, tabId: "t1" };
const cardTab = (openedBy: "agent" | "operator"): PanelTab => ({ id: "t1", kind: "card", title: "Saturday's stall", source: { uiId: UI_ID }, openedBy, openedAt: 1 });

const open = vi.fn();
let closeTabs = () => {};

function Chat({ result = inReply as unknown, tabs = [] as PanelTab[], readOnly = false }) {
  const [state, setState] = useState<PanelsState>({ tabs, activeTabId: tabs[0]?.id ?? null, rev: 1 });
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  closeTabs = () => setState({ tabs: [], activeTabId: null, rev: 3 });
  const panels = useMemo<PanelsApi>(
    () => ({
      state,
      loaded: true,
      activeTab: state.tabs[0] ?? null,
      open: async (input) => {
        open(input);
        setState({ tabs: [{ id: "t1", ...input, openedBy: "operator", openedAt: 1 }], activeTabId: "t1", rev: 2 });
        return { ok: true };
      },
      focus: vi.fn(),
      close: () => closeTabs(),
      saveView: vi.fn(),
      fileSaved: vi.fn(),
    }),
    [state],
  );
  return (
    <ChatItemsProvider sessionKey={KEY} panels={panels} showsTabs readOnly={readOnly}>
      <main>
        <CardInChat args={{ title: "Saturday's stall" }} toolCallId="c1" result={result} isRunning={false} />
      </main>
      <nav ref={setSlot} />
      {state.tabs.map((tab) => (
        <PanelControlsSlotProvider key={tab.id} slot={slot}>
          <aside>
            <CardTabBody uiId={tab.source.uiId!} openedBy={tab.openedBy} callbacks={{}} />
          </aside>
        </PanelControlsSlotProvider>
      ))}
    </ChatItemsProvider>
  );
}

const chatCss = fs.readFileSync(path.resolve(__dirname, "../ui-cards/styles/chat.css"), "utf8");
const NAME = /^Show .+ somewhere else$/;
const chat = () => screen.getByRole("main");
const mountOf = (place: HTMLElement) => place.querySelector<HTMLElement>('[data-ui-cards="mount"]');
const stallName = () => screen.getByRole<HTMLInputElement>("textbox", { name: "Stall name" });
const secretInput = () => document.querySelector<HTMLInputElement>('input[type="password"]');
const move = async (to: string) => {
  const button = await screen.findByRole("button", { name: NAME });
  button.focus();
  fireEvent.keyDown(button, { key: "Enter" });
  fireEvent.click(await screen.findByRole("menuitemradio", { name: to }));
};

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  resetCardRecordsForTest();
  mocks.card = cardOf(TITLED);
  mocks.messages = [{ id: "m1", role: "assistant", content: [{ type: "tool-call", toolName: "ui_show", toolCallId: "c1", result: inReply }] }];
  mocks.sendMessage.mockClear();
  mocks.toastError.mockClear();
  mocks.chatIsOpen = true;
  mocks.changed = new Set();
  mocks.gateway = makeGateway(mocks.changed);
  open.mockClear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  closeBrowser();
});

describe("a card moved beside the chat", () => {
  it("leaves one line in the chat and takes what was half typed with it, and brings both back", async () => {
    render(<Chat />);
    fireEvent.change(await screen.findByRole("textbox", { name: "Stall name" }), { target: { value: "The corner" } });

    await move("Beside the chat");
    expect(open).toHaveBeenCalledWith({ kind: "card", title: "Saturday's stall", source: { uiId: UI_ID } });
    await waitFor(() => expect(chat()).toHaveTextContent("Saturday's stall is in a tab beside the chat"));
    expect(mountOf(chat())).toBeNull();
    // One card on the page: in the tab, with the words as they were.
    expect(document.querySelectorAll('[data-ui-cards="mount"]')).toHaveLength(1);
    expect(stallName().value).toBe("The corner");

    fireEvent.change(stallName(), { target: { value: "The corner shop" } });
    await move("In the chat");
    await waitFor(() => expect(mountOf(chat())).not.toBeNull());
    expect(stallName().value).toBe("The corner shop");
    expect(screen.queryByRole("complementary")).toBeNull();
  });

  it("asks for a typed secret again and keeps it nowhere on the way", async () => {
    mocks.card = cardOf(UNTITLED, {
      vaultTickets: [{ name: "reader_key", path: "/__vault/reader_key", ticketId: "vt_abcdefghijklmnopqrst", ticket: "card:vt_abcdefghijklmnopqrst.x", expiresAt: Date.now() + 60_000 }], // secret-scan-ok: a fixture ticket, never minted
    });
    render(<Chat />);
    fireEvent.change(await screen.findByRole("textbox", { name: "Stall name" }), { target: { value: "The corner" } });
    fireEvent.change(secretInput()!, { target: { value: SECRET } });

    await move("Beside the chat");
    await waitFor(() => expect(mountOf(chat())).toBeNull());
    expect(stallName().value).toBe("The corner");
    expect(secretInput()!.value).toBe("");
    const stored = JSON.stringify([{ ...sessionStorage }, { ...localStorage }, open.mock.calls]);
    expect(stored).toContain("The corner");
    expect(stored).not.toContain(SECRET);
    expect(stored).not.toContain("reader_key");
  });

  it("stays put while an answer is on its way", async () => {
    render(<Chat />);
    fireEvent.click(await screen.findByRole("button", { name: "Send" }));
    await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("button", { name: NAME })).toBeDisabled();
  });
});

describe("what was typed, when the answer does not go through", () => {
  const typeAndSend = async () => {
    fireEvent.change(await screen.findByRole("textbox", { name: "Stall name" }), { target: { value: "The corner" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledTimes(1));
    return (mocks.sendMessage.mock.calls[0][4] as { uiResponse: { idempotencyKey: string } }).uiResponse.idempotencyKey;
  };
  /** The runtime's word that the card moved, and the record it then reads. */
  const cardBecomes = async (state: string, extra: Record<string, unknown> = {}) => {
    mocks.card = cardOf(TITLED, { state, ...extra });
    await act(async () => {
      for (const listener of [...mocks.changed]) listener({ uiId: UI_ID, sessionKey: KEY, state, round: 1, revision: 1 });
    });
  };

  it("goes along with a refused card, to the tab and back", async () => {
    render(<Chat />);
    const key = await typeAndSend();
    act(() => reportPressOutcome(key, { ok: false, reason: "Try again." }));
    expect(await screen.findByText("Try again.")).toBeInTheDocument();
    await move("Beside the chat");
    await waitFor(() => expect(mountOf(chat())).toBeNull());
    expect(stallName().value).toBe("The corner");
    await move("In the chat");
    await waitFor(() => expect(mountOf(chat())).not.toBeNull());
    expect(stallName().value).toBe("The corner");
  });

  it("is there when the card was moved with its answer held, and the turn is then dropped", async () => {
    render(<Chat />);
    await typeAndSend();
    await cardBecomes("pending");
    await waitFor(() => expect(screen.getByRole("button", { name: NAME })).toBeEnabled());
    await move("Beside the chat");
    await waitFor(() => expect(mountOf(chat())).toBeNull());
    await cardBecomes("open");
    await waitFor(() => expect(stallName().value).toBe("The corner"));
    expect(stallName()).toBeEnabled();
  });

  it("is kept nowhere once the card is answered", async () => {
    render(<Chat />);
    await typeAndSend();
    expect(JSON.stringify({ ...sessionStorage })).toContain("The corner");
    await cardBecomes("answered", { answeredEntryId: "e1" });
    await waitFor(() => expect(JSON.stringify({ ...sessionStorage })).not.toContain("The corner"));
  });
});

describe("an answer that waits for its secret", () => {
  const TICKET_ID = "vt_abcdefghijklmnopqrst"; // secret-scan-ok: a fixture ticket, never minted
  /** Presses Submit with the secret's staging held open; the answer to it is the test's. */
  const submit = async () => {
    mocks.card = cardOf(UNTITLED, { vaultTickets: [{ name: "reader_key", path: "/__vault/reader_key", ticketId: TICKET_ID, ticket: `card:${TICKET_ID}.x`, expiresAt: Date.now() + 60_000 }] });
    let staged: (response: unknown) => void = () => undefined;
    vi.stubGlobal("fetch", vi.fn(() => new Promise((resolve) => (staged = resolve))));
    const page = render(<Chat tabs={[cardTab("operator")]} />);
    fireEvent.change(await screen.findByRole("textbox", { name: "Stall name" }), { target: { value: "The corner" } });
    secretInput()!.value = SECRET;
    fireEvent.input(secretInput()!);
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    const finish = (status: number, body: unknown) => act(async () => staged({ ok: status === 200, status, json: async () => body }));
    return { page, finish, stage: () => finish(200, { staged: { ticketId: TICKET_ID, name: "reader_key", expiresAt: Date.now() + 60_000 } }) };
  };
  /** The tab closed by its cross, on a phone's way to the chat, or on another device: the mount goes, the chat stays. */
  const closeTab = async () => {
    await act(async () => closeTabs());
    expect(screen.queryByRole("complementary")).toBeNull();
  };

  it("is sent once though its tab was closed meanwhile", async () => {
    const { stage } = await submit();
    await closeTab();
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    await stage();
    await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledTimes(1));
    expect(mocks.sendMessage.mock.calls[0][4]).toMatchObject({ uiResponse: { uiId: UI_ID, values: { stall: "The corner", "__vault/reader_key": TICKET_ID } } });
    expect(JSON.stringify(mocks.sendMessage.mock.calls)).not.toContain(SECRET);
  });

  it("says so when the vault refuses the secret after the tab was closed, and keeps the rest", async () => {
    const { finish } = await submit();
    await closeTab();
    await finish(410, { message: "The ticket has expired." });
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("Saturday's stall: The ticket has expired."));
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it("is not sent once its chat was left, and what was typed is there when the chat is opened again", async () => {
    const { page, stage } = await submit();
    mocks.chatIsOpen = false;
    page.unmount();
    await stage();
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
    mocks.chatIsOpen = true;
    render(<Chat />);
    expect((await screen.findByRole<HTMLInputElement>("textbox", { name: "Stall name" })).value).toBe("The corner");
    expect(secretInput()!.value).toBe("");
  });

  it("keeps what moved with the card and asks for the secret again when a press carrying a secret is refused", async () => {
    mocks.card = cardOf(UNTITLED, {
      vaultTickets: [{ name: "reader_key", path: "/__vault/reader_key", ticketId: TICKET_ID, ticket: `card:${TICKET_ID}.x`, expiresAt: Date.now() + 60_000 }],
    });
    const stages: Array<(response: unknown) => void> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise((resolve) => stages.push(resolve))),
    );
    const finishStage = () =>
      act(async () => {
        stages.shift()!({
          ok: true,
          status: 200,
          json: async () => ({ staged: { ticketId: TICKET_ID, name: "reader_key", expiresAt: Date.now() + 60_000 } }),
        });
      });

    render(<Chat />);
    fireEvent.change(await screen.findByRole("textbox", { name: "Stall name" }), { target: { value: "The corner" } });
    await move("Beside the chat");
    await waitFor(() => expect(mountOf(chat())).toBeNull());
    expect(stallName().value).toBe("The corner");

    fireEvent.change(stallName(), { target: { value: "The corner shop" } });
    await move("In the chat");
    await waitFor(() => expect(mountOf(chat())).not.toBeNull());
    expect(stallName().value).toBe("The corner shop");

    secretInput()!.value = SECRET;
    fireEvent.input(secretInput()!);
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(stages).toHaveLength(1));
    await finishStage();
    await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledTimes(1));
    const key = (mocks.sendMessage.mock.calls[0][4] as { uiResponse: { idempotencyKey: string } }).uiResponse.idempotencyKey;

    const reason = "This chat can't take an answer with a secret right now, so it wasn't sent and your secret wasn't stored.";
    act(() => reportPressOutcome(key, { ok: false, reason }));
    expect(await screen.findByText(reason)).toHaveAttribute("data-ui-cards", "refusal");
    expect(screen.getByText(reason)).not.toHaveClass("truncate");
    expect(stallName().value).toBe("The corner shop");
    expect(secretInput()!.value).toBe("");
    expect(JSON.stringify({ ...sessionStorage })).toContain("The corner shop");
    expect(JSON.stringify({ ...sessionStorage })).not.toContain(SECRET);

    // Pressing again with the optional secret empty sends nothing and asks for it again.
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByText("Required")).toBeInTheDocument();
    expect(screen.getByText(reason)).toHaveAttribute("data-ui-cards", "refusal");
    expect(mocks.sendMessage).toHaveBeenCalledTimes(1);

    // Re-entering the secret sends both what moved with the card and the new staged ticket.
    secretInput()!.value = SECRET;
    fireEvent.input(secretInput()!);
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(stages).toHaveLength(1));
    await finishStage();
    await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledTimes(2));
    expect(mocks.sendMessage.mock.calls[1][4]).toMatchObject({
      uiResponse: { uiId: UI_ID, values: { stall: "The corner shop", "__vault/reader_key": TICKET_ID } },
    });
  });

  it("asks for the optional secret again when its tab closes while the answer is on its way and it is then refused", async () => {
    const { stage } = await submit();
    await stage();
    await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledTimes(1));
    const key = (mocks.sendMessage.mock.calls[0][4] as { uiResponse: { idempotencyKey: string } }).uiResponse.idempotencyKey;

    await closeTab();
    await waitFor(() => expect(mountOf(chat())).not.toBeNull());
    expect(stallName().value).toBe("The corner");
    expect(secretInput()!.value).toBe("");

    const reason = "This chat can't take an answer with a secret right now, so it wasn't sent and your secret wasn't stored.";
    act(() => reportPressOutcome(key, { ok: false, reason }));
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith(`Saturday's stall: ${reason}`));
    const stored = JSON.stringify({ ...sessionStorage });
    expect(stored).toContain("The corner");
    expect(stored).toContain(`uc-vault-again:${UI_ID}:1`);
    expect(stored).not.toContain(SECRET);
    expect(stored).not.toContain(TICKET_ID);

    // Submitting in the chat with the optional secret empty is blocked instead of sending without it.
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByText("Required")).toBeInTheDocument();
    expect(mocks.sendMessage).toHaveBeenCalledTimes(1);

    // Re-entering the secret sends both, and acceptance clears the stored field name.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ staged: { ticketId: TICKET_ID, name: "reader_key", expiresAt: Date.now() + 60_000 } }) })),
    );
    secretInput()!.value = SECRET;
    fireEvent.input(secretInput()!);
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledTimes(2));
    expect(mocks.sendMessage.mock.calls[1][4]).toMatchObject({
      uiResponse: { uiId: UI_ID, values: { stall: "The corner", "__vault/reader_key": TICKET_ID } },
    });
    const retryKey = (mocks.sendMessage.mock.calls[1][4] as { uiResponse: { idempotencyKey: string } }).uiResponse.idempotencyKey;
    act(() => reportPressOutcome(retryKey, { ok: true }));
    expect(JSON.stringify({ ...sessionStorage })).not.toContain("uc-vault-again:");
  });

  it("keeps asking for a refused optional secret across every move between chat, tab and window", async () => {
    openBrowser();
    const openWindow = vi.fn((..._args: unknown[]) => ({ closed: false, close: vi.fn() }));
    vi.stubGlobal("open", openWindow);
    mocks.card = cardOf(UNTITLED, {
      vaultTickets: [{ name: "reader_key", path: "/__vault/reader_key", ticketId: TICKET_ID, ticket: `card:${TICKET_ID}.x`, expiresAt: Date.now() + 60_000 }],
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ staged: { ticketId: TICKET_ID, name: "reader_key", expiresAt: Date.now() + 60_000 } }) })),
    );

    render(<Chat />);
    fireEvent.change(await screen.findByRole("textbox", { name: "Stall name" }), { target: { value: "The corner" } });
    secretInput()!.value = SECRET;
    fireEvent.input(secretInput()!);
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledTimes(1));
    const key = (mocks.sendMessage.mock.calls[0][4] as { uiResponse: { idempotencyKey: string } }).uiResponse.idempotencyKey;
    act(() => reportPressOutcome(key, { ok: false, reason: "Try again." }));
    expect(await screen.findByText("Try again.")).toBeInTheDocument();

    // Chat -> tab: the moved card still blocks empty submit.
    await move("Beside the chat");
    await waitFor(() => expect(mountOf(chat())).toBeNull());
    expect(stallName().value).toBe("The corner");
    expect(secretInput()!.value).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByText("Required")).toBeInTheDocument();
    expect(mocks.sendMessage).toHaveBeenCalledTimes(1);

    // Tab -> chat: still blocked.
    await move("In the chat");
    await waitFor(() => expect(mountOf(chat())).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByText("Required")).toBeInTheDocument();
    expect(mocks.sendMessage).toHaveBeenCalledTimes(1);

    // Chat -> window: sessionStorage passed to the new window carries only the field name, never the secret or ticket.
    await move("In its own window");
    await waitFor(() => expect(chat()).toHaveTextContent("Saturday's stall is in its own window"));
    const stored = JSON.stringify({ ...sessionStorage });
    expect(stored).toContain(`uc-vault-again:${UI_ID}:1`);
    expect(stored).toContain("reader_key");
    expect(stored).not.toContain(SECRET);
    expect(stored).not.toContain(TICKET_ID);

    // Window -> chat (via typed transfer and Bring back): still blocked.
    sessionStorage.clear();
    sendItemWindowMessage({
      type: "typed",
      chat: KEY,
      key: `card:${UI_ID}`,
      kept: {
        [`uc-draft:${UI_ID}:1`]: JSON.stringify({ values: { "/stall": "The corner shop" }, steps: {} }),
        [`uc-vault-again:${UI_ID}:1`]: JSON.stringify({ revision: 1, names: ["reader_key"] }),
      },
    });
    await waitFor(() => expect(JSON.stringify({ ...sessionStorage })).toContain("uc-vault-again:"));
    fireEvent.click(screen.getByRole("button", { name: "Bring back" }));
    await waitFor(() => expect(stallName().value).toBe("The corner shop"));
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByText("Required")).toBeInTheDocument();
    expect(mocks.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("keeps asking for an optional secret when the vault refuses it, before or after a move or tab close", async () => {
    // 1. Vault refuses while the tab closes.
    const { finish } = await submit();
    await closeTab();
    await finish(410, { message: "The ticket has expired." });
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("Saturday's stall: The ticket has expired."));
    await waitFor(() => expect(mountOf(chat())).not.toBeNull());
    expect(stallName().value).toBe("The corner");
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByText("Required")).toBeInTheDocument();
    expect(mocks.sendMessage).not.toHaveBeenCalled();

    // 2. Vault refuses in the chat, then the card moves to a tab and back.
    cleanup();
    sessionStorage.clear();
    resetCardRecordsForTest();
    mocks.card = cardOf(UNTITLED, {
      vaultTickets: [{ name: "reader_key", path: "/__vault/reader_key", ticketId: TICKET_ID, ticket: `card:${TICKET_ID}.x`, expiresAt: Date.now() + 60_000 }],
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 410, json: async () => ({ message: "The ticket has expired." }) })),
    );
    render(<Chat />);
    fireEvent.change(await screen.findByRole("textbox", { name: "Stall name" }), { target: { value: "The corner" } });
    secretInput()!.value = SECRET;
    fireEvent.input(secretInput()!);
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByText("The ticket has expired.")).toBeInTheDocument();
    await move("Beside the chat");
    await waitFor(() => expect(mountOf(chat())).toBeNull());
    expect(stallName().value).toBe("The corner");
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByText("Required")).toBeInTheDocument();
    expect(mocks.sendMessage).not.toHaveBeenCalled();

    // 3. Vault refuses after moving to a tab, then moving back to the chat still blocks until re-entered.
    cleanup();
    sessionStorage.clear();
    resetCardRecordsForTest();
    mocks.card = cardOf(UNTITLED, {
      vaultTickets: [{ name: "reader_key", path: "/__vault/reader_key", ticketId: TICKET_ID, ticket: `card:${TICKET_ID}.x`, expiresAt: Date.now() + 60_000 }],
    });
    render(<Chat />);
    fireEvent.change(await screen.findByRole("textbox", { name: "Stall name" }), { target: { value: "The corner" } });
    await move("Beside the chat");
    await waitFor(() => expect(mountOf(chat())).toBeNull());
    secretInput()!.value = SECRET;
    fireEvent.input(secretInput()!);
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByText("The ticket has expired.")).toBeInTheDocument();
    await move("In the chat");
    await waitFor(() => expect(mountOf(chat())).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByText("Required")).toBeInTheDocument();
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    const stored = JSON.stringify({ ...sessionStorage });
    expect(stored).not.toContain(SECRET);
    expect(stored).not.toContain(TICKET_ID);

    // Re-entering once the vault accepts sends both.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ staged: { ticketId: TICKET_ID, name: "reader_key", expiresAt: Date.now() + 60_000 } }) })),
    );
    secretInput()!.value = SECRET;
    fireEvent.input(secretInput()!);
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledTimes(1));
    expect(mocks.sendMessage.mock.calls[0][4]).toMatchObject({
      uiResponse: { uiId: UI_ID, values: { stall: "The corner", "__vault/reader_key": TICKET_ID } },
    });
  });
});

describe("a card in a window of its own", () => {
  const SHOWN = { components: [{ id: "root", component: "Text", text: "Ten signs, one for each cake." }] };
  const places = async () => {
    const button = await screen.findByRole("button", { name: NAME });
    button.focus();
    fireEvent.keyDown(button, { key: "Enter" });
    return (await screen.findAllByRole("menuitemradio")).map((choice) => choice.textContent);
  };

  it("is offered for a card that waits for an answer and for one that only shows something", async () => {
    openBrowser();
    render(<Chat />);
    expect(await places()).toEqual(["In the chat", "Beside the chat", "In its own window"]);
    cleanup();
    resetCardRecordsForTest();
    mocks.card = cardOf(SHOWN, { finalActions: [], wait: false });
    render(<Chat />);
    expect(await places()).toEqual(["In the chat", "Beside the chat", "In its own window"]);
  });

  it("comes back with what was typed in the window", async () => {
    openBrowser();
    const openWindow = vi.fn((..._args: unknown[]) => ({ closed: false, close: vi.fn() }));
    vi.stubGlobal("open", openWindow);
    render(<Chat />);
    fireEvent.change(await screen.findByRole("textbox", { name: "Stall name" }), { target: { value: "The corner" } });
    await move("In its own window");
    await waitFor(() => expect(chat()).toHaveTextContent("Saturday's stall is in its own window"));
    // The address names the card and its chat, and nothing that was typed.
    expect(openWindow.mock.calls[0][0]).toBe(`/items/window/card/${UI_ID}?chat=${encodeURIComponent(KEY)}`);

    const kept = { [`uc-draft:${UI_ID}:1`]: JSON.stringify({ values: { "/stall": "The corner shop" }, steps: {} }) };
    sendItemWindowMessage({ type: "typed", chat: KEY, key: `card:${UI_ID}`, kept });
    await waitFor(() => expect(JSON.stringify({ ...sessionStorage })).toContain("The corner shop"));
    fireEvent.click(screen.getByRole("button", { name: "Bring back" }));
    await waitFor(() => expect(stallName().value).toBe("The corner shop"));
  });

  it("has its window's refusal said here, once the card is back", async () => {
    openBrowser();
    render(<Chat />);
    await screen.findByRole("button", { name: NAME });
    sendItemWindowMessage({ type: "refused", chat: KEY, key: `card:${UI_ID}`, words: "Saturday's stall: Try again." });
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("Saturday's stall: Try again."));
  });

  it("asks for the optional secret again when a window reports a refusal after Bring back, and forgets once the card moves on", async () => {
    openBrowser();
    vi.stubGlobal(
      "open",
      vi.fn(() => ({ closed: false, close: vi.fn() })),
    );
    mocks.card = cardOf(UNTITLED, {
      vaultTickets: [{ name: "reader_key", path: "/__vault/reader_key", ticketId: "vt_abcdefghijklmnopqrst", ticket: "card:vt_abcdefghijklmnopqrst.x", expiresAt: Date.now() + 60_000 }], // secret-scan-ok: a fixture ticket, never minted
    });
    render(<Chat />);
    fireEvent.change(await screen.findByRole("textbox", { name: "Stall name" }), { target: { value: "The corner" } });
    await move("In its own window");
    await waitFor(() => expect(chat()).toHaveTextContent("Saturday's stall is in its own window"));
    fireEvent.click(screen.getByRole("button", { name: "Bring back" }));
    await waitFor(() => expect(stallName().value).toBe("The corner"));

    sendItemWindowMessage({
      type: "refused",
      chat: KEY,
      key: `card:${UI_ID}`,
      words: "Saturday's stall: Try again.",
      vaultAgain: { round: 1, revision: 1, names: ["reader_key"] },
    });
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("Saturday's stall: Try again."));

    // Submitting in the chat with the optional secret empty is blocked.
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByText("Required")).toBeInTheDocument();
    expect(mocks.sendMessage).not.toHaveBeenCalled();

    // Once the card moves to a new revision, the old requirement ends and empty optional submit succeeds.
    mocks.card = cardOf(UNTITLED, { revision: 2 });
    await act(async () => {
      for (const listener of [...mocks.changed]) listener({ uiId: UI_ID, sessionKey: KEY, state: "open", round: 1, revision: 2 });
    });
    await waitFor(() => expect(JSON.stringify({ ...sessionStorage })).not.toContain("uc-vault-again:"));
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledTimes(1));
  });

  it("keeps a newer revision's refused secret requirement when the chat first draws a stale cached open record", async () => {
    openBrowser();
    vi.stubGlobal(
      "open",
      vi.fn(() => ({ closed: false, close: vi.fn() })),
    );
    mocks.card = cardOf(UNTITLED, { round: 1, revision: 1 });
    render(<Chat />);
    await screen.findByRole("textbox", { name: "Stall name" });

    await move("In its own window");
    await waitFor(() => expect(chat()).toHaveTextContent("Saturday's stall is in its own window"));
    // Let watchCardChanges mark the unshown (1, 1) record stale while keeping it cached in cardRecords.
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

    let resolveRefresh: ((value: { ok: boolean; payload: { card: Record<string, unknown> } }) => void) | null = null;
    const origRequest = mocks.gateway!.request;
    mocks.gateway!.request = async (method: string) => {
      if (method === "ui.cards.get") {
        return new Promise((resolve) => {
          resolveRefresh = resolve;
        });
      }
      return origRequest(method);
    };

    sendItemWindowMessage({
      type: "typed",
      chat: KEY,
      key: `card:${UI_ID}`,
      kept: { [`uc-vault-again:${UI_ID}:1`]: JSON.stringify({ revision: 2, names: ["reader_key"] }) },
    });
    await waitFor(() => expect(JSON.stringify({ ...sessionStorage })).toContain(`uc-vault-again:${UI_ID}:1`));

    // Returning to the chat draws stale (1, 1) first; its effect must not drop the newer (1, 2) requirement.
    fireEvent.click(screen.getByRole("button", { name: "Bring back" }));
    await waitFor(() => expect(resolveRefresh).not.toBeNull());
    await act(async () => {
      resolveRefresh!({ ok: true, payload: { card: cardOf(UNTITLED, { round: 1, revision: 2, data: { stall: "Updated corner" } }) } });
    });

    await waitFor(() => expect(stallName().value).toBe("Updated corner"));
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByText("Required")).toBeInTheDocument();
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it("keeps a reopened round's refused secret requirement when the chat first draws a stale cached answered record", async () => {
    openBrowser();
    vi.stubGlobal(
      "open",
      vi.fn(() => ({ closed: false, close: vi.fn() })),
    );
    mocks.card = cardOf(UNTITLED, { round: 1, revision: 1, state: "answered", answeredEntryId: "e1" });
    render(<Chat />);
    await screen.findByText("Answered");

    await move("In its own window");
    await waitFor(() => expect(chat()).toHaveTextContent("Saturday's stall is in its own window"));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

    let resolveRefresh: ((value: { ok: boolean; payload: { card: Record<string, unknown> } }) => void) | null = null;
    const origRequest = mocks.gateway!.request;
    mocks.gateway!.request = async (method: string) => {
      if (method === "ui.cards.get") {
        return new Promise((resolve) => {
          resolveRefresh = resolve;
        });
      }
      return origRequest(method);
    };

    sendItemWindowMessage({
      type: "typed",
      chat: KEY,
      key: `card:${UI_ID}`,
      kept: { [`uc-vault-again:${UI_ID}:2`]: JSON.stringify({ revision: 2, names: ["reader_key"] }) },
    });
    await waitFor(() => expect(JSON.stringify({ ...sessionStorage })).toContain(`uc-vault-again:${UI_ID}:2`));

    // Returning to the chat draws stale (1, 1, answered) first; it must not wipe reopened (2, 2) vaultAgain.
    fireEvent.click(screen.getByRole("button", { name: "Bring back" }));
    await waitFor(() => expect(resolveRefresh).not.toBeNull());
    await act(async () => {
      resolveRefresh!({ ok: true, payload: { card: cardOf(UNTITLED, { round: 2, revision: 2, state: "open", data: { stall: "Reopened corner" } }) } });
    });

    await waitFor(() => expect(stallName().value).toBe("Reopened corner"));
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByText("Required")).toBeInTheDocument();
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it("goes back to its tab when the agent had put it in one, since the chat has only its line", async () => {
    openBrowser();
    mocks.card = cardOf(SHOWN, { finalActions: [], wait: false });
    const until = new AbortController();
    void holdItemWindow({ chat: KEY, key: `card:${UI_ID}` }, until.signal);
    render(<Chat result={inTab} />);
    await waitFor(() => expect(chat()).toHaveTextContent("Saturday's stall is in its own window"));
    fireEvent.click(screen.getByRole("button", { name: "Bring back" }));
    await waitFor(() => expect(open).toHaveBeenCalledWith({ kind: "card", title: "Saturday's stall", source: { uiId: UI_ID } }));
    await waitFor(() => expect(chat()).not.toHaveTextContent("is in its own window"));
    until.abort();
  });
});

describe("where the icon stands", () => {
  it("is on the title's line, beside the answered tag, and over the corner of a card with neither", async () => {
    render(<Chat />);
    await screen.findByRole("button", { name: NAME });
    expect(mountOf(chat())).toHaveAttribute("data-place-icon", "line");
    expect(chat().querySelector(".uc-head-room > .uc-place-room")).not.toBeNull();
    cleanup();

    resetCardRecordsForTest();
    mocks.card = cardOf(UNTITLED);
    render(<Chat />);
    await screen.findByRole("button", { name: NAME });
    expect(mountOf(chat())).toHaveAttribute("data-place-icon", "corner");
    cleanup();

    resetCardRecordsForTest();
    mocks.card = cardOf(UNTITLED, { state: "answered", answeredEntryId: "e1" });
    render(<Chat />);
    await screen.findByText("Answered");
    expect(mountOf(chat())).toHaveAttribute("data-place-icon", "line");
  });

  it("takes a finger's 44px over a card's corner, and never more than 10px past the card, a phone's margin", async () => {
    mocks.card = cardOf(UNTITLED);
    render(<Chat />);
    const icon = await screen.findByRole("button", { name: NAME });
    // Its box is 28px (h-7 w-7), its press 4px past it to the right and the rule's reach to the left.
    expect(icon).toHaveClass("h-7", "w-7");
    expect(icon.className).toContain("after:-inset-y-2 ");
    expect(icon.className).toContain("after:-right-1 ");
    expect(icon.className).toContain("after:left-[calc(-1*var(--uc-place-reach,4px))]");
    const rule = /\[data-place-icon="corner"\] > \.uc-place \{([^}]*)\}/.exec(chatCss)?.[1] ?? "";
    expect(28 + 4 + Number(/--uc-place-reach: (\d+)px/.exec(rule)?.[1])).toBe(44);
    expect(4 - Number(/right: (-?\d+)px/.exec(rule)?.[1])).toBeLessThanOrEqual(10);
  });

  /** The declarations of the corner's rules that reach this element. The `:has()` half is asked of the page: jsdom's own reading of it is wrong. */
  const cornerRules = (element: Element, css = chatCss.replace(/\/\*[\s\S]*?\*\//g, "")) =>
    [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .map((rule) => ({ selector: rule[1].trim(), body: rule[2].trim() }))
      .filter(({ selector }) => selector.includes('[data-place-icon="corner"] [data-ui-cards="surface"]') && !selector.includes(":not(:has("))
      .filter(({ selector }) => {
        const has = /:has\(([^)]*)\)$/.exec(selector)?.[1];
        return element.matches(selector.replace(/:has\([^)]*\)$/, "")) && (!has || element.querySelector(has) !== null);
      })
      .map(({ body }) => body);
  const REACH = { left: 28 - 6 + 12, down: 28 - 10 + 8 };

  it("never lies over a button at the end of a card's own heading row: the row keeps room for it", async () => {
    mocks.card = cardOf({
      components: [
        { id: "root", component: "Column", children: ["head", "words"] },
        { id: "head", component: "Row", justify: "spaceBetween", children: ["name", "print"] },
        { id: "name", component: "Text", variant: "h3", text: "Price signs" },
        { id: "print", component: "Button", label: "Print", action: { event: { name: "send" } } },
        { id: "words", component: "Text", variant: "body", text: "Ten signs, one for each cake." },
      ],
    });
    render(<Chat />);
    await screen.findByRole("button", { name: NAME });
    const mount = mountOf(chat())!;
    expect(mount).toHaveAttribute("data-place-icon", "corner");
    const row = screen.getByRole("button", { name: "Print" }).closest(".uc-row")!;
    const room = cornerRules(row).map((body) => Number(/^padding-inline-end: (\d+)px;$/.exec(body)?.[1]));
    // Of the two, a framed card's comes later and wins; its own 18px padding is part of the room there.
    expect(mount).toHaveAttribute("data-frame", "frame");
    expect(room).toHaveLength(2);
    expect(room[0]).toBeGreaterThanOrEqual(REACH.left);
    expect(room[1] + 18).toBeGreaterThanOrEqual(REACH.left);
    // A first line with nothing to press keeps the card's whole width.
    cleanup();
    resetCardRecordsForTest();
    mocks.card = cardOf({
      components: [
        { id: "root", component: "Column", children: ["name", "print"] },
        { id: "name", component: "Text", variant: "h3", text: "Price signs" },
        { id: "print", component: "Button", label: "Print", action: { event: { name: "send" } } },
      ],
    });
    render(<Chat />);
    await screen.findByRole("button", { name: NAME });
    expect(cornerRules(screen.getByRole("heading", { name: "Price signs" }).closest(".uc-text")!)).toEqual([]);
  });

  it("moves nothing in the card as it comes and goes: its room is there without a pointer on the card", () => {
    const css = chatCss.replace(/\/\*[\s\S]*?\*\//g, "");
    const hover = /@media \(hover: hover\) \{([\s\S]*?\})\s*\}/.exec(css)![1];
    // Under the pointer only the icon's opacity changes, and no rule that keeps the room asks for one.
    expect([...hover.matchAll(/\{([^{}]*)\}/g)].map((rule) => rule[1].trim())).toEqual(["opacity: 0;"]);
    const rooms = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((rule) => rule[1].includes('[data-place-icon="corner"] [data-ui-cards="surface"]'));
    expect(rooms).toHaveLength(5);
    for (const rule of rooms) expect(rule[1]).not.toMatch(/:hover|:focus/);
  });

  it("never lies over a closed deck: on a card narrow enough to reach it, the deck starts under it", async () => {
    mocks.card = cardOf({
      components: [
        { id: "root", component: "CardStack", label: "Stall ideas", children: ["one", "two"] },
        { id: "one", component: "Card", child: "a" },
        { id: "a", component: "Text", variant: "body", text: "By the fountain" },
        { id: "two", component: "Card", child: "b" },
        { id: "b", component: "Text", variant: "body", text: "By the gate" },
      ],
    });
    render(<Chat />);
    await screen.findByRole("button", { name: NAME });
    expect(mountOf(chat())).toHaveAttribute("data-place-icon", "corner");
    const stack = chat().querySelector(".uc-stack")!;
    const [narrow, body] =
      [...chatCss.matchAll(/@container uic \(max-width: (\d+)px\) \{((?:[^{}]|\{[^{}]*\})*)\}/g)].flatMap(([, width, inside]) =>
        cornerRules(stack, inside).map((rule) => [width, rule] as const),
      )[0] ?? [];
    expect(Number(/^padding-top: (\d+)px;$/.exec(body ?? "")?.[1])).toBeGreaterThanOrEqual(REACH.down);
    // The widest deck is 343px, so a wider card than this has the icon clear of it.
    expect(Number(narrow)).toBeGreaterThanOrEqual(343 + REACH.left);
  });

  it("is nowhere on another chat's card, or in a chat that is only read, and no place is kept for it", async () => {
    mocks.card = cardOf(TITLED, { sessionKey: "agent:main:aa:other" });
    render(<Chat />);
    await screen.findByRole("button", { name: "Send" });
    expect(screen.queryByRole("button", { name: NAME })).toBeNull();
    expect(mountOf(chat())).not.toHaveAttribute("data-place-icon");
    cleanup();

    resetCardRecordsForTest();
    mocks.card = cardOf(TITLED);
    render(<Chat readOnly />);
    await screen.findByRole("button", { name: "Send" });
    expect(screen.queryByRole("button", { name: NAME })).toBeNull();
    expect(mountOf(chat())).not.toHaveAttribute("data-place-icon");
  });
});

describe("a reply's copy button, in the corner the icon takes", () => {
  it("gives way by the icon's own mark on the page, so only to an icon that is drawn", async () => {
    render(<Chat />);
    expect(await screen.findByRole("button", { name: NAME })).toHaveAttribute("data-item-place-icon");
    // Tailwind reads the class as written, so the two marks in it are held to the ones the thread and the icon draw.
    const reply = fs.readFileSync(path.resolve(__dirname, "../assistant-ui/thread/AssistantMessage.tsx"), "utf8");
    expect(reply).toContain(`group-has-[[${GLIDE_BODY}]>:first-child_[data-item-place-icon]]/message-copy:right-9`);
  });
});

describe("a card the agent put in a tab", () => {
  it("keeps its line and its way to open again, and is offered no place in the chat, whoever opened the tab last", async () => {
    mocks.messages = [{ id: "m1", role: "assistant", content: [{ type: "tool-call", toolName: "ui_show", toolCallId: "c1", result: inTab }] }];
    for (const openedBy of ["agent", "operator"] as const) {
      render(<Chat result={inTab} tabs={[cardTab(openedBy)]} />);
      expect(chat()).toHaveTextContent("is in a tab beside the chat");
      await screen.findByRole("textbox", { name: "Stall name" });
      await act(async () => {});
      expect(screen.queryByRole("button", { name: NAME })).toBeNull();
      expect(mountOf(chat())).toBeNull();
      cleanup();
      resetCardRecordsForTest();
    }
  });
});
