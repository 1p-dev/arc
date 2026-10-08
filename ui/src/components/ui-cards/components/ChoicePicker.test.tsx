import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import ChoicePicker, { type ChoicePickerProps } from "./ChoicePicker";
import { host } from "./test-host";
import type { HostProps } from "./types";

const OPTIONS = [
  { label: "Email", value: "email" },
  { label: "Phone", value: "phone", description: "We call back within an hour" },
  { label: "Post", value: "post" },
];

/** Seeded the way the templates seed: one choice as a string (`""`), several as a list. */
function Controlled(props: Partial<ChoicePickerProps> & Partial<HostProps> & { initial?: string | string[]; spy?: (value: string | string[]) => void }) {
  const { initial = props.variant === "multipleSelection" ? [] : "", spy, ...rest } = props;
  const [value, setValue] = useState<string | string[]>(initial);
  return (
    <ChoicePicker
      {...host()}
      options={OPTIONS}
      {...rest}
      value={value}
      onChange={(next) => {
        spy?.(next);
        setValue(next);
      }}
    />
  );
}

describe("ChoicePicker as chips", () => {
  it("is a radiogroup with one tab stop, arrows moving focus and a press picking", () => {
    const spy = vi.fn();
    render(<Controlled displayStyle="chips" label="Contact" spy={spy} />);
    const group = screen.getByRole("radiogroup", { name: "Contact" });
    const radios = screen.getAllByRole("radio");
    expect(group).toBeInTheDocument();
    expect(radios).toHaveLength(3);
    expect(radios.filter((radio) => radio.tabIndex === 0)).toHaveLength(1);
    expect(radios[0].tabIndex).toBe(0);
    radios[0].focus();
    fireEvent.keyDown(radios[0], { key: "ArrowRight" });
    expect(radios[1]).toHaveFocus();
    expect(radios[1].tabIndex).toBe(0);
    expect(radios[0].tabIndex).toBe(-1);
    fireEvent.click(radios[1]);
    expect(spy).toHaveBeenCalledWith("phone");
    expect(radios[1]).toHaveAttribute("aria-checked", "true");
    expect(radios[1]).toHaveAttribute("title", "We call back within an hour");
  });

  it("toggles several with multipleSelection and holds the count at max", () => {
    const spy = vi.fn();
    render(<Controlled displayStyle="chips" variant="multipleSelection" max={2} spy={spy} />);
    const boxes = screen.getAllByRole("checkbox");
    fireEvent.click(boxes[0]);
    fireEvent.click(boxes[1]);
    expect(spy).toHaveBeenLastCalledWith(["email", "phone"]);
    expect(boxes[2]).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(boxes[2]);
    expect(spy).toHaveBeenCalledTimes(2);
    fireEvent.click(boxes[0]);
    expect(spy).toHaveBeenLastCalledWith(["phone"]);
    expect(boxes[2]).not.toHaveAttribute("aria-disabled");
    expect(screen.getByText("1/2")).toBeInTheDocument();
  });

  it("offers an own answer with allowCustom and sends the typed text", () => {
    const spy = vi.fn();
    render(<Controlled displayStyle="chips" allowCustom spy={spy} />);
    fireEvent.click(screen.getByRole("radio", { name: "Other" }));
    const input = screen.getByLabelText("Your own answer");
    fireEvent.change(input, { target: { value: "Carrier pigeon" } });
    expect(spy).toHaveBeenLastCalledWith("Carrier pigeon");
    expect(screen.getByRole("radio", { name: "Other" })).toHaveAttribute("aria-checked", "true");
  });

  it("leaves the tab order and refuses presses when read only", () => {
    const spy = vi.fn();
    render(<Controlled displayStyle="chips" readOnly initial="email" spy={spy} />);
    const radios = screen.getAllByRole("radio");
    expect(radios.every((radio) => radio.tabIndex === -1)).toBe(true);
    expect(radios.every((radio) => radio.getAttribute("aria-disabled") === "true")).toBe(true);
    fireEvent.click(radios[1]);
    expect(spy).not.toHaveBeenCalled();
    expect(radios[0]).toHaveAttribute("aria-checked", "true");
  });

  it("filters the options when filterable", () => {
    render(<Controlled displayStyle="chips" filterable />);
    fireEvent.change(screen.getByLabelText("Filter options"), { target: { value: "ph" } });
    expect(screen.getAllByRole("radio")).toHaveLength(1);
    expect(screen.getByRole("radio", { name: "Phone" })).toBeInTheDocument();
  });
});

