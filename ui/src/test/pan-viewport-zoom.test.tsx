/** @vitest-environment jsdom */

/**
 * The zoom of a `PanViewport` that opts in (Frank, 23 November: "dragged and wheel-zoomed like our other maps"): the wheel
 * zooms at the cursor and the page does not scroll under it, the corner buttons zoom and fit, and the bounds are the flow
 * canvas's. jsdom has no layout, so the boxes are stubbed here; the real thing, with a pinch, a drag and Full page, is
 * driven in a browser: `ui/e2e/org-chart-zoom.spec.ts`.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PanViewport } from "@/components/PanViewport";

afterEach(() => vi.restoreAllMocks());

/** The viewport's box and the picture's natural size, which jsdom reports as zero. */
function stubBoxes({ view = [1000, 500], picture = [2000, 400] }: { view?: [number, number]; picture?: [number, number] } = {}) {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(view[0]);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(view[1]);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(picture[0]);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(picture[1]);
}

function board(zoom: boolean, extra: { scrollLeft?: number; scrollTop?: number; nativeTouch?: boolean; zoomWheel?: "always" | "modifier"; fitKey?: unknown } = {}) {
  const view = render(
    <PanViewport data-testid="board" zoom={zoom} nativeTouch={extra.nativeTouch} zoomWheel={extra.zoomWheel} fitKey={extra.fitKey}>
      <div>the picture</div>
    </PanViewport>,
  );
  const el = view.getByTestId("board");
  // jsdom keeps no scroll position: give the element one that holds what is written to it.
  Object.defineProperty(el, "scrollLeft", { value: extra.scrollLeft ?? 0, writable: true });
  Object.defineProperty(el, "scrollTop", { value: extra.scrollTop ?? 0, writable: true });
  return { ...view, el };
}

const level = (el: HTMLElement) => el.getAttribute("data-pan-zoom");

describe("a PanViewport with zoom", () => {
  it("draws its picture in a scaled layer at life size, and shows the corner controls", () => {
    stubBoxes();
    const { el } = board(true);
    expect(level(el)).toBe("1.00");
    expect((el.firstElementChild!.firstElementChild as HTMLElement).style.transform).toBe("scale(1)");
    expect(screen.getByRole("group", { name: "Zoom" })).toBeInTheDocument();
    for (const name of ["Zoom in", "Zoom out", "Fit to the view"]) expect(screen.getByRole("button", { name })).toBeInTheDocument();
    expect(screen.getByText("100%")).toBeInTheDocument();
  });

  it("sizes the scroll range to the scaled picture, so the overlay bars follow the zoom", () => {
    stubBoxes();
    const { el } = board(true);
    const sizer = el.firstElementChild as HTMLElement;
    // The picture and half the box (1000 by 500) of room on each side.
    expect([sizer.style.width, sizer.style.height]).toEqual(["3000px", "900px"]);
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect([sizer.style.width, sizer.style.height]).toEqual(["3300px", "960px"]);
  });

  it("zooms at the cursor on the wheel: the picture point under it stays under it, and the page does not scroll", () => {
    stubBoxes();
    const { el } = board(true, { scrollLeft: 100, scrollTop: 40 });
    const notCancelled = fireEvent.wheel(el, { deltaY: -100, clientX: 50, clientY: 30 });
    expect(notCancelled, "the wheel was taken").toBe(false);
    expect(level(el)).toBe("1.08");
    // The picture point under (50, 30) was (100 + 50 - 500, 40 + 30 - 250), past the room of half the box; after the zoom
    // it is under the same place.
    expect(el.scrollLeft).toBeCloseTo((150 - 500) * 1.08 + 500 - 50, 6);
    expect(el.scrollTop).toBeCloseTo((70 - 250) * 1.08 + 250 - 30, 6);
    fireEvent.wheel(el, { deltaY: 100, clientX: 50, clientY: 30 });
    expect(level(el)).toBe("1.00");
    expect(el.scrollLeft).toBeCloseTo(100, 6);
    expect(el.scrollTop).toBeCloseTo(40, 6);
  });

  it("stops at the flow canvas's floor and ceiling, and its buttons say so", () => {
    stubBoxes();
    const { el } = board(true);
    for (let i = 0; i < 40; i += 1) fireEvent.wheel(el, { deltaY: -100, clientX: 0, clientY: 0 });
    expect(level(el)).toBe("2.00");
    for (let i = 0; i < 80; i += 1) fireEvent.wheel(el, { deltaY: 100, clientX: 0, clientY: 0 });
    expect(level(el)).toBe("0.20");
  });

  it("leaves a sideways wheel to scroll it, and does not take a wheel it did not use", () => {
    stubBoxes();
    const { el } = board(true);
    const notCancelled = fireEvent.wheel(el, { deltaX: 120, deltaY: 0 });
    expect(notCancelled, "a horizontal wheel is the browser's").toBe(true);
    expect(level(el)).toBe("1.00");
  });

  it("zooms by a step from the buttons, and fits the whole picture in the box without enlarging past life size", async () => {
    stubBoxes({ view: [1000, 500], picture: [2000, 400] });
    const { el } = board(true);
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(level(el)).toBe("1.15");
    fireEvent.click(screen.getByRole("button", { name: "Zoom out" }));
    fireEvent.click(screen.getByRole("button", { name: "Zoom out" }));
    expect(level(el)).toBe("0.85");
    fireEvent.click(screen.getByRole("button", { name: "Fit to the view" }));
    // 2000 wide in 1000 with 24px each side: 952 / 2000, centred in the box inside its room of half the box.
    expect(level(el)).toBe("0.48");
    expect(el.scrollLeft).toBeCloseTo(500 + 952 / 2 - 500, 6);
  });

  it("fits a picture that already fits at life size, and not larger", () => {
    stubBoxes({ view: [1000, 500], picture: [300, 200] });
    const { el } = board(true);
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(level(el)).toBe("1.30");
    fireEvent.click(screen.getByRole("button", { name: "Fit to the view" }));
    expect(level(el)).toBe("1.00");
  });

  it("reads the level after the move, and disables a button at its bound", async () => {
    stubBoxes();
    const { el } = board(true);
    for (let i = 0; i < 40; i += 1) fireEvent.wheel(el, { deltaY: -100, clientX: 0, clientY: 0 });
    await vi.waitFor(() => expect(screen.getByText("200%")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Zoom in" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Zoom out" })).toBeEnabled();
  });

  it("is the finger's to pan, not the page's, since two fingers pinch (nativeTouch is ignored)", () => {
    stubBoxes();
    expect(board(true, { nativeTouch: true }).el.className).toMatch(/touch-none/);
  });
});

