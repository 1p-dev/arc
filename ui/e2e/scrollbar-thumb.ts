/**
 * What the specs of `public/html-preview-scrollbar.js` share: scrolling the page by wheel, and measuring the thumb's
 * own box on screen against where the page is.
 */
import { expect, type Frame, type Page } from "@playwright/test";

export type Axis = "x" | "y";

/** The thumb of the page's own bar as it is drawn, and as it should be for where the page is. Lengths in px. */
export function readThumb(frame: Frame, axis: Axis) {
  return frame.evaluate((axis) => {
    const track = document.querySelector(`html > [data-arc-overlay-scrollbar-track="${axis}"]`);
    const thumb = track?.firstElementChild;
    if (!track || !thumb) throw new Error("the page has no bar of its own");
    const t = track.getBoundingClientRect();
    const b = thumb.getBoundingClientRect();
    const root = document.documentElement;
    const [place, length, thickness, trackLength, scroll, view, full] =
      axis === "y"
        ? [b.top - t.top, b.height, b.width, t.height, window.scrollY, window.innerHeight, root.scrollHeight]
        : [b.left - t.left, b.width, b.height, t.width, window.scrollX, window.innerWidth, root.scrollWidth];
    const range = full - view;
    // Right to left, a page starts at its right edge, and its scroll position counts down from 0.
    const direction = axis === "x" && getComputedStyle(root).direction === "rtl" ? -1 : 1;
    const scrolled = (scroll * direction) / range;
    const room = trackLength - length;
    return {
      place,
      length,
      thickness,
      room,
      rightPlace: (direction === 1 ? scrolled : 1 - scrolled) * room,
      rightLength: Math.max(24, (view / full) * trackLength),
      range,
      direction,
      scrolled,
    };
  }, axis);
}

/** Turns the wheel until the page is this part of the way along: 0 is its start, 1 its end. */
export async function wheelTo(page: Page, frame: Frame, axis: Axis, part: number) {
  const { range, direction, scrolled } = await readThumb(frame, axis);
  const by = (part - scrolled) * range * direction;
  await page.mouse.wheel(axis === "x" ? by : 0, axis === "y" ? by : 0);
}

/** Waits until the page is this part of the way along, and expects the thumb to be there too, in its own shape. */
export async function expectThumbAt(frame: Frame, axis: Axis, part: number) {
  // Near enough that the thumb would be less than 2 px off, so a smooth scroll has come to rest.
  await expect
    .poll(
      async () => {
        const { scrolled, room } = await readThumb(frame, axis);
        return Math.abs(scrolled - part) * room;
      },
      { message: `the page at ${part} along ${axis}`, timeout: 5_000 },
    )
    .toBeLessThan(2);
  await expect
    .poll(
      async () => {
        const thumb = await readThumb(frame, axis);
        return {
          placeOffBy: Math.round(Math.abs(thumb.place - thumb.rightPlace)),
          lengthOffBy: Math.round(Math.abs(thumb.length - thumb.rightLength)),
          thickness: thumb.thickness,
        };
      },
      { message: `the ${axis} thumb with the page at ${part}`, timeout: 5_000 },
    )
    .toEqual({ placeOffBy: 0, lengthOffBy: 0, thickness: 4 });
}
