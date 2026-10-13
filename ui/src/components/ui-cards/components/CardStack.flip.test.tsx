/**
 * A deck that turns over (DECISIONS 88, the quiz skill's flip-cards): the deck opens straight onto the first card not
 * marked yet; a tap, Enter or Space on the opened card turns it, one face in the page at a time; once turned the person
 * marks it Not yet or Knew it, by button or by ← and →, and the next unmarked card opens; once every card is marked the
 * deck's answer sends the marks, keyed by each card's value through the binding (DECISIONS 93: never before, the
 * confusion of a Done pressed mid-deck; CardStack.flashcards.test.tsx). The marks are counted under the deck and in the
 * fan's bar, kept in the card's draft, and frozen once it is answered, when turning is still allowed.
 */
import fs from "node:fs";
import path from "node:path";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import UiSurface, { type UiPress } from "../UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord, CardSpec } from "../host/cardRecord";
import CardStack from "./CardStack";
import { host } from "./test-host-b";

const FRONTS = ["a", "b", "c"].map((id) => (
  <div key={id} id={id}>
    Front {id.toUpperCase()}
  </div>
));
const BACKS = ["a", "b", "c"].map((id) => (
  <div key={`${id}-back`} id={`${id}-back`}>
    Back {id.toUpperCase()}
  </div>
));
const DONE = { event: { name: "done" } };

function deck(props: Partial<Parameters<typeof CardStack>[0]> = {}) {
  const h = host("deck");
  const onChange = vi.fn();
  const view = render(
    <CardStack {...h} label="Spanish" back={BACKS} action={DONE} onChange={onChange} value={{}} {...props}>
      {FRONTS}
    </CardStack>,
  );
  return { ...view, h, onChange };
}

/** The opened card: the one the fan shows whole. */
const opened = () => document.querySelector<HTMLElement>(".uc-fan-card[data-turn]");
/** A card's open control, which turns the opened one: the card is a group named by its place (lane cards-a11y). */
const openOf = (card: Element | null) => card?.querySelector(":scope > .uc-rcard-open") as HTMLElement;

async function open() {
  fireEvent.click(screen.getByRole("button", { name: "Open Spanish, 3 cards" }));
  return screen.findByRole("dialog", { name: "Spanish" });
}

