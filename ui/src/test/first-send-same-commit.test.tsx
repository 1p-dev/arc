/** @vitest-environment jsdom */

/**
 * The first message sent after a page load must leave the composer and land in the thread in one paint.
 *
 * A send empties the composer at once, but assistant-ui hands both the empty composer and the new message to React
 * in one later task (its store flushes on a MessageChannel), so a later send commits them together. The first send
 * of a mount also runs the chat-started work (chat active, the page's started-chat hook with its URL move, and the
 * agent usage record). If that work re-renders the tree inside the keydown task, the render reads the already-empty
 * composer and commits it on its own, a task before the message: the browser paints a frame with the message nowhere.
 *
 * The browser runs the microtasks of a keydown listener while that keydown is still `window.event`, so React gives
 * updates made in them the discrete (synchronous) lane. jsdom runs them only after the test's own code yields, when
 * no event is current, so this test makes the keydown current while it drains them, then reads what the keydown task
 * left committed, before any later task runs.
 */

import { Profiler, useCallback, useRef, useState, type Context } from "react";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComposerPrimitive, MessagePrimitive, ThreadPrimitive } from "@assistant-ui/react";

const SESSION_KEY = "agent:main:first-send";
const ROUTE = "/chat/agent/main/first-send";

type Raw = { role: "user"; content: string; messageId: string; createdAt: number };

// The chat's messages as useChatSync keeps them: React state the provider reads, with the send adding the
// optimistic bubble after its own await, as the real sendMessage does after preparing attachments.
const chat = vi.hoisted(() => {
  let messages: Raw[] = [];
  const listeners = new Set<() => void>();
  return {
    get: () => messages,
    set(next: Raw[]) {
      messages = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
});

vi.mock("@/hooks/useChatSync", async () => {
  const { useSyncExternalStore: useStore } = await import("react");
  const sendMessage = async (text: string) => {
    await Promise.resolve();
    chat.set([...chat.get(), { role: "user", content: text, messageId: `m-${chat.get().length}`, createdAt: Date.now() }]);
  };
  return {
    useChatSync: () => ({
      messages: useStore(chat.subscribe, chat.get),
      queuedMessages: [],
      queuedCount: 0,
      isRunning: false,
      isLoadingHistory: false,
      initialHistoryReady: true,
      isQueuePaused: false,
      modelOverride: null,
      sessionThinkingLevel: null,
      sessionThinkingLevelIsOverride: null,
      sessionFastMode: null,
      sessionModelFallback: null,
      hasMoreOlder: false,
      loadOlder: async () => false,
      sendMessage,
      enqueueSessionSettingsChange: () => {},
      removeQueuedMessage: () => {},
      updateQueuedMessage: () => {},
      moveQueuedMessage: () => {},
      clearQueuedMessages: () => {},
      editingQueuedId: null,
      startEditingQueued: () => {},
      stopEditingQueued: () => {},
      pauseQueue: () => {},
      resumeQueue: () => {},
      cancelRun: () => {},
    }),
  };
});

// The page's session context: `chatActive` is state above the whole routed tree, as in SessionProvider.
const SessionCtx = vi.hoisted(() => ({ ctx: null as null | Context<{ setChatActive: (v: boolean) => void }> }));
vi.mock("@/contexts/SessionContext", async () => {
  const react = await import("react");
  SessionCtx.ctx = react.createContext({ setChatActive: (_v: boolean) => {} });
  return {
    parseAgentIdFromKey: (key: string) => key.split(":")[1] ?? null,
    useSession: () => react.useContext(SessionCtx.ctx!),
  };
});

const gateway = vi.hoisted(() => ({
  calls: [] as string[],
  request: async (method: string) => {
    gateway.calls.push(method);
    return { ok: true, payload: {} };
  },
  on: () => () => {},
}));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => gateway, useFeatures: () => null }));
const settings = vi.hoisted(() => ({ ready: true, wait: null as Promise<boolean> | null }));
vi.mock("@/contexts/ChatModelContext", async () =>
  (await import("@/test/helpers/chat-model-context")).chatModelContextMock({
    chatModel: {
      awaitPendingSessionSettings: async () => (settings.wait ? await settings.wait : settings.ready),
    },
  }),
);
vi.mock("@/hooks/useWakeLock", () => ({ useWakeLock: () => undefined }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/hooks/useSurfacePresence", () => ({ useSurfacePresence: () => undefined }));
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ enabled: false, allProjects: false, scopeProjectId: undefined }),
}));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => [] }));
vi.mock("@/monitors/projects", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/projects")>()),
  DEFAULT_PROJECT_ID: "default",
  stampSessionProject: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));

