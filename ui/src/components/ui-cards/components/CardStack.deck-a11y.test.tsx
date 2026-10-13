/**
 * The closed deck (lane cards-deck-a11y; the open item of the accessibility audit, planning/ui-cards/lanes/a11y.md): it
 * was a <button> holding every card's face, so a link or a button drawn on a face was inside a button, reachable by Tab
 * inside it, and a screen reader heard the whole deck as one button. Now the faces are a picture of the deck, hidden
 * from the tree and inert, beside a real control that opens it: an empty native button laid over the top card, named
 * for the deck and its count. Enter and Space open the fan from it and focus comes back to it when the fan closes; the
 * pointer's press still builds the fan on the pointer-down wherever the deck is pressed (CardStack.press.test.tsx).
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import CardStack from "./CardStack";
import { host } from "./test-host-b";

const FLATTENS = '[role="radio"], [role="checkbox"], [role="button"], [role="option"], button';
const INTERACTIVE = 'a[href], button, input, select, textarea, [role="link"], [role="button"], [role="radio"], [role="checkbox"]';
/** Interactive content inside what a screen reader hears as one thing (a button's children are presentational). */
const nested = (root: ParentNode) => [...root.querySelectorAll(FLATTENS)].filter((el) => el.querySelector(INTERACTIVE) !== null);
/** What Tab reaches under a root: focusable, in the order, not inert. */
const tabStops = (root: ParentNode) =>
  [...root.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, [tabindex]')].filter((el) => el.tabIndex >= 0 && !el.closest("[inert]") && !(el as HTMLButtonElement).disabled);

const SITES = ["Kestrel", "Arden", "Vela"];
/** Faces as a search deck draws them: a heading, a line, a link to the site and a button. */
const faces = (names = SITES) =>
  names.map((name) => (
    <div key={name} id={name.toLowerCase()} className="uc-column">
      <h4 className="uc-text" data-variant="h4">
        {name} EV
      </h4>
      <p className="uc-text">A small car from {name}.</p>
      <a className="uc-link" href={`https://example.com/${name.toLowerCase()}`}>
        Open site
      </a>
      <button type="button" className="uc-btn">
        Save
      </button>
    </div>
  ));

const stageOf = (container: HTMLElement) => container.querySelector(".uc-deck-stage") as HTMLElement;
const deckCards = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>(".uc-deck > .uc-rcard")];
/** The control by the start of its name, whatever count it gives, so the tests below fail on what they test. */
const control = (label: string) => screen.getByRole("button", { name: new RegExp(`^Open ${label}`) });

/** The declarations of every rule in components.css whose selector list holds `selector`, in order. */
const CSS = fs.readFileSync(path.resolve(__dirname, "../styles/components.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
function declared(selector: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [, head, body] of CSS.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!head.split(",").some((part) => part.trim().replace(/\s+/g, " ") === selector)) continue;
    for (const line of body.split(";")) {
      const at = line.indexOf(":");
      if (at > 0) out[line.slice(0, at).trim()] = line.slice(at + 1).trim();
    }
  }
  return out;
}

const was = window.innerWidth;
afterEach(() => {
  Object.assign(window, { innerWidth: was });
});

