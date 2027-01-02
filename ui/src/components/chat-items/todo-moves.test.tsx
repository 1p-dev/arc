/** @vitest-environment jsdom */
/**
 * A to-do list moved from the chat to a tab and back: the real list, line, menu and drawing rule, over the chat's tabs
 * as the runtime would answer them. Only the gateway, the chat's composer and the message store are stand-ins.
 */
import { useMemo, useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const KEY = "agent:main:aa:market";
const mocks = vi.hoisted(() => ({
  messages: [] as Array<{ id: string; content: unknown[] }>,
  toastError: vi.fn(),
  request: vi.fn(async (..._args: unknown[]) => ({ ok: false })),
}));
vi.mock("sonner", () => ({ toast: { error: mocks.toastError } }));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => mocks }));
vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({ useChatComposer: () => ({ sessionKey: "agent:main:aa:market" }) }));
vi.mock("@assistant-ui/store", () => ({
  useAuiState: (selector: (state: unknown) => unknown) => selector({ thread: { messages: mocks.messages, isRunning: false } }),
}));

import { LatestTodoCallsContext } from "@/components/assistant-ui/thread/contexts";
import { findLatestTodoCallRenderKeys, todoCallRenderKey } from "@/components/chat/todo-visibility";
import { PanelControlsSlotProvider } from "@/components/panels/panel-controls-slot";
import { TodoTabBody } from "@/components/panels/TodoTabBody";
import type { PanelsState, PanelTab } from "@/components/panels/types";
import type { PanelsApi } from "@/components/panels/usePanels";
import { onChatReveal, onPanelsReveal } from "@/lib/panels-reveal";
import { closeBrowser, openBrowser } from "./browser-windows.test-helpers";
import { ChatItemsProvider } from "./ChatItemsProvider";
import { holdItemWindow } from "./item-windows";
import { TodoInChat } from "./TodoInChat";
import { useDrawnTodoCalls } from "./useDrawnTodoCalls";

const call = (toolCallId: string, done: number, list?: string) => ({
  type: "tool-call",
  toolName: "todo",
  toolCallId,
  args: list ? { list } : {},
  result: {
    status: "ok",
    ...(list ? { list } : {}),
    revision: done + 1,
    items: ["Book the pitch", "Order the flour"].map((text, index) => ({ id: text, text, status: index < done ? "completed" : "pending" })),
  },
});
const listTab = (from: string, list?: string): PanelTab => ({
  id: "t1",
  kind: "todo",
  title: list ?? "To-do",
  source: { ...(list ? { list } : {}), from },
  openedBy: "operator",
  openedAt: 1,
});

/** The replies' lists, drawn by the thread's rule, as a reply draws its own. */
function Replies() {
  const drawn = useDrawnTodoCalls();
  return (
    <>
      {mocks.messages.flatMap((message) =>
        (message.content as ReturnType<typeof call>[]).map((part, index) =>
          drawn?.has(todoCallRenderKey(message.id, part.toolCallId, index)) ? (
            <section key={part.toolCallId} aria-label={part.toolCallId}>
              <TodoInChat list={part.args.list} callId={part.toolCallId} result={part.result} isRunning={false} live={false} onConfirmedEmpty={() => undefined} />
            </section>
          ) : null,
        ),
      )}
    </>
  );
}

const open = vi.fn<PanelsApi["open"]>();
const focus = vi.fn();

function Chat({ tabs = [], loaded = true, showsTabs = true, readOnly = false }: { tabs?: PanelTab[]; loaded?: boolean; showsTabs?: boolean; readOnly?: boolean }) {
  const [state, setState] = useState<PanelsState>({ tabs, activeTabId: tabs[0]?.id ?? null, rev: 1 });
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const panels = useMemo<PanelsApi>(
    () => ({
      state,
      loaded,
      activeTab: state.tabs[0] ?? null,
      open: async (input) => {
        const answer = await open(input);
        if (answer.ok) setState({ tabs: [{ id: "t1", ...input, openedBy: "operator", openedAt: 1 }], activeTabId: "t1", rev: 2 });
        return answer;
      },
      focus,
      close: () => setState({ tabs: [], activeTabId: null, rev: 3 }),
      saveView: vi.fn(),
      fileSaved: vi.fn(),
    }),
    [state, loaded],
  );
  const latest = new Set(findLatestTodoCallRenderKeys(mocks.messages as never));
  return (
    <ChatItemsProvider sessionKey={KEY} panels={panels} showsTabs={showsTabs} readOnly={readOnly}>
      <LatestTodoCallsContext.Provider value={latest}>
        <Replies />
      </LatestTodoCallsContext.Provider>
      <div ref={setSlot} data-testid="band" />
      {state.tabs.map((tab) => (
        <PanelControlsSlotProvider key={tab.id} slot={slot}>
          <aside aria-label="the tab">
            <TodoTabBody list={tab.source.list} />
          </aside>
        </PanelControlsSlotProvider>
      ))}
    </ChatItemsProvider>
  );
}

