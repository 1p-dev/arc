/**
 * The accessibility audit of 2026-10-13 (dev-skills/accessibility, lane cards-a11y), item 2: the deck's cards in the
 * fan, the grid and the phone's strip were `role="button"` named only "Card 2 of 3", so their words were never heard,
 * and the opened card's Choose, links and marks sat inside that button. Now each card is a group named by its place,
 * round an open control (a native button laid over the card) named by the card's own words: its heading, else its
 * first words. What the card holds sits beside that control. The keyboard opens, turns and steps as before.
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import CardStack from "./CardStack";
import { host } from "./test-host-b";

const FLATTENS = '[role="radio"], [role="checkbox"], [role="button"], [role="option"], button';
const INTERACTIVE = 'a[href], button, input, select, textarea, [role="link"], [role="button"], [role="radio"], [role="checkbox"]';
/** Interactive content inside what a screen reader hears as one thing (a button's children are presentational). */
const nested = (root: ParentNode) => [...root.querySelectorAll(FLATTENS)].filter((el) => el.querySelector(INTERACTIVE) !== null);
const openOf = (card: Element | null | undefined) => card?.querySelector<HTMLElement>(":scope > .uc-rcard-open") ?? null;

const CARS = ["Kestrel", "Arden", "Vela"];
const faces = () =>
  CARS.map((name) => (
    <div key={name} id={name.toLowerCase()} className="uc-column">
      <h4 className="uc-text" data-variant="h4">
        {name} EV
      </h4>
      <p className="uc-text">A small car from {name}.</p>
      <a className="uc-link" href={`https://example.com/${name.toLowerCase()}`}>
        Open
      </a>
    </div>
  ));
/** A face with no heading: its first words name it, whole, whatever is hidden before them. */
const plain = () => [
  <div key="p1" id="p1">
    <span aria-hidden="true">★</span>
    <p>
      Open <b>every</b> day
    </p>
    <p>Second line</p>
  </div>,
  <div key="p2" id="p2">
    <p>Closed on Mondays</p>
  </div>,
];
const FRONTS = ["a", "b"].map((id) => (
  <div key={id} id={id} className="uc-column">
    <h2 className="uc-text" data-variant="h2">
      Question {id.toUpperCase()}
    </h2>
  </div>
));
const BACKS = ["a", "b"].map((id) => (
  <div key={`${id}-back`} id={`${id}-back`} className="uc-column">
    <p className="uc-text">Answer {id.toUpperCase()}</p>
  </div>
));

const was = window.innerWidth;
afterEach(() => {
  Object.assign(window, { innerWidth: was });
});

async function openDeck(name: string) {
  fireEvent.click(screen.getByRole("button", { name: new RegExp(`^Open ${name}, \\d+ cards?$`) }));
  return screen.findByRole("dialog", { name });
}