import { AgentRuntimeProvider } from "@/components/assistant-ui/AgentRuntimeProvider";
import { ComposerDraftPersister } from "@/components/assistant-ui/thread/composer";
import { useAgentUsage } from "@/hooks/useAgentUsage";
import { readComposerDraft } from "@/lib/composer-drafts";

function UserRow() {
  return (
    <div data-row="user">
      <MessagePrimitive.Parts />
    </div>
  );
}

/** The chat here holds only user messages; the thread's config needs an assistant row all the same. */
function AssistantRow() {
  return (
    <div data-row="assistant">
      <MessagePrimitive.Parts />
    </div>
  );
}

/**
 * The chat page, shaped as Index is where it matters here: it reads the usage ranking (for its agent picker), and its
 * started-chat hook freezes the chat and moves the URL to the one it is on, as handleChatStarted does.
 */
function ChatPage() {
  useAgentUsage();
  const navigate = useNavigate();
  const location = useLocation();
  const [started, setStarted] = useState<string | null>(null);
  const discardDraftRef = useRef<((discardedText?: string) => void) | null>(null);
  const onChatStarted = useCallback(
    (key: string) => {
      setStarted(key);
      navigate(`/chat/${key.replaceAll(":", "/")}`, { replace: true });
    },
    [navigate],
  );
  return (
    <div data-started={started ?? ""} data-path={location.pathname}>
      <AgentRuntimeProvider agentName="main" sessionKey={SESSION_KEY} onChatStarted={onChatStarted}>
        <ThreadPrimitive.Root>
          <ThreadPrimitive.Viewport>
            <ThreadPrimitive.Messages components={{ UserMessage: UserRow, AssistantMessage: AssistantRow }} />
          </ThreadPrimitive.Viewport>
          {/* The saved draft goes at the send, as the real composer drops it (finishComposerTurn). */}
          <ComposerPrimitive.Root onSubmit={() => discardDraftRef.current?.()}>
            <ComposerDraftPersister draftId={SESSION_KEY} discardRef={discardDraftRef} />
            <ComposerPrimitive.Input data-testid="composer" submitOnEnter />
          </ComposerPrimitive.Root>
        </ThreadPrimitive.Root>
      </AgentRuntimeProvider>
    </div>
  );
}

/** Every commit of the page, as the DOM stood right after it. */
const commits: Shot[] = [];

function App() {
  const [chatActive, setChatActive] = useState(false);
  const Ctx = SessionCtx.ctx!;
  return (
    <Profiler id="page" onRender={() => commits.push(shot(document.body))}>
    <Ctx.Provider value={{ setChatActive }}>
      <div data-chat-active={String(chatActive)}>
        <MemoryRouter initialEntries={[ROUTE]}>
          <Routes>
            <Route path="/chat/*" element={<ChatPage />} />
          </Routes>
        </MemoryRouter>
      </div>
    </Ctx.Provider>
    </Profiler>
  );
}

type Shot = { composer: string; rows: string[] };

function shot(container: ParentNode): Shot {
  const input = container.querySelector<HTMLTextAreaElement>("[data-testid=composer]");
  return {
    composer: input?.value ?? "<none>",
    rows: [...container.querySelectorAll("[data-row=user]")].map((row) => row.textContent ?? ""),
  };
}

/** Type and press Enter, then run the keydown's microtasks with the keydown current, as a browser does. */
async function sendAndReadKeydownTask(container: HTMLElement, text: string): Promise<Shot> {
  commits.length = 0;
  const input = container.querySelector<HTMLTextAreaElement>("[data-testid=composer]")!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    setter.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await waitFor(() => expect(input.value).toBe(text));

  const keydown = new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true });
  const own = Object.getOwnPropertyDescriptor(window, "event");
  Object.defineProperty(window, "event", { configurable: true, get: () => keydown });
  try {
    input.dispatchEvent(keydown);
    // Microtasks only: a chain of resolved promises never yields to a macrotask (assistant-ui's MessageChannel
    // flush, React's scheduler), so what is committed here is what the keydown task leaves for the next paint.
    for (let i = 0; i < 200; i += 1) await Promise.resolve();
  } finally {
    if (own) Object.defineProperty(window, "event", own);
    else delete (window as { event?: unknown }).event;
  }
  return shot(container);
}

