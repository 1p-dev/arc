/**
 * The Sidekick element verbs as the `nodes` tool sees them: `ui.snapshot`,
 * `ui.verify` and the five input verbs they feed.
 *
 * They are two tools, not one. `ui.snapshot` and `ui.verify` read the screen
 * through the accessibility tree and change nothing, so they belong to See the
 * screen and Observe only admits them (ruling 2026-09-07); the five input verbs
 * are Act on the screen and need Change things. They share a module because
 * they share the element table, not because they share a gate.
 *
 * The wire shapes belong to the companion, and which access mode admits each
 * verb belongs to `infra/sidekick-contract.ts`. This module is the reading of what
 * comes back, the params that go out, and the words a refusal reaches the model
 * in -- the same split `nodes-screen-capture.ts` holds for the other three
 * seeing verbs, and it borrows that module's refusal wording for the codes both
 * halves share.
 *
 * Parsing is tolerant in one direction only: a missing field becomes an absence
 * the result text can state honestly, never a substituted default. A snapshot
 * with no `token` on a row would have the model act on an element it cannot
 * name, and an action document with no `effect` would have the tool report a
 * click nobody confirmed.
 *
 * The one rule that governs everything here: a delivered action is not a
 * verified one. Cua confirms a value written through an element and little
 * else on Windows, so a click, a key and a scroll come back `unverifiable` by
 * contract -- delivered, not proven. Those read as successes that say so and
 * name the next move (`ui.verify`, or another snapshot); only `suspected_noop`
 * and `refused` are refusals. An action reported as done when nothing happened
 * is the failure this module exists to stop.
 *
 * Since 2026-09-17 an action can carry its own next move: a check and a
 * snapshot, run on the computer and returned in one result, the way
 * Playwright's MCP server and computer-use hand back the new state with every
 * action. The rule above is unchanged -- the check is what proves it, and a
 * check that could not be run leaves the action delivered and unproven -- but
 * the proving no longer costs two more model turns. `describeSidekickStep` is the
 * whole of that composition's wording.
 *
 * The same day, and for the same reason, an action can name its element rather
 * than hold a token for it: `find` is a label, the tool looks it up, and the
 * rule that governs THAT is one match or nothing is sent. A token belongs to
 * one snapshot, so an agent that has not just looked cannot have one, and the
 * lookup is the snapshot it would have made anyway.
 */

import { asBoolean, asNumber, asRecord, asString } from "../../cli/nodes-media-utils.js";
import { SIDEKICK_VERBS_BY_TOOL } from "../../infra/sidekick-contract.js";
import { sidekickModeNeededFor } from "../../infra/sidekick-mode.js";
import {
  asId,
  sidekickCodeInMessage,
  sidekickDetailInMessage,
  sidekickRefusalCode,
  sidekickRefusalTool,
  sidekickScreenFailureText,
  UNDECLARED_COMPUTER_PREFIX,
} from "./nodes-screen-capture.js";

/**
 * The verbs come from the contract, not from a second spelling of them here.
 * `screenVerb` and `actVerb` accept only a name the contract's See the screen
 * and Act on the screen lists carry, so a verb renamed, dropped or moved
 * between the two is a compile error in this file rather than a `node command
 * not allowed` on somebody's computer.
 */
type ScreenVerb = (typeof SIDEKICK_VERBS_BY_TOOL.screen)[number];
type ActVerb = (typeof SIDEKICK_VERBS_BY_TOOL.act)[number];
const screenVerb = <T extends ScreenVerb>(verb: T): T => verb;
const actVerb = <T extends ActVerb>(verb: T): T => verb;

export const UI_SNAPSHOT_COMMAND = screenVerb("ui.snapshot");
export const UI_VERIFY_COMMAND = screenVerb("ui.verify");
export const INPUT_CLICK_COMMAND = actVerb("input.click");
export const INPUT_TYPE_COMMAND = actVerb("input.type");
export const INPUT_KEY_COMMAND = actVerb("input.key");
export const INPUT_SCROLL_COMMAND = actVerb("input.scroll");
export const INPUT_DRAG_COMMAND = actVerb("input.drag");

/**
 * The lowest access mode that admits each verb, in the connection page's own
 * words: Observe only for the two that read a window, Change things for the
 * five that act on it. Derived from the contract, so a verb that moves between
 * the seeing set and the acting set takes its refusal with it.
 */
export const SIDEKICK_CONTROL_MODE_NEEDED: Record<string, string> = sidekickModeNeededFor([
  UI_SNAPSHOT_COMMAND,
  UI_VERIFY_COMMAND,
  INPUT_CLICK_COMMAND,
  INPUT_TYPE_COMMAND,
  INPUT_KEY_COMMAND,
  INPUT_SCROLL_COMMAND,
  INPUT_DRAG_COMMAND,
]);

/**
 * What a verb is called when telling somebody their computer does not do it.
 *
 * A companion advertises every verb whatever mode it is in, so a missing one is
 * an older Sidekick that shipped before these verbs existed -- for which the
 * useful sentence names the capability, not the wire verb.
 */
export const SIDEKICK_CONTROL_CAPABILITY_LABEL: Record<string, string> = {
  [UI_SNAPSHOT_COMMAND]: "reading the elements of a window",
  [UI_VERIFY_COMMAND]: "checking what a window shows",
  [INPUT_CLICK_COMMAND]: "clicking, typing and scrolling",
  [INPUT_TYPE_COMMAND]: "clicking, typing and scrolling",
  [INPUT_KEY_COMMAND]: "clicking, typing and scrolling",
  [INPUT_SCROLL_COMMAND]: "clicking, typing and scrolling",
  // Its own label, not the click's: an owner told their computer cannot click
  // would go looking at a mode that is already right. Every companion serving
  // the other four can be one that does not drag.
  [INPUT_DRAG_COMMAND]: "dragging and drawing",
};

/**
 * The whole sentence, for a verb whose absence has a next move worth naming.
 *
 * `ui.verify` is the one verb here a companion can lack while everything around
 * it works: `ui.snapshot` shipped first, so a computer answers a snapshot and
 * then says it cannot verify, seconds apart. The generic sentence read as a
 * contradiction -- both verbs shared one label, so the model was told it could
 * not read the elements of a window it had just read -- and it offered no way
 * forward. This one names the wire verb (the thing an owner checks the
 * companion's version against), drops "or a headless node" (a headless node
 * does not answer `ui.snapshot` either), and names the two verbs that do the
 * same job by other means.
 *
 * The gate stays `undeclaredCommandMessage`: a node that declared nothing at
 * all is not denying anything, and this map replaces the sentence, never the
 * decision to say it.
 *
 * The head is the shared `UNDECLARED_COMPUTER_PREFIX` rather than its own copy
 * of those words, because `pickSidekickComputer` re-heads these sentences with the
 * name of the computer it chose. A sentence that started differently would
 * reach that reader with two heads or none.
 */
export const SIDEKICK_CONTROL_UNDECLARED_MESSAGE: Record<string, string> = {
  [UI_VERIFY_COMMAND]:
    `${UNDECLARED_COMPUTER_PREFIX}${SIDEKICK_CONTROL_CAPABILITY_LABEL[UI_VERIFY_COMMAND]} (${UI_VERIFY_COMMAND}); ` +
    "it may be an older Sidekick; confirm with ui_snapshot or screen_capture instead",
};

/** The buttons `input.click` and `input.drag` hold down. */
export const SIDEKICK_CLICK_BUTTONS = ["left", "right", "middle"] as const;

/** How many snapshot rows reach the model when the call names no `maxElements`. */
export const MAX_SNAPSHOT_ROWS = 60;

/**
 * The most rows a snapshot shows however many `maxElements` asks for, and the most elements it asks the computer
 * for: a window's worth for a model to read, and well under what a companion sends (5000).
 */
