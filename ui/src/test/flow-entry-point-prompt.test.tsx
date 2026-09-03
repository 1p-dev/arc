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
  buildPredatesInputSchema,
  coerceEntryPointInput,
  readEntryPointFields,
} from "@/pages/flows/entry-point-input";

// The shape #582's validator reads, and the shape the compiler emits.
const SCHEMA = {
  type: "object",
  properties: {
    city: { type: "string", description: "Where to look up the weather" },
    days: { type: "integer", minimum: 1 },
    verbose: { type: "boolean" },
    units: { type: "string", enum: ["metric", "imperial"] },
  },
  required: ["city"],
};

describe("reading a build's entry point", () => {
  it("lists the declared fields with their types and which are required", () => {
    const fields = readEntryPointFields(SCHEMA);
    expect(fields).toEqual([
      { name: "city", type: "string", required: true, description: "Where to look up the weather", options: undefined },
      { name: "days", type: "integer", required: false, description: undefined, options: undefined },
      { name: "verbose", type: "boolean", required: false, description: undefined, options: undefined },
      { name: "units", type: "string", required: false, description: undefined, options: ["metric", "imperial"] },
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

describe("a build compiled before the schema column existed (#584)", () => {
  // flow_builds.entryPointInputSchema was a nullable ADD COLUMN with no
  // backfill, so every build from before it carries null for ever. The RPC has
  // nothing to validate and starts the run as `reason: "trigger"`, and the
  // artifact branches on `reason === "direct"` -- so it runs the wrong branch
  // and reports success. The UI can tell, because the manifest's entryPoint is
  // persisted separately from the schema column.
  const PRE_RELEASE = {
    entryPointInputSchema: null,
    compileReport: { entryPoint: { exampleCall: "run the estimator for 40 guests" } },
  };

  it("recognises the shape: a manifest entry point with no schema row", () => {
    expect(buildPredatesInputSchema(PRE_RELEASE)).toBe(true);
  });

  it("does not mistake a current Entry Point build for it", () => {
    expect(buildPredatesInputSchema({
      entryPointInputSchema: SCHEMA,
      compileReport: { entryPoint: { exampleCall: "..." } },
    })).toBe(false);
  });

  it("does not mistake an ordinary trigger-only flow for it", () => {
    // The direction that must not regress: most flows have no entry point at
    // all, and telling their operator to rebuild would be nonsense.
    expect(buildPredatesInputSchema({ entryPointInputSchema: null, compileReport: {} })).toBe(false);

    // #590. The compileReport test above only catches builds that recorded an
    // entry point; those compiled before 2026-05-22 recorded neither it nor the
    // schema, so their row is indistinguishable from a trigger-only flow and
    // the FLOW.md source is the only thing that knows. `flow.builds.list` reads
    // it per row and hands it over as `sourceDeclaresEntryPoint`.
    expect(
      buildPredatesInputSchema({ entryPointInputSchema: null, sourceDeclaresEntryPoint: true }),
    ).toBe(true);
    // The inversion that must not move: a trigger-only flow keeps its one-click
    // Run, whatever else changes.
    expect(
      buildPredatesInputSchema({ entryPointInputSchema: null, sourceDeclaresEntryPoint: false }),
    ).toBe(false);
    // A row from an older runtime that does not send the flag behaves exactly
    // as it does today rather than flipping either way.
    expect(buildPredatesInputSchema({ entryPointInputSchema: null })).toBe(false);
    expect(buildPredatesInputSchema({ compileReport: { triggerSubscriptions: [] } })).toBe(false);
    expect(buildPredatesInputSchema({})).toBe(false);
  });
});

describe("the shared rule (#584), reached from the form", () => {
  const fields = readEntryPointFields(SCHEMA)!;

  it("refuses a number under `minimum`, which nothing enforced before", () => {
    const result = coerceEntryPointInput(fields, { city: "Lisbon", days: "0" }, SCHEMA);
    expect(result).toEqual({ ok: false, errors: ['field "days" must be at least 1, got 0'] });
  });

  it("refuses a value outside a declared enum, in the rule's own words", () => {
    const result = coerceEntryPointInput(fields, { city: "Lisbon", units: "furlongs" }, SCHEMA);
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.errors[0]).toMatch(/must be one of "metric", "imperial"/);
  });

  it("returns what the rule normalised, not what was typed", () => {
    // Defaults are applied in the shared rule; the form must send its result
    // rather than its own object, or the UI and the RPC disagree again.
    const withDefault = { ...SCHEMA, properties: { ...SCHEMA.properties, units: { type: "string", enum: ["metric", "imperial"], default: "metric" } } };
    const f = readEntryPointFields(withDefault)!;
    const result = coerceEntryPointInput(f, { city: "Lisbon" }, withDefault);
    expect(result).toEqual({ ok: true, input: { city: "Lisbon", verbose: false, units: "metric" } });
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

  it("renders a declared enum as a select and submits the chosen value", () => {
    // Unpickable beats validated: #584 found nothing anywhere enforced `enum`,
    // so a text box here would let a typo reach a flow that branches on it.
    const onSubmit = vi.fn();
    render(
      <EntryPointInputDialog open flowName="weather-report" fields={fields} schema={SCHEMA} onCancel={() => {}} onSubmit={onSubmit} />,
    );
    const select = screen.getByLabelText(/units/i) as HTMLSelectElement;
    expect(select.tagName).toBe("SELECT");
    expect([...select.options].map((o) => o.value)).toEqual(["", "metric", "imperial"]);
    fireEvent.change(screen.getByLabelText(/city/i), { target: { value: "Lisbon" } });
    fireEvent.change(select, { target: { value: "imperial" } });
    fireEvent.click(screen.getByRole("button", { name: /run flow/i }));
    expect(onSubmit).toHaveBeenCalledWith({ city: "Lisbon", verbose: false, units: "imperial" });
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
