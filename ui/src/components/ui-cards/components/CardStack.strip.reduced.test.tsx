/**
 * The phone's strip under reduced motion (DECISIONS 95, lane cards-phone-deck): no slide. The strip comes and goes
 * without rising, and an arrow or a key puts the next card in place at once, not in a smooth scroll; a swipe is the
 * person's own movement and snaps as the browser snaps it. A file of its own because Motion reads the reduced-motion
 * preference once per module (CardStack.reduced.test.tsx). The strip's other behaviour: CardStack.strip.test.tsx.
 */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import CardStack from "./CardStack";
import { host } from "./test-host-b";

const plain = window.matchMedia;
const scrolls: ScrollToOptions[] = [];
const had = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTo");

beforeAll(() => {
  window.matchMedia = (query: string) => ({ ...plain(query), matches: query.includes("prefers-reduced-motion") });
  Object.assign(window, { innerWidth: 390, innerHeight: 844 });
  Object.defineProperty(Element.prototype, "scrollTo", {
    configurable: true,
    writable: true,
    value(options: ScrollToOptions) {
      scrolls.push(options);
    },
  });
});
afterAll(() => {
  window.matchMedia = plain;
  Object.assign(window, { innerWidth: 1024, innerHeight: 768 });
  if (had) Object.defineProperty(Element.prototype, "scrollTo", had);
  else delete (Element.prototype as { scrollTo?: unknown }).scrollTo;
});

describe("the strip under reduced motion", () => {
  it("neither rises nor slides: it comes in place, and an arrow or a key puts the next card in place at once", async () => {
    render(
      <CardStack {...host("stack")} label="12 sites">
        {Array.from({ length: 12 }, (_, i) => (
          <div key={`s${i + 1}`} id={`s${i + 1}`}>
            Site {i + 1}
          </div>
        ))}
      </CardStack>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open 12 sites, 12 cards" }));
    const dialog = await screen.findByRole("dialog", { name: "12 sites" });
    const strip = dialog.querySelector(".uc-strip") as HTMLElement;
    // Drawn where it rests from the first frame: no rise to come in from.
    expect(strip.style.transform).toMatch(/translate\(0px, 0px\)/);
    fireEvent.click(within(dialog).getByRole("button", { name: "Next card" }));
    expect(scrolls.at(-1)?.behavior).toBe("instant");
    fireEvent.keyDown(window, { key: "End" });
    expect(scrolls.at(-1)?.behavior).toBe("instant");
    expect(dialog.querySelector(".uc-overlay-count")?.textContent).toBe("12 / 12");
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});
