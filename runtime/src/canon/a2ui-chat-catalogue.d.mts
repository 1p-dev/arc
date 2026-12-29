/**
 * Types for the Player One chat card catalogue. The implementation is plain `.mjs`
 * because the UI bundles it, the runtime imports it and the skill generator
 * runs it under node; this declaration is what lets each of them consume the
 * same file with types, the way `flowdown/entry-point-schema.d.mts` does.
 */

export const A2UI_VERSION: "v0.9.1";
export const CATALOGUE_ID: "player-one-chat";
export const CATALOGUE_VERSION: 1;

export interface Limits {
  readonly maxComponents: 120;
  readonly maxDepth: 12;
  readonly maxRenderedNodes: 400;
  readonly maxListItems: 100;
  readonly maxVaultFields: 8;
  readonly maxActionNames: 20;
  readonly maxDataBytes: 262144;
  readonly maxTextChars: 100000;
  readonly maxLabelChars: 80;
  /** A choice's value, never shown: a file chip's workspace path. */
  readonly maxOptionValueChars: 1024;
  /** An input component's label (the question it asks); buttons, badges, options and tabs use maxLabelChars. */
  readonly maxFieldLabelChars: 400;
}
export const LIMITS: Limits;

export type Tone = "neutral" | "brand" | "success" | "warning" | "danger" | "info";
export const TONES: readonly Tone[];

/** The 49 lucide icon names a card may draw. */
export const ICONS: readonly string[];
/** Lucide names kept for Player One's own chrome; a card naming one is refused. */
export const RESERVED_ICONS: readonly string[];
/** The pure functions the engine registers. */
export const FUNCTIONS: readonly string[];

export const ID_PATTERN: RegExp;
export const ACTION_NAME_PATTERN: RegExp;
/** The close-without-answer every card already has. */
export const DISMISS_ACTION: "dismiss";
/** The operator's change of mind on an answered card: it opens again for a new round. */
export const REOPEN_ACTION: "reopen";
/** `ui_response`, `dismiss`, `reopen`, and `__*` for any name starting with two underscores. */
export const RESERVED_ACTIONS: readonly ["ui_response", "dismiss", "reopen", "__*"];
export const VAULT_PATH_PATTERN: RegExp;
/** The `<name>` part of VAULT_PATH_PATTERN on its own, for `VaultField.persist.name`. */
export const VAULT_NAME_PATTERN: RegExp;
/** The vault kinds whose secrets span lines; a VaultField of one of them is long unless it asks for `shortText`. */
export const VAULT_LONG_TEXT_KINDS: readonly ["private-key", "certificate", "credential-bundle"];
/** Does this VaultField take its secret in the long shape: its `variant`, else its own `kind` (never its `persist` block's). */
export function vaultFieldTakesLongText(
  field: { variant?: unknown; kind?: unknown; [prop: string]: unknown } | null | undefined,
): boolean;

/** A ChoicePicker or Segmented option; `description` is ChoicePicker's only. */
export interface ChoiceOption {
  label: string | DataBinding | FunctionCall;
  value: string;
  description?: string;
}

/** A VaultField's "Save permanently" offer: what the vault stores the capture under. */
export interface VaultPersist {
  name: string;
  title?: string;
  description?: string;
  kind?:
    | "secret-text"
    | "secure-note"
    | "api-key"
    | "private-key"
    | "certificate"
    | "password"
    | "oauth-bundle"
    | "credential-bundle";
  tags?: string[];
  aliases?: string[];
  /** The checkbox label; default "Save permanently". */
  label?: string;
  /** Whether the checkbox starts ticked. */
  default?: boolean;
}
export const LINK_PROTOCOLS: readonly ["https:", "mailto:", "tel:"];
export const MEDIA_PROTOCOLS: readonly ["https:"];

export type PropKind =
  | "string"
  | "number"
  | "boolean"
  | "enum"
  | "binding"
  | "child"
  | "children"
  | "action"
  | "checks"
  | "object";

