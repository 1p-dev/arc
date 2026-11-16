import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Toaster, toast } from "@/components/ui/sonner";

/**
 * Where the stack stands (operator, 2026-11-13): the window's bottom-left
 * corner on a desktop, over the sidebar, and top centre on a phone, under the
 * safe area and the floating row. Fixed places, nothing measured. The browser
 * checks the boxes (ui/e2e/toast-first-frame.spec.ts); this pins what the
 * Toaster asks Sonner for.
 */
const DESKTOP_WIDTH = window.innerWidth;

function setWidth(width: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
}

afterEach(() => {
  setWidth(DESKTOP_WIDTH);
  act(() => {
    toast.dismiss();
  });
});

async function stackFor(message: string): Promise<HTMLElement> {
  render(<Toaster />);
  act(() => {
    toast.success(message);
  });
  const title = await screen.findByText(message);
  return title.closest("[data-sonner-toaster]") as HTMLElement;
}

describe("toasts stand where the operator put them", () => {
  it("on a desktop, in the window's bottom-left corner, 16px in", async () => {
    setWidth(1440);
    const stack = await stackFor("Settings saved");
    expect(stack).toHaveAttribute("data-x-position", "left");
    expect(stack).toHaveAttribute("data-y-position", "bottom");
    expect(stack.style.getPropertyValue("--offset-left")).toBe("16px");
    expect(stack.style.getPropertyValue("--offset-bottom")).toBe("16px");
    expect(stack).not.toHaveClass("toaster-phone");
  });

  it("on a phone, top centre, under the page's top edge in the phone's frame, 16px from the sides", async () => {
    setWidth(390);
    const stack = await stackFor("Saved on the phone");
    expect(stack).toHaveAttribute("data-x-position", "center");
    expect(stack).toHaveAttribute("data-y-position", "top");
    // index.css centres each toast at its own width under this class.
    expect(stack).toHaveClass("toaster", "toaster-phone");
    // The frame publishes the page's top edge (the clock's room and the top row); outside the frame, the clock's room.
    const top = "var(--phone-frame-head, var(--safe-top))";
    for (const offset of ["--offset", "--mobile-offset"]) {
      expect(stack.style.getPropertyValue(`${offset}-top`)).toBe(top);
      expect(stack.style.getPropertyValue(`${offset}-left`)).toBe("16px");
      expect(stack.style.getPropertyValue(`${offset}-right`)).toBe("16px");
    }
  });
});
