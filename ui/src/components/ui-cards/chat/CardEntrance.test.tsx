/** @vitest-environment jsdom */
// The entrance (DECISIONS 41): a card at rest is a plain element with no
// motion props; a card that moves in starts transparent and risen, on the
// transform and opacity channels only; reduced motion makes every card rest.
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { CardEntrance, ENTRANCE, ENTRANCE_MOVE } from "./CardEntrance";

const matchMedia = window.matchMedia;
afterEach(() => {
  cleanup();
  window.matchMedia = matchMedia;
});

function reducedMotion(matches: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: matches && query.includes("prefers-reduced-motion"),
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as never;
}

describe("the card entrance", () => {
  it("draws a card at rest as a plain element with no motion props", () => {
    const { container } = render(
      <CardEntrance animate={false}>
        <p>card</p>
      </CardEntrance>,
    );
    const el = container.firstElementChild as HTMLElement;
    expect(el).toHaveAttribute("data-entrance", "rest");
    expect(el.getAttribute("style")).toBeNull();
  });

  it("moves a new card in from transparent and risen, on opacity and transform only", () => {
    const { container } = render(
      <CardEntrance animate>
        <p>card</p>
      </CardEntrance>,
    );
    const el = container.firstElementChild as HTMLElement;
    expect(el).toHaveAttribute("data-entrance", "move");
    expect(el.style.opacity).toBe("0");
    expect(el.style.transform).toMatch(new RegExp(`translateY\\(${ENTRANCE.rise}px\\)`));
    expect(el.style.height).toBe("");
  });

  it("rests every card when the person prefers reduced motion", () => {
    reducedMotion(true);
    const { container } = render(
      <CardEntrance animate>
        <p>card</p>
      </CardEntrance>,
    );
    expect(container.firstElementChild).toHaveAttribute("data-entrance", "rest");
  });

  it("keeps the curve the ruling names", () => {
    expect(ENTRANCE).toEqual({ duration: 0.24, rise: 8, ease: [0.22, 1, 0.36, 1] });
  });

  it("moves on the values Motion hands to the compositor, so a busy main thread cannot stutter it", () => {
    // Motion runs opacity and a whole transform string through WAAPI (motion-dom acceleratedValues); an
    // independent x, y or scale is stepped from the main thread every frame (dev-skills/ui-motion).
    const channels = (target: object) => Object.keys(target).filter((key) => key !== "transitionEnd").sort();
    expect(channels(ENTRANCE_MOVE.initial)).toEqual(["opacity", "transform"]);
    expect(channels(ENTRANCE_MOVE.animate)).toEqual(["opacity", "transform"]);
    expect(ENTRANCE_MOVE.initial.transform).toBe(`translateY(${ENTRANCE.rise}px)`);
    // Nothing held at rest: the transform goes once the move ends.
    expect(ENTRANCE_MOVE.animate.transitionEnd).toEqual({ transform: "none" });
    expect(ENTRANCE_MOVE.transition).toEqual({ duration: ENTRANCE.duration, ease: ENTRANCE.ease });
  });
});
