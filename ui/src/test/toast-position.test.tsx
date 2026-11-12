import { act, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Toaster, toast } from "@/components/ui/sonner";
import { toastInset } from "@/components/ui/toast-clearance";

const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };

describe("toasts stand in the bottom-left corner", () => {
  it("lays every Sonner toast out at the bottom left", async () => {
    render(<Toaster />);
    act(() => {
      toast.success("Settings saved");
    });
    const title = await screen.findByText("Settings saved");
    const stack = title.closest("[data-sonner-toaster]");
    expect(stack).toHaveAttribute("data-x-position", "left");
    expect(stack).toHaveAttribute("data-y-position", "bottom");
  });
});

describe("toastInset", () => {
  it("sits 16px from the corner when nothing holds it", () => {
    expect(toastInset({ viewport: DESKTOP, sidebarRight: 0, obstacles: [] })).toEqual({ left: 16, bottom: 16 });
  });

  it("starts to the right of a pinned sidebar", () => {
    expect(toastInset({ viewport: DESKTOP, sidebarRight: 272, obstacles: [] }).left).toBe(288);
  });

  it("lifts above a composer that stands in its column", () => {
    const composer = { left: 400, right: 1000, top: 800, bottom: 876 };
    expect(toastInset({ viewport: DESKTOP, sidebarRight: 272, obstacles: [composer] }).bottom).toBe(112);
  });

  it("stays low when the composer is clear of its column", () => {
    const composer = { left: 800, right: 1400, top: 800, bottom: 876 };
    expect(toastInset({ viewport: DESKTOP, sidebarRight: 272, obstacles: [composer] }).bottom).toBe(16);
  });

  it("stays low beside a composer in the middle of an empty chat's page", () => {
    const composer = { left: 470, right: 1240, top: 416, bottom: 534 };
    expect(toastInset({ viewport: DESKTOP, sidebarRight: 272, obstacles: [composer] }).bottom).toBe(16);
  });

  it("clears the composer and the tab bar on a phone, whichever stands higher", () => {
    const composer = { left: 12, right: 378, top: 700, bottom: 780 };
    const tabBar = { left: 0, right: 390, top: 780, bottom: 844 };
    expect(toastInset({ viewport: PHONE, sidebarRight: 0, obstacles: [tabBar] }).bottom).toBe(64 + 12);
    expect(toastInset({ viewport: PHONE, sidebarRight: 0, obstacles: [composer, tabBar] }).bottom).toBe(144 + 12);
  });

  it("ignores a tab bar that has slid off screen", () => {
    const tabBar = { left: 0, right: 390, top: 844, bottom: 908 };
    expect(toastInset({ viewport: PHONE, sidebarRight: 0, obstacles: [tabBar] }).bottom).toBe(16);
  });
});
