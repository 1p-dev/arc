import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import ChoiceCards from "./ChoiceCards";
import { host } from "./test-host-b";

const PLANS = [
  { value: "starter", title: "Starter", price: "£5", description: "1 website." },
  { value: "pro", title: "Pro", price: "£15", description: "Up to 10 websites.", badge: "Recommended", tone: "info" as const },
  { value: "business", title: "Business", price: "£40", description: "Unlimited websites." },
];

const action = { event: { name: "choose", context: { card: "plans" } } };

/** An option round its own control: the radio or the checkbox is the option's first child, beside its words (lane cards-a11y). */
const optionOf = (control: HTMLElement) => control.closest(".uc-choice") as HTMLElement;

describe("ChoiceCards", () => {
  it("is one tab stop with roving focus; Space picks and the footer names the selection", () => {
    const h = host("plans");
    render(<ChoiceCards {...h} label="Hosting plan" options={PLANS} action={action} chooseLabel="Choose plan" />);
    const radios = screen.getAllByRole("radio");
    expect(radios).toHaveLength(3);
    expect(radios.map((r) => r.tabIndex)).toEqual([0, -1, -1]);
    expect(screen.getByText("Choose one")).toBeInTheDocument();
    const button = screen.getByRole("button", { name: "Choose plan" });
    expect(button).toBeDisabled();

    radios[0].focus();
    fireEvent.keyDown(radios[0], { key: "ArrowRight" });
    expect(document.activeElement).toBe(radios[1]);
    expect(screen.getAllByRole("radio").map((r) => r.tabIndex)).toEqual([-1, 0, -1]);

    fireEvent.keyDown(radios[1], { key: " " });
    expect(radios[1]).toHaveAttribute("aria-checked", "true");
    expect(screen.getByText("Selected: Pro")).toBeInTheDocument();
    expect(button).toBeEnabled();

    fireEvent.click(button);
    expect(h.onAction).toHaveBeenCalledWith({ name: "choose", context: { card: "plans", value: "pro" } });
  });

  it("Home and End jump, Enter picks, and a click picks too", () => {
    const h = host("plans");
    render(<ChoiceCards {...h} label="Hosting plan" options={PLANS} />);
    const radios = screen.getAllByRole("radio");
    radios[0].focus();
    fireEvent.keyDown(radios[0], { key: "End" });
    expect(document.activeElement).toBe(radios[2]);
    fireEvent.keyDown(radios[2], { key: "Home" });
    expect(document.activeElement).toBe(radios[0]);
    fireEvent.keyDown(radios[0], { key: "Enter" });
    expect(radios[0]).toHaveAttribute("aria-checked", "true");
    fireEvent.click(radios[2]);
    expect(radios[2]).toHaveAttribute("aria-checked", "true");
    expect(radios[0]).toHaveAttribute("aria-checked", "false");
  });

  it("multipleSelection honours min and max and words the footer accordingly", () => {
    const h = host("toppings");
    render(<ChoiceCards {...h} label="Toppings" variant="multipleSelection" min={2} max={3} action={action} options={[...PLANS, { value: "extra", title: "Extra" }]} />);
    const boxes = screen.getAllByRole("checkbox");
    expect(screen.getByText("Choose at least 2")).toBeInTheDocument();
    const button = screen.getByRole("button", { name: "Continue" });
    fireEvent.click(boxes[0]);
    expect(screen.getByText("Selected: Starter · 1 more needed")).toBeInTheDocument();
    expect(button).toBeDisabled();
    fireEvent.click(boxes[1]);
    expect(screen.getByText("Selected: Starter, Pro")).toBeInTheDocument();
    expect(button).toBeEnabled();
    fireEvent.click(boxes[2]);
    fireEvent.click(boxes[3]);
    expect(boxes[3]).toHaveAttribute("aria-checked", "false");
    expect(screen.getByText("Selected: Starter, Pro, Business")).toBeInTheDocument();
    fireEvent.click(boxes[1]);
    expect(boxes[1]).toHaveAttribute("aria-checked", "false");
    fireEvent.click(button);
    expect(h.onAction).toHaveBeenCalledWith({ name: "choose", context: { card: "plans", value: ["starter", "business"] } });
  });

  it("answered leaves the tab order, keeps the selection and turns its action into Done; the tag is the frame's", () => {
    const h = host("plans", { answered: "choose" });
    render(<ChoiceCards {...h} label="Hosting plan" options={PLANS} value="pro" action={action} />);
    const radios = screen.getAllByRole("radio");
    expect(radios.map((r) => r.tabIndex)).toEqual([-1, -1, -1]);
    expect(radios.every((r) => r.getAttribute("aria-disabled") === "true")).toBe(true);
    expect(radios[1]).toHaveAttribute("aria-checked", "true");
    fireEvent.click(radios[0]);
    expect(radios[0]).toHaveAttribute("aria-checked", "false");
    expect(screen.getByRole("button", { name: "Done" })).toBeDisabled();
    expect(screen.getByText("Selected: Pro")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Change answer" })).toBeNull();
    expect(h.onAction).not.toHaveBeenCalled();
  });

  it("readOnly locks the group without the answered tag", () => {
    const h = host("plans", { readOnly: true });
    render(<ChoiceCards {...h} label="Hosting plan" options={PLANS} action={action} />);
    const radios = screen.getAllByRole("radio");
    fireEvent.click(radios[0]);
    expect(radios[0]).toHaveAttribute("aria-checked", "false");
    expect(screen.queryByRole("button", { name: "Change answer" })).toBeNull();
  });

  it("draws every option it is given: the cap is the canon's, held at the gate, and the view cuts nothing (steering round 32)", () => {
    const many = Array.from({ length: 15 }, (_, i) => ({ value: `o${i}`, title: `Option ${i}` }));
    render(<ChoiceCards {...host("many")} label="Many" options={many} />);
    expect(screen.getAllByRole("radio")).toHaveLength(15);
    expect(screen.getByRole("radio", { name: /Option 14/ })).toBeTruthy();
  });

  it("draws one column as rows: the thumbnail, the title with its badge, the meta and description, the price at the end", () => {
    const h = host("stays");
    const stays = [
      { value: "lindenhof", title: "The Lindenhof", image: "https://images.example.com/l.jpg", alt: "A bright room", price: "£612", meta: "Altstadt · 4.6 ★", badge: "Free cancellation", tone: "success" as const },
      { value: "isarblick", title: "Hotel Isarblick", price: "£489", description: "By the river." },
    ];
    render(<ChoiceCards {...h} label="Stay" options={stays} columns={1} action={action} chooseLabel="Book" />);
    const rows = screen.getAllByRole("radio").map(optionOf);
    expect(rows.map((r) => r.getAttribute("data-layout"))).toEqual(["row", "row"]);
    // A row with a picture draws it as a thumbnail; a row with none draws no box, its text first (DECISIONS 73).
    expect(rows[0].querySelector(":scope > figure.uc-figure")).toHaveAttribute("data-variant", "smallFeature");
    expect(screen.getByRole("img", { name: "A bright room" })).toBeInTheDocument();
    expect(rows[1].querySelector(".uc-figure, .uc-img-box")).toBeNull();
    expect(rows[1].firstElementChild).toHaveClass("uc-choice-control");
    expect(rows[1].children[1]).toHaveClass("uc-choice-main");
    // The badge sits on the title's line, not in a corner; the price is the row's last part.
    const head = rows[0].querySelector(".uc-choice-head") as HTMLElement;
    expect(head.textContent).toBe("The LindenhofFree cancellation");
    expect(rows[0].querySelector(".uc-choice-corner")).toBeNull();
    expect(rows[0].lastElementChild).toHaveClass("uc-choice-price");
    expect(rows[1].querySelector(".uc-choice-desc")?.textContent).toBe("By the river.");
    // Still a selector: the ring, the footer and the action.
    fireEvent.click(rows[1]);
    expect(screen.getByText("Selected: Hotel Isarblick")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Book" }));
    expect(h.onAction).toHaveBeenCalledWith({ name: "choose", context: { card: "plans", value: "isarblick" } });
  });

  it("keeps the card layout for two or more columns and for the container's own", () => {
    const { container } = render(<ChoiceCards {...host("plans")} options={PLANS} columns={2} />);
    expect(container.querySelector('[data-layout="row"]')).toBeNull();
  });

  it("opens a card with its meta as the overline over the title and its badge at the end of that line, as the demo's question (recipes batch 1, item 6)", () => {
    const plans = [
      { value: "starter", title: "Starter", meta: "For one site", price: "£5 a month", description: "1 website." },
      { value: "pro", title: "Pro", meta: "Most picked", price: "£15 a month", badge: "Recommended", tone: "info" as const },
      { value: "business", title: "Business", price: "£40" },
    ];
    const { container } = render(<ChoiceCards {...host("plans")} options={plans} columns={3} />);
    const cards = [...container.querySelectorAll(".uc-choice")];
    const top = cards[1]?.querySelector(".uc-choice-top") as HTMLElement;
    expect(cards[1]?.children[1]).toBe(top);
    expect(top.firstElementChild).toHaveClass("uc-text");
    expect(top.firstElementChild).toHaveAttribute("data-variant", "overline");
    expect(top.firstElementChild?.textContent).toBe("Most picked");
    expect(top.lastElementChild).toHaveClass("uc-badge");
    expect(top.nextElementSibling).toHaveClass("uc-choice-title");
    expect(container.querySelector(".uc-choice-meta")).toBeNull();
    // A card with neither draws no empty top line.
    expect(cards[2]?.querySelector(".uc-choice-top")).toBeNull();
    // The price's figure at the price's size, what follows it small; a figure alone is drawn whole.
    const price = cards[0]?.querySelector(".uc-choice-price") as HTMLElement;
    expect(price.firstChild?.textContent).toBe("£5");
    expect(price.querySelector("small")?.textContent).toBe(" a month");
    expect(cards[2]?.querySelector(".uc-choice-price small")).toBeNull();
    expect(cards[2]?.querySelector(".uc-choice-price")?.textContent).toBe("£40");
  });

  it("draws a picture card as the demo's stay: name, meta line, price, words, and its badge on a line at the foot (recipes batch 2, D)", () => {
    const stays = [
      { value: "lindenhof", title: "The Lindenhof", image: "https://images.example.com/l.jpg", alt: "A room", meta: "Altstadt · 0.3 mi from Marienplatz", price: "£612 total · £204 a night", badge: "Free cancellation", tone: "success" as const },
      { value: "isarblick", title: "Hotel Isarblick", meta: "Au-Haidhausen · riverside", price: "£489 total · £163 a night" },
    ];
    const { container } = render(<ChoiceCards {...host("stays")} options={stays} columns={2} action={action} chooseLabel="Book" prompt="Select a stay to book" />);
    const card = container.querySelector(".uc-choice") as HTMLElement;
    const parts = [...card.children].map((el) => el.className.split(" ")[0]);
    expect(parts).toEqual(["uc-choice-control", "uc-choice-pic", "uc-choice-title", "uc-choice-meta", "uc-choice-price", "uc-choice-meta"]);
    expect(card.querySelector(".uc-choice-top")).toBeNull();
    expect(card.lastElementChild?.querySelector(".uc-badge")?.textContent).toBe("Free cancellation");
    expect(card.querySelector(".uc-choice-price")?.firstChild?.textContent).toBe("£612");
    expect(card.querySelector(".uc-choice-price small")?.textContent).toBe(" total · £204 a night");
    // The footer says the card's own words until a pick, then the pick
    expect(screen.getByText("Select a stay to book")).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("radio")[0]);
    expect(screen.getByText("Selected: The Lindenhof")).toBeInTheDocument();
  });

  it("splits a price only after an opening figure: a slash rest splits, a price that opens with words is whole", () => {
    const options = [
      { value: "a", title: "A", price: "£15/month" },
      { value: "b", title: "B", price: "From £120" },
      { value: "c", title: "C", price: "€1,299" },
    ];
    const { container } = render(<ChoiceCards {...host("prices")} options={options} columns={3} />);
    const prices = [...container.querySelectorAll(".uc-choice-price")];
    expect(prices[0]?.querySelector("small")?.textContent).toBe("/month");
    expect(prices[1]?.querySelector("small")).toBeNull();
    expect(prices[2]?.querySelector("small")).toBeNull();
  });

  it("ends its footer's action with the demo's trailing arrow (recipes batch 1, item 5)", () => {
    render(<ChoiceCards {...host("plans")} options={PLANS} columns={3} action={action} chooseLabel="Book a table" />);
    const button = screen.getByRole("button", { name: /Book a table/ });
    expect(button.querySelector(".uc-btn-end svg, .uc-btn-end")).not.toBeNull();
  });

  it("draws each option's slot of a row template child in place of its own fields, keeping the pick, the ring and the footer", () => {
    const h = host("flights");
    const flights = [
      { value: "f1", title: "07:15 LHR → MUC · £142" },
      { value: "f2", title: "09:40 LGW → MUC · £98" },
    ];
    render(
      <ChoiceCards {...h} options={flights} columns={1} action={{ event: { name: "choose" } }} chooseLabel="Book">
        <div className="slot">
          <b>07:15</b> to <b>10:05</b>
          <button type="button" onClick={(event) => event.stopPropagation()}>
            Fare rules
          </button>
        </div>
        <div className="slot">
          <b>09:40</b> to <b>14:55</b>
          <button type="button" onClick={(event) => event.stopPropagation()}>
            Fare rules
          </button>
        </div>
      </ChoiceCards>,
    );
    const rows = screen.getAllByRole("radio");
    expect(rows.map((row) => optionOf(row).querySelector(".uc-choice-slot .slot")?.textContent)).toEqual(["07:15 to 10:05Fare rules", "09:40 to 14:55Fare rules"]);
    // The option's own fields give way to the slot.
    expect(optionOf(rows[0]).querySelector(".uc-choice-title")).toBeNull();
    // A click or a key on a control inside the slot is that control's: no pick.
    const toggle = screen.getAllByRole("button", { name: "Fare rules" })[1] as HTMLElement;
    fireEvent.click(toggle);
    fireEvent.keyDown(toggle, { key: "Enter" });
    fireEvent.keyDown(toggle, { key: " " });
    expect(rows.map((row) => row.getAttribute("aria-checked"))).toEqual(["false", "false"]);
    // The option itself still picks, by click and by key, and the footer names it in the option's words.
    fireEvent.keyDown(rows[1] as HTMLElement, { key: "Enter" });
    expect(rows[1]).toHaveAttribute("aria-checked", "true");
    expect(screen.getByText("Selected: 09:40 LGW → MUC · £98")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Book" }));
    expect(h.onAction).toHaveBeenCalledWith({ name: "choose", context: { value: "f2" } });
  });

  describe("autoSubmit: a one-tap question (DECISIONS 67)", () => {
    it("answers on the tap with the action and the pick, and draws no footer", () => {
      const h = host("plans");
      const onChange = vi.fn();
      render(<ChoiceCards {...h} label="Hosting plan" options={PLANS} action={action} autoSubmit onChange={onChange} />);
      expect(screen.queryByRole("button")).toBeNull();
      expect(screen.queryByText("Choose one")).toBeNull();
      expect(document.querySelector(".uc-foot")).toBeNull();
      fireEvent.click(screen.getAllByRole("radio")[1]);
      // The value is written first, so the press reads it from the data model, then the same event the footer sends.
      expect(onChange).toHaveBeenCalledWith("pro");
      expect(h.onAction).toHaveBeenCalledTimes(1);
      expect(h.onAction).toHaveBeenCalledWith({ name: "choose", context: { card: "plans", value: "pro" } });
      expect(onChange.mock.invocationCallOrder[0]).toBeLessThan(h.onAction.mock.invocationCallOrder[0]);
    });

    it("answers on Enter or Space, never on an arrow: arrows move the focus only", () => {
      const h = host("plans");
      render(<ChoiceCards {...h} label="Hosting plan" options={PLANS} action={action} autoSubmit />);
      const radios = screen.getAllByRole("radio");
      radios[0].focus();
      fireEvent.keyDown(radios[0], { key: "ArrowRight" });
      fireEvent.keyDown(radios[1], { key: "End" });
      expect(h.onAction).not.toHaveBeenCalled();
      fireEvent.keyDown(radios[2], { key: "Enter" });
      expect(h.onAction).toHaveBeenLastCalledWith({ name: "choose", context: { card: "plans", value: "business" } });
    });

    it("takes no second pick while its answer is on its way, with no spinner, and none once answered", () => {
      const h = host("plans", { sending: "choose" });
      const { rerender } = render(<ChoiceCards {...h} label="Hosting plan" options={PLANS} value="pro" action={action} autoSubmit />);
      const radios = screen.getAllByRole("radio");
      expect(radios.every((radio) => radio.getAttribute("aria-disabled") === "true")).toBe(true);
      expect(radios[1]).toHaveAttribute("aria-checked", "true");
      fireEvent.click(radios[0]);
      expect(h.onAction).not.toHaveBeenCalled();
      expect(document.querySelector(".uc-spin")).toBeNull();
      // Another action on its way (a dismiss) does not lock the question.
      rerender(<ChoiceCards {...h} sending="dismiss" label="Hosting plan" options={PLANS} value="pro" action={action} autoSubmit />);
      expect(screen.getAllByRole("radio")[0]).toHaveAttribute("aria-disabled", "false");
      rerender(<ChoiceCards {...h} sending={undefined} answered="choose" label="Hosting plan" options={PLANS} value="pro" action={action} autoSubmit />);
      fireEvent.click(screen.getAllByRole("radio")[0]);
      expect(h.onAction).not.toHaveBeenCalled();
      expect(screen.getAllByRole("radio").map((radio) => radio.tabIndex)).toEqual([-1, -1, -1]);
      expect(screen.queryByRole("button")).toBeNull();
    });

    it("keeps the footer for a multi-pick and answers nothing without an action, whatever autoSubmit says", () => {
      const h = host("plans");
      const { unmount } = render(<ChoiceCards {...h} label="Extras" variant="multipleSelection" options={PLANS} action={action} autoSubmit />);
      fireEvent.click(screen.getAllByRole("checkbox")[0]);
      expect(h.onAction).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();
      unmount();
      render(<ChoiceCards {...h} label="Plan" options={PLANS} autoSubmit />);
      fireEvent.click(screen.getAllByRole("radio")[0]);
      expect(screen.getAllByRole("radio")[0]).toHaveAttribute("aria-checked", "true");
      expect(h.onAction).not.toHaveBeenCalled();
    });
  });

  describe('layout "columns": a button under each column of a table (DECISIONS 67)', () => {
    const CARS = [
      { value: "kestrel", title: "Kestrel EV" },
      { value: "arden", title: "Arden Hybrid" },
      { value: "vela", title: "Vela Sport" },
    ];

    it("draws a labelled button per option in the last of the table's columns, the first left for its labels", () => {
      const h = host("pick");
      const { container } = render(<ChoiceCards {...h} label="Pick a car" options={CARS} layout="columns" columns={4} action={action} chooseLabel="Choose" />);
      const group = screen.getByRole("group", { name: "Pick a car" });
      expect(group).toHaveAttribute("data-layout", "columns");
      expect(group.style.getPropertyValue("--uc-cols")).toBe("4");
      expect([...group.children].map((cell) => (cell.matches(".uc-choice-cell") ? "button" : cell.getAttribute("aria-hidden")))).toEqual(["true", "button", "button", "button"]);
      expect(screen.getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual(["Choose Kestrel EV", "Choose Arden Hybrid", "Choose Vela Sport"]);
      expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["Choose", "Choose", "Choose"]);
      // No radios, no footer: each button is the answer.
      expect(screen.queryByRole("radio")).toBeNull();
      expect(container.querySelector(".uc-foot")).toBeNull();
    });

    it("answers on a press with the action and that option, after writing the value", () => {
      const h = host("pick");
      const onChange = vi.fn();
      render(<ChoiceCards {...h} label="Pick a car" options={CARS} layout="columns" columns={4} action={action} onChange={onChange} />);
      fireEvent.click(screen.getByRole("button", { name: "Choose Arden Hybrid" }));
      expect(onChange).toHaveBeenCalledWith("arden");
      expect(h.onAction).toHaveBeenCalledTimes(1);
      expect(h.onAction).toHaveBeenCalledWith({ name: "choose", context: { card: "plans", value: "arden" } });
    });

    it("draws as many columns as options when the table's count is not given or too small", () => {
      render(<ChoiceCards {...host("pick")} label="Pick a car" options={CARS} layout="columns" action={action} />);
      expect(screen.getByRole("group").style.getPropertyValue("--uc-cols")).toBe("3");
      expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["Choose", "Choose", "Choose"]);
    });

    it("while the answer is on its way: the chosen one busy, the others not pressable; once answered, the chosen one Done and the others gone", () => {
      const h = host("pick", { sending: "choose" });
      const { rerender } = render(<ChoiceCards {...h} label="Pick a car" options={CARS} value="arden" layout="columns" columns={4} action={action} />);
      const arden = screen.getByRole("button", { name: "Choose Arden Hybrid" });
      expect(arden).toHaveAttribute("aria-busy", "true");
      expect(screen.getByRole("button", { name: "Choose Kestrel EV" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Choose Kestrel EV" })).not.toHaveAttribute("aria-busy");
      fireEvent.click(screen.getByRole("button", { name: "Choose Vela Sport" }));
      expect(h.onAction).not.toHaveBeenCalled();
      rerender(<ChoiceCards {...h} sending={undefined} answered="choose" label="Pick a car" options={CARS} value="arden" layout="columns" columns={4} action={action} />);
      const done = screen.getByRole("button", { name: "Done" });
      expect(done).toBeDisabled();
      expect(done).toHaveAttribute("data-done", "true");
      // The other two leave: out of the tree and the tab order at once, faded out by the Button's own presence.
      expect(screen.queryAllByRole("button")).toEqual([done]);
    });

    it("draws no buttons when it has no action of its own: a compare to read (a recipe used with no pick, DECISIONS 68)", () => {
      const { container } = render(<ChoiceCards {...host("pick")} label="Pick a car" options={CARS} layout="columns" columns={4} />);
      expect(screen.queryByRole("button")).toBeNull();
      // An empty box, which draws nothing, and folds the table's row that held the buttons (components.css).
      expect(container.querySelector(".uc-choices-wrap")).toBeEmptyDOMElement();
    });
  });

  describe("detail: a row's details, opened when it is picked (DECISIONS 67)", () => {
    const PLACES = [
      { value: "ember", title: "Ember & Rye" },
      { value: "saffron", title: "Little Saffron" },
      { value: "harbour", title: "Harbour Noodle Bar" },
    ];
    const detailOf = (row: HTMLElement) => optionOf(row).querySelector(".uc-detail") as HTMLElement;
    const detail = PLACES.map((place) => (
      <div key={place.value} className="more">
        <span>{place.title} hours</span>
        <a href="https://example.com/menu">Menu</a>
      </div>
    ));

    it("opens the picked row's detail under it, closes it when another is picked, and folds it on a second press", () => {
      const h = host("places");
      render(
        <ChoiceCards {...h} label="Restaurant" options={PLACES} columns={1} action={action} detail={detail}>
          {PLACES.map((place) => (
            <div key={place.value}>{place.title}</div>
          ))}
        </ChoiceCards>,
      );
      const rows = screen.getAllByRole("radio");
      // Every row holds its detail, folded: hidden from the tree and the tab order until its row is picked.
      expect(rows.map((row) => detailOf(row).getAttribute("data-collapsed"))).toEqual(["true", "true", "true"]);
      expect(rows.map((row) => detailOf(row).getAttribute("aria-hidden"))).toEqual(["true", "true", "true"]);
      fireEvent.click(rows[0]);
      expect(detailOf(rows[0])).not.toHaveAttribute("data-collapsed");
      expect(detailOf(rows[0])).not.toHaveAttribute("aria-hidden");
      expect(detailOf(rows[0])).toHaveTextContent("Ember & Rye hours");
      fireEvent.click(rows[1]);
      expect(detailOf(rows[1])).not.toHaveAttribute("aria-hidden");
      expect(detailOf(rows[0])).toHaveAttribute("aria-hidden", "true");
      // A second press on the picked row folds its detail and keeps the pick; a third opens it again.
      fireEvent.keyDown(rows[1], { key: "Enter" });
      expect(rows[1]).toHaveAttribute("aria-checked", "true");
      expect(detailOf(rows[1])).toHaveAttribute("aria-hidden", "true");
      fireEvent.click(rows[1]);
      expect(detailOf(rows[1])).not.toHaveAttribute("aria-hidden");
      // The footer still names the pick and carries the action: the detail comes before the answer.
      expect(screen.getByText("Selected: Little Saffron")).toBeInTheDocument();
      expect(h.onAction).not.toHaveBeenCalled();
    });

    it("keeps a click on the detail's words in the detail, and a link in it its own, so neither picks nor folds the row", () => {
      const h = host("places");
      render(
        <ChoiceCards {...h} label="Restaurant" options={PLACES} columns={1} action={action} value="ember" detail={detail}>
          {PLACES.map((place) => (
            <div key={place.value}>{place.title}</div>
          ))}
        </ChoiceCards>,
      );
      const rows = screen.getAllByRole("radio");
      // A pick already made opens its detail at rest.
      expect(detailOf(rows[0])).not.toHaveAttribute("aria-hidden");
      fireEvent.click(screen.getByText("Ember & Rye hours"));
      fireEvent.click(screen.getAllByRole("link", { name: "Menu" })[0]);
      expect(detailOf(rows[0])).not.toHaveAttribute("aria-hidden");
      expect(rows[0]).toHaveAttribute("aria-checked", "true");
    });

    it("folds the picked row's detail once the card is answered, as the demo does (DECISIONS 69), and a press does not open it", () => {
      const h = host("places", { answered: "choose" });
      render(<ChoiceCards {...h} label="Restaurant" options={PLACES} columns={1} action={action} value="saffron" detail={detail} />);
      const rows = screen.getAllByRole("radio");
      expect(detailOf(rows[1])).toHaveAttribute("aria-hidden", "true");
      fireEvent.click(rows[1]);
      expect(detailOf(rows[1])).toHaveAttribute("aria-hidden", "true");
    });

    it("draws a detail under the words of a row that draws its own fields", () => {
      render(<ChoiceCards {...host("places")} label="Restaurant" options={PLACES} columns={1} detail={detail} />);
      const rows = screen.getAllByRole("radio");
      expect(optionOf(rows[0]).querySelector(".uc-choice-main > .uc-detail")).not.toBeNull();
    });

    it("draws no detail on cards: the canon refuses one there, and the view ignores it", () => {
      const { container } = render(<ChoiceCards {...host("places")} label="Restaurant" options={PLACES} detail={detail} />);
      expect(container.querySelector(".uc-detail")).toBeNull();
    });
  });

  it("does not count an empty starting string as a pick in multipleSelection (including towards min and max)", () => {
    const onChange = vi.fn();
    render(<ChoiceCards {...host("plans")} label="Plans" variant="multipleSelection" value="" min={1} max={1} action={action} options={PLANS} onChange={onChange} />);
    const boxes = screen.getAllByRole("checkbox");
    expect(screen.getByText("Choose up to 1")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    fireEvent.click(boxes[0]);
    expect(onChange).toHaveBeenCalledWith(["starter"]);
  });
});
