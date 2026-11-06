import { UI_ID_PATTERN } from "./ids.js";
import { readUiResponseStamp, type UiResponseStamp } from "./stamp.js";
import type { CardRecord, UiResponseMarkerBody } from "./types.js";

/**
 * The user text a press becomes (seam S5), composed by the server and never
 * by the browser: readable lines the operator and the agent both read, a
 * blank line, then one HTML-comment marker the agent correlates by.
 *
 *   Choose a plan: choose
 *   plan: pro
 *   seats: 5
 *
 *   <!-- ui_response:ui_abc... {"action":"choose","round":1,"revision":1,"values":{"plan":"pro","seats":5}} -->
 *
 * The readable lines carry no English framing: the title, the action and the
 * values are the operator's own words and data, so the text reads the same in
 * every language. A press's context (which row's button: `product: Kestrel`)
 * follows the values as lines of its own, and in the marker after them, only
 * when the press had one. The marker body is the standard shape S5 fixes.
 *
 * Nothing in a value can break out: a `<` in the readable part is escaped so
 * no second marker can be typed in through a field, newlines are folded so a
 * value cannot start a line of its own, and `-->` inside the JSON is written
 * as `-->` (the same JSON value) so the comment closes where the server
 * closed it.
 */

export const UI_RESPONSE_MARKER_PREFIX = "<!-- ui_response:";

/** One marker anywhere in a text: the id and the JSON body. */
const MARKER_RE = /<!--\s*ui_response:(ui_[a-z2-7]{20})\s+(\{[\s\S]*?\})\s*-->/g;

function escapeReadable(value: string): string {
  return (
    value
      // oxlint-disable-next-line no-control-regex -- stripping control characters is the point.
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
      .replace(/\r?\n/g, " ")
      .replace(/</g, "&lt;")
  );
}

