import { act, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useEasedHeight } from "./queue-panel-motion";

const motion = vi.hoisted(() => ({ tweens: [] as { from: number; to: number; stop: () => void; onUpdate: (value: number) => void }[] }));
vi.mock("@/components/ui-cards/components/motion", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/ui-cards/components/motion")>()),
  tween: (from: number, to: number, options: { onUpdate: (value: number) => void }) => {
    const move = { from, to, stop: vi.fn(), onUpdate: options.onUpdate };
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

  it("keeps the last row for a moment under reduced motion, until a joining message's bubble is drawn", () => {
    vi.useFakeTimers();
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }));
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return Number(this.dataset.rows ?? 0) * 28;
    });
    const { rerender, getByTestId } = render(<Panel rows={["a"]} />);
    rerender(<Panel rows={[]} />);
    expect(getByTestId("box").style.height).toBe("28px");
    act(() => void vi.advanceTimersByTime(50));
    expect(getByTestId("box").style.height).toBe("0px");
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