export interface PropSpec {
  readonly kind: PropKind;
  readonly required?: boolean;
  readonly enum?: readonly string[];
  /** Characters for a string, items for a list. */
  readonly max?: number;
  /**
   * A `{ path }` binding may stand in for the literal. For an `enum` prop only
   * a binding may (Badge.tone), never a function call; a literal must still be
   * one of `enum`.
   */
  readonly bindable?: boolean;
}

export type ChildrenArity = "none" | "single" | "list";

export interface ComponentSpec {
  readonly props: Readonly<Record<string, PropSpec>>;
  readonly children: ChildrenArity;
}

export type ComponentName =
  | "Text"
  | "Icon"
  | "Row"
  | "Column"
  | "List"
  | "Card"
  | "Divider"
  | "Button"
  | "TextField"
  | "CheckBox"
  | "ChoicePicker"
  | "Slider"
  | "DateTimeInput"
  | "Badge"
  | "ChoiceCards"
  | "Stepper"
  | "Grid"
  | "FactList"
  | "Link"
  | "ConfirmField"
  | "KeyValueField"
  | "VaultField"
  | "FormFlow"
  | "Disclosure"
  | "SortableList"
  | "CardStack"
  | "Tabs"
  | "Image"
  | "AudioPlayer"
  | "Segmented"
  | "Route"
  | "Rating"
  | "Mark"
  | "Table"
  | "Chart"
  | "OrgChart"
  | "Flow"
  | "Timeline"
  | "Meter";

export const COMPONENTS: Readonly<Record<ComponentName, ComponentSpec>>;

/**
 * How far a Stepper's bar is filled (DECISIONS 67): its `progress` held to the
 * share from 0 to 1, or null when there is no number and so no bar.
 */
export function readStepProgress(value: unknown): number | null;

/** A Rating's scale when the card names none: five stars. */
export const RATING_DEFAULT_SCALE: 5;
/** The largest scale a Rating takes: a score out of ten. */
export const RATING_MAX_SCALE: 10;

/** The most characters a Mark carries (DECISIONS 67): a carrier's code, a brand's or a person's initials. */
export const MARK_MAX_CHARS: 3;

/**
 * A Mark's code as drawn and as a channel reads it: one line, trimmed, cut to
 * MARK_MAX_CHARS characters (grapheme clusters). Empty when there is nothing to draw.
 */
export function readMarkCode(value: unknown): string;

/** One Table cell as the card draws it and a channel reads it (DECISIONS 86); null when there is nothing to draw. */
export interface TableCell {
  text: string;
  numeric: boolean;
  tone?: Tone;
  mark?: string;
}

export function readTableCell(value: unknown): TableCell | null;

/** A Table's column as `readTable` reads it: the heading, the key, where its cells sit, whether it takes the room left. */
export interface TableColumn {
  label: string;
  key: string;
  align: "start" | "end" | "center";
  fill: boolean;
}

/**
 * A Table as the card draws it and a channel reads it: the columns, each row's cells in column order, and `lead`,
 * the index of the last column that names a row (the first column holding text, with any figures before it).
 */
export function readTable(
  columns: unknown,
  rows: unknown,
): { columns: TableColumn[]; rows: Array<Array<TableCell | null>>; lead: number };

/** What a person says of a card on a deck that turns over (DECISIONS 88): the words of the two buttons under its back. */
export type DeckMark = "knew" | "not-yet";
export const DECK_MARKS: readonly ["knew", "not-yet"];
/**
 * A deck's marks as its answer carries them, `{ <card value>: mark }` with at least one card, or null for anything
 * else (a prototype key, a word that is no mark, an empty record).
 */
