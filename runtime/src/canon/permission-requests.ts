/**
 * Permission requests: how an agent asks the operator for more access, for
 * itself or for another agent (planning/exec-approvals/agent-permission-modes.md,
 * section 9 and decision 5: agents never change permissions, their own or
 * another agent's).
 *
 * One owner for what a request can ask for, how the question reads on the
 * card ("Nova asks to let Helper use Everything"), how long it waits, and what
 * the asking agent is told afterwards. The request is applied as one change
 * when the operator approves it, and nothing changes when they say no or do not
 * answer.
 *
 * What can be asked for:
 * - `mode`: an agent's permission mode (Conservative, Most things, Everything).
 *   Not for a sandboxed agent, whose commands run in its jail.
 * - `tools`: tools an agent may use (`allow`) or may not (`deny`), and its tool
 *   group. This is also how a sandboxed agent is configured: another agent (its
 *   owner) raises the request on its behalf.
 * - `workspaces`: named workspaces shared read-only with a sandboxed agent, or
 *   no longer shared. A share is access to the operator's files, so it is a
 *   permission like any other.
 * - `sandbox-admin`: whether a sandboxed agent may run the sandbox-agent tool
 *   as root to manage other sandboxes (`sandbox-agent admin enable`).
 *
 * Who asks: any agent with the tool, for itself or for another agent. For a
 * sandboxed agent only its owner may ask, the same rule its configuration
 * already follows. A sandboxed agent's tools are pinned by its jail and its
 * commands run there, so it has no `tools` or `mode` request.
 */

import {
  PERMISSION_APPROVAL_WINDOW_MS,
  PERMISSION_MODE_LABELS,
  isPermissionMode,
  type PermissionMode,
} from "./exec-permission-modes.js";

export const PERMISSION_REQUEST_KINDS = ["mode", "tools", "workspaces", "sandbox-admin"] as const;

export type PermissionRequestKind = (typeof PERMISSION_REQUEST_KINDS)[number];

/** What one request asks for. Lists are deduplicated and sorted by `normalizePermissionRequestChange`. */
export type PermissionRequestChange =
  | { kind: "mode"; mode: PermissionMode }
  | { kind: "tools"; group?: string; allow: string[]; deny: string[] }
  | { kind: "workspaces"; share: string[]; unshare: string[] }
  | { kind: "sandbox-admin"; enabled: boolean };

/** Which kinds are for a sandboxed agent, and which for one that runs on this computer. */
export function permissionRequestKindFitsTarget(kind: PermissionRequestKind, targetSandboxed: boolean): boolean {
  return targetSandboxed ? kind === "workspaces" || kind === "sandbox-admin" : kind === "mode" || kind === "tools";
}

export const PERMISSION_REQUEST_STATUSES = ["pending", "approved", "denied", "expired"] as const;

export type PermissionRequestStatus = (typeof PERMISSION_REQUEST_STATUSES)[number];

/** How long a request waits for an answer: the approval window (decision 4). */
export const PERMISSION_REQUEST_WINDOW_MS = PERMISSION_APPROVAL_WINDOW_MS;

/** The card waits quietly in its chat; the bell rings only if it is still unanswered after this (section 8). */
export const PERMISSION_REQUEST_BELL_AFTER_MS = 2 * 60 * 1000;

/** How many requests one agent may have waiting at once, so a confused agent cannot bury the operator in cards. */
export const PERMISSION_REQUEST_PENDING_LIMIT = 5;

/** A tool or workspace name as a request may carry it: a plain identifier, no spaces or wildcards. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

function names(value: unknown): string[] | null {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    return null;
  }
  const trimmed = value.map((item) => item.trim()).filter(Boolean);
  if (!trimmed.every((item) => NAME.test(item))) {
    return null;
  }
  return Array.from(new Set(trimmed)).toSorted();
}

/**
 * A change as the tool and the RPC accept it, or the reason it is refused.
 * A change that asks for nothing is refused: there would be nothing to approve.
 */
