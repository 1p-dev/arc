/** @vitest-environment jsdom */

import { render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { SWARM_HEADROOM_PX } from "@/components/animations/cube-swarm/cubeSwarmGL";
import {
  DESKTOP_CARD_ABOVE_BAND_BOTTOM_PX,
  MOBILE_RIBBON_BAND_DROP_PX,
  ThreadRibbonBand,
  ribbonBandBottom,
  ribbonBandHeight,
} from "@/components/assistant-ui/thread/RibbonBand";

// The swarm is WebGL and jsdom has none, so stand in for it and read the props
// the band hands it.
vi.mock("@/components/animations/cube-swarm/CubeSwarm", () => ({
  default: ({ active, streams, cardTop }: { active: boolean; streams: number; cardTop: number }) => (
    <div data-testid="swarm" data-active={String(active)} data-streams={String(streams)} data-card-top={String(cardTop)} />
  ),
}));

// The reply's steps come from the thread store; drive them directly.
const steps = vi.hoisted(() => ({ count: 0 }));
vi.mock("@/components/assistant-ui/thread/useCurrentReplySteps", () => ({
  useCurrentReplySteps: () => steps.count,
}));

const band = (container: HTMLElement) => container.querySelector("[data-thread-ribbon-band]") as HTMLElement;
const swarm = (container: HTMLElement) => container.querySelector("[data-testid=swarm]") as HTMLElement;

beforeEach(() => {
  steps.count = 0;
});

describe("ThreadRibbonBand geometry", () => {
  it("reaches from its bottom to the swarm's headroom above the card", () => {
    expect(ribbonBandHeight(MOBILE_RIBBON_BAND_DROP_PX)).toBe(MOBILE_RIBBON_BAND_DROP_PX + SWARM_HEADROOM_PX);
    expect(ribbonBandHeight(DESKTOP_CARD_ABOVE_BAND_BOTTOM_PX)).toBe(DESKTOP_CARD_ABOVE_BAND_BOTTOM_PX + SWARM_HEADROOM_PX);
    expect(ribbonBandBottom("above-composer")).toBe(`calc(100% - ${MOBILE_RIBBON_BAND_DROP_PX}px)`);
    expect(ribbonBandBottom("thread-bottom")).toBe("env(safe-area-inset-bottom, 0px)");
  });
});

describe("ThreadRibbonBand above the composer (phone)", () => {
  it("hangs off the composer's own height, with the card the drop above its bottom", () => {
    const { container } = render(<ThreadRibbonBand active placement="above-composer" />);
    const el = band(container);
    // 100% is the wrapper that hugs the composer, so nothing is measured: the
    // band follows the keyboard, a grown composer and the queue panel by itself.
    expect(el.style.bottom).toBe(`calc(100% - ${MOBILE_RIBBON_BAND_DROP_PX}px)`);
    expect(el.style.height).toBe(`${MOBILE_RIBBON_BAND_DROP_PX + SWARM_HEADROOM_PX}px`);
    // Under the composer, and never in the way of a tap.
    expect(el.className).toContain("z-0");
    expect(el.className).toContain("pointer-events-none");
    expect(swarm(container).getAttribute("data-card-top")).toBe(String(SWARM_HEADROOM_PX));
    expect(swarm(container).getAttribute("data-active")).toBe("true");
  });

  it("opens to four schools as the reply takes steps, as on a desktop", () => {
    const { container, rerender } = render(<ThreadRibbonBand active placement="above-composer" />);
    expect(swarm(container).getAttribute("data-streams")).toBe("1");
    steps.count = 1;
    rerender(<ThreadRibbonBand active placement="above-composer" />);
    expect(swarm(container).getAttribute("data-streams")).toBe("2");
    steps.count = 5;
    rerender(<ThreadRibbonBand active placement="above-composer" />);
    expect(swarm(container).getAttribute("data-streams")).toBe("4");
  });
});

describe("ThreadRibbonBand at the thread bottom (desktop)", () => {
  it("keeps the safe-area bottom and assumes the usual card height until it has measured", () => {
    const { container } = render(<ThreadRibbonBand active={false} placement="thread-bottom" />);
    const el = band(container);
    // jsdom's CSS parser drops env(), so the inline value is unreadable here --
    // ribbonBandBottom is pinned above. What matters is that the desktop band
    // did NOT take the phone's composer-relative offset.
    expect(el.style.bottom).not.toContain("calc(100%");
    expect(el.style.height).toBe(`${DESKTOP_CARD_ABOVE_BAND_BOTTOM_PX + SWARM_HEADROOM_PX}px`);
    expect(swarm(container).getAttribute("data-active")).toBe("false");
  });

  it("starts a run with one school and opens one more per step, up to four, never closing mid-run", () => {
    const { container, rerender } = render(<ThreadRibbonBand active placement="thread-bottom" />);
    const shown = () => swarm(container).getAttribute("data-streams");
    expect(shown()).toBe("1");
    for (const [count, expected] of [
      [1, "2"],
      [2, "3"],
      [3, "4"],
      [7, "4"],
      // A re-derivation with fewer steps for a moment keeps what is showing.
      [2, "4"],
    ] as const) {
      steps.count = count;
      rerender(<ThreadRibbonBand active placement="thread-bottom" />);
      expect(shown()).toBe(expected);
    }
    // The run ends; the next one starts again from one.
    rerender(<ThreadRibbonBand active={false} placement="thread-bottom" />);
    steps.count = 0;
    rerender(<ThreadRibbonBand active placement="thread-bottom" />);
    expect(shown()).toBe("1");
  });
});