export function readDeckMarks(value: unknown): Record<string, DeckMark> | null;
/** A question's reveal against the pick (DECISIONS 88): the answer as a list, the note, what was picked, the verdict. */
export interface ChoiceRevealReading {
  answer: string[];
  note?: string;
  picked: string[];
  verdict: "right" | "wrong" | "none";
}
/** Null when the reveal does not read; the pick is a string (the web) or a list (a channel). */
export function readChoiceReveal(reveal: unknown, value: unknown): ChoiceRevealReading | null;
/** Whether a ChoiceCards' `children` draw only links and buttons, so the option keeps its own fields above them. */
export function childrenOnlyControls(
  children: unknown,
  get: (id: string) => { component: string; child?: unknown; children?: unknown } | undefined,
  depth?: number,
): boolean;
/** Whether a card holds a question with an action whose answer has been shown: a reveal that reads and a pick, by absolute paths. */
export function choiceRevealed(card: unknown, data: unknown): boolean;
/**
 * A question starts unpicked: a ChoiceCards with a reveal whose `value` binds an absolute path finds nothing there in
 * the data it is shown with, else it is refused at `/data<path>`. Not part of `checkBoundLists`, so `ui_update` may
 * set the pick.
 */
export function checkUnpickedQuestions(card: unknown, data: unknown): { ok: true } | { ok: false; errors: CardError[] };
/**
 * A question's pick is one of its options: a ChoiceCards with a reveal whose `value` binds an absolute path holds
 * there nothing, or an option's value (a string, or a list of them, one only on a question that takes one pick), else
 * it is refused at `/data<path>` with the values. `ui_update` holds a typed answer's pick to it.
 */
export function checkQuestionPicks(card: unknown, data: unknown): { ok: true } | { ok: false; errors: CardError[] };
/**
 * A list of files starts with every file kept: a ChoicePicker with `displayStyle: "files"` whose `value` binds an
 * absolute path holds there every offered path in the data it is shown with, else it is refused at `/data<path>`.
 * Not part of `checkBoundLists`, so the kept list is the person's once the card is shown.
 */
export function checkFilesStartKept(card: unknown, data: unknown): { ok: true } | { ok: false; errors: CardError[] };

/**
 * Once shown, a list of files' kept list is the person's: between the data a card holds and the data an update would
 * leave, no offered file is taken back, a path offered in both is kept exactly as before, a newly offered path is
 * kept, and on an answered card nothing in the list changes; else refused at `/data<kept path>`, one error per list.
 */
export function checkFileListUpdate(
  card: unknown,
  before: unknown,
  after: unknown,
  state?: { answered?: boolean },
): { ok: true } | { ok: false; errors: CardError[] };

/** The longest word an answered card reads as (`Button.doneLabel`): "Sent", "Booked", "Review requested". */
export const DONE_LABEL_MAX_CHARS: 24;
/**
 * What each action reads as once it answers the card, from the buttons that raise it (`Button.doneLabel`): the
 * action's name to its word. An action no button names is not in it, and reads "Answered" and "Done".
 */
export function readDoneLabels(components: unknown): Map<string, string>;
/** The notes field each action asks for (`Button.notes`): the action's name to the path of the TextField. */
export function readNotesFields(components: unknown): Map<string, string>;
/** The notes field's key a press is missing (no other field changed and no notes written), or null. */
export function missingNotes(
  components: unknown,
  data: unknown,
  action: string,
  values: Record<string, unknown>,
): string | null;
/**
 * The fields a person edits in place: the `value` an input, a choice or a segmented control binds at an absolute path,
 * in card order, each once; never a vault field's. Saved as the person types, read back by the agent, and what tells a
 * button the card has changed.
 */
export function readEditableFieldPaths(components: unknown): string[];
/** Whether a field holds what it held: equal values, or two empty ones (nothing, "", an empty list). */
export function sameFieldValue(a: unknown, b: unknown): boolean;

