/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { AssistantRuntimeProvider, useExternalStoreRuntime, type ThreadMessageLike } from "@assistant-ui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Thread from "@/components/assistant-ui/thread";
import { ProgressLog, ProgressLogToggle } from "@/components/assistant-ui/thread/ProgressLog";
import {
  PROGRESS_LOG_CLOSE_FOOTER_GAP_PX,
  PROGRESS_LOG_TOP_GAP_PX,
  deriveProgressLogCloseScrollTarget,
  deriveProgressLogScrollState,
} from "@/components/assistant-ui/thread/progress-log-scroll";
import { captureThreadReaderAnchor, getThreadReaderAnchorAdjustment } from "@/components/assistant-ui/thread/thread-navigation";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AudioRecordingProvider } from "@/contexts/AudioRecordingContext";
import { ChatModelProvider } from "@/contexts/ChatModelContext";
import { ProjectProvider } from "@/contexts/ProjectContext";
import { SessionProvider } from "@/contexts/SessionContext";
import { VoiceSettingsProvider } from "@/contexts/VoiceSettingsContext";
import { keepInPlace } from "@/lib/keep-in-place";
import type { ProgressEntry } from "@/lib/progress-entries";

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));

const rect = (top: number, height: number, left = 0, width = 680): DOMRect =>
  ({
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  }) as DOMRect;

function sampleEntries(): ProgressEntry[] {
  return [
    {
      id: "thought-1",
      kind: "thinking",
      label: "Thinking",
      text: "Checking [release notes](https://example.com/notes) and **comparing** options.",
      status: "done",
    },
    {
      id: "note-1",
      kind: "note",
      label: "Comparing controllers for the layout",
      status: "done",
    },
    {
      id: "tool-1",
      kind: "tool",
      label: "Reading file · config.json",
      verb: "Reading file",
      hint: { kind: "file", text: "config.json" },
      status: "done",
      tool: {
        toolName: "read",
        args: { path: "config.json" },
        result: "line\n".repeat(40),
      },
    },
    {
      id: "tool-plain",
      kind: "tool",
      label: "Finished background sync",
      status: "done",
    },
    {
      id: "console-1",
      kind: "tool",
      label: "Running command · git status",
      status: "done",
      tool: {
        toolName: "exec",
        inlineDetail: true,
      },
    },
  ];
}

function makeLongEntries(count = 20): ProgressEntry[] {
  return Array.from({ length: count }, (_, i) =>
    i % 4 === 0
      ? {
          id: `thought-${i}`,
          kind: "thinking" as const,
          label: "Thinking",
          text: `Thought ${i + 1}: reviewing section ${i + 1} before making edits.`,
          status: "done" as const,
        }
      : i % 4 === 1
        ? {
            id: `note-${i}`,
            kind: "note" as const,
            label: `Progress note ${i + 1} on the current run`,
            status: "done" as const,
          }
        : {
            id: `tool-${i}`,
            kind: "tool" as const,
            label: `Reading file · part-${i + 1}.ts`,
            verb: "Reading file",
            hint: { kind: "file" as const, text: `part-${i + 1}.ts` },
            status: "done" as const,
            tool: { toolName: "read", args: { path: `part-${i + 1}.ts` }, result: `content ${i + 1}` },
          },
  );
}

