/**
 * The measured Button never fades its label or puts it on a fractional pixel
 * (the operator's Book on the hotels card, 2026-10-08: the label shook,
 * shimmered and settled a pixel after the move; the demo's Btn construction,
 * DEMO-LOG "The measured button, later the same day"). The pill's width is
 * written in whole pixels on every frame, snapped once within a pixel, and the
 * last frame is the settled width; a change rolls the labels 20 px in whole
 * pixels and leaves no transform at rest; no label carries an opacity; the
 * pill has no layout projection. The per-frame browser capture, under a
 * paused clock, is `.local/cards-shots/parity/tools/button-frames.mjs`.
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

import { act } from "@testing-library/react";
import Button from "./Button";
import { animatePillWidth, pillPadding, pillWidth, rollFrame, widthFrame } from "./pill";
import { host } from "./test-host";

const book = { event: { name: "choose" } };

describe("the measured Button's frames", () => {
  beforeEach(() => {
    motionCalls.list = [];
  });

  it("sizes the pill to its label rounded up to a whole pixel, and the padding either side", () => {
    expect(pillPadding(undefined)).toBe(14);
    expect(pillPadding("sm")).toBe(12);
    expect(pillWidth(31.11, 14)).toBe(60);
    expect(pillWidth(32, 14)).toBe(60);
    expect(pillWidth(32.004, 14)).toBe(60);
    expect(pillWidth(31.2, 12)).toBe(56);
  });

  it("writes whole pixels on every frame of a width change, snaps within a pixel, and the last frame is the settled width", () => {
    expect(widthFrame(82.5, 84)).toBe(83);
    expect(widthFrame(83.2, 84)).toBe(84);
    expect(widthFrame(84.9, 84)).toBe(84);
    const el = document.createElement("button");
    animatePillWidth(el, 60, 84, false);
    const call = motionCalls.list.at(-1);
    expect(call).toMatchObject({ from: 60, to: 84, options: { type: "spring", bounce: 0 } });
    const onUpdate = call?.options.onUpdate as (value: number) => void;
    const frames: string[] = [];
    for (const value of [61.2, 70.73, 79.5, 82.49, 83.1, 83.97]) {
      onUpdate(value);
      frames.push(el.style.width);
    }
    expect(frames).toEqual(["61px", "71px", "80px", "82px", "84px", "84px"]);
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

  it("rolls the labels 20 px in whole-pixel steps on a change, leaves none at rest, and never fades a label", () => {
    expect([19.6, 10.5, 0.4].map(rollFrame)).toEqual([20, 11, 0]);
    const h = host();
    const { container, rerender } = render(<Button {...h} label="Book" action={book} />);
    const pill = () => container.querySelector(".uc-btn") as HTMLElement;
    const labels = () => [...container.querySelectorAll<HTMLElement>(".uc-btn-inner")];
    expect(pill().style.transform).toBe("");
    expect(pill().style.width).toMatch(/^\d+px$/);
    expect(labels()).toHaveLength(1);

    rerender(<Button {...h} label="Book" action={book} sending="choose" />);
    expect(pill()).toHaveAttribute("aria-busy", "true");
    // The old face stays to leave, hidden from a screen reader; the new one starts a whole 20 px below its window.
    expect(labels()).toHaveLength(2);
    expect(labels()[0]?.parentElement).toHaveAttribute("aria-hidden", "true");
    expect(labels()[1]?.style.transform).toBe("translateY(20px)");
    const roll = motionCalls.list.find((call) => call.from === 20 && call.to === 0);
    expect(roll?.options).toMatchObject({ duration: 0.18 });
    const onUpdate = roll?.options.onUpdate as (value: number) => void;
    act(() => onUpdate(12.6));
    expect(labels()[1]?.style.transform).toBe("translateY(13px)");
    expect(labels()[0]?.style.transform).toBe("translateY(-7px)");
    act(() => onUpdate(0.3));
    expect(labels()[1]?.style.transform).toBe("none");
    act(() => (roll?.options.onComplete as () => void)());
    expect(labels()).toHaveLength(1);
    expect(labels()[0]?.style.transform).toBe("none");

    rerender(<Button {...h} label="Book" action={book} answered="choose" />);
    expect(pill()).toHaveAttribute("data-done", "true");
    for (const label of labels()) expect(label.style.opacity).toBe("");
    expect(pill().style.transform).toBe("");
  });
});