const icon = () => screen.queryByRole("button", { name: /^Show .+ somewhere else$/ });
/** Opens the menu from the keyboard, with the focus on its button as a person has it. */
const openMenu = () => {
  const button = icon()!;
  button.focus();
  fireEvent.keyDown(button, { key: "Enter" });
};
const choose = async (place: string) => fireEvent.click(await screen.findByRole("menuitemradio", { name: place }));

beforeEach(() => {
  localStorage.clear();
  mocks.messages = [{ id: "m1", content: [call("c1", 0)] }, { id: "m2", content: [call("c2", 1)] }];
  mocks.toastError.mockClear();
  open.mockReset();
  open.mockResolvedValue({ ok: true });
  focus.mockClear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  closeBrowser();
});

describe("a to-do list moved beside the chat", () => {
  it("leaves one line where it was, in the same place while the agent goes on changing the list, and comes back at its newest call", async () => {
    const revealed = vi.fn();
    const off = onPanelsReveal(KEY, revealed);
    const { rerender } = render(<Chat />);
    expect(screen.getByRole("region", { name: "c2" })).toHaveTextContent("1/2 done");

    openMenu();
    expect(await screen.findByRole("menuitemradio", { name: "In the chat" })).toBeChecked();
    expect(screen.getByText("Show To-do")).toBeInTheDocument();
    // This browser has no locks, so it could not know of a window: none is offered.
    expect(screen.getAllByRole("menuitemradio")).toHaveLength(2);
    await choose("Beside the chat");

    expect(open).toHaveBeenCalledWith({ kind: "todo", title: "To-do", source: { from: "c2" } });
    await waitFor(() => expect(screen.getByRole("region", { name: "c2" })).toHaveTextContent("To-do is in a tab beside the chat"));
    // Arc's own outline button: its edge has a tone for dark, where the page's hairline can't be seen.
    expect(screen.getByRole("button", { name: "Show" })).toHaveClass("border-[hsl(var(--button-border))]", "bg-card");
    expect(screen.getByRole("region", { name: "c2" })).not.toHaveTextContent("Book the pitch");
    await waitFor(() => expect(revealed).toHaveBeenCalledTimes(1));
    // The menu went with the list: the line's button has the focus, never the page.
    await waitFor(() => expect(screen.getByRole("button", { name: "Show" })).toHaveFocus());

    // The agent ticks the last item in a later reply: the tab says so, and the chat gets nothing new.
    mocks.messages = [...mocks.messages, { id: "m3", content: [call("c3", 2)] }];
    rerender(<Chat />);
    expect(screen.getByRole("complementary", { name: "the tab" })).toHaveTextContent("2/2 done");
    expect(screen.queryByRole("region", { name: "c3" })).toBeNull();
    expect(screen.getByRole("region", { name: "c2" })).toHaveTextContent("is in a tab beside the chat");

    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(focus).toHaveBeenCalledWith("t1");

    // Back, from the menu on the band.
    const chatRevealed = vi.fn();
    const offChat = onChatReveal(KEY, chatRevealed);
    openMenu();
    await choose("In the chat");
    expect(chatRevealed).toHaveBeenCalledTimes(1);
    offChat();
    expect(screen.queryByRole("complementary", { name: "the tab" })).toBeNull();
    expect(screen.queryByRole("region", { name: "c2" })).toBeNull();
    expect(screen.getByRole("region", { name: "c3" })).toHaveTextContent("2/2 done");
    await waitFor(() => expect(icon()).toHaveFocus());
    off();
  });

  it("moves one list and leaves the others where they are", async () => {
    mocks.messages = [{ id: "m1", content: [call("c1", 0, "Winter market stall"), call("c2", 1, "Saturday deliveries")] }];
    render(<Chat tabs={[listTab("c1", "Winter market stall")]} />);
    expect(screen.getByRole("region", { name: "c1" })).toHaveTextContent("Winter market stall is in a tab beside the chat");
    expect(screen.getByRole("region", { name: "c2" })).toHaveTextContent("1/2 done");
  });

  it("stays where it was when the runtime refuses, and says why in the person's words", async () => {
    open.mockResolvedValue({ ok: false, code: "too_many_tabs", message: "Close one the person no longer needs (panels close)." });
    render(<Chat />);
    openMenu();
    await choose("Beside the chat");
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("This chat has 12 tabs open. Close one first."));
    expect(screen.getByRole("region", { name: "c2" })).toHaveTextContent("1/2 done");
  });
});

describe("where a list is before the runtime has answered", () => {
  it("is its line from the first paint, as this browser last saw it, and the list again when the tab has gone", async () => {
    const first = render(<Chat tabs={[listTab("c1")]} />);
    first.unmount();

    const again = render(<Chat loaded={false} />);
    // Read before anything is awaited: this is the first paint.
    expect(screen.getByRole("region", { name: "c1" })).toHaveTextContent("is in a tab beside the chat");
    expect(screen.queryByText("Book the pitch")).toBeNull();
    again.unmount();

    // The runtime's answer: the tab was closed on another device.
    render(<Chat loaded />);
    await act(async () => {});
    expect(screen.getByRole("region", { name: "c2" })).toHaveTextContent("1/2 done");
    expect(localStorage).toHaveLength(0);
  });
});

