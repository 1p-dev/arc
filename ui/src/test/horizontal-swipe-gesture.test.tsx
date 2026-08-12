/** @vitest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useHorizontalSwipeGesture } from "@/hooks/useHorizontalSwipeGesture";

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
