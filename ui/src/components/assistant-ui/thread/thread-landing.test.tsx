/** @vitest-environment jsdom */
/**
 * Opening a chat lands at its newest message (private-repo/1p/plans/ui-shell/ B52). Measured on 2026-10-12 on mai and the dev
 * build alike: a card already in the transcript drew from its 96 px placeholder after the thread's reveal, the
 * reply-start hold (reply-start-hold.ts) took that growth for a live reply's and kept the view where the reply
 * starts, 350 to 1,250 px above the end. The chat now lands first (thread-landing.ts): until the person acts on the
 * transcript or a run starts once it is on screen, every growth is followed to the bottom.
 *
 * The state machine is tested on its own, then the real Thread with the geometry stubbed (jsdom lays nothing out):
 * the content's resize observer is the follow, and the test drives it the way the browser does.
 */
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { AssistantRuntimeProvider, useExternalStoreRuntime, type ThreadMessageLike } from "@assistant-ui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import Thread from "@/components/assistant-ui/thread";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AudioRecordingProvider } from "@/contexts/AudioRecordingContext";
import { ChatModelProvider } from "@/contexts/ChatModelContext";
import { ProjectProvider } from "@/contexts/ProjectContext";
import { SessionProvider } from "@/contexts/SessionContext";
import { VoiceSettingsProvider } from "@/contexts/VoiceSettingsContext";
import { HOLD_REPLY_START } from "./reply-start-hold";
import { createThreadLanding } from "./thread-landing";

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));

describe("createThreadLanding", () => {
  it("lands until the person acts", () => {
    const landing = createThreadLanding();
    expect(landing.active).toBe(true);
    landing.end();
    expect(landing.active).toBe(false);
    // Over is over: nothing brings it back.
    landing.observeRun(false, true);
    expect(landing.active).toBe(false);
  });

  it("ends when a run starts once the transcript is on screen", () => {
    const landing = createThreadLanding();
    landing.observeRun(false, true);
    expect(landing.active).toBe(true);
    landing.observeRun(true, true);
    expect(landing.active).toBe(false);
  });

  it("keeps landing through a run that starts while the chat still settles out of sight", () => {
    const landing = createThreadLanding();
    landing.observeRun(true, false);
    landing.observeRun(true, true);
    expect(landing.active).toBe(true);
    // The next run, on screen, is new.
    landing.observeRun(false, true);
    landing.observeRun(true, true);
    expect(landing.active).toBe(false);
  });

  it("keeps landing through a run already going when the chat opens", () => {
    const landing = createThreadLanding(true);
    landing.observeRun(true, false);
    landing.observeRun(true, true);
    expect(landing.active).toBe(true);
  });
});

// --- The real Thread --------------------------------------------------------------------------------------------

const AT = new Date(Date.now() - 5 * 60_000);
const MESSAGES: ThreadMessageLike[] = [
  { id: "u1", role: "user", content: [{ type: "text", text: "Find me hotels in Valletta" }], createdAt: AT },
  {
    id: "a1",
    role: "assistant",
    content: [{ type: "text", text: "Here are five stays for the weekend." }],
    createdAt: AT,
    status: { type: "complete", reason: "stop" },
  },
];

function Chat({ children, running, messages = MESSAGES }: { children: ReactNode; running: boolean; messages?: ThreadMessageLike[] }) {
  const runtime = useExternalStoreRuntime({
    messages,
    isRunning: running,
    convertMessage: (m: ThreadMessageLike) => m,
    onNew: async () => {},
    // As the chat's own runtime (AgentRuntimeProvider): a run can be stopped, so the composer offers Stop.
    onCancel: async () => {},
  });
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <AudioRecordingProvider onSendAudio={async () => {}} onSendAudioChunk={async () => {}}>
        {children}
      </AudioRecordingProvider>
    </AssistantRuntimeProvider>
  );
}

