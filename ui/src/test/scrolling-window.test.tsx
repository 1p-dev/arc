/** @vitest-environment jsdom */

/**
 * A dialog or sheet that scrolls as a whole takes no room for its scroll bar, and its closing cross stays in the
 * corner. jsdom has no layout: these pin the parts that do it, and that focus and the cross's place in the order stay.
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";

afterEach(cleanup);

const inside = (
  <>
    <input aria-label="Name" />
    <p>Plain words</p>
    <button type="button">Save</button>
  </>
);

const WINDOWS = [
  [
    "a dialog",
    (scrolls: boolean, onOpenChange = () => {}) => (
      <Dialog open onOpenChange={onOpenChange}>
        <DialogContent scrolls={scrolls} className="max-h-[90vh]">
          <DialogTitle>Seeds</DialogTitle>
          <DialogDescription>What to order.</DialogDescription>
          {inside}
        </DialogContent>
      </Dialog>
    ),
  ],
  [
    "a sheet",
    (scrolls: boolean, onOpenChange = () => {}) => (
      <Sheet open onOpenChange={onOpenChange}>
        <SheetContent scrolls={scrolls} className="w-full">
          <SheetTitle>Seeds</SheetTitle>
          <SheetDescription>What to order.</SheetDescription>
          {inside}
        </SheetContent>
      </Sheet>
    ),
  ],
] as const;

describe.each(WINDOWS)("%s that scrolls as a whole", (_what, draw) => {
  const open = (onOpenChange?: () => void) => {
    render(draw(true, onOpenChange));
    const window_ = screen.getByRole("dialog", { name: "Seeds" });
    return { window_, scroller: window_.querySelector<HTMLElement>(".overflow-y-auto")! };
  };

  it("hides the native bar on a scroller inside it, and doesn't scroll itself", () => {
    const { window_, scroller } = open();
    expect(scroller).toHaveClass("scrollbar-none", "overscroll-contain");
    // It paints the window's own tone: Chrome paints a see-through scroller again on every frame of a scroll.
    expect(scroller).toHaveClass("bg-[hsl(var(--window-ground,var(--background)))]");
    expect(window_).toHaveClass("overflow-hidden", "p-0");
    expect(window_).not.toHaveClass("p-6");
    expect(scroller).toContainElement(screen.getByText("Plain words"));
  });

  it("puts focus on its first field, and keeps the cross last in it and inside the scroller", async () => {
    const { window_, scroller } = open();
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Name" })).toHaveFocus());
    const cross = screen.getByRole("button", { name: "Close" });
    expect(scroller).toContainElement(cross);
    expect([...window_.querySelectorAll("input, button")].at(-1)).toBe(cross);
    // Focusable by a press on plain words, never by Tab.
    expect(scroller).toHaveAttribute("tabindex", "-1");
  });

  it("brings a band in behind the cross as it scrolls, and takes it away at the top", () => {
    const { window_, scroller } = open();
    const band = window_.querySelector<HTMLElement>("[data-window-band]")!;
    expect(band.style).toMatchObject({ opacity: "0", pointerEvents: "none" });
    scroller.scrollTop = 200;
    fireEvent.scroll(scroller);
    expect(band.style).toMatchObject({ opacity: "1", pointerEvents: "auto" });
    scroller.scrollTop = 0;
    fireEvent.scroll(scroller);
    expect(band.style).toMatchObject({ opacity: "0", pointerEvents: "none" });
  });

  it("closes by its cross", () => {
    const onOpenChange = vi.fn();
    open(onOpenChange);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("is as it was when it doesn't ask for it", () => {
    render(draw(false));
    const window_ = screen.getByRole("dialog", { name: "Seeds" });
    expect(window_).toHaveClass("p-6");
    expect(window_.querySelector("[data-window-band], .scrollbar-none")).toBeNull();
    expect(screen.getByRole("button", { name: "Close" }).parentElement).toBe(window_);
  });
});