describe("the deck's cards (audit item 2)", () => {
  it("draws each card in the fan as a group named by its place, round an open control named by its own heading", async () => {
    Object.assign(window, { innerWidth: 1280 });
    render(<CardStack {...host("cars")} label="3 cars" choose action={{ event: { name: "pick" } }}>{faces()}</CardStack>);
    const dialog = await openDeck("3 cars");
    const cards = within(dialog).getAllByRole("group", { name: /^Card \d of 3$/ });
    expect(cards.map((card) => card.getAttribute("aria-label"))).toEqual(["Card 1 of 3", "Card 2 of 3", "Card 3 of 3"]);
    expect(cards.map((card) => openOf(card)?.getAttribute("aria-label"))).toEqual(["Kestrel EV", "Arden EV", "Vela EV"]);
    for (const card of cards) {
      const open = openOf(card) as HTMLElement;
      expect(open.tagName).toBe("BUTTON");
      expect(open).toHaveAttribute("type", "button");
      expect(open).toHaveAttribute("aria-pressed", "false");
      expect(open.tabIndex).toBe(0);
    }
    expect(within(dialog).getByRole("button", { name: "Arden EV" })).toBe(openOf(cards[1]));
    expect(nested(dialog)).toEqual([]);
  });

  it("names a card with no heading by its first words, whole, and never by what is hidden", async () => {
    Object.assign(window, { innerWidth: 1280 });
    render(<CardStack {...host("days")} label="Hours">{plain()}</CardStack>);
    const dialog = await openDeck("Hours");
    const cards = within(dialog).getAllByRole("group", { name: /^Card \d of 2$/ });
    expect(cards.map((card) => openOf(card)?.getAttribute("aria-label"))).toEqual(["Open every day", "Closed on Mondays"]);
  });

  it("puts the opened card's Choose and its links beside its open control, never inside a button", async () => {
    Object.assign(window, { innerWidth: 1280 });
    const h = host("cars");
    render(<CardStack {...h} label="3 cars" choose action={{ event: { name: "pick" } }}>{faces()}</CardStack>);
    const dialog = await openDeck("3 cars");
    const card = within(dialog).getByRole("group", { name: "Card 2 of 3" });
    fireEvent.click(openOf(card) as HTMLElement);
    expect(openOf(card)).toHaveAttribute("aria-pressed", "true");
    expect(card).toHaveAttribute("data-open");
    const choose = within(card).getByRole("button", { name: "Choose" });
    const link = within(card).getByRole("link", { name: "Open" });
    for (const control of [choose, link]) {
      expect(control.closest('[role="button"]')).toBeNull();
      expect(openOf(card)?.contains(control)).toBe(false);
    }
    expect(nested(dialog)).toEqual([]);
    fireEvent.click(choose);
    expect(h.onAction).toHaveBeenCalledWith({ name: "pick", context: { value: "arden" } });
  });

  it("gives keyboard focus to the open control: on the top card once the fan lands, and back to the deck on Escape", async () => {
    Object.assign(window, { innerWidth: 1280 });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      render(<CardStack {...host("cars")} label="3 cars">{faces()}</CardStack>);
      const deck = screen.getByRole("button", { name: "Open 3 cars, 3 cards" });
      deck.focus();
      fireEvent.click(deck);
      await act(async () => {
        vi.advanceTimersByTime(500);
      });
      const dialog = screen.getByRole("dialog", { name: "3 cars" });
      // The top card of the deck is the last: its open control has the focus, so Enter or Space opens it.
      expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Vela EV" }));
      // Tab stays in the fan, and every card's open control is in its cycle (what Tab reaches: nothing out of order).
      const cycle = [...dialog.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], [tabindex="0"]')].filter((node) => node.tabIndex >= 0 && !node.closest("[inert]"));
      for (const name of ["Kestrel EV", "Arden EV", "Vela EV"]) expect(cycle).toContain(within(dialog).getByRole("button", { name }));
      cycle.at(-1)?.focus();
      fireEvent.keyDown(window, { key: "Tab" });
      expect(document.activeElement).toBe(cycle[0]);
    } finally {
      vi.useRealTimers();
    }
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 4000 });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Open 3 cars, 3 cards" }));
  });

  it("draws the grid's cards the same way", async () => {
    Object.assign(window, { innerWidth: 1280 });
    render(<CardStack {...host("cars")} label="3 cars" choose action={{ event: { name: "pick" } }}>{faces()}</CardStack>);
    const dialog = await openDeck("3 cars");
    fireEvent.click(within(dialog).getByRole("radio", { name: "Grid" }));
    const cards = within(dialog).getAllByRole("group", { name: /^Card \d of 3$/ });
    expect(cards.map((card) => openOf(card)?.getAttribute("aria-label"))).toEqual(["Kestrel EV", "Arden EV", "Vela EV"]);
    fireEvent.click(openOf(cards[0]) as HTMLElement);
    expect(within(cards[0] as HTMLElement).getByRole("button", { name: "Choose" })).toBeInTheDocument();
    expect(nested(dialog)).toEqual([]);
  });

  it("names the phone's card in place by its words and its place, and nests nothing in it", async () => {
    Object.assign(window, { innerWidth: 390 });
    render(<CardStack {...host("cars")} label="3 cars" choose action={{ event: { name: "pick" } }}>{faces()}</CardStack>);
    const dialog = await openDeck("3 cars");
    const inPlace = within(dialog).getByRole("group", { name: "Kestrel EV, Card 1 of 3" });
    expect(inPlace.tabIndex).toBe(0);
    expect(within(inPlace).getByRole("button", { name: "Choose" })).toBeInTheDocument();
    expect(nested(dialog)).toEqual([]);
  });

  for (const width of [390, 1280]) {
    it(`turns a flashcard from its open control and draws its marks beside it, at ${width} px`, async () => {
      Object.assign(window, { innerWidth: width });
      render(
        <CardStack {...host("bees")} label="Honeybees" back={BACKS} action={{ event: { name: "done" } }} onChange={vi.fn()} value={{}}>
          {FRONTS}
        </CardStack>,
      );
      const dialog = await openDeck("Honeybees");
      const card = within(dialog).getByRole("group", { name: "Card 1 of 2" });
      const open = openOf(card) as HTMLElement;
      expect(open).toHaveAttribute("aria-label", "Question A, press to turn over");
      fireEvent.click(open);
      await waitFor(() => expect(open).toHaveAttribute("aria-pressed", "true"));
      const marks = [within(card).getByRole("button", { name: "Not yet" }), within(card).getByRole("button", { name: "Knew it" })];
      for (const mark of marks) expect(open.contains(mark)).toBe(false);
      expect(nested(dialog)).toEqual([]);
    });
  }
});
