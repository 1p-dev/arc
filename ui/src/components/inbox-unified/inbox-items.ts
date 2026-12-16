import { approvalProgramsOf, type ExecApprovalRequest, type PendingExecApproval } from "@/gateway/execApprovals";
import type { MailboxAlert, OperatorRequestAction } from "@/gateway/jobsApi";
import type { ShareRequestView } from "@/components/sharing/share-types";
import { describeExecApprovalQuestion } from "@/lib/execApprovalQuestion";
import { isNegativeMailboxAlert } from "@/lib/operator-alert-tone";
import type { HistoryRow, WaitingRow } from "@/lib/inbox/inbox-model";
import type { InboxItem } from "./InboxParts";

/**
 * Everything the Inbox lists, as one row shape (`InboxItem`), so every kind is the same flat row, mixed by time (the
 * approved mockups). Entries come from the inbox's own reads; the kinds that are not entries yet (command approvals,
 * take-on, share requests, job mail and reply alerts) come from the sources the bell read, and open through the
 * bell's own handlers. `source` says which, so a click finds its handler.
 */
export type InboxItemSource =
  | { type: "entry"; row: WaitingRow }
  | { type: "history"; row: HistoryRow }
  | { type: "approval"; approval: PendingExecApproval; expired: boolean }
  | { type: "share"; request: ShareRequestView }
  | { type: "mail"; message: MailboxAlert }
  | { type: "reply"; alert: ReplyAlert };

export type InboxListItem = InboxItem & { source: InboxItemSource; atMs: number };

/** A routed reply alert (`notification.web.alert`, kind "reply"): a pointer to a chat, never stored. */
export type ReplyAlert = { chatId: string; agentId?: string; projectId?: string; ts: number };

const MINUTE = 60_000;

function minutesAgo(atMs: number | null | undefined, now: number): number {
  if (typeof atMs !== "number" || !Number.isFinite(atMs)) return 0;
  return Math.max(0, Math.floor((now - atMs) / MINUTE));
}

/** The Vault access request an entry stands for, from its dedupe key only, never from its text. */
export function vaultRequestIdOf(raw: unknown): string | null {
  const key = raw && typeof raw === "object" ? (raw as { dedupeKey?: unknown }).dedupeKey : undefined;
  if (typeof key !== "string" || !key.startsWith("vault-access:")) return null;
  const id = key.slice("vault-access:".length).trim();
  return id && /^[A-Za-z0-9._:-]+$/.test(id) ? id : null;
}

/** A waiting entry that still asks something of the operator (a question, a Vault request, an action prompt). */
export function entryNeedsYou(row: WaitingRow): boolean {
  const status = row.raw && typeof row.raw.status === "string" ? row.raw.status : "pending";
  return status === "pending" && !row.isInfo && !row.forOthers;
}

export function itemFromEntry(row: WaitingRow, now: number): InboxListItem {
  const vault = vaultRequestIdOf(row.raw) !== null;
  const atMs = row.timeMs ?? row.updatedMs ?? row.createdMs ?? now;
  const needsYou = entryNeedsYou(row);
  // The entry's one state word (Replied, Updated, Answering, No reply yet, Info) when it has one; else its kind.
  const word = row.state && row.state !== "waiting" ? row.stateLabel : needsYou ? (vault ? "Vault" : "Question") : "Update";
  return {
    id: `entry:${row.id}`,
    kind: vault ? "vault" : "question",
    kindWord: word,
    from: row.agent.name || "Agent",
    project: row.project,
    title: row.subject,
    preview: row.tagline,
    ago: minutesAgo(atMs, now),
    unread: row.unread,
    source: { type: "entry", row },
    atMs,
  };
}

export function itemFromHistory(row: HistoryRow, now: number): InboxListItem {
  const atMs = row.settledMs ?? now;
  return {
    id: `entry:${row.id}`,
    kind: "question",
    kindWord: row.outcomeLabel,
    from: row.agent.name || "Agent",
    project: row.project,
    title: row.subject,
    preview: row.outcomeSummary,
    ago: minutesAgo(atMs, now),
    source: { type: "history", row },
    atMs,
  };
}

export function approvalTitle(request: ExecApprovalRequest, agentName: string | undefined): string {
  return describeExecApprovalQuestion({
    agentName,
    programs: approvalProgramsOf(request),
    recursiveForceDelete: request.recursiveForceDelete,
    deleteTargets: request.deleteTargets,
    openCommand: request.openCommand,
  });
}

