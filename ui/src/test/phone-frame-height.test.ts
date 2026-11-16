import { describe, expect, it } from "vitest";
import { pageUnderTheClock, phoneFrameHeight, type FrameFacts } from "@/mobile/frame-height";

/**
 * The phone's frame takes its height from the screen in an iPhone's Home Screen app, under whichever status-bar style
 * the icon was added with (src/mobile/frame-height.ts; Frank, 2026-11-16: a band under the bar until a reinstall). The
 * numbers are an iPhone 14 Pro Max's: 430 by 932, the clock's room 59.
 */
const SCREEN = { screenWidth: 430, screenHeight: 932 };

function facts(overrides: Partial<FrameFacts>): FrameFacts {
  return { iosApp: true, innerWidth: 430, innerHeight: 932, dvh: 932, topRoom: 59, ...SCREEN, ...overrides };
}

describe("an iPhone app added under black-translucent, drawn under the clock", () => {
  it("is the screen's height when the viewport reads the whole screen", () => {
    expect(pageUnderTheClock(facts({}))).toBe(true);
    expect(phoneFrameHeight(facts({}))).toEqual({ px: 932, from: "screen" });
  });

  it("is the screen's height when 100dvh alone reads short by the clock's room", () => {
    expect(phoneFrameHeight(facts({ dvh: 873 }))).toEqual({ px: 932, from: "screen" });
  });

  it("is the screen's height when every viewport measure reads short (the band of Frank's screenshot)", () => {
    expect(phoneFrameHeight(facts({ innerHeight: 873, dvh: 873 }))).toEqual({ px: 932, from: "screen" });
  });

  it("is the screen's height when the top inset reads 0 but the page is as tall as the screen (the status-bar floor)", () => {
    expect(phoneFrameHeight(facts({ topRoom: 0 }))).toEqual({ px: 932, from: "screen" });
  });
});

describe("an iPhone app added under default, below the clock's band", () => {
  it("is the larger viewport measure, never the screen", () => {
    const below = facts({ innerHeight: 873, dvh: 873, topRoom: 0 });
    expect(pageUnderTheClock(below)).toBe(false);
    expect(phoneFrameHeight(below)).toEqual({ px: 873, from: "viewport" });
    expect(phoneFrameHeight(facts({ innerHeight: 873, dvh: 860, topRoom: 0 }))).toEqual({ px: 873, from: "viewport" });
    expect(phoneFrameHeight(facts({ innerHeight: 860, dvh: 873, topRoom: 0 }))).toEqual({ px: 873, from: "viewport" });
  });

  it("is the viewport where WebKit bug 301994 puts the page below a band iOS draws (inset 0, page short)", () => {
    expect(phoneFrameHeight(facts({ innerHeight: 870, dvh: 870, topRoom: 0 }))).toEqual({ px: 870, from: "viewport" });
  });
});

describe("where the screen is not the page", () => {
  it("keeps the stylesheet's 100dvh outside an iPhone's Home Screen app (a tab, Android)", () => {
    expect(phoneFrameHeight(facts({ iosApp: false }))).toBeNull();
    expect(pageUnderTheClock(facts({ iosApp: false }))).toBe(false);
  });

  it("never takes the screen held sideways, where there is no clock", () => {
    const sideways = facts({ innerWidth: 932, innerHeight: 430, dvh: 430, topRoom: 0 });
    expect(pageUnderTheClock(sideways)).toBe(false);
    expect(phoneFrameHeight(sideways)).toEqual({ px: 430, from: "viewport" });
  });

  it("never takes the screen in an iPad's Split View or Slide Over, a window narrower than the screen", () => {
    const window = facts({ innerWidth: 320, innerHeight: 1000, dvh: 1000, topRoom: 24, screenWidth: 1024, screenHeight: 1366 });
    expect(pageUnderTheClock(window)).toBe(false);
    expect(phoneFrameHeight(window)).toEqual({ px: 1000, from: "viewport" });
  });

  it("keeps the stylesheet when nothing was measured", () => {
    expect(phoneFrameHeight(facts({ innerHeight: 0, dvh: null, topRoom: 0, innerWidth: 0 }))).toBeNull();
  });
});
