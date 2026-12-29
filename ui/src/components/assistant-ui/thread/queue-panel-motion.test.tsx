import { act, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { selfRemainder } from "@/lib/self-moving-height";
import { useEasedHeight, useQueueFrame } from "./queue-panel-motion";

const motion = vi.hoisted(() => ({
  tweens: [] as { from: number; to: number; delay?: number; stop: () => void; onUpdate: (value: number) => void }[],
}));
vi.mock("@/components/ui-cards/components/motion", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/ui-cards/components/motion")>()),
  tween: (from: number, to: number, options: { delay?: number; onUpdate: (value: number) => void }) => {
    const move = { from, to, delay: options.delay, stop: vi.fn(), onUpdate: options.onUpdate };
    motion.tweens.push(move);
    return move;
  },
}));

function Panel({ rows }: { rows: string[] }) {
  const { box, inner } = useEasedHeight(rows, rows.length === 0);
  return (
    <div ref={box} data-testid="box">
      <div ref={inner} data-rows={rows.length}>
        {rows.join()}
      </div>
    </div>
  );
}

afterEach(() => {
  motion.tweens.length = 0;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("useEasedHeight", () => {
  it("measures a changed queue with the box still at the height it was drawn at", () => {
    // jsdom lays nothing out: a row is 28 px, and each read notes how tall the box was then.
    const boxWhenRead: string[] = [];
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      if (this.dataset.rows === undefined) return Number.parseFloat(this.style.height) || 0;
      boxWhenRead.push(this.parentElement!.style.height);
      return Number(this.dataset.rows) * 28;
    });
    const { rerender, getByTestId } = render(<Panel rows={["a", "b"]} />);
    expect(getByTestId("box").style.height).toBe("auto");
    boxWhenRead.length = 0;
    rerender(<Panel rows={["a"]} />);
    expect(boxWhenRead[0]).toBe("56px");
  });

  it("closes immediately under reduced motion once the queue empties", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }));
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return Number(this.dataset.rows ?? 0) * 28;
    });
    const { rerender, getByTestId } = render(<Panel rows={["a"]} />);
    rerender(<Panel rows={[]} />);
    expect(getByTestId("box").style.height).toBe("0px");
    expect(motion.tweens).toHaveLength(0);
  });

  it("defers a shrinking tween to the frame's ResizeObserver with no fixed delay, and cancels if interrupted", () => {
    const callbacks: Array<() => void> = [];
    const disconnect = vi.fn();
    class FakeResizeObserver {
      callback: () => void;
      constructor(cb: () => void) {
        this.callback = cb;
      }
      observe() {
        callbacks.push(this.callback);
      }
      unobserve() {}
      disconnect() {
        disconnect();
      }
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.dataset.rows === undefined ? Number.parseFloat(this.style.height) || 0 : Number(this.dataset.rows) * 28;
    });

    const { rerender, getByTestId, unmount } = render(<Panel rows={["a"]} />);
    rerender(<Panel rows={[]} />);
    // Held at its drawn height until the frame's ResizeObserver runs alongside row-glide.
    expect(getByTestId("box").style.height).toBe("28px");
    expect(motion.tweens).toHaveLength(0);
    expect(callbacks).toHaveLength(1);

    act(() => callbacks[0]!());
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(motion.tweens).toHaveLength(1);
    expect(motion.tweens[0]).toMatchObject({ from: 28, to: 0, delay: undefined });

    // Fractional tween updates record a sub-pixel remainder that clears when the tween stops.
    act(() => motion.tweens[0]!.onUpdate(0.39));
    expect(selfRemainder(document.body, getByTestId("box"), true)).toBeCloseTo(-0.39, 6);

    // Interrupted before a second shrink's observer fires: clears remainder and disconnects without starting a stale tween.
    rerender(<Panel rows={["a", "b"]} />);
    expect(selfRemainder(document.body, getByTestId("box"), true)).toBe(0);
    act(() => motion.tweens[1]!.onUpdate(56));
    rerender(<Panel rows={["a"]} />);
    expect(callbacks).toHaveLength(2);
    unmount();
    act(() => callbacks[1]!());
    expect(motion.tweens).toHaveLength(2);
  });

  it("goes on with a move when the same rows come again, and starts a new one for another height", () => {
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.dataset.rows === undefined ? Number.parseFloat(this.style.height) || 0 : Number(this.dataset.rows) * 28;
    });
    const { rerender, getByTestId, unmount } = render(<Panel rows={[]} />);
    rerender(<Panel rows={["a"]} />);
    expect(motion.tweens.map(({ from, to }) => [from, to])).toEqual([[0, 28]]);
    act(() => motion.tweens[0].onUpdate(13));
    rerender(<Panel rows={["a"]} />);
    expect(motion.tweens).toHaveLength(1);
    expect(motion.tweens[0].stop).not.toHaveBeenCalled();
    expect(getByTestId("box").style.height).toBe("13px");

    rerender(<Panel rows={["a", "b"]} />);
    expect(motion.tweens[0].stop).toHaveBeenCalledTimes(1);
    expect(motion.tweens.map(({ from, to }) => [from, to])).toEqual([[0, 28], [13, 56]]);
    unmount();
    expect(motion.tweens[1].stop).toHaveBeenCalledTimes(1);
  });
});

function FrameProbe({ count }: { count: number }) {
  const { framedCount, closing } = useQueueFrame(count);
  return <div data-testid="frame" data-count={framedCount} data-closing={String(closing)} />;
}

describe("useQueueFrame", () => {
  it("drops the queue frame immediately under reduced motion", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }));
    const { rerender, getByTestId } = render(<FrameProbe count={1} />);
    expect(getByTestId("frame")).toHaveAttribute("data-count", "1");
    rerender(<FrameProbe count={0} />);
    expect(getByTestId("frame")).toHaveAttribute("data-count", "0");
    expect(getByTestId("frame")).toHaveAttribute("data-closing", "false");
  });
});
