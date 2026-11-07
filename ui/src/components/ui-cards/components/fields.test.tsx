import fs from "node:fs";
import path from "node:path";
import { fireEvent, render, screen } from "@testing-library/react";
import CheckBox from "./CheckBox";
import ConfirmField from "./ConfirmField";
import KeyValueField from "./KeyValueField";
import DateTimeInput from "./DateTimeInput";
import { toInputValue } from "./iso";
import Slider from "./Slider";
import TextField from "./TextField";
import { host } from "./test-host";
import { host as hostB } from "./test-host-b";

describe("TextField", () => {
  it("is labelled by the question and reports every keystroke", () => {
    const onChange = vi.fn();
    render(<TextField {...host()} label="Account name" value="Crumb" onChange={onChange} />);
    const input = screen.getByLabelText("Account name") as HTMLInputElement;
    expect(input.tagName).toBe("INPUT");
    expect(input.value).toBe("Crumb");
    fireEvent.change(input, { target: { value: "Crumb & Kettle" } });
    expect(onChange).toHaveBeenCalledWith("Crumb & Kettle");
  });

  it("describes itself with the description and marks required", () => {
    render(<TextField {...host()} label="Email" description="We only use it for receipts" required />);
    const input = screen.getByLabelText(/Email/);
    expect(input).toHaveAttribute("aria-required", "true");
    expect(input).toHaveAccessibleDescription("We only use it for receipts");
  });

  it("is a textarea for longText and a number input for number", () => {
    render(
      <>
        <TextField {...host({ id: "a" })} label="Notes" variant="longText" />
        <TextField {...host({ id: "b" })} label="Guests" variant="number" />
      </>,
    );
    expect(screen.getByLabelText("Notes").tagName).toBe("TEXTAREA");
    expect(screen.getByLabelText("Guests")).toHaveAttribute("type", "number");
  });

  it("is the rich editor for markdown: formatted text, and a toolbar of marks and lists", async () => {
    render(<TextField {...host({ id: "m" })} label="Message" variant="markdown" value={"Hi **Frank**,\n\n- one\n- two"} />);
    // The editor is a lazy chunk of its own: under a full run's load its first import takes over findBy's default second.
    const toolbar = await screen.findByRole("toolbar", { name: "Formatting" }, { timeout: 5000 });
    const titles = Array.from(toolbar.querySelectorAll("button")).map((button) => button.getAttribute("title"));
    expect(titles).toEqual(["Bold (Ctrl+B)", "Italic (Ctrl+I)", "Underline (Ctrl+U)", "Strikethrough", "Bulleted list", "Numbered list"]);
    // Markdown is drawn formatted, never as its asterisks and dashes.
    const editable = document.querySelector('[contenteditable="true"]') as HTMLElement;
    expect(editable).not.toBeNull();
    expect(editable.querySelector("strong")?.textContent).toBe("Frank");
    expect(editable.textContent).not.toContain("**");
    expect(editable.textContent).toContain("one");
  });

  it("names the markdown editor's editable area by its label, even a hidden one, and a label's click puts the cursor in it", async () => {
    render(<TextField {...host({ id: "n" })} label="Message" labelStyle="hidden" description="Markdown" variant="markdown" value="Hi" />);
    await screen.findByRole("toolbar", { name: "Formatting" }, { timeout: 5000 });
    const editable = document.querySelector('[contenteditable="true"]') as HTMLElement;
    // The name and description sit on the element that takes the typing, not on a wrapper around it.
    expect(editable).toHaveAccessibleName("Message");
    expect(editable).toHaveAccessibleDescription("Markdown");
    expect(screen.getByLabelText("Message")).toBe(editable);
    fireEvent.click(document.getElementById(editable.getAttribute("aria-labelledby")!)!);
    expect(document.activeElement).toBe(editable);
  });

  it("shows a list button as pressed while the cursor is in that kind of list, as the mark buttons are", async () => {
    render(<TextField {...host({ id: "l" })} label="Message" variant="markdown" value={"- one\n- two"} />);
    const bulleted = await screen.findByRole("button", { name: "Bulleted list" }, { timeout: 5000 });
    expect(bulleted).toHaveAttribute("aria-pressed");
    expect(screen.getByRole("button", { name: "Numbered list" })).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("button", { name: "Bold (Ctrl+B)" })).toHaveAttribute("aria-pressed", "false");
    // One look for every toolbar button: the list buttons no longer carry a copy of the mark buttons' classes.
    expect(bulleted.className).toBe(screen.getByRole("button", { name: "Bold (Ctrl+B)" }).className);
  });

  it("draws the markdown editor read only, with no toolbar, when the card is read only", async () => {
    render(<TextField {...host({ id: "r", readOnly: true })} label="Message" variant="markdown" value="**Done**" />);
    await screen.findByText("Done", undefined, { timeout: 5000 });
    // Read only, the text stays as readable as the operator wrote it: never greyed out.
    expect(document.querySelector('[data-view="RichTextField"]')).not.toHaveClass("opacity-50");
    expect(screen.queryByRole("toolbar", { name: "Formatting" })).toBeNull();
    expect(document.querySelector('[contenteditable="true"]')).toBeNull();
  });

  it("lets the markdown editor grow in a compact card, which holds other inputs to one line (#86, text spilled out of the card)", () => {
    const css = fs.readFileSync(path.resolve(__dirname, "../styles/components.css"), "utf8");
    const rule = /([^{}]*)\{([^{}]*)\}/g;
    const grows = [...css.matchAll(rule)].some(
      ([, selectors, body]) => selectors.includes('.uc-field[data-density="compact"] .uc-richtext') && /height:\s*auto/.test(body),
    );
    expect(grows).toBe(true);
  });

  it("opens the markdown editor tall and grows it with its text, never scrolling inside", () => {
    const css = fs.readFileSync(path.resolve(__dirname, "../styles/components.css"), "utf8");
    const rule = [...css.matchAll(/([^{}]*)\{([^{}]*)\}/g)].find(([, selectors]) => selectors.trim().endsWith(".uc-richtext-content"));
    expect(rule?.[2]).toMatch(/min-height:\s*240px/);
    expect(rule?.[2]).not.toMatch(/max-height|overflow/);
  });

  it("is disabled when the card is read only", () => {
    render(<TextField {...host({ readOnly: true })} label="Name" value="x" />);
    expect(screen.getByLabelText("Name")).toBeDisabled();
  });

  it("shows a failing check and marks the field invalid", () => {
    render(<TextField {...host()} label="Name" checks={[{ ok: false, message: "Required" }]} />);
    const input = screen.getByLabelText("Name");
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("status")).toHaveTextContent("Required");
  });
});

