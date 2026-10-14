/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";
import { hasVirtualKeyboard } from "@/lib/virtual-keyboard";

const pointerIs = (kind: "coarse" | "fine") =>
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      matches: query === `(pointer: ${kind})`,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  );

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * The composer dismisses the keyboard after a send and sends on the iOS
 * keyboard-dismiss gesture. Both used viewport width, so a narrow DESKTOP
 * window lost focus on every send (and got its bottom tab bar back), and would
 * have sent a half-typed draft on any click away from the input.
 */
describe("hasVirtualKeyboard", () => {
  it("says yes when the primary pointer is a finger", () => {
    pointerIs("coarse");
    expect(hasVirtualKeyboard()).toBe(true);
  });

  it("says no for a mouse or trackpad, whatever the window's width", () => {
    // The case that was wrong: a desktop pulled narrow, or the Sidekick side
    // panel, matched max-width: 768px and was treated as a phone.
    pointerIs("fine");
    expect(hasVirtualKeyboard()).toBe(false);
  });

  it("says no when a mouse or trackpad is attached, even if the primary pointer is a finger (#756)", () => {
    // A touchscreen or convertible laptop can report its primary pointer as a
    // finger while a mouse is in use. With a real keyboard there is no
    // on-screen one to dismiss, so a blur there is a click elsewhere.
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        matches: query === "(pointer: coarse)" || query === "(any-pointer: fine)",
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    );
    expect(hasVirtualKeyboard()).toBe(false);
  });

  it("says no where matchMedia does not exist", () => {
    // Fail towards keeping focus: wrongly blurring costs the operator a click
    // every message, wrongly keeping focus costs a keyboard left open.
    vi.stubGlobal("matchMedia", undefined);
    expect(hasVirtualKeyboard()).toBe(false);
  });
});
