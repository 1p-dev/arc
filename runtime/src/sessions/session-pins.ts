/**
 * What is pinned to a session (operator, 2026-11-10), as pure rules: the
 * stored pins, what a change makes them, and the size warning. Files and texts
 * live in `SessionEntry.pins`. A skill or a tool lives in its loader's one
 * store (`loadedSkills`, `loadedTools`), and its entry here only records who
 * pinned it and when. The writes and the loaders are `agents/pins/`'s.
 */
import { randomUUID } from "node:crypto";
import type { PinTrigger, SessionEntry, SessionPin } from "../config/sessions/types.js";
import { MAX_PINS } from "./pinned-files.js";

export type { PinTrigger, SessionPin };
export type PinKind = SessionPin["kind"];
export type PinnedBy = SessionPin["by"];

/** Lifecycle triggers a file, text or skill pin may carry; tools carry none. */
export const PIN_TRIGGERS: readonly PinTrigger[] = ["pre-compaction", "post-compaction"];

export function isPinTrigger(value: unknown): value is PinTrigger {
  return typeof value === "string" && PIN_TRIGGERS.includes(value as PinTrigger);
}

export type PinTriggersRead =
  | { ok: true; specified: false; triggers?: undefined }
  | { ok: true; specified: true; triggers: PinTrigger[] }
  | { ok: false; message: string };

/**
 * Validate a pin's optional `triggers` list at the boundary. Absent or null
 * means "leave unspecified"; an explicit array (including `[]`) sets or clears
 * the triggers on files, texts and skills and refuses non-empty triggers on
 * tools.
 */
export function readPinTriggers(raw: unknown, kind?: PinKind): PinTriggersRead {
  if (raw === undefined || raw === null) {
    return { ok: true, specified: false };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, message: `triggers must be an array of trigger names (${PIN_TRIGGERS.join(", ")}).` };
  }
  const triggers: PinTrigger[] = [];
  for (const item of raw) {
    if (!isPinTrigger(item)) {
      return {
        ok: false,
        message: `Unknown pin trigger ${JSON.stringify(item)}; supported triggers: ${PIN_TRIGGERS.join(", ")}.`,
      };
    }
    if (!triggers.includes(item)) {
      triggers.push(item);
    }
  }
  if (kind === "tool" && triggers.length > 0) {
    return { ok: false, message: "Tools cannot carry triggers: only files, texts and skills can have triggers." };
  }
  return { ok: true, specified: true, triggers };
}

/** Whether two optional trigger lists hold the same triggers. */
export function samePinTriggers(a: readonly PinTrigger[] | undefined, b: readonly PinTrigger[] | undefined): boolean {
  const left = a ?? [];
  const right = b ?? [];
  return left.length === right.length && left.every((trigger) => right.includes(trigger));
}

function withNormalizedTriggers(pin: SessionPin, triggers: readonly PinTrigger[] | undefined): SessionPin {
  if (!triggers || triggers.length === 0) {
    const { triggers: _dropped, ...rest } = pin;
    return rest;
  }
  return { ...pin, triggers: [...triggers] };
}

/** The operator as a pinner: a pin made through the gateway's `pins.*` methods. */
export const OPERATOR_PINNER: PinnedBy = { operator: true };

/** Whether two pinners are the same session, or both the operator. */
export function samePinner(a: PinnedBy, b: PinnedBy): boolean {
  return "operator" in a || "operator" in b ? "operator" in a && "operator" in b : a.sessionKey === b.sessionKey;
}

export const PIN_KINDS: readonly PinKind[] = ["file", "text", "skill", "tool"];

/**
 * One pinned file or note at most before warning: past this, warn at add time
 * and when delivered so the owner trims it or unpins it and searches for it
 * instead (T-5e1a8c3d7b29). Warning only; never refuses or truncates.
 */
export const PIN_FILE_WARNING_BYTES = 16 * 1024;
/**
 * Files, texts and skills together, never tools: an add past this is warned,
 * an add past the refusal limit refused (operator, 2026-11-10).
 */
export const PINS_WARNING_BYTES = 64 * 1024;
/** "a limit of say 150k - that covers 99% of models. Anything bigger than that is mad anyway" (operator, 2026-11-10). */
export const PINS_REFUSE_BYTES = 150 * 1024;
/**
 * One text pin at most. A process bound, not a size ruling: a text is stored
 * on the session's row, which every read and write of the row parses
 * (operator, 2026-11-10). Anything longer is a file.
 */
export const MAX_PIN_TEXT_BYTES = 64 * 1024;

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
  const triggersValid =
    pin.triggers === undefined ||
    (Array.isArray(pin.triggers) &&
      pin.triggers.every(isPinTrigger) &&
      (pin.kind !== "tool" || pin.triggers.length === 0));
  return (
    typeof pin.id === "string" &&
    PIN_KINDS.includes(pin.kind as PinKind) &&
    typeof pin.value === "string" &&
    triggersValid &&
    pinner &&
    typeof pin.at === "number" &&
    Number.isFinite(pin.at)
  );
}