/** The most files a ChoicePicker with `displayStyle: "files"` offers, and keeps: a refusal past it, never a cut. */
export const FILE_CHIPS_MAX: 10;
/**
 * A card within `maxRenderedNodes` once its lists are expanded against `data`: refused at the longest list it repeats
 * a component over, with how many of its items fit, else at `/components`. Run after `checkBoundLists`.
 */
export function checkRenderedNodes(card: unknown, data: unknown): { ok: true } | { ok: false; errors: CardError[] };

/**
 * The one reading of a binding path against `data`, a relative path against `scope` (a template item's pointer). The
 * runtime's readers use it, and the browser's engine reads every path the canon takes the same way.
 */
export function resolveBindingPath(path: string, data: unknown, scope: string): unknown;

/**
 * The links that open a card's collapsed fields (`TextField.collapsed`), by the id of the field each sits in: in a
 * Column, the nearest one-line TextField before it that is not collapsed, with only collapsed fields between; the
 * links sit inside its box, at its end. Each link is the field's id and its label as written. A collapsed field with
 * none has no link, and the renderer draws it open.
 */
export function readCollapsedFields(components: unknown): Map<string, Array<{ id: string; label: string }>>;

/** All five Chart kinds (DECISIONS 92; D-1204). */
export type ChartKind = "bar" | "line" | "groupedBar" | "stackedBar" | "sparkline";
export const CHART_KINDS: readonly ["bar", "line", "groupedBar", "stackedBar", "sparkline"];

/** The most points a Chart draws, by kind (DECISIONS 92; D-1204): a refusal past it, written or bound, never a cut. */
export const CHART_MAX_POINTS: Readonly<{
  bar: 12;
  line: 60;
  groupedBar: 8;
  stackedBar: 12;
  sparkline: 30;
}>;

/** The most series a multi-series Chart draws, by kind (D-1204). */
export const CHART_MAX_SERIES: Readonly<{
  line: 2;
  groupedBar: 4;
  stackedBar: 5;
}>;

/** One Chart point as `readChart` reads it: its label on one line, its value, and on a two-line chart the second line's value there. */
export interface ChartPoint {
  label: string;
  value: number;
  /** The second series' value at this label (lanes/chart.md, "Second series"); absent where it has none, a gap. */
  compare?: number;
}

/** One category group on `groupedBar` or `stackedBar` as `readChart` reads it. */
export interface ChartGroup {
  label: string;
  values: Array<number | null>;
  total: number;
  /** Whole-percent shares summing to 100 on `stackedBar` (largest-remainder rounding). */
  shares?: number[];
}

/** A Chart as the card draws it and a channel reads it (DECISIONS 92; D-1204), from its props with any binding resolved. */
export interface ChartReading {
  kind: ChartKind;
  points: ChartPoint[];
  /** The index of the highlighted point (or category group on multi-series bar kinds), or -1. */
  mark: number;
  /** The two lines' names, points' first, when a line draws a second series; else null. */
  names: [string, string] | null;
  /** Multi-series category groups on `groupedBar` and `stackedBar`; absent on `bar`/`line`/`sparkline`. */
  groups?: ChartGroup[];
  /** Series names for `groupedBar` and `stackedBar`; absent on `bar`/`line`/`sparkline`. */
  series?: string[];
  /** Validated accent tone on `sparkline` (defaults to `"brand"`); absent on other kinds. */
  tone?: Tone;
}

export function readChart(
  chart:
    | {
        kind?: unknown;
        points?: unknown;
        highlight?: unknown;
        compare?: unknown;
        series?: unknown;
        tone?: unknown;
      }
    | null
    | undefined,
): ChartReading;

/** OrgChart caps (T-1204 / D-1204). */
export const ORG_CHART_MAX_DEPTH: 4;
export const ORG_CHART_MAX_NODES: 30;
export const ORG_CHART_MAX_CHILDREN: 12;
export const ORG_CHART_BADGE_MAX_CHARS: 24;

