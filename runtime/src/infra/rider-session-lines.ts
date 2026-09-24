import { createHash } from "node:crypto";
import { normalizeSystemEntryMeta } from "../sessions/system-entry.js";
import type { RiderLineNode } from "./rider-node-prompt.js";

/**
 * What a chat's transcript says about the operator's Easy Rider computers, and
 * the entries that bring it up to date.
 *
 * The standing lines (`[Easy Rider on <computer> ...: <access>]`, built in
 * `rider-node-prompt.ts`) used to ride the model-only tail of every model call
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
 * get the lines at all is the prompt builder's (`agents/prompt/rider-lines.ts`),
 * and the write is the runner's, through the live session, before the turn's
 * own input (`run/attempt.ts`).
 */

/** The entry type every Rider fact in a transcript shares. Hidden in the chat UI. */
export const RIDER_ENTRY_TYPE = "rider-mode-changed" as const;

/** The rollup key one computer's entries share. */
export function riderModeRollupKey(nodeId: string): string {
  return `rider-mode:${nodeId}`;
}

/** `Easy Rider on <computer> disconnected`. */
export function riderDisconnectedText(computer: string): string {
  return `Easy Rider on ${computer} disconnected`;
}

/** A short, stable name for one line, for an idempotency key. */
function lineDigest(line: string): string {
  return createHash("sha256").update(line).digest("hex").slice(0, 12);
}

/** One entry to write, in the shape the runner's writer takes. */
export type RiderLineEntry = {
  type: typeof RIDER_ENTRY_TYPE;
  text: string;
  rollupKey: string;
  modelContextLimit: 1;
  data: Record<string, unknown>;
  /** Names this state of this computer; the runner scopes it to its run. */
  idempotencyKey: string;
};

/** What the newest Rider entry for one computer left the chat believing. */
type LastRiderState = {
  /** The standing line it recorded, when it recorded one. */
  line?: string;
  computer?: string;
  /** The newest entry said the computer went away. */
  down: boolean;
};

/**
 * The newest Rider entry per computer in these messages, newest first.
 *
 * Reads the typed metadata, never the text. An entry from before this change
 * (a mode or connection announcement without `data.line`) still counts: it
 * says the computer is there, with a line the chat has not been told, so the
 * next comparison restates it once.
 */
export function readLastRiderStates(messages: readonly unknown[]): Map<string, LastRiderState> {
  const states = new Map<string, LastRiderState>();
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (!message || typeof message !== "object") {
      continue;
    }
    const meta = normalizeSystemEntryMeta((message as { openclawSystem?: unknown }).openclawSystem);
    if (!meta || meta.type !== RIDER_ENTRY_TYPE) {
      continue;
    }
    const data = meta.data ?? {};
    const nodeId =
      typeof data.nodeId === "string" && data.nodeId
        ? data.nodeId
        : meta.rollupKey?.startsWith("rider-mode:")
          ? meta.rollupKey.slice("rider-mode:".length)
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
export function planRiderLineEntries(params: {
  messages: readonly unknown[];
  /** The reachable computers this chat is to be told about. */
  nodes: readonly RiderLineNode[];
  /**
   * Connected computers this chat is NOT told about (its tools cannot reach
   * them). Neither restated nor called disconnected: they have not gone.
   */
  otherConnectedNodeIds?: ReadonlySet<string>;
}): RiderLineEntry[] {
  const last = readLastRiderStates(params.messages);
  const entries: RiderLineEntry[] = [];
  const connected = new Set<string>(params.otherConnectedNodeIds ?? []);

  for (const node of params.nodes) {
    connected.add(node.nodeId);
    const previous = last.get(node.nodeId);
    if (previous && !previous.down && previous.line === node.line) {
      continue;
    }
    entries.push({
      type: RIDER_ENTRY_TYPE,
      text: node.line,
      rollupKey: riderModeRollupKey(node.nodeId),
      modelContextLimit: 1,
      data: { nodeId: node.nodeId, computer: node.computer, mode: node.mode, line: node.line },
      idempotencyKey: `rider-line:${node.nodeId}:up:${lineDigest(node.line)}`,
    });
  }

  for (const [nodeId, previous] of last) {
    if (connected.has(nodeId) || previous.down) {
      continue;
    }
    const computer = previous.computer ?? nodeId;
    entries.push({
      type: RIDER_ENTRY_TYPE,
      text: riderDisconnectedText(computer),
      rollupKey: riderModeRollupKey(nodeId),
      modelContextLimit: 1,
      data: { nodeId, computer, connection: "down" },
      idempotencyKey: `rider-line:${nodeId}:down`,
    });
  }

  return entries;
}

/**
 * Does this message describe the operator's paired devices? A Rider line or
 * announcement, or a Rider window's attach or detach entry, which carries the
 * computer's own line (`sessions/surface-presence.ts`). Typed metadata only.
 */
export function isOperatorDeviceEntry(message: unknown): boolean {
  if (!message || typeof message !== "object") {
    return false;
  }
  const meta = normalizeSystemEntryMeta((message as { openclawSystem?: unknown }).openclawSystem);
  if (!meta) {
    return false;
  }
  if (meta.type === RIDER_ENTRY_TYPE) {
    return true;
  }
  const data = meta.data ?? {};
  return data.source === "surface" && typeof data.surface === "string" && data.surface.startsWith("rider");
}

/**
 * The history without the entries that describe the operator's paired devices,
 * for a turn that may not reach them (`agents/prompt/rider-lines.ts`,
 * `riderEntriesHiddenFrom`): the lines an owner's turn wrote into a channel
 * group or a phone chat are not the next stranger's to read. The same array
 * when there is nothing to take out, so an ordinary payload is untouched.
 *
 * The one per-turn model-side omission besides the voice-interruption duplicate
 * (engram/concepts/projects/system-transcript-entries.md). It depends on who is
 * asking, not on history, so it is stable for a given sender; a chat that mixes
 * the owner's turns and a stranger's pays a cache miss from the first such entry
 * on each switch, which is the price of not handing one person's computers to
 * another.
 */
export function withoutOperatorDeviceEntries<T>(messages: T[]): T[] {
  if (!messages.some(isOperatorDeviceEntry)) {
    return messages;
  }
  return messages.filter((message) => !isOperatorDeviceEntry(message));
}