export const SNAPSHOT_ROWS_CEILING = 300;

/** The rows a snapshot shows for the `maxElements` a call asked for: 60 by default, at most the ceiling. */
export function snapshotRowsFor(maxElements: number | undefined): number {
  if (maxElements === undefined || !Number.isFinite(maxElements)) {
    return MAX_SNAPSHOT_ROWS;
  }
  return Math.min(SNAPSHOT_ROWS_CEILING, Math.max(1, Math.floor(maxElements)));
}

/**
 * How many elements the lookup behind `find` asks the computer for.
 *
 * Deliberately far above the two caps a snapshot states, and unrelated to them:
 * those are about how much a model has to read, and nobody reads this one --
 * the tool filters it down to a single row. The wrong answer here is "nothing
 * matched" about a control that was on the screen and arrived past the cap, so
 * the number sits well above any one window's worth of elements sharing a
 * label.
 */
export const SIDEKICK_FIND_MAX_ELEMENTS = 500;

/** How many candidates a `find` refusal names before it counts the rest. */
export const MAX_FIND_CANDIDATE_ROWS = 10;

/** Longer than this and a value is counted rather than quoted in the table. */
const MAX_TABLE_VALUE_CHARS = 40;

export type SidekickElement = {
  token: string;
  index?: number;
  role?: string;
  label?: string;
  value?: string;
  enabled?: boolean;
  depth?: number;
  parentIndex?: number;
};

export type SidekickSnapshotWindow = {
  id: string;
  title?: string;
  process?: string;
  focused?: boolean;
};

export type SidekickUiSnapshot = {
  window: SidekickSnapshotWindow;
  snapshotId: string;
  elements: SidekickElement[];
  totalElementCount?: number;
};

function parseSnapshotWindow(value: unknown): SidekickSnapshotWindow | undefined {
  const obj = asRecord(value);
  const id = asId(obj.id);
  if (!id) {
    return undefined;
  }
  const title = asString(obj.title)?.trim();
  const process = asString(obj.process)?.trim();
  const focused = asBoolean(obj.focused);
  return {
    id,
    ...(title ? { title } : {}),
    ...(process ? { process } : {}),
    ...(focused === undefined ? {} : { focused }),
  };
}

/**
 * A row with no token is dropped rather than numbered, because the token is the
 * only handle an input verb takes: a row the model cannot act on is noise in a
 * table it is reading in order to act.
 */
function parseElement(value: unknown): SidekickElement | undefined {
  const obj = asRecord(value);
  const token = asString(obj.token)?.trim();
  if (!token) {
    return undefined;
  }
  const index = asNumber(obj.index);
  const role = asString(obj.role)?.trim();
  const label = asString(obj.label)?.trim();
  const value_ = asString(obj.value);
  const enabled = asBoolean(obj.enabled);
  const depth = asNumber(obj.depth);
  const parentIndex = asNumber(obj.parentIndex);
  return {
    token,
    ...(index === undefined ? {} : { index }),
    ...(role ? { role } : {}),
    ...(label ? { label } : {}),
    ...(value_ === undefined ? {} : { value: value_ }),
    ...(enabled === undefined ? {} : { enabled }),
    ...(depth === undefined ? {} : { depth }),
    ...(parentIndex === undefined ? {} : { parentIndex }),
  };
}

export function parseUiSnapshotPayload(value: unknown): SidekickUiSnapshot {
  const obj = asRecord(value);
  const window = parseSnapshotWindow(obj.window);
  const snapshotId = asString(obj.snapshotId)?.trim();
  if (!window || !snapshotId || !Array.isArray(obj.elements)) {
    throw new Error("invalid ui.snapshot payload");
  }
  const elements: SidekickElement[] = [];
  for (const row of obj.elements) {
    const element = parseElement(row);
    if (element) {
      elements.push(element);
    }
  }
  const totalElementCount = asNumber(obj.totalElementCount);
  return {
    window,
    snapshotId,
    elements,
    ...(totalElementCount === undefined ? {} : { totalElementCount }),
  };
}

/** A label or value on one line, so a cell cannot break the table it sits in. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * A whole document read out of a text editor is a value, and printing it turns
 * a table into a transcript. The count is the honest short form: it says there
 * is a value and how big it is, and the model asks for the field itself if it
 * wants it.
 */
function tableValue(value: string | undefined): string {
  if (value === undefined) {
    return "";
  }
  const flat = oneLine(value);
  if (!flat) {
    return "";
  }
  return flat.length <= MAX_TABLE_VALUE_CHARS ? flat : `(${flat.length} chars)`;
}

function renderTable(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const widths = headers.map((header, column) =>
    rows.reduce((width, row) => Math.max(width, (row[column] ?? "").length), header.length),
  );
  const line = (cells: readonly string[]) =>
    cells
      .map((cell, column) => cell.padEnd(widths[column] ?? 0))
      .join("  ")
      .trimEnd();
  return [line(headers), ...rows.map(line)].join("\n");
}

function describeSnapshotWindow(window: SidekickSnapshotWindow): string {
  return [`window ${window.id}`, window.title ? `"${window.title}"` : "", window.process ? `(${window.process})` : ""]
    .filter(Boolean)
    .join(" ");
}

/**
 * The snapshot as the model reads it: one header line saying what was looked at
 * and how much of it is here, then the element table.
 *
 * Two caps can bite, and both are stated. The companion's `maxElements` decides
 * how many elements crossed the wire, and `maxRows` (the call's `maxElements`, 60
 * by default, at most `SNAPSHOT_ROWS_CEILING`) decides how many reach the
 * transcript. A silent cap would have the model conclude a control it cannot see
 * is not on the screen, and the hint offers `maxElements` only while it can still
 * show more.
 */
export function describeUiSnapshot(snapshot: SidekickUiSnapshot, maxRows: number = MAX_SNAPSHOT_ROWS): string {
  const returned = snapshot.elements.length;
  const total = snapshot.totalElementCount;
  const inWindow = total !== undefined && total > returned ? total : returned;
  const rows = snapshot.elements.slice(0, Math.max(0, maxRows));
  const target = `${describeSnapshotWindow(snapshot.window)}, snapshot ${snapshot.snapshotId}`;
  const header =
    rows.length === inWindow
      ? `${target}: ${inWindow} element${inWindow === 1 ? "" : "s"}.`
      : `${target}: showing ${rows.length} of ${inWindow} elements; pass query to narrow it${maxRows < SNAPSHOT_ROWS_CEILING ? `, or maxElements (up to ${SNAPSHOT_ROWS_CEILING}) to see more` : ""}.`;
  if (rows.length === 0) {
    return `${header} Nothing matched.`;
  }
  const table = renderTable(
    ["index", "role", "label", "value", "token"],
    rows.map((element) => [
      element.index === undefined ? "" : String(element.index),
      element.role ?? "",
      oneLine(element.label ?? ""),
      tableValue(element.value),
      element.token,
    ]),
  );
  return `${header}\n\n${table}`;
}

/**
 * An element named the way the person at the computer would name it, in place
 * of a token.
 *
 * `label` is the whole of what is usually needed; `role` is there for the
 * windows where one word labels several controls, and it is the computer's own
 * role name -- Windows and a Mac do not spell them the same, which is why the
 * snapshot table carries the spelling rather than this module holding a list.
 *
 * Either one alone is a whole find. A Mac text area has no stable label to name
 * it by, because its label IS its text (TextEdit's AXTextArea reports label and
 * value both "finding two", so the name changes as the typing does), while its
 * role is the only one of its kind in the window. `readElementFind` is what
 * keeps a find from arriving empty.
 */
export type SidekickElementFind = { role?: string; label?: string };

