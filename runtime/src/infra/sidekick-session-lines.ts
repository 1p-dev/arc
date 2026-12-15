import { createHash } from "node:crypto";
import { LEGACY_TRANSCRIPT_KEYS, normalizeLegacySidekickSurface } from "../canon/legacy-names.js";
import {
  formatSystemEntryText,
  normalizeSystemEntryMeta,
  SYSTEM_ENTRY_PROVENANCE,
  type SystemEntryMeta,
} from "../sessions/system-entry.js";
import type { SidekickLineNode } from "./sidekick-node-prompt.js";

/**
 * What a chat's transcript says about the operator's Sidekick computers, and
 * the entries that bring it up to date.
 *
 * The standing lines (`[Sidekick on <computer> ...: <access>]`, built in
 * `sidekick-node-prompt.ts`) used to ride the model-only tail of every model call
 * of every session. Being re-created after the newest message on every call and
 * never kept, they always read as news: on 2026-09-24 a helper took them for a
 * notice that had only just arrived and retracted its own correct mention of
 * the computer three times (#810). A test model that echoes the last message
 * echoed them instead of the operator's words (#789).
 *
 * So a chat now reads them the way it reads anything else that happened: once,
 * in the transcript, where it happened. The operator's ruling of 2026-09-24:
 * a line is written into a chat only when it changes for that chat -- its first
 * turn, then a connect, a disconnect or a change of access -- with one rollup
 * key per computer and a model-context limit of 1. (Since 2026-08-27 that limit
 * is display metadata only; the model reads every entry the transcript holds,
 * which is why entries are written only on a change.)
 *
 * This module is the comparison and nothing else: it reads the session's
 * messages and the reachable computers, and says what to write. Which turns
 * get the lines at all is the prompt builder's (`agents/prompt/sidekick-lines.ts`),
 * and the write is the runner's, through the live session, before the turn's
 * own input (`run/attempt.ts`).
 */

/** The entry type every Sidekick fact in a transcript shares. Hidden in the chat UI. */
export const SIDEKICK_ENTRY_TYPE = "sidekick-mode-changed" as const;

/** The rollup key one computer's entries share. */
export function sidekickModeRollupKey(nodeId: string): string {
  return `sidekick-mode:${nodeId}`;
}

/** `Sidekick on <computer> disconnected`. */
export function sidekickDisconnectedText(computer: string): string {
  return `Sidekick on ${computer} disconnected`;
}

/** A short, stable name for one line, for an idempotency key. */
function lineDigest(line: string): string {
  return createHash("sha256").update(line).digest("hex").slice(0, 12);
}

/** One entry to write, in the shape the runner's writer takes. */
export type SidekickLineEntry = {
  type: typeof SIDEKICK_ENTRY_TYPE;
  text: string;
  rollupKey: string;
  modelContextLimit: 1;
  data: Record<string, unknown>;
  /** Names this state of this computer; the runner scopes it to its run. */
  idempotencyKey: string;
};

/** What the newest Sidekick entry for one computer left the chat believing. */
type LastSidekickState = {
  /** The standing line it recorded, when it recorded one. */
  line?: string;
  computer?: string;
  /** The newest entry said the computer went away. */
  down: boolean;
};

/** A message's typed metadata, under its key or under the one an older build wrote. */
function storedSystemMeta(message: object): unknown {
  const record = message as Record<string, unknown>;
  return record.playerOneSystem ?? record[LEGACY_TRANSCRIPT_KEYS.system];
}

/**
 * The newest Sidekick entry per computer in these messages, newest first.
 *
 * Reads the typed metadata, never the text. An entry from before this change
 * (a mode or connection announcement without `data.line`) still counts: it
 * says the computer is there, with a line the chat has not been told, so the
 * next comparison restates it once.
 */
export function readLastSidekickStates(messages: readonly unknown[]): Map<string, LastSidekickState> {
  const states = new Map<string, LastSidekickState>();
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (!message || typeof message !== "object") {
      continue;
    }
    const meta = normalizeSystemEntryMeta(storedSystemMeta(message));
    if (!meta || meta.type !== SIDEKICK_ENTRY_TYPE) {
      continue;
    }
    const data = meta.data ?? {};
    const nodeId =
      typeof data.nodeId === "string" && data.nodeId
        ? data.nodeId
        : meta.rollupKey?.startsWith("sidekick-mode:")
          ? meta.rollupKey.slice("sidekick-mode:".length)
          : "";
    if (!nodeId || states.has(nodeId)) {
      continue;
    }
    states.set(nodeId, {
      ...(typeof data.line === "string" && data.line ? { line: data.line } : {}),
      ...(typeof data.computer === "string" && data.computer ? { computer: data.computer } : {}),
      down: data.connection === "down",
    });
  }
  return states;
}

/**
 * The entries that bring this chat's transcript up to date with the reachable
 * computers: a standing line for each computer whose line the chat has not
 * been told (a first turn, a new computer, a changed access, a reconnect), and
 * a disconnect for each computer the chat last knew as there and is not.
 *
 * Empty when the transcript already says what is true, which is every turn
 * but the first and the ones after a change. A computer the chat never heard
 * of and that is not connected gets nothing: there is nothing to correct.
 */