/** One recursive node in an `OrgChart` as `readOrgChart` reads it. */
export interface OrgChartNode {
  title: string;
  subtitle?: string;
  note?: string;
  badge?: string;
  tone?: Tone;
  children?: OrgChartNode[];
}

/** Read and normalise an `OrgChart` root tree; returns null when absent or invalid. */
export function readOrgChart(root: unknown): OrgChartNode | null;

/** Flow caps and vocabularies (T-1204 / D-1204). */
export const FLOW_MAX_NODES: 16;
export const FLOW_MAX_EDGES: 28;
export const FLOW_NODE_LABEL_MAX_CHARS: 48;
export const FLOW_NODE_SUBLABEL_MAX_CHARS: 72;
export const FLOW_EDGE_LABEL_MAX_CHARS: 32;
export const FLOW_NODE_ID_PATTERN: RegExp;
export type FlowNodeStatus = "todo" | "active" | "done" | "error" | "skipped";
export const FLOW_NODE_STATUSES: readonly ["todo", "active", "done", "error", "skipped"];
export type FlowEdgeStyle = "solid" | "dashed";
export const FLOW_EDGE_STYLES: readonly ["solid", "dashed"];
export type FlowDirection = "lr" | "tb";
export const FLOW_DIRECTIONS: readonly ["lr", "tb"];

export interface FlowNodeReading {
  id: string;
  label: string;
  sublabel?: string;
  tone?: Tone;
  /** Effective tone: explicit `tone`, else derived from `status`, else `"neutral"`. */
  resolvedTone: Tone;
  status?: FlowNodeStatus;
  icon?: string;
}

export interface FlowEdgeReading {
  from: string;
  to: string;
  label?: string;
  tone: Tone;
  style: FlowEdgeStyle;
  /** True when DFS classifies this edge as cycle-closing (retry/return back-edge). */
  backEdge: boolean;
}

export interface FlowReading {
  direction: FlowDirection;
  nodes: FlowNodeReading[];
  edges: FlowEdgeReading[];
  /** Node ids in topological forward-layer order. */
  order: string[];
  /** Forward longest-path layer index (0-based) by node id. */
  layers: Record<string, number>;
}

/** Read and classify a `Flow` diagram; never throws on malformed data. */
export function readFlow(
  flow: { nodes?: unknown; edges?: unknown; direction?: unknown } | null | undefined,
): FlowReading;

/** Timeline caps (T-1204 / D-1204). */
export const TIMELINE_MAX_ROWS: 24;
export const TIMELINE_MAX_MILESTONES: 8;
export const TIMELINE_LABEL_MAX_CHARS: 48;
export const TIMELINE_SUBLABEL_MAX_CHARS: 48;
export const TIMELINE_GROUP_MAX_CHARS: 32;
export const TIMELINE_MILESTONE_LABEL_MAX_CHARS: 32;
export const TIMELINE_TODAY_LABEL_MAX_CHARS: 24;
export const TIMELINE_UNIT_MAX_CHARS: 16;

export type TimelineMode = "date" | "numeric";

export interface TimelineRowReading {
  label: string;
  sublabel?: string;
  group?: string;
  /** Plotted start coordinate (UTC epoch ms or numeric offset). */
  start: number;
  /** Plotted end coordinate (inclusive day-end UTC ms for date-only bars, else exact end). */
  end: number;
  /** Exact parsed start coordinate (00:00 UTC ms or numeric offset), for label formatting. */
  rawStart: number;
  /** Exact parsed end coordinate (00:00 UTC ms or numeric offset), for label formatting. */
  rawEnd: number;
  hasTime: boolean;
  progress?: number;
  tone: Tone;
  milestone: boolean;
}

export interface TimelineMilestoneReading {
  label: string;
  at: number;
  hasTime: boolean;
  tone: Tone;
}

