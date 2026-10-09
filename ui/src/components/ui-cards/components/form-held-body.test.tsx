/**
 * Keyboard moves do not animate (ruling 51, dev-skill ui-motion): the form's measured body takes a height a key brought
 * at once. The "Required" line a held Enter draws, and takes away as the field is filled, changes the body's height
 * through its ResizeObserver; a quick Enter after that found the spring of that change still running and the body
 * slid to the next step's height over 400 ms, its footer with it (seen frame by frame in the form-keys-2 gallery).
 * A pointer's changes still spring. jsdom has no layout, so the body's content height is stubbed from what it shows
 * and the ResizeObserver is fired by hand.
 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const springs = vi.hoisted(() => ({ list: [] as Array<{ from: number; to: number }> }));
vi.mock("framer-motion", async (importOriginal) => {
  const actual = await importOriginal<typeof import("framer-motion")>();
  return {
    ...actual,
    // The body's height spring (SPRING_BODY, 400 ms): caught, never run. The button's roll and width run as they do.
    animate: (from: unknown, to: unknown, options: Record<string, unknown>) => {
      if (typeof from === "number" && typeof to === "number" && options?.visualDuration === 0.4) {
        springs.list.push({ from, to });
        return { stop: () => {}, then: () => Promise.resolve() };
      }
      return (actual.animate as (...args: unknown[]) => unknown)(from, to, options);
    },
  };
});

import { useState } from "react";
import FormFlow from "./FormFlow";
import TextField from "./TextField";
import { host } from "./test-host";

/** The body's content height as it would lay out: a base per step's fields, and 22 px for a "Required" line. */
function contentHeight(inner: HTMLElement): number {
  const step = [...inner.querySelectorAll<HTMLElement>(".uc-form-step")].find((s) => !s.hidden);
  if (!step) return 0;
  return 60 * step.querySelectorAll(".uc-field").length + 22 * step.querySelectorAll("[data-required-line]").length;
}

let observers: Array<() => void> = [];
beforeEach(() => {
  springs.list = [];
  observers = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private callback: () => void) {}
      observe() {
        observers.push(() => this.callback());
      }
      disconnect() {}
      unobserve() {}
    },
  );
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.parentElement?.classList.contains("uc-measured") ? contentHeight(this) : 0;
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** What the ResizeObserver would report once the frame lays out. */
const layout = () => act(() => observers.forEach((fire) => fire()));
const body = () => document.querySelector(".uc-measured") as HTMLElement;

function Field({ id, label }: { id: string; label: string }) {
  const [value, setValue] = useState("");
  return <TextField {...host({ id })} label={label} required value={value} onChange={setValue} />;
}

function Form() {
  return (
    <FormFlow {...host({ id: "f" })} action={{ event: { name: "submit" } }}>
      <div>
        <Field id="name" label="Your name" />
      </div>
      <div>
        <Field id="city" label="Your city" />
        <Field id="street" label="Your street" />
      </div>
    </FormFlow>
  );
}

describe("a key's change to the form's body takes no move", () => {
  it("draws the held field's line, takes it away and moves on with the body at each new height at once", () => {
    render(<Form />);
    layout();
    expect(body().style.height).toBe("60px");
    const name = screen.getByRole("textbox", { name: "Your name" });
    act(() => name.focus());

    fireEvent.keyDown(name, { key: "Enter" });
    layout();
    expect(screen.getByText("Required")).toBeInTheDocument();
    expect(body().style.height).toBe("82px");

    fireEvent.change(name, { target: { value: "Ada" } });
    layout();
    expect(body().style.height).toBe("60px");

    fireEvent.keyDown(name, { key: "Enter" });
    layout();
    expect(screen.getByRole("textbox", { name: "Your city" })).toHaveFocus();
    expect(body().style.height).toBe("120px");
    expect(springs.list).toEqual([]);
  });

  it("still springs a change the pointer brought", () => {
    render(<Form />);
    layout();
    fireEvent.pointerDown(screen.getByRole("button", { name: "Continue" }));
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    layout();
    // Held by the pointer's Continue: the line comes in with the body's spring.
    expect(screen.getByText("Required")).toBeInTheDocument();
    expect(springs.list.at(-1)).toEqual({ from: 60, to: 82 });
  });
});
