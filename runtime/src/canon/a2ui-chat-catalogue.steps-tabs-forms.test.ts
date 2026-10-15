import { describe, expect, it } from "vitest";
import { COMPONENTS, RECORD_FIELDS, TONES, readStepProgress, validateCardStructure } from "./a2ui-chat-catalogue.mjs";

/**
 * The props DECISIONS 67 adds to components the catalogue already had (lane
 * cards-canon-4a): Stepper down the card with a bar, a badge per tab, a title
 * per form step. Each with a case that is stored (normalised where the canon
 * fixes a small slip) and a wrong use refused at its JSON pointer with a hint
 * that says what to write instead, and the hostile values beside them.
 */

type Component = Record<string, unknown> & { id: string; component: string };

const one = (component: string, props: Record<string, unknown>) => ({
  components: [{ id: "root", component, ...props }],
});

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

const PHASES = [
  { label: "Read the old site" },
  { label: "Copy 1,240 product photos" },
  { label: "Rebuild the menu pages" },
  { label: "Check every link" },
];

describe("Stepper down the card, with a bar", () => {
  const stepper = (props: Record<string, unknown>) => one("Stepper", { steps: PHASES, ...props });

  it("takes a direction, across by default, and a progress that binds", () => {
    expect(COMPONENTS.Stepper.props.direction).toEqual({ kind: "enum", enum: ["horizontal", "vertical"] });
    expect(COMPONENTS.Stepper.props.progress).toEqual({ kind: "number", bindable: true });
    expect(Object.keys(COMPONENTS.Stepper.props).toSorted()).toEqual([
      "accessibility",
      "current",
      "direction",
      "progress",
      "steps",
      "weight",
    ]);
  });

  it("stores the demo's status phases: down the card, the current phase, the share done", () => {
    const input = stepper({ direction: "vertical", current: 2, progress: 0.625 });
    expect(stored(input)).toEqual(input.components[0]);
    expect(stored(stepper({ direction: "horizontal", progress: 0 })).progress).toBe(0);
    expect(stored(stepper({ progress: 1 })).progress).toBe(1);
  });

  it("binds the share, so ui_update moves the bar, and the steps and current as before", () => {
    const input = stepper({
      steps: { path: "/steps" },
      current: { path: "/current" },
      progress: { path: "/progress" },
      direction: "vertical",
    });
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
    expect(refusal(stepper({ progress: { path: "/__vault/key" } })).message).toBe(
      "only a VaultField may bind under /__vault",
    );
    expect(refusal(stepper({ progress: { path: "/a/__proto__/b" } })).message).toBe(
      "a path may not pass through __proto__",
    );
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
    for (const odd of [
      "0.5",
      "75%",
      null,
      undefined,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      { path: "/progress" },
      [0.5],
      true,
    ]) {
      expect(readStepProgress(odd), JSON.stringify(odd) ?? "undefined").toBeNull();
    }
  });
});

