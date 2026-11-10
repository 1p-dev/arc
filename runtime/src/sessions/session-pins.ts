/**
 * What is pinned to a session (operator, 2026-11-10): files, texts, skills
 * and tools, which any session may pin to itself or to a session below it,
 * each recorded with who pinned it and when. Arc uses pins; it does not own
 * them.
 *
 * Files and texts live in `SessionEntry.pins` and reach the model together as
 * the `pinned-files` entry (`agents/pi-embedded-runner/pinned-files-context.ts`).
 * A skill or a tool has one store, its loader's (`loadedSkills`,
 * `loadedTools`): its entry here only records who pinned it and when, and an
 * entry whose name has left that store means nothing and is dropped on the
 * next write.
 *
 * Pure: what the stored pins are, what a change makes them, and the size
 * warning. The store write and the loaders are `agents/pins/`'s.
 */
import { randomUUID } from "node:crypto";
import type { SessionEntry, SessionPin } from "../config/sessions/types.js";
import { MAX_PIN_BYTES } from "./pinned-files.js";

export type { SessionPin };
export type PinKind = SessionPin["kind"];
export type PinnedBy = NonNullable<SessionPin["by"]>;

export const PIN_KINDS: readonly PinKind[] = ["file", "text", "skill", "tool"];

/**
 * Past this, files and texts together, `add` and `list` warn; nothing is
 * refused for size (operator, 2026-11-10).
 */
export const PINS_WARNING_BYTES = 64 * 1024;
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

function isPinner(value: unknown): value is PinnedBy {
  if (!value || typeof value !== "object") {
    return false;
  }
  const by = value as Record<string, unknown>;
  return typeof by.sessionKey === "string" && (by.label === undefined || typeof by.label === "string");
}

/** A row is outside the process: a stored pin is held to its shape before anything reads it. */
function isStoredPin(value: unknown): value is SessionPin {
  if (!value || typeof value !== "object") {
    return false;
  }
  const pin = value as Record<string, unknown>;
  return (
    typeof pin.id === "string" &&
    PIN_KINDS.includes(pin.kind as PinKind) &&
    typeof pin.value === "string" &&
    (pin.title === undefined || typeof pin.title === "string") &&
    (pin.by === undefined || isPinner(pin.by)) &&
    (pin.at === undefined || (typeof pin.at === "number" && Number.isFinite(pin.at)))
  );
}

/**
 * The session's pins. A row an older build wrote has only `pinnedFiles`: each
 * path is a file pin, in its stored order, with the pinner unknown, under an
 * id its position gives, so `list` and `remove` agree until the next write
 * stores real ones.
 */
export function readSessionPins(entry: Pick<SessionEntry, "pins" | "pinnedFiles"> | undefined): SessionPin[] {
  if (Array.isArray(entry?.pins)) {
    return entry.pins.filter(isStoredPin);
  }
  const legacy = Array.isArray(entry?.pinnedFiles) ? entry.pinnedFiles : [];
  return legacy
    .filter((path): path is string => typeof path === "string")
    .map((value, index) => ({ id: `file:m${index + 1}`, kind: "file", value }));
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

/** The pins with every skill or tool entry whose name has left its loader's store dropped. */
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

/** A text pin at the boundary: some text, within the process bound, and an optional one-line title. */
export function readTextPin(text: unknown, title: unknown): TextPinRead {
  if (typeof text !== "string" || !text.trim()) {
    return { ok: false, message: "A text pin needs the text itself, not empty." };
  }
  if (text.includes("\u0000")) {
    return { ok: false, message: "A text pin cannot contain a NUL character." };
  }
  if (Buffer.byteLength(text, "utf8") > MAX_PIN_BYTES) {
    return { ok: false, message: `A text pin is at most ${MAX_PIN_BYTES} bytes: pin a file for anything longer.` };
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

function kilobytes(bytes: number): string {
  return `${Number((bytes / 1024).toFixed(1))} KB`;
}

/**
 * The warning `add` and `list` carry once the files and texts together pass
 * `PINS_WARNING_BYTES`, or undefined below it. It names the largest three and
 * says why the total matters: every pin is given again after each compaction.
 */
export function pinsSizeWarning(sizes: ReadonlyArray<{ label: string; bytes: number }>): string | undefined {
  const total = sizes.reduce((sum, size) => sum + size.bytes, 0);
  if (total <= PINS_WARNING_BYTES) {
    return undefined;
  }
  const largest = sizes
    .toSorted((a, b) => b.bytes - a.bytes)
    .slice(0, 3)
    .map((size) => `${size.label} (${kilobytes(size.bytes)})`)
    .join(", ");
  return (
    `Your pinned files and texts come to ${kilobytes(total)}, past ${kilobytes(PINS_WARNING_BYTES)}. ` +
    "Every pin is given again in full after each compaction, so this much is taken from every context window. " +
    `The largest: ${largest}. ` +
    "Reorganize them if you can: shorten or merge them, or pin one short index file that names the others to read when needed."
  );
}
