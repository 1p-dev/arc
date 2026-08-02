/** @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  attachThreadNavigationGestureForwarding,
  captureThreadReaderAnchor,
  deriveThreadNavigationVisibility,
  findCurrentAssistantReplyId,
  findThreadEntryElement,
  findThreadMessageIdByEntryId,
  findThreadMessageElement,
  findThreadNavigationTargetByEntryId,
  forwardThreadNavigationScroll,
  getThreadReaderAnchorAdjustment,
  getThreadMessageScrollTop,
  getThreadNavigationWheelDelta,
  reconcileCompletedThreadNavigationKey,
  scheduleThreadMessageCentering,
  scheduleThreadMessageLookup,
  scheduleThreadNavigationTargetLookup,
  updateThreadNewMessageCounter,
  type ThreadNavigationMetrics,
} from "@/components/assistant-ui/thread/thread-navigation";

const baseMetrics: ThreadNavigationMetrics = {
  scrollTop: 1_000,
  scrollHeight: 2_000,
  viewportTop: 100,
  viewportHeight: 500,
  replyTop: -200,
  replyBottom: 800,
  replyHeight: 1_000,
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("thread navigation", () => {
  it("targets the latest assistant reply when it follows the user turn", () => {
    expect(
      findCurrentAssistantReplyId([
        { id: "prompt", role: "user" },
        { id: "reply", role: "assistant" },
      ]),
    ).toBe("reply");
  });

  it("drops the reply target when a newer user prompt is last", () => {
    expect(
      findCurrentAssistantReplyId([
        { id: "reply", role: "assistant" },
        { id: "next-prompt", role: "user" },
      ]),
    ).toBeNull();
  });

  it("does not cross a newer user prompt when a system notice trails it", () => {
    expect(
      findCurrentAssistantReplyId([
        { id: "reply", role: "assistant" },
        { id: "next-prompt", role: "user" },
        { id: "notice", role: "system" },
      ]),
    ).toBeNull();
  });

  it("shows the start control while the latest long reply crosses the viewport", () => {
    expect(deriveThreadNavigationVisibility(baseMetrics, 300)).toEqual({
      nearBottom: false,
      startOfReplyVisible: true,
    });
  });

  it("hides the start control for short replies", () => {
    expect(
      deriveThreadNavigationVisibility(
        { ...baseMetrics, replyHeight: baseMetrics.viewportHeight - 1 },
        300,
      ).startOfReplyVisible,
    ).toBe(false);
  });

  it("hides the start control when the reply start is already visible", () => {
    expect(
      deriveThreadNavigationVisibility(
        { ...baseMetrics, replyTop: baseMetrics.viewportTop - 12 },
        300,
      ).startOfReplyVisible,
    ).toBe(false);
  });

  it("hides the start control after the reply has passed above the viewport", () => {
    expect(
      deriveThreadNavigationVisibility(
        { ...baseMetrics, replyBottom: baseMetrics.viewportTop + 12 },
        300,
      ).startOfReplyVisible,
    ).toBe(false);
  });

  it("uses the same threshold as the bottom-follow control", () => {
    expect(
      deriveThreadNavigationVisibility(
        { ...baseMetrics, scrollTop: 1_250 },
        300,
      ).nearBottom,
    ).toBe(true);
  });

  it("finds opaque message IDs without CSS escaping", () => {
    const viewport = document.createElement("div");
    const message = document.createElement("article");
    message.dataset.messageId = 'assistant:reply/with[characters]"';
    viewport.append(message);

    expect(findThreadMessageElement(viewport, message.dataset.messageId)).toBe(message);
  });

  it("finds opaque divider entry IDs without CSS escaping", () => {
    const viewport = document.createElement("div");
    const divider = document.createElement("div");
    divider.dataset.entryId = 'compaction:entry/with[characters]"';
    viewport.append(divider);

    expect(findThreadEntryElement(viewport, divider.dataset.entryId)).toBe(divider);
  });

  it("resolves an exact transcript entry to its rendered card", () => {
    expect(findThreadMessageIdByEntryId([
      {
        metadata: { custom: { entryLocators: [{ entryId: "entry-b", turnNo: 3 }] } },
      },
      {
        id: "card-a",
        metadata: { custom: { entryLocators: [{ entryId: "entry-a", turnNo: 2 }] } },
      },
      {
        id: "card-b",
        metadata: { custom: { entryLocators: [{ entryId: "entry-b", turnNo: 3 }] } },
      },
    ], "entry-b")).toBe("card-b");
    expect(findThreadMessageIdByEntryId([], "entry-b")).toBeNull();
  });

  it("resolves a folded system divider to its host card", () => {
    expect(findThreadMessageIdByEntryId([
      {
        id: "carrier",
        metadata: {
          custom: {
            entryLocators: [{ entryId: "entry-user" }],
            timelineAfter: [{
              custom: { entryLocators: [{ entryId: "entry-compaction" }] },
            }],
          },
        },
      },
    ], "entry-compaction")).toBe("carrier");
  });

  it("targets a folded compaction divider by its own durable entry id", () => {
    expect(findThreadNavigationTargetByEntryId([
      {
        id: "carrier",
        metadata: {
          custom: {
            entryLocators: [{ entryId: "entry-user" }],
            timelineAfter: [{
              custom: { compaction: { id: "entry-compaction" } },
            }],
          },
        },
      },
    ], "entry-compaction")).toEqual({ kind: "entry", id: "entry-compaction" });

    expect(findThreadNavigationTargetByEntryId([
      {
        id: "card-user",
        metadata: { custom: { entryLocators: [{ entryId: "entry-user" }] } },
      },
    ], "entry-user")).toEqual({ kind: "message", id: "card-user" });
  });

  it("looks up a divider-owned target after its DOM commit", async () => {
    let nextFrame: FrameRequestCallback | undefined;
    vi.stubGlobal("requestAnimationFrame", vi.fn((callback: FrameRequestCallback) => {
      nextFrame = callback;
      return 16;
    }));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const viewport = document.createElement("div");
    const onResolved = vi.fn();

    const cancel = scheduleThreadNavigationTargetLookup({
      getViewport: () => viewport,
      target: { kind: "entry", id: "entry-compaction" },
      onResolved,
    });
    nextFrame?.(0);
    expect(onResolved).not.toHaveBeenCalled();

    const divider = document.createElement("div");
    divider.dataset.entryId = "entry-compaction";
    viewport.append(divider);

    await vi.waitFor(() => expect(onResolved).toHaveBeenCalledWith(divider));
    cancel();
  });

  it("looks up the exact card after its DOM commit", () => {
    let nextFrame: FrameRequestCallback | undefined;
    vi.stubGlobal("requestAnimationFrame", vi.fn((callback: FrameRequestCallback) => {
      nextFrame = callback;
      return 17;
    }));
    const cancelFrame = vi.fn();
    vi.stubGlobal("cancelAnimationFrame", cancelFrame);
    const viewport = document.createElement("div");
    const onResolved = vi.fn();

    const cancel = scheduleThreadMessageLookup({
      getViewport: () => viewport,
      messageId: "late-card",
      onResolved,
    });
    expect(onResolved).not.toHaveBeenCalled();

    const card = document.createElement("article");
    card.dataset.messageId = "late-card";
    viewport.append(card);
    nextFrame?.(0);

    expect(onResolved).toHaveBeenCalledWith(card);
    cancel();
    expect(cancelFrame).toHaveBeenCalledWith(17);
  });

  it("waits for assistant-ui to commit the exact card after the next frame", async () => {
    let nextFrame: FrameRequestCallback | undefined;
    vi.stubGlobal("requestAnimationFrame", vi.fn((callback: FrameRequestCallback) => {
      nextFrame = callback;
      return 18;
    }));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const viewport = document.createElement("div");
    const onResolved = vi.fn((message: HTMLElement | null) => {
      message?.classList.add("search-highlight-msg");
    });

    const cancel = scheduleThreadMessageLookup({
      getViewport: () => viewport,
      messageId: "deferred-card",
      onResolved,
    });
    nextFrame?.(0);
    expect(onResolved).not.toHaveBeenCalled();

    const card = document.createElement("article");
    card.dataset.messageId = "deferred-card";
    viewport.append(card);

    await vi.waitFor(() => expect(onResolved).toHaveBeenCalledWith(card));
    expect(card.classList.contains("search-highlight-msg")).toBe(true);
    cancel();
  });

  it("keeps a fresh-tab target centred across delayed thread layout", () => {
    vi.useFakeTimers();
    let nextFrame: FrameRequestCallback | undefined;
    vi.stubGlobal("requestAnimationFrame", vi.fn((callback: FrameRequestCallback) => {
      nextFrame = callback;
      return 19;
    }));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    let notifyResize: (() => void) | undefined;
    const disconnect = vi.fn();
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: ResizeObserverCallback) {
        notifyResize = () => callback([], this as unknown as ResizeObserver);
      }
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = disconnect;
    });

    const viewport = document.createElement("div");
    const content = document.createElement("div");
    const card = document.createElement("article");
    viewport.append(content);
    content.append(card);
    Object.defineProperty(viewport, "clientHeight", { value: 600 });
    viewport.getBoundingClientRect = () => ({
      top: 100,
      bottom: 700,
      height: 600,
    } as DOMRect);
    let delayedLayoutShift = 0;
    card.getBoundingClientRect = () => {
      const top = 100 + 32_000 + delayedLayoutShift - viewport.scrollTop;
      return { top, bottom: top + 100, height: 100 } as DOMRect;
    };
    const onSettled = vi.fn();

    const cancel = scheduleThreadMessageCentering({
      getViewport: () => viewport,
      getContent: () => content,
      message: card,
      onSettled,
    });
    nextFrame?.(0);
    expect(viewport.scrollTop).toBe(31_750);
    expect(onSettled).not.toHaveBeenCalled();

    delayedLayoutShift = 1_200;
    notifyResize?.();
    nextFrame?.(16);
    expect(viewport.scrollTop).toBe(32_950);

    vi.advanceTimersByTime(500);
    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(disconnect).toHaveBeenCalledTimes(1);
    cancel();
  });

  it("reopens the same locator after a plain-chat navigation", () => {
    const completedA = "entry:a";
    const plainChat = reconcileCompletedThreadNavigationKey(completedA, "entry:a", null);
    const repeatedA = reconcileCompletedThreadNavigationKey(plainChat, null, "entry:a");

    expect(plainChat).toBe("");
    expect(repeatedA).not.toBe("entry:a");
  });

  it("calculates a scroll target with a small top gap and clamps at zero", () => {
    expect(
      getThreadMessageScrollTop({
        currentScrollTop: 900,
        viewportTop: 100,
        messageTop: -200,
      }),
    ).toBe(584);
    expect(
      getThreadMessageScrollTop({
        currentScrollTop: 5,
        viewportTop: 100,
        messageTop: 80,
      }),
    ).toBe(0);
  });

  it("anchors to visible message geometry rather than total chat height", () => {
    const viewport = document.createElement("div");
    const above = document.createElement("article");
    const visible = document.createElement("article");
    const after = document.createElement("article");
    above.dataset.messageId = "above";
    visible.dataset.messageId = "visible";
    after.dataset.messageId = "after";
    viewport.append(above, visible, after);
    viewport.getBoundingClientRect = () => ({ top: 100 } as DOMRect);
    above.getBoundingClientRect = () => ({ top: 0, bottom: 80 } as DOMRect);
    let visibleTop = 90;
    let afterTop = 210;
    visible.getBoundingClientRect = () => ({
      top: visibleTop,
      bottom: visibleTop + 120,
    } as DOMRect);
    after.getBoundingClientRect = () => ({
      top: afterTop,
      bottom: afterTop + 120,
    } as DOMRect);

    const anchor = captureThreadReaderAnchor(viewport);
    expect(anchor).toEqual({
      messageId: "visible",
      viewportOffset: -10,
      fallbacks: [{ messageId: "after", viewportOffset: 110 }],
    });

    // A message appended below does not move the captured row.
    expect(getThreadReaderAnchorAdjustment(viewport, anchor!)).toBe(0);

    // Older content prepended above shifts the row and needs compensation.
    visibleTop += 240;
    afterTop += 240;
    expect(getThreadReaderAnchorAdjustment(viewport, anchor!)).toBe(240);

    // If the boundary group is re-keyed while older records merge into it,
    // the next stable row still preserves the reader's exact position.
    visible.dataset.messageId = "visible-rekeyed";
    expect(getThreadReaderAnchorAdjustment(viewport, anchor!)).toBe(240);
  });

  it("counts appended messages without counting prepended history", () => {
    const initial = {
      historyKey: "thread-a",
      newestKey: 100,
      totalMessageCount: 50,
      count: 0,
    };
    const historyLoaded = updateThreadNewMessageCounter(initial, {
      historyKey: "thread-a",
      newestKey: 100,
      totalMessageCount: 100,
      nearBottom: false,
    });
    expect(historyLoaded.count).toBe(0);

    const firstArrival = updateThreadNewMessageCounter(historyLoaded, {
      historyKey: "thread-a",
      newestKey: 101,
      totalMessageCount: 101,
      nearBottom: false,
    });
    expect(firstArrival.count).toBe(1);

    const batchedArrivals = updateThreadNewMessageCounter(firstArrival, {
      historyKey: "thread-a",
      newestKey: 103,
      totalMessageCount: 103,
      nearBottom: false,
    });
    expect(batchedArrivals.count).toBe(3);

    expect(updateThreadNewMessageCounter(batchedArrivals, {
      historyKey: "thread-a",
      newestKey: 103,
      totalMessageCount: 103,
      nearBottom: true,
    }).count).toBe(0);
    expect(updateThreadNewMessageCounter(batchedArrivals, {
      historyKey: "thread-b",
      newestKey: 1,
      totalMessageCount: 40,
      nearBottom: false,
    }).count).toBe(0);
  });

  it("normalises pixel, line, and page wheel deltas", () => {
    expect(
      getThreadNavigationWheelDelta({ deltaY: 80, deltaMode: 0, viewportHeight: 500 }),
    ).toBe(80);
    expect(
      getThreadNavigationWheelDelta({ deltaY: 3, deltaMode: 1, viewportHeight: 500 }),
    ).toBe(48);
    expect(
      getThreadNavigationWheelDelta({ deltaY: -1, deltaMode: 2, viewportHeight: 500 }),
    ).toBe(-500);
  });

  it("forwards overlay scroll gestures after registering operator intent", () => {
    const viewport = { scrollTop: 600 };
    const intentAt: number[] = [];

    expect(
      forwardThreadNavigationScroll(viewport, -120, (deltaY) => {
        intentAt.push(viewport.scrollTop, deltaY);
      }),
    ).toBe(true);
    expect(intentAt).toEqual([600, -120]);
    expect(viewport.scrollTop).toBe(480);
    expect(forwardThreadNavigationScroll(viewport, 0, () => undefined)).toBe(false);
  });

  it("passes gestures over a button through without intercepting its click", () => {
    const controls = document.createElement("div");
    const button = document.createElement("button");
    controls.append(button);
    const viewport = document.createElement("div");
    viewport.scrollTop = 600;
    Object.defineProperty(viewport, "clientHeight", { value: 500 });
    const intents: number[] = [];
    let clicks = 0;
    button.addEventListener("click", () => {
      clicks += 1;
    });
    const detach = attachThreadNavigationGestureForwarding({
      controls,
      getViewport: () => viewport,
      onScrollGesture: (deltaY) =>
        forwardThreadNavigationScroll(viewport, deltaY, (intent) => intents.push(intent)),
    });

    const wheel = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      deltaY: -2,
      deltaMode: 1,
    });
    button.dispatchEvent(wheel);
    const touchEvent = (type: string, clientY: number | null) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, "touches", {
        value: clientY == null ? [] : [{ clientY }],
      });
      return event as TouchEvent;
    };
    button.dispatchEvent(touchEvent("touchstart", 300));
    const touchMove = touchEvent("touchmove", 250);
    button.dispatchEvent(touchMove);
    button.click();

    expect(wheel.defaultPrevented).toBe(true);
    expect(touchMove.defaultPrevented).toBe(true);
    expect(intents).toEqual([-32, 50]);
    expect(viewport.scrollTop).toBe(618);
    expect(clicks).toBe(1);

    detach();
  });
});