/** The session's pins, each held to its shape. */
export function readSessionPins(entry: Pick<SessionEntry, "pins"> | undefined): SessionPin[] {
  return Array.isArray(entry?.pins) ? entry.pins.filter(isStoredPin) : [];
}

/**
 * The session's active pins carrying `trigger`, in delivery order (files and
 * texts first, then currently loaded skills). Unloaded skill records and tools
 * never trigger.
 */
export function readTriggeredPins(
  entry: Pick<SessionEntry, "pins" | "loadedSkills"> | undefined,
  trigger: PinTrigger,
): SessionPin[] {
  const pins = readSessionPins(entry).filter((pin) => pin.kind !== "tool" && pin.triggers?.includes(trigger));
  const delivered = pins.filter(isDeliveredPin);
  const loadedSkills = new Set(entry?.loadedSkills ?? []);
  const skills = (entry?.loadedSkills ?? [])
    .filter((name) => loadedSkills.has(name))
    .flatMap((name) => {
      const match = pins.find((pin) => pin.kind === "skill" && pin.value === name);
      return match ? [match] : [];
    });
  return [...delivered, ...skills];
}

/** Whether two pins are the same file, the same text, or the same skill or tool. */
export function samePin(a: Pick<SessionPin, "kind" | "value">, b: Pick<SessionPin, "kind" | "value">): boolean {
  return a.kind === b.kind && a.value === b.value;
}

/**
 * The pins with `pin` added. The same file, the same text, or the same skill
 * or tool already there is `existing`, and nothing changes unless
 * `updateTriggers` is set and the trigger list changed, in which case the
 * pin's triggers are updated in place while keeping its id and first pinner.
 */
export function withPin(
  pins: readonly SessionPin[],
  pin: SessionPin,
  opts?: { updateTriggers?: boolean },
): { pins: SessionPin[]; existing?: SessionPin; updated?: boolean } {
  const index = pins.findIndex((held) => samePin(held, pin));
  if (index < 0) {
    return { pins: [...pins, withNormalizedTriggers(pin, pin.triggers)] };
  }
  const existing = pins[index];
  if (opts?.updateTriggers && !samePinTriggers(existing.triggers, pin.triggers)) {
    const nextPin = withNormalizedTriggers(existing, pin.triggers);
    const next = [...pins];
    next[index] = nextPin;
    return { pins: next, existing: nextPin, updated: true };
  }
  return { pins: [...pins], existing };
}

