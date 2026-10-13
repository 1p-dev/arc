/**
 * The accessibility audit of 2026-10-13 (dev-skills/accessibility, lane cards-a11y), item 1: a link or a button sat
 * inside an option's `role="radio"` or `role="checkbox"`, whose children a screen reader flattens, so the link was
 * neither heard nor reached as itself. Now the option's own control is a sibling of every link and button in the row:
 * named by the row's words, one tab stop with roving focus as before, while the row keeps the pointer's press and each
 * link or button keeps its own (DECISIONS 90's clickable rows).
 */
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import ChoiceCards from "./ChoiceCards";
import { host } from "./test-host-b";

/** What a screen reader hears as one thing: an element whose children are presentational must hold nothing interactive. */
const FLATTENS = '[role="radio"], [role="checkbox"], [role="button"], [role="option"]';
const INTERACTIVE = 'a[href], button, input, select, textarea, [role="link"], [role="button"], [role="radio"], [role="checkbox"]';
const nested = (root: ParentNode) => [...root.querySelectorAll(FLATTENS)].filter((el) => el.querySelector(INTERACTIVE) !== null);

const PLACES = [
  { value: "ember", title: "Ember & Rye", image: "https://images.example.com/ember.jpg", alt: "The dining room" },
  { value: "saffron", title: "Little Saffron" },
];
/** Each row drawn by the row template: the place's words, its own link and a button of its own (a Fare rules toggle). */
const slots = PLACES.map((place) => (
  <div key={place.value} className="slot">
    <b>{place.title}</b> <span>Modern British</span>
    <a href={`https://example.com/${place.value}`}>Official site</a>
    <button type="button" onClick={(event) => event.stopPropagation()}>
      Fare rules
    </button>
  </div>
));
const details = PLACES.map((place) => (
  <div key={place.value}>
    <span>{place.title} hours</span>
    <a href={`https://example.com/${place.value}/menu`}>Menu</a>
  </div>
));
const action = { event: { name: "choose" } };

describe("a choice's own control beside its links and buttons (audit item 1)", () => {
  it("nests no link or button in a radio: each sits beside the option's radio, reached on its own", () => {
    const { container } = render(
      <ChoiceCards {...host("places")} label="Restaurant" options={PLACES} columns={1} action={action} value="ember" detail={details}>
        {slots}
      </ChoiceCards>,
    );
    const radios = screen.getAllByRole("radio");
    expect(radios).toHaveLength(2);
    expect(nested(container)).toEqual([]);
    // The links and buttons are in the tree as themselves, each a tab stop of its own, never inside the radio.
    const site = within(container).getAllByRole("link", { name: "Official site" })[0] as HTMLElement;
    const menu = within(container).getByRole("link", { name: "Menu" });
    const rules = within(container).getAllByRole("button", { name: "Fare rules" })[0] as HTMLElement;
    for (const control of [site, menu, rules]) {
      expect(control.closest('[role="radio"]')).toBeNull();
      expect(control.tabIndex).toBe(0);
      // The option they belong to: the radio is their sibling there.
      expect(control.closest(".uc-choice")?.querySelector(':scope > [role="radio"]')).toBe(radios[0]);
    }
  });

  it("names each radio by its row's words, keeps one tab stop and the arrows, and picks with Enter", () => {
    render(
      <ChoiceCards {...host("places")} label="Restaurant" options={PLACES} columns={1} action={action}>
        {slots}
      </ChoiceCards>,
    );
    const [ember, saffron] = screen.getAllByRole("radio") as HTMLElement[];
    expect(ember).toHaveAccessibleName(/^Ember & Rye\s+Modern British\s+Official site\s+Fare rules$/);
    expect(saffron).toHaveAccessibleName(/^Little Saffron/);
    expect(screen.getByRole("radiogroup", { name: "Restaurant" })).toContainElement(ember);
    expect([ember.tabIndex, saffron.tabIndex]).toEqual([0, -1]);
    ember.focus();
    fireEvent.keyDown(ember, { key: "ArrowDown" });
    expect(document.activeElement).toBe(saffron);
    fireEvent.keyDown(saffron, { key: "Enter" });
    expect(saffron).toHaveAttribute("aria-checked", "true");
    expect(screen.getByText("Selected: Little Saffron")).toBeInTheDocument();
  });

  it("keeps the row's press: a press on its words picks it and gives its radio the focus, a link or a button in it is its own", () => {
    const { container } = render(
      <ChoiceCards {...host("places")} label="Restaurant" options={PLACES} columns={1} action={action}>
        {slots}
      </ChoiceCards>,
    );
    const [ember, saffron] = screen.getAllByRole("radio") as HTMLElement[];
    const row = saffron.closest(".uc-choice") as HTMLElement;
    fireEvent.click(within(row).getByText("Modern British"));
    expect(saffron).toHaveAttribute("aria-checked", "true");
    expect(row).toHaveAttribute("data-checked", "true");
    expect(document.activeElement).toBe(saffron);
    // A press on the first row's link or its button picks nothing.
    const first = ember.closest(".uc-choice") as HTMLElement;
    fireEvent.click(within(first).getByRole("link", { name: "Official site" }));
    fireEvent.click(within(first).getByRole("button", { name: "Fare rules" }));
    expect(ember).toHaveAttribute("aria-checked", "false");
    expect(container.querySelector('.uc-choice[data-checked="true"]')).toBe(row);
  });

  it("draws the picture's opener and an option's own fields beside the radio too", () => {
    const { container } = render(<ChoiceCards {...host("places")} label="Restaurant" options={PLACES} columns={1} action={action} />);
    expect(nested(container)).toEqual([]);
    // Named by the row's words in the order they are drawn, the thumbnail's own words first, as before.
    const ember = screen.getAllByRole("radio")[0] as HTMLElement;
    expect(ember).toHaveAccessibleName("The dining room Ember & Rye");
    // The picture's opener is a button of the row, a pointer's convenience (Image.tsx): beside the radio, not in it.
    const opener = container.querySelector("button.uc-img-open") as HTMLElement;
    expect(opener).not.toBeNull();
    expect(opener.closest('[role="radio"]')).toBeNull();
  });

  it("does the same for several picks: a checkbox per option, beside what the option holds", () => {
    const { container } = render(
      <ChoiceCards {...host("places")} label="Restaurants" variant="multipleSelection" options={PLACES} columns={1} action={action}>
        {slots}
      </ChoiceCards>,
    );
    const boxes = screen.getAllByRole("checkbox");
    expect(boxes).toHaveLength(2);
    expect(nested(container)).toEqual([]);
    expect(boxes[1]).toHaveAccessibleName(/^Little Saffron/);
    fireEvent.click(within(boxes[1]?.closest(".uc-choice") as HTMLElement).getByText("Little Saffron"));
    expect(boxes[1]).toHaveAttribute("aria-checked", "true");
  });

  it("leaves an answered choice out of the tab order and says so on each radio", () => {
    render(
      <ChoiceCards {...host("places", { answered: "choose" })} label="Restaurant" options={PLACES} columns={1} action={action} value="ember">
        {slots}
      </ChoiceCards>,
    );
    for (const radio of screen.getAllByRole("radio")) {
      expect(radio).toHaveAttribute("aria-disabled", "true");
      expect(radio.tabIndex).toBe(-1);
      expect(radio.closest(".uc-choice")).toHaveAttribute("data-disabled", "true");
    }
  });
});
