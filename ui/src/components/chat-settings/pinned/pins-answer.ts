/**
 * The runtime's `pins.*` answers, read once at the boundary into what the Pinned items tab shows
 * (runtime/src/agents/pins/pins-rpc.ts, pins-service.ts and pins-operator-view.ts). A pin row the tab cannot read
 * is left out rather than drawn wrong; an answer it cannot read at all is `null`, which the tab says it could not load.
 */

export type PinnedKind = "file" | "text" | "skill" | "tool";

export type PinnedTrigger = "pre-compaction" | "post-compaction";

/** Who put an item there, as the runtime says it to the operator: the operator, a session (the agent or its manager), or the agent loading a skill or tool for itself. */
export type PinnedBy = { by: "you" } | { by: "loaded" } | { by: "session"; sessionKey: string; label: string | null };

export type PinnedItem = {
  id: string;
  kind: PinnedKind;
  /** A file's path in the session's workspace, a text's first 200 characters, a skill's or a tool's name. */
  value: string;
  /** Lifecycle reminders set on this item (e.g. "pre-compaction"); always empty for tools. */
  triggers: PinnedTrigger[];
  /** Its size as the runtime counts it, in bytes; null for a tool, which counts towards nothing. */
  bytes: number | null;
  /** Why a file could not be read the last time it was weighed ("missing", "too-large", ...), or null. */
  unreadable: string | null;
  pinnedBy: PinnedBy;
  pinnedAt: string | null;
};

/** The items in the order the runtime gives them (files and texts in the order the model reads them, then skills and tools), and what the files, texts and skills come to. */
export type PinnedState = { items: PinnedItem[]; totalBytes: number };

/** Files, texts and skills together: how many, the size refused past and warned past; and the most one text may be. */
export type PinnedLimits = { pins: number; bytes: number; warningBytes: number; textBytes: number };

/** What `pins.list` adds for the operator: the limits and where files and texts can come from. */
export type PinnedPlace = {
  limits: PinnedLimits | null;
  /** Why neither a file nor a text can reach this chat. */
  refused: string | null;
  /** Why no file can be added here, while texts still can. */
  filesRefused: string | null;
  /** The folder a file's path is relative to, inside a registered workspace, for the picker. */
  filesRoot: { workspaceId: string; path: string } | null;
};

export type PinnedList = PinnedState & PinnedPlace;

/** An answer the runtime gave as a refusal (`{ ok: false, code, message }`): an unknown session, or a change it would not make. */
export type PinsRefusal = { ok: false; code: string; message: string };

export type PinsListAnswer = { ok: true; list: PinnedList } | PinsRefusal;

/** What adding or removing answered: the items as they now stand, and whether the item was there already. */
export type PinsChangeAnswer = { ok: true; state: PinnedState; alreadyPinned: boolean } | PinsRefusal;

type Raw = Record<string, unknown>;

const KINDS: readonly PinnedKind[] = ["file", "text", "skill", "tool"];
const TRIGGERS: readonly PinnedTrigger[] = ["pre-compaction", "post-compaction"];

const isRecord = (value: unknown): value is Raw => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value : null);
const count = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

function readTriggers(raw: unknown, kind: PinnedKind): PinnedTrigger[] {
  if (kind === "tool" || !Array.isArray(raw)) return [];
  const next: PinnedTrigger[] = [];
  for (const item of raw) {
    const match = TRIGGERS.find((candidate) => candidate === item);
    if (match && !next.includes(match)) next.push(match);
  }
  return next;
}

function readPinnedBy(raw: unknown): PinnedBy | null {
  if (raw === "you" || raw === "operator") return { by: "you" };
  if (raw === "loaded") return { by: "loaded" };
  if (isRecord(raw) && text(raw.sessionKey)) {
    return { by: "session", sessionKey: raw.sessionKey as string, label: text(raw.label) };
  }
  return null;
}

function readItem(raw: unknown): PinnedItem | null {
  if (!isRecord(raw)) return null;
  const id = text(raw.id);
  const value = text(raw.value);
  const kind = KINDS.find((candidate) => candidate === raw.kind);
  const pinnedBy = readPinnedBy(raw.pinnedBy);
  if (!id || !value || !kind || !pinnedBy) return null;
  return {
    id,
    kind,
    value,
    triggers: readTriggers(raw.triggers, kind),
    bytes: kind === "tool" ? null : (count(raw.bytes) ?? 0),
    unreadable: text(raw.unreadable),
    pinnedBy,
    pinnedAt: text(raw.pinnedAt),
  };
}

function readState(raw: Raw): PinnedState | null {
  if (!Array.isArray(raw.pins)) return null;
  const items = raw.pins.map(readItem).filter((item): item is PinnedItem => item !== null);
  return { items, totalBytes: count(raw.totalBytes) ?? 0 };
}

function readRefusal(raw: Raw): PinsRefusal | null {
  if (raw.ok !== false) return null;
  return {
    ok: false,
    code: text(raw.code) ?? "refused",
    message: text(raw.message) ?? "The change was refused.",
  };
}

function readLimits(raw: unknown): PinnedLimits | null {
  if (!isRecord(raw)) return null;
  const pins = count(raw.pins);
  const bytes = count(raw.bytes);
  const warningBytes = count(raw.warningBytes);
  const textBytes = count(raw.textBytes);
  return pins !== null && bytes !== null && warningBytes !== null && textBytes !== null
    ? { pins, bytes, warningBytes, textBytes }
    : null;
}

function readFilesRoot(raw: unknown): PinnedPlace["filesRoot"] {
  if (!isRecord(raw) || !text(raw.workspaceId) || typeof raw.path !== "string") return null;
  return { workspaceId: raw.workspaceId as string, path: raw.path.replace(/^\/+|\/+$/g, "") };
}

/** `pins.list`'s answer, or null when it is not one. */
export function readPinsListAnswer(payload: unknown): PinsListAnswer | null {
  if (!isRecord(payload)) return null;
  const refusal = readRefusal(payload);
  if (refusal) return refusal;
  const state = payload.ok === true ? readState(payload) : null;
  if (!state) return null;
  return {
    ok: true,
    list: {
      ...state,
      limits: readLimits(payload.limits),
      refused: text(payload.refused),
      filesRefused: text(payload.filesRefused),
      filesRoot: readFilesRoot(payload.filesRoot),
    },
  };
}

/** `pins.add`'s or `pins.remove`'s answer, or null when it is not one. */
export function readPinsChangeAnswer(payload: unknown): PinsChangeAnswer | null {
  if (!isRecord(payload)) return null;
  const refusal = readRefusal(payload);
  if (refusal) return refusal;
  const state = payload.ok === true ? readState(payload) : null;
  if (!state) return null;
  // The runtime's warning past 64 KB is worded for an agent; the tab words its own from the total and the limits.
  return { ok: true, state, alreadyPinned: payload.alreadyPinned === true };
}