export function planSidekickLineEntries(params: {
  messages: readonly unknown[];
  /** The reachable computers this chat is to be told about. */
  nodes: readonly SidekickLineNode[];
  /**
   * Connected computers this chat is NOT told about (its tools cannot reach
   * them). Neither restated nor called disconnected: they have not gone.
   */
  otherConnectedNodeIds?: ReadonlySet<string>;
}): SidekickLineEntry[] {
  const last = readLastSidekickStates(params.messages);
  const entries: SidekickLineEntry[] = [];
  const connected = new Set<string>(params.otherConnectedNodeIds ?? []);

  for (const node of params.nodes) {
    connected.add(node.nodeId);
    const previous = last.get(node.nodeId);
    if (previous && !previous.down && previous.line === node.line) {
      continue;
    }
    entries.push({
      type: SIDEKICK_ENTRY_TYPE,
      text: node.line,
      rollupKey: sidekickModeRollupKey(node.nodeId),
      modelContextLimit: 1,
      data: { nodeId: node.nodeId, computer: node.computer, mode: node.mode, line: node.line },
      idempotencyKey: `sidekick-line:${node.nodeId}:up:${lineDigest(node.line)}`,
    });
  }

  for (const [nodeId, previous] of last) {
    if (connected.has(nodeId) || previous.down) {
      continue;
    }
    const computer = previous.computer ?? nodeId;
    entries.push({
      type: SIDEKICK_ENTRY_TYPE,
      text: sidekickDisconnectedText(computer),
      rollupKey: sidekickModeRollupKey(nodeId),
      modelContextLimit: 1,
      data: { nodeId, computer, connection: "down" },
      idempotencyKey: `sidekick-line:${nodeId}:down`,
    });
  }

  return entries;
}

/**
 * Wire-only marker naming a converted operator-device entry (`sidekick-mode-changed`
 * or Sidekick surface attach/detach). `prepareSystemMessagesForModel` deletes
 * `playerOneSystem`, so this stamp lets `isOperatorDeviceEntry` keep recognising
 * converted copies on replay or in compaction inputs.
 */
export const OPERATOR_DEVICE_WIRE_STAMP = "playerOneOperatorDevice" as const;

/**
 * Does this message describe the operator's paired devices? A Sidekick line or
 * announcement, or a Sidekick window's attach or detach entry, which carries the
 * computer's own line (`sessions/surface-presence.ts`). Typed metadata (or its
 * converted wire stamp) only.
 */
export function isOperatorDeviceEntry(message: unknown): boolean {
  if (!message || typeof message !== "object") {
    return false;
  }
  if ((message as Record<string, unknown>)[OPERATOR_DEVICE_WIRE_STAMP] === true) {
    return true;
  }
  const meta = normalizeSystemEntryMeta(storedSystemMeta(message));
  if (!meta) {
    return false;
  }
  if (meta.type === SIDEKICK_ENTRY_TYPE) {
    return true;
  }
  const data = meta.data ?? {};
  // An entry written before the rename names the old surface; it describes
  // the same devices, so it is held back the same way (ruling 45).
  return (
    data.source === "surface" &&
    typeof data.surface === "string" &&
    normalizeLegacySidekickSurface(data.surface).startsWith("sidekick")
  );
}

/**
 * Fixed neutral text substituted for an operator-device entry on turns that
 * may not read the operator's paired devices (#810). Same message slot and
 * typed system-entry shape as the original, carrying no device or operator
 * detail, so hidden turns keep the history's message count, turn merging and
 * first-system-entry explanation stable across turns.
 */
export const OPERATOR_DEVICE_ENTRY_PLACEHOLDER = "[Device status omitted on this turn]";

/**
 * Replace one operator-device entry with a fixed placeholder of the same typed
 * system-entry shape (role "user", internal_system provenance, plain
 * `system-notice` metadata with no `data`). Preserves `timestamp` when present
 * and strips every device, surface, rollup, and legacy metadata field so
 * nothing leaks and a second pass is a no-op.
 */
export function placeholderForOperatorDeviceEntry<T>(message: T): T {
  const raw = message && typeof message === "object" ? (message as Record<string, unknown>) : undefined;
  const timestamp = typeof raw?.timestamp === "number" && Number.isFinite(raw.timestamp) ? raw.timestamp : undefined;
  const meta: SystemEntryMeta = {
    type: "system-notice",
    severity: "info",
    forwardToModel: true,
  };
  return {
    role: "user",
    content: formatSystemEntryText(OPERATOR_DEVICE_ENTRY_PLACEHOLDER),
    ...(timestamp !== undefined ? { timestamp } : {}),
    provenance: SYSTEM_ENTRY_PROVENANCE,
    playerOneSystem: meta,
  } as unknown as T;
}

/**
 * The history with every entry that describes the operator's paired devices
 * replaced by a fixed placeholder of the same shape, for a turn that may not
 * reach them (`agents/prompt/sidekick-lines.ts`, `sidekickEntriesHiddenFrom`):
 * the lines an owner's turn wrote into a channel group or a phone chat are not
 * the next stranger's to read, while keeping the message slot, role, wire stamp
 * and first-system-entry explanation stable so hidden turns preserve history
 * shape and keep their cached prefix byte-identical across turns. Returns the
 * same array when there is nothing to replace, so an ordinary payload is
 * untouched.
 */
export function withoutOperatorDeviceEntries<T>(messages: T[]): T[] {
  if (!messages.some(isOperatorDeviceEntry)) {
    return messages;
  }
  return messages.map((message) =>
    isOperatorDeviceEntry(message) ? placeholderForOperatorDeviceEntry(message) : message,
  );
}
