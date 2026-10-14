import { renderHook } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import type { ReactNode } from "react";

import { PresentationProvider } from "@/contexts/PresentationContext";
import { useIsMobile } from "@/hooks/use-mobile";
import { useSurface } from "@/hooks/use-surface";
import { useIsNarrowViewport } from "@/hooks/use-viewport";

/**
 * Which of the three surfaces a document is (hooks/use-surface.ts). The
 * regression this guards: the Sidekick side panel is narrower than a phone
 * breakpoint and must never count as a phone, on any hook that asks.
 */
const originalWidth = window.innerWidth;

function setWidth(width: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
}

function inPanel({ children }: { children: ReactNode }) {
  return (
    <MemoryRouter initialEntries={["/sidekick/main?presentation=sidebar&surface=sidekick-desktop"]}>
      <PresentationProvider>{children}</PresentationProvider>
    </MemoryRouter>
  );
}

function inApp({ children }: { children: ReactNode }) {
  return (
    <MemoryRouter initialEntries={["/chat/main"]}>
      <PresentationProvider>{children}</PresentationProvider>
    </MemoryRouter>
  );
}

afterEach(() => setWidth(originalWidth));

describe("useSurface", () => {
  it("is the desktop at tablet width and wider", () => {
    setWidth(1200);
    const { result } = renderHook(() => useSurface(), { wrapper: inApp });
    expect(result.current).toEqual({ surface: "desktop", desktop: true, mobile: false, sidekickPanel: false });
  });

  it("is a phone below the breakpoint in the ordinary app", () => {
    setWidth(400);
    const { result } = renderHook(() => useSurface(), { wrapper: inApp });
    expect(result.current).toEqual({ surface: "mobile", desktop: false, mobile: true, sidekickPanel: false });
    expect(renderHook(() => useIsMobile(), { wrapper: inApp }).result.current).toBe(true);
  });

  it("is the side panel, and not a phone, at the same width inside the panel", () => {
    setWidth(400);
    const { result } = renderHook(() => useSurface(), { wrapper: inPanel });
    expect(result.current).toEqual({ surface: "sidekick-panel", desktop: false, mobile: false, sidekickPanel: true });
    // The width alone still reads narrow: that is the fact the two hooks
    // above turn into a verdict, and the one nothing else should read.
    expect(renderHook(() => useIsNarrowViewport(), { wrapper: inPanel }).result.current).toBe(true);
    expect(renderHook(() => useIsMobile(), { wrapper: inPanel }).result.current).toBe(false);
  });

  it("answers the ordinary app outside any provider", () => {
    setWidth(400);
    expect(renderHook(() => useSurface()).result.current.surface).toBe("mobile");
    setWidth(1200);
    expect(renderHook(() => useSurface()).result.current.surface).toBe("desktop");
  });
});
