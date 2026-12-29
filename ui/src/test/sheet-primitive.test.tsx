import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const phone = vi.hoisted(() => ({ on: true }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => phone.on }));

import { Drawer, DrawerContent, DrawerTitle } from "@/components/ui/drawer";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { BACK_LAYER_STATE_KEY } from "@/lib/back-closes";

const onLayerEntry = () => (window.history.state as Record<string, unknown> | null)?.[BACK_LAYER_STATE_KEY] === true;

/**
 * The one sheet (private-repo/1p/plans/mobile-shell/, section 04, "one sheet"): its content clears the home
 * indicator by itself, it opens at two heights, the frame is its box on a phone, and the phone's own Back closes it.
 */

afterEach(async () => {
  cleanup();
  phone.on = true;
  // A sheet that closed by unmounting gives its history entry back a moment later.
  await waitFor(() => expect(onLayerEntry()).toBe(false));
});

function openDrawer(onOpenChange: (open: boolean) => void, height?: "content" | "full") {
  render(
    <Drawer open onOpenChange={onOpenChange}>
      <DrawerContent height={height}>
        <DrawerTitle>Pick</DrawerTitle>
        <button type="button">Last row</button>
      </DrawerContent>
    </Drawer>,
  );
  return screen.getByRole("dialog");
}

describe("the sheet from the bottom", () => {
  it("keeps the home indicator's room under the last thing it holds, so no caller pads for it", () => {
    const sheet = openDrawer(() => {});
    const foot = sheet.querySelector("[data-sheet-foot]")!;
    expect(foot.className).toContain("h-safe-bottom");
    expect(sheet.lastElementChild).toBe(foot);
  });

  it("is as tall as what it holds up to 85% of the frame, or the frame less the clock's room for a small page", async () => {
    expect(openDrawer(() => {}).className).toContain("max-h-[85%]");
    cleanup();
    await waitFor(() => expect(onLayerEntry()).toBe(false));
    const full = openDrawer(() => {}, "full");
    expect(full.getAttribute("data-sheet-height")).toBe("full");
    expect(full.className).toContain("h-[calc(100%-var(--safe-top))]");
  });

  it("has a square, opaque backing below its round corners, so that its text keeps ClearType on Windows", () => {
    const sheet = openDrawer(() => {});
    expect(sheet).toHaveClass("rounded-t-[10px]", "before:top-[10px]", "before:inset-x-0", "before:bottom-0");
    expect(sheet).toHaveClass("isolate", "before:absolute", "before:-z-10", "before:bg-inherit", "before:content-['']");
  });

  it("closes on the phone's Back, and leaves the history as it found it", async () => {
    const onOpenChange = vi.fn();
    openDrawer(onOpenChange);
    expect(onLayerEntry()).toBe(true);
    window.history.back();
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it("leaves Back alone on a desktop", () => {
    phone.on = false;
    openDrawer(() => {});
    expect(onLayerEntry()).toBe(false);
  });
});

describe("the sheet from a side", () => {
  it("keeps the home indicator's room under its foot too, and closes on the phone's Back", async () => {
    const onOpenChange = vi.fn();
    render(
      <Sheet open onOpenChange={onOpenChange}>
        <SheetContent side="left">
          <SheetTitle>Menu</SheetTitle>
        </SheetContent>
      </Sheet>,
    );
    expect(screen.getByRole("dialog").querySelector("[data-sheet-foot]")).not.toBeNull();
    window.history.back();
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });
});

describe("the layer overlays open in", () => {
  it("is the frame's box on a phone, from the frame's one height", () => {
    const css = readFileSync(path.join(process.cwd(), "src/mobile/phone-shell.css"), "utf8");
    const at = css.indexOf("html[data-phone-shell] [data-player-one-modal-layer] {");
    const rule = css.slice(at, css.indexOf("}", at));
    expect(rule).toContain("height: calc(var(--phone-frame-height) - var(--debug-panel-h, 0px));");
    expect(rule).toContain("contain: layout;");
  });
});