/**
 * What the three verbs that cannot take `find` take instead.
 *
 * `input_key` and `input_scroll` act on the window as a whole, so there is no
 * element to name, and a drag names two ends at once, which one label cannot
 * say. Telling a model its parameter was wrong costs a turn to guess again;
 * telling it what this verb addresses costs none.
 */
export const SIDEKICK_FIND_UNSUPPORTED: Record<string, string> = {
  [INPUT_KEY_COMMAND]: "input_key presses keys at the window, so there is no element to find; pass keys instead",
  [INPUT_SCROLL_COMMAND]: "input_scroll scrolls the window, so there is no element to find; pass dx or dy instead",
  [INPUT_DRAG_COMMAND]:
    "input_drag has two ends, which one label cannot name; pass from and to in window pixels, or fromElement and toElement with tokens from ui_snapshot",
};

/**
 * The `find` parameter as it arrives from the model, or nothing.
 *
 * Read before the window is resolved, like every other input parameter, so a
 * verb that does not take it is refused before a `windows.list` has run on
 * somebody's computer.
 */
export function readElementFind(params: Record<string, unknown>, command: string): SidekickElementFind | undefined {
  const raw = params.find;
  if (raw === undefined || raw === null) {
    return undefined;
  }
  const unsupported = SIDEKICK_FIND_UNSUPPORTED[command];
  if (unsupported) {
    throw new Error(unsupported);
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error('find takes an object, like {role: "Button", label: "Save"}');
  }
  const obj = raw as Record<string, unknown>;
  const label = asString(obj.label)?.trim();
  const role = asString(obj.role)?.trim();
  if (!label && !role) {
    throw new Error(
      "find needs a label, a role, or both: the words on the element as the window shows them, or its kind",
    );
  }
  return { ...(label ? { label } : {}), ...(role ? { role } : {}) };
}

/** Two names for the same thing, compared the way the accessibility tree is. */
function sameText(value: string | undefined, wanted: string): boolean {
  return (value ?? "").trim().toLowerCase() === wanted.trim().toLowerCase();
}

/**
 * The rows a `find` means, out of everything the lookup returned.
 *
 * The companion's `query` sends the matching elements AND their ancestors, so
 * the window itself comes back whenever anything inside it matched. Filtering
 * again here is what keeps a click off the window when it was asked for a
 * button in it. The role is compared whole rather than as a substring, because
 * `Button` and `button` are one control type while `Button` and `ButtonBar` are
 * two.
 *
 * A find with no label asks about the role alone, so every row of that role
 * matches and the one-match rule below decides whether the role was unique
 * enough to act on.
 */
export function findElementMatches(elements: readonly SidekickElement[], find: SidekickElementFind): SidekickElement[] {
  const wanted = find.label?.trim().toLowerCase();
  return elements.filter((element) => {
    if (find.role !== undefined && !sameText(element.role, find.role)) {
      return false;
    }
    return wanted === undefined || (element.label ?? "").trim().toLowerCase().includes(wanted);
  });
}

/**
 * The one row to act on, or nothing.
 *
 * An exact label beats a substring, so "Save" lands on Save in a window that
 * also holds Save as. Anything else with more than one answer is a refusal:
 * guessing here presses a button nobody chose, on somebody's own computer.
 *
 * A find naming only a role has nothing to be exact about, so it comes down to
 * the one rule that is always true: one row of that role is the element, and
 * several are the ambiguity the caller is shown.
 */
export function pickFoundElement(
  matches: readonly SidekickElement[],
  find: SidekickElementFind,
): SidekickElement | undefined {
  const label = find.label;
  if (label !== undefined) {
    const exact = matches.filter((element) => sameText(element.label, label));
    if (exact.length === 1) {
      return exact[0];
    }
  }
  return matches.length === 1 ? matches[0] : undefined;
}

/** A find in the words a result or a refusal names it in. */
export function describeElementFind(find: SidekickElementFind): string {
  return [find.role ?? "", find.label === undefined ? "" : `"${find.label}"`].filter(Boolean).join(" ");
}

/** The element a find resolved to, token and all, so the agent can reuse it. */
export function describeFoundElement(element: SidekickElement): string {
  const named = [element.role ?? "", element.label ? `"${oneLine(element.label)}"` : ""].filter(Boolean).join(" ");
  return `found ${named || "the element"} (${element.token})`;
}

/** Role, label and the token: what `find` takes, plus the handle it wanted. */
function findRowTable(rows: readonly SidekickElement[]): string {
  return renderTable(
    ["role", "label", "token"],
    rows.map((element) => [element.role ?? "", oneLine(element.label ?? ""), element.token]),
  );
}

function cappedFindRows(rows: readonly SidekickElement[]): { table: string; rest: number } {
  const shown = rows.slice(0, MAX_FIND_CANDIDATE_ROWS);
  return { table: findRowTable(shown), rest: rows.length - shown.length };
}

/**
 * Nothing matched, so nothing was sent.
 *
 * What the lookup DID return is the useful half of this refusal: a label the
 * model half remembered, or a control the window spells its own way, is one
 * glance from being right, and another turn spent on a bare "not found" buys
 * nothing. The cap that may have hidden the row is stated for the same reason
 * `describeUiSnapshot` states its two -- a silent cap has the model conclude a
 * control it cannot see is not on the screen.
 */
export function sidekickFindNoMatchText(params: { find: SidekickElementFind; snapshot: SidekickUiSnapshot }): string {
  const { find, snapshot } = params;
  const rows = snapshot.elements;
  const head = `nothing matched find ${describeElementFind(find)} in ${describeSnapshotWindow(snapshot.window)}, so nothing was sent.`;
  if (rows.length === 0) {
    return `${head} The lookup returned no elements at all; ui_snapshot the window to see what it holds.`;
  }
  const { table, rest } = cappedFindRows(rows);
  const more = rest > 0 ? `, of which these ${MAX_FIND_CANDIDATE_ROWS}` : "";
  const capped =
    rows.length >= SIDEKICK_FIND_MAX_ELEMENTS
      ? ` The computer sent the ${SIDEKICK_FIND_MAX_ELEMENTS} elements this lookup asks for and stopped, so there may be more it did not send.`
      : "";
  return (
    `${head} The lookup returned ${rows.length} element${rows.length === 1 ? "" : "s"}${more}:\n\n${table}\n\n` +
    `Act by element with one of those tokens, or ui_snapshot the window to read the rest.${capped}`
  );
}

/**
 * Several matched, so nothing was sent.
 *
 * The candidates come back with their tokens, so the next call names the one it
 * means exactly rather than paying for another lookup and meeting the same
 * ambiguity. Narrowing advice comes last because picking a token is the cheaper
 * of the two moves, and it names what this find is missing: a role-only find
 * cannot be given a longer label it never had.
 */
export function sidekickFindSeveralText(params: {
  find: SidekickElementFind;
  matches: readonly SidekickElement[];
}): string {
  const { find, matches } = params;
  const { table, rest } = cappedFindRows(matches);
  const narrower = find.label === undefined ? "a label narrows it." : "a longer label, or a role, narrows it.";
  const more = rest > 0 ? `\n\n${rest} more matched; ${narrower}` : "";
  return (
    `find ${describeElementFind(find)} matched ${matches.length} elements, so nothing was sent. ` +
    `Pass element with the token of the one you mean:\n\n${table}${more}`
  );
}

export type SidekickActionTarget = {
  kind: string;
  id?: string;
  title?: string;
  element?: string;
};

export type SidekickActionResult = {
  action: string;
  effect: string;
  route?: string;
  mode?: string;
  target?: SidekickActionTarget;
  evidence?: string;
  pointerMoved?: boolean;
  acquired?: boolean;
};

