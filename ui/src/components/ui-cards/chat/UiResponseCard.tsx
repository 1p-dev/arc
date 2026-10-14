/**
 * The answer a card press leaves in the chat, drawn in place of the raw user
 * entry the way UserPromptResponseCard draws a user_prompt answer, as the
 * demo's answer chip (planning/ui-cards/demo/player-one-cards-v2.html, AnswerBubble):
 * one line in a white chip with a tick, the words of the control that was
 * pressed and then what was chosen or typed ("Book · Harbour House"), never
 * the action name. Labels and option titles come from the card's record when
 * this page has read it (the mount above shares it through
 * chat/cardRecords.ts); without it the line falls back to the keys and values
 * the runtime wrote. A later reopen or revision of the same card dims the
 * answer and marks it "changed", as the demo does; a dismiss and a reopen
 * carry their own glyph, and the reopen row is never itself "changed". The
 * answer to a question whose answer the card reveals (DECISIONS 88) carries the
 * reveal's own mark, a green tick when right and a red cross when wrong. A field
 * left empty is left out of the line, and a vault field reads only "secret". The card's title is read to a screen
 * reader before the line. The marker is never shown. The browser's own preview of a press (useChatSync's optimistic
 * row, which carries the press as metadata) draws this same chip, so the row has its final size from its first frame.
 */
import { useCallback, useSyncExternalStore } from "react";
import { Check, RotateCcw, X } from "lucide-react";
import { useAuiState } from "@assistant-ui/store";
import type { CardRecord } from "../host/cardRecord";
import { readCardLoad, subscribeCardRecord } from "./cardRecords";
import { deckMarkCounts, revealVerdict } from "./quiz";
import { DISMISS_ACTION, REOPEN_ACTION } from "./reservedActions";
import { supersededInThread, type UiResponseEntry } from "./uiResponseEntry";
import { VAULT_VALUE_PREFIX } from "./vaultCapture";
import "../styles/tokens.css";
import "../styles/surfaces.css";
import "../styles/chat.css";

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

/** The label of the control that raises `action`: its own label, or its Text child's words. */
function actionLabel(record: CardRecord, action: string): string | undefined {
  const byId = new Map(record.spec.components.map((component) => [component.id, component]));
  for (const component of record.spec.components) {
    const event = (component.action as { event?: { name?: unknown } } | undefined)?.event;
    if (event?.name !== action) continue;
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
    if (value.source === "vault") return "secret";
    return Object.entries(value)
      .map(([k, v]) => `${k}: ${plain(v)}`)
      .join(", ");
  }
  return "";
}

/** What kind of press the row was: an answer, the card dismissed, or the answer withdrawn to change it. */
export type UiResponseKind = "answer" | "dismissed" | "withdrawn";

export type UiResponseSummary = { title: string; text: string; kind: UiResponseKind };

/** The words the bubble shows for an entry, with the card's own labels where the record is at hand. */
export function describeUiResponse(entry: UiResponseEntry, record: CardRecord | null): UiResponseSummary {
  const title = record?.title || entry.title;
  const kind: UiResponseKind = entry.action === DISMISS_ACTION ? "dismissed" : entry.action === REOPEN_ACTION ? "withdrawn" : "answer";
  // A reopen carries values only as a deck's Start over, its marks cleared (DECISIONS 93): the person started the deck
  // again rather than changing an answer (live check 2026-10-12).
  if (kind === "withdrawn") return { title, text: Object.keys(entry.values).length > 0 ? "Started over" : "Changed the answer", kind };
  const parts: string[] = [];
  for (const [key, value] of Object.entries(entry.values)) {
    // A field left empty says nothing: "Your name:" with no name is noise on a one-line answer.
    if (value === "" || value === null || value === undefined || (Array.isArray(value) && value.length === 0)) continue;
    // A deck's marks (DECISIONS 88) read as the counts the deck showed, never a card and a word for each.
    const marks = deckMarkCounts(value);
    if (marks) {
      parts.push(`Knew ${marks.knew} · Not yet ${marks.notYet}`);
      continue;
    }
    const field = record ? fieldFor(record, key) : null;
    // A vault field says only that a secret went: the browser's preview of the press holds its ticket id there, the
    // runtime's row the vault reference, and the line must read the same for both.
    if (key.startsWith(VAULT_VALUE_PREFIX)) {
      parts.push(`${field?.label ?? keyLabel(key)}: secret`);
    } else if (field?.titles) {
      parts.push((Array.isArray(value) ? value : [value]).map((item) => field.titles!.get(String(item)) ?? String(item)).join(", "));
    } else {
      parts.push(`${field?.label ?? keyLabel(key)}: ${plain(value)}`);
    }
  }
  // Which row's control it was (a Shortlist on each product): the row's own words, as the press resolved them.
  for (const value of Object.values(entry.context ?? {})) {
    const text = plain(value);
    if (text) parts.push(text);
  }
  // The pressed control's own words lead; without the record, what the press was.
  const label = (record && actionLabel(record, entry.action)) ?? (kind === "dismissed" ? "Dismissed" : parts.length ? undefined : "Confirmed");
  return { title, text: [label, ...parts].filter(Boolean).join(" · "), kind };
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

const GLYPHS: Record<UiResponseKind, typeof Check> = { answer: Check, dismissed: X, withdrawn: RotateCcw };

export function UiResponseCard({ entry, messageId }: { entry: UiResponseEntry; messageId?: string }) {
  const load = useSyncExternalStore(
    useCallback((listener: () => void) => subscribeCardRecord(entry.uiId, listener), [entry.uiId]),
    useCallback(() => readCardLoad(entry.uiId), [entry.uiId]),
  );
  const record = load.status === "ready" ? load.record : null;
  const summary = describeUiResponse(entry, record);
  // Only an answer is changed by a later one; the row that withdrew it is not an answer.
  const superseded = useAuiState((s) => summary.kind !== "withdrawn" && supersededInThread(s.thread.messages as never, messageId, entry));
  const verdict = answerVerdict(entry, record);
  const Glyph = verdict === "wrong" ? X : GLYPHS[summary.kind];
  return (
    <div className="ui-card uc-response" data-ui-cards="response" data-ui-id={entry.uiId} data-kind={summary.kind} data-verdict={verdict ?? undefined} data-superseded={superseded}>
      <span className="uc-response-tick uc-round" aria-hidden="true">
        <Glyph size={14} strokeWidth={2} />
      </span>
      <span className="uc-response-text">
        {summary.title ? <span className="sr-only">{summary.title}: </span> : null}
        {summary.text}
        {verdict ? <span className="sr-only">{verdict === "wrong" ? ", not right" : ", right"}</span> : null}
      </span>
      {superseded ? <span className="uc-response-was">changed</span> : null}
    </div>
  );
}
