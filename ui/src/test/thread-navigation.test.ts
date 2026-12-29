/** @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  attachThreadNavigationGestureForwarding,
  captureThreadReaderAnchor,
  deriveThreadNavigationVisibility,
  findCurrentAssistantReplyId,
  findLatestOperatorMessageId,
  findThreadEntryElement,
  findThreadMessageIdByEntryId,
  findThreadMessageElement,
  findThreadNavigationTargetByEntryId,
  forwardThreadNavigationScroll,
  getThreadReaderAnchorAdjustment,
  getThreadMessageScrollTop,
  getThreadNavigationWheelDelta,
  reconcileCompletedThreadNavigationKey,
  renewThreadReaderAnchor,
  scheduleThreadMessageCentering,
  scheduleThreadMessageLookup,
  scheduleThreadNavigationTargetLookup,
  shiftThreadReaderAnchor,
  updateThreadNewMessageCounter,
  type ThreadNavigationMetrics,
} from "@/components/assistant-ui/thread/thread-navigation";
import { STOPPED_BODY } from "@/components/assistant-ui/thread/stopped-words";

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

  it("finds the operator's latest message across a teammate's rows, the runtime's rows and the reply's live tail", () => {
    // The Valletta wake turn (private-repo/1p/plans/ui-cards/): the card's row is followed by a teammate's
    // message and the live tail, so the newest assistant row is not the card's.
    const turn = [
      { id: "ask", role: "user", content: "find me 4 or 5 nice hotels in Valletta" },
      { id: "msg-seq-8", role: "assistant" },
      { id: "msg-team-wanda", role: "user", content: "Interim: five sites", metadata: { custom: { teamChat: { threadId: "t" } } } },
      { id: "hint", role: "system", content: "Use teammate to reply" },
      { id: "msg-seq-42", role: "assistant" },
      { id: "msg-a2a", role: "user", content: "From the planner", metadata: { custom: { interSession: { sourceSessionKey: "agent:planner:main" } } } },
      { id: "tools", role: "user", content: "[[oc:tools-loaded]] {}" },
      { id: "msg-17", role: "assistant" },
    ];
    expect(findCurrentAssistantReplyId(turn)).toBe("msg-17");
    expect(findLatestOperatorMessageId(turn)).toBe("ask");
    expect(findLatestOperatorMessageId([...turn, { id: "next", role: "user", content: "and Gozo?" }])).toBe("next");
    expect(findLatestOperatorMessageId([{ id: "cron", role: "assistant" }])).toBeNull();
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

  /**
   * Opening the side preview narrows the chat column, so every message
   * retypesets and grows taller. Anchoring the MESSAGE holds its top edge
   * still, which is exact only while the message is shorter than the viewport
   * -- inside a long reply it pushes the paragraph being read down and out of
   * view, and the reader lands earlier in the text.
   */
  const reflowScenario = () => {
    const viewport = document.createElement("div");
    const message = document.createElement("article");
    message.dataset.messageId = "long-reply";
    viewport.append(message);
    viewport.getBoundingClientRect = () => ({ top: 100 } as DOMRect);

    // Ten paragraphs, 300px each, with the reader 2100px down: paragraph 7
    // starts exactly on the viewport's top edge.
    const paragraphs = Array.from({ length: 10 }, () => document.createElement("p"));
    message.append(...paragraphs);
    let paragraphHeight = 300;
    const messageTop = -2000;
    message.getBoundingClientRect = () =>
      ({ top: messageTop, bottom: messageTop + paragraphHeight * 10 } as DOMRect);
    paragraphs.forEach((paragraph, index) => {
      paragraph.getBoundingClientRect = () =>
        ({
          top: messageTop + index * paragraphHeight,
          bottom: messageTop + (index + 1) * paragraphHeight,
        }) as DOMRect;
    });

    return {
      viewport,
      message,
      paragraphs,
      /** The narrower column: same message, 20% more text height. */
      reflow: () => {
        paragraphHeight = 360;
      },
    };
  };

  it("anchors to the block the reader is looking at, not the message around it", () => {
    const { viewport, reflow } = reflowScenario();

    const anchor = captureThreadReaderAnchor(viewport);
    expect(anchor).toMatchObject({
      messageId: "long-reply",
      viewportOffset: -2100,
      // Paragraph 7 crosses the top edge, and it sits flush against it.
      block: { path: [7], viewportOffset: 0 },
    });

    reflow();

    // The message's own top has not moved, so a message-level anchor sees
    // nothing to correct while paragraph 7 has dropped 420px down the screen.
    // That silent zero is the bug: the reader is now 420px earlier in the text.
    expect(viewport.querySelector("article")!.getBoundingClientRect().top - 100).toBe(-2100);
    expect(getThreadReaderAnchorAdjustment(viewport, anchor!)).toBe(420);
  });

  it("falls back to the message when a captured block no longer resolves", () => {
    const { viewport, message, reflow } = reflowScenario();
    const anchor = captureThreadReaderAnchor(viewport);
    reflow();

    // Streaming can reshape a message between capture and adjustment; a reflow
    // never does. Either way the path stops resolving and this must degrade to
    // the message-level answer rather than moving the reader somewhere invented.
    message.replaceChildren();

    expect(getThreadReaderAnchorAdjustment(viewport, anchor!)).toBe(0);
  });

  it("falls back to the message when the block at the captured path is not laid out", () => {
    // 8fd46d9d, the review of 2026-10-13: beside the tabs an operator's message
    // opens with an empty spacer, and the anchor's path took it. With the tabs
    // hidden the same element is the name row, `md:hidden` in the wide column,
    // so display: none and a rect of zeros. Its top read as a fixed place, the
    // adjustment came out as half a pixel, and the second wave of reflow (the
    // message 238 px up the screen) was never corrected.
    const viewport = document.createElement("div");
    const message = document.createElement("article");
    message.dataset.messageId = "operator";
    viewport.append(message);
    viewport.getBoundingClientRect = () => ({ top: 100 } as DOMRect);
    const first = document.createElement("div");
    const bubble = document.createElement("div");
    message.append(first, bubble);
    let messageTop = 100.5;
    message.getBoundingClientRect = () => ({ top: messageTop, bottom: messageTop + 120 } as DOMRect);
    first.getBoundingClientRect = () => ({ top: messageTop, bottom: messageTop + 4 } as DOMRect);
    bubble.getBoundingClientRect = () => ({ top: messageTop + 4, bottom: messageTop + 120 } as DOMRect);

    const anchor = captureThreadReaderAnchor(viewport);
    expect(anchor?.block).toMatchObject({ path: [0], viewportOffset: 0.5 });

    // The column widens: the first child is hidden, and the message has moved.
    first.getBoundingClientRect = () => ({ top: 0, bottom: 0 } as DOMRect);
    messageTop = 100.5 - 238;
    expect(getThreadReaderAnchorAdjustment(viewport, anchor!)).toBe(-238);
  });

  it("indexes the block path against the raw children, svg icons included", () => {
    const viewport = document.createElement("div");
    const message = document.createElement("article");
    message.dataset.messageId = "with-icon";
    viewport.append(message);
    viewport.getBoundingClientRect = () => ({ top: 100 } as DOMRect);
    message.getBoundingClientRect = () => ({ top: -100, bottom: 500 } as DOMRect);

    // A message row that opens with an icon. The path is re-walked as
    // children[index], so an index taken from a copy with the svg filtered out
    // would resolve one element short and anchor the wrong block.
    const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const above = document.createElement("p");
    const target = document.createElement("p");
    message.append(icon, above, target);
    (icon as unknown as HTMLElement).getBoundingClientRect = () =>
      ({ top: -100, bottom: -80 } as DOMRect);
    above.getBoundingClientRect = () => ({ top: -80, bottom: 60 } as DOMRect);
    target.getBoundingClientRect = () => ({ top: 60, bottom: 400 } as DOMRect);

    const anchor = captureThreadReaderAnchor(viewport);
    expect(anchor?.block).toMatchObject({ path: [2], viewportOffset: -40 });

    target.getBoundingClientRect = () => ({ top: 130, bottom: 500 } as DOMRect);
    expect(getThreadReaderAnchorAdjustment(viewport, anchor!)).toBe(70);
  });

  it("holds the block itself when something above it leaves the message, and finds it by its path once drawn afresh", () => {
    const { viewport, paragraphs } = reflowScenario();
    const anchor = captureThreadReaderAnchor(viewport);
    // Paragraph 7 is now the seventh child, not the eighth, and 300px further up.
    paragraphs[0].remove();
    const place = (top: number) => () => ({ top, bottom: top + 300 } as DOMRect);
    paragraphs[7].getBoundingClientRect = place(-200);
    paragraphs[8].getBoundingClientRect = place(100);
    expect(getThreadReaderAnchorAdjustment(viewport, anchor!)).toBe(-300);

    // Every paragraph drawn afresh: the path is all there is to go by.
    const again = reflowScenario();
    const before = captureThreadReaderAnchor(again.viewport);
    again.reflow();
    again.message.replaceChildren(
      ...again.paragraphs.map((paragraph) => {
        const copy = document.createElement("p");
        copy.getBoundingClientRect = paragraph.getBoundingClientRect;
        return copy;
      }),
    );
    expect(getThreadReaderAnchorAdjustment(again.viewport, before!)).toBe(420);
  });

  it("holds the words a reader is at in a running reply, not the empty room that moves down under them", () => {
    const viewport = document.createElement("div");
    const message = document.createElement("article");
    message.dataset.messageId = "running";
    // The reply's words stand in a mark without a box (smart-text.tsx), and under them the room for the next line.
    message.innerHTML = '<div id="body"><div id="words" style="display: contents"><p></p><p></p></div><div id="room"></div></div>';
    viewport.append(message);
    document.body.append(viewport);
    viewport.getBoundingClientRect = () => ({ top: 100 } as DOMRect);
    const [body, words, room] = ["#body", "#words", "#room"].map((id) => message.querySelector<HTMLElement>(id)!);
    const [above, read] = message.querySelectorAll("p");
    let end = 900;
    const at = (element: HTMLElement, rect: () => [number, number]) => {
      element.getBoundingClientRect = () => ({ top: rect()[0], bottom: rect()[1] } as DOMRect);
    };
    at(message, () => [-500, end + 30]);
    at(body, () => [-500, end + 30]);
    at(words, () => [0, 0]);
    at(above, () => [-500, 40]);
    at(read, () => [40, end]);
    at(room, () => [end, end + 30]);

    const anchor = captureThreadReaderAnchor(viewport);
    expect(anchor?.block).toMatchObject({ path: [0, 0, 1], viewportOffset: -60 });
    // Another line is written further down.
    end += 26;
    expect(getThreadReaderAnchorAdjustment(viewport, anchor!)).toBe(0);
    viewport.remove();
  });

  /** A message of `html`, its elements placed by id, the view's top edge at 100. */
  const placed = (html: string, places: Record<string, [number, number]>) => {
    const viewport = document.createElement("div");
    viewport.innerHTML = `<article data-message-id="reply" id="message">${html}</article>`;
    viewport.getBoundingClientRect = () => ({ top: 100 } as DOMRect);
    const at = (id: string) => viewport.querySelector<HTMLElement>(`#${id}`)!;
    for (const id of Object.keys(places)) {
      at(id).getBoundingClientRect = () => ({ top: places[id][0], bottom: places[id][1] } as DOMRect);
    }
    return { viewport, at, places };
  };

  it("holds the text under a list when the list the reader is in leaves, and a rule with it", () => {
    const { viewport, at, places } = placed(
      '<div id="body" data-glide-body><div id="list"><ul id="lines"></ul></div><hr id="rule"><div id="words" style="display: contents"><p id="first"></p><p id="second"></p></div><div id="room" data-glide-room></div></div>',
      { message: [40, 900], body: [40, 860], list: [40, 200], lines: [50, 190], rule: [210, 211], words: [0, 0], first: [224, 300], second: [312, 400], room: [400, 430] },
    );
    const anchor = captureThreadReaderAnchor(viewport)!;
    expect(anchor.block).toMatchObject({ element: at("lines"), viewportOffset: -50 });
    expect(anchor.block?.next?.map(({ element, viewportOffset }) => [element.id, viewportOffset])).toEqual([["rule", 110], ["first", 124], ["second", 212]]);

    at("list").remove();
    at("rule").remove();
    places.first = [40, 116];
    places.second = [128, 216];
    expect(getThreadReaderAnchorAdjustment(viewport, anchor)).toBe(40 - 224);

    // Carried along a scroll, the text goes with it.
    expect(shiftThreadReaderAnchor(anchor, 30).block?.next?.map(({ viewportOffset }) => viewportOffset)).toEqual([80, 94, 182]);
  });

  it("notes afresh what stands under the block once the block has grown", () => {
    const { viewport, at, places } = placed('<div id="body" data-glide-body><div id="list"></div><p id="first"></p></div>', {
      message: [40, 900],
      body: [40, 860],
      list: [40, 200],
      first: [212, 300],
    });
    const anchor = captureThreadReaderAnchor(viewport)!;
    places.list = [40, 260];
    places.first = [272, 360];
    expect(getThreadReaderAnchorAdjustment(viewport, anchor)).toBe(0);
    const renewed = renewThreadReaderAnchor(viewport, anchor);
    at("list").remove();
    places.first = [40, 128];
    expect(getThreadReaderAnchorAdjustment(viewport, renewed)).toBe(40 - 272);
  });

  it("follows the block when its reply gets another id as it is first written down", () => {
    const { viewport, at, places } = placed('<p id="read"></p>', { message: [40, 400], read: [40, 400] });
    const anchor = captureThreadReaderAnchor(viewport)!;
    // In one step: the reply is written down, and a list in the reply above it leaves.
    at("message").dataset.messageId = "reply-written-down";
    places.message = [-60, 300];
    places.read = [-60, 300];
    expect(getThreadReaderAnchorAdjustment(viewport, anchor)).toBe(-100);
    expect(renewThreadReaderAnchor(viewport, anchor).messageId).toBe("reply-written-down");
  });

  describe("the words of a stopped reply that had steps before them", () => {
    /** A running reply of a step and `words`, read from `reading` on; then stopped and written down as `written`. */
    const stopped = (words: string[], reading: number, written = words, mark = STOPPED_BODY) => {
      const line = (text: string, id: string) => `<p id="${id}">${text}</p>`;
      const places: Record<string, [number, number]> = { message: [-400, 900], body: [-380, 880], step: [-380, -360] };
      words.forEach((_, i) => (places[`w${i}`] = [40 + (i - reading) * 100, 130 + (i - reading) * 100]));
      const { viewport, at } = placed(
        `<div id="body" data-glide-body><p id="step">Reading first.</p>${words.map((text, i) => line(text, `w${i}`)).join("")}</div>`,
        places,
      );
      const anchor = captureThreadReaderAnchor(viewport)!;
      expect(anchor.block?.element).toBe(at(`w${reading}`));
      return {
        viewport,
        anchor,
        at,
        /** The words leave the card and stand 60 px further down, in one of their own. */
        writeDown() {
          words.forEach((_, i) => at(`w${i}`).remove());
          const card = document.createElement("article");
          card.dataset.messageId = "stopped";
          card.innerHTML = `<div id="note">Stopped attempt</div><div ${mark}>${written.map((text, i) => line(text, `n${i}`)).join("")}</div>`;
          viewport.append(card);
          const put = (element: Element, top: number, bottom: number) => {
            element.getBoundingClientRect = () => ({ top, bottom } as DOMRect);
          };
          put(card, 0, 1000);
          put(card.children[0], 0, 40);
          put(card.children[1], 40, 1000);
          written.forEach((_, i) => put(at(`n${i}`), 100 + (i - reading) * 100, 190 + (i - reading) * 100));
        },
      };
    };

    it("are found in the card they are written down in, and held there from then on", () => {
      const { viewport, anchor, at, writeDown } = stopped(["One.", "Two.", "Three."], 1);
      writeDown();
      expect(getThreadReaderAnchorAdjustment(viewport, anchor)).toBe(60);
      const renewed = renewThreadReaderAnchor(viewport, anchor);
      expect(renewed).toMatchObject({ messageId: "stopped", viewportOffset: -160 });
      expect(renewed.block?.element).toBe(at("n1"));
    });

    it("are found when the last of them was a few words short on screen", () => {
      const { viewport, anchor, writeDown } = stopped(["One.", "Two and"], 1, ["One.", "Two and a half."]);
      writeDown();
      expect(getThreadReaderAnchorAdjustment(viewport, anchor)).toBe(60);
    });

    it("are not looked for while the block is still there", () => {
      const { viewport, anchor, at, writeDown } = stopped(["One.", "Two."], 1);
      const held = at("w1");
      writeDown();
      at("body").append(held);
      expect(getThreadReaderAnchorAdjustment(viewport, anchor)).toBe(0);
    });

    it("are not looked for in a reply that was not stopped", () => {
      const { viewport, anchor, writeDown } = stopped(["One.", "Two."], 1, undefined, "data-other");
      writeDown();
      // As before: the path leads nowhere, and the first card has not moved.
      expect(getThreadReaderAnchorAdjustment(viewport, anchor)).toBe(0);
    });

    it("go by the next words that stand once when the reader's own stand twice", () => {
      const { viewport, anchor, at, writeDown } = stopped(["Done.", "Done.", "Then the rota."], 1);
      writeDown();
      expect(getThreadReaderAnchorAdjustment(viewport, anchor)).toBe(60);
      expect(renewThreadReaderAnchor(viewport, anchor).block?.element).toBe(at("n2"));
    });

    it("are found when the card they left is gone as well", () => {
      const { viewport, anchor, at, writeDown } = stopped(["One.", "Two."], 1);
      writeDown();
      at("message").remove();
      expect(getThreadReaderAnchorAdjustment(viewport, anchor)).toBe(60);
      const renewed = renewThreadReaderAnchor(viewport, anchor);
      expect(renewed).toMatchObject({ messageId: "stopped", viewportOffset: -160 });
      expect(renewed.block?.element).toBe(at("n1"));
    });

    it("are not taken from a reply that had been stopped before", () => {
      const { viewport, at } = stopped(["One.", "Two."], 1);
      const earlier = document.createElement("article");
      earlier.dataset.messageId = "stopped-earlier";
      earlier.innerHTML = `<div ${STOPPED_BODY}><p>Two.</p></div>`;
      for (const element of [earlier, ...earlier.querySelectorAll("*")]) {
        element.getBoundingClientRect = () => ({ top: -900, bottom: -800 } as DOMRect);
      }
      viewport.prepend(earlier);
      const anchor = captureThreadReaderAnchor(viewport)!;
      expect(anchor.messageId).toBe("reply");
      at("message").remove();
      expect(getThreadReaderAnchorAdjustment(viewport, anchor)).toBeNull();
    });

    it("are left to the path when none of them stands once", () => {
      const twice = stopped(["Done.", "Done."], 1);
      twice.writeDown();
      expect(getThreadReaderAnchorAdjustment(twice.viewport, twice.anchor)).toBe(0);
      // The step above has the same words as the reader's line.
      const step = stopped(["Reading first."], 0);
      step.writeDown();
      expect(getThreadReaderAnchorAdjustment(step.viewport, step.anchor)).toBe(0);
    });
  });

  it("holds the list item, not a bold word in it", () => {
    // jsdom gives an inline element no display of its own.
    const { viewport, at } = placed('<ul id="list"><li id="item">One <strong id="bold" style="display: inline">two</strong></li></ul>', {
      message: [40, 400],
      list: [40, 400],
      item: [60, 200],
      bold: [110, 130],
    });
    expect(captureThreadReaderAnchor(viewport)?.block).toMatchObject({ element: at("item"), path: [0, 0] });
  });

  it("holds a box that scrolls by itself, not a line in it, but goes into one that only scrolls sideways", () => {
    const html = (style: string) => `<div id="box" style="${style}"><div id="line"></div></div>`;
    const places = (): Record<string, [number, number]> => ({ message: [40, 400], box: [40, 300], line: [90, 120] });
    const console = placed(html("overflow-y: auto; max-height: 260px"), places());
    expect(captureThreadReaderAnchor(console.viewport)?.block?.element).toBe(console.at("box"));
    const code = placed(html("overflow-x: auto; overflow-y: auto"), places());
    expect(captureThreadReaderAnchor(code.viewport)?.block?.element).toBe(code.at("line"));
  });

  it("never holds the empty room under a running reply", () => {
    const { viewport, at } = placed('<div id="body" data-glide-body><p id="last"></p><div id="room" data-glide-room></div></div>', {
      message: [40, 160],
      body: [40, 130],
      last: [40, 90],
      room: [90, 120],
    });
    expect(captureThreadReaderAnchor(viewport)?.block).toMatchObject({ element: at("body"), path: [0] });
  });

  it("captures no block for a message with nothing to descend into", () => {
    const viewport = document.createElement("div");
    const message = document.createElement("article");
    message.dataset.messageId = "short";
    viewport.append(message);
    viewport.getBoundingClientRect = () => ({ top: 100 } as DOMRect);
    message.getBoundingClientRect = () => ({ top: 140, bottom: 200 } as DOMRect);

    // A short row is held exactly by its own top edge, so there is nothing a
    // block would add.
    expect(captureThreadReaderAnchor(viewport)).toEqual({
      messageId: "short",
      viewportOffset: 40,
    });
  });

  it("carries an anchor along a scroll: every offset, its blocks' and its fallbacks' included, moves by the scroll", () => {
    const anchor = {
      messageId: "visible",
      viewportOffset: -10,
      block: { path: [2], viewportOffset: -4 },
      fallbacks: [{ messageId: "after", viewportOffset: 110 }],
    };
    expect(shiftThreadReaderAnchor(anchor, -40)).toEqual({
      messageId: "visible",
      viewportOffset: 30,
      block: { path: [2], viewportOffset: 36 },
      fallbacks: [{ messageId: "after", viewportOffset: 150 }],
    });
    expect(shiftThreadReaderAnchor(anchor, 0)).toBe(anchor);
    expect(shiftThreadReaderAnchor({ messageId: "short", viewportOffset: 40 }, 15)).toEqual({ messageId: "short", viewportOffset: 25 });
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

describe("findCurrentAssistantReplyId", () => {
  it("returns the latest assistant reply, or null once a newer human turn follows", () => {
    expect(findCurrentAssistantReplyId([{ id: "u1", role: "user" }, { id: "a1", role: "assistant" }])).toBe("a1");
    expect(findCurrentAssistantReplyId([{ id: "a1", role: "assistant" }, { id: "u2", role: "user" }])).toBeNull();
  });

  it("keeps the reply current across a runtime-injected continuation row", () => {
    const marker = { id: "m1", role: "user", content: [{ type: "text", text: '[[oc:tools-loaded]] {"tools":["job_create"]}' }] };
    expect(findCurrentAssistantReplyId([{ id: "a1", role: "assistant" }, marker])).toBe("a1");
    const human = { id: "u2", role: "user", content: [{ type: "text", text: "and now?" }] };
    expect(findCurrentAssistantReplyId([{ id: "a1", role: "assistant" }, marker, human])).toBeNull();
  });
});