function parseActionTarget(value: unknown): SidekickActionTarget | undefined {
  const obj = asRecord(value);
  const kind = asString(obj.kind)?.trim();
  const id = asId(obj.id);
  const title = asString(obj.title)?.trim();
  const element = asString(obj.element)?.trim();
  if (!kind && !id && !title && !element) {
    return undefined;
  }
  return {
    kind: kind || "window",
    ...(id ? { id } : {}),
    ...(title ? { title } : {}),
    ...(element ? { element } : {}),
  };
}

export function parseSidekickActionPayload(value: unknown): SidekickActionResult {
  const obj = asRecord(value);
  const action = asString(obj.action)?.trim();
  const effect = asString(obj.effect)?.trim();
  if (!action || !effect) {
    throw new Error("invalid input action payload");
  }
  const route = asString(obj.route)?.trim();
  const mode = asString(obj.mode)?.trim();
  const evidence = asString(obj.evidence)?.trim();
  const pointerMoved = asBoolean(obj.pointerMoved);
  const acquired = asBoolean(obj.acquired);
  return {
    action,
    effect,
    ...(route ? { route } : {}),
    ...(mode ? { mode } : {}),
    ...(parseActionTarget(obj.target) ? { target: parseActionTarget(obj.target) } : {}),
    ...(evidence ? { evidence } : {}),
    ...(pointerMoved === undefined ? {} : { pointerMoved }),
    ...(acquired === undefined ? {} : { acquired }),
  };
}

function describeActionTarget(target: SidekickActionTarget | undefined): string {
  if (!target) {
    return "the window";
  }
  return [
    `${target.kind}${target.id ? ` ${target.id}` : ""}`,
    target.title ? `"${target.title}"` : "",
    target.element ? `(element ${target.element})` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/** `confirmed` is proven; these two are delivered and not yet proven. */
export const SIDEKICK_CONFIRMED_EFFECT = "confirmed";
export const SIDEKICK_DELIVERED_EFFECTS = [SIDEKICK_CONFIRMED_EFFECT, "unverifiable", "partial"] as const;

/**
 * What an action did, with no terminator, so a step can carry on the same line
 * with the check that followed it.
 *
 * `pointerMoved` is omitted rather than read as false when the computer did not
 * send it: whether somebody's mouse moved is not a thing to guess at.
 */
function sidekickActionClauses(result: SidekickActionResult): string {
  const proven = result.effect.toLowerCase() === SIDEKICK_CONFIRMED_EFFECT;
  const route = result.route ? ` via ${result.route}` : "";
  const head = proven ? `${result.action} confirmed${route}` : `${result.action} delivered${route} (${result.effect})`;
  const clauses: string[] = [`${head} on ${describeActionTarget(result.target)}`];
  if (result.mode) {
    clauses.push(result.mode);
  }
  if (result.pointerMoved !== undefined) {
    clauses.push(result.pointerMoved ? "the pointer moved" : "the pointer did not move");
  }
  if (result.evidence) {
    clauses.push(`evidence ${result.evidence}`);
  }
  if (result.acquired) {
    clauses.push("took the foreground");
  }
  return clauses.join(", ");
}

/**
 * The one line an action comes back as: what was done, over which route,
 * whether the person watching saw the pointer jump, and -- when the computer
 * could not prove the action landed -- what to do about that.
 *
 * `unverifiable` is the ordinary answer on Windows, not a failure: Cua only
 * confirms a value written through an element, so a click, a key and a scroll
 * are delivered and unproven by contract, and the next snapshot is what
 * decides. The line says "delivered", never "done", and names the two verbs
 * that can settle it, because an agent that reads an unverifiable click as a
 * click carries on down a branch that never happened.
 *
 * `followUpAsked` drops that closing hint, and only that: the call asked for
 * the looking, so telling it to go and look is telling it to repeat the round
 * trip it just paid for. Whether the looking happened is the step's own
 * sentences to say.
 */
export function describeSidekickAction(result: SidekickActionResult, options?: { followUpAsked?: boolean }): string {
  const proven = result.effect.toLowerCase() === SIDEKICK_CONFIRMED_EFFECT;
  const line = sidekickActionClauses(result);
  return proven || options?.followUpAsked
    ? `${line}.`
    : `${line}; verify with ui_verify or ui_snapshot before relying on it.`;
}

/**
 * An action document that says nothing was delivered.
 *
 * The companion answers `suspected_noop` and `refused` with a refusal code of
 * its own, so this should never fire; it fires anyway, because the alternative
 * is a tool that reports a click that never happened as one that did.
 */
export function sidekickUndeliveredActionText(result: SidekickActionResult): string | null {
  const effect = result.effect.toLowerCase();
  if (SIDEKICK_DELIVERED_EFFECTS.some((delivered) => delivered === effect)) {
    return null;
  }
  const detail = [result.effect, result.route ? `over ${result.route}` : "", result.evidence ?? ""]
    .filter(Boolean)
    .join(", ");
  return sidekickControlFailureText({ code: "SIDEKICK_ACTION_UNVERIFIED", message: detail });
}

/**
 * `ui.verify` is the answer to "did that click do anything?".
 *
 * A snapshot answers it too, and costs a table of every element in the window;
 * a verify asks one question and comes back with one word, which is what an
 * agent checking its own work usually wants. `unknown` is a real third answer
 * and is not folded into `unsatisfied`: the computer could not tell, which is
 * a reason to look rather than a reason to conclude nothing happened.
 */
export const SIDEKICK_VERIFY_STATUSES = ["satisfied", "unsatisfied", "unknown"] as const;
export type SidekickVerifyStatus = (typeof SIDEKICK_VERIFY_STATUSES)[number];

export type SidekickVerifyResult = { status: SidekickVerifyStatus; reason?: string };

export function parseSidekickVerifyPayload(value: unknown): SidekickVerifyResult {
  const obj = asRecord(value);
  const status = asString(obj.status)?.trim().toLowerCase();
  const known = SIDEKICK_VERIFY_STATUSES.find((candidate) => candidate === status);
  if (!known) {
    throw new Error("invalid ui.verify payload");
  }
  const reason = asString(obj.reason)?.trim();
  return { status: known, ...(reason ? { reason } : {}) };
}

/**
 * The predicate kinds `ui.verify` takes, and the shape they travel in:
 * `{kind, role?, label?, value?}`. `label` matches the way `ui.snapshot`'s
 * `query` does -- the element whose label contains it -- so one spelling of
 * "find the element" serves both verbs.
 */
export type SidekickVerifyPredicate = {
  kind: "window_exists" | "element_exists" | "element_value_equals" | "element_enabled" | "element_selected";
  role?: string;
  label?: string;
  value?: string;
};

export type SidekickElementMatch = { role?: string; label?: string };

/**
 * One predicate per call. Two would need an answer per predicate, and a single
 * `satisfied` covering both is exactly the ambiguity a verify exists to remove.
 */
export function verifyPredicate(params: {
  exists?: SidekickElementMatch;
  valueEquals?: SidekickElementMatch & { value?: string };
  enabled?: SidekickElementMatch;
  selected?: SidekickElementMatch;
}): SidekickVerifyPredicate {
  const asked: Array<{ kind: SidekickVerifyPredicate["kind"]; match: SidekickElementMatch & { value?: string } }> = [];
  if (params.exists) {
    asked.push({ kind: "element_exists", match: params.exists });
  }
  if (params.valueEquals) {
    asked.push({ kind: "element_value_equals", match: params.valueEquals });
  }
  if (params.enabled) {
    asked.push({ kind: "element_enabled", match: params.enabled });
  }
  if (params.selected) {
    asked.push({ kind: "element_selected", match: params.selected });
  }
  if (asked.length > 1) {
    throw new Error("ui_verify takes one of exists, valueEquals, enabled or selected, not several");
  }
  const only = asked[0];
  if (!only) {
    return { kind: "window_exists" };
  }
  const role = only.match.role?.trim();
  const label = only.match.label?.trim();
  if (!role && !label) {
    throw new Error("ui_verify needs role or label to say which element it means");
  }
  const value = only.match.value;
  if (only.kind === "element_value_equals" && value === undefined) {
    throw new Error("ui_verify valueEquals needs the value to compare against");
  }
  return {
    kind: only.kind,
    ...(role ? { role } : {}),
    ...(label ? { label } : {}),
    ...(only.kind === "element_value_equals" && value !== undefined ? { value } : {}),
  };
}

export function verifyParams(params: {
  predicate: SidekickVerifyPredicate;
  timeoutMs?: number;
}): Record<string, unknown> {
  return {
    predicate: params.predicate,
    ...(params.timeoutMs === undefined ? {} : { timeoutMs: params.timeoutMs }),
  };
}

/**
 * One of the four predicate parameters as it arrives from the model: an object
 * or nothing. A string where an object belongs is a mistake worth naming, not a
 * predicate to invent.
 */
export function readVerifyMatch(
  params: Record<string, unknown>,
  key: string,
): (SidekickElementMatch & { value?: string }) | undefined {
  const raw = params[key];
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`ui_verify ${key} takes an object, like {role: "Button", label: "Save"}`);
  }
  const obj = raw as Record<string, unknown>;
  const role = asString(obj.role)?.trim();
  const label = asString(obj.label)?.trim();
  const value = asString(obj.value);
  return {
    ...(role ? { role } : {}),
    ...(label ? { label } : {}),
    ...(value === undefined ? {} : { value }),
  };
}

