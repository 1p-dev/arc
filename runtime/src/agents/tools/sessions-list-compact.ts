import { getTurnHoldForSession, isSessionWaitingInTurnBudget } from "../../process/turn-budget.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { sessionTreeKind, sessionTreeState, type SessionTreeNode } from "../../sessions/session-subtree.js";
import { isSessionRunQueued } from "../pi-embedded-runner/queued-runs.js";
import { isEmbeddedPiRunActive } from "../pi-embedded-runner/runs.js";
import type { SessionsListScope } from "./sessions-list-scope.js";
import { depthFirst, sessionLine } from "./subagents-tree-view.js";

/**
 * The compact form of `sessions_list`, its default: one line per session for
 * the model, as the tree tool draws a session (`subagents-tree-view.ts`), with
 * the time it last changed, and the same rows structured in the details.
 *
 * A full row carries some 25 fields (delivery context, token counts, cost,
 * levels, the transcript path); a manager asking what it has running needs
 * the name, the state and the place. `full: true` still returns every field.
 */

/** A listed session, compact: a tree node with the time it last changed. */
export type CompactSessionRow = SessionTreeNode & {
  updatedAt?: number;
  publicChat?: { agentId: string };
};

export type CompactListing = {
  scope: SessionsListScope;
  total?: number;
  count: number;
  sessions: CompactSessionRow[];
  /** Tree scope: the sessions below the caller it may see, and how many are running now. */
  tree?: { sessions: number; running: number; truncated: boolean };
  nextCursor?: string;
  publicChatsHidden?: number;
  publicChatsHint?: string;
  publicChatNotice?: string;
  instanceHint?: string;
};

/**
 * One listed row as a tree node. In the tree scope the node is the subtree
 * read's own (its state knows a live run, and its place in the arc); the
 * listing gives the key as the model names it and the name as the listing
 * fenced it. A public chat keeps only what is not its visitors' words.
 */
export function compactSessionRow(params: {
  /** The key as the model names it, and its parent's, both display keys. */
  key: string;
  parentKey: string | null;
  internalKey: string;
  label?: string;
  title?: string;
  status?: string;
  sessionId?: string;
  updatedAt?: number | null;
  publicChat?: { agentId: string };
  node?: SessionTreeNode;
}): CompactSessionRow {
  const { node } = params;
  const runActive = Boolean(params.sessionId && isEmbeddedPiRunActive(params.sessionId, { orWaiting: true }));
  const hold = !node && !runActive ? getTurnHoldForSession(params.internalKey) : undefined;
  const base: SessionTreeNode = node
    ? { ...node, key: params.key, parentKey: params.parentKey }
    : {
        key: params.key,
        parentKey: null,
        depth: 0,
        agentId: resolveAgentIdFromSessionKey(params.internalKey),
        kind: sessionTreeKind({ key: params.internalKey, hasAcp: false }),
        state: sessionTreeState({
          status: params.status,
          runActive,
          runQueued:
            isSessionRunQueued({ sessionKey: params.internalKey, sessionId: params.sessionId }) ||
            isSessionWaitingInTurnBudget(params.internalKey),
          ...(hold ? { pauseReason: hold.pauseReason } : {}),
        }),
        ...(hold ? { pauseReason: hold.pauseReason } : {}),
      };
  const compact: CompactSessionRow = { ...base };
  delete compact.label;
  delete compact.title;
  const label = params.label?.trim();
  const title = params.title?.trim();
  if (label) {
    compact.label = label;
  }
  if (title && title !== label) {
    compact.title = title;
  }
  if (params.publicChat) {
    delete compact.description;
    delete compact.statusLine;
    compact.publicChat = params.publicChat;
  }
  if (typeof params.updatedAt === "number") {
    compact.updatedAt = params.updatedAt;
  }
  return compact;
}

/** How many of the tree's sessions the caller may see, and how many run now: the whole tree, not one page. */
export function countRunning(visible: readonly SessionTreeNode[]): { sessions: number; running: number } {
  return { sessions: visible.length, running: visible.filter((node) => node.state === "running").length };
}

function updatedPhrase(updatedAt: number | undefined): string {
  if (typeof updatedAt !== "number" || !Number.isFinite(updatedAt)) {
    return "";
  }
  return ` · updated ${new Date(updatedAt).toISOString().slice(0, 16).replace("T", " ")}Z`;
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * The lines the model reads. A tree page is drawn the way the tree tool draws
 * one, each session under its parent; a session whose parent is not on this
 * page says which session it hangs under.
 */
export function renderCompactListing(listing: CompactListing, callerKey: string): string {
  const lines: string[] = [];
  const total = listing.total ?? listing.count;
  if (listing.scope === "tree" && listing.tree) {
    lines.push(
      listing.tree.sessions === 0
        ? "Your tree: nothing below you."
        : `Your tree: ${plural(listing.tree.sessions, "session")} below you, ${listing.tree.running} running.`,
    );
  } else {
    lines.push(`Every session you may see: ${total}.`);
  }
  const narrowed = listing.scope === "tree" && listing.tree && total !== listing.tree.sessions;
  if (narrowed || listing.count < total) {
    lines.push(
      `${narrowed ? `${total} match. ` : ""}Showing ${listing.count}, newest first` +
        (listing.nextCursor ? `; pass cursor "${listing.nextCursor}" for more.` : "."),
    );
  }
  if (listing.scope === "tree") {
    const onPage = new Set(listing.sessions.map((row) => row.key));
    for (const row of depthFirst(listing.sessions, callerKey)) {
      const under = row.parentKey && row.parentKey !== callerKey && !onPage.has(row.parentKey);
      lines.push(
        `${"  ".repeat(Math.max(0, row.depth - 1))}- ${sessionLine(row)}${updatedPhrase(row.updatedAt)}` +
          (under ? ` (under ${row.parentKey})` : ""),
      );
    }
  } else {
    for (const row of listing.sessions) {
      lines.push(`- ${sessionLine(row)}${updatedPhrase(row.updatedAt)}`);
    }
  }
  if (listing.tree?.truncated) {
    lines.push("(Your tree is larger than one read: its nearest levels are listed.)");
  }
  for (const note of [listing.instanceHint, listing.publicChatsHint, listing.publicChatNotice]) {
    if (note) {
      lines.push(note);
    }
  }
  return lines.join("\n");
}
