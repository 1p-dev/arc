/** @vitest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react";
import { createPortal } from "react-dom";
import { useRef, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  handlesSidewaysSwipe,
  useDocumentHorizontalSwipeGesture,
  useHorizontalSwipeGesture,
} from "@/hooks/useHorizontalSwipeGesture";

class TestPointerEvent extends MouseEvent {
  readonly pointerId: number;
  readonly pointerType: string;
  readonly isPrimary: boolean;

  constructor(type: string, props: PointerEventInit = {}) {
    super(type, props);
    this.pointerId = props.pointerId ?? 1;
    this.pointerType = props.pointerType ?? "touch";
    this.isPrimary = props.isPrimary ?? true;
  }
}

function installPointerStubs() {
  window.PointerEvent = TestPointerEvent as unknown as typeof PointerEvent;
  Element.prototype.setPointerCapture = vi.fn();
  Element.prototype.releasePointerCapture = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => true);
}

function GestureTarget({
  direction,
  onSwipe,
  onClick,
}: {
  direction: "left" | "right";
  onSwipe: () => void;
  onClick?: () => void;
}) {
  const gesture = useHorizontalSwipeGesture(direction, onSwipe);
  return (
    <div data-testid="gesture-target" {...gesture}>
      <button type="button" onClick={onClick}>Target action</button>
    </div>
  );
}

function swipe(
  target: Element,
  points: { start: [number, number]; move: [number, number]; end?: [number, number] },
  props: PointerEventInit = {},
) {
  const common = { pointerId: 1, pointerType: "touch", isPrimary: true, ...props };
  fireEvent.pointerDown(target, {
    ...common,
    clientX: points.start[0],
    clientY: points.start[1],
  });
  fireEvent.pointerMove(target, {
    ...common,
    clientX: points.move[0],
    clientY: points.move[1],
  });
  const end = points.end ?? points.move;
  fireEvent.pointerUp(target, {
    ...common,
    clientX: end[0],
    clientY: end[1],
  });
}

describe("useHorizontalSwipeGesture", () => {
  beforeEach(installPointerStubs);

  it("commits deliberate swipes in either configured direction", () => {
    const onRight = vi.fn();
    const { unmount } = render(<GestureTarget direction="right" onSwipe={onRight} />);
    let target = screen.getByTestId("gesture-target");
    expect((target as HTMLElement).style.touchAction).toBe("pan-y pinch-zoom");

    swipe(target, { start: [30, 100], move: [90, 102] });
    expect(onRight).toHaveBeenCalledOnce();

    unmount();
    const onLeft = vi.fn();
    render(<GestureTarget direction="left" onSwipe={onLeft} />);
    target = screen.getByTestId("gesture-target");
    swipe(target, { start: [200, 100], move: [140, 98] });
    expect(onLeft).toHaveBeenCalledOnce();
  });

  it("leaves a touch in a dialog opened from inside to the dialog, though React passes it up", () => {
    const onSwipe = vi.fn();
    const onClick = vi.fn();
    function MenuWithDialog() {
      const gesture = useHorizontalSwipeGesture("left", onSwipe);
      return (
        <div data-testid="menu" {...gesture}>
          <button type="button">A row</button>
          {createPortal(<div role="dialog"><button type="button" onClick={onClick}>The picture</button></div>, document.body)}
        </div>
      );
    }
    render(<MenuWithDialog />);
    const picture = screen.getByRole("button", { name: "The picture" });
    swipe(picture, { start: [200, 100], move: [100, 101] });
    expect(onSwipe).not.toHaveBeenCalled();
    expect(Element.prototype.setPointerCapture).not.toHaveBeenCalled();
    fireEvent.click(picture);
    expect(onClick).toHaveBeenCalledOnce();
    // The menu's own rows still swipe it shut.
    swipe(screen.getByRole("button", { name: "A row" }), { start: [200, 100], move: [100, 101] });
    expect(onSwipe).toHaveBeenCalledOnce();
  });

  it("rejects short, wrong-direction and vertical-dominant movement", () => {
    const onSwipe = vi.fn();
    render(<GestureTarget direction="right" onSwipe={onSwipe} />);
    const target = screen.getByTestId("gesture-target");

    swipe(target, { start: [30, 100], move: [72, 101] });
    swipe(target, { start: [80, 100], move: [20, 101] });
    swipe(target, { start: [30, 100], move: [85, 170] });

    expect(onSwipe).not.toHaveBeenCalled();
  });

  it("does not activate a row after a horizontal drag that does not commit", () => {
    const onSwipe = vi.fn();
    const onClick = vi.fn();
    render(<GestureTarget direction="right" onSwipe={onSwipe} onClick={onClick} />);
    const button = screen.getByRole("button", { name: "Target action" });

    swipe(button, { start: [30, 100], move: [65, 101] });
    fireEvent.click(button);

    expect(onSwipe).not.toHaveBeenCalled();
    expect(onClick).not.toHaveBeenCalled();

    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledOnce();
  });

  it("does not capture an ordinary tap on a nested control", () => {
    const onSwipe = vi.fn();
    const onClick = vi.fn();
    render(<GestureTarget direction="left" onSwipe={onSwipe} onClick={onClick} />);
    const button = screen.getByRole("button", { name: "Target action" });

    fireEvent.pointerDown(button, {
      pointerId: 1,
      pointerType: "touch",
      isPrimary: true,
      clientX: 100,
      clientY: 100,
    });
    fireEvent.pointerUp(button, {
      pointerId: 1,
      pointerType: "touch",
      isPrimary: true,
      clientX: 100,
      clientY: 100,
    });
    fireEvent.click(button);

    expect(Element.prototype.setPointerCapture).not.toHaveBeenCalled();
    expect(onSwipe).not.toHaveBeenCalled();
    expect(onClick).toHaveBeenCalledOnce();
  });

  it("resets when the pointer is cancelled", () => {
    const onSwipe = vi.fn();
    render(<GestureTarget direction="right" onSwipe={onSwipe} />);
    const target = screen.getByTestId("gesture-target");

    fireEvent.pointerDown(target, {
      pointerId: 1,
      pointerType: "touch",
      isPrimary: true,
      clientX: 30,
      clientY: 100,
    });
    fireEvent.pointerMove(target, {
      pointerId: 1,
      pointerType: "touch",
      isPrimary: true,
      clientX: 90,
      clientY: 101,
    });
    fireEvent.pointerCancel(target, { pointerId: 1, pointerType: "touch" });
    fireEvent.pointerUp(target, {
      pointerId: 1,
      pointerType: "touch",
      isPrimary: true,
      clientX: 100,
      clientY: 101,
    });

    expect(onSwipe).not.toHaveBeenCalled();
  });

  it("ignores mouse, secondary contacts and multi-touch", () => {
    const onSwipe = vi.fn();
    render(<GestureTarget direction="right" onSwipe={onSwipe} />);
    const target = screen.getByTestId("gesture-target");

    swipe(
      target,
      { start: [30, 100], move: [100, 100] },
      { pointerType: "mouse", button: 0 },
    );
    swipe(
      target,
      { start: [30, 100], move: [100, 100] },
      { pointerId: 2, isPrimary: false },
    );

    fireEvent.pointerDown(target, {
      pointerId: 1,
      pointerType: "touch",
      isPrimary: true,
      clientX: 30,
      clientY: 100,
    });
    fireEvent.pointerDown(target, {
      pointerId: 2,
      pointerType: "touch",
      isPrimary: false,
      clientX: 35,
      clientY: 100,
    });
    fireEvent.pointerMove(target, {
      pointerId: 1,
      pointerType: "touch",
      isPrimary: true,
      clientX: 100,
      clientY: 100,
    });
    fireEvent.pointerUp(target, {
      pointerId: 1,
      pointerType: "touch",
      isPrimary: true,
      clientX: 100,
      clientY: 100,
    });

    expect(onSwipe).not.toHaveBeenCalled();
  });
});

describe("useHorizontalSwipeGesture's pointer capture", () => {
  beforeEach(installPointerStubs);

  // Chrome captures a touch to the element it lands on. The hook takes the
  // capture on its own element when the swipe locks, so the descendant loses
  // its capture and that lostpointercapture bubbles up with the same
  // pointerId. Read as the hook's own, it dropped every drawer swipe one move
  // after the lock (lane shell-swipe, measured in Chrome with touch).
  it("keeps a locked swipe when a descendant loses the touch's implicit capture", () => {
    const onSwipe = vi.fn();
    render(<GestureTarget direction="left" onSwipe={onSwipe} />);
    const button = screen.getByRole("button", { name: "Target action" });
    const touch = { pointerId: 1, pointerType: "touch", isPrimary: true };

    fireEvent.pointerDown(button, { ...touch, clientX: 250, clientY: 400 });
    fireEvent.pointerMove(button, { ...touch, clientX: 224, clientY: 401 });
    fireEvent.lostPointerCapture(button, { ...touch });
    fireEvent.pointerMove(button, { ...touch, clientX: 150, clientY: 402 });
    fireEvent.pointerUp(button, { ...touch, clientX: 94, clientY: 403 });

    expect(onSwipe).toHaveBeenCalledOnce();
  });

  it("ends the swipe when its own element loses the capture", () => {
    const onSwipe = vi.fn();
    render(<GestureTarget direction="left" onSwipe={onSwipe} />);
    const target = screen.getByTestId("gesture-target");
    const touch = { pointerId: 1, pointerType: "touch", isPrimary: true };

    fireEvent.pointerDown(target, { ...touch, clientX: 250, clientY: 400 });
    fireEvent.pointerMove(target, { ...touch, clientX: 224, clientY: 401 });
    fireEvent.lostPointerCapture(target, { ...touch });
    fireEvent.pointerUp(target, { ...touch, clientX: 94, clientY: 403 });

    expect(onSwipe).not.toHaveBeenCalled();
  });
});

/** The edge region's box in these tests: 24 px wide, 24 px in from the left, from the top down to 600. */
const REGION = { left: 24, right: 48, top: 0, bottom: 600, width: 24, height: 600, x: 24, y: 0, toJSON: () => ({}) };

