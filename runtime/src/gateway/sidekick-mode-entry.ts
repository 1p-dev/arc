import { sidekickLinesWithheld } from "../agents/prompt/sidekick-lines.js";
import { deliverPassiveSystemEntry } from "../agents/session-input/passive-entry.js";
import { listRecentNodeSessions, NODE_USE_RECENT_MS } from "../infra/node-usage.js";
import {
  sidekickModeLabel,
  sidekickToolLabel,
  sameSidekickTools,
  type SidekickMode,
  type SidekickSurface,
  type SidekickSurfaceTool,
} from "../infra/sidekick-mode.js";
import {
  sidekickAnnouncedLineForNodeId,
  sidekickComputerNameForNodeId,
  type SidekickAnnouncedLine,
} from "../infra/sidekick-node-prompt.js";
import { sidekickDisconnectedText, sidekickModeRollupKey } from "../infra/sidekick-session-lines.js";

/**
 * Tell the conversations that were using a computer that its mode just changed.
 *
 * A chat's transcript records each computer's standing line when it changes
 * for that chat, but only at the start of the chat's next turn
 * (`infra/sidekick-session-lines.ts`, #810): a chat that is mid-turn planning a
 * command, or one whose next turn is minutes away, learns nothing until then,
 * and the first news it gets is a refusal. So a change writes one entry at once
 * into the sessions that were actually driving that computer. It carries the
 * new line, so that next turn finds it said and writes nothing more.
 *
 * Deliberately a passive entry, not a `deliverSystemSessionInput` turn
 * (dev-skills/system-entry-turns): a person flipping the tray menu is not
 * asking the agent to do anything, and a mode change is context for the next
 * turn, not a reason to start one. Passive through `deliverPassiveSystemEntry`,
 * not a plain `appendSystemEntry`: a chat that is mid-turn has pi's live
 * session manager on its transcript, and a direct file append there lands on
 * a side branch the model never reads. The helper steers the entry into the
 * running turn, or appends it in the session's lane when nothing runs.
 *
 * Keyed per computer with `modelContextLimit: 1`. Since 2026-08-27 that limit
 * is display grouping only and the model reads every entry, so the newest one
 * for a computer is what is true now.
 */

/** The rollup key one computer's entries share (owned by `infra/sidekick-session-lines.ts`). */
export { sidekickModeRollupKey };

/**
 * The chats that were driving this computer and may be told about it now.
 *
 * Driving it is not enough since 2026-09-24 (#810): a chat that gets the
 * operator's name only, or one someone is listening to (a live call, a phone
 * line, speak back), is never told, the same rule the prompt build follows
 * (`agents/prompt/sidekick-lines.ts`). Its next typed turn writes what changed.
 */
function recentSessionsToTell(params: { nodeId: string; withinMs?: number; now: number }): string[] {
  return listRecentNodeSessions({
    nodeId: params.nodeId,
    withinMs: params.withinMs ?? NODE_USE_RECENT_MS,
    now: params.now,
  }).filter((sessionKey) => !sidekickLinesWithheld({ sessionKey }));
}

/**
 * The standing line an announcement may record as said: the registry's line
 * for this computer when the registry already holds the mode being announced,
 * and nothing otherwise.
 *
 * Recording the line is what stops the chat's next turn restating it
 * (`infra/sidekick-session-lines.ts`, #810), and the model reads an entry's text,
 * never its data. So an entry records a line only when its text carries that
 * line's access clause. The mode label alone (`switched to Change things`,
 * `connected again, Change things`) left the ticks unsaid for good, and an
 * agent left to fill them in from the preset tells the operator a tick is off
 * that is on: on 2026-10-02 one on mai said its browser could not switch tabs
 * with Open and close tabs ticked, while a focus call worked. With nothing
 * recorded, the next turn writes the whole line instead.
 */
function lineToRecord(nodeId: string, mode: SidekickMode): SidekickAnnouncedLine | undefined {
  const announced = sidekickAnnouncedLineForNodeId(nodeId);
  return announced?.mode === mode ? announced : undefined;
}