/** The element a predicate names, as `Button "Save"`. */
function predicateElement(predicate: SidekickVerifyPredicate): string {
  return [predicate.role, predicate.label ? `"${predicate.label}"` : ""].filter(Boolean).join(" ") || "element";
}

/** The predicate in the words somebody reading the result would use. */
export function describeVerifyPredicate(predicate: SidekickVerifyPredicate): string {
  const element = predicateElement(predicate);
  switch (predicate.kind) {
    case "window_exists":
      return "the window is open";
    case "element_exists":
      return `${element} is there`;
    case "element_value_equals":
      return `${element} reads "${predicate.value ?? ""}"`;
    case "element_enabled":
      return `${element} is enabled`;
    case "element_selected":
      return `${element} is selected`;
  }
}

/**
 * The verify as one line, and the only line in this module that may state an
 * action worked. `unsatisfied` and `unknown` both end in "look", never in
 * "try again": pressing the same button twice is how an agent doubles an
 * action that did land.
 *
 * `snapshotFollows` says the looking is already in this result, so the line
 * points at the table below instead of sending the agent off for a snapshot it
 * is holding -- which would cost the model turn the composed step exists to
 * save.
 */
export function describeSidekickVerify(
  result: SidekickVerifyResult,
  predicate: SidekickVerifyPredicate,
  options?: { snapshotFollows?: boolean },
): string {
  const asked = describeVerifyPredicate(predicate);
  const reason = result.reason ? ` (${result.reason})` : "";
  const look = options?.snapshotFollows
    ? "the snapshot below is what is there"
    : "snapshot the window to see what is there";
  switch (result.status) {
    case "satisfied":
      return `satisfied: ${asked}${reason}.`;
    case "unsatisfied":
      // A selector that matches nothing is a decided `unsatisfied` only for `element_exists`, which is then the
      // whole answer: nothing is there by that role and label, which is either the action not having worked or
      // the element being named differently.
      return predicate.kind === "element_exists"
        ? `not satisfied: nothing in the window matches ${predicateElement(predicate)}${reason}; the action has not taken effect or it is named differently, ${look}.`
        : `not satisfied: ${asked}${reason}; the action has not taken effect, ${look}.`;
    case "unknown":
      // For every other element predicate, matching nothing is `unknown` / `target_missing` (Sidekick, since
      // 2026-09-17 and kept through the Cua upgrade), which says what was missing better than "could not tell".
      if (result.reason === "target_missing" && predicate.kind !== "window_exists") {
        return `could not tell whether ${asked}: nothing in the window matches ${predicateElement(predicate)} (target_missing), so it is named differently, gone, or the window is; ${look}.`;
      }
      return options?.snapshotFollows
        ? `could not tell whether ${asked}${reason}; read the snapshot below.`
        : `could not tell whether ${asked}${reason}; snapshot the window and read it yourself.`;
  }
}

/**
 * The four node calls one composed step can make, in the order it makes them,
 * and the two more a list of steps makes: the window listing that watches for
 * a dialog before each step, and the snapshot of a dialog it stopped for.
 *
 * Naming them is what lets a timing say which leg was slow: the gateway log of
 * 2026-09-15 had a 7.9 s call with no way to tell a slow computer from a slow
 * link, let alone a slow snapshot from a slow click.
 */
export const SIDEKICK_STEP_LEGS = ["find", "action", "check", "snapshot", "windows", "dialog"] as const;
export type SidekickStepLeg = (typeof SIDEKICK_STEP_LEGS)[number];

/**
 * What one leg cost: the gateway's wall clock around the call, the computer's
 * own figure when it sends one, and the part of that figure the person spent
 * deciding on a takeover prompt.
 *
 * `companionMs` is optional everywhere because it is: the companion started
 * reporting `tookMs` after these verbs shipped, so every Sidekick in the field
 * today answers without it. `waitedForPersonMs` comes with it, on the verbs
 * that put a prompt up.
 */
export type SidekickLegTiming = {
  leg: SidekickStepLeg;
  gatewayMs: number;
  companionMs?: number;
  waitedForPersonMs?: number;
};

/** Long enough that the leg, not the work, is what the agent should act on. */
export const SIDEKICK_SLOW_LEG_MS = 3000;

function readNonNegativeMs(payload: unknown, key: string): number | undefined {
  const ms = asNumber(asRecord(payload)[key]);
  return ms !== undefined && ms >= 0 ? ms : undefined;
}

/** The companion's own time for a call, when that companion reports one. */
export function readNodeTookMs(payload: unknown): number | undefined {
  return readNonNegativeMs(payload, "tookMs");
}

/**
 * How much of that the person spent answering a takeover prompt.
 *
 * `tookMs` is the whole call, the prompt included, so the two subtract to the
 * part the computer is answerable for -- which is the only part worth calling
 * slow. A prompt somebody left standing for twenty seconds is not a slow
 * computer, and saying so would have the agent work round a problem the
 * computer does not have.
 */
export function readNodeWaitedForPersonMs(payload: unknown): number | undefined {
  return readNonNegativeMs(payload, "waitedForPersonMs");
}

export function sidekickLegTiming(leg: SidekickStepLeg, gatewayMs: number, payload: unknown): SidekickLegTiming {
  const companionMs = readNodeTookMs(payload);
  const waitedForPersonMs = readNodeWaitedForPersonMs(payload);
  return {
    leg,
    gatewayMs,
    ...(companionMs === undefined ? {} : { companionMs }),
    ...(waitedForPersonMs === undefined ? {} : { waitedForPersonMs }),
  };
}

/** Seconds to one decimal, which is the precision a next move turns on. */
function describeSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

/**
 * The one sentence a slow leg earns, and the only place milliseconds reach the
 * model.
 *
 * Numbers in a result are read as instructions, so a figure that does not
 * change the next move is noise: everything else goes in the structured
 * details, for us. What reaches the agent is what was slow and what is cheaper.
 *
 * The companion's own figure is the one quoted when it sent one, because "on
 * that computer" is a different problem from a slow link and has a different
 * answer. Without it the honest number is the gateway's, end to end.
 *
 * A check that did not come true is not slow, however long it took: waiting is
 * what `verifyTimeoutMs` asked for, and calling that "slow" would have an agent
 * shorten the wait its own check needed. It gets the wait named instead.
 *
 * Nor is a person slow. `waitedForPersonMs` comes off the number before the
 * threshold sees it, so a takeover prompt somebody left standing does not read
 * as a slow computer; a companion that reports no wait is one whose wait cannot
 * be known, and nothing is subtracted.
 */