function EdgeSwipePage({ onSwipe, enabled = true, children }: { onSwipe: () => void; enabled?: boolean; children?: ReactNode }) {
  const regionRef = useRef<HTMLDivElement>(null);
  useDocumentHorizontalSwipeGesture({ direction: "right", enabled, regionRef, onSwipe });
  return (
    <div data-testid="page">
      <div ref={regionRef} data-testid="region" aria-hidden="true" className="pointer-events-none" />
      <p data-testid="text">The thread's text, under the region.</p>
      {children}
    </div>
  );
}

function renderEdge(onSwipe: () => void, children?: ReactNode, enabled = true) {
  const view = render(<EdgeSwipePage onSwipe={onSwipe} enabled={enabled}>{children}</EdgeSwipePage>);
  vi.spyOn(screen.getByTestId("region"), "getBoundingClientRect").mockReturnValue(REGION as DOMRect);
  return view;
}

type TouchPoint = { x: number; y: number; id?: number };

/** A touch as the browser sends it: touchstart, moves, touchend, each carrying the finger in `changedTouches`. */
function touchSwipe(target: Element, points: TouchPoint[], { end = true }: { end?: boolean } = {}) {
  const touch = (p: TouchPoint) => ({ identifier: p.id ?? 0, clientX: p.x, clientY: p.y, target });
  const [first, ...rest] = points;
  fireEvent.touchStart(target, { touches: [touch(first)], changedTouches: [touch(first)] });
  for (const p of rest) fireEvent.touchMove(target, { touches: [touch(p)], changedTouches: [touch(p)] });
  if (end) fireEvent.touchEnd(target, { touches: [], changedTouches: [touch(points[points.length - 1])] });
}