describe("the closed deck (lane cards-deck-a11y)", () => {
  it("holds nothing interactive inside a button: the faces are a picture beside an empty open control, the deck's one tab stop", () => {
    const { container } = render(
      <CardStack {...host("cars")} label="3 car sites">
        {faces()}
      </CardStack>,
    );
    const open = control("3 car sites");
    expect(nested(container)).toEqual([]);
    expect(open.tagName).toBe("BUTTON");
    expect(open).toHaveAttribute("type", "button");
    expect(open.children).toHaveLength(0);
    expect(open.textContent).toBe("");
    // The faces' links and buttons are drawn, but out of the tree, the tab order and the pointer's reach.
    const cards = deckCards(container);
    expect(cards).toHaveLength(3);
    for (const card of cards) {
      expect(open.contains(card)).toBe(false);
      expect(card).toHaveAttribute("aria-hidden", "true");
      expect(card.querySelector(".uc-rcard-face")).toHaveAttribute("inert");
      expect(card.querySelector("a[href]")?.closest("[inert]")).not.toBeNull();
      expect(card.querySelector(".uc-btn")?.closest("[inert]")).not.toBeNull();
    }
    expect(tabStops(stageOf(container))).toEqual([open]);
    expect(within(container).queryAllByRole("link")).toEqual([]);
    expect(within(container).queryAllByRole("heading")).toEqual([]);
    expect(within(container).getAllByRole("button")).toEqual([open]);
  });

  it("names the open control for the deck and its count, and says it opens a dialog and whether it is open", async () => {
    const first = render(
      <CardStack {...host("cars")} label="5 car sites in Germany">
        {faces(["Kestrel", "Arden", "Vela", "Lumen", "Orla"])}
      </CardStack>,
    );
    const open = screen.getByRole("button", { name: "Open 5 car sites in Germany, 5 cards" });
    expect(open).toHaveAttribute("aria-haspopup", "dialog");
    expect(open).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(open);
    await screen.findByRole("dialog", { name: "5 car sites in Germany" });
    expect(open).toHaveAttribute("aria-expanded", "true");
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 4000 });
    first.unmount();

    // With no label the count alone; one card is a card.
    const bare = render(<CardStack {...host("cars")}>{faces()}</CardStack>);
    expect(screen.getByRole("button", { name: "Open 3 cards" })).toBeInTheDocument();
    bare.unmount();
    render(
      <CardStack {...host("words")} label="Words">
        {faces(["Kestrel"])}
      </CardStack>,
    );
    expect(screen.getByRole("button", { name: "Open Words, 1 card" })).toBeInTheDocument();
  });

  for (const key of ["Enter", " "]) {
    it(`opens from the open control with ${key === " " ? "Space" : key}, and gives focus back to the control, not the faces, when the fan closes`, async () => {
      Object.assign(window, { innerWidth: 1280 });
      const { container } = render(
        <CardStack {...host("cars")} label="3 car sites">
          {faces()}
        </CardStack>,
      );
      const open = control("3 car sites");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        open.focus();
        expect(document.activeElement).toBe(open);
        // A focused native button answers Enter and Space with a click that no pointer-down came before (detail 0).
        fireEvent.keyDown(open, { key });
        fireEvent.keyUp(open, { key });
        fireEvent.click(open, { detail: 0 });
        await act(async () => {
          vi.advanceTimersByTime(500);
        });
        const dialog = screen.getByRole("dialog", { name: "3 car sites" });
        // Landed: focus on the top card's own open control, inside the fan.
        expect(dialog.contains(document.activeElement)).toBe(true);
        expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Vela EV" }));
      } finally {
        vi.useRealTimers();
      }
      fireEvent.keyDown(window, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 4000 });
      // Back on the open control, which holds none of the faces: a screen reader hears its name, not the deck's words.
      expect(document.activeElement).toBe(open);
      expect(open.querySelector(".uc-rcard")).toBeNull();
      expect(tabStops(stageOf(container))).toEqual([open]);

      // The bar's Close gives it back too.
      fireEvent.click(open, { detail: 0 });
      const dialog = await screen.findByRole("dialog", { name: "3 car sites" });
      fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 4000 });
      expect(document.activeElement).toBe(open);
    });
  }

  it("lays the open control over the top card, above every card, taking the press itself, with the stage's ring on its focus", () => {
    const { container } = render(
      <CardStack {...host("cars")} label="3 car sites">
        {faces()}
      </CardStack>,
    );
    const open = control("3 car sites");
    const deck = container.querySelector(".uc-deck") as HTMLElement;
    // Inside the deck, first, so the deck's last card is still its top card and a press on the control is the deck's.
    expect(open.parentElement).toBe(deck);
    expect(deck.firstElementChild).toBe(open);
    expect(deck.lastElementChild).toBe(deckCards(container).at(-1));
    expect(Number(open.style.zIndex)).toBe(3);
    for (const card of deckCards(container)) expect(Number(card.style.zIndex)).toBeLessThan(3);
    const own = declared(".ui-card .uc-deck-open");
    expect(own.position).toBe("absolute");
    expect(own.inset).toBe("0");
    expect(own["pointer-events"]).toBeUndefined();
    // The deck is laid out as the button it was (an inline block), so the stage round it is unchanged.
    expect(declared(".ui-card .uc-deck").display).toBe("inline-block");
    expect(declared(".ui-card .uc-deck-open:focus-visible").outline).toBe("0");
    expect(declared(".ui-card .uc-deck-stage:has(> .uc-deck > .uc-deck-open:focus-visible)::after").border).toBe("2px solid var(--uc-ring)");
  });

  it("names the fan's cards from the deck's hidden faces: by a heading, else by the first words the face itself shows", async () => {
    Object.assign(window, { innerWidth: 1280 });
    render(
      <CardStack {...host("days")} label="Hours">
        {[
          <div key="p1" id="p1">
            <span aria-hidden="true">★</span>
            <p>Open every day</p>
          </div>,
          <div key="p2" id="p2">
            <h3>Closed on Mondays</h3>
          </div>,
        ]}
      </CardStack>,
    );
    fireEvent.click(control("Hours"));
    const dialog = await screen.findByRole("dialog", { name: "Hours" });
    const opens = within(dialog)
      .getAllByRole("group", { name: /^Card \d of 2$/ })
      .map((card) => card.querySelector(":scope > .uc-rcard-open")?.getAttribute("aria-label"));
    expect(opens).toEqual(["Open every day", "Closed on Mondays"]);
  });
});
