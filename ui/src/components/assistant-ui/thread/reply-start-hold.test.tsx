/** @vitest-environment jsdom */
/**
 * A tall card keeps the reply's start in view (planning/ui-cards/lanes/thread-2.md, fault 2). On the live hotels
 * check the chat followed the bottom while the reply streamed, the card grew from its 96 px placeholder to 3,795 px
 * in one frame, and the view landed on the card's last line. The thread now asks two things each time its content
 * resizes: which block that holds the reply's start grew (`createBlockGrowthTracker`), and whether following the
 * bottom would carry the start the person is reading out of view (`holdsReplyStart`). jsdom lays nothing out, so
 * the geometry is stubbed on the real elements.
 */
import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBlockGrowthTracker, createBottomSpacer, createFollowSkip, holdsReplyStart, HOLD_REPLY_START } from "./reply-start-hold";

afterEach(() => vi.restoreAllMocks());

/** jsdom 20 has no DOMRect constructor: the rect as `getBoundingClientRect` returns it. */
const rect = (top: number, height: number, width = 720): DOMRect =>
  ({ x: 0, y: top, left: 0, top, width, height, right: width, bottom: top + height, toJSON: () => ({}) }) as DOMRect;

/** A viewport 800 px tall at y 100, scrolled to `scrollTop` of `scrollHeight`. */
function viewportAt(element: HTMLElement, { scrollTop, scrollHeight }: { scrollTop: number; scrollHeight: number }) {
  vi.spyOn(element, "getBoundingClientRect").mockReturnValue(rect(100, 800));
  Object.defineProperty(element, "clientHeight", { configurable: true, value: 800 });
  Object.defineProperty(element, "scrollHeight", { configurable: true, value: scrollHeight });
  element.scrollTop = scrollTop;
}
const place = (element: Element, top: number, height: number) => vi.spyOn(element, "getBoundingClientRect").mockReturnValue(rect(top, height));

/** A thread with an earlier turn and a reply holding a line of text and a card mount. */
function thread(cardFirst = false) {
  render(
    <div data-testid="viewport" style={{ overflowY: "auto" }}>
      <div data-message-id="user-1">Find me hotels in Valletta</div>
      <article data-message-id="reply-1" aria-label="Reply">
        {cardFirst ? null : <p>Here are five stays for the weekend.</p>}
        <div role="region" aria-label="Card" {...{ [HOLD_REPLY_START]: "" }} />
      </article>
    </div>,
  );
  return { viewport: screen.getByTestId("viewport"), reply: screen.getByRole("article", { name: "Reply" }), card: screen.getByRole("region", { name: "Card" }) };
}

describe("which held block grew", () => {
  it("names the block that grew since the last resize, and nothing on its first sighting or when it kept its height", () => {
    const { reply, card } = thread();
    const growth = createBlockGrowthTracker();
    const height = place(card, 600, 96);
    // First seen: the placeholder. Nothing grew yet.
    expect(growth.grown(reply)).toBeNull();
    // The reply's text streamed, the card kept its height.
    expect(growth.grown(reply)).toBeNull();
    // The record arrived: 96 to 3,795 px in one frame.
    height.mockReturnValue(rect(600, 3_795));
    expect(growth.grown(reply)).toBe(card);
    // Only once: the next resize compares against the new height.
    expect(growth.grown(reply)).toBeNull();
    expect(growth.grown(null)).toBeNull();
  });

  it("looks only at blocks marked to hold the reply's start", () => {
    render(
      <article data-message-id="reply-1" aria-label="Reply">
        <div role="img" aria-label="Picture" />
      </article>,
    );
    const growth = createBlockGrowthTracker();
    const picture = place(screen.getByRole("img", { name: "Picture" }), 600, 10);
    expect(growth.grown(screen.getByRole("article"))).toBeNull();
    picture.mockReturnValue(rect(600, 900));
    expect(growth.grown(screen.getByRole("article"))).toBeNull();
  });
});