describe("useDocumentHorizontalSwipeGesture (the drawer's edge swipe)", () => {
  beforeEach(() => {
    // jsdom's CSS has no touch-action: read what an element was given inline, as a browser computes it.
    const computed = window.getComputedStyle.bind(window);
    vi.spyOn(window, "getComputedStyle").mockImplementation((el: Element) => {
      const style = computed(el);
      return new Proxy(style, {
        get: (target, key) => (key === "touchAction" ? (el as HTMLElement).style.touchAction || "auto" : Reflect.get(target, key)),
      });
    });
  });
  afterEach(() => vi.restoreAllMocks());

  it("opens on a rightward touch swipe that starts in the region over the page", () => {
    const onSwipe = vi.fn();
    renderEdge(onSwipe);
    touchSwipe(screen.getByTestId("text"), [{ x: 36, y: 300 }, { x: 62, y: 301 }, { x: 140, y: 304 }, { x: 192, y: 304 }]);
    expect(onSwipe).toHaveBeenCalledOnce();
  });

  // Chrome ends the pointer stream with pointercancel once it takes the pan
  // for itself, which it does under a region that takes no hits; the touch
  // events go on, uncancelable. Only touchend, with where the finger left,
  // has to arrive.
  it("needs no pointer events, and decides on touchend even when the moves were thinned out", () => {
    const onSwipe = vi.fn();
    renderEdge(onSwipe);
    touchSwipe(screen.getByTestId("text"), [{ x: 36, y: 300 }, { x: 160, y: 302 }]);
    expect(onSwipe).toHaveBeenCalledOnce();
  });

  it("leaves short, leftward, vertical and outside-the-region swipes alone", () => {
    const onSwipe = vi.fn();
    renderEdge(onSwipe);
    const text = screen.getByTestId("text");
    touchSwipe(text, [{ x: 36, y: 300 }, { x: 60, y: 300 }, { x: 76, y: 301 }]);
    touchSwipe(text, [{ x: 40, y: 300 }, { x: 20, y: 300 }, { x: 4, y: 301 }]);
    touchSwipe(text, [{ x: 36, y: 300 }, { x: 40, y: 340 }, { x: 120, y: 360 }]);
    touchSwipe(text, [{ x: 36, y: 200 }, { x: 60, y: 300 }]);
    touchSwipe(text, [{ x: 80, y: 300 }, { x: 120, y: 301 }, { x: 200, y: 302 }]);
    touchSwipe(text, [{ x: 36, y: 640 }, { x: 120, y: 641 }, { x: 200, y: 642 }]);
    expect(onSwipe).not.toHaveBeenCalled();
  });

  it("stops at a touchcancel and at a second finger", () => {
    const onSwipe = vi.fn();
    renderEdge(onSwipe);
    const text = screen.getByTestId("text");
    touchSwipe(text, [{ x: 36, y: 300 }, { x: 120, y: 301 }], { end: false });
    fireEvent.touchCancel(text, { touches: [], changedTouches: [{ identifier: 0, clientX: 120, clientY: 301 }] });
    fireEvent.touchEnd(text, { touches: [], changedTouches: [{ identifier: 0, clientX: 190, clientY: 301 }] });

    fireEvent.touchStart(text, { touches: [{ identifier: 0, clientX: 36, clientY: 300 }], changedTouches: [{ identifier: 0, clientX: 36, clientY: 300 }] });
    fireEvent.touchStart(text, {
      touches: [{ identifier: 0, clientX: 36, clientY: 300 }, { identifier: 1, clientX: 200, clientY: 300 }],
      changedTouches: [{ identifier: 1, clientX: 200, clientY: 300 }],
    });
    fireEvent.touchEnd(text, { touches: [], changedTouches: [{ identifier: 0, clientX: 190, clientY: 301 }] });
    expect(onSwipe).not.toHaveBeenCalled();
  });

  it("is a page swipe only: a touch on a portal or inside a dialog is not over the page", () => {
    const onSwipe = vi.fn();
    renderEdge(
      onSwipe,
      <>
        <div role="dialog" aria-modal="true">
          <p data-testid="in-dialog">A dialog in the page's tree</p>
        </div>
        {createPortal(<p data-testid="in-portal">A card's overlay or a menu, portalled to body</p>, document.body)}
      </>,
    );
    touchSwipe(screen.getByTestId("in-dialog"), [{ x: 36, y: 300 }, { x: 120, y: 301 }, { x: 192, y: 302 }]);
    touchSwipe(screen.getByTestId("in-portal"), [{ x: 36, y: 300 }, { x: 120, y: 301 }, { x: 192, y: 302 }]);
    expect(onSwipe).not.toHaveBeenCalled();
  });

  it("leaves a sideways swipe to a box that can still scroll that way, and to an element that keeps sideways moves", () => {
    const onSwipe = vi.fn();
    renderEdge(
      onSwipe,
      <>
        <pre data-testid="code" style={{ overflowX: "auto" }}>const a = 1;</pre>
        <div data-testid="slider" style={{ touchAction: "none" }}><span data-testid="thumb">thumb</span></div>
        <div data-testid="pan-y" style={{ touchAction: "pan-y pinch-zoom" }}>swipeable row</div>
      </>,
    );
    const code = screen.getByTestId("code");
    Object.defineProperty(code, "scrollWidth", { configurable: true, value: 800 });
    Object.defineProperty(code, "clientWidth", { configurable: true, value: 370 });
    const swipeRight = (el: Element) => touchSwipe(el, [{ x: 36, y: 300 }, { x: 120, y: 301 }, { x: 192, y: 302 }]);

    code.scrollLeft = 60;
    swipeRight(code);
    swipeRight(screen.getByTestId("thumb"));
    swipeRight(screen.getByTestId("pan-y"));
    expect(onSwipe).not.toHaveBeenCalled();

    // At its start the box cannot scroll further back, so the swipe is the page's.
    code.scrollLeft = 0;
    swipeRight(code);
    expect(onSwipe).toHaveBeenCalledOnce();
  });

  it("reads the scroll and touch-action of the way up to the page only", () => {
    const page = document.createElement("div");
    const box = document.createElement("div");
    const leaf = document.createElement("span");
    page.append(box);
    box.append(leaf);
    document.body.append(page);
    Object.defineProperty(box, "scrollWidth", { configurable: true, value: 500 });
    Object.defineProperty(box, "clientWidth", { configurable: true, value: 300 });
    box.style.overflowX = "scroll";
    box.scrollLeft = 120;
    // Leftward: 500 - 300 - 120 = 80 px of room ahead.
    expect(handlesSidewaysSwipe(leaf, page, "right")).toBe(true);
    expect(handlesSidewaysSwipe(leaf, page, "left")).toBe(true);
    box.scrollLeft = 200;
    expect(handlesSidewaysSwipe(leaf, page, "left")).toBe(false);
    box.scrollLeft = 0;
    expect(handlesSidewaysSwipe(leaf, page, "right")).toBe(false);
    page.style.touchAction = "none";
    expect(handlesSidewaysSwipe(leaf, page, "right")).toBe(false);
    page.remove();
  });

  it("listens only while enabled, passively, and lets go on unmount", () => {
    const add = vi.spyOn(document, "addEventListener");
    const remove = vi.spyOn(document, "removeEventListener");
    const onSwipe = vi.fn();
    const { rerender, unmount } = renderEdge(onSwipe, undefined, false);
    expect(add.mock.calls.filter(([type]) => String(type).startsWith("touch"))).toEqual([]);

    rerender(<EdgeSwipePage onSwipe={onSwipe} enabled />);
    const touchCalls = add.mock.calls.filter(([type]) => String(type).startsWith("touch"));
    expect(touchCalls.map(([type]) => type).sort()).toEqual(["touchcancel", "touchend", "touchmove", "touchstart"]);
    for (const [, , options] of touchCalls) expect(options).toMatchObject({ capture: true, passive: true });
    // No pointer listener on the document: the pointer stream ends in pointercancel under a region that takes no hits.
    expect(add.mock.calls.some(([type]) => String(type).startsWith("pointer"))).toBe(false);

    unmount();
    expect(remove.mock.calls.filter(([type]) => String(type).startsWith("touch")).length).toBe(4);
  });
});