describe("ChoicePicker as a list", () => {
  it("is a radio list for one choice, picking on click", () => {
    const spy = vi.fn();
    render(<Controlled label="Contact" spy={spy} />);
    expect(screen.getByRole("radiogroup", { name: "Contact" })).toBeInTheDocument();
    const phone = screen.getByRole("radio", { name: /Phone/ });
    fireEvent.click(phone);
    expect(spy).toHaveBeenCalledWith("phone");
    expect(phone).toHaveAttribute("aria-checked", "true");
    expect(screen.getByText("We call back within an hour")).toBeInTheDocument();
  });

  it("is a tick list for several choices, each its own checkbox", () => {
    const spy = vi.fn();
    render(<Controlled variant="multipleSelection" spy={spy} />);
    const boxes = screen.getAllByRole("checkbox");
    expect(boxes).toHaveLength(3);
    fireEvent.click(boxes[2]);
    fireEvent.click(boxes[0]);
    expect(spy).toHaveBeenLastCalledWith(["post", "email"]);
  });

  it("is disabled throughout when read only", () => {
    render(<Controlled variant="multipleSelection" readOnly initial={["post"]} />);
    for (const box of screen.getAllByRole("checkbox")) expect(box).toBeDisabled();
    expect(screen.getByRole("checkbox", { name: /Post/ })).toHaveAttribute("aria-checked", "true");
  });

  it("marks the group required when min is at least one", () => {
    render(<Controlled label="Contact" min={1} />);
    expect(screen.getByRole("radiogroup", { name: "Contact" })).toHaveAttribute("aria-required", "true");
  });
});

describe("ChoicePicker's answer shape", () => {
  it("answers one choice with a string, the type a single-choice field is seeded with, and shows a seeded string", () => {
    const spy = vi.fn();
    render(<Controlled label="Contact" initial="post" spy={spy} />);
    expect(screen.getByRole("radio", { name: /Post/ })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("radio", { name: /Email/ }));
    expect(spy).toHaveBeenLastCalledWith("email");
    expect(screen.getByRole("radio", { name: /Email/ })).toHaveAttribute("aria-checked", "true");
  });

  it("answers an own answer for one choice with a string, empty until something is typed", () => {
    const spy = vi.fn();
    render(<Controlled allowCustom spy={spy} />);
    fireEvent.click(screen.getByRole("radio", { name: "Other" }));
    expect(spy).toHaveBeenLastCalledWith("");
    fireEvent.change(screen.getByLabelText("Your own answer"), { target: { value: "Fax" } });
    expect(spy).toHaveBeenLastCalledWith("Fax");
  });

  it("answers several with a list", () => {
    const spy = vi.fn();
    render(<Controlled displayStyle="chips" variant="multipleSelection" spy={spy} />);
    fireEvent.click(screen.getAllByRole("checkbox")[1]);
    expect(spy).toHaveBeenLastCalledWith(["phone"]);
  });

  it("keeps a list for one choice bound to a list, A2UI's own shape that a card composed by hand may seed", () => {
    const spy = vi.fn();
    render(<Controlled displayStyle="chips" initial={[]} spy={spy} />);
    fireEvent.click(screen.getByRole("radio", { name: "Phone" }));
    expect(spy).toHaveBeenLastCalledWith(["phone"]);
    fireEvent.click(screen.getByRole("radio", { name: "Email" }));
    expect(spy).toHaveBeenLastCalledWith(["email"]);
  });
});