describe("a deck that turns over", () => {
  it("opens straight onto the first card not marked yet, the rest covered and out of reach", async () => {
    deck({ value: { a: "knew" } });
    const dialog = await open();
    const card = opened() as HTMLElement;
    expect(card).toHaveAttribute("aria-label", "Card 2 of 3");
    expect(openOf(card)).toHaveAttribute("aria-label", "Front B, press to turn over");
    expect(card).toHaveAttribute("data-turn", "front");
    expect(openOf(card)).toHaveAttribute("aria-pressed", "false");
    const covered = [...dialog.querySelectorAll<HTMLElement>(".uc-fan-card")].filter((each) => each !== card);
    expect(covered).toHaveLength(2);
    for (const each of covered) {
      expect(each).toHaveAttribute("inert");
      expect(each).toHaveAttribute("aria-hidden", "true");
      expect(openOf(each)).toHaveAttribute("tabindex", "-1");
    }
    // The marked card says so.
    expect(covered.find((each) => each.getAttribute("aria-label")?.startsWith("Card 1"))).toHaveAttribute("aria-label", "Card 1 of 3, knew it");
  });

  it("opens the first card when none is marked, and every card is marked: a fresh round", async () => {
    deck({ value: { a: "knew", b: "not-yet", c: "knew" } });
    await open();
    expect(opened()).toHaveAttribute("aria-label", "Card 1 of 3, knew it");
    expect(openOf(opened())).toHaveAttribute("aria-label", "Front A, press to turn over");
  });

  it("turns the opened card on a tap, Enter or Space, one face in the page at a time", async () => {
    deck();
    await open();
    const card = opened() as HTMLElement;
    expect(within(card).getByText("Front A")).toBeInTheDocument();
    expect(screen.queryByText("Back A")).toBeNull();
    fireEvent.click(card);
    await waitFor(() => expect(within(card).getByText("Back A")).toBeInTheDocument());
    expect(within(card).queryByText("Front A")).toBeNull();
    expect(card).toHaveAttribute("data-turn", "back");
    expect(openOf(card)).toHaveAttribute("aria-pressed", "true");
    // The side's box is the polite region: the back is said as it turns, and the marks under it are not.
    expect(card.querySelector(".uc-rcard-side")).toHaveAttribute("aria-live", "polite");
    // Enter and Space on the card's open control, a native button, are its click, which comes up to the card.
    expect(openOf(card).tagName).toBe("BUTTON");
    fireEvent.click(openOf(card));
    await waitFor(() => expect(within(card).getByText("Front A")).toBeInTheDocument());
    expect(screen.queryByText("Back A")).toBeNull();
    fireEvent.click(openOf(card));
    await waitFor(() => expect(within(card).getByText("Back A")).toBeInTheDocument());
  });

  it("marks a turned card with the buttons or the arrows, and opens the next unmarked card", async () => {
    const { onChange, rerender, h } = deck({ value: { b: "knew" } });
    await open();
    const first = opened() as HTMLElement;
    // Nothing to mark until the card is turned.
    expect(within(first).queryByRole("button", { name: "Knew it" })).toBeNull();
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(first);
    await within(first).findByRole("button", { name: "Not yet" });
    fireEvent.click(within(first).getByRole("button", { name: "Not yet" }));
    expect(onChange).toHaveBeenLastCalledWith({ b: "knew", a: "not-yet" });
    // The marked card goes back to the fan as the next one not marked (c, past b) opens; the turn is not carried.
    rerender(
      <CardStack {...h} label="Spanish" back={BACKS} action={DONE} onChange={onChange} value={{ b: "knew", a: "not-yet" }}>
        {FRONTS}
      </CardStack>,
    );
    await waitFor(() => expect(opened()).toHaveAttribute("aria-label", "Card 3 of 3"));
    expect(opened()).toHaveAttribute("data-turn", "front");
    fireEvent.click(opened() as HTMLElement);
    await within(opened() as HTMLElement).findByText("Back C");
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(onChange).toHaveBeenLastCalledWith({ b: "knew", a: "not-yet", c: "knew" });
  });

  it("counts the marks in the footer and in the fan's bar, and offers no answer until every card is marked", async () => {
    const { container } = deck({ value: { a: "knew", b: "not-yet" } });
    // The footer says what is marked, as a selector's says what is chosen; the caption under the deck stays its own.
    expect(container.querySelector(".uc-foot-text > span")?.textContent).toBe("Knew 1 · Not yet 1 · 1 to go");
    expect(container.querySelector(".uc-deck-caption")?.textContent).toBe("3 cards");
    expect(container.querySelectorAll(".uc-rcard-dot")).toHaveLength(2);
    expect(container.querySelector('.uc-rcard-dot[data-mark="knew"]')).not.toBeNull();
    expect(within(container.querySelector(".uc-foot") as HTMLElement).queryByRole("button", { name: "Done" })).toBeNull();
    const dialog = await open();
    expect(dialog.querySelector(".uc-overlay-count")?.textContent).toBe("3 / 3 · Knew 1 · Not yet 1");
    expect(within(dialog.querySelector(".uc-overlay-bar") as HTMLElement).queryByRole("button", { name: "Done" })).toBeNull();
  });

  it("holds the answer back until every card is marked", () => {
    const { container } = deck();
    expect(container.querySelector(".uc-deck-caption")?.textContent).toBe("3 cards");
    expect(container.querySelector(".uc-foot-text > span")?.textContent).toBe("3 to go");
    expect(within(container.querySelector(".uc-foot") as HTMLElement).queryByRole("button")).toBeNull();
  });

  it("keeps the marks once the card is answered, and still turns its cards", async () => {
    deck({ value: { a: "knew" }, answered: "done", readOnly: true });
    await open();
    const card = opened() as HTMLElement;
    fireEvent.click(card);
    await within(card).findByText("Back B");
    expect(within(card).queryByRole("button", { name: "Knew it" })).toBeNull();
    expect(within(card).queryByRole("button", { name: "Not yet" })).toBeNull();
  });

  it("closes back to the deck after the last mark, with Done in focus", async () => {
    const onChange = vi.fn();
    // The marks held as the binding holds them: written back at once, in the same batch as the press.
    function Bound() {
      const [value, setValue] = useState<Record<string, string>>({ a: "knew", b: "knew" });
      return (
        <CardStack {...host("deck")} label="Spanish" back={BACKS} action={DONE} onChange={(next) => (onChange(next), setValue(next as Record<string, string>))} value={value}>
          {FRONTS}
        </CardStack>
      );
    }
    const { container } = render(<Bound />);
    await open();
    const card = opened() as HTMLElement;
    fireEvent.click(card);
    await within(card).findByText("Back C");
    fireEvent.click(within(card).getByRole("button", { name: "Knew it" }));
    expect(onChange).toHaveBeenLastCalledWith({ a: "knew", b: "knew", c: "knew" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 4000 });
    expect(document.activeElement).toBe(within(container.querySelector(".uc-foot") as HTMLElement).getByRole("button", { name: "Done" }));
  });
});