beforeEach(() => {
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

describe("progress log scroll geometry helpers", () => {
  it("hides the up-arrow on short panels and shows it on long panels only while the top is out of view", () => {
    expect(
      deriveProgressLogScrollState({
        viewportTop: 0,
        viewportHeight: 660,
        panelTop: -60,
        panelBottom: 120,
        rowsHeight: 140,
      }),
    ).toEqual({ reserveArrowSlot: false, showScrollTop: false });

    expect(
      deriveProgressLogScrollState({
        viewportTop: 0,
        viewportHeight: 660,
        panelTop: 16,
        panelBottom: 1116,
        rowsHeight: 1050,
      }),
    ).toEqual({ reserveArrowSlot: true, showScrollTop: false });

    expect(
      deriveProgressLogScrollState({
        viewportTop: 0,
        viewportHeight: 660,
        panelTop: -320,
        panelBottom: 780,
        rowsHeight: 1050,
      }),
    ).toEqual({ reserveArrowSlot: true, showScrollTop: true });

    expect(
      deriveProgressLogScrollState({
        viewportTop: 0,
        viewportHeight: 660,
        panelTop: -1060,
        panelBottom: 40,
        rowsHeight: 1050,
      }),
    ).toEqual({ reserveArrowSlot: true, showScrollTop: false });
  });

  it("picks the enclosing reply when closing from far down, or the panel footer when reply prose is tall", () => {
    expect(
      deriveProgressLogCloseScrollTarget({
        panelTop: 20,
        messageTop: -40,
        viewportTop: 0,
        viewportHeight: 660,
      }),
    ).toBeNull();

    expect(
      deriveProgressLogCloseScrollTarget({
        panelTop: -500,
        messageTop: -650,
        viewportTop: 0,
        viewportHeight: 660,
      }),
    ).toEqual({ target: "message", topGapPx: PROGRESS_LOG_TOP_GAP_PX });

    expect(
      deriveProgressLogCloseScrollTarget({
        panelTop: -500,
        messageTop: -1400,
        viewportTop: 0,
        viewportHeight: 660,
      }),
    ).toEqual({ target: "panel", topGapPx: PROGRESS_LOG_CLOSE_FOOTER_GAP_PX });

    expect(
      deriveProgressLogCloseScrollTarget({
        panelTop: -500,
        messageTop: null,
        viewportTop: 0,
        viewportHeight: 660,
      }),
    ).toEqual({ target: "panel", topGapPx: PROGRESS_LOG_TOP_GAP_PX });
  });
});

describe("open steps panel press-anywhere-to-close", () => {
  it("closes on clicks on thoughts, notes, console rows, non-openable steps, tail and padding", () => {
    const entries = sampleEntries();
    const clickTargets = [
      () => screen.getByTestId("progress-thought"),
      () => screen.getByText("comparing"),
      () => screen.getByText("Comparing controllers for the layout"),
      () => screen.getByText("Finished background sync"),
      () => screen.getByText("Running command · git status"),
      () => screen.getByText("Writing"),
      () => screen.getByRole("region", { name: "What's happening" }),
    ];

    for (const pick of clickTargets) {
      const onClose = vi.fn();
      render(
        <ProgressLog
          id="log-close-any"
          open
          live
          onClose={onClose}
          entries={entries}
          tail={{ id: "tail:writing", kind: "thinking", label: "Writing", status: "running", transient: true }}
        />,
      );
      expect(screen.getByRole("region", { name: "What's happening" }).style.cursor).toBe("pointer");
      fireEvent.click(pick());
      expect(onClose).toHaveBeenCalledTimes(1);
      cleanup();
    }
  });

  it("keeps links, buttons, openable steps, header close once, and scrollbars on their own jobs", () => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn() } });
    const onClose = vi.fn();
    render(<ProgressLog id="log-own-jobs" open onClose={onClose} entries={sampleEntries()} />);

    // Link inside a thought keeps its own job.
    fireEvent.click(screen.getByRole("link", { name: "release notes" }));
    expect(onClose).not.toHaveBeenCalled();

    // Openable step toggles its detail without closing the panel.
    const stepButton = screen.getByRole("button", { name: /Reading file · config\.json/ });
    fireEvent.click(stepButton);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText("Args")).toBeInTheDocument();

    // Copy button inside the opened detail keeps its own job.
    const pre = screen.getByText("Result").parentElement?.querySelector("pre") as HTMLPreElement;
    const copyBtn = pre.parentElement?.querySelector("button") as HTMLButtonElement;
    fireEvent.click(copyBtn);
    expect(onClose).not.toHaveBeenCalled();

    // Clicking the native vertical scrollbar of the Result <pre> keeps its own job.
    pre.style.overflowY = "auto";
    Object.defineProperty(pre, "offsetWidth", { configurable: true, value: 400 });
    Object.defineProperty(pre, "clientWidth", { configurable: true, value: 384 });
    Object.defineProperty(pre, "clientLeft", { configurable: true, value: 1 });
    Object.defineProperty(pre, "offsetHeight", { configurable: true, value: 240 });
    Object.defineProperty(pre, "clientHeight", { configurable: true, value: 240 });
    pre.getBoundingClientRect = () => rect(100, 240, 20, 400);
    fireEvent.click(pre, { clientX: 412, clientY: 160, button: 0 });
    expect(onClose).not.toHaveBeenCalled();

    // Clicking the header button closes once (never double-fires toggle).
    fireEvent.click(screen.getByRole("button", { name: "Hide what happened" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("ignores text-selection drags and scrolling swipes", () => {
    const dispatchPointer = (type: string, target: Element, init: MouseEventInit) => {
      target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, ...init }));
    };

    const onClose = vi.fn();
    const { container } = render(
      <div data-testid="scroller" style={{ overflowY: "auto", height: "400px" }}>
        <ProgressLog id="log-drag-swipe" open onClose={onClose} entries={sampleEntries()} />
      </div>,
    );
    const scroller = screen.getByTestId("scroller");
    Object.defineProperty(scroller, "scrollTop", { configurable: true, writable: true, value: 100 });
    const note = screen.getByText("Comparing controllers for the layout");

    // Non-empty text selection at click time does not close.
    const selectionSpy = vi.spyOn(window, "getSelection").mockReturnValue({
      toString: () => "Comparing controllers",
    } as Selection);
    fireEvent.click(note);
    expect(onClose).not.toHaveBeenCalled();
    selectionSpy.mockReturnValue({ toString: () => "" } as Selection);

    // Drag gesture (> 8 px) does not close even if selection is empty.
    dispatchPointer("pointerdown", note, { button: 0, clientX: 40, clientY: 120 });
    dispatchPointer("pointermove", note, { clientX: 70, clientY: 124 });
    fireEvent.click(note, { button: 0, clientX: 70, clientY: 124 });
    expect(onClose).not.toHaveBeenCalled();

    // Swipe that scrolled the scroller does not close.
    dispatchPointer("pointerdown", note, { button: 0, clientX: 40, clientY: 200 });
    scroller.scrollTop = 148;
    fireEvent.click(note, { button: 0, clientX: 40, clientY: 200 });
    expect(onClose).not.toHaveBeenCalled();

    // Secondary button does not close.
    fireEvent.click(note, { button: 2 });
    expect(onClose).not.toHaveBeenCalled();

    // A clean tap closes.
    dispatchPointer("pointerdown", note, { button: 0, clientX: 40, clientY: 200 });
    fireEvent.click(note, { button: 0, clientX: 42, clientY: 201 });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(container.querySelector("[role='region']")).not.toBeNull();
  });
});

