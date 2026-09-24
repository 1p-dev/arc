import { riderLinesWithheld } from "../agents/prompt/rider-lines.js";
import { listRecentNodeSessions, NODE_USE_RECENT_MS } from "../infra/node-usage.js";
import {
  riderModeLabel,
  riderToolLabel,
  sameRiderTools,
  type RiderMode,
  type RiderSurface,
  type RiderSurfaceTool,
} from "../infra/rider-mode.js";
import { riderComputerNameForNodeId, riderLineForNodeId } from "../infra/rider-node-prompt.js";
import { riderDisconnectedText, riderModeRollupKey } from "../infra/rider-session-lines.js";
import { appendSystemEntry } from "./system-entry.js";

/**
 * Tell the conversations that were using a computer that its mode just changed.
 *
 * A chat's transcript records each computer's standing line when it changes
 * for that chat, but only at the start of the chat's next turn
 * (`infra/rider-session-lines.ts`, #810): a chat that is mid-turn planning a
 * command, or one whose next turn is minutes away, learns nothing until then,
 * and the first news it gets is a refusal. So a change writes one entry at once
 * into the sessions that were actually driving that computer. It carries the
 * new line, so that next turn finds it said and writes nothing more.
 *
 * Deliberately a passive `appendSystemEntry`, not a `deliverSystemSessionInput`
 * turn (dev-skills/system-entry-turns): a person flipping the tray menu is not
 * asking the agent to do anything, and a mode change is context for the next
 * turn, not a reason to start one.
 *
 * Keyed per computer with `modelContextLimit: 1`. Since 2026-08-27 that limit
 * is display grouping only and the model reads every entry, so the newest one
 * for a computer is what is true now.
 */

/** The rollup key one computer's entries share (owned by `infra/rider-session-lines.ts`). */
export { riderModeRollupKey };

/**
 * The chats that were driving this computer and may be told about it now.
 *
 * Driving it is not enough since 2026-09-24 (#810): a chat that gets the
 * operator's name only, or one someone is listening to (a live call, a phone
 * line, speak back), is never told, the same rule the prompt build follows
 * (`agents/prompt/rider-lines.ts`). Its next typed turn writes what changed.
 */
function recentSessionsToTell(params: { nodeId: string; withinMs?: number; now: number }): string[] {
  return listRecentNodeSessions({
    nodeId: params.nodeId,
    withinMs: params.withinMs ?? NODE_USE_RECENT_MS,
    now: params.now,
  }).filter((sessionKey) => !riderLinesWithheld({ sessionKey }));
}

