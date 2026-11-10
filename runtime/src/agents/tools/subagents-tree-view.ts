import {
  listSessionsProvenAbove,
  listSessionsProvenBelow,
  MAX_SUBTREE_DEPTH,
  type SessionTreeNode,
} from "../../sessions/session-subtree.js";

/**
 * The tree view of `subagents action=list`: the sessions below this one, some
 * levels down, and the sessions above it, some levels up. Only when the caller
 * names `below` or `above`; without them the list is the run list it always
 * was, byte for byte, so an agent that does not ask pays nothing.
 *
 * One line per session for the model, the structured rows in the details.
 */

/** The most sessions one tree view carries. */
export const TREE_VIEW_MAX_SESSIONS = 100;

export type SubagentTreeView = {
  status: "ok";
  action: "list";
  sessionKey: string;
  above?: { levels: number; sessions: SessionTreeNode[] };
  below?: { levels: number; sessions: SessionTreeNode[]; truncated: boolean };
};

function clampLevels(levels: number): number {
  return Math.max(1, Math.min(Math.floor(levels), MAX_SUBTREE_DEPTH));
}

export function buildSubagentTreeView(params: {
  sessionKey: string;
  below?: number;
  above?: number;
}): SubagentTreeView {
  const view: SubagentTreeView = { status: "ok", action: "list", sessionKey: params.sessionKey };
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
    view.below = { levels, sessions: subtree.nodes, truncated: subtree.truncated };
  }
  return view;
}

function sessionLine(node: SessionTreeNode): string {
  const name = node.title ?? node.label;
  const halted = node.halted ? ", halted" : "";
  // A stopped session reads as stopped, the word the dashboard uses, whoever
  // stopped it: the operator, or a manager's halt beside it (arc run 5).
  const state = node.state === "killed" ? "stopped" : node.state;
  const head = `${name ? `${name} ` : ""}[${node.kind}, ${state}${halted}] ${node.key}`;
  const description = node.description ? ` - ${node.description}` : "";
  const statusLine = node.statusLine ? ` (now: ${node.statusLine})` : "";
  return `${head}${description}${statusLine}`;
}

/**
 * The listing (nearest level first) in drawing order: each session directly
 * after its parent, its own children under it. Indenting the level order put
 * one branch's children under the last session of the level above. A session
 * whose listed parent is not in the view comes last, at its own depth.
 */
function depthFirst(nodes: readonly SessionTreeNode[], rootKey: string): SessionTreeNode[] {
  const children = new Map<string, SessionTreeNode[]>();
  for (const node of nodes) {
    const parent = node.parentKey ?? rootKey;
    const list = children.get(parent);
    if (list) {
      list.push(node);
    } else {
      children.set(parent, [node]);
    }
  }
  const ordered: SessionTreeNode[] = [];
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
  const lines: string[] = [];
  if (view.above) {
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
  return lines.join("\n");
}
