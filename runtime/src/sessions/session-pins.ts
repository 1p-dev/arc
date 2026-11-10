/**
 * What is pinned to a session (operator, 2026-11-10), as pure rules: the
 * stored pins, what a change makes them, and the size warning. Files and texts
 * live in `SessionEntry.pins`. A skill or a tool lives in its loader's one
 * store (`loadedSkills`, `loadedTools`), and its entry here only records who
 * pinned it and when. The writes and the loaders are `agents/pins/`'s.
 */
import { randomUUID } from "node:crypto";
import type { SessionEntry, SessionPin } from "../config/sessions/types.js";

export type { SessionPin };
export type PinKind = SessionPin["kind"];
export type PinnedBy = SessionPin["by"];

/** The operator as a pinner: a pin made through the gateway's `pins.*` methods. */
export const OPERATOR_PINNER: PinnedBy = { operator: true };

/** Whether two pinners are the same session, or both the operator. */
export function samePinner(a: PinnedBy, b: PinnedBy): boolean {
  return "operator" in a || "operator" in b ? "operator" in a && "operator" in b : a.sessionKey === b.sessionKey;
}

export const PIN_KINDS: readonly PinKind[] = ["file", "text", "skill", "tool"];

/** Files and texts together: an add past this is warned, an add past the refusal limit refused (operator, 2026-11-10). */
export const PINS_WARNING_BYTES = 64 * 1024;
/** "a limit of say 150k - that covers 99% of models. Anything bigger than that is mad anyway" (operator, 2026-11-10). */
export const PINS_REFUSE_BYTES = 150 * 1024;
/**
 * One text pin at most. A process bound, not a size ruling: a text is stored
 * on the session's row, which every read and write of the row parses
 * (operator, 2026-11-10). Anything longer is a file.
 */
export const MAX_PIN_TEXT_BYTES = 64 * 1024;
export const MAX_PIN_TITLE_LENGTH = 80;

/** A file's or a text's own id, stored with it. */
export function newPinId(kind: "file" | "text", random: () => string = randomUUID): string {
  return `${kind}:${random().replace(/-/g, "").slice(0, 8)}`;
}

/** A skill's or a tool's id: its name, which is how its loader's store holds it. */
export function loadedPinId(kind: "skill" | "tool", name: string): string {
  return `${kind}:${name}`;
}

/** Files and texts: the pins the `pinned-files` entry delivers, in the order they were pinned. */
export function isDeliveredPin(pin: SessionPin): boolean {
  return pin.kind === "file" || pin.kind === "text";
}

/** A row is outside the process: a stored pin is held to its shape before anything reads it. */
function isStoredPin(value: unknown): value is SessionPin {
  if (!value || typeof value !== "object") {
    return false;
  }
  const pin = value as Record<string, unknown>;
  const by = pin.by as Record<string, unknown> | undefined;
  const pinner =
    !!by &&
    (by.operator === true ||
      (typeof by.sessionKey === "string" && (by.label === undefined || typeof by.label === "string")));
  return (
    typeof pin.id === "string" &&
    PIN_KINDS.includes(pin.kind as PinKind) &&
    typeof pin.value === "string" &&
    (pin.title === undefined || typeof pin.title === "string") &&
    pinner &&
    typeof pin.at === "number" &&
    Number.isFinite(pin.at)
  );
}

/** The session's pins, each held to its shape. */
export function readSessionPins(entry: Pick<SessionEntry, "pins"> | undefined): SessionPin[] {
  return Array.isArray(entry?.pins) ? entry.pins.filter(isStoredPin) : [];
}

function samePin(a: SessionPin, b: Pick<SessionPin, "kind" | "value" | "title">): boolean {
  return a.kind === b.kind && a.value === b.value && (a.kind !== "text" || (a.title ?? "") === (b.title ?? ""));
}

/**
 * The pins with `pin` added. The same file, the same text and title, or the
 * same skill or tool already there is `existing`, and nothing changes, so a
 * repeated call is harmless and the first pinner is kept.
 */
export function withPin(pins: readonly SessionPin[], pin: SessionPin): { pins: SessionPin[]; existing?: SessionPin } {
  const existing = pins.find((held) => samePin(held, pin));
  return existing ? { pins: [...pins], existing } : { pins: [...pins, pin] };
}

