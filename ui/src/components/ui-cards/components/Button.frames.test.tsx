/**
 * The measured Button never moves or fades its label (the operator's Book on
 * the hotels card, 2026-10-08: the label shook, shimmered and settled a pixel
 * after the move). The pill's width is written in whole pixels on every frame
 * and the last frame is the settled width; the content carries no transform
 * and no opacity in any state, only the clip of its wipe; the pill has no
 * layout projection. The per-frame browser capture is
 * `.local/cards-shots/parity/tools/button-frames.mjs`.
 */
import { render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const motionCalls = vi.hoisted(() => ({ list: [] as Array<{ from: number; to: number; options: Record<string, unknown> }> }));

vi.mock("framer-motion", async (importOriginal) => {
  const actual = await importOriginal<typeof import("framer-motion")>();
  return {
    ...actual,
    // Only the numeric width tween is caught; everything else is Motion's own.
    animate: (from: unknown, to: unknown, options: Record<string, unknown>) => {
      if (typeof from === "number" && typeof to === "number") {
        motionCalls.list.push({ from, to, options });
        return { stop: vi.fn() };
      }
      return (actual.animate as (...args: unknown[]) => unknown)(from, to, options);
    },
  };
});

import Button, { animatePillWidth, pillWidth } from "./Button";
import { host } from "./test-host";

const book = { event: { name: "choose" } };

describe("the measured Button's frames", () => {
  beforeEach(() => {
    motionCalls.list = [];
  });

  it("sizes the pill to its content and padding, rounded up to a whole pixel", () => {
    expect(pillWidth(52.3, 14)).toBe(81);
    expect(pillWidth(53, 14)).toBe(81);
    expect(pillWidth(53.004, 14)).toBe(81);
    expect(pillWidth(53.2, 12)).toBe(78);
  });

  it("writes whole pixels on every frame of a width change, and the last frame is the settled width", () => {
    const el = document.createElement("button");
    animatePillWidth(el, 81, 84, false);
    const call = motionCalls.list.at(-1);
    expect(call).toMatchObject({ from: 81, to: 84, options: { type: "spring", bounce: 0 } });
    const onUpdate = call?.options.onUpdate as (value: number) => void;
    const frames: string[] = [];
    for (const value of [81.2, 81.73, 82.5, 83.49, 83.97, 84]) {
      onUpdate(value);
      frames.push(el.style.width);
    }
    expect(frames).toEqual(["81px", "82px", "83px", "83px", "84px", "84px"]);
    (call?.options.onComplete as () => void)();
    expect(el.style.width).toBe(frames.at(-1));
  });

  it("writes the end at once when there is nothing to move or motion is reduced, and a stopped move lands on its end", () => {
    const el = document.createElement("button");
    animatePillWidth(el, 81, 81, false);
    expect(el.style.width).toBe("81px");
    animatePillWidth(el, 81, 90, true);
    expect(el.style.width).toBe("90px");
    expect(motionCalls.list).toHaveLength(0);
    const stop = animatePillWidth(el, 90, 70, false);
    (motionCalls.list.at(-1)?.options.onUpdate as (value: number) => void)(84.6);
    expect(el.style.width).toBe("85px");
    stop();
    expect(el.style.width).toBe("70px");
  });

  it("never puts a transform or an opacity on the label, through idle, busy and Done, nor a layout transform on the pill", () => {
    const h = host();
    const { container, rerender } = render(<Button {...h} label="Book" action={book} />);
    const check = () => {
      const pill = container.querySelector(".uc-btn") as HTMLElement;
      expect(pill.style.transform).toBe("");
      expect(pill.style.width).toMatch(/^\d+px$/);
      for (const inner of container.querySelectorAll<HTMLElement>(".uc-btn-inner")) {
        expect(inner.style.transform).toBe("");
        expect(inner.style.opacity).toBe("");
      }
    };
    check();
    rerender(<Button {...h} label="Book" action={book} sending="choose" />);
    check();
    expect(container.querySelector(".uc-btn")).toHaveAttribute("aria-busy", "true");
    rerender(<Button {...h} label="Book" action={book} answered="choose" />);
    check();
    expect(container.querySelector(".uc-btn")).toHaveAttribute("data-done", "true");
  });
});
