import {
  chartPointText,
  CHOICE_COMPONENT_NAMES,
  childrenOnlyControls,
  RATING_DEFAULT_SCALE,
  readChart,
  readChoiceReveal,
  readMarkCode,
  readRouteStops,
  readStepProgress,
  readTable,
  VAULT_PATH_PATTERN,
} from "../../canon/a2ui-chat-catalogue.mjs";
import type { TableCell, TableColumn } from "../../canon/a2ui-chat-catalogue.mjs";
import { truncateUtf16Safe } from "../../utils.js";
import { readDataPath } from "../spec-fields.js";
import { type A2UIComponent, type CardRecord, OPEN_ADD_ACCOUNT_ACTION } from "../types.js";
import { multiBarChartLines } from "./project-bars-multi.js";
import { flowLines } from "./project-flow.js";
import { orgChartLines } from "./project-org-chart.js";
import { meterLines, sparklineChartLines } from "./project-sparkline-meter.js";
import { timelineLines } from "./project-timeline.js";
import { CARD_MARKS, cardChoiceValue } from "./values.js";

export { CARD_MARKS };

/**
 * A card as a channel message (slice 6, private-repo/1p/plans/ui-cards/details/channel-projection-study.md): pure,
 * so the projection, the press that maps a button back to the card, and the
 * edit that settles the message all read the same card the same way.
 *
 * Three shapes:
 *
 * - `buttons`: a card that waits, with final actions, and nothing to type.
 *   A single-select choice becomes one button per option (the press answers
 *   with the card's own action and that option's value, as the web card's
 *   press does); a confirm becomes one button per final action, carrying any
 *   pre-filled text field as it was written. Each button's value is
 *   `crd:<uiId>:<revision>:<index>` (`values.ts`); never option text.
 * - `display`: a card that does not wait. Its readable text, no buttons.
 * - `link`: anything a channel cannot answer reliably: a secret (never on a
 *   channel; DECISIONS 40), a form, a multiple choice, a field left empty.
 *   The readable text and a pointer to the web card, no buttons.
 *
 * The text is Markdown in the channel skills' safe subset (bold, links,
 * plain lines; no headings, no tables), which the channel's own outbound
 * renders (Telegram's to HTML). Bounded to the channel's message limit with
 * room kept for the mark a settled message gains.
 *
 * Tabs read as one block per tab, a blank line between, every tab's content
 * (a channel has no tabs to switch), a tab's pill after its title on the
 * block's first line ("**Next week** · Ready for you"); a fact list reads as one `Label: value`
 * line per fact; a pill drawn over a heading reads after it on the heading's
 * line, as a row's pill does; a choice that draws each option from a row
 * template child reads each option as that row's words (the recipes
 * rows-that-open, picture-tiles and route-rows, DECISIONS 60 and 75), so a person on a channel sees what the
 * card shows and not the titles alone. A Stepper down the card reads as its
 * checklist, a mark and a step a line, under its bar as cells and a share
 * (DECISIONS 67); one across the card is a card's chrome and stays silent.
 * A form whose steps have titles reads step by step, each title leading its
 * step's block, as the web card's head names the step showing. A Table
 * (DECISIONS 86) reads as a monospace block when it fits in
 * `TABLE_TEXT_WIDTH` characters, its figures aligned as the card aligns them;
 * otherwise a row a line, the row's name first and each other cell after its
 * heading ("**1 Arsenal** · P: 30 · Pts: 72"), a row too long for a line
 * split under its name. A Chart (DECISIONS 92) reads as its values, a
 * `Label: value` line each with the highest in bold, then its caption.
 */

export type CardButtonStyle = "primary" | "danger" | "success";

export type CardProjectionButton = { label: string; value: string; style?: CardButtonStyle };

/** What one projected button answers with, mapped back from its index. */
export type CardPress = { action: string; values: Record<string, unknown>; label: string };

export type CardProjection =
  | { kind: "buttons"; text: string; buttons: CardProjectionButton[]; presses: CardPress[] }
  | { kind: "display"; text: string }
  | { kind: "link"; text: string; reason: "secret" | "form" };

export type CardProjectionInput = Pick<
  CardRecord,
  "uiId" | "title" | "summary" | "spec" | "data" | "finalActions" | "wait" | "revision"
>;

/** A button label's longest, as the operator channel's choices are bounded. */
export const CARD_BUTTON_LABEL_MAX_CHARS = 60;

/** More buttons than this and the card is a link: a wall of buttons is not a choice. */
export const CARD_MAX_BUTTONS = 12;

/** A channel that declares no message limit gets this one. */
export const CARD_DEFAULT_TEXT_LIMIT = 4000;

/** Kept free in the projected text for the mark and the answer a settled message gains. */
export const CARD_SETTLE_RESERVE_CHARS = 200;

const MAX_LIST_ITEMS = 20;
const MAX_DEPTH = 12;

/** The props an input writes its value through. */
const INPUT_PROPS = ["value", "selections", "selected"] as const;

/** Components that draw nothing a channel can show as text. */
const SILENT_COMPONENTS = new Set([
  "Button",
  "Image",
  "Icon",
  "Video",
  "AudioPlayer",
  "Divider",
  "VaultField",
  "Slider",
  "CheckBox",
  "DateTimeInput",
]);

const CHOICE_COMPONENTS = new Set<string>(CHOICE_COMPONENT_NAMES);

type Scope = Record<string, unknown> | undefined;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** A value binding's path (`{ path }`), never a template child (`{ componentId, path }`). */
function boundPath(value: unknown): string | undefined {
  if (!isPlainObject(value) || typeof value.componentId === "string") {
    return undefined;
  }
  return typeof value.path === "string" ? value.path : undefined;
}

function readBound(path: string, data: Record<string, unknown>, scope: Scope): unknown {
  if (path.startsWith("/")) {
    return readDataPath(data, path);
  }
  return scope ? readDataPath(scope, `/${path}`) : undefined;
}

