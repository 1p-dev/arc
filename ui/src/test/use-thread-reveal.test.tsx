/** @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import path from "node:path";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useThreadReveal } from "@/components/assistant-ui/thread/useThreadReveal";
import { rememberHeight } from "@/components/ui-cards/chat/heights";

type Props = Parameters<typeof useThreadReveal>[0];

/** Viewport double: scrollHeight is what the settle loop watches, scrollTop is
 *  what the bottom pin writes. A real element spanning y 0 to 800, so the
 *  settle's look for a card still drawing reads real markup. */
function fakeViewport(scrollHeight: number) {
  const viewport = document.createElement("div");
  Object.defineProperty(viewport, "scrollHeight", { value: scrollHeight, writable: true });
  Object.defineProperty(viewport, "scrollTop", { value: 0, writable: true });
  viewport.getBoundingClientRect = () => ({ top: 0, bottom: 800 }) as DOMRect;
  return viewport;
}

/** A card still drawing, its place at `top`: the marker ui-cards/chat/UiCardEntry.tsx lays over the place its mount
 *  holds until the record and the chunk are in. */
function drawingCard(viewport: HTMLElement, top: number, height = 96) {
  const place = document.createElement("div");
  place.setAttribute("data-ui-cards", "skeleton");
  place.getBoundingClientRect = () => ({ top, bottom: top + height }) as DOMRect;
  viewport.appendChild(place);
  return place;
}

/** A card still drawing inside its mount, as UiCardEntry renders it: the marker over the place the mount holds. */
function drawingCardInMount(viewport: HTMLElement, uiId: string, top: number, height: number, width = 720) {
  const mount = document.createElement("div");
  mount.setAttribute("data-ui-cards", "mount");
  mount.setAttribute("data-ui-id", uiId);
  mount.getBoundingClientRect = () => ({ top, bottom: top + height, width, height }) as DOMRect;
  viewport.appendChild(mount);
  const place = document.createElement("div");
  place.setAttribute("data-ui-cards", "skeleton");
  place.getBoundingClientRect = () => ({ top, bottom: top + height }) as DOMRect;
  mount.appendChild(place);
  return place;
}

function renderReveal(overrides: Partial<Props> = {}) {
  const viewport = fakeViewport(1000);
  const props: Props = {
    messageCount: 5,
    suppressAutoScroll: false,
    seededFromRevisitCache: false,
    viewportRef: { current: viewport },
    ...overrides,
  };
  const view = renderHook((p: Props) => useThreadReveal(p), { initialProps: props });
  return { ...view, viewport: props.viewportRef.current, props };
}

const frame = () => act(() => vi.advanceTimersByTime(16));

