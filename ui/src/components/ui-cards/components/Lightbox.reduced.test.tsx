/**
 * The viewer under reduced motion (DECISIONS 56, planning/ui-cards/lanes/viewer-fit.md): it opens and closes at once.
 * No move is written to the picture, the scrim and the chrome are fully in from the start, and the thumbnail's own
 * picture is hidden while the viewer shows it and back the moment it closes. A file of its own because Motion reads
 * the reduced-motion preference once per module.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import Image from "./Image";
import { host } from "./test-host";

const BOX = { left: 100, top: 200, width: 320, height: 180 };
const saved = new Map<string, PropertyDescriptor | undefined>();

beforeAll(() => {
  const plain = window.matchMedia;
  window.matchMedia = (query: string) => ({ ...plain(query), matches: query.includes("prefers-reduced-motion") });
});
beforeEach(() => {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const r = this.matches("img.uc-img, button.uc-img-open, .uc-img-box") ? BOX : { left: 0, top: 0, width: 0, height: 0 };
    return { ...r, x: r.left, y: r.top, right: r.left + r.width, bottom: r.top + r.height, toJSON: () => r } as DOMRect;
  });
  for (const [key, get] of [
    ["naturalWidth", () => 1200],
    ["naturalHeight", () => 800],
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

describe("the viewer under reduced motion", () => {
  it("opens and closes at once, moves nothing, and hides the thumbnail's picture only while it is open", async () => {
    render(<Image {...host()} url="https://images.example.com/bay.png" description="The bay" />);
    const thumb = screen.getByRole("img", { name: "The bay" });
    fireEvent.click(screen.getByRole("button", { name: "View picture: The bay" }));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(dialog).toHaveAttribute("data-shown", "true"));
    const figure = dialog.querySelector(".uc-lightbox-figure") as HTMLElement;
    expect(figure.style.transform).toBe("");
    expect(figure.style.clipPath).toBe("");
    expect(figure.style.visibility).toBe("");
    expect(dialog.style.getPropertyValue("--uc-lightbox-in")).toBe("");
    expect(thumb.style.visibility).toBe("hidden");
    fireEvent.keyDown(dialog, { key: "Escape" });
    // Gone in the same task as the key, with the thumbnail's picture back.
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(thumb.style.visibility).toBe("");
  });
});