export function normalizePermissionRequestChange(
  input: unknown,
): { ok: true; change: PermissionRequestChange } | { ok: false; reason: string } {
  if (!input || typeof input !== "object") {
    return { ok: false, reason: "say what the request is for" };
  }
  const raw = input as Record<string, unknown>;
  switch (raw.kind) {
    case "mode": {
      if (!isPermissionMode(raw.mode)) {
        return { ok: false, reason: 'mode must be "conservative", "most-things" or "everything"' };
      }
      return { ok: true, change: { kind: "mode", mode: raw.mode } };
    }
    case "tools": {
      const allow = names(raw.allow);
      const deny = names(raw.deny);
      if (!allow || !deny) {
        return { ok: false, reason: "allow and deny are lists of tool names" };
      }
      const group = typeof raw.group === "string" && raw.group.trim() ? raw.group.trim() : undefined;
      if (group !== undefined && !NAME.test(group)) {
        return { ok: false, reason: "group is a tool group's name" };
      }
      if (allow.some((tool) => deny.includes(tool))) {
        return { ok: false, reason: "a tool cannot be both allowed and denied" };
      }
      if (allow.length === 0 && deny.length === 0 && group === undefined) {
        return { ok: false, reason: "name at least one tool to allow or deny, or a group" };
      }
      return { ok: true, change: { kind: "tools", ...(group ? { group } : {}), allow, deny } };
    }
    case "workspaces": {
      const share = names(raw.share);
      const unshare = names(raw.unshare);
      if (!share || !unshare) {
        return { ok: false, reason: "share and unshare are lists of workspace ids" };
      }
      if (share.length === 0 && unshare.length === 0) {
        return { ok: false, reason: "name at least one workspace to share or stop sharing" };
      }
      return { ok: true, change: { kind: "workspaces", share, unshare } };
    }
    case "sandbox-admin": {
      if (typeof raw.enabled !== "boolean") {
        return { ok: false, reason: "enabled is true or false" };
      }
      return { ok: true, change: { kind: "sandbox-admin", enabled: raw.enabled } };
    }
    default:
      return { ok: false, reason: 'kind must be "mode", "tools", "workspaces" or "sandbox-admin"' };
  }
}

function list(items: readonly string[]): string {
  if (items.length <= 1) {
    return items[0] ?? "";
  }
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** What the change does, as the end of "... to let Helper <this>" or "... to <this>". */
export function describePermissionChangeAsked(change: PermissionRequestChange): string {
  switch (change.kind) {
    case "mode":
      return `use ${PERMISSION_MODE_LABELS[change.mode]}`;
    case "tools": {
      const parts: string[] = [];
      if (change.allow.length > 0) {
        parts.push(`use ${list(change.allow)}`);
      }
      if (change.deny.length > 0) {
        parts.push(`stop using ${list(change.deny)}`);
      }
      if (change.group) {
        parts.push(`use the ${change.group} tool group`);
      }
      return parts.join(", and ");
    }
    case "workspaces": {
      const parts: string[] = [];
      if (change.share.length > 0) {
        parts.push(`read the ${list(change.share)} workspace${change.share.length === 1 ? "" : "s"}`);
      }
      if (change.unshare.length > 0) {
        parts.push(`stop reading the ${list(change.unshare)} workspace${change.unshare.length === 1 ? "" : "s"}`);
      }
      return parts.join(", and ");
    }
    case "sandbox-admin":
      return change.enabled ? "manage other sandboxes as admin" : "stop managing other sandboxes";
  }
}

export type PermissionRequestParties = {
  /** The asking agent's display name. */
  requester: string;
  /** The agent the change is for: its display name. */
  target: string;
  /** True when an agent asks for itself. */
  self: boolean;
};

/** The card's question: "Nova asks to let Helper use Everything", or "Nova asks to use web_fetch". */
export function describePermissionRequest(parties: PermissionRequestParties, change: PermissionRequestChange): string {
  const asked = describePermissionChangeAsked(change);
  return parties.self
    ? `${parties.requester} asks to ${asked}`
    : `${parties.requester} asks to let ${parties.target} ${asked}`;
}

/**
 * What the asking agent is told once the request is settled: one line, then
 * what to do next, in the quiet style of the approval follow-up.
 */
export function describePermissionRequestOutcome(
  parties: PermissionRequestParties,
  change: PermissionRequestChange,
  status: Exclude<PermissionRequestStatus, "pending">,
): string {
  const who = parties.self ? "you" : parties.target;
  const asked = describePermissionChangeAsked(change);
  switch (status) {
    case "approved":
      return `The operator approved your request: ${who} can now ${asked}. Continue the task.`;
    case "denied":
      return `The operator said no to letting ${who} ${asked}. Nothing changed. Continue the task without it.`;
    case "expired":
      return (
        `Nobody answered the request to let ${who} ${asked} in time, so nothing changed. ` +
        "Continue the task without it, and ask again only if you still need it."
      );
  }
}

/** The pending tool result: the question is in front of the operator, so the agent does not ask again. */
export const PERMISSION_REQUEST_PENDING_TEXT =
  "Asked. The operator answers on a card in this chat; you will be told the answer, so do not ask them about it.";
