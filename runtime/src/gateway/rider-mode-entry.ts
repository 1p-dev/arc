import { listRecentNodeSessions, NODE_USE_RECENT_MS } from "../infra/node-usage.js";
import { riderModeLabel, type RiderMode } from "../infra/rider-mode.js";
import { riderComputerNameForNodeId } from "../infra/rider-node-prompt.js";
import { appendSystemEntry } from "./system-entry.js";

/**
 * Tell the conversations that were using a computer that its mode just changed.
 *
 * The standing prompt line (`infra/rider-node-prompt.ts`) already carries every
 * reachable computer's mode, but it is rebuilt per turn: a chat that is mid-turn
 * planning a command, or one whose next turn is minutes away, learns nothing
 * until then, and the first news it gets is a refusal. So a change writes one
 * entry into the sessions that were actually driving that computer.
 *
 * Deliberately a passive `appendSystemEntry`, not a `deliverSystemSessionInput`
 * turn (dev-skills/system-entry-turns): a person flipping the tray menu is not
 * asking the agent to do anything, and a mode change is context for the next
 * turn, not a reason to start one.
 *
 * Keyed per computer with `modelContextLimit: 1`, so a session that watches a
 * computer go Observe only, Change things, Off over an afternoon shows the
 * model only the mode the computer is in now; the whole run of them stays in
 * the transcript.
 */

/** The rollup key one computer's mode entries share. */
export function riderModeRollupKey(nodeId: string): string {
  return `rider-mode:${nodeId}`;
}

/** `Easy Rider on <computer> switched to <Mode>`, with the shell note when one is due. */
export function riderModeChangeText(params: {
  computer: string;
  mode: RiderMode;
  closedShellSessions?: number;
}): string {
  const closed = typeof params.closedShellSessions === "number" ? params.closedShellSessions : 0;
  return (
    `Easy Rider on ${params.computer} switched to ${riderModeLabel(params.mode)}` +
    (closed > 0 ? "; shell sessions closed" : "")
  );
}

export type RiderModeChangeAnnouncement = {
  /** The sessions the entry was written to, most recently active first. */
  sessionKeys: string[];
  /** The entry text, before the `[system]` prefix the entry writer adds. */
  text: string;
};

/**
 * Write the mode-change entry into every session that used this computer inside
 * the window. Returns undefined when there is nothing to say.
 *
 * `previousMode` is the mode the gateway last knew this computer to be in --
 * the node registry's own capability, not the companion's claim, when the
 * registry has it. An event that reports the mode the computer is already in
 * writes nothing, which is what makes a companion that re-sends its state on
 * reconnect harmless.
 */
export function announceRiderModeChange(params: {
  nodeId: string;
  mode: RiderMode;
  previousMode?: RiderMode;
  closedShellSessions?: number;
  computer?: string;
  withinMs?: number;
  now?: number;
}): RiderModeChangeAnnouncement | undefined {
  if (params.previousMode === params.mode) {
    return undefined;
  }
  const now = params.now ?? Date.now();
  const sessionKeys = listRecentNodeSessions({
    nodeId: params.nodeId,
    withinMs: params.withinMs ?? NODE_USE_RECENT_MS,
    now,
  });
  if (sessionKeys.length === 0) {
    return undefined;
  }

  const computer = params.computer?.trim() || riderComputerNameForNodeId(params.nodeId);
  const text = riderModeChangeText({
    computer,
    mode: params.mode,
    ...(params.closedShellSessions !== undefined ? { closedShellSessions: params.closedShellSessions } : {}),
  });
  // One second of resolution is enough to swallow a doubly delivered event
  // while never suppressing a genuine switch back to an earlier mode.
  const idempotencyKey = `rider-mode:${params.nodeId}:${params.previousMode ?? "unknown"}->${params.mode}:${Math.floor(
    now / 1000,
  )}`;

  for (const sessionKey of sessionKeys) {
    appendSystemEntry({
      sessionKey,
      type: "rider-mode-changed",
      text,
      rollupKey: riderModeRollupKey(params.nodeId),
      modelContextLimit: 1,
      idempotencyKey,
      now,
      data: {
        nodeId: params.nodeId,
        computer,
        mode: params.mode,
        ...(params.previousMode ? { previousMode: params.previousMode } : {}),
        ...(typeof params.closedShellSessions === "number" && params.closedShellSessions > 0
          ? { closedShellSessions: params.closedShellSessions }
          : {}),
      },
    });
  }

  return { sessionKeys, text };
}

/**
 * `Easy Rider on <computer> disconnected` / `... connected again, <Mode>`.
 *
 * The standing line is honest but late: it is rebuilt from the registry on the
 * next prompt build, so a chat that is mid-turn, or whose next turn is minutes
 * away, still reads a computer as attached after its socket has gone. That is
 * how the agent comes to plan a desktop action against a machine that is no
 * longer there and learn it only from the refusal. Same remedy as a mode
 * change: tell the sessions that were driving the computer, once, and let the
 * standing line catch up on its own.
 */
export function riderConnectionChangeText(params: { computer: string; mode?: RiderMode }): string {
  return params.mode
    ? `Easy Rider on ${params.computer} connected again, ${riderModeLabel(params.mode)}`
    : `Easy Rider on ${params.computer} disconnected`;
}

/**
 * Tell the recent sessions that a computer came or went.
 *
 * Shares the mode change's rollup key and `modelContextLimit: 1` on purpose:
 * disconnected, connected again and switched to Observe only are all answers
 * to the same question, and only the latest of them is true. A session that watches a
 * flaky companion drop and return six times shows the model one line.
 *
 * Only a computer that reports an Easy Rider mode gets an entry. A headless
 * node host has no standing line to contradict, so its socket closing is not
 * news to a conversation. On a disconnect the mode is the one the CLOSING
 * session held -- the registry no longer has it by then -- which is why the
 * caller passes it rather than this looking it up.
 */
export function announceRiderConnectionChange(params: {
  nodeId: string;
  connected: boolean;
  mode?: RiderMode;
  computer?: string;
  withinMs?: number;
  now?: number;
}): RiderModeChangeAnnouncement | undefined {
  // No mode, no entry, in both directions: on a connect it is the fact the
  // line would carry, and on a disconnect it is the proof there was a line.
  if (!params.mode) {
    return undefined;
  }
  const now = params.now ?? Date.now();
  const sessionKeys = listRecentNodeSessions({
    nodeId: params.nodeId,
    withinMs: params.withinMs ?? NODE_USE_RECENT_MS,
    now,
  });
  if (sessionKeys.length === 0) {
    return undefined;
  }

  const computer = params.computer?.trim() || riderComputerNameForNodeId(params.nodeId);
  const text = riderConnectionChangeText({
    computer,
    ...(params.connected ? { mode: params.mode } : {}),
  });
  const idempotencyKey = `rider-conn:${params.nodeId}:${params.connected ? "up" : "down"}:${Math.floor(now / 1000)}`;

  for (const sessionKey of sessionKeys) {
    appendSystemEntry({
      sessionKey,
      type: "rider-mode-changed",
      text,
      rollupKey: riderModeRollupKey(params.nodeId),
      modelContextLimit: 1,
      idempotencyKey,
      now,
      data: {
        nodeId: params.nodeId,
        computer,
        connection: params.connected ? "up" : "down",
        mode: params.mode,
      },
    });
  }

  return { sessionKeys, text };
}