/** `See the screen, Run commands and Files`: boxes named as the person sees them. */
function tickNames(tools: readonly SidekickSurfaceTool[], surface?: SidekickSurface): string {
  const labels = tools.map((tool) => sidekickToolLabel(tool, surface));
  if (labels.length <= 1) {
    return labels.join("");
  }
  return `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
}

/** `Run commands is now ticked` / `Run commands and Files are now unticked`. */
function tickClause(tools: readonly SidekickSurfaceTool[], ticked: boolean, surface?: SidekickSurface): string {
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
 * the access before it already says that, and the whole set with it.
 */
function sidekickTickChangeClause(params: {
  mode: SidekickMode;
  previousMode?: SidekickMode;
  tools?: readonly SidekickSurfaceTool[];
  previousTools?: readonly SidekickSurfaceTool[];
  surface?: SidekickSurface;
}): string {
  const { tools, previousTools } = params;
  if (!tools || !previousTools || params.previousMode !== params.mode) {
    return "";
  }
  if (sameSidekickTools(tools, previousTools)) {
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
 * `Sidekick on <computer> switched to <access>`, or, when only the ticks
 * moved, `Sidekick on <computer> is still in <access>; Run commands is now
 * ticked`. The shell note follows either when one is due.
 *
 * `access` is the standing line's own clause, `Change things: screen, shell`,
 * so the entry says everything the line it records says (`lineToRecord`).
 * Without one it is the mode's label, and nothing is recorded with it.
 *
 * A browser reads `Sidekick in <browser> ...`, the standing line's own
 * preposition, and names the panel's boxes (See the page, Act on the page,
 * Open and close tabs) rather than the connection page's.
 */
export function sidekickModeChangeText(params: {
  computer: string;
  mode: SidekickMode;
  previousMode?: SidekickMode;
  tools?: readonly SidekickSurfaceTool[];
  previousTools?: readonly SidekickSurfaceTool[];
  closedShellSessions?: number;
  surface?: SidekickSurface;
  access?: string;
}): string {
  const closed = typeof params.closedShellSessions === "number" ? params.closedShellSessions : 0;
  const ticks = sidekickTickChangeClause(params);
  const access = params.access ?? sidekickModeLabel(params.mode);
  const where = `${params.surface === "browser" ? "in" : "on"} ${params.computer}`;
  return (
    (ticks ? `Sidekick ${where} is still in ${access}; ${ticks}` : `Sidekick ${where} switched to ${access}`) +
    (closed > 0 ? "; shell sessions closed" : "")
  );
}

export type SidekickModeChangeAnnouncement = {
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
export function announceSidekickModeChange(params: {
  nodeId: string;
  mode: SidekickMode;
  previousMode?: SidekickMode;
  tools?: readonly SidekickSurfaceTool[];
  previousTools?: readonly SidekickSurfaceTool[];
  closedShellSessions?: number;
  surface?: SidekickSurface;
  computer?: string;
  withinMs?: number;
  now?: number;
}): SidekickModeChangeAnnouncement | undefined {
  const ticksMoved = Boolean(
    params.tools && params.previousTools && !sameSidekickTools(params.tools, params.previousTools),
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

  const computer = params.computer?.trim() || sidekickComputerNameForNodeId(params.nodeId);
  const said = lineToRecord(params.nodeId, params.mode);
  const line = said?.line;
  const text = sidekickModeChangeText({
    computer,
    mode: params.mode,
    ...(params.previousMode ? { previousMode: params.previousMode } : {}),
    ...(params.tools ? { tools: params.tools } : {}),
    ...(params.previousTools ? { previousTools: params.previousTools } : {}),
    ...(params.closedShellSessions !== undefined ? { closedShellSessions: params.closedShellSessions } : {}),
    ...(params.surface ? { surface: params.surface } : {}),
    ...(said ? { access: said.access } : {}),
  });
  // One second of resolution is enough to swallow a doubly delivered event
  // while never suppressing a genuine switch back to an earlier mode. The ticks
  // are part of the identity for the same reason they are part of the change:
  // two tick changes in one second are two changes, and only the second is true.
  const ticks = params.tools ? `${params.tools.join("+") || "none"}:` : "";
  const idempotencyKey = `sidekick-mode:${params.nodeId}:${params.previousMode ?? "unknown"}->${
    params.mode
  }:${ticks}${Math.floor(now / 1000)}`;

  for (const sessionKey of sessionKeys) {
    void deliverPassiveSystemEntry({
      sessionKey,
      type: "sidekick-mode-changed",
      text,
      rollupKey: sidekickModeRollupKey(params.nodeId),
      modelContextLimit: 1,
      idempotencyKey,
      now,
      data: {
        nodeId: params.nodeId,
        computer,
        mode: params.mode,
        // The standing line after the change, so the chat's next turn finds it
        // already said and writes nothing more (`infra/sidekick-session-lines.ts`).
        ...(line ? { line } : {}),
        ...(params.tools ? { tools: [...params.tools] } : {}),
        ...(params.previousMode ? { previousMode: params.previousMode } : {}),
        ...(params.previousTools ? { previousTools: [...params.previousTools] } : {}),
        ...(typeof params.closedShellSessions === "number" && params.closedShellSessions > 0
          ? { closedShellSessions: params.closedShellSessions }
          : {}),
      },
    }).catch(() => undefined);
  }

  return { sessionKeys, text };
}

/**
 * `Sidekick on <computer> disconnected` / `... connected again, <access>`.
 *
 * `access` is the standing line's clause, `Change things: page, act, tabs`, for
 * the same reason a mode change carries it; a browser coming back reads `in`,
 * as its line does. Without the clause it is the mode's label.
 *
 * The transcript's line is honest but late: it is brought up to date at the
 * chat's next turn, so a chat that is mid-turn, or whose next turn is minutes
 * away, still reads a computer as attached after its socket has gone. That is
 * how the agent comes to plan a desktop action against a machine that is no
 * longer there and learn it only from the refusal. Same remedy as a mode
 * change: tell the sessions that were driving the computer, once.
 */
export function sidekickConnectionChangeText(params: {
  computer: string;
  mode?: SidekickMode;
  access?: string;
  surface?: SidekickSurface;
}): string {
  if (!params.mode) {
    return sidekickDisconnectedText(params.computer);
  }
  const where = `${params.surface === "browser" ? "in" : "on"} ${params.computer}`;
  return `Sidekick ${where} connected again, ${params.access ?? sidekickModeLabel(params.mode)}`;
}

/**
 * Tell the recent sessions that a computer came or went.
 *
 * Shares the mode change's rollup key and `modelContextLimit: 1` on purpose:
 * disconnected, connected again and switched to Observe only are all answers
 * to the same question, and only the latest of them is true. A session that watches a
 * flaky companion drop and return six times shows the model one line.
 *
 * Only a computer that reports a Sidekick mode gets an entry. A headless
 * node host has no standing line to contradict, so its socket closing is not
 * news to a conversation. On a disconnect the mode is the one the CLOSING
 * session held -- the registry no longer has it by then -- which is why the
 * caller passes it rather than this looking it up.
 */
export function announceSidekickConnectionChange(params: {
  nodeId: string;
  connected: boolean;
  mode?: SidekickMode;
  computer?: string;
  withinMs?: number;
  now?: number;
}): SidekickModeChangeAnnouncement | undefined {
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

  const computer = params.computer?.trim() || sidekickComputerNameForNodeId(params.nodeId);
  const said = params.connected ? lineToRecord(params.nodeId, params.mode) : undefined;
  const line = said?.line;
  const text = sidekickConnectionChangeText({
    computer,
    ...(params.connected ? { mode: params.mode } : {}),
    ...(said ? { access: said.access, surface: said.surface === "browser" ? "browser" : "desktop" } : {}),
  });
  const idempotencyKey = `sidekick-conn:${params.nodeId}:${params.connected ? "up" : "down"}:${Math.floor(now / 1000)}`;

  for (const sessionKey of sessionKeys) {
    void deliverPassiveSystemEntry({
      sessionKey,
      type: "sidekick-mode-changed",
      text,
      rollupKey: sidekickModeRollupKey(params.nodeId),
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
    }).catch(() => undefined);
  }

  return { sessionKeys, text };
}
