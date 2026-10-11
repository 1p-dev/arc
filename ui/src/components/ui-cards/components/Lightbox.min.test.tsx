/**
 * The viewer never opens a picture smaller than the card drew it (DECISIONS 80, planning/ui-cards/lanes/viewer-min.md).
 * A small source drawn large in a card (a 160 px square picture filling a 355 px square product box) opened at its own
 * 160 px, so the click zoomed it smaller. The viewer's size for a picture is now the larger of its own size and the
 * size of the whole picture as its thumbnail draws it, capped by the screen, and the open and the close land on it.
 *
 * jsdom lays nothing out, so every picture's box in the card and its natural size are given, per picture.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { cancelFrame, frame } from "framer-motion";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Card from "./Card";
import Image from "./Image";
import { fitRect, fromThumbnail, poseAt, thumbnailFrame, type Rect, type Size } from "./lightbox-geometry";
import { host } from "./test-host";

/** Each picture's natural size and the box its thumbnail is laid out in, by the picture's file name. */
const PICTURES: Record<string, { natural: Size; box: Rect }> = {
  // A 160 px square source in a 355 px square product box (DECISIONS 70).
  small: { natural: { width: 160, height: 160 }, box: { left: 40, top: 120, width: 355, height: 355 } },
  // A 160 by 90 source at a card's width, 640 by 360.
  wide: { natural: { width: 160, height: 90 }, box: { left: 40, top: 500, width: 640, height: 360 } },
  // A 1200 by 800 picture in a 320 by 180 box: larger than its drawing.
  large: { natural: { width: 1200, height: 800 }, box: { left: 100, top: 200, width: 320, height: 180 } },
};
const url = (name: string) => `https://images.example.com/${name}.png`;
const of = (el: Element | null) => {
  const img = el instanceof HTMLImageElement ? el : el?.querySelector("img");
  return PICTURES[/\/(\w+)\.png$/.exec(img?.getAttribute("src") ?? "")?.[1] ?? ""];
};
const saved = new Map<string, PropertyDescriptor | undefined>();

beforeEach(() => {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const r = (this.matches("img.uc-img, button.uc-img-open, .uc-img-box") && of(this)?.box) || { left: 0, top: 0, width: 0, height: 0 };
    return { ...r, x: r.left, y: r.top, right: r.left + r.width, bottom: r.top + r.height, toJSON: () => r } as DOMRect;
  });
  for (const [key, get] of [
    ["naturalWidth", function (this: HTMLImageElement) {
      return of(this)?.natural.width ?? 0;
    }],
    ["naturalHeight", function (this: HTMLImageElement) {
      return of(this)?.natural.height ?? 0;
    }],
    ["complete", () => true],
  ] as const) {
    saved.set(key, Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, key));
    Object.defineProperty(HTMLImageElement.prototype, key, { configurable: true, get });
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(HTMLImageElement.prototype, key, descriptor);
    else delete (HTMLImageElement.prototype as unknown as Record<string, unknown>)[key];
  }
});

const viewport = () => ({ width: window.innerWidth, height: window.innerHeight });

/** Where the viewer's picture sits at rest: the figure's own rect. */
function placed(dialog: HTMLElement): Rect {
  const style = (dialog.querySelector(".uc-lightbox-figure") as HTMLElement).style;
  return { left: parseFloat(style.left), top: parseFloat(style.top), width: parseFloat(style.width), height: parseFloat(style.height) };
}

/** The figure's styles every frame (Motion's postRender step, after the viewer's update) while it shows. */
function recordPoses() {
  const poses: string[] = [];
  const sample = () => {
    const figure = document.querySelector<HTMLElement>(".uc-lightbox-figure");
    if (figure && figure.style.visibility !== "hidden" && figure.style.transform) poses.push(`${figure.style.transform} | ${figure.style.clipPath}`);
  };
  frame.postRender(sample, true);
  return { poses, stop: () => cancelFrame(sample) };
}

describe("the viewer's size for a picture", () => {
  it("opens a 160 px picture drawn in a 355 px square box at 355 px, and moves there and back without zooming it", async () => {
    const recording = recordPoses();
    render(<Image {...host()} url={url("small")} description="Desk lamp" fit="cover" />);
    fireEvent.click(screen.getByRole("button", { name: "View picture: Desk lamp" }));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(dialog).toHaveAttribute("data-shown", "true"), { timeout: 4000 });
    const fit = placed(dialog);
    // The size it had in the card, not its own 160 px.
    expect(fit).toMatchObject({ width: 355, height: 355 });
    expect(fit).toEqual(fitRect(PICTURES.small.natural, viewport(), PICTURES.small.box));
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 4000 });
    recording.stop();
    // The open starts and the close ends on the thumbnail's own drawing, which is the fitted picture moved, not scaled.
    const start = poseAt(fromThumbnail(thumbnailFrame({ box: PICTURES.small.box, natural: PICTURES.small.natural, fit: "cover" }), fit), 0);
    expect(start.transform).toMatch(/ scale\(1, 1\)$/);
    expect(recording.poses[0]).toBe(`${start.transform} | ${start.clipPath}`);
    // The close's last frame drawn is that pose too (to a hundredth of a pixel: the spring's last step).
    const numbers = (pose: string) => [...pose.matchAll(/-?[\d.]+(?:e-?\d+)?/g)].map((m) => Number(m[0]));
    const last = numbers(recording.poses.at(-1) ?? "");
    numbers(`${start.transform} | ${start.clipPath}`).forEach((n, i) => expect(last[i]).toBeCloseTo(n, 2));
    // Never smaller than the card drew it on the way: every frame's scale is 1.
    expect(recording.poses.every((pose) => / scale\(1, 1\) /.test(pose))).toBe(true);
  });

  it("keeps the fit for a picture larger than its drawing: its own size, capped by the screen", async () => {
    render(<Image {...host()} url={url("large")} description="The harbour" />);
    fireEvent.click(screen.getByRole("button", { name: "View picture: The harbour" }));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(dialog).toHaveAttribute("data-shown", "true"), { timeout: 4000 });
    expect(placed(dialog)).toEqual(fitRect(PICTURES.large.natural, viewport()));
  });

  it("sizes a picture reached with the arrows from its own drawing in the card", async () => {
    render(
      <Card {...host()}>
        <Image {...host()} url={url("small")} description="The lamp" />
        <Image {...host()} url={url("wide")} description="The bay" />
      </Card>,
    );
    fireEvent.click(screen.getByRole("button", { name: "View picture: The lamp" }));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(dialog).toHaveAttribute("data-shown", "true"), { timeout: 4000 });
    expect(placed(dialog)).toMatchObject({ width: 355, height: 355 });
    fireEvent.keyDown(dialog, { key: "ArrowRight" });
    expect(dialog).toHaveAccessibleName("Picture 2 of 2: The bay");
    // 160 by 90, drawn at 640 by 360: shown at 640 by 360.
    await waitFor(() => expect(placed(dialog)).toEqual(fitRect(PICTURES.wide.natural, viewport(), PICTURES.wide.box)));
    expect(placed(dialog)).toMatchObject({ width: 640, height: 360 });
  });
});