describe("a PanViewport without zoom", () => {
  it("is as it always was: its wheel scrolls it, no layer, no controls, no level", () => {
    stubBoxes();
    const { el } = board(false);
    const notCancelled = fireEvent.wheel(el, { deltaY: -100, clientX: 50, clientY: 30 });
    expect(notCancelled, "the wheel is the browser's").toBe(true);
    expect(el.hasAttribute("data-pan-zoom")).toBe(false);
    expect(el.textContent).toBe("the picture");
    expect(el.firstElementChild!.textContent).toBe("the picture");
    expect(screen.queryByRole("group", { name: "Zoom" })).not.toBeInTheDocument();
    expect(el.className).not.toMatch(/\bflex\b/);
  });

  it("keeps a finger scrolling natively where asked", () => {
    expect(board(false, { nativeTouch: true }).el.className).toMatch(/touch-manipulation/);
  });
});

describe("a PanViewport whose zoom needs a modifier (a map inside a page that scrolls)", () => {
  it("leaves a plain wheel to the page: it is not taken, and the zoom does not move", () => {
    stubBoxes();
    const { el } = board(true, { zoomWheel: "modifier" });
    const notCancelled = fireEvent.wheel(el, { deltaY: -100, clientX: 50, clientY: 30 });
    expect(notCancelled, "the page scrolls past the map").toBe(true);
    expect(level(el)).toBe("1.00");
  });

  it("zooms on ctrl + wheel and on cmd + wheel, and a trackpad pinch (a wheel with ctrl set) takes the wheel", () => {
    stubBoxes();
    const { el } = board(true, { zoomWheel: "modifier" });
    expect(fireEvent.wheel(el, { deltaY: -100, ctrlKey: true, clientX: 50, clientY: 30 }), "ctrl + wheel is taken").toBe(false);
    const afterCtrl = Number(level(el));
    expect(afterCtrl).toBeGreaterThan(1);
    expect(fireEvent.wheel(el, { deltaY: -100, metaKey: true, clientX: 50, clientY: 30 }), "cmd + wheel is taken").toBe(false);
    expect(Number(level(el))).toBeGreaterThan(afterCtrl);
  });

  it("leaves a finger to the page, as the browser scrolls any box, and still has its corner controls", () => {
    stubBoxes();
    const { el } = board(true, { zoomWheel: "modifier", nativeTouch: true });
    expect(el.className).toMatch(/touch-manipulation/);
    expect(el.className).not.toMatch(/touch-none/);
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(level(el)).toBe("1.15");
  });

  it("is a map that has the page to itself by default: the plain wheel zooms it", () => {
    stubBoxes();
    const { el } = board(true);
    expect(fireEvent.wheel(el, { deltaY: -100, clientX: 50, clientY: 30 })).toBe(false);
    expect(level(el)).toBe("1.08");
  });
});