export interface TimelineReading {
  mode: TimelineMode;
  hasTime: boolean;
  rows: TimelineRowReading[];
  milestones: TimelineMilestoneReading[];
  today: number | null;
  todayLabel: string;
  unit: string;
  min: number;
  max: number;
  todayPosition: "in" | "before" | "after" | null;
}

/** Read a `Timeline` using pure UTC ISO parsing or non-negative numeric offsets; never throws. */
export function readTimeline(
  timeline:
    | { rows?: unknown; milestones?: unknown; today?: unknown; todayLabel?: unknown; unit?: unknown }
    | null
    | undefined,
): TimelineReading;

/** A `Meter` as `readMeter` reads it (T-1204 / D-1204). */
export interface MeterReading {
  value: number;
  max: number;
  target: number | null;
  percent: number;
  scaleMax: number;
  fillRatio: number;
  tickRatio: number | null;
  exceeded: boolean;
  tone: Tone;
  label: string;
  targetLabel: string;
}

/** Read a `Meter`; returns null when `value` or `max` is missing or invalid so empty tile slots collapse cleanly. */
export function readMeter(
  meter:
    | { value?: unknown; max?: unknown; target?: unknown; tone?: unknown; label?: unknown; targetLabel?: unknown }
    | null
    | undefined,
): MeterReading | null;

/**
 * A Chart's value as written on a bar and in a channel's list: the figures in `locale`, at most two decimals, a
 * currency sign before them, "%" straight after, any other unit after a space.
 */
export function chartValueText(value: number, unit: unknown, locale?: string): string;

/**
 * One Chart point in words, for a screen reader and a channel: "Label: value", or on a line with a second series
 * "Label: Name value, Other value", the second only where it has one.
 */
export function chartPointText(
  point: ChartPoint,
  names: [string, string] | null,
  unit: unknown,
  locale?: string,
): string;

/** A Route's `from` or `to` as stored: a bare string in the input is stored as `{ label }`. */
export interface RouteEnd {
  label: string;
  sublabel?: string;
}

/**
 * What a Route's `stops` says: a whole number or digits alone are a count; a
 * label starting with a whole number ("1 stop") is a count and a label; any
 * other label is only a label. Null when there is nothing to draw.
 */
export function readRouteStops(value: unknown): { count?: number; label?: string } | null;

/** One field of a record in a record-list prop; a `child` field names another component of the card. */
export interface RecordFieldSpec {
  readonly kind: PropKind | "url" | "any";
  readonly required?: boolean;
  readonly enum?: readonly string[];
  readonly max?: number;
  /**
   * An `object` field that is a record of its own (a tab's `badge`: `{ label, tone? }`): these are its fields, each a
   * literal; the field binds only as a whole.
   */
  readonly fields?: Readonly<Record<string, RecordFieldSpec>>;
}

/** The record-list props, `"Component.prop"` to the fields each record may hold (`Tabs.tabs`: a title, a child and a badge). */
export const RECORD_FIELDS: Readonly<Record<string, Readonly<Record<string, RecordFieldSpec>>>>;
export const COMPONENT_NAMES: readonly ComponentName[];
export const CHOICE_COMPONENT_NAMES: readonly ComponentName[];
export const INPUT_COMPONENT_NAMES: readonly ComponentName[];
export const COLLECTION_COMPONENT_NAMES: readonly ComponentName[];

/** A `{ path }` binding into the data model. */
export interface DataBinding {
  path: string;
}

/** A call to one of FUNCTIONS. */
export interface FunctionCall {
  call: string;
  args?: Record<string, unknown>;
  returnType?: "string" | "number" | "boolean" | "array" | "object" | "any" | "void";
}

export interface CardAction {
  event: { name: string; context?: Record<string, unknown> };
}

export interface CheckRule {
  condition: boolean | DataBinding | FunctionCall;
  message: string;
}

/** A child list: ids, or a template drawn once per item of the list at `path`. */
export type ChildList = string[] | { componentId: string; path: string };