/** A string prop as the card shows it: literal, or read through its binding. */
function resolveText(value: unknown, data: Record<string, unknown>, scope: Scope): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  const path = boundPath(value);
  if (path === undefined) {
    return undefined;
  }
  const read = readBound(path, data, scope);
  return typeof read === "string" ? read : typeof read === "number" ? String(read) : undefined;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** A Text drawn as a heading, which the text shows in bold. */
function isHeading(component: A2UIComponent | undefined): boolean {
  return component?.component === "Text" && typeof component.variant === "string" && /^h[1-4]$/.test(component.variant);
}

/** At most `limit` UTF-16 units, as the channels count a message, never splitting a character; a cut says so. */
function bounded(text: string, limit: number): string {
  return text.length <= limit ? text : `${truncateUtf16Safe(text, Math.max(1, limit - 1)).trimEnd()}…`;
}

function actionNameOf(component: A2UIComponent): string | undefined {
  const action = component.action;
  if (!isPlainObject(action)) {
    return undefined;
  }
  const event = isPlainObject(action.event) ? action.event : action;
  return typeof event.name === "string" && event.name.trim() ? event.name.trim() : undefined;
}

type Option = { value: string; label: string; detail?: string };

function optionsOf(component: A2UIComponent, data: Record<string, unknown>, scope: Scope): Option[] {
  const raw = component.options ?? component.items;
  const path = boundPath(raw);
  const list = path !== undefined ? readBound(path, data, scope) : raw;
  if (!Array.isArray(list)) {
    return [];
  }
  const options: Option[] = [];
  for (const item of list) {
    if (typeof item === "string") {
      options.push({ value: item, label: item });
      continue;
    }
    if (!isPlainObject(item)) {
      continue;
    }
    const value = typeof item.value === "string" ? item.value : typeof item.id === "string" ? item.id : undefined;
    if (value === undefined) {
      continue;
    }
    const label =
      [item.title, item.label, item.value].find(
        (candidate): candidate is string => typeof candidate === "string" && candidate.trim() !== "",
      ) ?? value;
    const detail = [item.description, item.price, item.meta]
      .filter((part): part is string => typeof part === "string" && part.trim() !== "")
      .map(oneLine)
      .join(" · ");
    options.push({ value, label: oneLine(label), ...(detail ? { detail } : {}) });
  }
  return options;
}

/** A value as the card holds it: a literal, or read through its binding. */
function resolveValue(value: unknown, data: Record<string, unknown>, scope: Scope): unknown {
  const path = boundPath(value);
  return path === undefined ? value : readBound(path, data, scope);
}

/** The most stop marks a route's line carries, as the card draws its dots. */
const ROUTE_STOP_MARKS = 3;

/** One end of a route as words: its label, then what sits under it ("07:15 LHR"). */
function routeEndText(value: unknown, data: Record<string, unknown>, scope: Scope): string | undefined {
  const end = resolveValue(value, data, scope);
  if (typeof end === "string" || typeof end === "number") {
    return oneLine(String(end)) || undefined;
  }
  if (!isPlainObject(end)) {
    return undefined;
  }
  const parts = [end.label, end.sublabel]
    .map((part) => (typeof part === "string" || typeof part === "number" ? oneLine(String(part)) : ""))
    .filter(Boolean);
  return parts.length > 0 ? parts.join(" ") : undefined;
}

/**
 * A Route as one line: "07:15 LHR → 10:05 MUC · 1h 50m · Direct". The stops are
 * the card's own label when it has one, else its dots (one per stop) as marks,
 * never words the card did not write; no stops, no part.
 */
