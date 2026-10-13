/**
 * Flashcards, one card at a time (DECISIONS 93, planning/ui-cards/lanes/flashcards.md): the operator's live honeybee
 * deck showed faces with no padding, the question in display-size type, slivers of text on the cards behind the top one,
 * and a Done that ended the deck when pressed mid-way. So a flashcard's face carries the card surface's padding and its
 * heading is sized to the card; the deck shows the card to study next on top and the cards under it as a plain edge; the
 * press that answers appears only once every card is marked, with the result and a go-again on the misses; and Start
 * over clears the marks at any point, on an answered deck through the chat's reopen. A deck without backs is unchanged.
 *
 * jsdom lays nothing out and cascades by order only, so the stylesheet's rules are put in a jsdom sheet and read as the
 * values that reach each part (as card-polish.test.tsx does); the gallery's shots measure the result in Chrome
 * (ui/dev-cards/gallery-flashcards.*).
 */
import fs from "node:fs";
import path from "node:path";
import { type ReactNode, useState } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import UiSurface, { type UiPress } from "../UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord, CardSpec } from "../host/cardRecord";
import CardStack from "./CardStack";
import { host } from "./test-host-b";

/** The top-level rules of the card stylesheet, comments stripped, at-rule blocks left out. */
function topRules(file: string): string[] {
  const text = fs.readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const out: string[] = [];
  let index = 0;
  for (;;) {
    const open = text.indexOf("{", index);
    if (open < 0) return out;
    let depth = 1;
    let cursor = open + 1;
    for (; depth > 0; cursor += 1) {
      if (text[cursor] === "{") depth += 1;
      if (text[cursor] === "}") depth -= 1;
    }
    if (!text.slice(index, open).trim().startsWith("@")) out.push(text.slice(index, cursor).trim());
    index = cursor;
  }
}

let sheet: HTMLStyleElement;
beforeAll(() => {
  sheet = document.createElement("style");
  document.head.appendChild(sheet);
  for (const rule of topRules(path.resolve(__dirname, "../styles/components.css"))) {
    try {
      (sheet.sheet as CSSStyleSheet).insertRule(rule, (sheet.sheet as CSSStyleSheet).cssRules.length);
    } catch {
      // A selector jsdom cannot parse (`:has()` and the like) reaches nothing here.
    }
  }
});
afterAll(() => sheet.remove());

const IDS = ["a", "b", "c"];
/** A face as the flip-cards recipe draws one: its question a heading, its hint a caption. */
const FRONTS = IDS.map((id) => (
  <div key={id} id={id} className="uc-column">
    <p className="uc-text" data-variant="h2">
      Question {id.toUpperCase()}: which dance tells the colony the direction and distance of food more than 100 metres away?
    </p>
  </div>
));
const BACKS = IDS.map((id) => (
  <div key={`${id}-back`} id={`${id}-back`} className="uc-column">
    <p className="uc-text" data-variant="h3">
      Answer {id.toUpperCase()}
    </p>
  </div>
));
const DONE = { event: { name: "done" } };
/** The card's root, as the surface draws one: every card rule is scoped under it. */
const wrapper = ({ children }: { children: ReactNode }) => <div className="ui-card">{children}</div>;

function deck(props: Partial<Parameters<typeof CardStack>[0]> = {}) {
  const h = host("deck");
  const onChange = vi.fn();
  const view = render(
    <CardStack {...h} label="Honeybees" back={BACKS} action={DONE} onChange={onChange} value={{}} {...props}>
      {FRONTS}
    </CardStack>,
    { wrapper },
  );
  return { ...view, h, onChange };
}

const opened = () => document.querySelector<HTMLElement>(".uc-fan-card[data-turn]");
/** The opened card's open control, which turns it and takes keyboard focus: the card is a group named by its place (lane cards-a11y). */
const openOf = (card: Element | null) => card?.querySelector(":scope > .uc-rcard-open") as HTMLElement;
const deckCards = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>(".uc-deck .uc-rcard")];
/** The top card of the deck: the last drawn, over the rest. */
const topCard = (container: HTMLElement) => deckCards(container).at(-1) as HTMLElement;
const foot = (container: HTMLElement) => container.querySelector(".uc-foot") as HTMLElement;
const footButtons = (container: HTMLElement) => within(foot(container)).queryAllByRole("button").map((b) => b.textContent);

async function open(container: HTMLElement) {
  fireEvent.click(within(container).getByRole("button", { name: "Open Honeybees, 3 cards" }));
  return screen.findByRole("dialog", { name: "Honeybees" });
}