describe("open steps panel up-arrow button", () => {
  it("appears while the panel top is out of view, scrolls to the panel top without closing, and hides again", () => {
    const onClose = vi.fn();
    render(
      <div data-testid="scroller" style={{ overflowY: "auto", height: "600px" }}>
        <ProgressLog id="log-up-arrow" open onClose={onClose} entries={makeLongEntries(20)} />
      </div>,
    );

    const scroller = screen.getByTestId("scroller");
    const panel = screen.getByRole("region", { name: "What happened" });
    const rowsWrapper = panel.querySelector(".px-3.py-2")?.firstElementChild as HTMLElement;

    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 600 });
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 2400 });
    Object.defineProperty(scroller, "scrollTop", { configurable: true, writable: true, value: 0 });

    let panelTop = 20;
    const panelHeight = 1100;
    scroller.getBoundingClientRect = () => rect(0, 600);
    panel.getBoundingClientRect = () => rect(panelTop, panelHeight);
    rowsWrapper.getBoundingClientRect = () => rect(panelTop + 36, 1020);

    // Top is in view: slot is reserved for the long panel, button is hidden and out of tab order.
    act(() => {
      fireEvent.scroll(scroller);
    });
    const upButton = panel.querySelector<HTMLButtonElement>('button[aria-label="Scroll to top of steps"]');
    expect(upButton).not.toBeNull();
    expect(upButton).toHaveAttribute("aria-hidden", "true");
    expect(upButton).toHaveAttribute("tabindex", "-1");
    expect(panel.querySelector("[data-progress-log-scroll-top-slot]")).toHaveClass(
      "sticky",
      "bottom-[var(--thread-sticky-bottom,2rem)]",
    );

    // Scroll far down into the panel: top is out of view -> button becomes visible and focusable.
    scroller.scrollTop = 700;
    panelTop = -480;
    act(() => {
      fireEvent.scroll(scroller);
    });
    expect(upButton).toHaveAttribute("aria-hidden", "false");
    expect(upButton).toHaveAttribute("tabindex", "0");

    // Clicking the up-arrow scrolls to the panel top (16 px below viewport top) and does NOT close.
    upButton!.focus();
    fireEvent.click(upButton!);
    expect(onClose).not.toHaveBeenCalled();
    expect(scroller.scrollTop).toBe(700 + -480 - 0 - PROGRESS_LOG_TOP_GAP_PX);
    // Focus moved safely off the hiding up-arrow onto the panel header button.
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Hide what happened" }));

    // After the scroll event arrives at the new top, the up-arrow hides again.
    panelTop = PROGRESS_LOG_TOP_GAP_PX;
    act(() => {
      fireEvent.scroll(scroller);
    });
    expect(upButton).toHaveAttribute("aria-hidden", "true");
    expect(upButton).toHaveAttribute("tabindex", "-1");
  });
});

