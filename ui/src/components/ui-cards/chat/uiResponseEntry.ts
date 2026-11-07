/**
 * The user entry a card press became, as the runtime wrote it
 * (runtime/src/ui-cards/compose.ts): readable lines (`title: action`, then
 * `key: value`), a blank line, then the marker
 * `<!-- ui_response:<uiId> {"action","round","revision","values","context"?} -->`,
 * the context only when the pressed control had one (which row's button).
 * The doors wiring stamps the same facts as `__playerOne.uiResponse` on the
 * entry. Metadata is read first and the marker is the fallback: the browser's
 * own preview of a press (useChatSync's optimistic row, before the runtime's
 * row lands) has no marker and carries the press as `uiResponse` metadata, so
 * it draws as the same answer from its first frame. The chat draws this entry
 * as a compact answer (UiResponseCard.tsx) and never shows the marker.
 */
import { REOPEN_ACTION } from "./reservedActions";

export const UI_RESPONSE_MARKER_RE = /<!--\s*ui_response:(ui_[a-z2-7]{20})\s+(\{[\s\S]*?\})\s*-->/;

export type UiResponseEntry = {
  uiId: string;
  action: string;
  round: number;
  revision: number;
  values: Record<string, unknown>;
  /** The pressed control's context (which row's button), when it had one. */
  context?: Record<string, unknown>;
  /** The card's title, from the first readable line. */
  title: string;
  /**
   * The runtime's word that the press changed what the card drew (its stamp's `changed`, read when it took the press:
   * once the answer lands its values are the card's data, so the record can no longer tell).
   */
  changed?: true;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const integer = (value: unknown, fallback: number): number => (Number.isInteger(value) ? (value as number) : fallback);

/** The press a row's metadata records: `{ uiId, action, round, revision }`, the runtime's stamp or the browser's own press. */
export type UiResponseStamp = { uiId: string; action: string; round: number; revision: number };

/**
 * The press stamp, read and checked: the runtime writes it on the user row the doors composed from an accepted press
 * (`runtime/src/ui-cards/stamp.ts`, on the wire as `__playerOne.uiResponse`), and the browser puts the same facts on
 * the preview row of a press it sent. Null for anything else.
 */
export function readUiResponseStamp(value: unknown): UiResponseStamp | null {
  if (!isRecord(value)) return null;
  const { uiId, action, round, revision } = value;
  if (typeof uiId !== "string" || !uiId.trim() || typeof action !== "string" || !action.trim()) return null;
  return { uiId: uiId.trim(), action: action.trim(), round: integer(round, 1), revision: integer(revision, 1) };
}

/**
 * A row that is a card's answer, read for the thread: only one whose metadata carries the press stamp, so the runtime
 * (or this browser, for the press it just sent) vouches for it. A marker in a row's text alone is somebody's words:
 * anyone can type one, a visitor in a public chat included, and it must not draw as an answered card's receipt.
 */
export function cardAnswerEntry(text: string, custom?: Record<string, unknown> | undefined): UiResponseEntry | null {
  return readUiResponseStamp(custom?.uiResponse) ? parseUiResponseEntry(text, custom) : null;
}

export function parseUiResponseEntry(text: string, custom?: Record<string, unknown> | undefined): UiResponseEntry | null {
  const meta = isRecord(custom?.uiResponse) ? custom!.uiResponse : null;
  const match = UI_RESPONSE_MARKER_RE.exec(text);
  let body: Record<string, unknown> | null = null;
  if (match) {
    try {
      const parsed: unknown = JSON.parse(match[2]);
      body = isRecord(parsed) ? parsed : null;
    } catch {
      body = null;
    }
  }
  if (!meta && !body) return null;
  const uiId = typeof meta?.uiId === "string" ? meta.uiId : match?.[1];
  const action = typeof meta?.action === "string" ? meta.action : body?.action;
  if (!uiId || typeof action !== "string" || !action) return null;
  const values = isRecord(meta?.values) ? meta.values : isRecord(body?.values) ? body.values : {};
  const context = isRecord(meta?.context) ? meta.context : isRecord(body?.context) ? body.context : undefined;
  const readable = (match ? text.slice(0, match.index) : text).trim().split("\n");
  const first = readable[0] ?? "";
  const suffix = `: ${action}`;
  const title = first.endsWith(suffix) ? first.slice(0, -suffix.length) : first;
  return {
    uiId,
    action,
    round: integer(meta?.round, integer(body?.round, 1)),
    revision: integer(meta?.revision, integer(body?.revision, 1)),
    values,
    ...(context ? { context } : {}),
    title,
    ...(meta?.changed === true ? { changed: true as const } : {}),
  };
}

/** A marker's opening with its card's id begun: a preview's character budget can end a row anywhere after it. */
const UI_RESPONSE_MARKER_START_RE = /<!--\s*ui_response:ui_[a-z2-7]/;
/** The first readable line, `title: action`; an action name is a lowercase letter, then letters, digits, `_` or `-`. */
const READABLE_HEAD_RE = /^(.*): ([a-z][a-z0-9_-]*)$/;

/** A readable line's value: the runtime writes an object (a vault reference, a deck's marks) as its JSON. */
function readableValue(text: string): unknown {
  if (text.startsWith("{")) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      // Words that open with a brace, or JSON cut short: the words.
    }
  }
  return text;
}

