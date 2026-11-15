/**
 * The input verbs' parameters as the `nodes` tool reads them, for one action (`input_click` and the rest) and
 * for a list of them in one call (`input_steps`, private-repo/1p/plans/sidekick/sections/06-step-cost.md,
 * step 3).
 *
 * Everything here throws rather than substituting a default, and runs BEFORE anything is sent: a malformed
 * call, or one malformed step of a list, is refused before a `windows.list` has run on somebody's computer, and
 * never after a click has landed.
 */

import { GOAL_CAPS } from "../../browser/goal/limits.js";
import { LOCATE_FIND_MAX_CHARS } from "../../browser/locate/questions.js";
import { readStringParam } from "./common.js";
import {
  clickParams,
  dragParams,
  INPUT_CLICK_COMMAND,
  INPUT_DRAG_COMMAND,
  INPUT_KEY_COMMAND,
  INPUT_SCROLL_COMMAND,
  INPUT_TYPE_COMMAND,
  keyParams,
  readDragStroke,
  readElementFind,
  SIDEKICK_FIND_UNSUPPORTED,
  type SidekickElementFind,
  scrollParams,
  typeParams,
} from "./nodes-control.js";

/** The five input verbs, by the action name the model asks for them under. */
export const INPUT_ACTION_COMMANDS = {
  input_click: INPUT_CLICK_COMMAND,
  input_drag: INPUT_DRAG_COMMAND,
  input_type: INPUT_TYPE_COMMAND,
  input_key: INPUT_KEY_COMMAND,
  input_scroll: INPUT_SCROLL_COMMAND,
} as const;

export type InputAction = keyof typeof INPUT_ACTION_COMMANDS;

/**
 * What each input verb sends, built from the flattened parameters the model
 * filled in.
 *
 * Every one of these throws rather than substituting a default, and the caller
 * builds them BEFORE resolving the window, so a malformed call is refused
 * before a `windows.list` has run on somebody's computer. A `find` is passed in
 * so the same rules decide it: the element it will resolve to is merged in
 * afterwards, and every other thing the call has to be right about -- a type
 * with no text above all -- is still settled here.
 */
export function inputVerbParams(
  action: InputAction,
  params: Record<string, unknown>,
  find?: SidekickElementFind,
): Record<string, unknown> {
  const foreground = params.foreground === true;
  const element = readStringParam(params, "element");
  const button = readStringParam(params, "button");
  const capture = readStringParam(params, "capture");
  const number = (key: string) => {
    const raw = params[key];
    return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
  };
  // Only a type can replace; the companion refuses it on the other four, so it is refused here first.
  const replace = params.replace === true;
  if (replace && action !== "input_type") {
    throw new Error(`replace is only for typing (input_type, or a type step), not ${action}`);
  }
  if (capture && action !== "input_click" && action !== "input_drag") {
    throw new Error(`capture is for points, which only a click or a drag takes, not ${action}`);
  }
  const inCapture = capture ? { capture } : {};
  switch (action) {
    case "input_click":
      return clickParams({
        element,
        x: number("x"),
        y: number("y"),
        button,
        foreground,
        ...inCapture,
        ...(find ? { find } : {}),
      });
    case "input_drag":
      return dragParams({ ...readDragStroke(params), button, durationMs: number("durationMs"), ...inCapture });
    case "input_type":
      // The text is typed as given: a leading space is how " twice" gets
      // appended to "find proof" as a second word, so nothing trims it here.
      // An empty text is read as one, because a replace with it clears the field.
      return typeParams({
        text: readStringParam(params, "text", { trim: false, allowEmpty: true }),
        element,
        foreground,
        ...(replace ? { replace } : {}),
        ...(find ? { find } : {}),
      });
    case "input_key":
      return keyParams({ keys: readStringParam(params, "keys"), foreground });
    case "input_scroll":
      return scrollParams({ dx: number("dx"), dy: number("dy"), foreground });
  }
}

/** Steps one call may run: Frank's ruling for the browser's goal loop, 16 actions a call, holds here too. */
export const INPUT_STEPS_MAX = GOAL_CAPS.actions;

export const INPUT_STEP_KINDS = ["click", "type", "key", "scroll", "drag"] as const;
export type InputStepKind = (typeof INPUT_STEP_KINDS)[number];