describe("thread reader anchor ignores inert/collapsing panels", () => {
  it("falls back to the message when the anchored block is inside an inert collapsing panel", () => {
    const viewport = document.createElement("div");
    const message = document.createElement("div");
    message.dataset.messageId = "m1";
    const collapse = document.createElement("div");
    const step = document.createElement("div");
    collapse.appendChild(step);
    message.appendChild(collapse);
    viewport.appendChild(message);
    document.body.appendChild(viewport);

    viewport.getBoundingClientRect = () => rect(0, 600);
    message.getBoundingClientRect = () => rect(16, 1200);
    collapse.getBoundingClientRect = () => rect(16, 1200);
    step.getBoundingClientRect = () => rect(16, 1200);

    const anchor = captureThreadReaderAnchor(viewport);
    expect(anchor).not.toBeNull();

    // Closing the panel marks the collapse wrapper inert and aria-hidden and shifts its inner content.
    collapse.setAttribute("inert", "");
    collapse.setAttribute("aria-hidden", "true");
    collapse.getBoundingClientRect = () => rect(46, 800);
    step.getBoundingClientRect = () => rect(46, 800);

    // Anchor ignores the inert panel and holds the message's own top (0 px adjustment).
    expect(getThreadReaderAnchorAdjustment(viewport, anchor!)).toBe(0);
    viewport.remove();
  });
});