function tree(
  queryClient: QueryClient,
  running: boolean,
  {
    messages = MESSAGES,
    emptyNotice,
    entrySheet = false,
  }: { messages?: ThreadMessageLike[]; emptyNotice?: ReactNode; entrySheet?: boolean } = {},
) {
  return (
    <QueryClientProvider client={queryClient}>
      <VoiceSettingsProvider>
        <TooltipProvider>
          <MemoryRouter>
            <ProjectProvider>
              <SessionProvider>
                <ChatModelProvider agentId="main">
                  <Chat running={running} messages={messages}>
                    <Thread placeholder="Write to Assistant..." emptyNotice={emptyNotice} entrySheet={entrySheet} />
                  </Chat>
                </ChatModelProvider>
              </SessionProvider>
            </ProjectProvider>
          </MemoryRouter>
        </TooltipProvider>
      </VoiceSettingsProvider>
    </QueryClientProvider>
  );
}

/** Every ResizeObserver the page makes, so the test can fire the ones that watch an element. */
const observers: { callback: ResizeObserverCallback; targets: Element[] }[] = [];
class CapturingResizeObserver {
  private readonly entry: { callback: ResizeObserverCallback; targets: Element[] };
  constructor(callback: ResizeObserverCallback) {
    this.entry = { callback, targets: [] };
    observers.push(this.entry);
  }
  observe(target: Element) {
    this.entry.targets.push(target);
  }
  unobserve() {}
  disconnect() {
    this.entry.targets = [];
  }
}
const resized = (element: Element) =>
  act(() => {
    for (const o of observers) if (o.targets.includes(element)) o.callback([], o as unknown as ResizeObserver);
  });

/** jsdom 20 has no DOMRect constructor: the rect as `getBoundingClientRect` returns it. */
const rect = (top: number, height: number, width = 720): DOMRect =>
  ({ x: 0, y: top, left: 0, top, width, height, right: width, bottom: top + height, toJSON: () => ({}) }) as DOMRect;

const VIEW = 600;

/**
 * The opened chat: the transcript viewport 600 px tall at the top of the page over `height` px of content, and a
 * card in the reply (the latest turn) that has drawn its placeholder. The scroll range clamps as a browser's does.
 */
async function openChat({ running = false } = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(tree(queryClient, running));
  /** The thread's run state changes, as the runtime reports it. */
  const runs = (next: boolean) => view.rerender(tree(queryClient, next));
  const spacer = view.container.querySelector<HTMLElement>("[data-thread-spacer]");
  const viewport = spacer?.parentElement;
  const content = spacer?.previousElementSibling;
  if (!viewport || !content) throw new Error("no transcript viewport");
  const layout = { height: 1_000, top: 0 };
  Object.defineProperty(viewport, "clientHeight", { configurable: true, get: () => VIEW });
  Object.defineProperty(viewport, "scrollHeight", { configurable: true, get: () => layout.height });
  Object.defineProperty(viewport, "scrollTop", {
    configurable: true,
    get: () => layout.top,
    set: (value: number) => {
      layout.top = Math.max(0, Math.min(value, layout.height - VIEW));
    },
  });
  viewport.scrollTo = ((options: ScrollToOptions) => {
    if (typeof options?.top === "number") viewport.scrollTop = options.top;
  }) as typeof viewport.scrollTo;
  vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue(rect(0, VIEW));

  const reply = viewport.querySelector<HTMLElement>('[data-message-id="a1"]');
  if (!reply) throw new Error("no reply row");
  vi.spyOn(reply, "getBoundingClientRect").mockReturnValue(rect(100, 400));
  const card = document.createElement("div");
  card.setAttribute(HOLD_REPLY_START, "");
  reply.appendChild(card);
  const cardBox = vi.spyOn(card, "getBoundingClientRect").mockReturnValue(rect(300, 96));

  // The settle loop pins the bottom and reveals the transcript once its height holds still.
  await waitFor(() => expect(content.className).toContain("chat-thread-reveal"));
  expect(viewport.scrollTop).toBe(layout.height - VIEW);
  // The follow's first look at the card: its placeholder, which is not growth.
  resized(content);

  /** The card's record came in: it grows from its placeholder by `by` px, and the content with it. */
  const cardDraws = (by: number) => {
    layout.height += by;
    cardBox.mockReturnValue(rect(300, 96 + by));
    resized(content);
  };
  const gap = () => layout.height - layout.top - VIEW;
  return { viewport, content, cardDraws, gap, runs, layout };
}