describe("a flashcard's face (DECISIONS 93, fault 1 and 2)", () => {
  it("carries the card surface's padding, on the deck and on the opened card", async () => {
    const { container } = deck();
    expect(getComputedStyle(topCard(container).querySelector(".uc-rcard-face") as HTMLElement).padding).toBe("18px");
    await open(container);
    expect(getComputedStyle(opened()?.querySelector(".uc-rcard-face") as HTMLElement).padding).toBe("18px");
  });

  it("draws the question as a heading sized to the card, never in the display type", async () => {
    const { container } = deck({
      children: IDS.map((id) => (
        <div key={id} id={id} className="uc-column">
          <p className="uc-text" data-variant="h1">
            Question {id}
          </p>
        </div>
      )),
    });
    const heading = topCard(container).querySelector<HTMLElement>(".uc-text") as HTMLElement;
    expect(getComputedStyle(heading).fontSize).toBe("16px");
    expect(getComputedStyle(heading).fontWeight).toBe("600");
    // h1 is the display line in Newsreader everywhere else; on a flashcard it is the card's own type.
    expect(getComputedStyle(heading).fontFamily).not.toMatch(/uc-display/);
    await open(container);
    expect(getComputedStyle(opened()?.querySelector(".uc-text") as HTMLElement).fontSize).toBe("18px");
  });

  it("leaves a deck without backs as it was: the face's own padding and the reply's heading sizes", () => {
    const { container } = render(
      <CardStack {...host("deck")} label="Honeybees">
        {FRONTS}
      </CardStack>,
      { wrapper },
    );
    const face = topCard(container).querySelector(".uc-rcard-face") as HTMLElement;
    expect(getComputedStyle(face).padding).toBe("8px 8px 12px");
    expect(getComputedStyle(face.querySelector(".uc-text") as HTMLElement).fontSize).toBe("19px");
    expect(deckCards(container).some((card) => card.hasAttribute("data-flip") || card.hasAttribute("data-behind"))).toBe(false);
  });
});

describe("the stack behind the top card (DECISIONS 93, fault 3)", () => {
  it("is a plain edge: nothing of the cards under the top one shows", () => {
    const { container } = deck({ value: { a: "knew" } });
    const under = deckCards(container).slice(0, -1);
    expect(under).toHaveLength(2);
    for (const card of under) {
      expect(card).toHaveAttribute("data-behind");
      // Its words and its mark's dot alike.
      for (const part of card.children) expect(getComputedStyle(part).visibility).toBe("hidden");
    }
    const top = topCard(container);
    expect(top).not.toHaveAttribute("data-behind");
    expect(getComputedStyle(top.querySelector(".uc-rcard-face") as HTMLElement).visibility).not.toBe("hidden");
  });

  it("puts the card to study next on top: the first not marked, the last once every card is marked", () => {
    const cases: Array<[Record<string, string>, string]> = [
      [{}, "Question A"],
      [{ a: "knew" }, "Question B"],
      [{ a: "knew", c: "not-yet" }, "Question B"],
      [{ a: "knew", b: "knew", c: "not-yet" }, "Question C"],
    ];
    for (const [value, top] of cases) {
      const view = deck({ value });
      expect(topCard(view.container)).toHaveTextContent(top);
      view.unmount();
    }
  });

  it("opens the top card: the one the deck shows is the one the fan opens", async () => {
    const { container } = deck({ value: { a: "knew" } });
    await open(container);
    expect(opened()).toHaveAttribute("aria-label", "Card 2 of 3");
    expect(openOf(opened())).toHaveAttribute("aria-label", expect.stringMatching(/, press to turn over$/));
    expect(opened()).toHaveTextContent("Question B");
  });

  it("keeps the covered cards in the fan plain as well, and shows their fronts again once the opened card is put back", async () => {
    const { container } = deck();
    const dialog = await open(container);
    const covered = [...dialog.querySelectorAll<HTMLElement>(".uc-fan-card")].filter((card) => card !== opened());
    expect(covered).toHaveLength(2);
    for (const card of covered) expect(card).toHaveAttribute("data-behind");
    expect(opened()).not.toHaveAttribute("data-behind");
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(dialog.querySelectorAll(".uc-fan-card[data-behind]")).toHaveLength(0));
  });
});