describe("whether following the bottom would lose the start", () => {
  it("holds a tall card: following would carry the reply's first line off the top of the view", () => {
    const { viewport, reply, card } = thread();
    // Pinned to the bottom before the card grew (5,000 tall, 4,200 scrolled); it grew by 3,699 px.
    viewportAt(viewport, { scrollTop: 4_200, scrollHeight: 8_699 });
    place(reply, 520, 3_900);
    place(card, 600, 3_795);
    expect(holdsReplyStart(viewport, card)).toBe(true);
  });

  it("holds the card's own head when the card opens the reply", () => {
    const { viewport, reply, card } = thread(true);
    viewportAt(viewport, { scrollTop: 4_200, scrollHeight: 8_699 });
    place(reply, 700, 3_800);
    place(card, 700, 3_795);
    expect(holdsReplyStart(viewport, card)).toBe(true);
  });

  it("holds the card's head when the reply's start had already scrolled away", () => {
    const { viewport, reply, card } = thread();
    viewportAt(viewport, { scrollTop: 4_200, scrollHeight: 8_699 });
    place(reply, -1_400, 5_900);
    place(card, 780, 3_795);
    expect(holdsReplyStart(viewport, card)).toBe(true);
  });

  it("follows a short card as before: the start stays in view after the pin", () => {
    const { viewport, reply, card } = thread();
    // The card grew from 96 to 327 px; following moves the view 231 px and the reply's first line stays in it.
    viewportAt(viewport, { scrollTop: 4_200, scrollHeight: 5_231 });
    place(reply, 520, 430);
    place(card, 600, 327);
    expect(holdsReplyStart(viewport, card)).toBe(false);
  });

  it("follows when there is no start in view to keep, or nothing to follow", () => {
    const { viewport, reply, card } = thread();
    viewportAt(viewport, { scrollTop: 4_200, scrollHeight: 8_699 });
    place(reply, -3_000, 7_000);
    place(card, -2_000, 3_795);
    expect(holdsReplyStart(viewport, card)).toBe(false);
    // Already at the bottom: following moves nothing.
    viewportAt(viewport, { scrollTop: 7_899, scrollHeight: 8_699 });
    place(reply, 520, 3_900);
    place(card, 600, 3_795);
    expect(holdsReplyStart(viewport, card)).toBe(false);
  });
});

/**
 * The Valletta card (planning/ui-cards/lanes/live-check-3.md, fault 2; chat f0429e84 on mai): on a wake turn the
 * card's row (`msg-seq-42`) was followed by a teammate's message (a user row carrying `teamChat`) and the reply's live
 * tail (`msg-17`). The thread read growth only inside the newest assistant row, the tail, so the card's growth from
 * 96 to 2,947 px was never seen and the view followed the bottom: the card's head ended 2,607 px above the screen.
 */
function wakeTurn() {
  render(
    <div data-testid="viewport" style={{ overflowY: "auto" }}>
      <div data-message-id="ask" aria-label="Ask" role="note">Find me 4 or 5 nice hotels in Valletta</div>
      <article data-message-id="msg-seq-39" aria-label="Earlier reply">
        <div role="region" aria-label="Earlier card" {...{ [HOLD_REPLY_START]: "" }} />
      </article>
      <article data-message-id="msg-team-wanda" aria-label="Wanda's results" />
      <article data-message-id="msg-seq-42" aria-label="Card reply">
        <p>I have five good options and property photos.</p>
        <div role="region" aria-label="Card" {...{ [HOLD_REPLY_START]: "" }} />
      </article>
      <article data-message-id="msg-client-teammate" aria-label="Wanda's note" />
      <article data-message-id="msg-17" aria-label="Live tail" />
    </div>,
  );
  return {
    viewport: screen.getByTestId("viewport"),
    ask: screen.getByRole("note", { name: "Ask" }),
    reply: screen.getByRole("article", { name: "Card reply" }),
    card: screen.getByRole("region", { name: "Card" }),
    earlier: screen.getByRole("region", { name: "Earlier card" }),
    tail: screen.getByRole("article", { name: "Live tail" }),
  };
}