describe("a badge per tab", () => {
  const tabs = (badge: unknown, more: Record<string, unknown> = {}) => ({
    components: [
      { id: "root", component: "Tabs", tabs: [{ title: "Next week · Sep 28 to Oct 4", child: "a", badge, ...more }] },
      { id: "a", component: "Text", text: "Ideas" },
    ],
  });
  const badgeOf = (input: unknown) => (stored(input).tabs as Array<Record<string, unknown>>)[0].badge;

  it("is a record of its own on a tab: a label and a tone, held as the canon's record fields", () => {
    expect(RECORD_FIELDS["Tabs.tabs"].badge).toEqual({
      kind: "object",
      fields: { label: { kind: "string", required: true, max: 80 }, tone: { kind: "enum", enum: TONES } },
    });
    expect(Object.keys(RECORD_FIELDS["Tabs.tabs"])).toEqual(["title", "child", "badge"]);
  });

  it("stores the demo's week pills, a tone or none, and a tab with no badge as before", () => {
    expect(badgeOf(tabs({ label: "Ready for you", tone: "info" }))).toEqual({ label: "Ready for you", tone: "info" });
    expect(badgeOf(tabs({ label: "Planning" }))).toEqual({ label: "Planning" });
    const plain = stored({
      components: [
        { id: "root", component: "Tabs", tabs: [{ title: "Week one", child: "a" }] },
        { id: "a", component: "Text", text: "x" },
      ],
    });
    expect(plain.tabs).toEqual([{ title: "Week one", child: "a" }]);
  });

  it("reads a bare string as the badge's label, a small slip fixed", () => {
    expect(badgeOf(tabs("Scheduled"))).toEqual({ label: "Scheduled" });
  });

  it("binds the whole badge, so ui_update moves a week's pill", () => {
    expect(badgeOf(tabs({ path: "/weeks/1/badge" }))).toEqual({ path: "/weeks/1/badge" });
  });

  it("refuses a field bound on its own, with the hint to bind the whole badge", () => {
    expect(refusal(tabs({ label: { path: "/weeks/1/label" }, tone: "info" }))).toEqual({
      path: "/components/0/tabs/0/badge/label",
      message: "label takes a literal here",
      hint: 'bind the whole badge instead: "badge": { "path": "/..." }, with { "label": "Scheduled", "tone": "success" } in the data',
    });
    expect(refusal(tabs({ label: "Live", tone: { call: "formatString", args: { value: "info" } } })).path).toBe(
      "/components/0/tabs/0/badge/tone",
    );
  });

  it("refuses a badge with no label, a field it does not have, a tone it does not have, and a shape that is not one", () => {
    expect(refusal(tabs({ tone: "info" }))).toEqual({
      path: "/components/0/tabs/0/badge/label",
      message: "a tab's badge needs label",
    });
    expect(refusal(tabs({ label: "Live", colour: "green" }))).toEqual({
      path: "/components/0/tabs/0/badge/colour",
      message: "a tab's badge has no colour",
      hint: "one of label, tone",
    });
    expect(refusal(tabs({ label: "Live", tone: "sucess" }))).toEqual({
      path: "/components/0/tabs/0/badge/tone",
      message: `tone must be one of ${TONES.join(", ")}`,
      hint: "did you mean success?",
    });
    for (const odd of [7, true, ["Scheduled"], null]) {
      expect(refusal(tabs(odd)), JSON.stringify(odd)).toEqual({
        path: "/components/0/tabs/0/badge",
        message: "a tab's badge is { label, tone? }",
        hint: '{ "label": "Scheduled", "tone": "success" }',
      });
    }
    expect(refusal(tabs({ label: "Live" }, { pill: "x" }))).toMatchObject({
      path: "/components/0/tabs/0/pill",
      message: "a tab has no pill",
    });
  });

  it("refuses hostile badges: a prototype key, control characters, a label past the cap, a binding into the vault", () => {
    expect(refusal(tabs(JSON.parse('{"label":"Live","__proto__":{"polluted":true}}'))).message).toBe(
      "a tab's badge has no __proto__",
    );
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(refusal(tabs({ label: "Live\u0007" })).message).toBe("control characters are not allowed");
    expect(refusal(tabs({ label: "x".repeat(81) })).message).toBe("at most 80 characters (got 81)");
    expect(refusal(tabs("x".repeat(81))).message).toBe("at most 80 characters (got 81)");
    expect(refusal(tabs({ path: "/__vault/key" })).message).toBe("only a VaultField may bind under /__vault");
    expect(refusal(tabs({ path: "/weeks/constructor/badge" })).message).toBe("a path may not pass through constructor");
  });
});

