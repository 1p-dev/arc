import { describe, expect, it } from "vitest";
import { getHiddenHorizontalItemValues, getHorizontalScrollState } from "@/lib/horizontal-scroll";

describe("header status tab scrolling", () => {
  it("offers forward scrolling from the start of an overflowing strip", () => {
    expect(getHorizontalScrollState({ scrollLeft: 0, clientWidth: 400, scrollWidth: 800 })).toEqual({
      canScrollLeft: false,
      canScrollRight: true,
    });
  });

  it("offers both directions in the middle", () => {
    expect(getHorizontalScrollState({ scrollLeft: 200, clientWidth: 400, scrollWidth: 800 })).toEqual({
      canScrollLeft: true,
      canScrollRight: true,
    });
  });

  it("hides scrolling controls when the strip fits", () => {
    expect(getHorizontalScrollState({ scrollLeft: 0, clientWidth: 600, scrollWidth: 600 })).toEqual({
      canScrollLeft: false,
      canScrollRight: false,
    });
  });

  it("lists tabs that are clipped on either edge", () => {
    expect(
      getHiddenHorizontalItemValues({
        viewportLeft: 100,
        viewportRight: 400,
        items: [
          { value: "provider:one", left: 80, right: 150 },
          { value: "provider:two", left: 150, right: 260 },
          { value: "provider:three", left: 360, right: 450 },
        ],
      }),
    ).toEqual(["provider:one", "provider:three"]);
  });

  it("does not treat one-pixel rounding as a hidden tab", () => {
    expect(
      getHiddenHorizontalItemValues({
        viewportLeft: 100,
        viewportRight: 400,
        items: [{ value: "provider:one", left: 99.5, right: 400.5 }],
      }),
    ).toEqual([]);
  });
});