const STEP_ACTIONS: Record<InputStepKind, InputAction> = {
  click: "input_click",
  type: "input_type",
  key: "input_key",
  scroll: "input_scroll",
  drag: "input_drag",
};

/**
 * What a step acts on: an element named in words (the locator picks it), an element named by its label the way
 * `find` has always worked, a token the agent holds, or the window itself (a key, a scroll, a click or a drag by
 * points).
 */
export type InputStepTarget =
  | { by: "words"; words: string }
  | { by: "label"; find: SidekickElementFind }
  | { by: "token"; token: string }
  | { by: "window" };

export type InputStep = {
  /** Its place in the list, from 0. */
  index: number;
  kind: InputStepKind;
  command: string;
  target: InputStepTarget;
  /** The verb's own params, checked; the element a find resolves to is merged in when the step runs. */
  verbParams: Record<string, unknown>;
  foreground: boolean;
};

/** A step's element named by find: in words, or by `{role, label}`. */
type FoundBy = Extract<InputStepTarget, { by: "words" | "label" }>;

/** The words a step names its element in, or `{role, label}`; a JSON object sent as text reads as the object. */
function readStepFind(raw: unknown, command: string, where: string): FoundBy | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  let value = raw;
  if (typeof raw === "string" && /^\s*\{[\s\S]*\}\s*$/.test(raw)) {
    try {
      value = JSON.parse(raw);
    } catch {
      value = raw;
    }
  }
  if (typeof value === "string") {
    const words = value.trim();
    if (!words) {
      throw new Error(`${where}: find says what to act on, in your own words`);
    }
    if (words.length > LOCATE_FIND_MAX_CHARS) {
      throw new Error(`${where}: find is at most ${LOCATE_FIND_MAX_CHARS} characters`);
    }
    return { by: "words", words };
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${where}: find takes words, like "the Save button", or {role, label}`);
  }
  const find = readElementFind({ find: value }, command);
  return find ? { by: "label", find } : undefined;
}

/** Whether a click or drag step names a point of the window, which a capture's pixels can stand for. */
function stepHasPoint(kind: InputStepKind, step: Record<string, unknown>): boolean {
  const given = (key: string) => step[key] !== undefined && step[key] !== null;
  if (kind === "click") {
    return given("x") || given("y");
  }
  return kind === "drag" && (given("from") || given("to") || given("dragPath"));
}

function readStep(
  raw: unknown,
  index: number,
  foregroundByDefault: boolean,
  captureByDefault: string | undefined,
): InputStep {
  const where = `input_steps steps[${index}]`;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`${where}: give an object with kind, and find or element`);
  }
  const step = raw as Record<string, unknown>;
  const kind = INPUT_STEP_KINDS.find((candidate) => candidate === step.kind);
  if (!kind) {
    throw new Error(`${where}: kind is ${INPUT_STEP_KINDS.slice(0, -1).join(", ")} or ${INPUT_STEP_KINDS.at(-1)}`);
  }
  const action = STEP_ACTIONS[kind];
  const command = INPUT_ACTION_COMMANDS[action];
  const element = readStringParam(step, "element");
  const named = step.find !== undefined && step.find !== null;
  if ((named || element) && (kind === "key" || kind === "scroll" || kind === "drag")) {
    throw new Error(`${where}: ${SIDEKICK_FIND_UNSUPPORTED[command]}`);
  }
  const found = readStepFind(step.find, command, where);
  if (found && element) {
    throw new Error(`${where}: give find or element, not both`);
  }
  const point = stepHasPoint(kind, step);
  if (kind === "click" && point && (found || element)) {
    throw new Error(`${where}: a click names its element with find or element, or a point with x and y: one of them`);
  }
  if (((kind === "click" && !point) || kind === "type") && !found && !element) {
    // Typing aimed at no element goes to whatever has the keyboard, which behind a dialog is the wrong field.
    throw new Error(`${where}: say what to act on: find, in your own words, or element, a token from ui_snapshot`);
  }
  // A replace never takes the foreground, so the call's own foreground does not reach one; the step's own does,
  // and is refused.
  const replaces = kind === "type" && step.replace === true;
  const foreground = typeof step.foreground === "boolean" ? step.foreground : replaces ? false : foregroundByDefault;
  // The builders only ask whether a find was given: the element it resolves to is merged in when the step runs.
  const asFind = found?.by === "label" ? found.find : found ? { label: found.words } : undefined;
  // The call's capture is every pointed step's unless the step names its own; a step by element ignores it.
  const capture = readStringParam(step, "capture") ?? (point ? captureByDefault : undefined);
  let verbParams: Record<string, unknown>;
  try {
    verbParams = inputVerbParams(action, { ...step, foreground, capture }, asFind);
  } catch (err) {
    throw new Error(`${where}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  const target: InputStepTarget = found ?? (element ? { by: "token", token: element } : { by: "window" });
  return { index, kind, command, target, verbParams, foreground };
}