function routeLine(component: A2UIComponent, data: Record<string, unknown>, scope: Scope): string | undefined {
  const from = routeEndText(component.from, data, scope);
  const to = routeEndText(component.to, data, scope);
  if (!from && !to) {
    return undefined;
  }
  const duration = resolveText(component.duration, data, scope)?.trim();
  const stops = readRouteStops(resolveValue(component.stops, data, scope));
  const stopsText = stops?.label ?? (stops?.count ? "●".repeat(Math.min(stops.count, ROUTE_STOP_MARKS)) : undefined);
  return [
    `${from ?? "…"} → ${to ?? "…"}`,
    duration ? oneLine(duration) : undefined,
    stopsText ? oneLine(stopsText) : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** A number, from a number or a numeric string (a bound value may be either); NaN otherwise. */
function numberFrom(value: unknown): number {
  if (typeof value === "number") {
    return value;
  }
  return typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
}

/** A rating's value to one decimal and its count grouped, as the card shows them; the channel has no reader locale, so en-GB. */
const RATING_VALUE = new Intl.NumberFormat("en-GB", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const RATING_COUNT = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 0 });

/**
 * A Rating as words: "4.6 ★ (1,204)", the card's word before the count when
 * it has one ("4.6 ★ Excellent (1,204)"), a scale other than five stars said
 * ("8.6/10 ★"). A value held to its scale, as the card holds it; none, no line.
 */
function ratingLine(component: A2UIComponent, data: Record<string, unknown>, scope: Scope): string | undefined {
  const value = numberFrom(resolveValue(component.value, data, scope));
  if (!Number.isFinite(value)) {
    return undefined;
  }
  const scale =
    typeof component.scale === "number" && Number.isInteger(component.scale) && component.scale >= 1
      ? component.scale
      : RATING_DEFAULT_SCALE;
  const shown = RATING_VALUE.format(Math.min(Math.max(value, 0), scale));
  const label = resolveText(component.label, data, scope)?.trim();
  const count = numberFrom(resolveValue(component.count, data, scope));
  return [
    scale === RATING_DEFAULT_SCALE ? `${shown} ★` : `${shown}/${scale} ★`,
    label ? oneLine(label) : undefined,
    Number.isFinite(count) && count >= 0 ? `(${RATING_COUNT.format(count)})` : undefined,
  ]
    .filter(Boolean)
    .join(" ");
}

/** A tab's pill as words: its label, literal, bound whole, or written as a bare string. */
function tabBadgeText(value: unknown, data: Record<string, unknown>, scope: Scope): string | undefined {
  const badge = resolveValue(value, data, scope);
  const label =
    typeof badge === "string"
      ? badge
      : isPlainObject(badge) && typeof badge.label === "string"
        ? badge.label
        : undefined;
  return label?.trim() ? oneLine(label) : undefined;
}

/** A checklist step's mark, as the card draws it: a tick for done, the current step, one to come, one that needs attention. */
const STEP_MARKS = { done: "✓", current: "▸", todo: "○", error: "⚠" } as const;

/** The cells a Stepper's bar is drawn in, as a channel has no bar. */
const STEP_BAR_CELLS = 10;

/**
 * A Stepper down the card as the checklist it draws: its bar first when it has
 * one ("▰▰▰▰▰▰▱▱▱▱ 60%"), then a line per step, its mark and its label
 * ("✓ Read the old site"). A step's own state wins over the current index, as
 * on the card. One across the card stays silent: there it is a card's chrome
 * (a plan's week, a form's progress) and its words would only repeat.
 */
function stepperLines(component: A2UIComponent, data: Record<string, unknown>, scope: Scope): string[] {
  if (component.direction !== "vertical") {
    return [];
  }
  const steps = resolveValue(component.steps, data, scope);
  if (!Array.isArray(steps)) {
    return [];
  }
  const current = numberFrom(resolveValue(component.current, data, scope));
  const lines: string[] = [];
  const share = readStepProgress(numberFrom(resolveValue(component.progress, data, scope)));
  if (share !== null) {
    const filled = Math.round(share * STEP_BAR_CELLS);
    lines.push(`${"▰".repeat(filled)}${"▱".repeat(STEP_BAR_CELLS - filled)} ${Math.round(share * 100)}%`);
  }
  steps.slice(0, MAX_LIST_ITEMS).forEach((step, index) => {
    if (!isPlainObject(step)) {
      return;
    }
    const label = resolveText(step.label, data, scope)?.trim();
    if (!label) {
      return;
    }
    const own =
      typeof step.state === "string" && step.state in STEP_MARKS ? (step.state as keyof typeof STEP_MARKS) : undefined;
    const state =
      own ?? (!Number.isFinite(current) ? "todo" : current > index ? "done" : current === index ? "current" : "todo");
    lines.push(`${STEP_MARKS[state]} ${oneLine(label)}`);
  });
  return lines;
}

/**
 * How wide a Table's text may run on a channel (DECISIONS 86): a phone's message bubble in a monospace font. A table
 * that fits reads as aligned columns in a code block; one that does not reads a row at a time, labelled.
 */
const TABLE_TEXT_WIDTH = 40;

/**
 * Characters a monospace font draws one column wide: letters of the alphabetic scripts, digits, punctuation, symbols
 * and spaces. A wide character (CJK, an emoji), a combining mark or a backtick (which would close the block) puts the
 * table in the labelled lines instead, where nothing needs to line up.
 */
const MONOSPACE_NARROW =
  /^(?:(?![`\p{Extended_Pictographic}])[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Common}])*$/u;

/** A cell as words: its mark, then its text ("ARS Arsenal"); a pill is its text, as a Badge reads. */
function tableCellText(cell: TableCell | null): string {
  return cell ? [cell.mark, cell.text].filter(Boolean).join(" ") : "";
}

/**
 * How many columns a monospace font draws `text` in: its code points, which is right for the characters
 * MONOSPACE_NARROW lets into a block (no combining mark, no emoji, nothing wide).
 */
function monospaceColumns(text: string): number {
  return Array.from(text).length;
}

/** A cell's text padded to `width` where its column sits. */
function padCell(text: string, width: number, align: TableColumn["align"]): string {
  const room = width - monospaceColumns(text);
  if (align === "end") {
    return `${" ".repeat(room)}${text}`;
  }
  if (align === "center") {
    const before = Math.floor(room / 2);
    return `${" ".repeat(before)}${text}${" ".repeat(room - before)}`;
  }
  return `${text}${" ".repeat(room)}`;
}

/**
 * The table as aligned columns, the headings over a rule, when every line fits in TABLE_TEXT_WIDTH: two spaces
 * between columns, or one when two do not fit. Undefined when it does not fit or a character would not line up.
 */
function monospaceTable(columns: TableColumn[], rows: Array<Array<TableCell | null>>): string[] | undefined {
  const lines = [columns.map((column) => column.label), ...rows.map((row) => row.map(tableCellText))];
  if (!lines.every((line) => line.every((text) => MONOSPACE_NARROW.test(text)))) {
    return undefined;
  }
  const widths = columns.map((_column, index) => Math.max(...lines.map((line) => monospaceColumns(line[index] ?? ""))));
  const content = widths.reduce((sum, width) => sum + width, 0);
  const gap = [2, 1].find((space) => content + space * (columns.length - 1) <= TABLE_TEXT_WIDTH);
  if (gap === undefined) {
    return undefined;
  }
  const draw = (line: string[]) =>
    line
      .map((text, index) => padCell(text, widths[index] ?? 0, columns[index]?.align ?? "start"))
      .join(" ".repeat(gap))
      .trimEnd();
  const [head = [], ...body] = lines;
  return [draw(head), "─".repeat(content + gap * (columns.length - 1)), ...body.map(draw)];
}

/**
 * A Table as a channel reads it: aligned columns in a code block when they fit a phone's width, else a row a line,
 * its name (the columns up to `lead`) in bold and each other cell after its heading, an empty cell left out. When a
 * row's line would run past TABLE_TEXT_WIDTH, every row's name goes on a line of its own with its cells under it, so
 * the rows read alike. Rows past MAX_LIST_ITEMS are the card's, said with "…"; the caption closes it.
 */
function tableLines(component: A2UIComponent, data: Record<string, unknown>, scope: Scope): string[] {
  const table = readTable(component.columns, resolveValue(component.rows, data, scope));
  if (table.columns.length === 0 || table.rows.length === 0) {
    return [];
  }
  const rows = table.rows.slice(0, MAX_LIST_ITEMS);
  const caption = resolveText(component.caption, data, scope)?.trim();
  const tail = [...(table.rows.length > MAX_LIST_ITEMS ? ["…"] : []), ...(caption ? [oneLine(caption)] : [])];
  const aligned = monospaceTable(table.columns, rows);
  if (aligned) {
    return ["```", ...aligned, "```", ...tail];
  }
  const read = rows.map((row) => {
    const name = row
      .slice(0, table.lead + 1)
      .map(tableCellText)
      .filter(Boolean)
      .join(" ");
    const cells = row.flatMap((cell, index) => {
      const text = index > table.lead ? tableCellText(cell) : "";
      return text ? [`${table.columns[index]?.label ?? ""}: ${text}`] : [];
    });
    return { name, cells: cells.join(" · ") };
  });
  const oneLineEach = read.every(
    ({ name, cells }) => [name, cells].filter(Boolean).join(" · ").length <= TABLE_TEXT_WIDTH,
  );
  const lines = read.flatMap(({ name, cells }) => {
    const lead = name ? `**${name}**` : "";
    if (oneLineEach || !lead || !cells) {
      return [[lead, cells].filter(Boolean).join(" · ")].filter(Boolean);
    }
    return [lead, cells];
  });
  return [...lines, ...tail];
}

/** A channel has no reader's locale; a chart's figures read in the one the ratings use. */
const CHART_LOCALE = "en-GB";

/**
 * The points of a long line a channel lists: MAX_LIST_ITEMS of them spread evenly from the first to the last, the
 * highest among them, so the list reads as the line's shape. Every point of a shorter line, and of any bar chart.
 */
function chartRows(count: number, top: number): number[] {
  if (count <= MAX_LIST_ITEMS) {
    return Array.from({ length: count }, (_, index) => index);
  }
  const step = (count - 1) / (MAX_LIST_ITEMS - 2);
  const rows = new Set(Array.from({ length: MAX_LIST_ITEMS - 1 }, (_, index) => Math.round(index * step)));
  rows.add(top);
  return [...rows].toSorted((a, b) => a - b);
}

/**
 * A Chart as a channel reads it (DECISIONS 92): its values as a short list, a `Label: value` line each with the unit
 * where the card writes it ("Groceries: £412.50"), the highest in bold, then the caption. A line longer than
 * MAX_LIST_ITEMS reads as that many points spread along it, the first, the last and the highest among them. A line
 * with a second series (lanes/chart.md, "Second series") names both on each line, the first's value then the second's
 * where it has one ("Mar: This year £1,240, Last year £1,105"), the highest of the first in bold.
 */
function chartLines(component: A2UIComponent, data: Record<string, unknown>, scope: Scope): string[] {
  const highlight = resolveText(component.highlight, data, scope);
  const tone = resolveText(component.tone, data, scope);
  const chart = readChart({
    kind: component.kind,
    points: resolveValue(component.points, data, scope),
    compare: resolveValue(component.compare, data, scope),
    series: resolveValue(component.series, data, scope),
    highlight,
    tone,
  });
  const unit = resolveText(component.unit, data, scope);
  const caption = resolveText(component.caption, data, scope)?.trim();
  if (chart.kind === "groupedBar" || chart.kind === "stackedBar") {
    return multiBarChartLines(chart, unit, highlight, caption);
  }
  if (chart.kind === "sparkline") {
    return sparklineChartLines(chart, unit, caption);
  }
  if (chart.points.length === 0) {
    return [];
  }
  // The highest, the first of a tie: what a channel marks, as it has no bars to see it by.
  const top = chart.points.reduce((best, point, index) => (point.value > chart.points[best].value ? index : best), 0);
  const lines = chartRows(chart.points.length, top).map((index) => {
    const line = chartPointText(chart.points[index], chart.names, unit, CHART_LOCALE);
    return index === top ? `**${line}**` : line;
  });
  return caption ? [...lines, oneLine(caption)] : lines;
}

function buttonStyle(variant: unknown): CardButtonStyle | undefined {
  if (variant === "primary") {
    return "primary";
  }
  if (variant === "danger" || variant === "destructive") {
    return "danger";
  }
  return undefined;
}

/** Parts of one line joined by a middle dot, a part's own trailing dot ("Modern British · ££ ·") not doubled. */
function joinParts(parts: string[]): string {
  return parts
    .map((part) => oneLine(part).replace(/\s*·$/, ""))
    .filter(Boolean)
    .join(" · ");
}

type Walk = {
  byId: Map<string, A2UIComponent>;
  data: Record<string, unknown>;
  /** Inside a choice's row: a Disclosure's folded content stays the web card's. */
  folded?: boolean;
  /** The choice whose options are the buttons: its options are listed only when they carry more than a title. */
  buttonChoiceId?: string;
};

/**
 * A choice's template over a list as long as its options (`{ componentId, path }`): one line per option, the
 * template's words for that item joined, or "" when it says nothing. Undefined when there is no such template.
 * `folded` leaves what the template folds away (a Disclosure) to the web card.
 */
function choiceTemplateLines(
  walk: Walk,
  template: unknown,
  options: Option[],
  scope: Scope,
  depth: number,
  folded: boolean,
): string[] | undefined {
  if (!isPlainObject(template) || typeof template.componentId !== "string" || typeof template.path !== "string") {
    return undefined;
  }
  const items = readBound(template.path, walk.data, scope);
  const drawn = walk.byId.get(template.componentId);
  if (!Array.isArray(items) || !drawn) {
    return undefined;
  }
  return options.slice(0, MAX_LIST_ITEMS).map((_option, index) => {
    const item = items[index];
    const parts = renderComponent({ ...walk, folded }, drawn, isPlainObject(item) ? item : undefined, depth + 1)
      .map(oneLine)
      .filter(Boolean);
    return parts.length > 0 ? joinParts(parts) : "";
  });
}

/**
 * A choice that draws each option from a row template child (`children: { componentId, path }` over a list as
 * long as its options): one line per option, that row's words joined (what a row folds away, its Disclosure,
 * stays the web card's), its title when the row says nothing. A row child of only links and buttons names no
 * option, so its words follow the option's title, as the web card draws it. Undefined for a choice with no row child.
 */
function choiceSlotLines(
  walk: Walk,
  component: A2UIComponent,
  options: Option[],
  scope: Scope,
  depth: number,
): string[] | undefined {
  const under = childrenOnlyControls(component.children, (id) => walk.byId.get(id));
  return choiceTemplateLines(walk, component.children, options, scope, depth, true)?.map((line, index) => {
    const { label, detail = "" } = options[index];
    return under ? joinParts([label, detail, line]) : line || label;
  });
}

function renderComponent(walk: Walk, component: A2UIComponent | undefined, scope: Scope, depth: number): string[] {
  if (!component || depth > MAX_DEPTH) {
    return [];
  }
  const { data } = walk;
  const kind = component.component;
  if (kind === "Button" && actionNameOf(component) === OPEN_ADD_ACCOUNT_ACTION) {
    return [`${buttonLabel(component, walk.byId, data) ?? "Add AI account"}: in Arc, under Admin > Accounts`];
  }
  if (SILENT_COMPONENTS.has(kind)) {
    return [];
  }
  if (kind === "Text") {
    const text = resolveText(component.text, data, scope)?.trim();
    if (!text) {
      return [];
    }
    return [
      typeof component.variant === "string" && /^h[1-4]$/.test(component.variant) ? `**${oneLine(text)}**` : text,
    ];
  }
  if (kind === "Link") {
    const href = resolveText(component.href, data, scope)?.trim();
    const label = oneLine(resolveText(component.label, data, scope) ?? href ?? "");
    if (!label) {
      return [];
    }
    // A call (a `tel:` link, DECISIONS 67) says its number, which a channel's own app makes a link of.
    const number = href && /^tel:/i.test(href) ? oneLine(href.slice(4)) : "";
    if (number) {
      return [label.includes(number) ? label : `${label} ${number}`];
    }
    return [href && /^https:\/\//i.test(href) ? `[${label}](${href})` : label];
  }
  if (kind === "Route") {
    const line = routeLine(component, data, scope);
    return line ? [line] : [];
  }
  if (kind === "Rating") {
    const line = ratingLine(component, data, scope);
    return line ? [line] : [];
  }
  if (kind === "Stepper") {
    return stepperLines(component, data, scope);
  }
  if (kind === "Badge") {
    const label = resolveText(component.label, data, scope)?.trim();
    return label ? [oneLine(label)] : [];
  }
  if (kind === "Mark") {
    // A carrier's or a brand's mark reads as its code (DECISIONS 67); its logo is a picture, which a channel leaves out.
    // A bound code is cut to the canon's cap, as the card cuts it.
    const code = readMarkCode(resolveValue(component.code, data, scope));
    return code ? [code] : [];
  }
  if (kind === "Table") {
    return tableLines(component, data, scope);
  }
  if (kind === "Chart") {
    return chartLines(component, data, scope);
  }
  if (kind === "OrgChart") {
    return orgChartLines(component, data, scope);
  }
  if (kind === "Flow") {
    return flowLines(component, data, scope);
  }
  if (kind === "Timeline") {
    return timelineLines(component, data, scope);
  }
  if (kind === "Meter") {
    return meterLines(component, data, scope);
  }
  if (kind === "FactList") {
    const facts = resolveValue(component.facts, data, scope);
    if (!Array.isArray(facts)) {
      return [];
    }
    const lines = facts.slice(0, MAX_LIST_ITEMS).flatMap((fact) => {
      if (!isPlainObject(fact)) {
        return [];
      }
      const label = resolveText(fact.label, data, scope)?.trim();
      const raw = resolveValue(fact.value, data, scope);
      const value = typeof raw === "string" || typeof raw === "number" ? oneLine(String(raw)) : "";
      return value ? [label ? `${oneLine(label)}: ${value}` : value] : [];
    });
    // The rest is on the card, as a list drawn from the data says (a FactList takes up to the canon's maxListItems).
    return facts.length > MAX_LIST_ITEMS ? [...lines, "…"] : lines;
  }
  if (kind === "Tabs") {
    // Every tab's content, in order: a channel has no tabs to switch. A tab's title leads its block unless the
    // block already says it (a stay's tab named for the stay whose heading names it again); a tab with a pill
    // always leads with its title and the pill after it, as the tile draws them.
    const lines: string[] = [];
    for (const tab of Array.isArray(component.tabs) ? component.tabs.slice(0, MAX_LIST_ITEMS) : []) {
      if (!isPlainObject(tab) || typeof tab.child !== "string") {
        continue;
      }
      const body = renderComponent(walk, walk.byId.get(tab.child), scope, depth + 1);
      const title = resolveText(tab.title, data, scope);
      const named = title ? oneLine(title) : "";
      const pill = tabBadgeText(tab.badge, data, scope);
      const said = !named || body.some((line) => line.toLowerCase().includes(named.toLowerCase()));
      const lead = named ? `**${named}**${pill ? ` · ${pill}` : ""}` : pill;
      const block = said && !pill ? body : lead ? [lead, ...body] : body;
      if (block.length > 0) {
        // A blank line before each tab and after the last sets every tab apart as its own paragraph.
        lines.push("", ...block);
      }
    }
    return lines.length > 0 ? [...lines, ""] : [];
  }
  if (kind === "FormFlow" && Array.isArray(component.steps) && Array.isArray(component.children)) {
    // Step by step, a blank line between: each titled step's name leads what its fields show, so a person on a
    // channel sees what the form asks for even where a step shows nothing (a secret, an empty field).
    const lines: string[] = [];
    component.children.forEach((id, index) => {
      const body = typeof id === "string" ? renderComponent(walk, walk.byId.get(id), scope, depth + 1) : [];
      const step = (component.steps as unknown[])[index];
      const title = isPlainObject(step) && typeof step.title === "string" ? oneLine(step.title) : "";
      const block = title ? [`**${title}**`, ...body] : body;
      if (block.length > 0) {
        lines.push("", ...block);
      }
    });
    return lines.length > 0 ? [...lines, ""] : [];
  }
  if (kind === "TextField") {
    const value = resolveText(component.value, data, scope)?.trim();
    if (!value) {
      return [];
    }
    const label = resolveText(component.label, data, scope)?.trim();
    return label ? [`${oneLine(label)}:`, value] : [value];
  }
  if (CHOICE_COMPONENTS.has(kind)) {
    const options = optionsOf(component, data, scope);
    const slot = choiceSlotLines(walk, component, options, scope, depth);
    // A row's detail (DECISIONS 67) reads on the line under its row: a channel cannot unfold it, so it shows them all.
    const details = choiceTemplateLines(walk, component.detail, options, scope, depth, false);
    const under = (lines: string[]) =>
      details ? lines.flatMap((line, index) => (details[index] ? [line, details[index]] : [line])) : lines;
    if (slot) {
      // Each option as the row the card draws for it; the buttons carry the titles.
      return under(
        component.id === walk.buttonChoiceId
          ? slot.map((line, index) => `${index + 1}. ${line}`)
          : slot.map((line) => `• ${line}`),
      );
    }
    if (component.id === walk.buttonChoiceId) {
      // The buttons carry the titles; the text lists the options only when
      // they say more than their title.
      return options.some((option) => option.detail) || details?.some(Boolean)
        ? under(
            options.map(
              (option, index) => `${index + 1}. ${option.label}${option.detail ? ` · ${option.detail}` : ""}`,
            ),
          )
        : [];
    }
    return under(options.map((option) => `• ${option.label}${option.detail ? ` · ${option.detail}` : ""}`));
  }
  if (kind === "Disclosure" && walk.folded) {
    return [];
  }
  // A single-child surface (a Card, a tile in a grid) is its child's text.
  if (typeof component.child === "string") {
    return renderComponent(walk, walk.byId.get(component.child), scope, depth + 1);
  }
  const children = component.children;
  if (Array.isArray(children)) {
    const parts: string[] = [];
    // How many parts a table row's label drew: one, or none when the row has no label to lead with.
    let labelParts = -1;
    for (let index = 0; index < children.length; index += 1) {
      const id = children[index];
      const child = typeof id === "string" ? walk.byId.get(id) : undefined;
      const nextId = children[index + 1];
      const next = typeof nextId === "string" ? walk.byId.get(nextId) : undefined;
      if (child?.component === "Badge" && isHeading(next)) {
        // A pill over a heading reads after it, on its line.
        const pill = renderComponent(walk, child, scope, depth + 1);
        const heading = renderComponent(walk, next, scope, depth + 1);
        if (pill.length === 1 && heading.length === 1) {
          parts.push(`${heading[0]} · ${pill[0]}`);
          index += 1;
          continue;
        }
      }
      const drawn = renderComponent(walk, child, scope, depth + 1);
      if (index === 0) {
        labelParts = drawn.length;
      }
      parts.push(...drawn);
    }
    if (labelParts === 1 && parts.length > 1 && isTableRow(component, walk.byId)) {
      // A table's row reads as its label and its cells: "Battery: 18 h · 15 h · 16 h".
      return [`${oneLine(parts[0])}: ${joinParts(parts.slice(1))}`];
    }
    // A Row's words read as one line, unless it holds a Table or a Chart, whose lines are their own.
    const block = children.some((id) => typeof id === "string" && holdsBlock(walk.byId.get(id), walk.byId, ownLines));
    return kind === "Row" && parts.length > 1 && !block ? [joinParts(parts)] : parts;
  }
  if (isPlainObject(children) && typeof children.componentId === "string" && typeof children.path === "string") {
    const items = readBound(children.path, data, scope);
    if (!Array.isArray(items)) {
      return [];
    }
    const child = walk.byId.get(children.componentId);
    // An item that holds a fact list keeps its lines, a fact to a line, as the same card listed by id reads (the
    // product-tiles recipe draws a Card per product from its data, DECISIONS 68); any other item is one bullet.
    // A table's rows drawn from the data (the spec-table's, a row per spec) read as the same rows listed by id: a line
    // each, its label first, no bullet.
    const block = holdsBlock(child, walk.byId) || isTableRow(child, walk.byId);
    const lines: string[] = [];
    for (const item of items.slice(0, MAX_LIST_ITEMS)) {
      const parts = renderComponent(walk, child, isPlainObject(item) ? item : undefined, depth + 1);
      if (parts.length > 0) {
        lines.push(...(block ? parts : [`• ${parts.map(oneLine).join(" · ")}`]));
      }
    }
    if (items.length > MAX_LIST_ITEMS) {
      lines.push("…");
    }
    return lines;
  }
  return [];
}

/**
 * Whether a component is a table's row: a Row of Texts led by a caption, the row's label (the compare's spec rows,
 * "Battery" over a cell per product). It reads "Battery: 18 h · 15 h · 16 h".
 */
function isTableRow(component: A2UIComponent | undefined, byId: ReadonlyMap<string, A2UIComponent>): boolean {
  if (component?.component !== "Row" || !Array.isArray(component.children) || component.children.length < 2) {
    return false;
  }
  const cells = component.children.map((id) => (typeof id === "string" ? byId.get(id) : undefined));
  return cells.every((cell) => cell?.component === "Text") && cells[0]?.variant === "caption";
}

/** A component whose lines are a block of their own: a fact a line, a table's rows (DECISIONS 86), a chart's values (DECISIONS 92), or a diagram (T-1204). */
const ownLines = (name: string) =>
  name === "Table" || name === "Chart" || name === "OrgChart" || name === "Flow" || name === "Timeline";
const isBlock = (name: string) => name === "FactList" || ownLines(name);

/** Whether a component, or one it draws by id, is one `is` names (a fact list or a table): its lines are never joined into one. */
function holdsBlock(
  component: A2UIComponent | undefined,
  byId: ReadonlyMap<string, A2UIComponent>,
  is: (name: string) => boolean = isBlock,
  depth = 0,
): boolean {
  if (!component || depth > MAX_DEPTH) {
    return false;
  }
  if (is(component.component)) {
    return true;
  }
  const ids = [
    ...(Array.isArray(component.children) ? component.children : []),
    ...(typeof component.child === "string" ? [component.child] : []),
  ];
  return ids.some((id) => typeof id === "string" && holdsBlock(byId.get(id), byId, is, depth + 1));
}

/** The card's readable text: its title, its summary, then what its components show, bounded. */
function readableText(card: CardProjectionInput, limit: number, buttonChoiceId?: string): string {
  const components = card.spec.components ?? [];
  const byId = new Map(components.map((component) => [component.id, component]));
  const root = byId.get("root") ?? components[0];
  const title = oneLine(card.title);
  const lines = [`**${title}**`];
  if (card.summary?.trim()) {
    lines.push(card.summary.trim());
  }
  const titleLine = `**${title}**`;
  const body = renderComponent({ byId, data: card.data, buttonChoiceId }, root, undefined, 0)
    // A heading bound to the title is the title said again; a heading row keeps what sits beside it.
    .map((line) => (line.startsWith(`${titleLine} · `) ? line.slice(titleLine.length + 3) : line))
    .filter((line) => line !== titleLine && line !== title)
    // One blank line at most between paragraphs, and none at either end.
    .filter((line, index, all) => line !== "" || (index > 0 && index < all.length - 1 && all[index - 1] !== ""));
  if (body.length > 0) {
    lines.push("", ...body);
  }
  return bounded(lines.join("\n"), limit);
}

type Input = { component: A2UIComponent; key: string };

function readInputs(card: CardProjectionInput): { inputs: Input[]; secret: boolean; form: boolean } {
  const inputs: Input[] = [];
  let secret = false;
  let form = false;
  for (const component of card.spec.components ?? []) {
    if (component.component === "VaultField") {
      secret = true;
    }
    if (component.component === "FormFlow") {
      form = true;
    }
    for (const value of Object.values(component)) {
      const path = boundPath(value);
      if (path !== undefined && VAULT_PATH_PATTERN.test(path)) {
        secret = true;
      }
    }
    for (const prop of INPUT_PROPS) {
      const path = boundPath(component[prop]);
      if (path !== undefined && path.startsWith("/") && !VAULT_PATH_PATTERN.test(path) && path.length > 1) {
        inputs.push({ component, key: path.slice(1) });
      }
    }
  }
  return { inputs, secret, form };
}

/** The words a component draws, for a button's label: a Text, or the Texts of a row of them. */
function plainTextOf(
  component: A2UIComponent | undefined,
  byId: Map<string, A2UIComponent>,
  data: Record<string, unknown>,
  depth = 0,
): string | undefined {
  if (!component || depth > 3) {
    return undefined;
  }
  if (component.component === "Text") {
    const text = resolveText(component.text, data, undefined);
    return text?.trim() ? oneLine(text) : undefined;
  }
  if (Array.isArray(component.children)) {
    const parts = component.children
      .map((id) => (typeof id === "string" ? plainTextOf(byId.get(id), byId, data, depth + 1) : undefined))
      .filter((part): part is string => Boolean(part));
    return parts.length > 0 ? parts.join(" ") : undefined;
  }
  return undefined;
}

/**
 * A button's label as the card draws it. Stored, a Button names its content
 * by `child` (the canon compiles the `label` shorthand into a Text child);
 * the shorthand is read too, and an icon-only button's accessibility label.
 */
function buttonLabel(
  component: A2UIComponent,
  byId: Map<string, A2UIComponent>,
  data: Record<string, unknown>,
): string | undefined {
  const shorthand = resolveText(component.label, data, undefined);
  if (shorthand?.trim()) {
    return oneLine(shorthand);
  }
  const fromChild =
    typeof component.child === "string" ? plainTextOf(byId.get(component.child), byId, data) : undefined;
  if (fromChild) {
    return fromChild;
  }
  const accessibility = component.accessibility;
  const spoken =
    isPlainObject(accessibility) && typeof accessibility.label === "string" ? accessibility.label.trim() : "";
  return spoken ? oneLine(spoken) : undefined;
}

/** The final-action buttons the card draws, in the order it lists its components. */
function finalButtons(
  card: CardProjectionInput,
  except?: string,
): Array<{ action: string; label: string; style?: CardButtonStyle }> {
  const out: Array<{ action: string; label: string; style?: CardButtonStyle }> = [];
  const seen = new Set<string>();
  const byId = new Map((card.spec.components ?? []).map((component) => [component.id, component]));
  for (const component of card.spec.components ?? []) {
    if (component.component !== "Button") {
      continue;
    }
    const action = actionNameOf(component);
    if (
      !action ||
      action === except ||
      action === OPEN_ADD_ACCOUNT_ACTION ||
      seen.has(action) ||
      !card.finalActions.includes(action)
    ) {
      continue;
    }
    seen.add(action);
    const label = buttonLabel(component, byId, card.data) ?? action;
    const style = buttonStyle(component.variant);
    out.push({ action, label, ...(style ? { style } : {}) });
  }
  return out;
}

/**
 * The presses the card can be answered with from a channel, or the reason it
 * cannot. Recomputed from the stored card at press time, which is what maps a
 * button's index back to an answer.
 */
function readPresses(
  card: CardProjectionInput,
): { presses: Array<CardPress & { style?: CardButtonStyle }>; choiceId?: string } | { reason: "secret" | "form" } {
  const { inputs, secret, form } = readInputs(card);
  if (secret) {
    return { reason: "secret" };
  }
  if (form) {
    return { reason: "form" };
  }
  const single = inputs.length === 1 ? inputs[0] : undefined;
  if (single && CHOICE_COMPONENTS.has(single.component.component) && single.component.variant !== "multipleSelection") {
    const own = actionNameOf(single.component);
    const action =
      own && card.finalActions.includes(own) ? own : card.finalActions.length === 1 ? card.finalActions[0] : undefined;
    const options = optionsOf(single.component, card.data, undefined);
    if (!action || options.length === 0) {
      return { reason: "form" };
    }
    const presses: Array<CardPress & { style?: CardButtonStyle }> = options.map((option) => ({
      action,
      // A choice answers with the list of what was picked, as the web card's press does.
      values: { [single.key]: [option.value] },
      label: option.label,
    }));
    for (const button of finalButtons(card, action)) {
      presses.push({
        action: button.action,
        values: {},
        label: button.label,
        ...(button.style ? { style: button.style } : {}),
      });
    }
    return { presses, choiceId: single.component.id };
  }
  // Anything to type, pick several of, or tick is the web card's, unless the
  // agent filled it in: a confirm's message is answered as it was written.
  const seeded: Record<string, unknown> = {};
  for (const input of inputs) {
    const value = readDataPath(card.data, `/${input.key}`);
    if (input.component.component !== "TextField" || typeof value !== "string" || !value.trim()) {
      return { reason: "form" };
    }
    seeded[input.key] = value;
  }
  const presses = finalButtons(card).map((button) => ({
    action: button.action,
    values: { ...seeded },
    label: button.label,
    ...(button.style ? { style: button.style } : {}),
  }));
  return presses.length > 0 ? { presses } : { reason: "form" };
}

/** The card as one channel message. `limit` is the channel's message length; `link` the web card's address, when known. */
export function projectCard(card: CardProjectionInput, opts: { limit?: number; link?: string } = {}): CardProjection {
  const limit = Math.max(200, (opts.limit ?? CARD_DEFAULT_TEXT_LIMIT) - CARD_SETTLE_RESERVE_CHARS);
  if (!card.wait || card.finalActions.length === 0) {
    const read = readInputs(card);
    if (!read.secret) {
      return { kind: "display", text: readableText(card, limit) };
    }
  }
  const read = readPresses(card);
  if ("reason" in read || read.presses.length > CARD_MAX_BUTTONS) {
    const reason = "reason" in read ? read.reason : "form";
    const pointer = `${CARD_MARKS[reason]} → ${opts.link ?? "Arc"}`;
    const text = readableText(card, Math.max(100, limit - pointer.length - 2));
    return { kind: "link", text: `${text}\n\n${pointer}`, reason };
  }
  const buttons: CardProjectionButton[] = [];
  for (const [index, press] of read.presses.entries()) {
    const value = cardChoiceValue(card.uiId, card.revision, index);
    if (!value) {
      return {
        kind: "link",
        text: `${readableText(card, limit)}\n\n${CARD_MARKS.form} → ${opts.link ?? "Arc"}`,
        reason: "form",
      };
    }
    buttons.push({
      label: bounded(press.label, CARD_BUTTON_LABEL_MAX_CHARS),
      value,
      ...(press.style ? { style: press.style } : {}),
    });
  }
  return {
    kind: "buttons",
    text: readableText(card, limit, read.choiceId),
    buttons,
    presses: read.presses.map(({ action, values, label }) => ({ action, values, label })),
  };
}

/** What the button at `index` answers with, read from the card as it is now; null when there is no such button. */
export function cardPressAt(card: CardProjectionInput, index: number): CardPress | null {
  const projection = projectCard(card);
  return projection.kind === "buttons" ? (projection.presses[index] ?? null) : null;
}

function sameValues(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length && keys.every((key) => JSON.stringify(a[key]) === JSON.stringify(b[key]))
  );
}

/**
 * The words an answer reads as on the settled message: the label of the
 * button that gives this answer, wherever it was made (a press here, or the
 * web card), else the label of the button that raises the action, else none.
 */
export function cardAnswerLabel(
  card: CardProjectionInput,
  answer: { action: string; values: Record<string, unknown> },
): string | undefined {
  const read = readPresses(card);
  if (!("reason" in read)) {
    const match = read.presses.find(
      (press) => press.action === answer.action && sameValues(press.values, answer.values),
    );
    if (match) {
      return bounded(match.label, CARD_BUTTON_LABEL_MAX_CHARS);
    }
  }
  return finalButtons(card).find((button) => button.action === answer.action)?.label;
}

/**
 * A question's reveal as a settled message ends (DECISIONS 88): what the web card marks once there is a pick, in
 * symbols and the options' own titles, then the note. Right: `✓ <title>`; wrong: `✗ <picked> · ✓ <right>`; nothing
 * picked (closed): `✓ <right>`; several are joined by ", ". Read from the first choice that answers (it has an action)
 * and has a reveal, written or bound to an absolute path, against its pick in the card's data; undefined when there is
 * none or it does not read. The projection of a waiting card never calls it, so a channel sees no answer before the
 * pick.
 */
export function revealLine(card: CardProjectionInput): string | undefined {
  for (const component of card.spec.components ?? []) {
    if (
      component.component !== "ChoiceCards" ||
      actionNameOf(component) === undefined ||
      component.reveal === undefined
    ) {
      continue;
    }
    const revealPath = boundPath(component.reveal);
    if (revealPath !== undefined && !revealPath.startsWith("/")) {
      continue;
    }
    const valuePath = boundPath(component.value);
    const read = readChoiceReveal(
      revealPath !== undefined ? readDataPath(card.data, revealPath) : component.reveal,
      valuePath?.startsWith("/") ? readDataPath(card.data, valuePath) : undefined,
    );
    if (!read) {
      continue;
    }
    const options = optionsOf(component, card.data, undefined);
    const titles = (values: string[]) =>
      values
        .map((value) =>
          bounded(
            options.find((option) => option.value === value)?.label ?? oneLine(value),
            CARD_BUTTON_LABEL_MAX_CHARS,
          ),
        )
        .join(", ");
    const head =
      read.verdict === "wrong" ? `✗ ${titles(read.picked)} · ✓ ${titles(read.answer)}` : `✓ ${titles(read.answer)}`;
    return read.note ? `${head}\n${oneLine(read.note)}` : head;
  }
  return undefined;
}

/** A projected message once its card is answered or closed: the text, then the mark. */
export function settledCardText(text: string, mark: string, label?: string): string {
  return `${text}\n\n${mark}${label ? ` ${label}` : ""}`;
}