export function slowLegSentence(
  timing: SidekickLegTiming,
  about?: { action?: string; hadQuery?: boolean; checkSatisfied?: boolean },
): string | null {
  const ms = Math.max(0, (timing.companionMs ?? timing.gatewayMs) - (timing.waitedForPersonMs ?? 0));
  if (ms < SIDEKICK_SLOW_LEG_MS) {
    return null;
  }
  const took = `${describeSeconds(ms)} ${timing.companionMs === undefined ? "end to end" : "on that computer"}`;
  switch (timing.leg) {
    case "find":
      return `finding the element took ${took}; a more specific label costs less, and element costs nothing when a token is already in hand.`;
    case "action":
      return `${about?.action ?? "the action"} took ${took}; that computer is slow to act, so carry the check and snapshotAfter on the same call rather than making three.`;
    case "check":
      return about?.checkSatisfied === false
        ? `the check waited ${took}; lower verifyTimeoutMs when a shorter wait would do.`
        : `the check took ${took}; allow for that in verifyTimeoutMs when you ask again.`;
    case "snapshot":
      return about?.hadQuery
        ? `the snapshot took ${took}; narrow query further.`
        : `the snapshot took ${took}; pass query to narrow it.`;
    case "windows":
      return `listing the windows, to watch for a dialog between steps, took ${took}; fewer steps in a list cost fewer of these.`;
    case "dialog":
      return `reading the window that stopped the steps took ${took}.`;
  }
}

/** A result and the sentences a slow leg added to it, as one block of text. */
export function appendSidekickNotes(text: string, notes: readonly string[]): string {
  return [text, ...notes].join("\n\n");
}

/** The check an action carried: what was asked, and what the computer said. */
export type SidekickStepCheck = { result: SidekickVerifyResult; predicate: SidekickVerifyPredicate };

/**
 * One step as the agent reads it: the action, the check it carried, the
 * snapshot that followed, and anything that could not be run.
 */
export type SidekickStep = {
  action: SidekickActionResult;
  /**
   * The element a `find` resolved to. Named on the action's own line, token
   * included, so the next step can address it directly and pay for no lookup.
   */
  found?: SidekickElement;
  check?: SidekickStepCheck;
  /** Why the check could not be run, when one was asked for. */
  checkUnrun?: string;
  snapshot?: SidekickUiSnapshot;
  /** The rows the snapshot shows: `snapshotRowsFor` of the call's `maxElements`. */
  snapshotRows?: number;
  snapshotUnrun?: string;
  notes?: readonly string[];
};

/**
 * A follow-up that could not be run never fails the call, and this sentence is
 * why the difference is safe to state.
 *
 * The action WAS delivered. An error result reads as "that did not happen" and
 * invites a second press, which is how one click becomes two orders -- and the
 * window closing because Save worked is one of the ordinary ways a follow-up
 * dies. So the sentence names what could not be run and why, then says the
 * answer is to look, in the one form that covers both legs failing.
 */
function sidekickUnrunSentence(step: SidekickStep): string | null {
  const unrun = [
    step.checkUnrun ? `the check could not be run (${step.checkUnrun})` : "",
    step.snapshotUnrun ? `the snapshot could not be taken (${step.snapshotUnrun})` : "",
  ].filter(Boolean);
  if (unrun.length === 0) {
    return null;
  }
  return `${unrun.join(" and ")}; the action was delivered, so look again rather than sending it a second time.`;
}

/**
 * The whole step in one result: what a `find` found, the action's line carrying
 * its check, then the snapshot's table, then whatever a slow leg had to say.
 *
 * With no find, no check and no snapshot asked for this is `describeSidekickAction`
 * and nothing else, down to the closing hint, because a call that asked for
 * none of them is the call this tool has always made.
 */
export function describeSidekickStep(step: SidekickStep): string {
  const followUpAsked =
    step.check !== undefined ||
    step.checkUnrun !== undefined ||
    step.snapshot !== undefined ||
    step.snapshotUnrun !== undefined;
  const acted = step.check
    ? `${sidekickActionClauses(step.action)}; check ${describeSidekickVerify(step.check.result, step.check.predicate, { snapshotFollows: step.snapshot !== undefined })}`
    : describeSidekickAction(step.action, { followUpAsked });
  const line = step.found ? `${describeFoundElement(step.found)}; ${acted}` : acted;
  const blocks = [line];
  const unrun = sidekickUnrunSentence(step);
  if (unrun) {
    blocks.push(unrun);
  }
  if (step.snapshot) {
    blocks.push(describeUiSnapshot(step.snapshot, step.snapshotRows));
  }
  return appendSidekickNotes(blocks.join("\n\n"), step.notes ?? []);
}

const SIDEKICK_STALE_ELEMENT_CODE = "SIDEKICK_STALE_ELEMENT";
const SIDEKICK_STALE_ELEMENT_TEXT = "snapshot again, the element token is stale";

/**
 * Whether a refusal is the stale-token one, whichever way it reached the tool.
 *
 * `find` has to tell this refusal from every other, because it is the one where
 * the companion checked the token BEFORE delivering anything, so nothing
 * happened (the driver's control tests count the actions to prove it): the
 * lookup raced a redraw, and a fresh token is the whole fix. Two spellings
 * arrive here -- the payload path renders the code into its sentence and drops
 * the code, the gateway-error path keeps the code in the message -- so both are
 * read, and the sentence is the constant below rather than a second copy of it.
 */
export function isSidekickStaleElementRefusal(message: string): boolean {
  if (message.includes(SIDEKICK_STALE_ELEMENT_CODE) || message.includes(SIDEKICK_STALE_ELEMENT_TEXT)) {
    return true;
  }
  // An Easy Rider build's code, under its old prefix, read as the one it now is.
  const code = sidekickCodeInMessage(message)?.[0];
  return sidekickRefusalCode(code) === SIDEKICK_STALE_ELEMENT_CODE;
}

/**
 * A refusal the model must be able to act on rather than retry.
 *
 * Every element code has a different next move, and they are not
 * interchangeable: a takeover needs the person to press Allow once, a pause
 * needs them to hand back, a stale token needs another snapshot, and an
 * unverified action needs the agent to go and LOOK rather than press again.
 * Retrying is the wrong move for all of them, which is why none of these
 * sentences ends in "try again".
 *
 * The codes every part of Sidekick shares -- `SIDEKICK_MODE_REFUSED` above all --
 * fall through to `nodes-screen-capture.ts`'s wording, so the same refusal
 * reads the same whichever verb met it.
 */
export function sidekickControlFailureText(params: {
  code?: string;
  message?: string;
  mode?: string;
  needs?: string;
  tool?: string;
  /** The request already asked for the foreground, so offering it again is a loop. */
  foreground?: boolean;
  /** The node's declared platform, for the refusals every part of Sidekick shares. */
  platform?: string;
}): string | null {
  const code = sidekickRefusalCode(params.code);
  if (!code) {
    return null;
  }
  const said = params.message?.trim();
  const detail = said ? ` (${said})` : "";
  switch (code) {
    case "SIDEKICK_TAKEOVER_REQUIRED":
      return `this action needs the foreground; ask the user to allow it once in Sidekick (or turn on auto takeover), then retry with foreground: true${detail}`;
    case "SIDEKICK_PAUSED_BY_USER":
      return `the user has taken control; wait for them to hand back${detail}`;
    case "SIDEKICK_REOBSERVE_REQUIRED":
      return `snapshot the window again before acting${detail}`;
    case "SIDEKICK_ACTION_UNVERIFIED":
      return `Sidekick could not confirm the action took effect${detail}; take a screenshot or snapshot to check before retrying`;
    case SIDEKICK_STALE_ELEMENT_CODE:
      return `${SIDEKICK_STALE_ELEMENT_TEXT}${detail}`;
    case "SIDEKICK_BACKGROUND_UNAVAILABLE":
      // A modern Windows app takes a hotkey only through an accelerator it
      // exposes, foreground or not, so once the foreground was asked for the
      // way round is the element or the menu, never the same key again.
      return params.foreground
        ? `this window did not take that input even in the foreground${detail}; click the element or open the menu it lives in instead`
        : `this window does not take background input for that action${detail}; retry with foreground: true, which asks the user to allow it once`;
    case "SIDEKICK_ACTION_FAILED":
      return actionFailedText(said, detail);
    default:
      return sidekickScreenFailureText(params);
  }
}