/**
 * One component in the official A2UI v0.9.1 flat form: `id`, the component
 * name under `component`, and the props beside them.
 */
export interface A2UIComponent {
  id: string;
  /**
   * A `ComponentName` in a valid card. Any string here, because the validator
   * reads this shape before it refuses an unknown name.
   */
  component: string;
  [prop: string]: unknown;
}

export interface CardSpec {
  version?: string;
  root?: "root";
  components: A2UIComponent[];
  /** Checked with `validateDataModel` when present; not part of the stored spec. */
  data?: Record<string, unknown>;
}

export interface CardError {
  /** A JSON pointer into the input as the caller sent it. */
  path: string;
  message: string;
  hint?: string;
}

export type CardValidation =
  | { ok: true; card: CardSpec & { version: "v0.9.1"; root: "root" } }
  | { ok: false; errors: CardError[] };

/**
 * Validate a card and return it normalised (shorthand compiled, dropped props
 * gone, version set), or at most eight located errors. Never throws.
 */
export function validateCardStructure(input: unknown): CardValidation;

/**
 * Check a data model: a plain JSON object within `maxDataBytes`, with no
 * `__vault` key and no prototype key anywhere.
 */
export function validateDataModel(data: unknown): { ok: true } | { ok: false; errors: CardError[] };

/**
 * Nodes drawn once templates are expanded against `data`, each template
 * component counted once per bound item, up to the list's cap (the rule
 * `checkBoundLists` holds: `maxListItems`, a ChoiceCards' rows at its
 * options' cap). Counting stops once the total passes `maxRenderedNodes`.
 */
export function countRenderedNodes(card: unknown, data: unknown): number;

/**
 * Every list a card reads from `data` against the most the component reading
 * it takes: a capped prop bound to the data (`ChoiceCards.options` at most 12,
 * `Stepper.steps`, `FactList.facts`, ...) and a list a component is repeated
 * over (at most `maxListItems`; a ChoiceCards' rows at its options' cap).
 * Refused at a pointer into the data (`/data/items`) with the count, the cap
 * and what to do instead; each list once. A Table's rows are held to its
 * columns, a question's reveal to its options, and a marked deck's cards to a
 * value each (DECISIONS 86, 88). At most eight; never throws.
 */
export function checkBoundLists(card: unknown, data: unknown): { ok: true } | { ok: false; errors: CardError[] };
/** Validate bound `OrgChart` trees in `card` against `data` (also invoked by `checkBoundLists`). */
export function orgChartInData(card: unknown, data: unknown): { ok: true } | { ok: false; errors: CardError[] };
/** Validate bound/mixed `Flow` diagrams in `card` against `data` (also invoked by `checkBoundLists`). */
export function flowInData(card: unknown, data: unknown): { ok: true } | { ok: false; errors: CardError[] };
/** Validate bound/mixed `Chart` components in `card` against `data` (also invoked by `checkBoundLists`). */
export function chartInData(card: unknown, data: unknown): { ok: true } | { ok: false; errors: CardError[] };
/** Validate bound/mixed `Timeline` components in `card` against `data` (also invoked by `checkBoundLists`). */
export function timelineInData(card: unknown, data: unknown): { ok: true } | { ok: false; errors: CardError[] };
/** Validate bound `Meter` components in `card` against `data` (also invoked by `checkBoundLists`). */
export function meterInData(card: unknown, data: unknown): { ok: true } | { ok: false; errors: CardError[] };

/** `https:`, `mailto:`, `tel:`, a Player One path (`/...`) or `workspace://`. The renderer asks this before opening a bound href. */
export function isAllowedLinkHref(value: unknown): boolean;
export function isAppPath(value: unknown): boolean;
export function isWorkspaceHref(value: unknown): boolean;
/** `https:` only, and never an SVG. */
export function isAllowedMediaUrl(value: unknown): boolean;
