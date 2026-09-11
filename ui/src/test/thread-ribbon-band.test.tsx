/** @vitest-environment jsdom */

import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import {
  MOBILE_RIBBON_AMPLITUDE,
  MOBILE_RIBBON_BAND_DROP_PX,
  MOBILE_RIBBON_CENTRE_ABOVE_INPUT_PX,
  MOBILE_RIBBON_STRANDS,
  RIBBON_BAND_HEIGHT_PX,
  RIBBON_STRAND_CENTRE_ABOVE_BAND_BOTTOM_PX,
  ThreadRibbonBand,
  ribbonBandBottom,
} from "@/components/assistant-ui/thread/RibbonBand";

// The rope is WebGL and jsdom has none, so stand in for it and read the props
// the band hands it. STRAND_COUNT stays the real one -- the desktop band is
// asserted to pass exactly that.
vi.mock("@/components/FlowingRope", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/FlowingRope")>()),
  default: ({ active, strands, amplitude }: { active?: boolean; strands?: number; amplitude?: number }) => (
    <div
      data-testid="rope"
      data-active={String(!!active)}
      data-strands={String(strands)}
      data-amplitude={String(amplitude)}
    />
  ),
}));

const band = (container: HTMLElement) =>
  container.querySelector("[data-thread-ribbon-band]") as HTMLElement;

describe("ThreadRibbonBand geometry", () => {
  it("drops the phone band 70px below the composer's top edge", () => {
    // 70px is where FlowingRope paints its centre inside the band, less the
    // centre's height above the input -- now 0, so the lower half of every
    // strand hides behind the input and only the crests peek over it.
    expect(MOBILE_RIBBON_BAND_DROP_PX).toBe(
      RIBBON_STRAND_CENTRE_ABOVE_BAND_BOTTOM_PX - MOBILE_RIBBON_CENTRE_ABOVE_INPUT_PX,
    );
    expect(MOBILE_RIBBON_CENTRE_ABOVE_INPUT_PX).toBe(0);
    expect(MOBILE_RIBBON_BAND_DROP_PX).toBe(70);
    expect(ribbonBandBottom("above-composer")).toBe("calc(100% - 70px)");
    expect(ribbonBandBottom("thread-bottom")).toBe("env(safe-area-inset-bottom, 0px)");
  });
});

describe("ThreadRibbonBand above the composer (phone)", () => {
  it("hangs off the composer's own height and shows two strands", () => {
    const { container } = render(<ThreadRibbonBand active placement="above-composer" />);
    const el = band(container);
    // 100% is the wrapper that hugs the composer, so nothing is measured: the
    // band follows the keyboard, a grown composer and the queue panel by itself.
    expect(el.style.bottom).toBe("calc(100% - 70px)");
    expect(el.style.height).toBe(`${RIBBON_BAND_HEIGHT_PX}px`);
    expect(el.getAttribute("data-thread-ribbon-band")).toBe("above-composer");
    // Under the composer, and never in the way of a tap.
    expect(el.className).toContain("z-0");
    expect(el.className).toContain("pointer-events-none");

    const rope = container.querySelector("[data-testid=rope]") as HTMLElement;
    expect(rope.getAttribute("data-strands")).toBe(String(MOBILE_RIBBON_STRANDS));
    expect(rope.getAttribute("data-strands")).toBe("2");
    expect(rope.getAttribute("data-active")).toBe("true");
    // A ripple, not the desktop's waves: at full size the crests stood some
    // 46px clear of the input instead of peeking over it.
    expect(rope.getAttribute("data-amplitude")).toBe(String(MOBILE_RIBBON_AMPLITUDE));
    expect(MOBILE_RIBBON_AMPLITUDE).toBeLessThan(1);
  });
});

describe("ThreadRibbonBand at the thread bottom (desktop)", () => {
  it("keeps the safe-area bottom and all eight strands", async () => {
    const { STRAND_COUNT } = await import("@/components/FlowingRope");
    const { container } = render(<ThreadRibbonBand active={false} placement="thread-bottom" />);
    const el = band(container);
    // jsdom's CSS parser drops env(), so the inline value is unreadable here --
    // ribbonBandBottom is pinned above. What matters is that the desktop band
    // did NOT take the phone's composer-relative offset.
    expect(el.style.bottom).not.toContain("calc(100%");
    expect(el.style.height).toBe(`${RIBBON_BAND_HEIGHT_PX}px`);

    const rope = container.querySelector("[data-testid=rope]") as HTMLElement;
    expect(rope.getAttribute("data-strands")).toBe(String(STRAND_COUNT));
    expect(rope.getAttribute("data-strands")).toBe("8");
    expect(rope.getAttribute("data-active")).toBe("false");
    // The phone's reduced swing must not leak on to the desktop band.
    expect(rope.getAttribute("data-amplitude")).toBe("1");
  });
});
