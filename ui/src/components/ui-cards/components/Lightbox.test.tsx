/**
 * The lightbox (DECISIONS 56): any picture in a card opens full screen with
 * the pictures of its item; the keyboard moves, zooms and closes it; focus is
 * trapped and returns to the picture; the scroll under it is locked on its own
 * container and restored exactly; a click inside never reaches the row or the
 * deck around the picture.
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import Card from "./Card";
import ChoiceCards from "./ChoiceCards";
import Image from "./Image";
import List from "./List";
import Row from "./Row";
import { collectPictures, drawnRect, fitRect, fitWidthRect, fromThumbnail, isTallPicture, poseAt, thumbnailFrame, type Pose, type Rect } from "./lightbox-geometry";
import { host } from "./test-host";
import { host as hostB } from "./test-host-b";

const pic = (name: string) => `https://images.example.com/${name}.png`;

function itemWithThree() {
  return render(
    <Card {...host()}>
      <Image {...host()} url={pic("room")} description="The room" variant="smallFeature" />
      <Image {...host()} url={pic("view")} description="The view" variant="smallFeature" />
      <Image {...host()} url={pic("bath")} description="The bathroom" variant="smallFeature" />
    </Card>,
  );
}

/** Two rects equal to six decimals. */
function near(a: Rect, b: Rect) {
  for (const key of ["left", "top", "width", "height"] as const) expect(a[key]).toBeCloseTo(b[key], 6);
}