/** An Inbox entry with no replies yet: its card is `emptyNotice` inside an `entrySheet` thread. */
async function openEntryWithoutReplies() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    tree(queryClient, false, {
      messages: [],
      entrySheet: true,
      emptyNotice: <div data-testid="entry-card">Long entry card</div>,
    }),
  );
  const spacer = view.container.querySelector<HTMLElement>("[data-thread-spacer]");
  const viewport = spacer?.parentElement;
  const content = spacer?.previousElementSibling;
  if (!viewport || !content) throw new Error("no transcript viewport");
  const layout = { height: 1_200, top: 0 };
  Object.defineProperty(viewport, "clientHeight", { configurable: true, get: () => VIEW });
  Object.defineProperty(viewport, "scrollHeight", { configurable: true, get: () => layout.height });
  Object.defineProperty(viewport, "scrollTop", {
    configurable: true,
    get: () => layout.top,
    set: (value: number) => {
      layout.top = Math.max(0, Math.min(value, layout.height - VIEW));
    },
  });
  viewport.scrollTo = ((options: ScrollToOptions) => {
    if (typeof options?.top === "number") viewport.scrollTop = options.top;
  }) as typeof viewport.scrollTo;
  vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue(rect(0, VIEW));

  await waitFor(() => expect(content.className).toContain("chat-thread-reveal"));
  expect(viewport.scrollTop).toBe(layout.height - VIEW);
  resized(content);

  const grow = (by: number) => {
    layout.height += by;
    resized(content);
  };
  const gap = () => layout.height - layout.top - VIEW;
  return { viewport, content, grow, gap, layout };
}

beforeEach(() => {
  observers.length = 0;
  vi.stubGlobal("ResizeObserver", CapturingResizeObserver);
  // jsdom draws no canvas; the working animation behind the composer (CubeSwarm) copes with a missing context.
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("opening a chat", () => {
  it("lands at the bottom when a card in the latest turn draws after the reveal", async () => {
    const { cardDraws, gap } = await openChat();
    // 1,000 px taller than its placeholder: following carries the reply's start off the top, which a live reply
    // would hold. On opening the chat it is followed.
    cardDraws(1_000);
    expect(gap()).toBe(0);
    // And again for a second late growth (an image in the card, the answered tag).
    cardDraws(400);
    expect(gap()).toBe(0);
  });

  it("lands at the bottom when a run was already going as the chat opened", async () => {
    const { cardDraws, gap } = await openChat({ running: true });
    cardDraws(1_000);
    expect(gap()).toBe(0);
  });

  it("holds the reply's start for a card that draws once a run has started on screen", async () => {
    const { cardDraws, gap, runs } = await openChat();
    runs(true);
    // The runtime reports the run a tick later; the composer's Stop shows once the thread has it.
    await screen.findByRole("button", { name: "Stop reply" });
    cardDraws(1_000);
    // The view stays where it was: the reply's start in view, the card's end below.
    expect(gap()).toBe(1_000);
  });

  it("holds the reply's start once the person has pressed in the transcript", async () => {
    const { cardDraws, gap, content } = await openChat();
    fireEvent.pointerDown(content);
    cardDraws(1_000);
    expect(gap()).toBe(1_000);
  });

  it("holds the reply's start once the person has turned the wheel over the transcript", async () => {
    const { cardDraws, gap, viewport } = await openChat();
    fireEvent.wheel(viewport, { deltaY: 40 });
    cardDraws(1_000);
    expect(gap()).toBe(1_000);
  });
});

describe("an Inbox entry without replies", () => {
  it("opens at its end and follows late text or pictures drawing into the card", async () => {
    const { content, grow, gap } = await openEntryWithoutReplies();
    expect(content.querySelector('[data-testid="entry-card"]')).not.toBeNull();
    expect(gap()).toBe(0);
    grow(400);
    expect(gap()).toBe(0);
    grow(300);
    expect(gap()).toBe(0);
  });

  it("holds the reader's place once scrolled up", async () => {
    const { viewport, grow, layout } = await openEntryWithoutReplies();
    fireEvent.wheel(viewport, { deltaY: -400 });
    viewport.scrollTop = 100;
    fireEvent.scroll(viewport);
    grow(400);
    expect(layout.top).toBe(100);
  });
});