// jsdom has no scrollTo, and the thread viewport's auto-scroll calls it from observer and frame callbacks.
const ownScrollTo = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTo");

beforeEach(() => {
  chat.set([]);
  gateway.calls = [];
  settings.ready = true;
  settings.wait = null;
  commits.length = 0;
  localStorage.clear();
  Element.prototype.scrollTo = vi.fn() as typeof Element.prototype.scrollTo;
});
afterEach(async () => {
  cleanup();
  // Let any frame or observer callback queued before the unmount run against the stub, then put jsdom back.
  await new Promise((resolve) => setTimeout(resolve, 50));
  if (ownScrollTo) Object.defineProperty(Element.prototype, "scrollTo", ownScrollTo);
  else delete (Element.prototype as { scrollTo?: unknown }).scrollTo;
});

describe("the first send after a load", () => {
  it("never commits an empty composer without the message, in the keydown task or after", async () => {
    const { container } = render(<App />);
    await waitFor(() => expect(container.querySelector("[data-testid=composer]")).not.toBeNull());

    const first = await sendAndReadKeydownTask(container, "first hello");
    // Either nothing has moved yet (both land together a task later), or both have.
    const blank = first.composer === "" && !first.rows.includes("first hello");
    expect(blank, JSON.stringify(first)).toBe(false);

    await waitFor(() => expect(shot(container)).toEqual({ composer: "", rows: ["first hello"] }));
    // The chat-started work still all happens, a task later.
    await waitFor(() => {
      expect(container.querySelector("[data-chat-active]")?.getAttribute("data-chat-active")).toBe("true");
      expect(container.querySelector("[data-started]")?.getAttribute("data-started")).toBe(SESSION_KEY);
    });
    // And no commit from Enter on, in any task, left the message nowhere.
    expect(commits.length).toBeGreaterThan(0);
    expect(commits.filter((c) => c.composer === "" && !c.rows.includes("first hello"))).toEqual([]);
    expect(gateway.calls.filter((m) => m === "agent-usage.record")).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem("player-one.agent-usage") ?? "{}")).toBeTruthy();

    const second = await sendAndReadKeydownTask(container, "second hello");
    expect(second.composer === "" && !second.rows.includes("second hello"), JSON.stringify(second)).toBe(false);
    await waitFor(() => expect(shot(container).rows).toEqual(["first hello", "second hello"]));
    expect(commits.filter((c) => c.composer === "" && !c.rows.includes("second hello"))).toEqual([]);
    expect(gateway.calls.filter((m) => m === "agent-usage.record")).toHaveLength(1);
  });

  it("puts a message back once when its send stops at once, before the page has shown the composer empty", async () => {
    settings.ready = false;
    const { container } = render(<App />);
    await waitFor(() => expect(container.querySelector("[data-testid=composer]")).not.toBeNull());

    await sendAndReadKeydownTask(container, "hello again");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(shot(container)).toEqual({ composer: "hello again", rows: [] });
  });

  it("keeps a waiting message as the chat's draft, unsent, when the chat is left and its settings aren't saved", async () => {
    let settle!: (ready: boolean) => void;
    settings.wait = new Promise((resolve) => {
      settle = resolve;
    });
    const { container, unmount } = render(<App />);
    await waitFor(() => expect(container.querySelector("[data-testid=composer]")).not.toBeNull());
    await sendAndReadKeydownTask(container, "for the first chat");
    unmount();
    await act(async () => {
      settle(false);
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(chat.get()).toEqual([]);
    expect(readComposerDraft(SESSION_KEY)).toBe("for the first chat");
  });

  it("saves the draft of a message it puts back, so a reload keeps it", async () => {
    settings.ready = false;
    const { container } = render(<App />);
    await waitFor(() => expect(container.querySelector("[data-testid=composer]")).not.toBeNull());

    await sendAndReadKeydownTask(container, "hello again");

    await waitFor(() => expect(readComposerDraft(SESSION_KEY)).toBe("hello again"), { timeout: 3000 });
  });
});