/**
 * `SIDEKICK_ACTION_FAILED` with nothing delivered, worded for what the driver said. Since the Cua upgrade
 * (Sidekick, 2026-11-14) the companion puts the driver's own code first in the message, and four of them have a
 * next move of their own: a disabled element waits on something else in the window, a drag whose start Windows
 * could not bring forward or found covered needs what covers it moved, a window resized since the capture whose
 * pixels the call used (`capture_stale`, Sidekick 1.1.1) needs a new capture, and a drop-down with no such option
 * lists the ones it has. The codes are the driver's machine words, not prose.
 */
function actionFailedText(said: string | undefined, detail: string): string {
  if (/\belement_disabled\b/.test(said ?? "")) {
    return `that element is disabled, so nothing was delivered${detail}; something else in the window has to happen first, such as a required field or a choice: snapshot the window to see what, and act on it only once it reads enabled`;
  }
  if (/\bforeground_unavailable\b/.test(said ?? "")) {
    return `the window could not be brought to the front, or another window covers where the drag starts, so nothing was drawn${detail}; take a screen_capture to see what is in the way, close or move it (or ask the user to), then drag again`;
  }
  if (/\bcapture_stale\b/.test(said ?? "")) {
    return `the window has changed size since that capture, so its pixels no longer map onto it and nothing was sent${detail}; take a new screen_capture of the window and act with its new capture id`;
  }
  if (/\boption_not_found\b/.test(said ?? "")) {
    return `no option in that list has that text, so nothing was chosen${detail}; replace with one of the options named there`;
  }
  return `the action failed before anything was delivered${detail}; snapshot the window again and check the target before retrying`;
}

/**
 * A `SIDEKICK_*` refusal reaches the tool two ways: inside the payload, the way
 * `shell.run` reports one, or as a thrown gateway error carrying the code in
 * its message. Both are the same refusal and must read the same.
 */
export function sidekickControlPayloadFailure(
  payload: unknown,
  mode?: string,
  needs?: string,
  foreground?: boolean,
  platform?: string,
): string | null {
  const obj = asRecord(payload);
  if (obj.ok === true) {
    return null;
  }
  const error = asRecord(obj.error);
  const code = asString(error.code);
  if (!code) {
    return null;
  }
  return sidekickControlFailureText({
    code,
    message: asString(error.message),
    mode,
    needs,
    tool: sidekickRefusalTool(error),
    foreground,
    ...(platform === undefined ? {} : { platform }),
  });
}

export function sidekickControlMessageFailure(
  message: string,
  mode?: string,
  needs?: string,
  foreground?: boolean,
  platform?: string,
): string | null {
  const match = sidekickCodeInMessage(message);
  if (!match) {
    return null;
  }
  // The reason travels with the code, as it does on the payload path above.
  // See `sidekickDetailInMessage`: the gateway flattens a node's refusal into one
  // string, and reading only the code out of it threw away what the computer
  // actually said.
  return sidekickControlFailureText({
    code: match[0],
    message: sidekickDetailInMessage(message, match),
    mode,
    needs,
    foreground,
    ...(platform === undefined ? {} : { platform }),
  });
}

/** A bare number is a window id already; anything else is a title to look up. */
export function isWindowId(value: string): boolean {
  return /^-?\d+$/.test(value.trim());
}

/** Window ids travel as numbers on Windows and as strings everywhere else. */
export function windowParam(id: string): string | number {
  return isWindowId(id) ? Number(id) : id;
}

/**
 * `foreground: true` is the tool's whole takeover vocabulary.
 *
 * The companion's two fields say different things -- `background: false` asks
 * for the real pointer and keyboard, `takeover: true` says put the prompt up
 * and wait for an answer -- and one without the other is a refusal the model
 * cannot fix. So the tool sends them together or sends neither, and neither is
 * the companion's own default of a background action.
 */
function foregroundParams(foreground?: boolean): Record<string, unknown> {
  return foreground ? { background: false, takeover: true } : {};
}

/**
 * The builders below leave `window` to the caller on purpose: resolving a
 * window title costs a `windows.list` round trip on the person's computer, and
 * a call that is malformed anyway should be refused before it is spent.
 */
export type SidekickWindowTarget = { foreground?: boolean };

export function uiSnapshotParams(params: { query?: string; maxElements?: number }): Record<string, unknown> {
  return {
    ...(params.query ? { query: params.query } : {}),
    ...(params.maxElements === undefined ? {} : { maxElements: params.maxElements }),
  };
}

/**
 * A click is by element token, by name, or by window pixels -- one of the
 * three, never two of them, and never half a coordinate: an `x` with no `y`
 * would otherwise reach the companion as a click at the top of the window.
 *
 * A `find` leaves the element out of what comes back, because its token does
 * not exist yet; the caller merges it in once the lookup has answered. The
 * params are still built here, before the window is resolved, so a call naming
 * two ways at once is refused with nothing spent on somebody's computer.
 */
export function clickParams(
  params: SidekickWindowTarget & {
    element?: string;
    find?: SidekickElementFind;
    x?: number;
    y?: number;
    button?: string;
    /** A capture's id: x and y are then in that capture's image pixels (`sidekick.input:capture`). */
    capture?: string;
  },
): Record<string, unknown> {
  const hasPoint = params.x !== undefined || params.y !== undefined;
  if (params.find && (params.element || hasPoint)) {
    throw new Error("pass find, element or x and y: one way of naming what to click");
  }
  if (params.element && hasPoint) {
    throw new Error("pass element or x and y, not both");
  }
  if (!params.element && !params.find && !hasPoint) {
    throw new Error(
      "input_click needs element (a token from ui_snapshot) or x and y in window pixels, or find to name the element",
    );
  }
  if (hasPoint && (params.x === undefined || params.y === undefined)) {
    throw new Error("input_click by coordinates needs both x and y, in window pixels");
  }
  if (params.capture && !hasPoint) {
    throw new Error("capture goes with x and y in that capture's image pixels, not with an element");
  }
  const target = params.find ? {} : params.element ? { element: params.element } : { x: params.x, y: params.y };
  return {
    ...target,
    ...(params.capture ? { capture: params.capture } : {}),
    ...(params.button ? { button: params.button } : {}),
    ...foregroundParams(params.foreground),
  };
}

/** A point in the window's own pixels, from its top-left. */
export type SidekickDragPoint = { x: number; y: number };

/** One end of a drag: an element from the last snapshot, or a point. */
export type SidekickDragEnd = { element: string } | SidekickDragPoint;

function readDragPoint(value: unknown, what: string): SidekickDragPoint {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`input_drag ${what} takes an object, like {x: 40, y: 12} in window pixels`);
  }
  const obj = value as Record<string, unknown>;
  const x = asNumber(obj.x);
  const y = asNumber(obj.y);
  if (x === undefined || y === undefined) {
    throw new Error(`input_drag ${what} needs both x and y, in window pixels`);
  }
  return { x, y };
}