describe("a PanViewport with zoom reads its own scroll back", () => {
  it("scrolls at once and is not anchored, whatever scroll behaviour the page gives the box", () => {
    stubBoxes();
    const { el } = board(true);
    expect(el.style.scrollBehavior).toBe("auto");
    expect(el.style.overflowAnchor).toBe("none");
  });

  it("leaves a box that does not zoom to the page's own scroll behaviour", () => {
    stubBoxes();
    const { el } = board(false);
    expect(el.style.scrollBehavior).toBe("");
  });
});

describe("a PanViewport asked to fit", () => {
  const picture = (fitKey: unknown) => (
    <PanViewport data-testid="board" zoom fitKey={fitKey}>
      <div>the picture</div>
    </PanViewport>
  );

  it("fits the whole picture when it mounts with a key, as the fit button does, and not before one is given", () => {
    stubBoxes({ view: [1000, 500], picture: [2000, 400] });
    expect(level(board(true).el)).toBe("1.00");
    cleanup();
    expect(level(board(true, { fitKey: 1 }).el)).toBe("0.48");
  });

  it("fits again each time the key changes, and a render with the same key leaves the person's own zoom alone", () => {
    stubBoxes({ view: [1000, 500], picture: [2000, 400] });
    const view = render(picture(1));
    const el = view.getByTestId("board");
    expect(level(el)).toBe("0.48");
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(level(el)).toBe("0.63");
    view.rerender(picture(1));
    expect(level(el), "a live update re-renders with the key it had").toBe("0.63");
    view.rerender(picture(2));
    expect(level(el), "a new key fits again").toBe("0.48");
  });

  // Frank, 25 Nov 2026: the org chart opened at 21%, where no name could be read.
  it("never opens below the floor it is given: the picture's top shows, centred across, and the rest is panned to", () => {
    stubBoxes({ view: [1000, 500], picture: [6000, 400] });
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(4500);
    const view = render(
      <PanViewport data-testid="board" zoom fitKey={1} fitFloor={0.75}>
        <div>the picture</div>
      </PanViewport>,
    );
    const el = view.getByTestId("board");
    expect(level(el)).toBe("0.75");
    // The fit button is the person's own ask for the whole picture: it ignores the floor.
    Object.defineProperty(el, "scrollLeft", { value: 0, writable: true });
    fireEvent.click(screen.getByRole("button", { name: "Fit to the view" }));
    expect(level(el)).toBe("0.20");
  });

  it("opens fitted as before when the whole picture fits above the floor", () => {
    stubBoxes({ view: [1000, 500], picture: [1100, 400] });
    const view = render(
      <PanViewport data-testid="board" zoom fitKey={1} fitFloor={0.75}>
        <div>the picture</div>
      </PanViewport>,
    );
    expect(level(view.getByTestId("board"))).toBe("0.87");
  });

  // Frank, 25 Nov 2026, 15:04: "there should always be some allowed room for people to drag something to the center".
  it("keeps half the box of room on every side, so any edge or corner can be dragged to the middle, and no further", () => {
    stubBoxes({ view: [1000, 500], picture: [2000, 400] });
    const view = render(picture(1));
    const el = view.getByTestId("board");
    const sizer = el.firstElementChild as HTMLElement;
    expect(level(el)).toBe("0.48");
    // The picture at (1000 - 48) / 2000, with 500 either side across and 250 above and below.
    const fit = (1000 - 48) / 2000;
    expect(sizer.style.width).toBe(`${500 + Math.ceil(2000 * fit) + 500}px`);
    expect(sizer.style.height).toBe(`${250 + Math.ceil(400 * fit) + 250}px`);
    const layer = sizer.firstElementChild as HTMLElement;
    expect(layer.style.left).toBe("500px");
    expect(layer.style.top).toBe("250px");
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(sizer.style.width, "the room stays round the picture at every zoom").toMatch(/px$/);
    expect(parseInt(sizer.style.width, 10)).toBeGreaterThanOrEqual(1000 + Math.ceil(2000 * (fit + 0.15)));
  });

  it("fits nothing in a box that does not zoom", () => {
    stubBoxes();
    const { el } = board(false, { fitKey: 1 });
    expect(level(el)).toBeNull();
  });
});