describe("steps panel in a still-running Thread", () => {
  const AT = new Date(Date.now() - 60_000);

  function renderRunningThread(isRunning: boolean, messages: ThreadMessageLike[]) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    function Chat({ children }: { children: ReactNode }) {
      const runtime = useExternalStoreRuntime({
        messages,
        isRunning,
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
    return render(
      <QueryClientProvider client={queryClient}>
        <VoiceSettingsProvider>
          <TooltipProvider>
            <MemoryRouter>
              <ProjectProvider>
                <SessionProvider>
                  <ChatModelProvider agentId="main">
                    <Chat>
                      <Thread placeholder="Write to Mai..." />
                    </Chat>
                  </ChatModelProvider>
                </SessionProvider>
              </ProjectProvider>
            </MemoryRouter>
          </TooltipProvider>
        </VoiceSettingsProvider>
      </QueryClientProvider>,
    );
  }

  it("releases bottom-follow on up-arrow and on close from far down so a running reply does not yank back", async () => {
    const resizeCallbacks = new Set<() => void>();
    const OriginalRO = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      private readonly fire: () => void;
      constructor(cb: ResizeObserverCallback) {
        this.fire = () => cb([], this as unknown as ResizeObserver);
      }
      observe() {
        resizeCallbacks.add(this.fire);
      }
      unobserve() {
        resizeCallbacks.delete(this.fire);
      }
      disconnect() {
        resizeCallbacks.delete(this.fire);
      }
    } as unknown as typeof ResizeObserver;

    try {
      const toolParts = Array.from({ length: 12 }, (_, i) => ({
        type: "tool-call" as const,
        toolCallId: `tc-${i}`,
        toolName: "read",
        args: { path: `file-${i}.ts` },
        result: `contents-${i}`,
      }));
      const messages: ThreadMessageLike[] = [
        { id: "u-run", role: "user", content: [{ type: "text", text: "Check all files." }], createdAt: AT },
        {
          id: "a-run-live",
          role: "assistant",
          content: [
            { type: "reasoning", text: "Inspecting every file before summarizing." },
            ...toolParts,
          ],
          createdAt: AT,
          status: { type: "running" },
        },
      ];

      renderRunningThread(true, messages);
      // Open the live progress log from the progress line.
      const lineBtn = await screen.findByRole("button", { name: /Show what's happening/i });
      fireEvent.click(lineBtn);

      const viewport = document.querySelector<HTMLElement>("[data-thread-spacer]")!.parentElement as HTMLElement;
      const reply = document.querySelector<HTMLElement>('[data-message-id="a-run-live"]') as HTMLElement;
      const panel = screen.getByRole("region", { name: "What's happening" });
      const rowsWrapper = panel.querySelector(".px-3.py-2")?.firstElementChild as HTMLElement;

      let scrollHeight = 2600;
      let scrollTop = 2000;
      Object.defineProperty(viewport, "clientHeight", { configurable: true, value: 600 });
      Object.defineProperty(viewport, "scrollHeight", { configurable: true, get: () => scrollHeight });
      Object.defineProperty(viewport, "scrollTop", {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = Math.max(0, Math.min(scrollHeight - 600, value));
        },
      });
      viewport.getBoundingClientRect = () => rect(0, 600);
      const replyDocTop = 1200;
      const panelDocTop = 1200;
      reply.getBoundingClientRect = () => rect(replyDocTop - scrollTop, 1300);
      panel.getBoundingClientRect = () => rect(panelDocTop - scrollTop, 1280);
      rowsWrapper.getBoundingClientRect = () => rect(panelDocTop + 36 - scrollTop, 1200);

      // Reader is at the bottom of the 1,280 px running panel -> up-arrow appears.
      act(() => {
        fireEvent.scroll(viewport);
      });
      const upButton = panel.querySelector<HTMLButtonElement>('button[aria-label="Scroll to top of steps"]')!;
      expect(upButton).toHaveAttribute("aria-hidden", "false");

      // Click up-arrow: jumps to panel top (1200 - 16 = 1184) and releases bottom-follow.
      act(() => {
        fireEvent.click(upButton);
      });
      expect(scrollTop).toBe(1184);

      // More steps grow the running reply below: thread must NOT follow back to the end.
      scrollHeight = 2900;
      act(() => {
        for (const fire of resizeCallbacks) fire();
      });
      expect(scrollTop).toBe(1184);

      // Scroll back down far into the running panel, then click a thought to close it.
      scrollTop = 2100;
      act(() => {
        fireEvent.scroll(viewport);
      });
      act(() => {
        fireEvent.click(screen.getByTestId("progress-thought"));
      });
      // Landed back at that reply (1200 - 16 = 1184), and further live growth does not yank away.
      expect(scrollTop).toBe(1184);
      scrollHeight = 3100;
      act(() => {
        for (const fire of resizeCallbacks) fire();
      });
      expect(scrollTop).toBe(1184);
    } finally {
      globalThis.ResizeObserver = OriginalRO;
    }
  });

  it("keeps follow off during keepInPlace collapse scroll, then re-arms on manual scroll to end even with a bottom spacer", async () => {
    const resizeCallbacks = new Set<() => void>();
    const OriginalRO = globalThis.ResizeObserver;
    const rafQueue: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    const flushRaf = () => {
      for (const cb of rafQueue.splice(0)) cb(performance.now());
    };
    globalThis.ResizeObserver = class {
      private readonly fire: () => void;
      constructor(cb: ResizeObserverCallback) {
        this.fire = () => cb([], this as unknown as ResizeObserver);
      }
      observe() {
        resizeCallbacks.add(this.fire);
      }
      unobserve() {
        resizeCallbacks.delete(this.fire);
      }
      disconnect() {
        resizeCallbacks.delete(this.fire);
      }
    } as unknown as typeof ResizeObserver;

    try {
      const messages: ThreadMessageLike[] = [
        { id: "u-card", role: "user", content: [{ type: "text", text: "Show the details card." }], createdAt: AT },
        {
          id: "a-card-live",
          role: "assistant",
          content: [{ type: "text", text: "Streaming reply with a tabbed card below." }],
          createdAt: AT,
          status: { type: "running" },
        },
      ];

      renderRunningThread(true, messages);
      const spacer = await screen.findByText("Streaming reply with a tabbed card below.");
      expect(spacer).toBeInTheDocument();

      const spacerEl = document.querySelector<HTMLElement>("[data-thread-spacer]")!;
      const viewport = spacerEl.parentElement as HTMLElement;
      const content = viewport.querySelector<HTMLElement>(".space-y-4") as HTMLElement;
      const reply = document.querySelector<HTMLElement>('[data-message-id="a-card-live"]') as HTMLElement;
      viewport.style.overflowY = "auto";

      // Model a viewport with 16 px bottom padding below the bottom spacer (matching desktop `p-4`).
      const clientHeight = 600;
      const paddingBottom = 16;
      let contentHeight = 2000;
      let scrollTop = 1416; // at the end: contentHeight (2000) + spacer (0) + paddingBottom (16) - clientHeight (600)
      const spacerHeight = () => Number.parseFloat(spacerEl.style.height) || 0;
      const totalHeight = () => contentHeight + spacerHeight() + paddingBottom;

      Object.defineProperty(viewport, "clientHeight", { configurable: true, value: clientHeight });
      Object.defineProperty(viewport, "scrollHeight", { configurable: true, get: totalHeight });
      Object.defineProperty(viewport, "scrollTop", {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = Math.max(0, Math.min(Math.max(0, totalHeight() - clientHeight), value));
        },
      });
      viewport.getBoundingClientRect = () => rect(0, clientHeight);
      content.getBoundingClientRect = () => rect(-scrollTop, contentHeight);
      reply.getBoundingClientRect = () => rect(1200 - scrollTop, contentHeight - 1200);
      spacerEl.getBoundingClientRect = () => rect(contentHeight - scrollTop, spacerHeight());

      // Seed seen content height and release bottom-follow via deliberate wheel up.
      act(() => {
        for (const fire of resizeCallbacks) fire();
      });
      act(() => {
        fireEvent.wheel(viewport, { deltaY: -100 });
        scrollTop = 1316;
        fireEvent.scroll(viewport);
      });

      // A card switches to a shorter panel (no steps panel involved): content shrinks by 400 px,
      // clamping scrollTop and asking keepInPlace to extend the bottom spacer and restore scrollTop.
      const cardAnchor = document.createElement("div");
      reply.appendChild(cardAnchor);
      const anchorDocTop = 1400;
      cardAnchor.getBoundingClientRect = () => rect(anchorDocTop - scrollTop, 80);
      const beforeTop = cardAnchor.getBoundingClientRect().top;

      contentHeight = 1600;
      // Browser clamps scrollTop down to new maxScrollTop (1616 - 600 = 1016).
      scrollTop = Math.min(scrollTop, totalHeight() - clientHeight);
      act(() => {
        keepInPlace(cardAnchor, beforeTop);
        // Queued scroll event from keepInPlace restoring scrollTop at dist() === 0.
        fireEvent.scroll(viewport);
      });
      expect(spacerHeight()).toBeGreaterThan(0);
      const heldTop = scrollTop;

      // While follow stays off, live reply growth must NOT yank the reader to the end.
      act(() => {
        flushRaf();
      });
      contentHeight = 1720;
      act(() => {
        for (const fire of resizeCallbacks) fire();
      });
      expect(scrollTop).toBe(heldTop);
      // Spacer is still non-zero while the reply has not filled the viewport, leaving bottom padding room.
      expect(spacerHeight()).toBeGreaterThan(0);

      // Reader now scrolls by hand to the end while the bottom spacer is still non-zero.
      act(() => {
        fireEvent.wheel(viewport, { deltaY: 100 });
        scrollTop = totalHeight() - clientHeight;
        fireEvent.scroll(viewport);
      });
      expect(spacerHeight()).toBeGreaterThan(0);

      // Further live answer growth must now follow the end again.
      contentHeight = 2500;
      act(() => {
        for (const fire of resizeCallbacks) fire();
      });
      expect(totalHeight() - scrollTop - clientHeight).toBe(0);
    } finally {
      rafSpy.mockRestore();
      globalThis.ResizeObserver = OriginalRO;
    }
  });

  it("returns a short thread to view with no bottom spacer after up-arrow and click-to-close", async () => {
    const toolParts = Array.from({ length: 12 }, (_, i) => ({
      type: "tool-call" as const,
      toolCallId: `short-tc-${i}`,
      toolName: "read",
      args: { path: `part-${i}.ts` },
      result: `contents-${i}`,
    }));
    const messages: ThreadMessageLike[] = [
      { id: "u-short", role: "user", content: [{ type: "text", text: "Generate a short title." }], createdAt: AT },
      {
        id: "a-short",
        role: "assistant",
        content: [
          { type: "reasoning", text: "Checking the steps before answering." },
          ...toolParts,
          { type: "text", text: "Short reply text above the steps footer." },
        ],
        createdAt: AT,
        status: { type: "complete", reason: "stop" },
      },
    ];

    renderRunningThread(false, messages);
    const toggle = await screen.findByRole("button", { name: /Show what happened/i });
    fireEvent.click(toggle);

    const spacerEl = document.querySelector<HTMLElement>("[data-thread-spacer]")!;
    const viewport = spacerEl.parentElement as HTMLElement;
    const reply = document.querySelector<HTMLElement>('[data-message-id="a-short"]') as HTMLElement;
    const panel = screen.getByRole("region", { name: "What happened" });
    const collapseInner = panel.parentElement!.parentElement as HTMLElement;
    const collapseBox = collapseInner.parentElement as HTMLElement;
    const rowsWrapper = panel.querySelector("[data-progress-log-rows]") as HTMLElement;
    viewport.style.overflowY = "auto";

    // Wait for AnimatedCollapse's slideOnMount to open the panel past 0 px before measuring close.
    const VIEW = 680;
    const PANEL_Y = 241;
    const REPLY_Y = 136;
    const PANEL_OPEN_H = 1200;
    const BELOW = 32;
    const panelHeight = () => {
      const h = collapseBox.style.height;
      return h === "auto" || h === "" ? PANEL_OPEN_H : Math.max(0, parseFloat(h) || 0);
    };
    const spacerHeight = () => Number.parseFloat(spacerEl.style.height) || 0;
    const maxScroll = () => Math.max(0, PANEL_Y + panelHeight() + BELOW + spacerHeight() - VIEW);
    let storedTop = 574;

    Object.defineProperty(collapseBox, "offsetHeight", { configurable: true, get: () => panelHeight() });
    Object.defineProperty(collapseInner, "offsetHeight", { configurable: true, get: () => PANEL_OPEN_H });
    await waitFor(() => expect(collapseBox.style.height).toBe("auto"), { timeout: 2000 });
    Object.defineProperty(viewport, "clientHeight", { configurable: true, value: VIEW });
    Object.defineProperty(viewport, "scrollHeight", { configurable: true, get: () => maxScroll() + VIEW });
    Object.defineProperty(viewport, "scrollTop", {
      configurable: true,
      get: () => Math.min(storedTop, maxScroll()),
      set: (value: number) => {
        storedTop = Math.max(0, Math.min(value, maxScroll()));
      },
    });
    viewport.getBoundingClientRect = () => rect(0, VIEW);
    reply.getBoundingClientRect = () => rect(REPLY_Y - viewport.scrollTop, PANEL_Y - REPLY_Y + panelHeight());
    collapseBox.getBoundingClientRect = () => rect(PANEL_Y - viewport.scrollTop, panelHeight());
    panel.getBoundingClientRect = () => rect(PANEL_Y - viewport.scrollTop, panelHeight());
    rowsWrapper.getBoundingClientRect = () => rect(PANEL_Y + 36 - viewport.scrollTop, Math.max(0, panelHeight() - 48));
    spacerEl.getBoundingClientRect = () => rect(PANEL_Y + panelHeight() + BELOW - viewport.scrollTop, spacerHeight());

    // Scrolled down in the open panel -> up-arrow appears -> press it to jump to panel top (scrollTop 225).
    act(() => {
      fireEvent.scroll(viewport);
    });
    const upButton = panel.querySelector<HTMLButtonElement>('button[aria-label="Scroll to top of steps"]')!;
    expect(upButton).toHaveAttribute("aria-hidden", "false");
    act(() => {
      fireEvent.click(upButton);
    });
    expect(viewport.scrollTop).toBe(225);

    // Click inside the panel to close it: collapse finishes with 0 bottom spacer, scrollTop 0, and reply back in view.
    act(() => {
      fireEvent.click(screen.getByTestId("progress-thought"));
    });
    await waitFor(() => expect(collapseBox).toHaveAttribute("aria-hidden", "true"), { timeout: 2000 });
    await waitFor(() => expect(collapseBox.style.height).toBe("0px"), { timeout: 2000 });

    expect(spacerHeight()).toBe(0);
    expect(viewport.scrollTop).toBe(0);
    expect(reply.getBoundingClientRect().top).toBe(REPLY_Y);
  });

  it("closes in place with zero drift when read from the middle of a longer thread", async () => {
    const toolParts = Array.from({ length: 12 }, (_, i) => ({
      type: "tool-call" as const,
      toolCallId: `mid-tc-${i}`,
      toolName: "read",
      args: { path: `mid-${i}.ts` },
      result: `contents-${i}`,
    }));
    const messages: ThreadMessageLike[] = [
      { id: "u-mid", role: "user", content: [{ type: "text", text: "Check the middle turn." }], createdAt: AT },
      {
        id: "a-mid",
        role: "assistant",
        content: [
          { type: "reasoning", text: "Working through middle steps." },
          ...toolParts,
          { type: "text", text: "Middle reply with messages below it." },
        ],
        createdAt: AT,
        status: { type: "complete", reason: "stop" },
      },
    ];

    renderRunningThread(false, messages);
    const toggle = await screen.findByRole("button", { name: /Show what happened/i });
    fireEvent.click(toggle);

    const spacerEl = document.querySelector<HTMLElement>("[data-thread-spacer]")!;
    const viewport = spacerEl.parentElement as HTMLElement;
    const reply = document.querySelector<HTMLElement>('[data-message-id="a-mid"]') as HTMLElement;
    const panel = screen.getByRole("region", { name: "What happened" });
    const collapseInner = panel.parentElement!.parentElement as HTMLElement;
    const collapseBox = collapseInner.parentElement as HTMLElement;
    viewport.style.overflowY = "auto";

    const VIEW = 680;
    const REPLY_Y = 600;
    const PANEL_Y = 760;
    const PANEL_OPEN_H = 1000;
    const BELOW = 1600; // Plenty of messages below so closing stays within the natural scroll range.
    const panelHeight = () => {
      const h = collapseBox.style.height;
      return h === "auto" || h === "" ? PANEL_OPEN_H : Math.max(0, parseFloat(h) || 0);
    };
    const spacerHeight = () => Number.parseFloat(spacerEl.style.height) || 0;
    const maxScroll = () => Math.max(0, PANEL_Y + panelHeight() + BELOW + spacerHeight() - VIEW);
    let storedTop = 500;

    Object.defineProperty(collapseBox, "offsetHeight", { configurable: true, get: () => panelHeight() });
    Object.defineProperty(collapseInner, "offsetHeight", { configurable: true, get: () => PANEL_OPEN_H });
    await waitFor(() => expect(collapseBox.style.height).toBe("auto"), { timeout: 2000 });
    Object.defineProperty(viewport, "clientHeight", { configurable: true, value: VIEW });
    Object.defineProperty(viewport, "scrollHeight", { configurable: true, get: () => maxScroll() + VIEW });
    Object.defineProperty(viewport, "scrollTop", {
      configurable: true,
      get: () => Math.min(storedTop, maxScroll()),
      set: (value: number) => {
        storedTop = Math.max(0, Math.min(value, maxScroll()));
      },
    });
    viewport.getBoundingClientRect = () => rect(0, VIEW);
    reply.getBoundingClientRect = () => rect(REPLY_Y - viewport.scrollTop, PANEL_Y - REPLY_Y + panelHeight());
    collapseBox.getBoundingClientRect = () => rect(PANEL_Y - viewport.scrollTop, panelHeight());
    panel.getBoundingClientRect = () => rect(PANEL_Y - viewport.scrollTop, panelHeight());

    // Reader is scrolled in the middle (not following bottom).
    act(() => {
      fireEvent.wheel(viewport, { deltaY: -100 });
      fireEvent.scroll(viewport);
    });
    const beforeReplyTop = reply.getBoundingClientRect().top;

    act(() => {
      fireEvent.click(screen.getByTestId("progress-thought"));
    });
    await waitFor(() => expect(collapseBox.style.height).toBe("0px"), { timeout: 2000 });

    expect(viewport.scrollTop).toBe(500);
    expect(reply.getBoundingClientRect().top).toBe(beforeReplyTop);
    expect(spacerHeight()).toBe(0);
  });
});

describe("ProgressLogToggle remains unaffected when opened and closed from body", () => {
  it("toggles aria-expanded cleanly when closed by clicking panel content", () => {
    function Panel() {
      const [open, setOpen] = useState(true);
      return (
        <div>
          <ProgressLogToggle count={2} open={open} onToggle={() => setOpen((v) => !v)} controlsId="log-toggle-check" />
          <ProgressLog
            id="log-toggle-check"
            open={open}
            onClose={() => setOpen(false)}
            entries={sampleEntries().slice(0, 2)}
          />
        </div>
      );
    }

    render(<Panel />);
    const toggle = screen.getByRole("button", { name: "Hide what happened (2 steps)" });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(screen.getByText("Comparing controllers for the layout"));
    expect(toggle).toHaveAttribute("aria-expanded", "false");
  });
});