/** The tokens a step carries: its element, or either end of a drag. */
export function stepTokens(step: InputStep): string[] {
  const ends = [step.verbParams.from, step.verbParams.to].flatMap((end) => {
    const token = (end as { element?: unknown } | undefined)?.element;
    return typeof token === "string" ? [token] : [];
  });
  return step.target.by === "token" ? [step.target.token, ...ends] : ends;
}

/** The key an Enter is, in the spellings a companion takes: `enter`, `return`, `numpad enter`, `kp_enter`. */
const ENTER_KEYS = new Set([
  "enter",
  "return",
  "numpadenter",
  "numpadreturn",
  "kpenter",
  "kpreturn",
  "keypadenter",
  "keypadreturn",
  "numenter",
  "numreturn",
]);

/**
 * Whether a step may send what the window holds: an Enter key (alone or with modifiers, so `ctrl+enter` and
 * `cmd+enter` too), or typed text with a line break, which presses Enter in a field. Read from the step alone, so
 * it needs no model. A step that does it is held to the rule of a committing click: the last step of a list.
 *
 * A replace with a line break counts too: the rule reads the step, not the field, and whether a field takes a line
 * break as part of its value or as the Return that submits it is not something the step can say.
 */
export function stepMaySubmit(step: InputStep): boolean {
  if (step.kind === "key") {
    const keys = step.verbParams.keys;
    const last = (typeof keys === "string" ? keys : "")
      .toLowerCase()
      .split(/[+,\s-]+/)
      .filter(Boolean)
      .at(-1);
    return ENTER_KEYS.has((last ?? "").replace(/_/g, ""));
  }
  const text = step.verbParams.text;
  return step.kind === "type" && typeof text === "string" && /[\r\n]/.test(text);
}

/** The fields one action carries that a list carries per step instead. */
const PER_STEP_FIELDS = [
  "element",
  "find",
  "text",
  "keys",
  "dx",
  "dy",
  "x",
  "y",
  "button",
  "from",
  "to",
  "fromElement",
  "toElement",
  "dragPath",
  "durationMs",
  "replace",
] as const;

/**
 * The steps of an `input_steps` call, every one checked before anything is sent.
 *
 * A token belongs to the snapshot it came from, and a step named by `find` reads the window again, which makes
 * every token of the agent's snapshot stale. So a step by token after one by find is refused here rather than
 * met as a stale token halfway through the list.
 */
export function readInputSteps(params: Record<string, unknown>): InputStep[] {
  const raw = params.steps;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > INPUT_STEPS_MAX) {
    throw new Error(`input_steps: steps takes 1 to ${INPUT_STEPS_MAX} steps`);
  }
  const stray = PER_STEP_FIELDS.find((key) => params[key] !== undefined && params[key] !== null);
  if (stray) {
    throw new Error(`input_steps: ${stray} goes inside each step, not beside steps`);
  }
  const capture = readStringParam(params, "capture");
  const steps = raw.map((step, index) => readStep(step, index, params.foreground === true, capture));
  const submits = steps.find((step) => step.index < steps.length - 1 && stepMaySubmit(step));
  if (submits) {
    throw new Error(
      `input_steps steps[${submits.index}]: ${submits.kind === "key" ? "this Enter key" : "typing a line break"} can submit the window, so it may only be the last step: make it the last step, or send it on its own`,
    );
  }
  const firstFind = steps.find((step) => step.target.by === "words" || step.target.by === "label");
  for (const step of steps) {
    if (firstFind && step.index > firstFind.index && stepTokens(step).length > 0) {
      throw new Error(
        `input_steps steps[${step.index}]: a token from your last ui_snapshot is stale once steps[${firstFind.index}]'s find reads the window again; name this element with find too, or put this step first`,
      );
    }
  }
  return steps;
}