/**
 * A press's entry read from its row's text alone, for a preview that quotes the row out of the thread (Active Agents,
 * Search, chat lists: lib/chat-preview-text.ts). With its marker whole, as `parseUiResponseEntry` reads it. With the
 * marker begun but cut short by the preview's character budget, from the readable lines the runtime writes above it
 * (runtime/src/ui-cards/compose.ts: `title: action`, then a `key: value` line per value), which name the same values
 * as text. Null for any other text, a row with no marker at all included.
 *
 * Only for a preview the runtime wrote: its preview readers (`previewTextWithoutForgedMarkers` in compose.ts) neutralise
 * every marker except on the row it stamped as a card's answer, so a marker that reaches here is its word.
 */
export function readUiResponsePreview(text: string): UiResponseEntry | null {
  const whole = parseUiResponseEntry(text);
  if (whole) return whole;
  const start = text.search(UI_RESPONSE_MARKER_START_RE);
  if (start === -1) return null;
  const [head = "", ...lines] = text.slice(0, start).trim().split("\n");
  const named = READABLE_HEAD_RE.exec(head);
  if (!named) return null;
  const values: Record<string, unknown> = {};
  for (const line of lines) {
    const colon = line.indexOf(": ");
    if (colon > 0) values[line.slice(0, colon)] = readableValue(line.slice(colon + 2));
  }
  return { uiId: text.slice(start).match(/ui_[a-z2-7]{20}/)?.[0] ?? "", action: named[2], round: 1, revision: 1, values, title: named[1] };
}

type ThreadRow = { id?: string; role?: string; content?: string | readonly { type?: string; text?: string }[]; metadata?: { custom?: Record<string, unknown> } };

function textOf(row: ThreadRow): string {
  if (typeof row.content === "string") return row.content;
  if (Array.isArray(row.content)) return row.content.filter((p) => p.type === "text" && typeof p.text === "string").map((p) => p.text as string).join("\n");
  return "";
}

/** Whether a later row of the thread superseded this answer: a reopen of the card, or an answer at a higher revision. */
export function supersededInThread(rows: readonly ThreadRow[] | undefined, messageId: string | undefined, entry: Pick<UiResponseEntry, "uiId" | "revision">): boolean {
  if (!rows || !messageId) return false;
  const at = rows.findIndex((row) => row.id === messageId);
  if (at < 0) return false;
  for (const row of rows.slice(at + 1)) {
    if (row.role !== "user") continue;
    const later = cardAnswerEntry(textOf(row), row.metadata?.custom);
    if (!later || later.uiId !== entry.uiId) continue;
    if (later.action === REOPEN_ACTION || later.revision > entry.revision) return true;
  }
  return false;
}
