import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import FormFlow from "./FormFlow";
import Segmented from "./Segmented";
import { host } from "./test-host";
import type { HostProps } from "./types";

const OPTIONS = [
  { label: "Test", value: "test" },
  { label: "Live", value: "live" },
  { label: "Off", value: "off" },
];

function Controlled({ spy, initial = "test", ...over }: { spy?: (value: string) => void; initial?: string } & Partial<HostProps>) {
  const [value, setValue] = useState(initial);
  return (
    <Segmented
      {...host()}
      {...over}
      label="Mode"
      options={OPTIONS}
      value={value}
      onChange={(next) => {
        spy?.(next);
        setValue(next);
      }}
    />
  );
}

describe("Segmented", () => {
  it("is one radio-style group named by its label, with a single tab stop on the chosen word", () => {
    render(<Controlled />);
    const group = screen.getByRole("group", { name: "Mode" });
    // The group is the shared track's row (track.tsx), inside the pill; the row itself is not a tab stop.
    expect(group).toHaveClass("uc-track-row");
    expect(group.parentElement).toHaveClass("uc-track", "uc-seg");
    expect(group.tabIndex).toBe(-1);
    const radios = screen.getAllByRole("radio");
    expect(radios).toHaveLength(3);
    expect(radios[0]).toHaveAttribute("aria-checked", "true");
    expect(radios.filter((radio) => radio.tabIndex === 0)).toEqual([radios[0]]);
  });

  it("moves the choice with the arrow keys, wrapping, and with Home and End", () => {
    const spy = vi.fn();
    render(<Controlled spy={spy} />);
    const radios = screen.getAllByRole("radio");
    radios[0].focus();
    fireEvent.keyDown(radios[0], { key: "ArrowRight" });
    expect(spy).toHaveBeenLastCalledWith("live");
    expect(radios[1]).toHaveAttribute("aria-checked", "true");
    expect(radios[1]).toHaveFocus();
    fireEvent.keyDown(radios[1], { key: "ArrowLeft" });
    fireEvent.keyDown(radios[0], { key: "ArrowLeft" });
    expect(spy).toHaveBeenLastCalledWith("off");
    fireEvent.keyDown(radios[2], { key: "Home" });
    expect(spy).toHaveBeenLastCalledWith("test");
    fireEvent.keyDown(radios[0], { key: "End" });
    expect(spy).toHaveBeenLastCalledWith("off");
    expect(spy).toHaveBeenCalledTimes(5);
  });

  it("picks on click and never reports an empty choice", () => {
    const spy = vi.fn();
    render(<Controlled spy={spy} />);
    const radios = screen.getAllByRole("radio");
    fireEvent.click(radios[2]);
    expect(spy).toHaveBeenCalledWith("off");
    fireEvent.click(radios[2]);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(radios[2]).toHaveAttribute("aria-checked", "true");
  });

  it("is disabled and out of the tab order when the card is read only", () => {
    const spy = vi.fn();
    render(<Controlled spy={spy} readOnly />);
    const radios = screen.getAllByRole("radio");
    expect(radios.every((radio) => radio.tabIndex === -1)).toBe(true);
    for (const radio of radios) expect(radio).toBeDisabled();
    fireEvent.keyDown(radios[0], { key: "ArrowRight" });
    expect(spy).not.toHaveBeenCalled();
  });

  it("owns the thumb on the track, below the labels", () => {
    const { container } = render(<Controlled />);
    const thumb = container.querySelector(".uc-track-thumb");
    expect(thumb).not.toBeNull();
    expect(thumb?.parentElement).toHaveClass("uc-track-row");
    expect(thumb).toHaveAttribute("aria-hidden", "true");
  });

  it("draws its segments as the shared track's items, each word in a label that is cut short at its end", () => {
    render(<Controlled />);
    for (const radio of screen.getAllByRole("radio")) {
      expect(radio).toHaveClass("uc-track-item");
      expect(radio.querySelector(".uc-track-label")?.textContent).toBe(radio.textContent);
    }
  });

  it("reads a list of one as the selected option and shows its label when answered", () => {
    const { rerender } = render(<Segmented {...host()} label="Mode" options={OPTIONS} value={["live"]} />);
    const radios = screen.getAllByRole("radio");
    expect(radios[1]).toHaveAttribute("aria-checked", "true");
    expect(radios[0]).toHaveAttribute("aria-checked", "false");

    rerender(
      <FormFlow {...host({ id: "f", answered: "submit" })} action={{ event: { name: "submit" } }}>
        <Segmented {...host({ id: "mode" })} label="Mode" options={OPTIONS} value={["live"]} />
      </FormFlow>,
    );
    expect(screen.getByText("Live")).toBeInTheDocument();
    expect(screen.queryByText("Test")).toBeNull();
  });
});