/** `See the screen, Run commands and Files`: boxes named as the person sees them. */
function tickNames(tools: readonly RiderSurfaceTool[], surface?: RiderSurface): string {
  const labels = tools.map((tool) => riderToolLabel(tool, surface));
  if (labels.length <= 1) {
    return labels.join("");
  }
  return `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
}

/** `Run commands is now ticked` / `Run commands and Files are now unticked`. */
function tickClause(tools: readonly RiderSurfaceTool[], ticked: boolean, surface?: RiderSurface): string {
  if (tools.length === 0) {
    return "";
  }
  return `${tickNames(tools, surface)} ${tools.length === 1 ? "is" : "are"} now ${ticked ? "ticked" : "unticked"}`;
}

/**
 * What moved, when the mode word did not: `Run commands is now ticked`.
 *
 * A change from Change things to Change things is a tick change and nothing
 * else, so naming the mode would tell a chat the one thing that did not happen
 * (#740). Only the boxes that moved are named, in the contract's order and by
 * the label on the connection page, because that is the box the person ticked
 * and the box a refusal would name. Empty when the mode word itself changed:
 * the label already carries that, and the standing line carries the full set on
 * the next turn.
 */
function riderTickChangeClause(params: {
  mode: RiderMode;
  previousMode?: RiderMode;
  tools?: readonly RiderSurfaceTool[];
  previousTools?: readonly RiderSurfaceTool[];
  surface?: RiderSurface;
}): string {
  const { tools, previousTools } = params;
  if (!tools || !previousTools || params.previousMode !== params.mode) {
    return "";
  }
  if (sameRiderTools(tools, previousTools)) {
    return "";
  }
  const clauses = [
    tickClause(
      tools.filter((tool) => !previousTools.includes(tool)),
      true,
      params.surface,
    ),
    tickClause(
      previousTools.filter((tool) => !tools.includes(tool)),
      false,
      params.surface,
    ),
  ].filter((clause) => clause.length > 0);
  return clauses.join(", ");
}

/**
 * `Easy Rider on <computer> switched to <Mode>`, or, when only the ticks moved,
 * `Easy Rider on <computer> is still in <Mode>; Run commands is now ticked`.
 * The shell note follows either when one is due.
 *
 * A browser reads `Easy Rider in <browser> ...`, the standing line's own
 * preposition, and names the panel's boxes (See the page, Act on the page)
 * rather than the connection page's.
 */
export function riderModeChangeText(params: {
  computer: string;
  mode: RiderMode;
  previousMode?: RiderMode;
  tools?: readonly RiderSurfaceTool[];
  previousTools?: readonly RiderSurfaceTool[];
  closedShellSessions?: number;
  surface?: RiderSurface;
}): string {
  const closed = typeof params.closedShellSessions === "number" ? params.closedShellSessions : 0;
  const ticks = riderTickChangeClause(params);
  const label = riderModeLabel(params.mode);
  const where = `${params.surface === "browser" ? "in" : "on"} ${params.computer}`;
  return (
    (ticks ? `Easy Rider ${where} is still in ${label}; ${ticks}` : `Easy Rider ${where} switched to ${label}`) +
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
 * `previousMode` and `previousTools` are what the gateway last knew this
 * computer to admit -- the node registry's own capabilities, not the
 * companion's claim, when the registry has it. An event that reports the access
 * the computer already had writes nothing, which is what makes a companion that
 * re-sends its state on reconnect harmless. The ticks are half of that
 * judgement since the ruling of 2026-09-07: a mode word that repeats with a
 * different set of boxes is a change, and used to be silence (#740).
 */
export function announceRiderModeChange(params: {
  nodeId: string;
  mode: RiderMode;
  previousMode?: RiderMode;
  tools?: readonly RiderSurfaceTool[];
  previousTools?: readonly RiderSurfaceTool[];
  closedShellSessions?: number;
  surface?: RiderSurface;
  computer?: string;
  withinMs?: number;
  now?: number;
}): RiderModeChangeAnnouncement | undefined {
  const ticksMoved = Boolean(
    params.tools && params.previousTools && !sameRiderTools(params.tools, params.previousTools),
  );
  if (params.previousMode === params.mode && !ticksMoved) {
    return undefined;
  }
  const now = params.now ?? Date.now();
  const sessionKeys = recentSessionsToTell({
    nodeId: params.nodeId,
    ...(params.withinMs !== undefined ? { withinMs: params.withinMs } : {}),
    now,
  });
  if (sessionKeys.length === 0) {
    return undefined;
  }

  const computer = params.computer?.trim() || riderComputerNameForNodeId(params.nodeId);
  const line = riderLineForNodeId(params.nodeId);
  const text = riderModeChangeText({
    computer,
    mode: params.mode,
    ...(params.previousMode ? { previousMode: params.previousMode } : {}),
    ...(params.tools ? { tools: params.tools } : {}),
    ...(params.previousTools ? { previousTools: params.previousTools } : {}),
    ...(params.closedShellSessions !== undefined ? { closedShellSessions: params.closedShellSessions } : {}),
    ...(params.surface ? { surface: params.surface } : {}),
  });
  // One second of resolution is enough to swallow a doubly delivered event
  // while never suppressing a genuine switch back to an earlier mode. The ticks
  // are part of the identity for the same reason they are part of the change:
  // two tick changes in one second are two changes, and only the second is true.
  const ticks = params.tools ? `${params.tools.join("+") || "none"}:` : "";
  const idempotencyKey = `rider-mode:${params.nodeId}:${params.previousMode ?? "unknown"}->${
    params.mode
  }:${ticks}${Math.floor(now / 1000)}`;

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
        // The standing line after the change, so the chat's next turn finds it
        // already said and writes nothing more (`infra/rider-session-lines.ts`).
        ...(line ? { line } : {}),
        ...(params.tools ? { tools: [...params.tools] } : {}),
        ...(params.previousMode ? { previousMode: params.previousMode } : {}),
        ...(params.previousTools ? { previousTools: [...params.previousTools] } : {}),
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
 * The transcript's line is honest but late: it is brought up to date at the
 * chat's next turn, so a chat that is mid-turn, or whose next turn is minutes
 * away, still reads a computer as attached after its socket has gone. That is
 * how the agent comes to plan a desktop action against a machine that is no
 * longer there and learn it only from the refusal. Same remedy as a mode
 * change: tell the sessions that were driving the computer, once.
 */
export function riderConnectionChangeText(params: { computer: string; mode?: RiderMode }): string {
  return params.mode
    ? `Easy Rider on ${params.computer} connected again, ${riderModeLabel(params.mode)}`
    : riderDisconnectedText(params.computer);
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
  const sessionKeys = recentSessionsToTell({
    nodeId: params.nodeId,
    ...(params.withinMs !== undefined ? { withinMs: params.withinMs } : {}),
    now,
  });
  if (sessionKeys.length === 0) {
    return undefined;
  }

  const computer = params.computer?.trim() || riderComputerNameForNodeId(params.nodeId);
  const line = params.connected ? riderLineForNodeId(params.nodeId) : undefined;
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
        ...(line ? { line } : {}),
      },
    });
  }

  return { sessionKeys, text };
}
