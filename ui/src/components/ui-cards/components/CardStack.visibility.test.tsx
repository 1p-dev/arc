/**
 * A closed deck inherits its ancestors' visibility (the shell's report, 2026-10-13). Leaving a chat, the shell hides the
 * transcript region with `visibility: hidden` until the next route commits; a closed deck that wrote an inline
 * `visibility: visible` on each card opted them back in, so the deck's cards painted alone on the blank surface for a
 * fraction of a second. A closed deck's cards write no visibility of their own; an opened deck still hides the cards it
 * lifted into the fan.
 */
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import CardStack from "./CardStack";
import { host } from "./test-host-b";

afterEach(cleanup);

function deckInside(hidden: boolean) {
  return render(
    <div data-testid="region" style={hidden ? { visibility: "hidden" } : undefined}>
      <CardStack {...host("stack")} label="3 sites">
        {["Kestrel", "Arden", "Vela"].map((name) => (
          <div key={name} id={name}>
            {name}
          </div>
        ))}
      </CardStack>
    </div>,
  );
}

const deckCards = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>(".uc-deck > .uc-rcard")];

describe("a closed deck and its ancestors' visibility", () => {
  it("writes no visibility on its cards, so a hidden transcript hides them too", () => {
    const { container } = deckInside(true);
    const cards = deckCards(container);
    expect(cards.length).toBe(3);
    for (const card of cards) {
      expect(card.style.visibility).toBe("");
      expect(getComputedStyle(card).visibility).toBe("hidden");
    }
  });

  it("draws its cards when nothing above it is hidden", () => {
    const { container } = deckInside(false);
    for (const card of deckCards(container)) {
      expect(getComputedStyle(card).visibility).toBe("visible");
    }
  });
});