describe("a title per form step", () => {
  const form = (steps: unknown, children: unknown = ["account", "keys"]) => ({
    components: [
      { id: "root", component: "FormFlow", action: { event: { name: "submit" } }, children, steps },
      { id: "account", component: "TextField", label: "Account name", value: { path: "/answers/account" } },
      { id: "keys", component: "TextField", label: "Key name", value: { path: "/answers/key" } },
    ],
  });

  it("is a list of literal titles, one per step, held as the canon's record fields", () => {
    expect(COMPONENTS.FormFlow.props.steps).toEqual({ kind: "object", max: 20 });
    expect(RECORD_FIELDS["FormFlow.steps"]).toEqual({ title: { kind: "string", required: true, max: 80 } });
  });

  it("stores the demo's step names, and a form with none as before", () => {
    expect(stored(form([{ title: "Account" }, { title: "Keys" }])).steps).toEqual([
      { title: "Account" },
      { title: "Keys" },
    ]);
    const plain = stored({
      components: [
        { id: "root", component: "FormFlow", action: { event: { name: "submit" } }, children: ["a"] },
        { id: "a", component: "Text", text: "x" },
      ],
    });
    expect(plain).not.toHaveProperty("steps");
  });

  it("reads bare strings as the steps' titles, a small slip fixed", () => {
    expect(stored(form(["Account", "Keys"])).steps).toEqual([{ title: "Account" }, { title: "Keys" }]);
    expect(stored(form(["Account", { title: "Keys" }])).steps).toEqual([{ title: "Account" }, { title: "Keys" }]);
  });

  it("refuses a title per step that does not match the steps, saying both counts", () => {
    expect(refusal(form([{ title: "Account" }]))).toEqual({
      path: "/components/0/steps",
      message: "one title per step: 2 steps, 1 title",
      hint: 'steps[i] names children[i]; give each step its { "title": ... }, in order',
    });
    expect(refusal(form(["A", "B", "C"])).message).toBe("one title per step: 2 steps, 3 titles");
    expect(refusal(form(["A", "B"], ["account"])).message).toBe("one title per step: 1 step, 2 titles");
  });

  it("refuses a bound title, the whole list bound, a field it does not have, and a shape that is not a list", () => {
    expect(refusal(form([{ title: { path: "/titles/0" } }, { title: "Keys" }]))).toEqual({
      path: "/components/0/steps/0/title",
      message: "a step's title takes a literal here",
      hint: 'write the step\'s name, such as "Account"',
    });
    expect(refusal(form({ path: "/steps" }))).toEqual({
      path: "/components/0/steps",
      message: "steps takes a literal value, not a binding",
    });
    expect(refusal(form([{ title: "Account", icon: "user" }, { title: "Keys" }]))).toMatchObject({
      path: "/components/0/steps/0/icon",
      message: "a step has no icon",
    });
    expect(refusal(form([{}, { title: "Keys" }]))).toEqual({
      path: "/components/0/steps/0/title",
      message: "a step needs title",
    });
    expect(refusal(form("Account"))).toEqual({
      path: "/components/0/steps",
      message: "steps is a list of { title }, one per step",
      hint: '[{ "title": "Account" }, { "title": "Keys" }]',
    });
    expect(refusal(form([])).message).toBe("between 1 and 20 items (got 0)");
  });

  it("refuses hostile titles: control characters, past the cap, a prototype key, a number, more than the steps cap", () => {
    expect(refusal(form(["Account\u0000", "Keys"])).message).toBe("control characters are not allowed");
    expect(refusal(form(["x".repeat(81), "Keys"])).message).toBe("at most 80 characters (got 81)");
    expect(refusal(form([JSON.parse('{"title":"Account","__proto__":{"polluted":true}}'), "Keys"])).message).toBe(
      "a step has no __proto__",
    );
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(refusal(form([7, "Keys"])).message).toBe("a step is an object");
    expect(refusal(form(Array.from({ length: 21 }, (_, i) => `Step ${i}`))).message).toBe(
      "between 1 and 20 items (got 21)",
    );
  });

  it("takes titles for a form whose steps come from a template, which it cannot count", () => {
    const templated = {
      components: [
        {
          id: "root",
          component: "FormFlow",
          action: { event: { name: "submit" } },
          children: { componentId: "step", path: "/steps" },
          steps: ["One", "Two"],
        },
        { id: "step", component: "Text", text: { path: "name" } },
      ],
    };
    expect(stored(templated).steps).toEqual([{ title: "One" }, { title: "Two" }]);
  });
});
