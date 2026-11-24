/** @vitest-environment jsdom */

/**
 * Nothing moves under the cursor (Frank, 24 November): a wheel that zooms keeps the picture point under the cursor under it
 * at every zoom and every scroll, edges included. A viewport pans by scrolling, and a scroll position cannot go below 0 or
 * past the content's end, so a zoom out at an edge wants a scroll the browser would clamp. `PanViewport` gives the picture
 * room round it for that, and these cases pin it at scroll 0 and at the scroll maximum, in and out. The real browser's
 * version is `ui/e2e/org-chart-zoom-edges.spec.ts`.
 *
 * jsdom has no layout, so the boxes and the scroll range are modelled here: the scroll is clamped to the content, and the
 * zoom sizer sits centred by its auto margins while it is smaller than the box, or at the start where it has none.
 */
import { fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PanViewport } from "@/components/PanViewport";

afterEach(() => vi.restoreAllMocks());

const VIEW = { width: 1000, height: 500 };
/** The picture's natural size: larger than the box both ways, as an org chart is in its small box. */
const PICTURE = { width: 2000, height: 1200 };
const CURSOR = { x: 300, y: 200 };

const px = (value: string) => Number.parseFloat(value) || 0;

/** A zoomable viewport with a layout model: clamped scroll, the sizer's auto or zero margins, the content's extent. */
function modelled() {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(VIEW.width);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(VIEW.height);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(PICTURE.width);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(PICTURE.height);
  const view = render(
    <PanViewport data-testid="board" zoom>
      <div>the picture</div>
    </PanViewport>,
  );
  const el = view.getByTestId("board");
  const sizer = el.firstElementChild as HTMLElement;
  const layer = sizer.firstElementChild as HTMLElement;
  const size = { x: () => px(sizer.style.width), y: () => px(sizer.style.height) };
  const box = { x: VIEW.width, y: VIEW.height };
  /** Zero margins on an axis put the sizer at the start; auto margins centre it while it is smaller than the box. */
  const placed = { x: () => px(sizer.style.marginLeft) === 0 && sizer.style.marginLeft !== "", y: () => px(sizer.style.marginTop) === 0 && sizer.style.marginTop !== "" };
  const start = (axis: "x" | "y") => (placed[axis]() ? 0 : Math.max(0, (box[axis] - size[axis]()) / 2));
  const reach = (axis: "x" | "y") => Math.max(size[axis](), box[axis]) - box[axis];
  Object.defineProperty(sizer, "offsetLeft", { get: () => start("x") });
  Object.defineProperty(sizer, "offsetTop", { get: () => start("y") });
  Object.defineProperty(el, "scrollWidth", { get: () => Math.max(size.x(), box.x) });
  Object.defineProperty(el, "scrollHeight", { get: () => Math.max(size.y(), box.y) });
  const scroll = { x: 0, y: 0 };
  Object.defineProperty(el, "scrollLeft", { get: () => Math.min(scroll.x, reach("x")), set: (value: number) => void (scroll.x = Math.max(0, Math.min(reach("x"), value))) });
  Object.defineProperty(el, "scrollTop", { get: () => Math.min(scroll.y, reach("y")), set: (value: number) => void (scroll.y = Math.max(0, Math.min(reach("y"), value))) });
  const zoom = () => Number(el.getAttribute("data-pan-zoom"));
  /** The picture point under the cursor, in the picture's own units. */
  const pointUnder = (at = CURSOR) => ({
    x: (el.scrollLeft + at.x - sizer.offsetLeft - px(layer.style.left)) / zoom(),
    y: (el.scrollTop + at.y - sizer.offsetTop - px(layer.style.top)) / zoom(),
  });
  const scrollTo = (x: number, y: number) => {
    el.scrollLeft = x;
    el.scrollTop = y;
  };
  return { ...view, el, sizer, pointUnder, zoom, reach, scrollTo };
}

const wheel = (el: HTMLElement, deltaY: number) => fireEvent.wheel(el, { deltaY, clientX: CURSOR.x, clientY: CURSOR.y });

describe("a PanViewport with zoom, at the edges of its scroll range", () => {
  it.each([
    ["out", 100],
    ["in", -100],
  ])("holds the point under the cursor zooming %s at scroll 0, across and down", (_way, deltaY) => {
    const board = modelled();
    board.scrollTo(0, 0);
    const before = board.pointUnder();
    wheel(board.el, deltaY);
    expect(board.zoom(), "the wheel zoomed").not.toBe(1);
    const after = board.pointUnder();
    expect(after.x).toBeCloseTo(before.x, 4);
    expect(after.y).toBeCloseTo(before.y, 4);
  });

  it.each([
    ["out", 100],
    ["in", -100],
  ])("holds the point under the cursor zooming %s at the scroll maximum, across and down", (_way, deltaY) => {
    const board = modelled();
    board.scrollTo(board.reach("x"), board.reach("y"));
    expect([board.el.scrollLeft, board.el.scrollTop], "at the far corner").toEqual([1000, 700]);
    const before = board.pointUnder();
    wheel(board.el, deltaY);
    expect(board.zoom(), "the wheel zoomed").not.toBe(1);
    const after = board.pointUnder();
    expect(after.x).toBeCloseTo(before.x, 4);
    expect(after.y).toBeCloseTo(before.y, 4);
  });

  it("holds it all the way out to the floor, where the picture is smaller than its box, and back up to the ceiling", () => {
    const board = modelled();
    const before = board.pointUnder();
    for (let i = 0; i < 40 && board.zoom() > 0.2; i += 1) {
      wheel(board.el, 100);
      expect(board.pointUnder().x, `across, out at ${board.zoom()}`).toBeCloseTo(before.x, 3);
      expect(board.pointUnder().y, `down, out at ${board.zoom()}`).toBeCloseTo(before.y, 3);
    }
    expect(board.zoom()).toBe(0.2);
    for (let i = 0; i < 80 && board.zoom() < 2; i += 1) {
      wheel(board.el, -100);
      expect(board.pointUnder().x, `across, in at ${board.zoom()}`).toBeCloseTo(before.x, 3);
      expect(board.pointUnder().y, `down, in at ${board.zoom()}`).toBeCloseTo(before.y, 3);
    }
    expect(board.zoom()).toBe(2);
  });

  it("leaves no room round a picture that was not zoomed, and takes none back to a fitted view", () => {
    const board = modelled();
    const layer = board.sizer.firstElementChild as HTMLElement;
    expect([layer.style.left, layer.style.top], "no room before a zoom").toEqual(["", ""]);
    wheel(board.el, 100);
    expect(px(layer.style.left) + px(layer.style.top), "a zoom out at the top left made room above and to the left").toBeGreaterThan(0);
    fireEvent.click(board.getByRole("button", { name: "Fit to the view" }));
    expect([px(layer.style.left), px(layer.style.top)], "fit puts the picture back at the start").toEqual([0, 0]);
    expect(board.sizer.style.marginLeft, "and gives the centring back to the auto margins").toBe("");
    expect([board.el.scrollLeft, board.el.scrollTop]).toEqual([0, 0]);
  });
});