describe("CheckBox", () => {
  it("is a checkbox named by its label that reports a boolean", () => {
    const onChange = vi.fn();
    render(<CheckBox {...host()} label="Save permanently" value={false} onChange={onChange} />);
    const box = screen.getByRole("checkbox", { name: /Save permanently/ });
    expect(box).toHaveAttribute("aria-checked", "false");
    fireEvent.click(box);
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it("is disabled when the card is read only", () => {
    const onChange = vi.fn();
    render(<CheckBox {...host({ readOnly: true })} label="Agree" value onChange={onChange} />);
    const box = screen.getByRole("checkbox", { name: /Agree/ });
    expect(box).toBeDisabled();
    fireEvent.click(box);
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe("Slider", () => {
  it("is a slider named by its label with the value exposed, and arrows change it", () => {
    const onChange = vi.fn();
    render(<Slider {...host()} label="Guests" min={1} max={10} value={4} onChange={onChange} />);
    const slider = screen.getByRole("slider", { name: "Guests" });
    expect(slider).toHaveAttribute("aria-valuenow", "4");
    expect(slider).toHaveAttribute("aria-valuemin", "1");
    expect(slider).toHaveAttribute("aria-valuemax", "10");
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(onChange).toHaveBeenCalledWith(5);
    expect(screen.getByText("4", { selector: ".uc-field-value" })).toBeInTheDocument();
  });

  it("ignores the keyboard when the card is read only", () => {
    const onChange = vi.fn();
    render(<Slider {...host({ readOnly: true })} label="Guests" max={10} value={4} onChange={onChange} />);
    fireEvent.keyDown(screen.getByRole("slider", { name: "Guests" }), { key: "ArrowRight" });
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe("DateTimeInput", () => {
  it("is a date input by default, a time input for time only, and both when both are enabled", () => {
    render(
      <>
        <DateTimeInput {...host({ id: "a" })} label="Day" value="2026-10-17" />
        <DateTimeInput {...host({ id: "b" })} label="At" value="2026-10-17T19:30:00Z" enableTime />
        <DateTimeInput {...host({ id: "c" })} label="When" value="2026-10-17T19:30:00Z" enableDate enableTime />
      </>,
    );
    expect(screen.getByLabelText("Day")).toHaveAttribute("type", "date");
    expect((screen.getByLabelText("Day") as HTMLInputElement).value).toBe("2026-10-17");
    expect(screen.getByLabelText("At")).toHaveAttribute("type", "time");
    expect((screen.getByLabelText("At") as HTMLInputElement).value).toBe("19:30");
    expect(screen.getByLabelText("When")).toHaveAttribute("type", "datetime-local");
    expect((screen.getByLabelText("When") as HTMLInputElement).value).toBe("2026-10-17T19:30");
  });

  it("reports the chosen value and is disabled when read only", () => {
    const onChange = vi.fn();
    const { rerender } = render(<DateTimeInput {...host()} label="Day" value="" onChange={onChange} />);
    fireEvent.change(screen.getByLabelText("Day"), { target: { value: "2026-10-20" } });
    expect(onChange).toHaveBeenCalledWith("2026-10-20");
    rerender(<DateTimeInput {...host({ readOnly: true })} label="Day" value="2026-10-20" onChange={onChange} />);
    expect(screen.getByLabelText("Day")).toBeDisabled();
  });

  it("slices ISO strings to what each input kind accepts", () => {
    expect(toInputValue("2026-10-17T19:30:00+02:00", "date")).toBe("2026-10-17");
    expect(toInputValue("2026-10-17T19:30:00+02:00", "time")).toBe("19:30");
    expect(toInputValue("2026-10-17", "datetime-local")).toBe("2026-10-17T00:00");
    expect(toInputValue("19:30", "time")).toBe("19:30");
    expect(toInputValue(42, "date")).toBe("");
    expect(toInputValue("not a date", "date")).toBe("");
  });
});

describe("one field design across the catalogue", () => {
  it("draws no mark on a required field, as the demo, its control saying it is required; failing checks in one style in a live region", () => {
    const { container } = render(
      <div>
        <TextField {...host()} label="Name" required checks={[{ ok: false, message: "Too short" }]} />
        <ConfirmField {...hostB("c")} label="Go ahead?" required checks={[{ ok: false, message: "Pick one" }]} />
        <KeyValueField {...hostB("k")} label="Settings" keys={["HOST"]} required checks={[{ ok: false, message: "Fill a value" }]} />
      </div>,
    );
    expect(container.querySelectorAll(".uc-field-req")).toHaveLength(0);
    expect(container.textContent).not.toContain("*");
    expect(screen.queryByText("Required")).toBeNull();
    expect(container.querySelector("input")).toHaveAttribute("aria-required", "true");
    const regions = container.querySelectorAll('.uc-field-checks[role="status"]');
    expect(regions).toHaveLength(3);
    for (const region of regions) {
      const check = region.querySelector(".uc-field-check");
      expect(check).not.toBeNull();
      expect(check).not.toHaveAttribute("data-tone");
      expect(check?.querySelector("svg.lucide-circle-alert")).not.toBeNull();
    }
    // The groups point at their label and their failing check.
    const group = screen.getByRole("radiogroup");
    expect(group.getAttribute("aria-describedby")).toBe(regions[1].id);
  });

  it("keeps an empty checks region in the tree, so the first failing check is announced", () => {
    const { container } = render(<ConfirmField {...hostB("c")} label="Go ahead?" />);
    const region = container.querySelector('.uc-field-checks[role="status"]');
    expect(region).toBeEmptyDOMElement();
  });
});