export function itemFromApproval(
  approval: PendingExecApproval,
  expired: boolean,
  agentNameOf: (id: string | null | undefined) => string | undefined,
  now: number,
): InboxListItem {
  const request = approval.request;
  const name = agentNameOf(request.agentId);
  const command = (request.commandPreview?.trim() || request.command.trim()).split("\n")[0] ?? "";
  const takeOn = request.openCommand === true;
  return {
    id: `approval:${approval.id}`,
    kind: takeOn ? "takeon" : "command",
    ...(expired ? { kindWord: "Expired" } : {}),
    from: name || "Agent",
    project: "",
    title: approvalTitle(request, name),
    preview: command,
    ago: minutesAgo(approval.createdAtMs, now),
    source: { type: "approval", approval, expired },
    atMs: approval.createdAtMs,
  };
}

export function itemFromShareRequest(request: ShareRequestView, now: number): InboxListItem {
  const atMs = request.createdAt ?? now;
  return {
    id: `share:${request.requestId}`,
    kind: "share",
    from: request.displayName || "Someone",
    project: request.installation || "",
    title: `Asks to join the chat “${request.shareName}”`,
    preview: request.host ? `From ${request.host}` : "",
    ago: minutesAgo(atMs, now),
    source: { type: "share", request },
    atMs,
  };
}

export function itemFromMail(
  message: MailboxAlert,
  agentNameOf: (id: string | null | undefined) => string | undefined,
  now: number,
): InboxListItem {
  const atMs = Date.parse(message.sentAt);
  const negative = isNegativeMailboxAlert(message);
  return {
    id: `mail:${message.id}`,
    kind: negative ? "job" : "finished",
    from: agentNameOf(message.fromAgentId) || "Job",
    project: "",
    title: message.subject?.trim() || "Job update",
    preview: message.bodyPreview,
    ago: minutesAgo(Number.isFinite(atMs) ? atMs : now, now),
    unread: message.readBy.length === 0,
    source: { type: "mail", message },
    atMs: Number.isFinite(atMs) ? atMs : now,
  };
}

export function itemFromReplyAlert(
  alert: ReplyAlert,
  agentNameOf: (id: string | null | undefined) => string | undefined,
  now: number,
): InboxListItem {
  const sender = agentNameOf(alert.agentId) ?? "Agent";
  return {
    id: `reply:${alert.chatId}`,
    kind: "reply",
    from: sender,
    project: "",
    title: `${sender} replied`,
    preview: "",
    ago: minutesAgo(alert.ts, now),
    unread: true,
    source: { type: "reply", alert },
    atMs: alert.ts,
  };
}

/** Does this item ask something of the operator (Needs you), or only tell them (Updates)? */
export function itemNeedsYou(item: InboxListItem): boolean {
  switch (item.source.type) {
    case "entry":
      return entryNeedsYou(item.source.row);
    case "approval":
      return !item.source.expired;
    case "share":
      return true;
    case "mail":
      return isNegativeMailboxAlert(item.source.message);
    default:
      return false;
  }
}

/** Newest first: every kind mixed by time. */
export function byNewest(a: InboxListItem, b: InboxListItem): number {
  return b.atMs - a.atMs || a.id.localeCompare(b.id);
}

export function splitSections(items: readonly InboxListItem[]): { needsYou: InboxListItem[]; updates: InboxListItem[] } {
  const needsYou: InboxListItem[] = [];
  const updates: InboxListItem[] = [];
  for (const item of items) (itemNeedsYou(item) ? needsYou : updates).push(item);
  needsYou.sort(byNewest);
  updates.sort(byNewest);
  return { needsYou, updates };
}

/** What an action prompt does, if this entry carries one (open a chat, Help, open a page, restore settings). */
export function entryAction(raw: unknown): OperatorRequestAction | null {
  const action = raw && typeof raw === "object" ? (raw as { action?: unknown }).action : undefined;
  if (!action || typeof action !== "object") return null;
  const kind = (action as { kind?: unknown }).kind;
  return kind === "open_chat" || kind === "site_assist" || kind === "open_path" || kind === "restore_settings"
    ? (action as OperatorRequestAction)
    : null;
}
