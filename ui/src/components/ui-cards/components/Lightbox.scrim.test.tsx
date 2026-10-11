/**
 * The viewer's scrim blurs only while the picture stands still (DECISIONS 87, lane cards-scrim, as the fan's): a
 * backdrop blur is drawn again on every frame anything moves over it, so it arrives once the open has landed and leaves
 * before the picture moves back. The look at rest is the same scrim. jsdom lays nothing out and has no Web Animations:
 * the thumbnail's box and the picture's natural size are given, as in Lightbox.handoff.test.tsx, and the scrim's blur
 * transition is stood in for by `Element.getAnimations`, finished when the test says.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { cancelFrame, frame } from "framer-motion";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Image from "./Image";
import { host } from "./test-host";

const BOX = { left: 100, top: 200, width: 320, height: 180 };
const saved = new Map<string, PropertyDescriptor | undefined>();
const hadGetAnimations = Object.hasOwn(Element.prototype, "getAnimations");
/** The blur's transition on the scrim while it runs; the test ends it. */
let leaving: { transitionProperty: string; finished: Promise<void>; end: () => void } | null = null;

beforeEach(() => {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const r = this.matches("img.uc-img, button.uc-img-open, .uc-img-box") ? BOX : { left: 0, top: 0, width: 0, height: 0 };
    return { ...r, x: r.left, y: r.top, right: r.left + r.width, bottom: r.top + r.height, toJSON: () => r } as DOMRect;
  });
  for (const [key, get] of [
    ["naturalWidth", () => 1200],
    ["naturalHeight", () => 800],
    ["complete", () => true],
  ] as const) {
    saved.set(key, Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, key));
    Object.defineProperty(HTMLImageElement.prototype, key, { configurable: true, get });
  }
  Object.defineProperty(Element.prototype, "getAnimations", {
    configurable: true,
    writable: true,
    value(this: Element) {
      return leaving && this.matches(".uc-lightbox-scrim") ? [leaving] : [];
    },
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(HTMLImageElement.prototype, key, descriptor);
    else delete (HTMLImageElement.prototype as unknown as Record<string, unknown>)[key];
  }
  if (!hadGetAnimations) delete (Element.prototype as { getAnimations?: unknown }).getAnimations;
  leaving = null;
});

function armLeaving() {
  let end!: () => void;
  const finished = new Promise<void>((resolve) => (end = resolve));
  leaving = { transitionProperty: "backdrop-filter", finished, end: () => undefined };
  leaving.end = () => {
    leaving = null;
    end();
  };
  return leaving;
}

/** Every frame (Motion's postRender step, after the viewer's update): whether the picture is off its rest, and the blur. */
function record() {
  const frames: Array<{ moving: boolean; blur: boolean }> = [];
  const sample = () => {
    const figure = document.querySelector<HTMLElement>(".uc-lightbox-figure");
    if (!figure) return;
    frames.push({ moving: figure.style.transform !== "", blur: document.querySelector(".uc-lightbox-scrim")?.hasAttribute("data-blur") ?? false });
  };
  frame.postRender(sample, true);
  return { frames, stop: () => cancelFrame(sample) };
}

describe("the viewer's scrim", () => {
  it("blurs once the picture has landed and drops the blur before it moves back, never while it moves", async () => {
    const recording = record();
    render(<Image {...host()} url="https://images.example.com/bay.png" description="The bay" />);
    fireEvent.click(screen.getByRole("button", { name: "View picture: The bay" }));
    const dialog = await screen.findByRole("dialog");
    const scrim = dialog.querySelector(".uc-lightbox-scrim") as HTMLElement;
    await waitFor(() => expect(dialog).toHaveAttribute("data-shown", "true"), { timeout: 4000 });
    // The open moved, over no blur; landed, the blur is on.
    expect(recording.frames.some((f) => f.moving)).toBe(true);
    expect(scrim).toHaveAttribute("data-blur");
    const opened = recording.frames.length;

    const transition = armLeaving();
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(scrim).not.toHaveAttribute("data-blur");
    // Nothing moves while the blur leaves.
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(recording.frames.slice(opened).some((f) => f.moving)).toBe(false);
    expect(screen.getByRole("dialog")).toBe(dialog);
    transition.end();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 4000 });
    recording.stop();
    // The close moved, and no frame of either move drew the blur.
    expect(recording.frames.slice(opened).some((f) => f.moving)).toBe(true);
    expect(recording.frames.filter((f) => f.moving && f.blur)).toEqual([]);
  });
});
