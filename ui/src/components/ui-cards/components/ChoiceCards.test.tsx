import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import ChoiceCards from "./ChoiceCards";
import { host } from "./test-host-b";

const PLANS = [
  { value: "starter", title: "Starter", price: "£5", description: "1 website." },
  { value: "pro", title: "Pro", price: "£15", description: "Up to 10 websites.", badge: "Recommended", tone: "info" as const },
  { value: "business", title: "Business", price: "£40", description: "Unlimited websites." },
];

const action = { event: { name: "choose", context: { card: "plans" } } };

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

  it("draws at most twelve options", () => {
    const many = Array.from({ length: 15 }, (_, i) => ({ value: `o${i}`, title: `Option ${i}` }));
    render(<ChoiceCards {...host("many")} label="Many" options={many} />);
    expect(screen.getAllByRole("radio")).toHaveLength(12);
  });

  it("draws one column as rows: the thumbnail box, the title with its badge, the meta and description, the price at the end", () => {
    const h = host("stays");
    const stays = [
      { value: "lindenhof", title: "The Lindenhof", image: "https://images.example.com/l.jpg", alt: "A bright room", price: "£612", meta: "Altstadt · 4.6 ★", badge: "Free cancellation", tone: "success" as const },
      { value: "isarblick", title: "Hotel Isarblick", price: "£489", description: "By the river." },
    ];
    const { container } = render(<ChoiceCards {...h} label="Stay" options={stays} columns={1} action={action} chooseLabel="Book" />);
    const rows = screen.getAllByRole("radio");
    expect(rows.map((r) => r.getAttribute("data-layout"))).toEqual(["row", "row"]);
    // Every row keeps the thumbnail's box when any option has a picture, so the rows line up.
    const figures = container.querySelectorAll(".uc-choice > figure.uc-figure");
    expect([...figures].map((f) => f.getAttribute("data-variant"))).toEqual(["smallFeature", "smallFeature"]);
    expect(figures[1]).toHaveAttribute("data-empty", "true");
    expect(screen.getByRole("img", { name: "A bright room" })).toBeInTheDocument();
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

  it("gives a card's badge a top line of its own, then the title and the meta, never a badge over the title", () => {
    const ideas = [
      { value: "early", title: "Meet the early shift and the people who turn the ovens on", meta: "5:30 AM", badge: "Behind the scenes", tone: "warning" as const },
      { value: "loaves", title: "Two loaves, one price", meta: "12:00 PM" },
    ];
    const { container } = render(<ChoiceCards {...host("ideas")} options={ideas} columns={2} variant="multipleSelection" />);
    const cards = [...container.querySelectorAll(".uc-choice")];
    const top = cards[0]?.querySelector(".uc-choice-top") as HTMLElement;
    expect(top.children).toHaveLength(1);
    expect(top.firstElementChild).toHaveClass("uc-badge");
    expect(cards[0]?.firstElementChild).toBe(top);
    expect(top.nextElementSibling).toHaveClass("uc-choice-title");
    expect(top.nextElementSibling?.nextElementSibling).toHaveClass("uc-choice-meta");
    expect(container.querySelector(".uc-choice-corner")).toBeNull();
    // A card with no badge draws no empty top line.
    expect(cards[1]?.querySelector(".uc-choice-top")).toBeNull();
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
    expect(rows.map((row) => row.querySelector(".uc-choice-slot .slot")?.textContent)).toEqual(["07:15 to 10:05Fare rules", "09:40 to 14:55Fare rules"]);
    // The option's own fields give way to the slot.
    expect(rows[0]?.querySelector(".uc-choice-title")).toBeNull();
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
});