/** The pins without the one `id` names, and which that was. */
export function withoutPin(pins: readonly SessionPin[], id: string): { pins: SessionPin[]; removed?: SessionPin } {
  const removed = pins.find((pin) => pin.id === id);
  return { pins: pins.filter((pin) => pin !== removed), removed };
}

/** The pins with every skill or tool record whose name has left its loader's store dropped. */
export function withoutStaleLoaded(
  pins: readonly SessionPin[],
  loaded: { skills: readonly string[]; tools: readonly string[] },
): SessionPin[] {
  return pins.filter(
    (pin) =>
      (pin.kind !== "skill" || loaded.skills.includes(pin.value)) &&
      (pin.kind !== "tool" || loaded.tools.includes(pin.value)),
  );
}

export type TextPinRead = { ok: true; value: string; title?: string } | { ok: false; message: string };

/** A text pin at the boundary: some text, within `MAX_PIN_TEXT_BYTES`, and an optional one-line title. */
export function readTextPin(text: unknown, title: unknown): TextPinRead {
  if (typeof text !== "string" || !text.trim()) {
    return { ok: false, message: "A text pin needs the text itself, not empty." };
  }
  if (text.includes("\u0000")) {
    return { ok: false, message: "A text pin cannot contain a NUL character." };
  }
  if (Buffer.byteLength(text, "utf8") > MAX_PIN_TEXT_BYTES) {
    return {
      ok: false,
      message: `A text pin is at most ${MAX_PIN_TEXT_BYTES / 1024} KB: pin a file for anything longer.`,
    };
  }
  if (title === undefined || title === null || title === "") {
    return { ok: true, value: text };
  }
  // oxlint-disable-next-line no-control-regex -- a title is one line; a control character is what this refuses.
  if (typeof title !== "string" || /[\u0000-\u001f\u007f]/.test(title)) {
    return { ok: false, message: "A text pin's title is one line of plain text." };
  }
  const trimmed = title.trim();
  if (trimmed.length > MAX_PIN_TITLE_LENGTH) {
    return { ok: false, message: `A text pin's title is at most ${MAX_PIN_TITLE_LENGTH} characters.` };
  }
  return trimmed ? { ok: true, value: text, title: trimmed } : { ok: true, value: text };
}

/** How a pin is named in the size warning: a file by its path, a text by its title. */
export function pinSizeLabel(pin: SessionPin): string {
  if (pin.kind !== "text") {
    return pin.value;
  }
  return pin.title ? `text ${JSON.stringify(pin.title)}` : `text ${pin.id}`;
}

export function kilobytes(bytes: number): string {
  return `${Number((bytes / 1024).toFixed(1))} KB`;
}

function largestThree(sizes: ReadonlyArray<{ label: string; bytes: number }>): string {
  return sizes
    .toSorted((a, b) => b.bytes - a.bytes)
    .slice(0, 3)
    .map((size) => `${size.label} (${kilobytes(size.bytes)})`)
    .join(", ");
}

/**
 * What an add of files and texts may do, judged on the sizes the session's
 * files and texts would have together: refused past `PINS_REFUSE_BYTES`,
 * warned past `PINS_WARNING_BYTES`. Judged only when a pin is added: a pin
 * already in place is always delivered (operator, 2026-11-10).
 */
export function pinsSizeVerdict(
  sizes: ReadonlyArray<{ label: string; bytes: number }>,
): { ok: true; total: number; warning?: string } | { ok: false; message: string } {
  const total = sizes.reduce((sum, size) => sum + size.bytes, 0);
  if (total > PINS_REFUSE_BYTES) {
    return {
      ok: false,
      message:
        `This would take the pinned files and texts to ${kilobytes(total)}, past the ${kilobytes(PINS_REFUSE_BYTES)} a session may hold. ` +
        `The largest: ${largestThree(sizes)}. Shorten or remove one first, or pin one short index file that names the others to read when needed.`,
    };
  }
  if (total <= PINS_WARNING_BYTES) {
    return { ok: true, total };
  }
  return {
    ok: true,
    total,
    warning:
      `The pinned files and texts come to ${kilobytes(total)}, past ${kilobytes(PINS_WARNING_BYTES)}. ` +
      "Every pin is given again in full after each compaction, so this much is taken from every context window. " +
      `The largest: ${largestThree(sizes)}. ` +
      `Reorganize them if you can: shorten or merge them, or pin one short index file that names the others to read when needed. A session holds at most ${kilobytes(PINS_REFUSE_BYTES)}.`,
  };
}