describe("useThreadReveal", () => {
  let start = 0;
  beforeEach(() => {
    vi.useFakeTimers();
    start = Date.now();
    window.localStorage.clear();
  });
  afterEach(() => {
    vi.useRealTimers();
    window.localStorage.clear();
  });

  it("stays hidden while the thread is empty", () => {
    const { result } = renderReveal({ messageCount: 0 });
    frame();
    frame();
    expect(result.current).toBe(false);
  });

  it("pins the bottom and reveals an empty thread once non-message content is ready", () => {
    const { result, viewport, rerender, props } = renderReveal({ messageCount: 0, hasContent: false });
    frame();
    frame();
    expect(result.current).toBe(false);
    expect(viewport!.scrollTop).toBe(0);

    rerender({ ...props, messageCount: 0, hasContent: true });
    frame();
    frame();
    frame();
    expect(result.current).toBe(false);
    frame();
    expect(result.current).toBe(true);
    expect(viewport!.scrollTop).toBe(viewport!.scrollHeight);
  });

  it("reveals a revisit-cache seed immediately, pinned to the bottom, no frames needed", () => {
    // No frame() calls: the fast path must not depend on the rAF loop. If the
    // seeded branch regresses into the settle heuristic, this stays false.
    const { result, viewport } = renderReveal({ seededFromRevisitCache: true });
    expect(result.current).toBe(true);
    expect(viewport!.scrollTop).toBe(viewport!.scrollHeight);
  });

  it("reveals immediately for a scroll target without force-pinning", () => {
    const { result, viewport } = renderReveal({ suppressAutoScroll: true });
    expect(result.current).toBe(true);
    expect(viewport!.scrollTop).toBe(0);
  });

  it("waits for three stable-height frames on a fresh fetch, holding the bottom", () => {
    const { result, viewport } = renderReveal();
    expect(result.current).toBe(false);
    frame();
    frame();
    frame();
    expect(result.current).toBe(false);
    frame();
    expect(result.current).toBe(true);
    expect(viewport!.scrollTop).toBe(viewport!.scrollHeight);
  });

  it("restarts the stability count when content keeps growing, then reveals at the cap", () => {
    const { result, viewport } = renderReveal();
    for (let i = 0; i < 20; i += 1) {
      (viewport as { scrollHeight: number }).scrollHeight += 50;
      frame();
    }
    expect(result.current).toBe(false);
    // 450ms safety cap: a never-quiet thread still shows promptly.
    for (let i = 0; i < 10; i += 1) {
      (viewport as { scrollHeight: number }).scrollHeight += 50;
      frame();
    }
    expect(result.current).toBe(true);
  });

  // 46b9349d at 1440 (2026-10-13): the chat opens with a Files tab beside it, and the tab's arrival makes the composer
  // flat, taking 32 px of room from under it. Animated over 300 ms, that changed the transcript's height on every
  // frame, the settle never saw three quiet frames, and the chat showed at the 450 ms cap, 765 ms after the open answer.
  describe("a change of layout while the thread settles", () => {
    it("is one change when instant: shown three quiet frames after it, not at the cap", () => {
      const { result, viewport } = renderReveal();
      frame();
      (viewport as { scrollHeight: number }).scrollHeight = 1032;
      frame();
      frame(); frame();
      expect(result.current).toBe(false);
      frame();
      expect(result.current).toBe(true);
      expect(Date.now() - start).toBeLessThan(100);
    });

    it("is instant around the transcript: the composer's room below it has no transition (private-repo/1p/plans/panels/ B7)", () => {
      const composer = readFileSync(path.resolve(__dirname, "../components/assistant-ui/thread/composer.tsx"), "utf8");
      const root = composer.match(/<div className=\{cn\("relative z-30[^"]*"/)?.[0];
      expect(root).toBeDefined();
      expect(root).not.toMatch(/transition/);
    });
  });

  describe("holdReveal: the detected short chat whose opening page left out its start", () => {
    it("stays hidden while held, however stable the height, and keeps the bottom pinned", () => {
      const { result, viewport } = renderReveal({ holdReveal: true });
      for (let i = 0; i < 20; i += 1) frame(); // 320ms
      expect(result.current).toBe(false);
      expect(viewport!.scrollTop).toBe(viewport!.scrollHeight);
    });

    it("settles afresh once the older page lands: three stable frames, not at once on a stale cap", () => {
      const { result, viewport, rerender, props } = renderReveal({ holdReveal: true });
      for (let i = 0; i < 6; i += 1) frame(); // ~100ms: the page's round trip
      expect(result.current).toBe(false);
      (viewport as { scrollHeight: number }).scrollHeight = 1400;
      rerender({ ...props, holdReveal: false, messageCount: 7 });
      frame();
      expect(result.current).toBe(false);
      frame();
      frame();
      frame();
      expect(result.current).toBe(true);
      expect(viewport!.scrollTop).toBe(1400);
    });

    it("never holds past the 400ms cap", () => {
      const { result } = renderReveal({ holdReveal: true });
      for (let i = 0; i < 24; i += 1) frame(); // 384ms
      expect(result.current).toBe(false);
      for (let i = 0; i < 6; i += 1) frame();
      expect(result.current).toBe(true);
    });

    it("keeps the cap from the hold's start when the message count moves under it", () => {
      const { result, rerender, props } = renderReveal({ holdReveal: true });
      for (let i = 0; i < 12; i += 1) frame(); // 192ms
      rerender({ ...props, holdReveal: true, messageCount: 6 }); // the settle restarts
      for (let i = 0; i < 12; i += 1) frame(); // 384ms from the hold's start
      expect(result.current).toBe(false);
      for (let i = 0; i < 6; i += 1) frame(); // past 400ms: released, settles
      expect(result.current).toBe(true);
    });

    it("costs nothing when not held: the plain three-frame settle", () => {
      const { result } = renderReveal({ holdReveal: false });
      frame(); frame(); frame();
      expect(result.current).toBe(false);
      frame();
      expect(result.current).toBe(true);
    });
  });

  // The review of 2026-10-13 on 8885b3a2: on every cold load the card in view
  // grew from its 96 px place to its height after the reveal (375 to 927 px
  // for its row at 1440, 556 to 1,209 at 390, 91 ms to 1.0 s after the fade
  // in), and the follow kept the bottom, so everything above its foot moved.
  describe("a card in view still drawing", () => {
    it("holds a reveal that is due while the card's place is in view, then settles afresh once it draws", () => {
      const { result, viewport } = renderReveal();
      const place = drawingCard(viewport!, 600);
      for (let i = 0; i < 30; i += 1) frame(); // 480ms: the plain settle was due at the fourth frame
      expect(result.current).toBe(false);
      expect(viewport!.scrollTop).toBe(1000);
      // The card draws: the marker goes and the place grows to the card's height.
      place.remove();
      (viewport as { scrollHeight: number }).scrollHeight = 1552;
      frame();
      expect(result.current).toBe(false);
      frame(); frame(); frame();
      expect(result.current).toBe(true);
      expect(viewport!.scrollTop).toBe(1552);
    });

    it("is not held by a card above the view: pinned to the bottom, its growth moves nothing on screen", () => {
      const { result, viewport } = renderReveal();
      drawingCard(viewport!, -400);
      frame(); frame(); frame();
      expect(result.current).toBe(false);
      frame();
      expect(result.current).toBe(true);
    });

    it("holds 1.5s at most past the reveal that was due", () => {
      const { result, viewport } = renderReveal();
      drawingCard(viewport!, 700);
      for (let i = 0; i < 4 + 88; i += 1) frame(); // 1.41s past the due reveal
      expect(result.current).toBe(false);
      for (let i = 0; i < 8; i += 1) frame(); // past 1.5s: shown, the card still drawing
      expect(result.current).toBe(true);
    });

    it("keeps to the cap while the height never settles: shown 1.5s past the due reveal, not at the next due point", () => {
      // The review of 2026-10-13: a height growing 3 px a frame (a streaming reply) restarted the settle after each
      // pass, the cap was read only when the settle came due again, and the thread showed 1.87 s past the due point.
      const { result, viewport } = renderReveal();
      drawingCard(viewport!, 600);
      const grow = () => {
        (viewport as { scrollHeight: number }).scrollHeight += 3;
        frame();
      };
      // The never-quiet settle is due after 450 ms; the hold starts there.
      let due = 0;
      while (!due) {
        grow();
        if (Date.now() - start > 450) due = Date.now();
      }
      while (Date.now() - due < 1_450) grow();
      expect(result.current).toBe(false);
      while (Date.now() - due < 1_500 + 64) grow();
      expect(result.current).toBe(true);
    });

    it("is not held by a card this browser has seen draw: its mount already holds the card's height", () => {
      // The review of 2026-10-13, warm reloads of 8885b3a2: the mount held 647.9 px from the first frame, the marker
      // only lay over it, and the hold delayed the reveal 333 ms to 1.5 s for no move at all.
      rememberHeight("card-seen", 720, 647.875);
      const { result, viewport } = renderReveal();
      drawingCardInMount(viewport!, "card-seen", 100, 647.875);
      frame(); frame(); frame();
      expect(result.current).toBe(false);
      frame();
      expect(result.current).toBe(true);
    });

    it("holds for a card in its mount that this browser has not seen draw", () => {
      rememberHeight("card-seen", 720, 647.875);
      const { result, viewport } = renderReveal();
      drawingCardInMount(viewport!, "card-new", 600, 96);
      for (let i = 0; i < 30; i += 1) frame();
      expect(result.current).toBe(false);
    });

    it("holds for a mount still at the placeholder when the card's height was remembered after the mount read it", () => {
      // The review of 2026-10-13: the mount reads the store once, as it first lays out, and the settle read it again
      // at every due point. A height written in between (another tab, a second mount of the same card) read as a
      // remembered place while the mount still held 96 px.
      const { result, viewport } = renderReveal();
      drawingCardInMount(viewport!, "card-late", 600, 96);
      rememberHeight("card-late", 720, 647.875);
      for (let i = 0; i < 30; i += 1) frame();
      expect(result.current).toBe(false);
    });

    it("holds for a card seen only at another width: its mount reserves the nearest width's height, a guess", () => {
      // The review of 2026-10-13 on 8885b3a2: remembered at a mount width of 720, shown at 485 (the chat at 820), the
      // mount reserved the 720 height and the card drew 21 px taller after the reveal, moving every row on screen.
      rememberHeight("card-wide", 720, 647.875);
      const { result, viewport } = renderReveal();
      drawingCardInMount(viewport!, "card-wide", 100, 647.875, 485);
      for (let i = 0; i < 30; i += 1) frame(); // 480ms: the plain settle was due at the fourth frame
      expect(result.current).toBe(false);
      for (let i = 0; i < 4 + 94; i += 1) frame(); // past the 1.5s cap: shown, the card still drawing
      expect(result.current).toBe(true);
    });

    it("is not held once the card has drawn at this width too, the reserve then exact", () => {
      rememberHeight("card-wide", 720, 647.875);
      rememberHeight("card-wide", 485, 668.875);
      const { result, viewport } = renderReveal();
      drawingCardInMount(viewport!, "card-wide", 100, 668.875, 485);
      frame(); frame(); frame();
      expect(result.current).toBe(false);
      frame();
      expect(result.current).toBe(true);
    });
  });
});
