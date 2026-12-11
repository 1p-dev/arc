import { readArcTeamPlaceFromStore } from "../../sessions/arc-team-store.js";
import type { ArcTeamPlace } from "../../sessions/arc-team.js";
import {
  listSessionsProvenAbove,
  listSessionsProvenBelow,
  MAX_SUBTREE_DEPTH,
  type SessionTreeNode,
} from "../../sessions/session-subtree.js";
import { formatQueueSummaryPhrase, tryReadSessionInputQueueSummaries } from "../session-input/queue-view.js";

/**
 * The tree view of `subagents action=list`: the sessions below this one, some
 * levels down, the sessions above it, some levels up, and the sessions beside
 * it, under the same manager (arc: how a session finds its siblings, Frank
 * 2026-11-10). Only when the caller names `below`, `above` or `beside`;
 * without them the list is the run list it always was, byte for byte, so an
 * agent that does not ask pays nothing.
 *
 * One line per session for the model, the structured rows in the details, and
 * the caller's own place among the divisions first (`sessions/arc-team.ts`,
 * which still calls a division a team).
 */

/** The most sessions one tree view carries. */
export const TREE_VIEW_MAX_SESSIONS = 100;

/** The caller itself: its label, role, division, parent division and the divisions it leads. */
export type SubagentTreeSelf = Pick<ArcTeamPlace, "sessionKey" | "label" | "role"> & {
  division?: string;
  divisionsLed: string[];
  parentDivision?: string;
};

export type SubagentTreeView = {
  status: "ok";
  action: "list";
  sessionKey: string;
  self: SubagentTreeSelf;
  above?: { levels: number; sessions: SessionTreeNode[] };
  below?: { levels: number; sessions: SessionTreeNode[]; truncated: boolean };
  /** The sessions under the caller's manager, the caller left out; no manager, none. */
  beside?: { managerKey: string | null; sessions: SessionTreeNode[]; truncated: boolean };
};

function clampLevels(levels: number): number {
  return Math.max(1, Math.min(Math.floor(levels), MAX_SUBTREE_DEPTH));
}

function selfOf(sessionKey: string): SubagentTreeSelf {
  const place = readArcTeamPlaceFromStore(sessionKey);
  if (!place) {
    return { sessionKey, divisionsLed: [] };
  }
  return {
    sessionKey,
    ...(place.label ? { label: place.label } : {}),
    ...(place.role ? { role: place.role } : {}),
    ...(place.team ? { division: place.team } : {}),
    divisionsLed: place.teamsLed,
    ...(place.parentTeam ? { parentDivision: place.parentTeam } : {}),
  };
}

/** Under the caller's manager, as the stored links prove both: the same proof as `below`. */
function besideOf(sessionKey: string): NonNullable<SubagentTreeView["beside"]> {
  const managerKey = listSessionsProvenAbove({ sessionKey, maxDepth: 1 })[0]?.key ?? null;
  if (!managerKey) {
    return { managerKey: null, sessions: [], truncated: false };
  }
  const under = listSessionsProvenBelow({ sessionKey: managerKey, maxDepth: 1, limit: TREE_VIEW_MAX_SESSIONS + 1 });
  const siblings = under.nodes.filter((node) => node.key !== sessionKey);
  return {
    managerKey,
    sessions: siblings.slice(0, TREE_VIEW_MAX_SESSIONS),
    truncated: under.truncated || siblings.length > TREE_VIEW_MAX_SESSIONS,
  };
}

export function buildSubagentTreeView(params: {
  sessionKey: string;
  below?: number;
  above?: number;
  beside?: boolean;
}): SubagentTreeView {
  const view: SubagentTreeView = {
    status: "ok",
    action: "list",
    sessionKey: params.sessionKey,
    self: selfOf(params.sessionKey),
  };
  if (params.above !== undefined) {
    const levels = clampLevels(params.above);
    view.above = { levels, sessions: listSessionsProvenAbove({ sessionKey: params.sessionKey, maxDepth: levels }) };
  }
  if (params.below !== undefined) {
    const levels = clampLevels(params.below);
    const subtree = listSessionsProvenBelow({
      sessionKey: params.sessionKey,
      maxDepth: levels,
      limit: TREE_VIEW_MAX_SESSIONS,
    });
    const queues = tryReadSessionInputQueueSummaries(subtree.nodes.map((node) => node.key));
    const sessions =
      queues.size > 0
        ? subtree.nodes.map((node) => {
            const queue = queues.get(node.key);
            return queue ? { ...node, queue } : node;
          })
        : subtree.nodes;
    view.below = { levels, sessions, truncated: subtree.truncated };
  }
  if (params.beside) {
    view.beside = besideOf(params.sessionKey);
  }
  return view;
}

type DivisionPlace = { role?: string; division?: string; divisionsLed?: readonly string[] };