describe("the deck's answer (DECISIONS 93, the confusion)", () => {
  it("offers no answer while cards are left: not under the deck, not in the fan's bar", async () => {
    const { container } = deck({ value: { a: "knew", b: "not-yet" } });
    expect(foot(container).querySelector(".uc-foot-text > span")?.textContent).toBe("Knew 1 · Not yet 1 · 1 to go");
    expect(footButtons(container)).toEqual(["Start over"]);
    const dialog = await open(container);
    const bar = dialog.querySelector(".uc-overlay-bar") as HTMLElement;
    expect(within(bar).queryByRole("button", { name: /Done|Go again|Finish/ })).toBeNull();
  });

  it("shows the result once every card is marked, with the go-again on the misses that answers with the marks", () => {
    const { container, h } = deck({ value: { a: "knew", b: "not-yet", c: "knew" } });
    expect(foot(container).querySelector(".uc-foot-text > span")?.textContent).toBe("Knew 2 of 3");
    expect(footButtons(container)).toEqual(["Start over", "Go again on the 1 I missed"]);
    fireEvent.click(within(foot(container)).getByRole("button", { name: "Go again on the 1 I missed" }));
    expect(h.onAction).toHaveBeenCalledWith(DONE.event);
  });

  it("says Done when nothing was missed", () => {
    const { container } = deck({ value: { a: "knew", b: "knew", c: "knew" } });
    expect(foot(container).querySelector(".uc-foot-text > span")?.textContent).toBe("Knew 3 of 3");
    expect(within(foot(container)).getByRole("button", { name: "Done" })).toBeEnabled();
  });

  it("closes the fan after the last mark onto the result, the go-again in focus", async () => {
    const onChange = vi.fn();
    // The marks held as the binding holds them: written back at once, in the same batch as the press.
    function Bound() {
      const [value, setValue] = useState<Record<string, string>>({ a: "knew", b: "knew" });
      return (
        <CardStack {...host("deck")} label="Honeybees" back={BACKS} action={DONE} onChange={(next) => (onChange(next), setValue(next as Record<string, string>))} value={value}>
          {FRONTS}
        </CardStack>
      );
    }
    const { container } = render(<Bound />, { wrapper });
    await open(container);
    fireEvent.click(opened() as HTMLElement);
    fireEvent.click(await within(opened() as HTMLElement).findByRole("button", { name: "Not yet" }));
    expect(onChange).toHaveBeenLastCalledWith({ a: "knew", b: "knew", c: "not-yet" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 4000 });
    expect(foot(container).querySelector(".uc-foot-text > span")?.textContent).toBe("Knew 2 of 3");
    expect(document.activeElement).toBe(within(foot(container)).getByRole("button", { name: "Go again on the 1 I missed" }));
  });

  // Live check 2026-10-12, fault 6: in every keys trace, Enter on Knew it or Not yet left document.activeElement on
  // body; the next Tab landed on the next card, so focus had never been moved there.
  it("moves keyboard focus to the next card after each mark, by the buttons and by the arrows", async () => {
    function Bound() {
      const [value, setValue] = useState<Record<string, string>>({});
      return (
        <CardStack {...host("deck")} label="Honeybees" back={BACKS} action={DONE} onChange={(next) => setValue(next as Record<string, string>)} value={value}>
          {FRONTS}
        </CardStack>
      );
    }
    const { container } = render(<Bound />, { wrapper });
    await open(container);
    // Card 1: turned by its open control (Enter on a native button is its click), marked by its button.
    fireEvent.click(openOf(opened()));
    const knew = await within(opened() as HTMLElement).findByRole("button", { name: "Knew it" });
    knew.focus();
    fireEvent.click(knew);
    await waitFor(() => expect(opened()).toHaveAttribute("aria-label", "Card 2 of 3"));
    await waitFor(() => expect(document.activeElement).toBe(openOf(opened())));
    // Card 2: turned, marked from the keyboard with the arrow; focus follows to card 3.
    fireEvent.click(openOf(opened()));
    await within(opened() as HTMLElement).findByRole("button", { name: "Not yet" });
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    await waitFor(() => expect(opened()).toHaveAttribute("aria-label", "Card 3 of 3"));
    await waitFor(() => expect(document.activeElement).toBe(openOf(opened())));
    expect(document.activeElement).not.toBe(document.body);
  });

  // Live check 2026-10-12, fault 11: at 390 the fan's bar read only "Spanish vo…  4 / 12  Start over  Fan Grid ×": the
  // counts were hidden on a phone and left to the footer, which sits behind the fan while it is open.
  it("keeps the counts in the fan's bar on a phone: a short tally of the marks beside the place, the words for a screen reader", async () => {
    const { container } = deck({ value: { a: "knew", b: "not-yet" } });
    const dialog = await open(container);
    const count = dialog.querySelector(".uc-overlay-count") as HTMLElement;
    expect(count.querySelector(".uc-overlay-counts")?.textContent).toBe(" · Knew 1 · Not yet 1");
    const tally = dialog.querySelector(".uc-overlay-bar .uc-overlay-tally") as HTMLElement;
    expect(tally).toHaveAttribute("aria-hidden", "true");
    expect([...tally.querySelectorAll("[data-mark]")].map((mark) => `${mark.getAttribute("data-mark")} ${mark.textContent}`)).toEqual(["knew 1", "not-yet 1"]);
    // The phone's rule: the words leave the eye but stay for a screen reader, and the tally shows in their place.
    const css = fs.readFileSync(path.resolve(__dirname, "../styles/components.css"), "utf8");
    const phone = /@media \(max-width: 520px\) \{([\s\S]*?)\n\}/.exec(css.slice(css.indexOf(".ui-card .uc-overlay-count {")))?.[1] ?? "";
    expect(phone).not.toMatch(/\.uc-overlay-counts\s*\{[^}]*display:\s*none/);
    expect(phone).toMatch(/\.uc-overlay-counts\s*\{[^}]*clip-path/);
    expect(phone).toMatch(/\.uc-overlay-tally\s*\{[^}]*display:\s*inline-flex/);
    expect(css).toMatch(/\.ui-card \.uc-overlay-tally \{[^}]*display:\s*none/);
  });

  it("keeps an answered deck's result and its Done, the marks frozen", () => {
    const { container } = deck({ value: { a: "knew", b: "not-yet", c: "knew" }, answered: "done", readOnly: true });
    expect(foot(container).querySelector(".uc-foot-text > span")?.textContent).toBe("Knew 2 of 3");
    expect(within(foot(container)).getByRole("button", { name: "Done" })).toBeDisabled();
    // No reopen lent by the host (another chat's card): nothing to start over with.
    expect(within(foot(container)).queryByRole("button", { name: "Start over" })).toBeNull();
  });
});