function readableValue(value: unknown): string {
  if (typeof value === "string") {
    return escapeReadable(value);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (value === null || value === undefined) {
    return "";
  }
  if (Array.isArray(value)) {
    return value.map((item) => readableValue(item)).join(", ");
  }
  return escapeReadable(JSON.stringify(value));
}

function markerJson(body: UiResponseMarkerBody): string {
  // Key order is fixed by construction, so the bytes are the same for the
  // same answer whatever order the caller's object had.
  const ordered: UiResponseMarkerBody = {
    action: body.action,
    round: body.round,
    revision: body.revision,
    values: body.values,
    ...(body.context && Object.keys(body.context).length > 0 ? { context: body.context } : {}),
  };
  return JSON.stringify(ordered).replace(/-->/g, "--\\u003e");
}

export function buildUiResponseMarker(uiId: string, body: UiResponseMarkerBody): string {
  return `${UI_RESPONSE_MARKER_PREFIX}${uiId} ${markerJson(body)} -->`;
}

/**
 * The word after a kept list's key on the line naming the files the person took off a list of files (`file-chips.ts`):
 * `attachments removed: drafts/old.docx`. A protocol word like `reopen` and `skipped`, which the `ui-cards` skill
 * teaches; the values are the agent's own paths. An addition to seam S5's readable lines, ruled in by the operator on
 * 2026-11-06 (the agent must know what was kept and what was removed); the marker and what a press carries are as before.
 */
export const REMOVED_FILES_WORD = "removed";

/** A list of paths as the answer writes them: each a JSON string, so a path holding ", " reads as one path. */
function readablePaths(paths: readonly unknown[]): string {
  return escapeReadable(`[${paths.map((path) => JSON.stringify(path)).join(", ")}]`);
}

export function composeUiResponseText(params: {
  card: Pick<CardRecord, "uiId" | "title">;
  action: string;
  round: number;
  revision: number;
  values: Record<string, unknown>;
  context?: Record<string, unknown>;
  /**
   * The paths each list of files the press carries offered, by its kept list's key (`offeredFiles`). The kept list's
   * line is followed by one naming the paths the person took off, when any were, so the agent reads both; a list that
   * offered none (an email with nothing attached) is said in no line at all. The marker carries the kept list in
   * `values` either way.
   */
  files?: Readonly<Record<string, readonly string[]>>;
}): { text: string; marker: string } {
  const lines: string[] = [`${escapeReadable(params.card.title)}: ${escapeReadable(params.action)}`];
  for (const [key, value] of Object.entries(params.values)) {
    const offered = params.files && Object.hasOwn(params.files, key) ? params.files[key] : undefined;
    if (offered && offered.length === 0) {
      continue;
    }
    const kept: unknown[] = Array.isArray(value) ? value : [];
    lines.push(`${escapeReadable(key)}: ${offered ? readablePaths(kept) : readableValue(value)}`);
    const removed = offered?.filter((path) => !kept.includes(path)) ?? [];
    if (removed.length > 0) {
      lines.push(`${escapeReadable(key)} ${REMOVED_FILES_WORD}: ${readablePaths(removed)}`);
    }
  }
  // A context key a value already says, the same, is not said twice (the marker keeps both).
  for (const [key, value] of Object.entries(params.context ?? {})) {
    if (!(key in params.values) || JSON.stringify(params.values[key]) !== JSON.stringify(value)) {
      lines.push(`${escapeReadable(key)}: ${readableValue(value)}`);
    }
  }
  const marker = buildUiResponseMarker(params.card.uiId, {
    action: params.action,
    round: params.round,
    revision: params.revision,
    values: params.values,
    context: params.context,
  });
  return { text: `${lines.join("\n")}\n\n${marker}`, marker };
}

export type ParsedUiResponseMarker = { uiId: string; body: UiResponseMarkerBody };

/** Every well-formed marker in a text, in order. A malformed one is skipped. */
export function parseUiResponseMarkers(text: string): ParsedUiResponseMarker[] {
  const found: ParsedUiResponseMarker[] = [];
  for (const match of text.matchAll(MARKER_RE)) {
    const uiId = match[1];
    if (!UI_ID_PATTERN.test(uiId)) {
      continue;
    }
    let body: unknown;
    try {
      body = JSON.parse(match[2]);
    } catch {
      continue;
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      continue;
    }
    const record = body as Record<string, unknown>;
    if (
      typeof record.action !== "string" ||
      !Number.isInteger(record.round) ||
      !Number.isInteger(record.revision) ||
      !record.values ||
      typeof record.values !== "object" ||
      Array.isArray(record.values)
    ) {
      continue;
    }
    const context = record.context;
    found.push({
      uiId,
      body: {
        action: record.action,
        round: record.round as number,
        revision: record.revision as number,
        values: record.values as Record<string, unknown>,
        ...(context && typeof context === "object" && !Array.isArray(context)
          ? { context: context as Record<string, unknown> }
          : {}),
      },
    });
  }
  return found;
}

export function textCarriesUiResponseMarker(text: string): boolean {
  return text.includes(UI_RESPONSE_MARKER_PREFIX);
}

/**
 * Marker hygiene for model context: a `ui_response` marker that did not come
 * through `acceptUiResponse` is escaped so the agent reads it as quoted text
 * and never as an answer. The angle brackets of the comment are replaced; the
 * body stays readable, so the agent still sees what was typed.
 */
export function escapeUiResponseMarkers(text: string, keep?: (marker: ParsedUiResponseMarker) => boolean): string {
  return text.replace(MARKER_RE, (whole) => {
    if (keep) {
      const [parsed] = parseUiResponseMarkers(whole);
      if (parsed && keep(parsed)) {
        return whole;
      }
    }
    return whole.replace(/^<!--/, "&lt;!--").replace(/-->$/, "--&gt;");
  });
}

/** Every marker opening, closed or not: a preview's character budget can end a row inside its marker. */
const MARKER_OPENING_RE = /<!--(?=\s*ui_response:)/g;
/** One marker as a preview may hold it: its opening, its body, and its close or the end of a text cut short. */
const MARKER_SPAN_RE = /<!--(\s*ui_response:[\s\S]*?)(?:-->|$)/g;

/**
 * A transcript row's text as a preview may quote it: `sessions.preview`, a
 * session's last message and the chat catalogue's `lastText`. The UI's chat
 * lists read a card's answer from its `ui_response` marker, whole or cut
 * short, and draw it as the answer's receipt (`ui/src/lib/chat-preview-text.ts`),
 * so the marker must be the runtime's word: it survives only on a user row
 * that carries the press stamp (`uiResponse`), which only the doors write from
 * an accepted press and whose text the door composed itself. On every other
 * row (a message the operator typed, a visitor's in a public chat, an agent's
 * reply) each marker loses its comment delimiters and reads as the words that
 * were typed in it, as a list shows them; a text whose markers were nested so
 * that removing one opens another has every opening left escaped as `&lt;!--`.
 * Linear either way, and nothing that comes out can be read as a marker.
 */
export function previewTextWithoutForgedMarkers(message: unknown, text: string): string {
  if (!text.includes("<!--")) {
    return text;
  }
  const stampedAnswer =
    Boolean(message) &&
    typeof message === "object" &&
    (message as { role?: unknown }).role === "user" &&
    readUiResponseStamp(message) !== undefined;
  if (stampedAnswer) {
    return text;
  }
  const words = text.replace(MARKER_SPAN_RE, (_whole, body: string) => body.trim());
  return words.search(MARKER_OPENING_RE) === -1 ? words : words.replace(MARKER_OPENING_RE, "&lt;!--");
}

/** Is this the marker of the press the stamp records: same card, action, round and revision? */
function markerOfStamp(stamp: UiResponseStamp): (marker: ParsedUiResponseMarker) => boolean {
  return (marker) =>
    marker.uiId === stamp.uiId &&
    marker.body.action === stamp.action &&
    marker.body.round === stamp.round &&
    marker.body.revision === stamp.revision;
}

type MessageLike = {
  role?: unknown;
  content?: unknown;
  provenance?: unknown;
  clientMessageId?: unknown;
  __playerOne?: unknown;
};

/**
 * Was this user message written by a card press? The press's row carries the
 * press key the door stamped as `clientMessageId`, and the caller tells us
 * which keys were presses (the store knows: `pressKey` on answered rows).
 */
export type PressKeyLookup = (clientMessageId: string) => boolean;

function readMessageClientId(message: MessageLike): string | undefined {
  const direct = message.clientMessageId;
  if (typeof direct === "string" && direct.trim()) {
    return direct.trim();
  }
  const wire = message.__playerOne;
  if (wire && typeof wire === "object" && !Array.isArray(wire)) {
    const nested = (wire as Record<string, unknown>).clientMessageId;
    if (typeof nested === "string" && nested.trim()) {
      return nested.trim();
    }
  }
  return undefined;
}

/**
 * Where history becomes model context: every user message whose text carries
 * a `ui_response` marker but whose `clientMessageId` is not a press the store
 * accepted gets its markers escaped. Messages without a marker are returned
 * as the same object, so the caller's identity-based caches are untouched.
 *
 * The store remembers one press key per card, so an earlier answer on a card
 * that was reopened and answered again, or any answer after a rebuild, is no
 * longer a key it knows. Those rows still carry the press the door accepted
 * as their `uiResponse` stamp, which only the runtime writes (the guard
 * stamps it from the accepted press; no door takes it from a client): the
 * one marker that stamp names is kept, and any other marker in the same text
 * is escaped.
 */
export function neutraliseForgedUiResponseMarkers<T extends MessageLike>(
  messages: T[],
  isPressKey: PressKeyLookup,
): T[] {
  return messages.map((message) => {
    if (message.role !== "user") {
      return message;
    }
    const clientId = readMessageClientId(message);
    if (clientId && isPressKey(clientId)) {
      return message;
    }
    const stamp = readUiResponseStamp(message);
    const keep = stamp ? markerOfStamp(stamp) : undefined;
    const escape = (text: string): string => escapeUiResponseMarkers(text, keep);
    if (typeof message.content === "string") {
      if (!textCarriesUiResponseMarker(message.content)) {
        return message;
      }
      const escaped = escape(message.content);
      return escaped === message.content ? message : { ...message, content: escaped };
    }
    if (!Array.isArray(message.content)) {
      return message;
    }
    let changed = false;
    const content = message.content.map((block: unknown) => {
      if (!block || typeof block !== "object") {
        return block;
      }
      const candidate = block as { type?: unknown; text?: unknown };
      if (
        candidate.type === "text" &&
        typeof candidate.text === "string" &&
        textCarriesUiResponseMarker(candidate.text)
      ) {
        const escaped = escape(candidate.text);
        if (escaped === candidate.text) {
          return block;
        }
        changed = true;
        return { ...candidate, text: escaped };
      }
      return block;
    });
    return changed ? { ...message, content } : message;
  });
}
