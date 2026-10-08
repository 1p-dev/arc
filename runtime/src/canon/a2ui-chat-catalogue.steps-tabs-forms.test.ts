import { describe, expect, it } from "vitest";
import { COMPONENTS, readStepProgress, validateCardStructure } from "./a2ui-chat-catalogue.mjs";

/**
 * The props DECISIONS 67 adds to components the catalogue already had (lane
 * cards-canon-4a): Stepper down the card with a bar, a badge per tab, a title
 * per form step. Each with a case that is stored (normalised where the canon
 * fixes a small slip) and a wrong use refused at its JSON pointer with a hint
 * that says what to write instead, and the hostile values beside them.
 */

type Component = Record<string, unknown> & { id: string; component: string };

const one = (component: string, props: Record<string, unknown>) => ({ components: [{ id: "root", component, ...props }] });

function stored(input: unknown): Component {
  const result = validateCardStructure(input);
  expect(result.ok, JSON.stringify(result, null, 1)).toBe(true);
  if (!result.ok) {
    throw new Error("unreachable");
  }
  return result.card.components[0] as Component;
}

function refusal(input: unknown) {
  const result = validateCardStructure(input);
  expect(result.ok).toBe(false);
  if (result.ok) {
    throw new Error("unreachable");
  }
  return result.errors[0];
}

const PHASES = [{ label: "Read the old site" }, { label: "Copy 1,240 product photos" }, { label: "Rebuild the menu pages" }, { label: "Check every link" }];

describe("Stepper down the card, with a bar", () => {
  const stepper = (props: Record<string, unknown>) => one("Stepper", { steps: PHASES, ...props });

  it("takes a direction, across by default, and a progress that binds", () => {
    expect(COMPONENTS.Stepper.props.direction).toEqual({ kind: "enum", enum: ["horizontal", "vertical"] });
    expect(COMPONENTS.Stepper.props.progress).toEqual({ kind: "number", bindable: true });
    expect(Object.keys(COMPONENTS.Stepper.props).toSorted()).toEqual(["accessibility", "current", "direction", "progress", "steps", "weight"]);
  });

  it("stores the demo's status phases: down the card, the current phase, the share done", () => {
    const input = stepper({ direction: "vertical", current: 2, progress: 0.625 });
    expect(stored(input)).toEqual(input.components[0]);
    expect(stored(stepper({ direction: "horizontal", progress: 0 })).progress).toBe(0);
    expect(stored(stepper({ progress: 1 })).progress).toBe(1);
  });

  it("binds the share, so ui_update moves the bar, and the steps and current as before", () => {
    const input = stepper({ steps: { path: "/steps" }, current: { path: "/current" }, progress: { path: "/progress" }, direction: "vertical" });
    expect(stored(input)).toEqual(input.components[0]);
  });

  it("refuses a direction it does not have, with the nearest", () => {
    expect(refusal(stepper({ direction: "verticle" }))).toEqual({
      path: "/components/0/direction",
      message: "direction must be one of horizontal, vertical",
      hint: "did you mean vertical?",
    });
    expect(refusal(stepper({ direction: { path: "/direction" } })).path).toBe("/components/0/direction");
  });

  it("refuses a count of steps done as the progress, and says the share it meant", () => {
    expect(refusal(stepper({ progress: 3 }))).toEqual({
      path: "/components/0/progress",
      message: "progress is a share from 0 to 1 (got 3)",
      hint: "3 of 4 steps done is 0.75; leave progress out for no bar",
    });
    expect(refusal(stepper({ progress: 60 }))).toMatchObject({
      message: "progress is a share from 0 to 1 (got 60)",
      hint: "a share such as 0.75 (3 of 4 steps done); leave progress out for no bar",
    });
    expect(refusal(stepper({ progress: -0.1 })).message).toBe("progress is a share from 0 to 1 (got -0.1)");
  });

  it("refuses words or a percentage string as the progress, with the share to write", () => {
    expect(refusal(stepper({ progress: "75%" }))).toEqual({
      path: "/components/0/progress",
      message: "expected a number",
      hint: "a share from 0 to 1, such as 0.75 for 3 of 4 steps done",
    });
    expect(refusal(stepper({ progress: true })).path).toBe("/components/0/progress");
  });

  it("refuses hostile values: a binding into the vault, a path through a prototype, a value that is not a finite number", () => {
    expect(refusal(stepper({ progress: { path: "/__vault/key" } })).message).toBe("only a VaultField may bind under /__vault");
    expect(refusal(stepper({ progress: { path: "/a/__proto__/b" } })).message).toBe("a path may not pass through __proto__");
    expect(refusal(stepper({ progress: Number.POSITIVE_INFINITY })).message).toBe("expected a number");
    expect(refusal(stepper({ progress: Number.NaN })).message).toBe("expected a number");
    expect(refusal(stepper({ progress: { path: "/p", extra: 1 } })).path).toBe("/components/0/progress");
  });

  it("reads a progress as the share it is, held to 0 to 1, and nothing that is not a number", () => {
    expect(readStepProgress(0.4)).toBe(0.4);
    expect(readStepProgress(0)).toBe(0);
    expect(readStepProgress(1)).toBe(1);
    expect(readStepProgress(3)).toBe(1);
    expect(readStepProgress(-2)).toBe(0);
    for (const odd of ["0.5", "75%", null, undefined, Number.NaN, Number.POSITIVE_INFINITY, { path: "/progress" }, [0.5], true]) {
      expect(readStepProgress(odd), JSON.stringify(odd) ?? "undefined").toBeNull();
    }
  });
});