/** Replace the triggers on the pin `id` names, keeping its id, value and pinner. */
export function withPinTriggers(
  pins: readonly SessionPin[],
  id: string,
  triggers: readonly PinTrigger[],
): { pins: SessionPin[]; target?: SessionPin; changed: boolean } {
  const index = pins.findIndex((pin) => pin.id === id);
  if (index < 0) {
    return { pins: [...pins], changed: false };
  }
  const existing = pins[index];
  if (samePinTriggers(existing.triggers, triggers)) {
    return { pins: [...pins], target: existing, changed: false };
  }
  const updated = withNormalizedTriggers(existing, triggers);
  const next = [...pins];
  next[index] = updated;
  return { pins: next, target: updated, changed: true };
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

export type TextPinRead = { ok: true; value: string } | { ok: false; message: string };

/** A text pin at the boundary: some text, within `MAX_PIN_TEXT_BYTES`. */
export function readTextPin(text: unknown): TextPinRead {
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
  return { ok: true, value: text };
}

/** How a pin is named in the size warning: a file by its path, a text by its id. */
export function pinSizeLabel(pin: SessionPin): string {
  return pin.kind === "text" ? `text ${pin.id}` : pin.value;
}

/** Bytes as KB to a tenth, rounded up when `up`, so a total just past a limit never reads as the limit. */
export function kilobytes(bytes: number, up = false): string {
  const tenths = (up ? Math.ceil : Math.round)((bytes / 1024) * 10);
  return `${tenths / 10} KB`;
}

function largestThree(sizes: ReadonlyArray<{ label: string; bytes: number }>): string {
  return sizes
    .toSorted((a, b) => b.bytes - a.bytes)
    .slice(0, 3)
    .map((size) => `${size.label} (${kilobytes(size.bytes)})`)
    .join(", ");
}

/**
 * Whom a refusal advises: an agent pinning with the `pins` tool, a creator at
 * `teammate` start (there is no session yet to remove a pin from), or the
 * operator in the chat settings modal's Pinned items tab, which has no tool
 * syntax and never uses the bare word "pin" (that pins a chat to the sidebar).
 */
export type PinsAdvice = "agent" | "start" | "operator";

export type PinSizeItem = {
  label: string;
  bytes: number;
  id?: string;
  kind?: "file" | "text" | "skill";
};

function oversizedPinItems(items: ReadonlyArray<PinSizeItem>): PinSizeItem[] {
  return items
    .filter((item) => item.kind !== "skill" && !item.id?.startsWith("skill:") && item.bytes > PIN_FILE_WARNING_BYTES)
    .toSorted((a, b) => b.bytes - a.bytes);
}

/**
 * Short per-file/note warning when any pinned file or text passes
 * `PIN_FILE_WARNING_BYTES` (16 KB), naming each oversized item and its size.
 * Bundled skills are excluded from this per-note budget (still counted in the
 * 64 KB / 150 KB session totals). Returns undefined when nothing is over 16 KB.
 */
export function formatOversizedPinsWarning(
  items: ReadonlyArray<PinSizeItem>,
  advise: PinsAdvice = "agent",
): string | undefined {
  const oversized = oversizedPinItems(items);
  if (oversized.length === 0) {
    return undefined;
  }
  const named = oversized.map((item) => `${item.label} (${kilobytes(item.bytes, true)})`).join(", ");
  const plural = oversized.length > 1;
  const target = plural ? "them" : "it";
  if (advise === "operator") {
    return `Over ${kilobytes(PIN_FILE_WARNING_BYTES)}: ${named}. Trim ${target}, or remove ${target} and let the agent search for ${target} instead.`;
  }
  return `Pinned over ${kilobytes(PIN_FILE_WARNING_BYTES)}: ${named}. Trim ${target}, or unpin ${target} and search for ${target} instead.`;
}

/**
 * One-line prompt asking the session to trim any pinned file or text over
 * `PIN_FILE_WARNING_BYTES` (16 KB) in the current turn, naming each by path
 * (or id) and size. Used in both the save-memory reminder and the
 * after-compaction pin delivery notice. Warning only; never refuses, truncates
 * or edits a file.
 */
export function formatOversizedPinsTrimPrompt(items: ReadonlyArray<PinSizeItem>): string | undefined {
  const oversized = oversizedPinItems(items);
  if (oversized.length === 0) {
    return undefined;
  }
  const named = oversized.map((item) => `${item.label} (${kilobytes(item.bytes, true)})`).join(", ");
  const plural = oversized.length > 1;
  const subject = plural ? "they are" : "it is";
  const target = plural ? "them" : "it";
  const beside = plural ? "each" : "it";
  const owner = plural ? "their owners" : "them";
  return `Pinned over ${kilobytes(PIN_FILE_WARNING_BYTES)}: ${named}. If ${subject} yours, trim ${target} in this turn: keep live state, move older material to an archive file beside ${beside}, or unpin ${target} and search for ${target} instead. If someone else owns ${target}, tell ${owner}.`;
}

/**
 * What an add may do, judged on the session's files, texts and skills as
 * they would stand after it, one size each: refused past `MAX_PINS` of them
 * or past `PINS_REFUSE_BYTES`, warned past `PINS_WARNING_BYTES` total or when
 * any individual file or note passes `PIN_FILE_WARNING_BYTES`. Adding is
 * refused only on count or total; already-pinned files are always delivered
 * (operator, 2026-11-10) with the same short per-file warning when over 16 KB.
 */
export function pinsSizeVerdict(
  sizes: ReadonlyArray<PinSizeItem>,
  advise: PinsAdvice = "agent",
): { ok: true; total: number; warning?: string } | { ok: false; message: string } {
  if (sizes.length > MAX_PINS) {
    const advice = {
      agent: "Remove one first (pins action=remove with its id from action=list).",
      start: "Pin fewer.",
      operator: "Remove one first.",
    }[advise];
    return {
      ok: false,
      message: `A session holds at most ${MAX_PINS} pinned files, texts and skills together. ${advice}`,
    };
  }
  const total = sizes.reduce((sum, size) => sum + size.bytes, 0);
  if (total > PINS_REFUSE_BYTES) {
    const advice = {
      agent: "Shorten or remove one first, or pin one short index file that names the others to read when needed.",
      start:
        "Pin fewer or shorter files, texts and skills, or pin one short index file that names the others to read when needed.",
      operator:
        "Shorten or remove one first, or add one short index file that names the others for the agent to read when needed.",
    }[advise];
    return {
      ok: false,
      message:
        `This would take the pinned files, texts and skills to ${kilobytes(total, true)}, past the ${kilobytes(PINS_REFUSE_BYTES)} a session may hold. ` +
        `The largest: ${largestThree(sizes)}. ${advice}`,
    };
  }
  if (total <= PINS_WARNING_BYTES) {
    const oversizedWarning = formatOversizedPinsWarning(sizes, advise);
    return oversizedWarning ? { ok: true, total, warning: oversizedWarning } : { ok: true, total };
  }
  return {
    ok: true,
    total,
    warning:
      `The pinned files, texts and skills come to ${kilobytes(total)}, past ${kilobytes(PINS_WARNING_BYTES)}. ` +
      "Every pin is given again in full after each compaction, so this much is taken from every context window. " +
      `The largest: ${largestThree(sizes)}. ` +
      `Reorganize them if you can: shorten or merge them, or pin one short index file that names the others to read when needed. A session holds at most ${kilobytes(PINS_REFUSE_BYTES)}.`,
  };
}