/**
 * Where a session sits among the divisions: `worker in div-ui`, `manager in
 * div-ui, leads div-ui` for the manager a division was started with, and
 * `manager in div-ui` for another manager of it, which leads nothing. A manager
 * that founds a division below it names that one too, as `leads div-forms`.
 */
function divisionPhrase(node: DivisionPlace): string | undefined {
  const { role, division, divisionsLed } = node;
  const member = role && division ? `${role} in ${division}` : (role ?? (division && `in ${division}`));
  const leads = divisionsLed && divisionsLed.length > 0 ? `leads ${divisionsLed.join(", ")}` : undefined;
  return [member, leads].filter(Boolean).join(", ") || undefined;
}

/** The caller's own line, when it has a role, a division or one it leads: a chat nobody started has none. */
function selfLine(self: SubagentTreeSelf): string | undefined {
  const place = divisionPhrase(self);
  if (!place) {
    return undefined;
  }
  return [
    `you: ${self.label ?? self.sessionKey}, ${place}`,
    ...(self.parentDivision ? [`parent division ${self.parentDivision}`] : []),
  ].join("; ");
}

/** One session as one line: shared with the compact `sessions_list`, so a session reads the same in both. */
export function sessionLine(node: SessionTreeNode): string {
  // The label is what a teammate message names, so a titled session shows both.
  const name = node.title && node.label ? `${node.title} (${node.label})` : (node.title ?? node.label);
  const halted = node.halted ? ", halted" : "";
  // A stopped session reads as stopped, the word the dashboard uses, whoever
  // stopped it: the operator, or a manager's halt beside it (arc run 5).
  const state =
    node.state === "killed"
      ? "stopped"
      : node.state === "paused" && node.pauseReason
        ? `paused: ${node.pauseReason}`
        : node.state;
  const place = divisionPhrase(node);
  const head = `${name ? `${name} ` : ""}[${node.kind}, ${state}${halted}${place ? `, ${place}` : ""}] ${node.key}`;
  const description = node.description ? ` - ${node.description}` : "";
  const statusLine = node.statusLine ? ` (now: ${node.statusLine})` : "";
  const queue = node.queue && node.queue.count > 0 ? ` · ${formatQueueSummaryPhrase(node.queue)}` : "";
  return `${head}${description}${statusLine}${queue}`;
}

/**
 * The listing (nearest level first) in drawing order: each session directly
 * after its parent, its own children under it. Indenting the level order put
 * one branch's children under the last session of the level above. A session
 * whose listed parent is not in the view comes last, at its own depth.
 */
export function depthFirst<T extends SessionTreeNode>(nodes: readonly T[], rootKey: string): T[] {
  const children = new Map<string, T[]>();
  for (const node of nodes) {
    const parent = node.parentKey ?? rootKey;
    const list = children.get(parent);
    if (list) {
      list.push(node);
    } else {
      children.set(parent, [node]);
    }
  }
  const ordered: T[] = [];
  const placed = new Set<string>();
  const visit = (key: string) => {
    for (const child of children.get(key) ?? []) {
      if (!placed.has(child.key)) {
        placed.add(child.key);
        ordered.push(child);
        visit(child.key);
      }
    }
  };
  visit(rootKey);
  return [...ordered, ...nodes.filter((node) => !placed.has(node.key))];
}

export function renderSubagentTreeView(view: SubagentTreeView): string {
  const self = selfLine(view.self);
  const lines: string[] = self ? [self] : [];
  if (view.above) {
    if (lines.length > 0) {
      lines.push("");
    }
    lines.push(`above (${view.above.levels} level${view.above.levels === 1 ? "" : "s"}, nearest first):`);
    lines.push(
      ...(view.above.sessions.length > 0
        ? view.above.sessions.map((node) => `${node.depth}. ${sessionLine(node)}`)
        : ["(none)"]),
    );
  }
  if (view.below) {
    if (lines.length > 0) {
      lines.push("");
    }
    lines.push(`below (${view.below.levels} level${view.below.levels === 1 ? "" : "s"}):`);
    lines.push(
      ...(view.below.sessions.length > 0
        ? depthFirst(view.below.sessions, view.sessionKey).map(
            (node) => `${"  ".repeat(node.depth - 1)}- ${sessionLine(node)}`,
          )
        : ["(none)"]),
    );
    if (view.below.truncated) {
      lines.push("(more below: ask for fewer levels, or list from a session lower down)");
    }
  }
  if (view.beside) {
    if (lines.length > 0) {
      lines.push("");
    }
    if (!view.beside.managerKey) {
      lines.push("beside: (none: nothing created this session, so it has no manager)");
    } else {
      lines.push(`beside (under ${view.beside.managerKey}):`);
      lines.push(
        ...(view.beside.sessions.length > 0
          ? view.beside.sessions.map((node) => `- ${sessionLine(node)}`)
          : ["(none)"]),
      );
      if (view.beside.truncated) {
        lines.push(`(more beside: the first ${TREE_VIEW_MAX_SESSIONS} are shown)`);
      }
    }
  }
  return lines.join("\n");
}
