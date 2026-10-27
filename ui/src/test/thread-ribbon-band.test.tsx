/** @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import { render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { SWARM_REACH_PX } from "@/components/animations/cube-swarm/cubeSwarmGL";
import {
  DESKTOP_AXIS_DEPTH,
  DESKTOP_CARD_DEFAULT,
  MOBILE_AXIS_BELOW_CARD_TOP_PX,
  ThreadRibbonBand,
  desktopAxisAboveBottom,
  ribbonBandStyle,
} from "@/components/assistant-ui/thread/RibbonBand";

// The swarm is WebGL and jsdom has none, so stand in for it and read the props
// the band hands it.
vi.mock("@/components/animations/cube-swarm/CubeSwarm", () => ({
  default: ({ active, streams, axisY }: { active: boolean; streams: number; axisY: number }) => (
    <div data-testid="swarm" data-active={String(active)} data-streams={String(streams)} data-axis-y={String(axisY)} />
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
  // The swarm runs behind the chat input, not above it (operator, 2026-10-13).
  it("puts the desktop axis low in the card, so the schools pass behind the input", () => {
    const card = { aboveBottom: 134, height: 100 };
    expect(DESKTOP_AXIS_DEPTH).toBeGreaterThan(0.5);
    expect(desktopAxisAboveBottom(card)).toBe(72);
    // Below the card's top edge by more than half the card.
    expect(card.aboveBottom - desktopAxisAboveBottom(card)).toBeGreaterThan(card.height / 2);
    // The band reaches the swarm's full reach above the axis, so its top edge never cuts a cube.
    expect(ribbonBandStyle("thread-bottom", card).height).toBe(`${72 + SWARM_REACH_PX}px`);
    expect(ribbonBandStyle("thread-bottom", card).bottom).toBe("env(safe-area-inset-bottom, 0px)");
  });

  it("puts the phone axis just under the card's top edge, so only the crests peek over", () => {
    expect(MOBILE_AXIS_BELOW_CARD_TOP_PX).toBeGreaterThan(0);
    expect(MOBILE_AXIS_BELOW_CARD_TOP_PX).toBeLessThan(SWARM_REACH_PX);
    expect(ribbonBandStyle("above-composer", DESKTOP_CARD_DEFAULT)).toEqual({
      top: `${MOBILE_AXIS_BELOW_CARD_TOP_PX - SWARM_REACH_PX}px`,
      bottom: "0px",
    });
  });
});

describe("ThreadRibbonBand above the composer (phone)", () => {
  it("is placed against the composer itself, from above its top down to its bottom", () => {
    const { container } = render(<ThreadRibbonBand active placement="above-composer" />);
    const el = band(container);
    // The wrapper hugs the composer, so nothing is measured: the band follows
    // the keyboard, a grown composer and the queue panel by itself.
    expect(el.style.top).toBe(`${MOBILE_AXIS_BELOW_CARD_TOP_PX - SWARM_REACH_PX}px`);
    expect(el.style.bottom).toBe("0px");
    // Under the composer, and never in the way of a tap.
    expect(el.className).toContain("z-0");
    expect(el.className).toContain("pointer-events-none");
    expect(swarm(container).getAttribute("data-axis-y")).toBe(String(SWARM_REACH_PX));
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
  it("keeps the safe-area bottom and assumes the usual card until it has measured", () => {
    const { container } = render(<ThreadRibbonBand active={false} placement="thread-bottom" />);
    const el = band(container);
    // jsdom's CSS parser drops env(), so the inline value is unreadable here --
    // ribbonBandBottom is pinned above. What matters is that the desktop band
    // did NOT take the phone's composer-relative offset.
    expect(el.style.bottom).not.toContain("calc(100%");
    expect(el.style.height).toBe(`${desktopAxisAboveBottom(DESKTOP_CARD_DEFAULT) + SWARM_REACH_PX}px`);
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

describe("the working animation beside tabs", () => {
  it("plays while the agent works or the voice bot speaks, and stays idle beside tabs, where the composer covers it (2026-10-27)", async () => {
    const { workingAnimationActive } = await import("@/components/assistant-ui/thread/working-animation-active");
    expect(workingAnimationActive({ besideTabs: false, running: true, voiceSpeaking: false })).toBe(true);
    expect(workingAnimationActive({ besideTabs: false, running: false, voiceSpeaking: true })).toBe(true);
    expect(workingAnimationActive({ besideTabs: false, running: false, voiceSpeaking: false })).toBe(false);
    expect(workingAnimationActive({ besideTabs: true, running: true, voiceSpeaking: false })).toBe(false);
    expect(workingAnimationActive({ besideTabs: true, running: false, voiceSpeaking: true })).toBe(false);
  });

  it("is what the thread passes to both bands", () => {
    const thread = readFileSync("src/components/assistant-ui/thread/Thread.tsx", "utf8");
    expect(thread).toMatch(/const ribbonsActive = workingAnimationActive\(\{\s*besideTabs: !!squeezed,/);
    expect(thread.match(/<ThreadRibbonBand active=\{ribbonsActive\}/g)).toHaveLength(2);
  });
});
