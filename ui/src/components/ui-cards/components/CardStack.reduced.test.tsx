/**
 * The fan under reduced motion (DECISIONS 87, lane cards-scrim): the scrim's blur comes and goes with the tint, at once.
 * Nothing waits for a landing or for the blur to leave: the fan does not move, so there is nothing to keep the blur off
 * for. A file of its own because Motion reads the reduced-motion preference once per module.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import CardStack from "./CardStack";
import { host } from "./test-host-b";

const plain = window.matchMedia;
const hadGetAnimations = Object.hasOwn(Element.prototype, "getAnimations");
let reads = 0;

beforeAll(() => {
  window.matchMedia = (query: string) => ({ ...plain(query), matches: query.includes("prefers-reduced-motion") });
  // Counts every look at what is running: under reduced motion the fan never waits on one.
  Object.defineProperty(Element.prototype, "getAnimations", {
    configurable: true,
    writable: true,
    value() {
      reads += 1;
      return [];
    },
  });
});
afterAll(() => {
  window.matchMedia = plain;
  if (!hadGetAnimations) delete (Element.prototype as { getAnimations?: unknown }).getAnimations;
});

describe("the fan's scrim under reduced motion", () => {
  it("blurs with the tint as the fan opens and drops the blur with it on the close, waiting on nothing", async () => {
    const view = render(
      <CardStack {...host("stack")} label="12 sites">
        {Array.from({ length: 12 }, (_, i) => (
          <div key={`r${i + 1}`} id={`r${i + 1}`}>
            Site {i + 1}
          </div>
        ))}
      </CardStack>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open 12 sites, 12 cards" }));
    const dialog = await screen.findByRole("dialog", { name: "12 sites" });
    const scrim = dialog.querySelector(".uc-overlay-scrim") as HTMLElement;
    const changes: boolean[] = [];
    const observer = new MutationObserver(() => changes.push(scrim.hasAttribute("data-blur")));
    observer.observe(scrim, { attributes: true, attributeFilter: ["data-blur"] });
    // On with the fan, with no landing to wait for.
    await waitFor(() => expect(scrim).toHaveAttribute("data-blur"));
    fireEvent.keyDown(window, { key: "Escape" });
    // Off with the tint as the fan goes, with no transition to wait for.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 1000 });
    expect(changes.at(-1)).toBe(false);
    expect(reads).toBe(0);
    observer.disconnect();
    view.unmount();
  });
});