describe("the lightbox", () => {
  it("opens from a picture with the item's pictures, named and counted, focus on Close", async () => {
    itemWithThree();
    fireEvent.click(screen.getByRole("button", { name: "View picture: The view" }));
    const dialog = await screen.findByRole("dialog", { name: "Picture 2 of 3: The view" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog.querySelector(".uc-lightbox-count")?.textContent).toBe("2 / 3");
    expect(dialog.querySelector(".uc-lightbox-caption")?.textContent).toBe("The view");
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Close" })));
  });

  it("moves with the arrow keys and the buttons, wrapping, and closes on Esc with focus back on the picture", async () => {
    itemWithThree();
    const opener = screen.getByRole("button", { name: "View picture: The bathroom" });
    opener.focus();
    fireEvent.click(opener);
    const dialog = await screen.findByRole("dialog");
    fireEvent.keyDown(dialog, { key: "ArrowRight" });
    expect(dialog).toHaveAccessibleName("Picture 1 of 3: The room");
    fireEvent.keyDown(dialog, { key: "ArrowLeft" });
    expect(dialog).toHaveAccessibleName("Picture 3 of 3: The bathroom");
    fireEvent.click(screen.getByRole("button", { name: "Previous picture" }));
    expect(dialog).toHaveAccessibleName("Picture 2 of 3: The view");
    fireEvent.click(screen.getByRole("button", { name: "Next picture" }));
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(opener);
  });

  it("traps Tab inside", async () => {
    itemWithThree();
    fireEvent.click(screen.getByRole("button", { name: "View picture: The room" }));
    const dialog = await screen.findByRole("dialog");
    const buttons = [...dialog.querySelectorAll<HTMLButtonElement>("button:not([disabled])")];
    buttons.at(-1)?.focus();
    fireEvent.keyDown(dialog, { key: "Tab" });
    expect(document.activeElement).toBe(buttons[0]);
    buttons[0]?.focus();
    fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(buttons.at(-1));
  });

  it("zooms with the keys and the buttons, starts fitted, and goes back to fitted on the next picture", async () => {
    itemWithThree();
    fireEvent.click(screen.getByRole("button", { name: "View picture: The room" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveAttribute("data-zoom", "fit");
    // Held, not disabled (lane cards-a11y): a disabled button would drop the focus it holds.
    expect(screen.getByRole("button", { name: "Zoom out" })).toHaveAttribute("aria-disabled", "true");
    // The zoom layer arrives with the first lightbox (a lazy chunk).
    await waitFor(() => expect(dialog.querySelector(".uc-lightbox-zoom")).not.toBeNull());
    fireEvent.keyDown(dialog, { key: "+" });
    await waitFor(() => expect(dialog).toHaveAttribute("data-zoom", "in"), { timeout: 3000 });
    expect(screen.getByRole("button", { name: "Zoom out" })).not.toHaveAttribute("aria-disabled");
    fireEvent.keyDown(dialog, { key: "ArrowRight" });
    expect(dialog).toHaveAttribute("data-zoom", "fit");
  });

  // The accessibility audit of 2026-10-13 (lane cards-a11y), item 4: Zoom out disabled itself while it held focus, as
  // the picture came back to its fitted size, and focus fell out of the viewer's trap to the page.
  it("keeps Zoom out focused when it zooms back to the fitted size, so the trap holds round it", async () => {
    itemWithThree();
    fireEvent.click(screen.getByRole("button", { name: "View picture: The room" }));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(dialog.querySelector(".uc-lightbox-zoom")).not.toBeNull());
    const zoomOut = screen.getByRole("button", { name: "Zoom out" });
    // At the fitted size it says it does nothing, and stays a button focus can rest on.
    expect(zoomOut).not.toBeDisabled();
    expect(zoomOut).toHaveAttribute("aria-disabled", "true");
    fireEvent.keyDown(dialog, { key: "+" });
    await waitFor(() => expect(dialog).toHaveAttribute("data-zoom", "in"), { timeout: 3000 });
    zoomOut.focus();
    fireEvent.click(zoomOut);
    await waitFor(() => expect(dialog).toHaveAttribute("data-zoom", "fit"), { timeout: 3000 });
    expect(zoomOut).toHaveAttribute("aria-disabled", "true");
    expect(zoomOut).not.toBeDisabled();
    expect(document.activeElement).toBe(zoomOut);
    // Zoom out is the first stop of the viewer's cycle: Shift+Tab goes round to the last, still inside.
    const stops = [...dialog.querySelectorAll<HTMLElement>("button:not([disabled])")];
    expect(stops[0]).toBe(zoomOut);
    fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(stops.at(-1));
    fireEvent.keyDown(dialog, { key: "Tab" });
    expect(document.activeElement).toBe(zoomOut);
    // A press at the fitted size changes nothing.
    fireEvent.click(zoomOut);
    expect(dialog).toHaveAttribute("data-zoom", "fit");
  });

  it("locks the scroll of the picture's own container with its gutter kept, and restores it exactly", async () => {
    const scroller = document.createElement("div");
    scroller.style.overflow = "auto";
    document.body.appendChild(scroller);
    Object.defineProperties(scroller, {
      scrollHeight: { configurable: true, get: () => 2000 },
      clientHeight: { configurable: true, get: () => 600 },
      offsetWidth: { configurable: true, get: () => 760 },
      clientWidth: { configurable: true, get: () => 745 },
    });
    const set = vi.spyOn(scroller.style, "setProperty");
    render(<Image {...host()} url={pic("room")} description="The room" />, { container: scroller.appendChild(document.createElement("div")) });
    const before = scroller.getAttribute("style");
    fireEvent.click(screen.getByRole("button", { name: "View picture: The room" }));
    await screen.findByRole("dialog");
    expect(scroller.style.overflow).toBe("hidden");
    expect(set).toHaveBeenCalledWith("scrollbar-gutter", "stable");
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(scroller.getAttribute("style")).toBe(before);
    scroller.remove();
  });

  it("never lets a click or a key inside reach the choice row around the picture", async () => {
    const h = hostB("stays");
    const onChange = vi.fn();
    render(
      <ChoiceCards
        {...h}
        options={[
          { value: "a", title: "The Lindenhof", image: pic("room"), alt: "The room" },
          { value: "b", title: "Hotel Isarblick", image: pic("view"), alt: "The view" },
        ]}
        columns={1}
        onChange={onChange}
      />,
    );
    const opener = screen.getByRole("button", { name: "View picture: The room" });
    // Inside an option the picture is not a tab stop of its own: the row keeps Tab and Enter.
    expect(opener).toHaveAttribute("tabindex", "-1");
    fireEvent.click(opener);
    const dialog = await screen.findByRole("dialog");
    fireEvent.keyDown(dialog, { key: "Enter" });
    fireEvent.keyDown(dialog, { key: " " });
    fireEvent.click(dialog.querySelector(".uc-lightbox-scrim") as Element);
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getAllByRole("radio").map((r) => r.getAttribute("aria-checked"))).toEqual(["false", "false"]);
  });

  it("fits a picture between the bar and the caption at its own aspect, in whole pixels, never larger than itself", () => {
    expect(fitRect({ width: 1600, height: 900 }, { width: 1280, height: 900 })).toEqual({ left: 16, top: 95, width: 1248, height: 702 });
    expect(fitRect({ width: 600, height: 1200 }, { width: 1280, height: 900 })).toEqual({ left: 449, top: 64, width: 382, height: 764 });
    expect(fitRect({ width: 300, height: 200 }, { width: 1280, height: 900 })).toEqual({ left: 490, top: 346, width: 300, height: 200 });
  });

  it("fills width for very tall pictures without upscaling past natural width, and leaves ordinary pictures fit-to-screen", () => {
    const desk = { width: 1280, height: 900 };
    const phone = { width: 390, height: 844 };
    const mockup = { width: 1920, height: 5204 };
    expect(fitWidthRect(mockup, desk)).toEqual({ left: 16, top: 64, width: 1248, height: 3383 });
    expect(fitWidthRect(mockup, phone)).toEqual({ left: 16, top: 64, width: 358, height: 970 });
    expect(fitWidthRect(mockup, { width: 2560, height: 1440 })).toEqual({ left: 320, top: 64, width: 1920, height: 5204 });
    expect(isTallPicture(mockup, desk)).toBe(true);
    expect(isTallPicture(mockup, phone)).toBe(true);
    // Ordinary landscape, square, small and standard portrait pictures stay fit-to-screen.
    expect(isTallPicture({ width: 1600, height: 900 }, desk)).toBe(false);
    expect(isTallPicture({ width: 900, height: 900 }, desk)).toBe(false);
    expect(isTallPicture({ width: 900, height: 1200 }, desk)).toBe(false);
    expect(isTallPicture({ width: 800, height: 1200 }, desk)).toBe(false);
    expect(isTallPicture({ width: 1080, height: 1920 }, desk)).toBe(false);
    expect(isTallPicture({ width: 200, height: 500 }, desk)).toBe(false);
    // A 1440x2800 page overflows on desktop, but at 358x696 already fits cleanly on a phone.
    expect(isTallPicture({ width: 1440, height: 2800 }, desk)).toBe(true);
    expect(isTallPicture({ width: 1440, height: 2800 }, phone)).toBe(false);
  });

  it("never fits a picture smaller than the card drew it, scaled as the card scaled it, and never larger than the room (DECISIONS 80)", () => {
    const desk = { width: 1280, height: 900 };
    // A 160 px square source drawn in a 355 px square product box: 355, not 160.
    expect(fitRect({ width: 160, height: 160 }, desk, { width: 355, height: 355 })).toEqual({ left: 463, top: 269, width: 355, height: 355 });
    // A 160 by 120 source covering that square box is drawn whole at 473 by 355: the viewer shows it at that scale.
    expect(fitRect({ width: 160, height: 120 }, desk, { width: 1420 / 3, height: 355 })).toEqual({ left: 404, top: 269, width: 473, height: 355 });
    // Stretched by the card (`fill`): the larger of the two scales, at the picture's own aspect.
    expect(fitRect({ width: 160, height: 160 }, desk, { width: 355, height: 200 })).toMatchObject({ width: 355, height: 355 });
    // Capped by the room, as before: on a phone the same picture is the screen's width less the sides.
    expect(fitRect({ width: 160, height: 120 }, { width: 390, height: 844 }, { width: 1432 / 3, height: 358 })).toEqual({ left: 16, top: 284, width: 358, height: 269 });
    // A picture larger than its drawing keeps the fit it had: its own size, or the room.
    expect(fitRect({ width: 1200, height: 800 }, desk, { width: 684, height: 456 })).toEqual(fitRect({ width: 1200, height: 800 }, desk));
    expect(fitRect({ width: 300, height: 200 }, desk, { width: 72, height: 48 })).toEqual(fitRect({ width: 300, height: 200 }, desk));
    // Nothing drawn to read: its own size.
    expect(fitRect({ width: 160, height: 160 }, desk, null)).toEqual(fitRect({ width: 160, height: 160 }, desk));
  });

  it("draws a picture in its box as object-fit and object-position do", () => {
    const box = { left: 0, top: 0, width: 320, height: 180 };
    const natural = { width: 1200, height: 800 };
    // cover: the box's width, the picture taller than the box and centred on it.
    near(drawnRect(box, natural, "cover"), { left: 0, top: -50 / 3, width: 320, height: 640 / 3 });
    // contain: the box's height, inside it, centred across.
    near(drawnRect(box, natural, "contain"), { left: 25, top: 0, width: 270, height: 180 });
    near(drawnRect(box, natural, "fill"), box);
    near(drawnRect(box, natural, "none"), { left: -440, top: -310, width: 1200, height: 800 });
    near(drawnRect(box, { width: 100, height: 50 }, "scale-down"), { left: 110, top: 65, width: 100, height: 50 });
    // object-position moves the picture inside the room left over.
    near(drawnRect(box, natural, "cover", "0% 100%"), { left: 0, top: 180 - 640 / 3, width: 320, height: 640 / 3 });
    near(drawnRect(box, natural, "contain", "10px 0px"), { left: 10, top: 0, width: 270, height: 180 });
  });

  it("reads a thumbnail's frame: a cover picture's window is its well with the well's corners, a contain one sits inside it with square corners", () => {
    const box = { left: 100, top: 200, width: 320, height: 180 };
    const round = { h: 12, v: 12 };
    const radii = [round, round, round, round] as [typeof round, typeof round, typeof round, typeof round];
    const cover = thumbnailFrame({ box, radii, natural: { width: 1200, height: 800 }, fit: "cover" });
    near(cover.window, box);
    expect(cover.picture.height).toBeCloseTo(213.333, 3);
    expect(cover.radii).toEqual(radii);
    const contain = thumbnailFrame({ box, radii, natural: { width: 900, height: 900 }, fit: "contain" });
    near(contain.window, { left: 170, top: 200, width: 180, height: 180 });
    near(contain.window, contain.picture);
    // Its corners are not the well's corners, so they are square, as the page draws them.
    expect(contain.radii.every((r) => r.h === 0 && r.v === 0)).toBe(true);
  });

  /** Where a pose puts the fitted picture and its clip window on the screen, from the strings the figure takes. */
  function landed(styles: { transform: string; clipPath: string }, fit: Rect) {
    const t = /translate\((-?[\d.e-]+)px, (-?[\d.e-]+)px\) scale\((-?[\d.e-]+), (-?[\d.e-]+)\)/.exec(styles.transform);
    const c = /inset\((-?[\d.e-]+)px (-?[\d.e-]+)px (-?[\d.e-]+)px (-?[\d.e-]+)px round ([^/]+) \/ ([^)]+)\)/.exec(styles.clipPath);
    if (!t || !c) throw new Error(`unreadable pose: ${styles.transform} ${styles.clipPath}`);
    const [x, y, sx, sy] = t.slice(1, 5).map(Number);
    const [top, right, bottom, left] = c.slice(1, 5).map(Number);
    const picture = { left: fit.left + fit.width / 2 + x - (fit.width * sx) / 2, top: fit.top + fit.height / 2 + y - (fit.height * sy) / 2, width: fit.width * sx, height: fit.height * sy };
    const window = { left: picture.left + left * sx, top: picture.top + top * sy, width: picture.width - (left + right) * sx, height: picture.height - (top + bottom) * sy };
    const across = c[5].trim().split(/\s+/).map((v) => parseFloat(v) * sx);
    const down = c[6].trim().split(/\s+/).map((v) => parseFloat(v) * sy);
    return { picture, window, across, down };
  }

  it("lands the fitted picture on a 3:2 picture's cover crop in a 16:9 well, and is the fitted picture at the other end", () => {
    const natural = { width: 1200, height: 800 };
    const fit = fitRect(natural, { width: 1280, height: 900 });
    const round = { h: 12, v: 12 };
    const frame = thumbnailFrame({ box: { left: 278, top: 118.89, width: 684, height: 384.75 }, radii: [round, round, round, round], natural, fit: "cover" });
    const start: Pose = fromThumbnail(frame, fit);
    // At the thumbnail: the whole picture where the thumbnail draws it, cut to the well, with the well's corners.
    const at0 = landed(poseAt(start, 0), fit);
    near(at0.picture, frame.picture);
    near(at0.window, frame.window);
    for (const r of [...at0.across, ...at0.down]) expect(r).toBeCloseTo(12, 6);
    expect(start.scaleX).toBeCloseTo(start.scaleY, 9);
    // Fitted: no move, no scale, no cut, the viewer's own 12 px corners.
    expect(poseAt(start, 1)).toEqual({ transform: "translate(0px, 0px) scale(1, 1)", clipPath: "inset(0px 0px 0px 0px round 12px 12px 12px 12px / 12px 12px 12px 12px)" });
    // Half way, the window is between the two and still inside the moving picture.
    const half = landed(poseAt(start, 0.5), fit);
    expect(half.window.width).toBeGreaterThan(frame.window.width);
    expect(half.window.width).toBeLessThan(fit.width);
    expect(half.window.top).toBeGreaterThanOrEqual(half.picture.top);
  });

  it("lands a contain picture whole inside its well with square corners, not on a cover crop", () => {
    const natural = { width: 900, height: 900 };
    const fit = fitRect(natural, { width: 1280, height: 900 });
    const round = { h: 12, v: 12 };
    const frame = thumbnailFrame({ box: { left: 300, top: 120, width: 692, height: 389 }, radii: [round, round, round, round], natural, fit: "contain" });
    const at0 = landed(poseAt(fromThumbnail(frame, fit), 0), fit);
    near(at0.picture, { left: 300 + (692 - 389) / 2, top: 120, width: 389, height: 389 });
    near(at0.window, at0.picture);
    for (const r of [...at0.across, ...at0.down]) expect(r).toBeCloseTo(0, 9);
  });

  it("reads an item's pictures from the nearest card, in reading order", () => {
    const { container } = itemWithThree();
    const buttons = container.querySelectorAll("button.uc-img-open");
    const found = collectPictures(buttons[2] as Element);
    expect(found.index).toBe(2);
    expect(found.pictures.map((p) => p.alt)).toEqual(["The room", "The view", "The bathroom"]);
    // Each picture carries the img the card draws it in: the viewer sizes it from that drawing (DECISIONS 80).
    expect(found.pictures.map((p) => p.thumb)).toEqual([...container.querySelectorAll("img.uc-img")]);
    act(() => undefined);
  });

  it("opens a row's strip square with every picture of the row, the thumbnail first (DECISIONS 53)", async () => {
    render(
      <List {...host()}>
        <Card {...host()}>
          <Row {...host()}>
            <Image {...host()} url={pic("room")} description="The Lindenhof" variant="smallFeature" />
            <Row {...host()}>
              <Image {...host()} url={pic("view")} description="The Lindenhof (2)" variant="smallFeature" />
              <Image {...host()} url={pic("bath")} description="The Lindenhof (3)" variant="smallFeature" />
              <Image {...host()} url={pic("pool")} description="The Lindenhof (4)" variant="smallFeature" />
            </Row>
          </Row>
        </Card>
        <Card {...host()}>
          <Image {...host()} url={pic("other")} description="Hotel Isarblick" variant="smallFeature" />
        </Card>
      </List>,
    );
    fireEvent.click(screen.getByRole("button", { name: "View picture: The Lindenhof (3)" }));
    const dialog = await screen.findByRole("dialog");
    // The row's own pictures only: the next row's stays out.
    expect(dialog).toHaveAccessibleName("Picture 3 of 4: The Lindenhof (3)");
    fireEvent.keyDown(dialog, { key: "ArrowRight" });
    fireEvent.keyDown(dialog, { key: "ArrowRight" });
    expect(dialog).toHaveAccessibleName("Picture 1 of 4: The Lindenhof");
  });

  it("leaves a failed picture out: a strip square that failed is not in the set, and one that fails in the viewer is skipped", async () => {
    render(
      <Card {...host()}>
        <Image {...host()} url={pic("room")} description="The room" variant="smallFeature" />
        <Image {...host()} url={pic("missing")} description="The terrace" variant="smallFeature" />
        <Image {...host()} url={pic("view")} description="The view" variant="smallFeature" />
      </Card>,
    );
    // The second picture fails in the card: it draws nothing, and the viewer's set has two.
    const terrace = screen.getByRole("img", { name: "The terrace" });
    fireEvent.error(terrace);
    expect(screen.queryByRole("button", { name: "View picture: The terrace" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "View picture: The room" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveAccessibleName("Picture 1 of 2: The room");
    // A picture that fails in the viewer itself leaves the set, and the next takes its place.
    await waitFor(() => expect(dialog.querySelector(".uc-lightbox-zoom img")).not.toBeNull());
    fireEvent.error(dialog.querySelector(".uc-lightbox-zoom img") as Element);
    expect(dialog).toHaveAccessibleName("The view");
    expect(dialog.querySelector(".uc-lightbox-count")?.textContent).toBe("");
  });
});
