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
 * computer go Observe, Control, Off over an afternoon shows the model only the
 * mode the computer is in now; the whole run of them stays in the transcript.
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
