import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useReorderDrag } from "@/hooks/useReorderDrag";

// JSDOM has no PointerEvent, so fireEvent.pointerMove falls back to a plain
// Event and silently drops clientX/clientY -- which are the only thing this
// hook reads. Extending MouseEvent keeps the coordinates and the button.
class TestPointerEvent extends MouseEvent {
  readonly pointerId: number;
  readonly pointerType: string;
  constructor(type: string, props: PointerEventInit = {}) {
    super(type, props);
    this.pointerId = props.pointerId ?? 1;
    this.pointerType = props.pointerType ?? "touch";
  }
}

// JSDOM implements neither pointer capture nor layout, and both are load-
// bearing here: capture keeps the gesture on the handle after the finger
// leaves it, and each row's rect (below) is how the hook resolves the drop
// target -- nearestItem reads getBoundingClientRect off the elements it
// registered via itemProps' ref, not a point-based hit test.
function installPointerStubs() {
  window.PointerEvent = TestPointerEvent as unknown as typeof PointerEvent;
  Element.prototype.setPointerCapture = vi.fn();
  Element.prototype.releasePointerCapture = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => true);
}

/** Rows are 40px tall starting at y=0, so y=50 lands on row 1. */
const ROW_HEIGHT = 40;

/** Each reorderable row reports a rect from its own data-reorder-item index,
 *  the same attribute itemProps sets -- JSDOM never lays anything out, so
 *  nothing here is real geometry, just this test's stand-in for it. */
function installHitTesting() {
  Element.prototype.getBoundingClientRect = function (this: Element) {
    const raw = this.getAttribute("data-reorder-item");
    const index = raw === null ? 0 : Number(raw);
    const top = index * ROW_HEIGHT;
    return {
      top,
      bottom: top + ROW_HEIGHT,
      left: 0,
      right: 100,
      width: 100,
      height: ROW_HEIGHT,
      x: 0,
      y: top,
      toJSON() {},
    } as DOMRect;
  };
}

function List({ onReorder }: { onReorder: (from: number, to: number) => void }) {
  const reorder = useReorderDrag(onReorder);
  return (
    <div>
      {["alpha", "beta", "gamma"].map((name, i) => (
        <div key={name} {...reorder.itemProps(i)} data-testid={`row-${i}`}>
          <span>{name}</span>
          <button {...reorder.handleProps(i)} aria-label={`Reorder ${name}`} />
        </div>
      ))}
    </div>
  );
}

describe("useReorderDrag", () => {
  beforeEach(() => {
    installPointerStubs();
    installHitTesting();
  });

  it("reorders when the handle is dragged onto another row", () => {
    const onReorder = vi.fn();
    render(<List onReorder={onReorder} />);

    const handle = screen.getByLabelText("Reorder alpha");
    fireEvent.pointerDown(handle, { pointerId: 1, clientY: 5, pointerType: "touch" });
    fireEvent.pointerMove(handle, { pointerId: 1, clientY: 50, pointerType: "touch" });
    fireEvent.pointerUp(handle, { pointerId: 1, clientY: 50, pointerType: "touch" });

    expect(onReorder).toHaveBeenCalledWith(0, 1);
  });

  it("treats a tap on the handle as a tap, not a reorder", () => {
    const onReorder = vi.fn();
    render(<List onReorder={onReorder} />);

    const handle = screen.getByLabelText("Reorder alpha");
    fireEvent.pointerDown(handle, { pointerId: 1, clientY: 5, pointerType: "touch" });
    fireEvent.pointerUp(handle, { pointerId: 1, clientY: 5, pointerType: "touch" });

    expect(onReorder).not.toHaveBeenCalled();
  });

  it("ignores movement below the drag threshold", () => {
    const onReorder = vi.fn();
    render(<List onReorder={onReorder} />);

    const handle = screen.getByLabelText("Reorder alpha");
    fireEvent.pointerDown(handle, { pointerId: 1, clientY: 5, pointerType: "touch" });
    // 2px of finger wobble, still inside row 0's band and under the threshold.
    fireEvent.pointerMove(handle, { pointerId: 1, clientY: 7, pointerType: "touch" });
    fireEvent.pointerUp(handle, { pointerId: 1, clientY: 7, pointerType: "touch" });

    expect(onReorder).not.toHaveBeenCalled();
  });

  it("does not reorder when the drop lands back on the source row", () => {
    const onReorder = vi.fn();
    render(<List onReorder={onReorder} />);

    const handle = screen.getByLabelText("Reorder alpha");
    fireEvent.pointerDown(handle, { pointerId: 1, clientY: 2, pointerType: "touch" });
    fireEvent.pointerMove(handle, { pointerId: 1, clientY: 50, pointerType: "touch" });
    // Dragged away and back again: same row, so nothing to save.
    fireEvent.pointerMove(handle, { pointerId: 1, clientY: 30, pointerType: "touch" });
    fireEvent.pointerUp(handle, { pointerId: 1, clientY: 30, pointerType: "touch" });

    expect(onReorder).not.toHaveBeenCalled();
  });

  it("ignores a right-click drag but still accepts touch", () => {
    const onReorder = vi.fn();
    render(<List onReorder={onReorder} />);

    const handle = screen.getByLabelText("Reorder beta");
    fireEvent.pointerDown(handle, { pointerId: 1, clientY: 45, pointerType: "mouse", button: 2 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientY: 90, pointerType: "mouse", button: 2 });
    fireEvent.pointerUp(handle, { pointerId: 1, clientY: 90, pointerType: "mouse", button: 2 });

    expect(onReorder).not.toHaveBeenCalled();
  });
});