/**
 * Where a drag starts or ends, as it arrives from the model.
 *
 * An element and a point are the same two routes a click takes, and the same
 * rule holds: one or the other, never both and never half a point. The two
 * ends are read separately because they need not match -- dragging a file onto
 * a button is a point to an element -- and the error names the end that is
 * wrong, since "input_drag needs a point" about a call carrying `from` reads
 * as a contradiction.
 */
export function readDragEnd(params: Record<string, unknown>, end: "from" | "to"): SidekickDragEnd {
  const element = asString(params[`${end}Element`])?.trim();
  const point = params[end];
  const hasPoint = point !== undefined && point !== null;
  if (element && hasPoint) {
    throw new Error(`pass ${end} or ${end}Element, not both`);
  }
  if (element) {
    return { element };
  }
  if (!hasPoint) {
    throw new Error(
      `input_drag needs ${end} (a point {x, y} in window pixels) or ${end}Element (a token from ui_snapshot)`,
    );
  }
  return readDragPoint(point, end);
}

/** A drag along a path has 2 to 500 points, the companion's own bounds (Sidekick's Cua upgrade, 2026-11-14). */
export const DRAG_PATH_MIN_POINTS = 2;
export const DRAG_PATH_MAX_POINTS = 500;

/** The longest a drag may take, for the whole stroke, as the companion caps it. */
export const DRAG_MAX_DURATION_MS = 10_000;

/**
 * The points a drag is drawn through, for a stroke that is not a straight line: a curve, a signature, a route.
 *
 * The path is the whole stroke, pressed at its first point and released at its last, so it takes the place of
 * `from` and `to` rather than adding waypoints between them. An empty list is no path, as the companion reads it,
 * so a straight drag that always sends the field is still a straight drag. Points only, in window pixels: an
 * element's centre is read off its frame in a snapshot. The bounds are checked here, before anything is sent.
 */
export function readDragPath(params: Record<string, unknown>): SidekickDragPoint[] | undefined {
  const raw = params.dragPath;
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    throw new Error("input_drag dragPath takes a list of points, like [{x: 40, y: 12}, {x: 80, y: 30}]");
  }
  if (raw.length === 0) {
    return undefined;
  }
  if (raw.length < DRAG_PATH_MIN_POINTS || raw.length > DRAG_PATH_MAX_POINTS) {
    throw new Error(
      `input_drag dragPath takes ${DRAG_PATH_MIN_POINTS} to ${DRAG_PATH_MAX_POINTS} points in window pixels, not ${raw.length}`,
    );
  }
  return raw.map((point, index) => readDragPoint(point, `dragPath point ${index + 1}`));
}

/** What a drag draws: a path, or a straight stroke between two ends. */
export type SidekickDragStroke =
  | { path: readonly SidekickDragPoint[] }
  | { from: SidekickDragEnd; to: SidekickDragEnd };

/**
 * The stroke a drag call names: `dragPath`, or `from` and `to` (each a point or an element), never both, because
 * a path already starts and ends somewhere.
 */
export function readDragStroke(params: Record<string, unknown>): SidekickDragStroke {
  const path = readDragPath(params);
  if (!path) {
    return { from: readDragEnd(params, "from"), to: readDragEnd(params, "to") };
  }
  const ends = ["from", "fromElement", "to", "toElement"].filter((key) => {
    const value = params[key];
    return value !== undefined && value !== null && value !== "";
  });
  if (ends.length > 0) {
    throw new Error(
      `input_drag takes dragPath or from and to, not both: a path is the whole stroke, pressed at its first point and released at its last, so leave ${ends.join(" and ")} out`,
    );
  }
  return { path };
}

/**
 * A drag always takes the foreground, and says so rather than being asked.
 *
 * There is no accessibility route to a drag: a stroke on a canvas, a slider and
 * a file dropped on a folder are pointer movement, and the element tree has no
 * word for any of them. `background: true` on this verb would be a request the
 * computer can only refuse, so the tool sends the takeover pair every time and
 * the person is asked once -- which is why `foreground` is not a parameter here
 * the way it is on the other four.
 *
 * `durationMs` is the whole stroke's, along a path as along a straight line: above zero and at most
 * `DRAG_MAX_DURATION_MS`, sent in whole milliseconds because the companion reads a whole number.
 */
export function dragParams(
  params: SidekickDragStroke & {
    button?: string;
    durationMs?: number;
    /** A capture's id: every point is then in that capture's image pixels; element ends are unaffected. */
    capture?: string;
  },
): Record<string, unknown> {
  const { durationMs } = params;
  const anyPoint = "path" in params || !("element" in params.from) || !("element" in params.to);
  if (params.capture && !anyPoint) {
    throw new Error("capture goes with points in that capture's image pixels; both ends here are elements");
  }
  if (durationMs !== undefined && !(durationMs > 0 && durationMs <= DRAG_MAX_DURATION_MS)) {
    throw new Error(
      `input_drag durationMs is how long the whole stroke takes: above zero and at most ${DRAG_MAX_DURATION_MS}`,
    );
  }
  return {
    ...("path" in params ? { path: [...params.path] } : { from: params.from, to: params.to }),
    ...(params.button ? { button: params.button } : {}),
    ...(durationMs === undefined ? {} : { durationMs: Math.max(1, Math.round(durationMs)) }),
    ...(params.capture ? { capture: params.capture } : {}),
    ...foregroundParams(true),
  };
}

/**
 * Typing takes the same two ways of naming a field, and one of them at a time.
 *
 * `replace` sets the field's value to `text` instead of typing into it (Cua's `set_value`), which is how a field
 * is cleared or overwritten without selecting its old text first: an empty `text` clears it, and a drop-down gets
 * the option with that text. It is a write through the element, so it needs one (a token, or a find that resolves
 * to one) and is never a takeover. The companion refuses it without an element or in the foreground, so both are
 * refused here first.
 */
export function typeParams(
  params: SidekickWindowTarget & { text?: string; element?: string; find?: SidekickElementFind; replace?: boolean },
): Record<string, unknown> {
  if (params.find && params.element) {
    throw new Error("pass find or element: one way of naming what to type into");
  }
  if (params.replace) {
    if (!params.element && !params.find) {
      throw new Error(
        "input_type replace sets the value of one field, so it needs element (a token from ui_snapshot) or find",
      );
    }
    if (params.foreground) {
      throw new Error(
        "input_type replace writes the value through the element and never needs the foreground; leave foreground out",
      );
    }
    if (params.text === undefined) {
      throw new Error('input_type replace needs text: the field\'s new value, or "" to clear it');
    }
    return { text: params.text, replace: true, ...(params.element ? { element: params.element } : {}) };
  }
  const text = params.text ?? "";
  if (!text) {
    throw new Error("input_type needs text");
  }
  return {
    text,
    ...(params.element ? { element: params.element } : {}),
    ...foregroundParams(params.foreground),
  };
}

export function keyParams(params: SidekickWindowTarget & { keys?: string }): Record<string, unknown> {
  const keys = params.keys?.trim();
  if (!keys) {
    throw new Error('input_key needs keys, like "return" or "ctrl+s": modifiers first, one key last');
  }
  return {
    keys,
    ...foregroundParams(params.foreground),
  };
}

/**
 * One axis per call, because the companion scrolls one axis per call: a request
 * carrying both would silently lose one of them.
 */
export function scrollParams(params: SidekickWindowTarget & { dx?: number; dy?: number }): Record<string, unknown> {
  const { dx, dy } = params;
  if (dx !== undefined && dy !== undefined) {
    throw new Error("input_scroll takes dx or dy, one axis per call");
  }
  if (dx === undefined && dy === undefined) {
    throw new Error("input_scroll needs dx or dy, in lines, positive down and right");
  }
  return {
    ...(dx === undefined ? { dy } : { dx }),
    ...foregroundParams(params.foreground),
  };
}