describe("where a list cannot be moved", () => {
  it("has no icon in a chat that is only read, or on a page with no tabs, where a list in a tab is drawn whole", () => {
    render(<Chat readOnly />);
    expect(icon()).toBeNull();
    cleanup();
    render(<Chat showsTabs={false} tabs={[listTab("c1")]} />);
    expect(screen.getByRole("region", { name: "c2" })).toHaveTextContent("1/2 done");
  });

  it("has no icon outside the chat page", () => {
    render(<TodoInChat result={call("c1", 0).result} isRunning={false} live={false} onConfirmedEmpty={() => undefined} />);
    expect(screen.getByText("Book the pitch")).toBeInTheDocument();
    expect(icon()).toBeNull();
  });
});

describe("a to-do list in a window of its own", () => {
  const opened = { closed: false, close: vi.fn() };
  const openWindow = vi.fn<(...args: unknown[]) => unknown>();
  const region = (name: string) => screen.queryByRole("region", { name });
  const offered = async () => {
    openMenu();
    return (await screen.findAllByRole("menuitemradio")).map((choice) => choice.textContent);
  };

  beforeEach(() => {
    openBrowser();
    opened.close.mockClear();
    openWindow.mockReset();
    openWindow.mockReturnValue(opened);
    vi.stubGlobal("open", openWindow);
  });

  it("leaves one line where it was while the agent goes on changing the list, and is brought back at its newest call", async () => {
    const { rerender } = render(<Chat />);
    expect(await offered()).toEqual(["In the chat", "Beside the chat", "In its own window"]);
    await choose("In its own window");
    // Not `noopener`: the window starts with this page's drafts.
    expect(openWindow).toHaveBeenCalledWith(`/items/window/todo?chat=${encodeURIComponent(KEY)}&from=c2`, "_blank", "popup,width=560,height=640");
    await waitFor(() => expect(region("c2")).toHaveTextContent("To-do is in its own windowBring back"));

    mocks.messages = [...mocks.messages, { id: "m3", content: [call("c3", 2)] }];
    rerender(<Chat />);
    expect(region("c3")).toBeNull();
    expect(region("c2")).toHaveTextContent("is in its own window");

    fireEvent.click(screen.getByRole("button", { name: "Bring back" }));
    expect(opened.close).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(region("c3")).toHaveTextContent("2/2 done"));
    expect(region("c2")).toBeNull();
    // Nothing of it was asked of the runtime, and nothing is kept in the browser.
    expect(open).not.toHaveBeenCalled();
    expect(localStorage).toHaveLength(0);
  });

  it("is a line on a page of the chat opened later, and the whole list on another device", async () => {
    const until = new AbortController();
    void holdItemWindow({ chat: KEY, key: "todo:", from: "c1" }, until.signal);
    render(<Chat />);
    await waitFor(() => expect(region("c1")).toHaveTextContent("To-do is in its own window"));
    expect(region("c2")).toBeNull();
    cleanup();

    openBrowser();
    render(<Chat />);
    await act(async () => {});
    expect(region("c2")).toHaveTextContent("1/2 done");
    expect(screen.queryByText(/its own window/)).toBeNull();
    until.abort();
  });

  it("can be brought back though the window's address names a call that the chat does not have", async () => {
    const until = new AbortController();
    void holdItemWindow({ chat: KEY, key: "todo:", from: "made-up" }, until.signal);
    render(<Chat />);
    await waitFor(() => expect(region("c1")).toHaveTextContent("To-do is in its own window"));
    fireEvent.click(screen.getByRole("button", { name: "Bring back" }));
    await waitFor(() => expect(region("c2")).toHaveTextContent("1/2 done"));
    until.abort();
  });

  it("wins over a tab, which closes as the window opens", async () => {
    render(<Chat tabs={[listTab("c1")]} />);
    openMenu();
    await choose("In its own window");
    expect(openWindow.mock.calls[0][0]).toContain("from=c1");
    await waitFor(() => expect(region("c1")).toHaveTextContent("is in its own window"));
    expect(screen.queryByRole("complementary", { name: "the tab" })).toBeNull();
  });

  it("stays where it was, and says so, when the browser blocks the window", async () => {
    openWindow.mockReturnValue(null);
    render(<Chat tabs={[listTab("c1")]} />);
    openMenu();
    await choose("In its own window");
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("Your browser blocked the window."));
    expect(screen.getByRole("complementary", { name: "the tab" })).toBeInTheDocument();
    expect(region("c1")).toHaveTextContent("is in a tab beside the chat");
  });

  it("is not offered on a phone, upright or on its side", async () => {
    vi.stubGlobal("innerWidth", 390);
    render(<Chat />);
    expect(await offered()).toEqual(["In the chat", "Beside the chat"]);
    cleanup();
    vi.stubGlobal("innerWidth", 844);
    const { matchMedia } = window;
    vi.stubGlobal("matchMedia", (query: string) => ({ ...matchMedia(query), matches: query.includes("max-height") }));
    render(<Chat />);
    expect(await offered()).toEqual(["In the chat", "Beside the chat"]);
  });
});
