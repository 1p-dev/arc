import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { getTurnHoldForSession } from "../../process/turn-budget.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { isAcpSessionKey } from "../../sessions/session-key-utils.js";
import {
  isSessionLiveQueued,
  isSessionLiveRunning,
  sessionTreeKind,
  sessionTreeState,
  type SessionTreeNode,
} from "../../sessions/session-subtree.js";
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
/** Whether `key` is a coding-harness session (by key, row hint, or stored `entry.acp` lookup). */
export function isHarnessSession(key: string, entry?: unknown): boolean {
  if (isAcpSessionKey(key)) {
    return true;
  }
  if (entry && typeof entry === "object") {
    const row = entry as { acp?: unknown; sessionTarget?: { kind?: string } };
    if (row.acp || row.sessionTarget?.kind === "harness") {
      return true;
    }
  }
  try {
    return Boolean(loadSessionEntry(key).entry?.acp);
  } catch {
    return false;
  }
}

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
  entry?: unknown;
  node?: SessionTreeNode;
}): CompactSessionRow {
  const { node } = params;
  const runActive = isSessionLiveRunning({ sessionKey: params.internalKey, sessionId: params.sessionId });
  const hold = !node && !runActive ? getTurnHoldForSession(params.internalKey) : undefined;
  const hasAcp =
    !node && !runActive && params.status === "running" && isHarnessSession(params.internalKey, params.entry);
  const kind = sessionTreeKind({ key: params.internalKey, hasAcp });
  const acpState = hasAcp ? "running" : undefined;
  const base: SessionTreeNode = node
    ? { ...node, key: params.key, parentKey: params.parentKey }
    : {
        key: params.key,
        parentKey: null,
        depth: 0,
        agentId: resolveAgentIdFromSessionKey(params.internalKey),
        kind,
        state: sessionTreeState({
          status: params.status,
          ...(acpState ? { acpState } : {}),
          runActive,
          runQueued: isSessionLiveQueued({ sessionKey: params.internalKey, sessionId: params.sessionId }),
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

/**
 * How many of the tree's sessions the caller may see, and how many run now: every session the tree read returned, not
 * one page. A tree larger than one read (`tree.truncated`) has more below, which are in neither number.
 */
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
        : listing.tree.truncated
          ? `Your tree is larger than one read. Of its nearest ${plural(listing.tree.sessions, "session")}, ` +
            `${listing.tree.running} running; sessions further down are not counted, and some may be running.`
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
  for (const note of [listing.instanceHint, listing.publicChatsHint, listing.publicChatNotice]) {
    if (note) {
      lines.push(note);
    }
  }
  return lines.join("\n");
}
