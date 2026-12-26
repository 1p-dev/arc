/** @vitest-environment jsdom */
/**
 * Older history coming in above the reader, in the real Thread (prepend-anchor.tsx holds the rows in the commit; the
 * Thread's content resize callback holds them once more and then follows or keeps the reader's place). jsdom lays
 * nothing out, so the test lays out the transcript as Chrome does: the top room, the top-level rows and the bottom
 * spacer one under the other, the content box around the rows, a whole-pixel scrollTop clamped to the range, and a
 * scrollHeight never under the view. A top room with an auto top margin (`mt-auto`) takes the view's free space above
 * the rows, as a flex column gives it.
 * The browser's frame is driven by hand: the commit, then what happens before the frame's resize callbacks (rows
 * changing shape, the reader's scroll event), then the content's resize callback. Animation frames are too: the hold
 * settles itself two frames after the commit, and on jsdom's own 16 ms timer a busy machine let those pass in between.
 */
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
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
import { keepInPlace } from "@/lib/keep-in-place";
import { writeOwnHeight } from "@/lib/self-moving-height";

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));

/** Whether the chat has older history than its rows: the message window's answer, set per test. */
const window_ = vi.hoisted(() => ({ hasOlder: false }));
vi.mock("@/components/assistant-ui/AgentRuntimeProvider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/assistant-ui/AgentRuntimeProvider")>();
  return {
    ...actual,
    useMessageWindow: () => ({ ...actual.useMessageWindow(), hasOlder: window_.hasOlder, loadOlder: async () => false }),
  };
});

const AT = new Date(Date.now() - 5 * 60_000);

/** A durable row covering the given transcript seqs, keyed on the first as the converter keys it. */
function entry(role: "user" | "assistant", seqs: number[]): ThreadMessageLike {
  return {
    id: `msg-seq-${seqs[0]}`,
    role,
    content: [{ type: "text", text: `entry ${seqs[0]}` }],
    createdAt: AT,
    metadata: { custom: { transcriptSeqs: seqs } },
    ...(role === "assistant" ? { status: { type: "complete" as const, reason: "stop" as const } } : {}),
  };
}

function Chat({ children, messages }: { children: ReactNode; messages: ThreadMessageLike[] }) {
  const runtime = useExternalStoreRuntime({
    messages,
    isRunning: false,
    convertMessage: (m: ThreadMessageLike) => m,
    onNew: async () => {},
  });
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <AudioRecordingProvider onSendAudio={async () => {}} onSendAudioChunk={async () => {}}>
        {children}
      </AudioRecordingProvider>
    </AssistantRuntimeProvider>
  );
}