const recipe = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../../../runtime/assets/ui-cards/recipes/flip-cards.json"), "utf8")) as {
  title: string;
  components: CardSpec["components"];
  data: Record<string, unknown>;
  finalActions: string[];
};
/** The stored deck's open control: its topic and its count of cards. */
const SPANISH = `Open Spanish food words, ${(recipe.data.cards as unknown[]).length} cards`;

function flashcards(over: Partial<CardRecord> = {}): CardRecord {
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: "ui_quizflipcardsdeck001",
    sessionKey: "agent:main:aa:test",
    projectId: null,
    title: recipe.title,
    spec: { components: recipe.components },
    data: recipe.data,
    finalActions: recipe.finalActions,
    wait: true,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: null,
    notes: null,
    createdAt: "2026-10-11T00:00:00.000Z",
    updatedAt: "2026-10-11T00:00:00.000Z",
    answeredEntryId: null,
    ...over,
  };
}

describe("flip-cards through the real surface", () => {
  it("keeps the marks in the draft across a remount, and answers with each card's mark under the card's own value once every card is marked", async () => {
    sessionStorage.clear();
    const presses: UiPress[] = [];
    const first = render(<UiSurface card={flashcards()} onAction={(press) => presses.push(press)} readOnly={false} live />);
    fireEvent.click(await screen.findByRole("button", { name: SPANISH }));
    await screen.findByRole("dialog", { name: "Spanish food words" });
    const card = opened() as HTMLElement;
    expect(within(card).getByText("la manzana")).toBeInTheDocument();
    fireEvent.click(card);
    await within(card).findByText("the apple");
    fireEvent.click(within(card).getByRole("button", { name: "Knew it" }));
    await waitFor(() => expect(within(opened() as HTMLElement).getByText("el pan")).toBeInTheDocument());
    fireEvent.click(opened() as HTMLElement);
    await within(opened() as HTMLElement).findByText("the bread");
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 4000 });
    expect(first.container.querySelector(".uc-foot-text > span")?.textContent).toBe("Knew 1 · Not yet 1 · 6 to go");
    first.unmount();

    // A remount (the thread drawn again) brings the marks back from the card's draft; the next card is on top.
    const second = render(<UiSurface card={flashcards()} onAction={(press) => presses.push(press)} readOnly={false} live />);
    await screen.findByRole("button", { name: SPANISH });
    expect(second.container.querySelector(".uc-foot-text > span")?.textContent).toBe("Knew 1 · Not yet 1 · 6 to go");
    expect(within(second.container.querySelector(".uc-foot") as HTMLElement).queryByRole("button", { name: /Done|Go again/ })).toBeNull();
    // The rest marked from the fan: it opens on each card not marked yet, and closes on the result.
    fireEvent.click(screen.getByRole("button", { name: SPANISH }));
    await screen.findByRole("dialog", { name: "Spanish food words" });
    for (let left = 6; left > 0; left -= 1) {
      const next = opened() as HTMLElement;
      fireEvent.click(next);
      fireEvent.click(await within(next).findByRole("button", { name: "Knew it" }));
      if (left > 1) await waitFor(() => expect(opened()).toHaveAttribute("data-turn", "front"));
    }
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 4000 });
    expect(second.container.querySelector(".uc-foot-text > span")?.textContent).toBe("Knew 7 of 8");
    fireEvent.click(within(second.container.querySelector(".uc-foot") as HTMLElement).getByRole("button", { name: "Go again on the 1 I missed" }));
    expect(presses).toEqual([
      expect.objectContaining({ name: "done", values: { marks: { manzana: "knew", pan: "not-yet", queso: "knew", leche: "knew", agua: "knew", pescado: "knew", arroz: "knew", naranja: "knew" } } }),
    ]);
  });
});
