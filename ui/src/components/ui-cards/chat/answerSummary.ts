/**
 * The words a card press's answer row shows (UiResponseCard.tsx), pure: the card's title, the pressed control's words,
 * and one row per answer. Labels and option titles come from the card's record when this page has read it (the mount
 * above shares it through chat/cardRecords.ts); without it the rows fall back to the keys and values the runtime wrote.
 *
 * One answer reads as the demo's one-line chip ("Book · Harbour House"). Two or more read as a receipt: the card's
 * title, then one field per line, its short label and then its value (operator, 2026-10-20: a two-field form joined on
 * one line with " · " under labels that were the fields' whole help text). The short label and the word a secret reads
 * as come from readBack.ts, which the answered card's own fields read too. The layout follows from the press alone, so
 * the row keeps its shape when the record arrives after it was drawn. A field left empty is left out, a vault field
 * reads only "Saved to vault" (never its ticket id or its vault reference), and a value of several lines shows its first.
 */
import type { CardRecord } from "../host/cardRecord";
import { pressChangedCard } from "./changed";
import { deckMarkCounts, revealVerdict } from "./quiz";
import { cutAtWord, SECRET_ANSWER, shortFieldLabel } from "./readBack";
import { DISMISS_ACTION, REOPEN_ACTION } from "./reservedActions";
import type { UiResponseEntry } from "./uiResponseEntry";
import { VAULT_VALUE_PREFIX } from "./vaultCapture";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readPath(data: Record<string, unknown>, path: string): unknown {
  let current: unknown = data;
  for (const segment of path.replace(/^\//, "").split("/")) {
    if (segment === "") continue;
    if (!isRecord(current) && !Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/** A prop's value with a `{ path }` binding resolved against the card's data. */
function resolved(record: CardRecord, raw: unknown): unknown {
  if (isRecord(raw) && typeof raw.path === "string" && typeof raw.componentId !== "string") return readPath(record.data, raw.path);
  return raw;
}

function optionTitles(record: CardRecord, raw: unknown): Map<string, string> | null {
  const list = resolved(record, raw);
  if (!Array.isArray(list)) return null;
  const titles = new Map<string, string>();
  for (const item of list) {
    if (typeof item === "string") titles.set(item, item);
    else if (isRecord(item)) {
      const value = typeof item.value === "string" ? item.value : typeof item.id === "string" ? item.id : null;
      if (value === null) continue;
      const title = [item.title, item.label].find((candidate) => typeof candidate === "string" && candidate);
      titles.set(value, (title as string | undefined) ?? value);
    }
  }
  return titles;
}

const VALUE_PROPS = new Set(["value", "selections", "selected"]);

/** The component that writes the field at `/key`: its label and, when it lists them, its option titles. */
function fieldFor(record: CardRecord, key: string): { label?: string; titles: Map<string, string> | null } | null {
  for (const component of record.spec.components) {
    for (const [prop, raw] of Object.entries(component)) {
      if (!VALUE_PROPS.has(prop) || !isRecord(raw) || raw.path !== `/${key}`) continue;
      const label = resolved(record, component.label);
      return { label: typeof label === "string" && label ? label : undefined, titles: optionTitles(record, component.options ?? component.items) };
    }
  }
  return null;
}

/**
 * The label of the control that raises `action`: its own label, or its Text child's words; on a press that changed the
 * card, a button's `changedLabel`, the words it read as when pressed ("Review changes" for "Suggest changes").
 */
function actionLabel(record: CardRecord, action: string, changed = false): string | undefined {
  const byId = new Map(record.spec.components.map((component) => [component.id, component]));
  for (const component of record.spec.components) {
    const event = (component.action as { event?: { name?: unknown } } | undefined)?.event;
    if (event?.name !== action) continue;
    if (changed && typeof component.changedLabel === "string" && component.changedLabel) return component.changedLabel;
    for (const prop of ["label", "chooseLabel", "submitLabel"]) {
      const text = resolved(record, component[prop]);
      if (typeof text === "string" && text) return text;
    }
    const child = typeof component.child === "string" ? byId.get(component.child) : undefined;
    const text = child ? resolved(record, child.text) : undefined;
    if (typeof text === "string" && text) return text;
  }
  return undefined;
}

/** The notes field the action's button asks for (`Button.notes`), whose text is no change of the card's. */
function notesOf(record: CardRecord, action: string): string | undefined {
  const button = record.spec.components.find(
    (component) => (component.action as { event?: { name?: unknown } } | undefined)?.event?.name === action && typeof component.notes === "string",
  );
  return button?.notes as string | undefined;
}

function keyLabel(key: string): string {
  const last = key.split("/").filter(Boolean).at(-1) ?? key;
  const words = last.replace(/[-_]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : key;
}

function plain(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (Array.isArray(value)) return value.map(plain).filter(Boolean).join(", ");
  if (isRecord(value)) {
    if (value.source === "vault") return SECRET_ANSWER;
    return Object.entries(value)
      .map(([k, v]) => `${k}: ${plain(v)}`)
      .join(", ");
  }
  return "";
}

/** The longest value a row shows; a longer one is cut, so one pasted wall of text cannot fill the thread. */
const VALUE_MAX_CHARS = 200;

/** A value as one row shows it: its first line, marked when more follow, and never longer than the cap. */
export function answerValue(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const first = lines[0] ?? "";
  if (first.length > VALUE_MAX_CHARS) return cutAtWord(first, VALUE_MAX_CHARS);
  return lines.length > 1 ? `${first} …` : first;
}

/** What kind of press the row was: an answer, the card dismissed, or the answer withdrawn to change it. */
export type UiResponseKind = "answer" | "dismissed" | "withdrawn";

/**
 * One answer: the field's short label (none for a pick on a one-line chip, a deck's counts or a row's context), its
 * value, and whether it is a secret. A pick's label is the field's own when it has one, shown on a receipt only.
 */
export type UiResponseRow = { label?: string; value: string; pick?: true; secret?: true };

export type UiResponseSummary = {
  title: string;
  kind: UiResponseKind;
  /** The pressed control's words, or what the press was ("Dismissed", "Changed the answer"); left out of a receipt when the card has no other answer. */
  lead?: string;
  rows: UiResponseRow[];
  /** One answer or none: the one-line chip. Two or more: the receipt, a line per field. */
  layout: "line" | "receipt";
  /** The same words as plain text: the chip's line, or the receipt's title, lead and fields each on a line of their own. */
  text: string;
};

function rowsOf(entry: UiResponseEntry, record: CardRecord | null): UiResponseRow[] {
  const rows: UiResponseRow[] = [];
  for (const [key, value] of Object.entries(entry.values)) {
    // A field left empty says nothing: "Your name:" with no name is noise.
    if (value === "" || value === null || value === undefined || (Array.isArray(value) && value.length === 0)) continue;
    // A deck's marks (DECISIONS 88) read as the counts the deck showed, never a card and a word for each.
    const marks = deckMarkCounts(value);
    if (marks) {
      rows.push({ value: `Knew ${marks.knew} · Not yet ${marks.notYet}`, pick: true });
      continue;
    }
    const field = record ? fieldFor(record, key) : null;
    const label = (field?.label && shortFieldLabel(field.label)) || undefined;
    // A vault field says only that a secret went: the browser's preview of the press holds its ticket id there, the
    // runtime's row the vault reference, and the row must read the same for both.
    if (key.startsWith(VAULT_VALUE_PREFIX)) {
      rows.push({ label: label ?? keyLabel(key), value: SECRET_ANSWER, secret: true });
    } else if (field?.titles) {
      const titles = (Array.isArray(value) ? value : [value]).map((item) => field.titles!.get(String(item)) ?? String(item));
      rows.push({ ...(label ? { label } : {}), value: answerValue(titles.join(", ")), pick: true });
    } else {
      rows.push({ label: label ?? keyLabel(key), value: answerValue(plain(value)) });
    }
  }
  // Which row's control it was (a Shortlist on each product): the row's own words, as the press resolved them.
  for (const value of Object.values(entry.context ?? {})) {
    const text = answerValue(plain(value));
    if (text) rows.push({ value: text, pick: true });
  }
  return rows;
}

/** The words the row shows for an entry, with the card's own labels where the record is at hand. */
export function describeUiResponse(entry: UiResponseEntry, record: CardRecord | null): UiResponseSummary {
  const title = record?.title || entry.title;
  const kind: UiResponseKind = entry.action === DISMISS_ACTION ? "dismissed" : entry.action === REOPEN_ACTION ? "withdrawn" : "answer";
  // A reopen carries values only as a deck's Start over, its marks cleared (DECISIONS 93): the person started the deck
  // again rather than changing an answer (live check 2026-10-12).
  if (kind === "withdrawn") {
    const lead = Object.keys(entry.values).length > 0 ? "Started over" : "Changed the answer";
    return { title, kind, lead, rows: [], layout: "line", text: lead };
  }
  const rows = rowsOf(entry, record);
  // Whether the press changed what the card drew. The runtime's stamp says so once it took the press (`entry.changed`):
  // when the answer lands its values become the card's data, so the record alone reads every answered press as no
  // change. Before then (this browser's own preview of the press) the record still holds what the card drew, read at
  // the press's own round and revision: a card the agent has changed since no longer holds what the press was made on.
  const changed =
    entry.changed === true ||
    (record !== null && record.round === entry.round && record.revision === entry.revision && pressChangedCard(record.spec, record.data, entry.values, notesOf(record, entry.action)));
  if (rows.length >= 2) {
    // The pressed control's words say nothing when it is the card's one answer (a form's Submit); otherwise they say which.
    const onlyAnswer = record?.finalActions.length === 1 && record.finalActions[0] === entry.action;
    const lead = record && !onlyAnswer ? actionLabel(record, entry.action, changed) : undefined;
    const lines = [title, lead, ...rows.map((row) => (row.label ? `${row.label}: ${row.value}` : row.value))];
    return { title, kind, ...(lead ? { lead } : {}), rows, layout: "receipt", text: lines.filter(Boolean).join("\n") };
  }
  // The pressed control's own words lead; without the record, what the press was.
  const lead = (record && actionLabel(record, entry.action, changed)) ?? (kind === "dismissed" ? "Dismissed" : rows.length ? undefined : "Confirmed");
  const parts = rows.map((row) => (row.label && !row.pick ? `${row.label}: ${row.value}` : row.value));
  return { title, kind, ...(lead ? { lead } : {}), rows, layout: "line", text: [lead, ...parts].filter(Boolean).join(" · ") };
}

/**
 * The reveal's own right or wrong for an answer to a question the card reveals (DECISIONS 88), by the pick the press
 * sent; null for any other press, or before the page holds the record. The bubble draws it in place of the plain tick,
 * which read "right" beside a wrong pick (live check 2026-10-12, fault 5).
 */
export function answerVerdict(entry: UiResponseEntry, record: CardRecord | null): "right" | "wrong" | null {
  if (!record || entry.action === DISMISS_ACTION || entry.action === REOPEN_ACTION) return null;
  return revealVerdict(record.spec, record.data, entry.values);
}