function tree(queryClient: QueryClient, messages: ThreadMessageLike[]) {
  return (
    <QueryClientProvider client={queryClient}>
      <VoiceSettingsProvider>
        <TooltipProvider>
          <MemoryRouter>
            <ProjectProvider>
              <SessionProvider>
                <ChatModelProvider agentId="main">
                  <Chat messages={messages}>
                    <Thread placeholder="Write to Mai..." />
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
/** The animation frame callbacks waiting for the next frame, by id. Only `frames` runs them. */
const waiting = new Map<number, FrameRequestCallback>();
let lastFrameId = 0;
/** `n` animation frames pass, with no resize callback among them. */
const frames = async (n: number) => {
  for (let i = 0; i < n; i += 1) {
    await act(async () => {
      // What a frame's callbacks ask for comes in the next frame. One may also cancel another of its own frame.
      for (const id of [...waiting.keys()]) {
        const callback = waiting.get(id);
        waiting.delete(id);
        callback?.(performance.now());
      }
      // Timers and what React has scheduled get their turn between frames.
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
};

/** jsdom 20 has no DOMRect constructor: the rect as `getBoundingClientRect` returns it. */
const rect = (top: number, height: number, width = 720): DOMRect =>
  ({ x: 0, y: top, left: 0, top, width, height, right: width, bottom: top + height, toJSON: () => ({}) }) as DOMRect;

const VIEW = 600;
const ROW = "[data-message-id]";
const LAID_OUT = `[data-thread-top-room], ${ROW}, [data-thread-spacer]`;

/**
 * Opens the chat on `opening`, laid out from `heights` (by message id), and waits for the reveal. `land` swaps the
 * runtime's messages, as a page of older history does.
 */
async function openChat(opening: ThreadMessageLike[], heights: Map<string, number>) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(tree(queryClient, opening));
  // The runtime hands the thread its new messages a microtask after the render, so the commit that brings the rows
  // in comes once that is flushed; no frame passes.
  const land = async (messages: ThreadMessageLike[]) => {
    view.rerender(tree(queryClient, messages));
    await act(async () => {});
  };
  const spacer = view.container.querySelector<HTMLElement>("[data-thread-spacer]");
  const viewport = spacer?.parentElement;
  const content = spacer?.previousElementSibling;
  if (!viewport || !content) throw new Error("no transcript viewport");

  const topLevel = (element: HTMLElement) => {
    if (!element.matches(ROW)) return true;
    const parentRow = element.parentElement?.closest(ROW);
    return !(parentRow && viewport.contains(parentRow));
  };
  const laidOut = () => [...viewport.querySelectorAll<HTMLElement>(LAID_OUT)].filter(topLevel);
  const heightOf = (element: HTMLElement) =>
    element.matches(ROW) ? (heights.get(element.dataset.messageId ?? "") ?? 0) : Number.parseFloat(element.style.height) || 0;
  const contentHeight = () => laidOut().reduce((sum, element) => sum + heightOf(element), 0);
  const scrollHeight = () => Math.max(VIEW, Math.round(contentHeight()));
  /** The free space above the rows: the top room's auto margin, else nothing. */
  const freeAbove = () =>
    viewport.querySelector("[data-thread-top-room]")?.classList.contains("mt-auto") ? Math.max(0, VIEW - contentHeight()) : 0;
  let scrollTop = 0;
  Object.defineProperty(viewport, "clientHeight", { configurable: true, get: () => VIEW });
  Object.defineProperty(viewport, "scrollHeight", { configurable: true, get: scrollHeight });
  Object.defineProperty(viewport, "scrollTop", {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => {
      scrollTop = Math.max(0, Math.min(Math.round(value), scrollHeight() - VIEW));
    },
  });
  viewport.scrollTo = ((options: ScrollToOptions) => {
    if (typeof options?.top === "number") viewport.scrollTop = options.top;
  }) as typeof viewport.scrollTo;
  vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue(rect(0, VIEW));
  const original = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this === content) {
      // The rows' box: from the first row's top, as tall as the rows.
      let top = freeAbove() - scrollTop;
      let height = 0;
      for (const element of laidOut()) {
        if (element.matches(ROW)) height += heightOf(element);
        else if (height === 0) top += heightOf(element);
      }
      return rect(top, height);
    }
    if (this === viewport || !viewport.contains(this) || !this.matches(LAID_OUT)) return original.call(this);
    let top = freeAbove() - scrollTop;
    for (const element of laidOut()) {
      if (element === this) return rect(top, heightOf(element));
      top += heightOf(element);
    }
    return original.call(this);
  });

  const giveUpAt = Date.now() + 10_000;
  while (!content.className.includes("chat-thread-reveal") && Date.now() < giveUpAt) await frames(1);
  expect(content.className).toContain("chat-thread-reveal");
  // The follow's first look at the content.
  resized(content);
  const topOf = (id: string) => viewport.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!.getBoundingClientRect().top;
  /** The reader scrolls: their input, then the scroll event. */
  const readerScrolls = (to: number) => {
    fireEvent.wheel(viewport, { deltaY: to - viewport.scrollTop });
    viewport.scrollTop = to;
    fireEvent.scroll(viewport);
  };
  /** The range shrank under scrollTop: the browser clamps it to the end, and the clamp fires a scroll event. */
  const browserClamps = () => {
    const before = viewport.scrollTop;
    viewport.scrollTop = before;
    if (viewport.scrollTop !== before) fireEvent.scroll(viewport);
  };
  return { viewport, content, spacer, land, topOf, readerScrolls, browserClamps };
}

beforeEach(() => {
  window_.hasOlder = false;
  observers.length = 0;
  vi.stubGlobal("ResizeObserver", CapturingResizeObserver);
  waiting.clear();
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    lastFrameId += 1;
    waiting.set(lastFrameId, callback);
    return lastFrameId;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => void waiting.delete(id));
  // jsdom draws no canvas; what draws on one behind the composer copes with a missing context.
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

describe("a frame in which something in the thread held its place", () => {
  const opening = () => [entry("user", [10]), entry("assistant", [11])];

  /** A chat at its end, its last reply holding a box of 30 px that closes by its own height. */
  async function atEnd() {
    const heights = new Map<string, number>([
      ["msg-seq-10", 300],
      ["msg-seq-11", 900],
    ]);
    const chat = await openChat(opening(), heights);
    const { viewport } = chat;
    // The class that makes it scroll has no style in jsdom.
    viewport.style.overflowY = "auto";
    const box = document.createElement("div");
    box.style.height = "30px";
    Object.defineProperty(box, "offsetHeight", { configurable: true, get: () => Number.parseFloat(box.style.height) || 0 });
    viewport.querySelector('[data-message-id="msg-seq-11"]')!.append(box);
    viewport.scrollTop = viewport.scrollHeight;
    const fromEnd = () => viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
    expect(fromEnd()).toBe(0);
    return { ...chat, heights, box, fromEnd };
  }

  it("follows what grew in a frame of a box closing by its own height", async () => {
    const { content, heights, box, fromEnd } = await atEnd();
    writeOwnHeight(box, "20px", true);
    keepInPlace(box, box.getBoundingClientRect().top);
    // The box took 10 px off the reply and the saved reply is 120 px taller.
    heights.set("msg-seq-11", 900 - 10 + 120);
    resized(content);
    expect(fromEnd()).toBe(0);
  });

  it("leaves a tab switch in a card alone", async () => {
    const { content, heights, box, viewport } = await atEnd();
    const before = viewport.scrollTop;
    keepInPlace(box, box.getBoundingClientRect().top);
    heights.set("msg-seq-11", 1_020);
    resized(content);
    expect(viewport.scrollTop).toBe(before);
  });

  it("leaves a tab switch alone for a reader further up, whose block moved with it", async () => {
    const { content, heights, box, viewport, readerScrolls } = await atEnd();
    readerScrolls(350);
    keepInPlace(box, box.getBoundingClientRect().top);
    heights.set("msg-seq-10", 340);
    resized(content);
    expect(viewport.scrollTop).toBe(350);
  });

  it("keeps a reader further up in place in a frame of a box closing by its own height", async () => {
    const { content, heights, box, viewport, readerScrolls } = await atEnd();
    readerScrolls(350);
    writeOwnHeight(box, "20px", true);
    keepInPlace(box, box.getBoundingClientRect().top);
    // What stands above the reader grew by 40 px in that frame.
    heights.set("msg-seq-10", 340);
    resized(content);
    expect(viewport.scrollTop).toBe(390);
  });
});

describe("older history coming in above the reader, in the Thread", () => {
  it("keeps a scroll the reader made between the commit and the frame's resize, and their place after it", async () => {
    // The review of 2026-10-13 on a2a-42a207ea, with real wheel input: the resize callback's hold took back the
    // reader's 40 px scroll of that frame, and left the reader's anchor where the rows were before they changed
    // shape, so a 50 px block appended below three seconds later jumped the view by 4,282 px.
    const opening = [entry("user", [10]), entry("assistant", [11]), entry("user", [12]), entry("assistant", [13]), entry("user", [14]), entry("assistant", [15])];
    const heights = new Map<string, number>([
      ["msg-seq-10", 300.375],
      ["msg-seq-11", 183],
      ["msg-seq-12", 111.375],
      ["msg-seq-13", 394.25],
      ["msg-seq-14", 250],
      ["msg-seq-15", 2_400.5],
    ]);
    const { content, land, topOf, readerScrolls, viewport } = await openChat(opening, heights);
    const ids = [...heights.keys()];
    readerScrolls(500);
    const before = ids.map(topOf);

    // A page of older history lands: held in the commit.
    heights.set("msg-seq-1", 2_000.203125);
    heights.set("msg-seq-2", 1_236.140625);
    await land([entry("user", [1]), entry("assistant", [2]), ...opening]);
    expect(topOf("msg-seq-1")).toBeLessThan(0);
    expect(ids.map(topOf)).toEqual(before);
    const held = viewport.scrollTop;

    // Before the frame's resize callbacks: the older rows change shape, and the reader scrolls 40 px on.
    heights.set("msg-seq-2", 300);
    readerScrolls(held + 40);
    resized(content);
    expect(ids.map(topOf)).toEqual(before.map((top) => top - 40));

    // Later, 50 px more under the last row: nothing on screen moves.
    heights.set("msg-seq-15", 2_450.5);
    resized(content);
    expect(ids.map(topOf)).toEqual(before.map((top) => top - 40));
  });

  it("keeps a reader who had scrolled up where they were when rows of the page shrink after the commit and the range is clamped", async () => {
    // The review of 2026-10-13 on a2a-42a207ea at 1440, 3/3 with a still reader: 440 px up from the end, a page
    // landed, its long a2a and teammate messages folded 1,859 px after the commit, and the browser clamped the held
    // scrollTop to the end. The clamp's scroll event re-armed the follow, the resize callback read it, put the view
    // back and then pinned it to the bottom: the reader was thrown 440 px down, the follow on again.
    const opening = [entry("user", [10]), entry("assistant", [11]), entry("user", [12]), entry("assistant", [13]), entry("user", [14]), entry("assistant", [15])];
    const heights = new Map<string, number>([
      ["msg-seq-10", 300.375],
      ["msg-seq-11", 183],
      ["msg-seq-12", 111.375],
      ["msg-seq-13", 394.25],
      ["msg-seq-14", 250],
      ["msg-seq-15", 2_400.5],
    ]);
    const { browserClamps, content, land, topOf, readerScrolls, viewport } = await openChat(opening, heights);
    const ids = [...heights.keys()];
    readerScrolls(viewport.scrollHeight - viewport.clientHeight - 440);
    const before = ids.map(topOf);

    heights.set("msg-seq-1", 2_000.203125);
    heights.set("msg-seq-2", 1_236.140625);
    await land([entry("user", [1]), entry("assistant", [2]), ...opening]);
    expect(ids.map(topOf)).toEqual(before);

    // Before the frame's resize callbacks: the page's long message folds by more than the reader's 440 px from the
    // end, and the browser clamps the held scrollTop to the end of the shorter range.
    heights.set("msg-seq-2", 300);
    browserClamps();
    expect(viewport.scrollTop).toBe(viewport.scrollHeight - viewport.clientHeight);
    resized(content);
    expect(ids.map(topOf)).toEqual(before);
    // The hold's own scroll event, then 50 px more under the last row: the follow stayed off, nothing moves.
    fireEvent.scroll(viewport);
    heights.set("msg-seq-15", 2_450.5);
    resized(content);
    expect(ids.map(topOf)).toEqual(before);
  });

  it("keeps a reader who had scrolled up where they were when rows of the page shrink after the hold has settled", async () => {
    // The review of 2026-10-13 on a2a-42a207ea at 1440: the same fold, injected 60 ms and 400 ms after the commit,
    // once the hold had settled. The browser clamped scrollTop 5812 to 4752; the clamp's scroll event came first in
    // the frame and re-armed the follow, and the resize callback pinned the reader to the bottom, 440 px from where
    // they were reading.
    const opening = [entry("user", [10]), entry("assistant", [11]), entry("user", [12]), entry("assistant", [13]), entry("user", [14]), entry("assistant", [15])];
    const heights = new Map<string, number>([
      ["msg-seq-10", 300.375],
      ["msg-seq-11", 183],
      ["msg-seq-12", 111.375],
      ["msg-seq-13", 394.25],
      ["msg-seq-14", 250],
      ["msg-seq-15", 2_400.5],
    ]);
    const { browserClamps, content, land, topOf, readerScrolls, viewport } = await openChat(opening, heights);
    const ids = [...heights.keys()];
    const fromEnd = () => viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
    readerScrolls(viewport.scrollHeight - viewport.clientHeight - 440);
    const before = ids.map(topOf);

    heights.set("msg-seq-1", 2_000.203125);
    heights.set("msg-seq-2", 1_236.140625);
    await land([entry("user", [1]), entry("assistant", [2]), ...opening]);
    fireEvent.scroll(viewport);
    resized(content);
    await frames(3);
    expect(ids.map(topOf)).toEqual(before);
    expect(fromEnd()).toBe(440);

    // Later: the page's long message folds, 936 px, more than the 440 px below the view, and the clamp's scroll
    // event comes before the frame's resize callback.
    heights.set("msg-seq-2", 300.140625);
    browserClamps();
    expect(fromEnd()).toBe(0);
    resized(content);
    expect(ids.map(topOf)).toEqual(before);
    expect(fromEnd()).toBe(440);
    // The resize callback's own scroll event, then 50 px more under the last row: the follow stayed off.
    fireEvent.scroll(viewport);
    heights.set("msg-seq-15", 2_450.5);
    resized(content);
    expect(ids.map(topOf)).toEqual(before);
  });

  it("keeps a scroll the reader made while a hold that no resize settled was pending", async () => {
    // The review of 2026-10-13: older records merged into the first row gave it a new id at the same height, so the
    // insertion changed no height and no resize callback settled the hold. onScroll let the reader's 40 px scroll
    // pass while the hold was pending, the hold lapsed, and the next resize put back the anchor from before that
    // scroll: the rows came back to -200 where -160 was right.
    const opening = [entry("user", [10]), entry("assistant", [11]), entry("user", [12]), entry("assistant", [13]), entry("user", [14]), entry("assistant", [15])];
    const heights = new Map<string, number>([
      ["msg-seq-10", 300],
      ["msg-seq-11", 183],
      ["msg-seq-12", 111],
      ["msg-seq-13", 394],
      ["msg-seq-14", 250],
      ["msg-seq-15", 2_400],
    ]);
    const { content, land, topOf, readerScrolls, viewport } = await openChat(opening, heights);
    readerScrolls(500);
    const below = ["msg-seq-11", "msg-seq-12", "msg-seq-13", "msg-seq-14"];
    const before = below.map(topOf);

    heights.set("msg-seq-5", 300);
    await land([entry("user", [5, 10]), ...opening.slice(1)]);
    expect(viewport.querySelector('[data-message-id="msg-seq-5"]')).not.toBeNull();
    expect(below.map(topOf)).toEqual(before);

    // The reader scrolls 40 px up while the hold is pending; no resize comes, and the hold settles itself.
    readerScrolls(460);
    await frames(3);
    expect(below.map(topOf)).toEqual(before.map((top) => top + 40));

    // Later, 50 px more under the last row: nothing on screen moves.
    heights.set("msg-seq-15", 2_450);
    resized(content);
    expect(below.map(topOf)).toEqual(before.map((top) => top + 40));
  });

  it("keeps the reader's place when rows above them grow before their scroll event", async () => {
    // The review of 2026-10-13 on 342aa2c2 at 390, 3/3: while the reader flung up through the page just loaded, two
    // pictures in it grew 319.5 px each in one long task. The next scroll event took that layout as the reader's
    // place, the resize callback found nothing to put back, and the rows on screen jumped 639 px.
    const opening = [entry("user", [10]), entry("assistant", [11]), entry("user", [12]), entry("assistant", [13]), entry("user", [14]), entry("assistant", [15])];
    const heights = new Map<string, number>([
      ["msg-seq-10", 300],
      ["msg-seq-11", 183],
      ["msg-seq-12", 111],
      ["msg-seq-13", 394],
      ["msg-seq-14", 250],
      ["msg-seq-15", 2_400],
    ]);
    const { content, topOf, readerScrolls } = await openChat(opening, heights);
    readerScrolls(500);
    const below = ["msg-seq-11", "msg-seq-12", "msg-seq-13", "msg-seq-14"];
    const before = below.map(topOf);

    // A picture above the reader draws, and before the frame's resize callbacks the reader scrolls 40 px up.
    heights.set("msg-seq-10", 620);
    readerScrolls(460);
    resized(content);
    // The reader's 40 px stands, and the picture's 320 px is put back.
    expect(below.map(topOf)).toEqual(before.map((top) => top + 40));

    // Their next scroll, 20 px down with nothing changing shape, is theirs alone.
    readerScrolls(800);
    resized(content);
    expect(below.map(topOf)).toEqual(before.map((top) => top + 20));
  });

  it("holds the one row of a chat that did not fill the view as its prompt comes in above it under an older id", async () => {
    // 8885b3a2 at 1440, the review of 2026-10-13: the reply the opening page ended on took in its own earlier
    // entries and came back as msg-seq-43 under its prompt. The hold never ran, the range was too short to hold the
    // row by anyway, and the one row on screen moved down 163.5 px.
    const heights = new Map<string, number>([["msg-seq-121", 450]]);
    const { content, land, topOf, spacer } = await openChat([entry("assistant", [121, 125])], heights);
    const topBefore = topOf("msg-seq-121");

    heights.set("msg-seq-42", 188.5);
    heights.set("msg-seq-43", 450);
    await land([entry("user", [42]), entry("assistant", [43, 80, 121, 125])]);
    expect(topOf("msg-seq-43")).toBe(topBefore);
    // The room under the row is what was empty under it before, and the last row's new id did not take it away.
    expect(Number.parseFloat(spacer!.style.height)).toBe(150);

    resized(content);
    expect(topOf("msg-seq-43")).toBe(topBefore);
  });

  it("holds the reply, not the row its element was handed to, when the row above it has the same role", async () => {
    // 8885b3a2 at 390, live: the row keys hand the vanished reply's key to the new first row of the same role, so the
    // reply's element came back as the 34 px row above it, and the hold measured on it scrolled 1,174 px the wrong way
    // in the commit. Only the pin to the bottom in the frame's resize callback hid it, and only because the chat was
    // still landing.
    const heights = new Map<string, number>([["msg-seq-121", 1_208.5625]]);
    const { viewport, land, topOf } = await openChat([entry("assistant", [121, 140])], heights);
    const topBefore = topOf("msg-seq-121");
    const atEnd = viewport.scrollTop;

    heights.set("msg-seq-24", 34);
    heights.set("msg-seq-43", 1_208.5625);
    await land([entry("assistant", [24]), entry("assistant", [43, 80, 121, 140])]);
    // In the commit, before any resize callback: held by the reply itself.
    expect(topOf("msg-seq-43")).toBe(topBefore);
    expect(viewport.scrollTop).toBe(atEnd + 34);
  });

  it("keeps a reader who had scrolled up where they were as team messages above them fold shut", async () => {
    const opening = [entry("user", [10]), entry("assistant", [11]), entry("user", [12]), entry("assistant", [13]), entry("user", [14]), entry("assistant", [15])];
    const heights = new Map<string, number>([
      ["msg-seq-10", 300],
      ["msg-seq-11", 180.5],
      ["msg-seq-12", 220.25],
      ["msg-seq-13", 394.25],
      ["msg-seq-14", 700],
      ["msg-seq-15", 2_400.5],
    ]);
    const { content, topOf, readerScrolls } = await openChat(opening, heights);
    readerScrolls(1_100);
    const before = ["msg-seq-14", "msg-seq-15"].map(topOf);

    // Two messages of the run above the reader's line leave the layout in one frame.
    heights.set("msg-seq-11", 0);
    heights.set("msg-seq-12", 0);
    resized(content);
    // Chrome puts scrollTop on whole pixels, so half a pixel is the nearest it can be.
    ["msg-seq-14", "msg-seq-15"].map(topOf).forEach((top, i) => expect(Math.abs(top - before[i])).toBeLessThanOrEqual(0.5));
  });

  it("opens a chat with older history at its end, just above the composer, as older pages come in after the reveal", async () => {
    // the operator's ARC Local chat, 16 Dec 2026: its opening page was mostly rows that draw nothing or one line (silent
    // turns, tool-only steps, system and team-chat rows), so it did not fill the view and showed at the top of it.
    // The older pages that came in after the reveal were held with room under the last message, the room stayed, and
    // the chat opened with its end high and a gap above the composer that grew as its latest rows hid more.
    window_.hasOlder = true;
    const opening = [entry("user", [100]), entry("assistant", [101])];
    const heights = new Map<string, number>([
      ["msg-seq-100", 60],
      ["msg-seq-101", 140.5],
    ]);
    const { content, land, spacer, topOf, viewport } = await openChat(opening, heights);
    const endOf = () => topOf("msg-seq-101") + heights.get("msg-seq-101")!;
    // The newest message sits at the foot of the view, not at its top.
    expect(endOf()).toBe(VIEW);

    // Older pages come in, one after another, and the follow takes each frame's resize.
    let rows = opening;
    for (const first of [80, 60, 40]) {
      heights.set(`msg-seq-${first}`, 150.25);
      heights.set(`msg-seq-${first + 1}`, 120);
      rows = [entry("user", [first]), entry("assistant", [first + 1]), ...rows];
      const before = topOf("msg-seq-100");
      await land(rows);
      // Nothing on screen moved as the page came in.
      expect(topOf("msg-seq-100")).toBe(before);
      resized(content);
      expect(endOf()).toBe(VIEW);
    }
    // No room was made under the last message, and the chat is at its end.
    expect(spacer!.style.height).toBe("");
    expect(viewport.scrollTop).toBe(viewport.scrollHeight - viewport.clientHeight);
  });
});
