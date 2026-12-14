/**
 * Very tall pictures (e.g. a 1920×5204 full-page mockup) open in the shared viewer filled to the viewport's width
 * and scrolling vertically rather than shrinking into an unreadable narrow column, with a toggle back to
 * fit-to-screen. Ordinary pictures (landscape, square, small, standard portrait) keep fit-to-screen as before.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Card from "./Card";
import Image from "./Image";
import { host } from "./test-host";

type Size = { width: number; height: number };

const PICTURES: Record<string, Size> = {
  mockup: { width: 1920, height: 5204 },
  landscape: { width: 1600, height: 900 },
  square: { width: 900, height: 900 },
  portrait: { width: 900, height: 1200 },
  small: { width: 300, height: 200 },
};

const url = (name: string) => `https://images.example.com/${name}.png`;
const naturalOf = (img: HTMLImageElement): Size | undefined => {
  const key = /\/(\w+)\.png$/.exec(img.getAttribute("src") ?? "")?.[1] ?? "";
  return PICTURES[key];
};
const saved = new Map<string, PropertyDescriptor | undefined>();

beforeEach(() => {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const r = this.matches("img, button.uc-img-open, .uc-img-box") ? { left: 40, top: 100, width: 320, height: 180 } : { left: 0, top: 0, width: 0, height: 0 };
    return { ...r, x: r.left, y: r.top, right: r.left + r.width, bottom: r.top + r.height, toJSON: () => r } as DOMRect;
  });
  for (const [key, get] of [
    [
      "naturalWidth",
      function (this: HTMLImageElement) {
        return naturalOf(this)?.width ?? 0;
      },
    ],
    [
      "naturalHeight",
      function (this: HTMLImageElement) {
        return naturalOf(this)?.height ?? 0;
      },
    ],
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

function figureWidth(dialog: HTMLElement): number {
  const fig = dialog.querySelector<HTMLElement>(".uc-lightbox-figure");
  return parseFloat(fig?.style.width ?? "0");
}

describe("very tall pictures in the lightbox", () => {
  it("opens a tall 1920×5204 picture filled to the viewer's width in a vertical scroll stage, and toggles to fit-to-screen and back", async () => {
    render(<Image {...host()} url={url("mockup")} description="Harness mockup" />);
    const opener = screen.getByRole("button", { name: "View picture: Harness mockup" });
    opener.focus();
    fireEvent.click(opener);

    const dialog = await screen.findByRole("dialog", { name: "Harness mockup" }, { timeout: 10_000 });
    await waitFor(() => expect(figureWidth(dialog)).toBeGreaterThan(0), { timeout: 5000 });

    // At jsdom's 1024×768 viewport, fills the full 1024 px width edge-to-edge (old code shrunk 1920×5204 to 233 px).
    const expectedWidth = window.innerWidth;
    expect(dialog).toHaveAttribute("data-layout", "scroll");
    expect(dialog.querySelector(".uc-lightbox-scroll")).not.toBeNull();
    expect(figureWidth(dialog)).toBe(expectedWidth);

    // Zoom out stays the first focus stop; Fit to screen sits in the toolbar as an option.
    const buttons = [...dialog.querySelectorAll<HTMLElement>("button:not([disabled])")];
    expect(buttons[0]).toBe(screen.getByRole("button", { name: "Zoom out" }));
    const fitToggle = screen.getByRole("button", { name: "Fit to screen" });

    // Toggling to Fit to screen switches to fit-to-height and removes the scroll stage.
    fireEvent.click(fitToggle);
    expect(dialog).toHaveAttribute("data-layout", "fit");
    expect(dialog.querySelector(".uc-lightbox-scroll")).toBeNull();
    expect(figureWidth(dialog)).toBeLessThan(expectedWidth / 2);

    // Toggling back to Fill width restores full-width scroll mode.
    fireEvent.click(screen.getByRole("button", { name: "Fill width" }));
    expect(dialog).toHaveAttribute("data-layout", "scroll");
    expect(figureWidth(dialog)).toBe(expectedWidth);

    // Zooming in and out works inside the full-width scroll stage.
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(dialog).toHaveAttribute("data-zoom", "in");
    expect(figureWidth(dialog)).toBeGreaterThan(expectedWidth);
    fireEvent.click(screen.getByRole("button", { name: "Zoom out" }));
    expect(dialog).toHaveAttribute("data-zoom", "fit");
    expect(figureWidth(dialog)).toBe(expectedWidth);

    // Clicking Zoom in from Fit to screen expands back to fill width instead of staying in a narrow box.
    fireEvent.click(screen.getByRole("button", { name: "Fit to screen" }));
    expect(dialog).toHaveAttribute("data-layout", "fit");
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(dialog).toHaveAttribute("data-layout", "scroll");

    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 5000 });
    expect(document.activeElement).toBe(opener);
  });

  it("resets back to fit-to-screen when stepping from a tall picture to an ordinary landscape picture", async () => {
    render(
      <Card {...host()}>
        <Image {...host()} url={url("mockup")} description="Long mockup" />
        <Image {...host()} url={url("landscape")} description="Harbour" />
      </Card>,
    );
    fireEvent.click(screen.getByRole("button", { name: "View picture: Long mockup" }));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(dialog).toHaveAttribute("data-layout", "scroll"), { timeout: 5000 });
    expect(screen.getByRole("button", { name: "Fit to screen" })).toBeInTheDocument();

    fireEvent.keyDown(dialog, { key: "ArrowRight" });
    expect(dialog).toHaveAccessibleName("Picture 2 of 2: Harbour");
    await waitFor(() => expect(figureWidth(dialog)).toBeGreaterThan(0), { timeout: 5000 });
    expect(dialog).toHaveAttribute("data-layout", "fit");
    expect(dialog.querySelector(".uc-lightbox-scroll")).toBeNull();
    expect(screen.queryByRole("button", { name: "Fit to screen" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Fill width" })).toBeNull();
  });

  it.each([
    ["landscape", "Harbour"],
    ["square", "Tile"],
    ["portrait", "Portrait"],
    ["small", "Badge"],
  ])("keeps an ordinary %s picture in fit-to-screen with no scroll stage or mode toggle", async (name, alt) => {
    render(<Image {...host()} url={url(name)} description={alt} />);
    fireEvent.click(screen.getByRole("button", { name: `View picture: ${alt}` }));
    const dialog = await screen.findByRole("dialog", { name: alt }, { timeout: 10_000 });
    await waitFor(() => expect(figureWidth(dialog)).toBeGreaterThan(0), { timeout: 5000 });

    expect(dialog).toHaveAttribute("data-layout", "fit");
    expect(dialog.querySelector(".uc-lightbox-scroll")).toBeNull();
    expect(screen.queryByRole("button", { name: "Fit to screen" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Fill width" })).toBeNull();
  });
});