describe("a card whose row is not the newest in the turn", () => {
  it("names the card that grew anywhere after the operator's message, whatever rows follow it", () => {
    const { viewport, ask, card, earlier } = wakeTurn();
    const growth = createBlockGrowthTracker();
    place(earlier, -300, 327);
    const height = place(card, 244, 96);
    expect(growth.grown(viewport, ask)).toBeNull();
    height.mockReturnValue(rect(244, 2_947));
    expect(growth.grown(viewport, ask)).toBe(card);
  });

  it("does not name a card from before the operator's message", () => {
    render(
      <div data-testid="viewport">
        <article data-message-id="reply-1">
          <div role="region" aria-label="Old card" {...{ [HOLD_REPLY_START]: "" }} />
        </article>
        <div data-message-id="ask-2" role="note" aria-label="Second ask">And in Gozo?</div>
        <article data-message-id="reply-2">
          <div role="region" aria-label="New card" {...{ [HOLD_REPLY_START]: "" }} />
        </article>
      </div>,
    );
    const viewport = screen.getByTestId("viewport");
    const ask = screen.getByRole("note", { name: "Second ask" });
    const old = place(screen.getByRole("region", { name: "Old card" }), 100, 300);
    const fresh = place(screen.getByRole("region", { name: "New card" }), 500, 96);
    const growth = createBlockGrowthTracker();
    expect(growth.grown(viewport, ask)).toBeNull();
    // A picture loads late in the old card: not this turn's, so the follow is left alone.
    old.mockReturnValue(rect(100, 700));
    expect(growth.grown(viewport, ask)).toBeNull();
    fresh.mockReturnValue(rect(500, 2_000));
    expect(growth.grown(viewport, ask)).toBe(screen.getByRole("region", { name: "New card" }));
    // With no operator message in the window the whole thread is the turn.
    old.mockReturnValue(rect(100, 1_200));
    expect(createBlockGrowthTracker().grown(viewport, null)).toBeNull();
  });

  it("holds the card's row's first line in place, read from the row that holds the card", () => {
    const { viewport, reply, card, tail } = wakeTurn();
    // The live frames: pinned at 1,517 of 2,231 in a 714 px view, then the card grew by 2,851 px.
    viewportAt(viewport, { scrollTop: 1_517, scrollHeight: 5_082 });
    place(reply, 304.8, 3_036);
    place(card, 344, 2_947);
    place(tail, 3_500, 30);
    expect(holdsReplyStart(viewport, card)).toBe(true);
  });

  it("holds the card's head when its row's first line has already left the view", () => {
    const { viewport, reply, card } = wakeTurn();
    viewportAt(viewport, { scrollTop: 1_517, scrollHeight: 5_082 });
    place(reply, 40, 3_036);
    place(card, 140, 2_947);
    expect(holdsReplyStart(viewport, card)).toBe(true);
  });

  it("follows when the card grows by less than would carry its row's start out of view", () => {
    const { viewport, reply, card } = wakeTurn();
    // Grown by 150 px: following moves the view 150 px and the row's first line stays in it.
    viewportAt(viewport, { scrollTop: 1_517, scrollHeight: 2_467 });
    place(reply, 304.8, 290);
    place(card, 344, 246);
    expect(holdsReplyStart(viewport, card)).toBe(false);
  });
});

describe("the thread's side of a tab switch's hold", () => {
  it("skips the follow for the frame that paints the switch, once, and lets an unused skip lapse after two frames", () => {
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => frames.push(callback));
    /** One frame: the callbacks queued so far run; what they queue waits for the next. */
    const frame = () => {
      for (const callback of frames.splice(0)) callback(0);
    };
    const skip = createFollowSkip();
    expect(skip.take()).toBe(false);
    skip.set();
    expect(skip.take()).toBe(true);
    expect(skip.take()).toBe(false);
    frame();
    frame();
    // Still set through the frame that paints the switch, for its resize to take.
    skip.set();
    frame();
    expect(skip.take()).toBe(true);
    frame();
    // Two panels of one height: no resize comes to take the skip, and it lapses after two frames.
    skip.set();
    frame();
    frame();
    expect(skip.take()).toBe(false);
    // A newer skip is not cleared by an older one's lapse.
    skip.set();
    frame();
    skip.set();
    frame();
    expect(skip.take()).toBe(true);
  });

  it("keeps room under the last message, trims what has left the view on a scroll, and goes with the next message", () => {
    render(
      <div data-testid="viewport">
        <div role="separator" aria-label="Spacer" />
      </div>,
    );
    const viewport = screen.getByTestId("viewport");
    const spacer = screen.getByRole("separator", { name: "Spacer" });
    const bottom = createBottomSpacer(spacer);
    bottom.extend(250);
    expect(spacer.style.height).toBe("250px");
    vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue(rect(0, 600));
    const place = vi.spyOn(spacer, "getBoundingClientRect").mockReturnValue(rect(350, 250));
    // At the bottom, all of it in view: nothing to trim, nothing moves.
    bottom.trim(viewport);
    expect(bottom.height()).toBe(250);
    // Scrolled up 100 px: the 100 px below the view go.
    place.mockReturnValue(rect(450, 250));
    bottom.trim(viewport);
    expect(bottom.height()).toBe(150);
    // Out of view: gone.
    place.mockReturnValue(rect(700, 150));
    bottom.trim(viewport);
    expect(bottom.height()).toBe(0);
    expect(spacer.style.height).toBe("");
    // The next message takes its place.
    bottom.extend(80);
    bottom.collapse();
    expect(bottom.height()).toBe(0);
  });
});
