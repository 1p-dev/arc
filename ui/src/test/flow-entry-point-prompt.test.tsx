/** @vitest-environment jsdom */

/**
 * #583: an Entry Point flow's Run must ask for the values the build declares,
 * instead of sending `input: {}` and being refused by #582's gate.
 *
 * The dialog tests drive the real component; the coercion tests drive the same
 * function the dialog calls, so a change that satisfies one and breaks the
 * other cannot pass.
 */

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { EntryPointInputDialog } from "@/pages/flows/EntryPointInputDialog";
import {
  coerceEntryPointInput,
  readEntryPointFields,
} from "@/pages/flows/entry-point-input";

// The shape #582's validator reads, and the shape the compiler emits.
const SCHEMA = {
  type: "object",
  properties: {
    city: { type: "string", description: "Where to look up the weather" },
    days: { type: "integer" },
    verbose: { type: "boolean" },
  },
  required: ["city"],
};

describe("reading a build's entry point", () => {
  it("lists the declared fields with their types and which are required", () => {
    const fields = readEntryPointFields(SCHEMA);
    expect(fields).toEqual([
      { name: "city", type: "string", required: true, description: "Where to look up the weather" },
      { name: "days", type: "integer", required: false, description: undefined },
      { name: "verbose", type: "boolean", required: false, description: undefined },
    ]);
  });

  it("answers null for a build with no entry point, so Run stays one click", () => {
    // The direction that must not regress: most flows have no entry point, and
    // a dialog in front of them would be worse than the bug being fixed.
    expect(readEntryPointFields(null)).toBeNull();
    expect(readEntryPointFields(undefined)).toBeNull();
    expect(readEntryPointFields({})).toBeNull();
    // A declared object with no properties is still not something to prompt for.
    expect(readEntryPointFields({ type: "object", properties: {} })).toBeNull();
  });

  it("falls back to a text field for a type it does not know", () => {
    const fields = readEntryPointFields({ properties: { when: { type: "date-time" } } });
    expect(fields?.[0]).toMatchObject({ name: "when", type: "string" });
  });
});

describe("turning what was typed into the runtime's input", () => {
  const fields = readEntryPointFields(SCHEMA)!;

  it("sends the declared types, not strings", () => {
    const result = coerceEntryPointInput(fields, { city: "Lisbon", days: "3", verbose: true });
    expect(result).toEqual({ ok: true, input: { city: "Lisbon", days: 3, verbose: true } });
  });

  it("omits an optional field left blank rather than sending an empty string", () => {
    // `""` against `integer` is a type error #582 would refuse, and "I did not
    // fill this in" is what a blank box means.
    const result = coerceEntryPointInput(fields, { city: "Lisbon", days: "" });
    expect(result).toEqual({ ok: true, input: { city: "Lisbon", verbose: false } });
  });

  it("refuses before the RPC does, naming the same fields", () => {
    expect(coerceEntryPointInput(fields, { city: "", days: "3" })).toEqual({
      ok: false,
      errors: ['"city" is required'],
    });
    expect(coerceEntryPointInput(fields, { city: "Lisbon", days: "2.5" })).toEqual({
      ok: false,
      errors: ['"days" must be a whole number'],
    });
    expect(coerceEntryPointInput(fields, { city: "Lisbon", days: "soon" })).toEqual({
      ok: false,
      errors: ['"days" must be a number'],
    });
  });
});

describe("the prompt itself", () => {
  const fields = readEntryPointFields(SCHEMA)!;

  it("renders a field per declared parameter", () => {
    // Fails on today's code, which has no prompt at all: Run sends input:{}.
    render(
      <EntryPointInputDialog
        open
        flowName="weather-report"
        fields={fields}
        onCancel={() => {}}
        onSubmit={() => {}}
      />,
    );
    expect(screen.getByText("Run weather-report")).toBeTruthy();
    expect(screen.getByLabelText(/city/i)).toBeTruthy();
    expect(screen.getByLabelText(/days/i)).toBeTruthy();
    expect(screen.getByLabelText(/verbose/i)).toBeTruthy();
    expect(screen.getByText("Where to look up the weather")).toBeTruthy();
  });

  it("submits the typed values as input", () => {
    const onSubmit = vi.fn();
    render(
      <EntryPointInputDialog open flowName="weather-report" fields={fields} onCancel={() => {}} onSubmit={onSubmit} />,
    );
    fireEvent.change(screen.getByLabelText(/city/i), { target: { value: "Lisbon" } });
    fireEvent.change(screen.getByLabelText(/days/i), { target: { value: "3" } });
    fireEvent.click(screen.getByLabelText(/verbose/i));
    fireEvent.click(screen.getByRole("button", { name: /run flow/i }));
    expect(onSubmit).toHaveBeenCalledWith({ city: "Lisbon", days: 3, verbose: true });
  });

  it("does not submit when a required field is empty, and says which", () => {
    const onSubmit = vi.fn();
    render(
      <EntryPointInputDialog open flowName="weather-report" fields={fields} onCancel={() => {}} onSubmit={onSubmit} />,
    );
    fireEvent.click(screen.getByRole("button", { name: /run flow/i }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toContain('"city" is required');
  });

  it("shows the runtime's refusal verbatim, because it names the failing fields", () => {
    render(
      <EntryPointInputDialog
        open
        flowName="weather-report"
        fields={fields}
        refusal={'input does not match the flow\'s entryPoint schema: missing required field "city"'}
        onCancel={() => {}}
        onSubmit={() => {}}
      />,
    );
    expect(screen.getByRole("alert").textContent).toContain('missing required field "city"');
  });
});