describe("Start over (DECISIONS 93, the operator's addition)", () => {
  it("is not offered before a card is marked", () => {
    const { container } = deck();
    expect(foot(container).querySelector(".uc-foot-text > span")?.textContent).toBe("3 to go");
    expect(footButtons(container)).toEqual([]);
  });

  it("clears every mark mid-deck from under the deck, the first card back on top", () => {
    const { container, onChange } = deck({ value: { a: "knew", b: "not-yet" } });
    fireEvent.click(within(foot(container)).getByRole("button", { name: "Start over" }));
    expect(onChange).toHaveBeenLastCalledWith({});
  });

  it("clears every mark from the fan's bar and opens the first card, front up", async () => {
    const { container, onChange, rerender, h } = deck({ value: { a: "knew" } });
    const dialog = await open(container);
    fireEvent.click(opened() as HTMLElement);
    await within(opened() as HTMLElement).findByRole("button", { name: "Knew it" });
    expect(opened()).toHaveAttribute("data-turn", "back");
    fireEvent.click(within(dialog.querySelector(".uc-overlay-bar") as HTMLElement).getByRole("button", { name: "Start over" }));
    expect(onChange).toHaveBeenLastCalledWith({});
    rerender(
      <CardStack {...h} label="Honeybees" back={BACKS} action={DONE} onChange={onChange} value={{}}>
        {FRONTS}
      </CardStack>,
    );
    await waitFor(() => expect(opened()).toHaveAttribute("aria-label", "Card 1 of 3"));
    expect(opened()).toHaveAttribute("data-turn", "front");
    expect(within(dialog.querySelector(".uc-overlay-bar") as HTMLElement).queryByRole("button", { name: "Start over" })).toBeNull();
  });

  it("is offered at the end beside the result and the go-again", () => {
    const { container, onChange } = deck({ value: { a: "not-yet", b: "not-yet", c: "knew" } });
    expect(footButtons(container)).toEqual(["Start over", "Go again on the 2 I missed"]);
    fireEvent.click(within(foot(container)).getByRole("button", { name: "Start over" }));
    expect(onChange).toHaveBeenLastCalledWith({});
  });

  it("after the answer, reopens through the host's reopen with its marks cleared, and writes nothing itself", () => {
    const reopen = vi.fn();
    const marks = { a: "knew", b: "not-yet", c: "knew" };
    const { container, onChange, rerender, h } = deck({ value: marks, answered: "done", readOnly: true, reopen });
    fireEvent.click(within(foot(container)).getByRole("button", { name: "Start over" }));
    // The value its field opens with: the reopen writes it into the stored card (live check 2026-10-12, fault 1).
    expect(reopen).toHaveBeenCalledTimes(1);
    expect(reopen).toHaveBeenCalledWith({});
    expect(onChange).not.toHaveBeenCalled();
    // The reopen landed with the marks cleared in the record: the deck shows the new round and writes nothing.
    rerender(
      <CardStack {...h} label="Honeybees" back={BACKS} action={DONE} onChange={onChange} value={{}}>
        {FRONTS}
      </CardStack>,
    );
    expect(foot(container).querySelector(".uc-foot-text > span")?.textContent).toBe("3 to go");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("leaves the marks alone when the deck is reopened by the answered tag's round x, not by Start over", () => {
    const marks = { a: "knew", b: "not-yet", c: "knew" };
    const { onChange, rerender, h } = deck({ value: marks, answered: "done", readOnly: true, reopen: vi.fn() });
    rerender(
      <CardStack {...h} label="Honeybees" back={BACKS} action={DONE} onChange={onChange} value={marks}>
        {FRONTS}
      </CardStack>,
    );
    expect(onChange).not.toHaveBeenCalled();
  });
});

const recipe = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../../../runtime/assets/ui-cards/recipes/flip-cards.json"), "utf8")) as {
  title: string;
  components: CardSpec["components"];
  data: { cards: Array<{ value: string }> } & Record<string, unknown>;
  finalActions: string[];
};
const VALUES = recipe.data.cards.map((card) => card.value);

function flashcards(over: Partial<CardRecord> = {}): CardRecord {
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: "ui_flashcardsdeck00001",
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
  it("answers the go-again with every card's mark under its own value", async () => {
    sessionStorage.clear();
    const presses: UiPress[] = [];
    const marks = Object.fromEntries(VALUES.map((value, i) => [value, i === 1 ? "not-yet" : "knew"]));
    const { container } = render(<UiSurface card={flashcards({ data: { ...recipe.data, marks } })} onAction={(press) => presses.push(press)} readOnly={false} live />);
    const button = await within(container).findByRole("button", { name: "Go again on the 1 I missed" });
    expect(container.querySelector(".uc-foot-text > span")?.textContent).toBe(`Knew ${VALUES.length - 1} of ${VALUES.length}`);
    fireEvent.click(button);
    expect(presses).toEqual([expect.objectContaining({ name: "done", values: { marks } })]);
  });

  it("draws a deck stored before this change, answered with Done after three marks, as it was answered", async () => {
    const marks = { manzana: "knew", pan: "not-yet", queso: "knew" };
    const { container } = render(<UiSurface card={flashcards({ state: "answered", data: { ...recipe.data, marks } })} onAction={() => {}} answered="done" live />);
    await within(container).findByRole("button", { name: `Open Spanish food words, ${VALUES.length} cards` });
    expect(container.querySelector(".uc-foot-text > span")?.textContent).toBe(`Knew 2 · Not yet 1 · ${VALUES.length - 3} to go`);
    expect(within(foot(container)).getByRole("button", { name: "Done" })).toBeDisabled();
    // The fronts are the recipe's, the first not marked on top; the backs and marks frozen as the answer left them.
    expect(topCard(container)).toHaveTextContent("la leche");
  });

  it("starts over after the answer through the surface's reopen, and the marks are gone once it is open", async () => {
    sessionStorage.clear();
    const marks = Object.fromEntries(VALUES.map((value) => [value, "knew"]));
    const reopen = vi.fn();
    const answered = flashcards({ state: "answered", data: { ...recipe.data, marks } });
    const { container, rerender } = render(<UiSurface card={answered} onAction={() => {}} answered="done" reopen={reopen} live />);
    fireEvent.click(await within(container).findByRole("button", { name: "Start over" }));
    // Keyed as the deck's value is bound, as a press's values are.
    expect(reopen).toHaveBeenCalledTimes(1);
    expect(reopen).toHaveBeenCalledWith({ marks: {} });
    // The runtime's reopen: open, the next round and revision, the marks cleared in the data model by the reopen.
    await act(async () => {
      rerender(<UiSurface card={{ ...answered, state: "open", round: 2, revision: 2, data: { ...recipe.data, marks: {} } }} onAction={() => {}} readOnly={false} live />);
    });
    await waitFor(() => expect(container.querySelector(".uc-foot-text > span")?.textContent).toBe(`${VALUES.length} to go`));
    expect(topCard(container)).toHaveTextContent("la manzana");
    expect(container.querySelectorAll(".uc-rcard-dot")).toHaveLength(0);
  });
});
