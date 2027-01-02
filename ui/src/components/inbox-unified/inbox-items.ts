import { limitResetAskTitle, readLimitResetAsk } from "@/components/limit-resets/limit-reset-ask";
import { readTurnOnAsk, turnOnAskTitle } from "@/components/provider-turn-on/turn-on-ask";
import { approvalProgramsOf, type ExecApprovalRequest, type PendingExecApproval } from "@/gateway/execApprovals";
import type { MailboxAlert, OperatorRequest, OperatorRequestAction } from "@/gateway/jobsApi";
import { runnableAction } from "@/hooks/useOperatorActionRunner";
import type { ShareRequestView } from "@/components/sharing/share-types";
import { plainLine } from "@/lib/plain-line";
import { chatTitleOrDefault, NEW_CHAT_TITLE } from "@/components/session-helpers";
import { chatPreviewText } from "@/lib/chat-preview-text";
import { describeExecApprovalQuestion } from "@/lib/execApprovalQuestion";
import { isNegativeMailboxAlert } from "@/lib/operator-alert-tone";
import { formatInboxHeldPreview } from "@/lib/queue-delivery-issue";
import { waitingDeadlineMs, type HistoryRow, type WaitingRow } from "@/lib/inbox/inbox-model";
import { vaultRequestIdOf, vaultRowTitle, type VaultRequestKind, type VaultRequestRef } from "@/lib/inbox/vault-request";
import type { InboxAvatar, InboxItem, InboxStateMark } from "./InboxParts";

/** Live Vault status for a Vault access or capability request entry, read once per unseen id from the Vault. */
export type VaultEntryState = "pending" | "expired" | "settled";

export { vaultRequestIdOf, vaultRowTitle, type VaultRequestKind, type VaultRequestRef };

/**
 * Everything the Inbox lists, as one row shape (`InboxItem`), so every kind is the same flat row, mixed by time (the
 * approved mockups). Entries come from the inbox's own reads; the kinds that are not entries yet (command approvals,
 * take-on, share requests, job mail and reply alerts) come from the sources the bell read, and open through the
 * bell's own handlers. `source` says which, so a click finds its handler.
 */
export type InboxItemSource =
  | { type: "entry"; row: WaitingRow; vaultState?: VaultEntryState }
  | { type: "history"; row: HistoryRow }
  | { type: "approval"; approval: PendingExecApproval; expired: boolean }
  | { type: "share"; request: ShareRequestView }
  | { type: "mail"; message: MailboxAlert }
  | { type: "reply"; alert: ReplyAlert }
  | { type: "held"; alert: HeldQueueAlert };

export type InboxListItem = InboxItem & { source: InboxItemSource; atMs: number };

/** A session whose server-held composer queue paused after a delivery failure (`chat.queue.held`). */
export type HeldQueueAlert = {
  sessionKey: string;
  agentId?: string;
  chatTitle?: string;
  projectId?: string;
  projectName?: string;
  heldCount: number;
  deliveryIssue: string;
  hasAttachments: boolean;
  updatedAt: number;
};

/**
 * A routed reply alert (`notification.web.alert`, kind "reply"): a pointer to a chat, never stored. The alert itself
 * carries no reply text, so `chatTitle` and `preview` come from the chat's catalogue row, read once when the alert
 * arrives (`replyAlertDetails`), and stay as they were then.
 */
export type ReplyAlert = {
  chatId: string;
  agentId?: string;
  projectId?: string;
  ts: number;
  chatTitle?: string;
  preview?: string;
};

/** The longest reply line a row shows; the row's own truncation clips it further to its width. */
export const REPLY_PREVIEW_MAX_CHARS = 120;

/**
 * The chat's name and the reply's first line for a reply alert's row, from the chat's catalogue row: its name as the
 * sidebar shows it (none when it has no readable one), and the first line of its last text, cleaned to plain words and
 * capped at `REPLY_PREVIEW_MAX_CHARS`.
 */
export function replyAlertDetails(
  row: { title?: string | null; pinLabel?: string | null; lastText?: string | null } | null | undefined,
): { chatTitle?: string; preview?: string } {
  if (!row) return {};
  const title = chatTitleOrDefault(row.title, row.pinLabel);
  const chatTitle = title === NEW_CHAT_TITLE ? undefined : title;
  let preview: string | undefined;
  for (const line of chatPreviewText(row.lastText).split("\n")) {
    // Cut before cleaning, so one very long line costs no more than a short one.
    const plain = plainLine(line.slice(0, REPLY_PREVIEW_MAX_CHARS * 4));
    if (!plain) continue;
    preview = plain.length > REPLY_PREVIEW_MAX_CHARS ? `${plain.slice(0, REPLY_PREVIEW_MAX_CHARS - 1).trimEnd()}…` : plain;
    break;
  }
  return { ...(chatTitle ? { chatTitle } : {}), ...(preview ? { preview } : {}) };
}

const MINUTE = 60_000;

function minutesAgo(atMs: number | null | undefined, now: number): number {
  if (typeof atMs !== "number" || !Number.isFinite(atMs)) return 0;
  return Math.max(0, Math.floor((now - atMs) / MINUTE));
}

/**
 * A waiting entry that still asks something of the operator (a question, a Vault request, an action prompt).
 * Vault access and capability requests are stored with `expectReply: false`, so they are matched by their server
 * `vaultRequest` field and stay under Needs you unless the Vault reports them expired or already settled (fail-open
 * when the Vault cannot be read).
 */
export function entryNeedsYou(row: WaitingRow, vaultState?: VaultEntryState): boolean {
  if (row.forOthers) return false;
  if (row.state === "not_delivered") return true;
  const status = row.raw && typeof row.raw.status === "string" ? row.raw.status : "pending";
  if (status !== "pending") return false;
  if (row.state === "refused") return true;
  if (vaultRequestIdOf(row.raw) !== null) return vaultState !== "expired" && vaultState !== "settled";
  return !row.isInfo;
}

/** Who an inbox entry is from, as the app draws them: an agent by its id (its own picture or generated face). */
export type AvatarOf = (agentId: string | null | undefined) => InboxAvatar | undefined;

/**
 * What an update says happened, in its row's word slot: from the entry's own kind and source. The runtime gives an
 * entry no finer kind than these (question, approval, notice, info, reply), so a job's or a flow's says so.
 */
export function updateWord(raw: unknown): string {
  const r = (raw && typeof raw === "object" ? raw : {}) as { tags?: unknown; source?: { kind?: unknown }; urgency?: unknown };
  const tags = Array.isArray(r.tags) ? r.tags.filter((t): t is string => typeof t === "string") : [];
  const kind = tags.find((t) => t.startsWith("kind:"))?.slice("kind:".length);
  if (kind === "reply") return "Reply";
  if (r.urgency === "urgent" || r.urgency === "critical") return "Alert";
  if (r.source?.kind === "job") return "Job";
  if (r.source?.kind === "flow") return "Flow";
  if (r.source?.kind === "cron") return "Scheduled";
  return kind === "notice" ? "Notice" : "Update";
}

/**
 * An ask's one state word, from where its conversation stands (the entry's `state`, from `updatedMark` and
 * `conversationState`): it waits on the operator's answer, he replied and the agent is on it (or hasn't answered in
 * ten minutes), the agent replied, or the agent changed the ask. A Vault request or an action prompt waits the same way.
 */
export const ASK_STATE: Readonly<Record<Exclude<WaitingRow["state"], "info">, { word: string; mark?: InboxStateMark }>> = Object.freeze({
  waiting: { word: "Needs your answer", mark: "ask" },
  answering: { word: "You replied · working", mark: "working" },
  no_reply: { word: "You replied · no reply yet" },
  not_delivered: { word: "Reply not sent", mark: "held" },
  refused: { word: "Couldn't answer", mark: "held" },
  replied: { word: "New reply", mark: "new" },
  updated: { word: "Updated", mark: "updated" },
});

const DAY_MS = 86_400_000;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function twoDigits(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/**
 * When a moment falls, for a row, in the viewer's own 24-hour clock: "10:46" today, "tomorrow 01:32" or
 * "yesterday 21:56", "Mon 09:31" within the week either side, else "18 Dec". It counts calendar days, never 24-hour
 * spans, so a time after midnight never reads like one earlier today. Live arc's `deadlineLabel` (a bare clock for
 * anything within 18 hours) stays as it is: the inbox model is held to the script's results.
 */
export function whenLabel(atMs: number, now: number): string {
  const at = new Date(atMs);
  const today = new Date(now);
  const startOf = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  // Rounded, so a day that daylight saving makes 23 or 25 hours long still counts as one.
  const days = Math.round((startOf(at) - startOf(today)) / DAY_MS);
  const clock = `${twoDigits(at.getHours())}:${twoDigits(at.getMinutes())}`;
  if (days === 0) return clock;
  if (days === 1) return `tomorrow ${clock}`;
  if (days === -1) return `yesterday ${clock}`;
  if (Math.abs(days) < 7) return `${WEEKDAYS[at.getDay()]} ${clock}`;
  return `${at.getDate()} ${MONTHS[at.getMonth()]}`;
}

/** An ask's word, with the time of the agent's change on "Updated" (the entry's `updatedAt`). */
function askStateOf(row: WaitingRow, now: number): { word: string; mark?: InboxStateMark } {
  if (row.state === "answering" && row.raw?.nextAttemptAt) return { word: "You replied · waiting" };
  const state = ASK_STATE[row.state as keyof typeof ASK_STATE] ?? ASK_STATE.waiting;
  if (row.state === "updated" && row.updatedMs !== null) return { ...state, word: `Updated ${whenLabel(row.updatedMs, now)}` };
  return state;
}

export function itemFromEntry(
  row: WaitingRow,
  now: number,
  avatarOf?: AvatarOf,
  vaultState?: VaultEntryState,
): InboxListItem {
  const vault = vaultRequestIdOf(row.raw) !== null;
  // How long ago it was asked or last updated: never its deadline, which is in the future while the entry waits.
  const atMs = row.updatedMs ?? row.createdMs ?? now;
  // An ask says where it stands; an update (a notice, information, an entry settled but unread) says what happened.
  const needs = entryNeedsYou(row, vaultState);
  const serverRead = Boolean(row.raw && typeof row.raw.readAt === "string" && row.raw.readAt);
  const unread = row.unread || (vault && needs && !serverRead);
  const state = needs
    ? askStateOf(row, now)
    : vault && vaultState === "expired"
      ? { word: "Expired" }
      : { word: updateWord(row.raw) };
  const avatar = avatarOf?.(row.agent.agentId);
  const deadlineMs = waitingDeadlineMs(row, now);
  return {
    id: `entry:${row.id}`,
    kind: vault ? "vault" : "question",
    kindWord: state.word,
    ...(state.mark ? { stateMark: state.mark } : {}),
    from: avatar?.name || row.agent.name || "Agent",
    ...(avatar ? { avatar } : {}),
    project: row.project,
    ...(row.tag ? { tag: row.tag } : {}),
    ...(deadlineMs !== null
      ? { due: `${deadlineMs <= now ? "Was due" : "Due"} ${whenLabel(deadlineMs, now)}` }
      : {}),
    title: vault ? vaultRowTitle(row.subject) : row.subject,
    preview: vault
      ? needs
        ? "Approve or deny it in the Vault."
        : vaultState === "expired"
          ? "It expired before anyone decided it."
          : ""
      : row.tagline,
    ago: minutesAgo(atMs, now),
    unread,
    dismissible: !needs && !vault && entryAction(row.raw)?.kind !== "restore_settings",
    source: { type: "entry", row, ...(vaultState ? { vaultState } : {}) },
    atMs,
  };
}

export function itemFromHistory(row: HistoryRow, now: number, avatarOf?: AvatarOf): InboxListItem {
  const vault = vaultRequestIdOf(row.raw) !== null;
  const atMs = row.settledMs ?? now;
  const avatar = avatarOf?.(row.agent.agentId);
  const notDelivered = row.raw?.conversationState === "not_delivered";
  return {
    ...(avatar ? { avatar } : {}),
    id: `entry:${row.id}`,
    kind: vault ? "vault" : "question",
    kindWord: notDelivered ? "Reply not sent" : row.outcomeLabel,
    ...(notDelivered ? { stateMark: "held" as const } : {}),
    from: avatar?.name || row.agent.name || "Agent",
    project: row.project,
    ...(row.tag ? { tag: row.tag } : {}),
    title: vault ? vaultRowTitle(row.subject) : row.subject,
    preview: row.outcomeSummary,
    ago: minutesAgo(atMs, now),
    source: { type: "history", row },
    atMs,
  };
}

export function approvalTitle(request: ExecApprovalRequest, agentName: string | undefined): string {
  const resetAsk = readLimitResetAsk(request.limitReset);
  if (resetAsk) return limitResetAskTitle(resetAsk, agentName);
  const turnOnAsk = readTurnOnAsk(request.turnOn);
  if (turnOnAsk) return turnOnAskTitle(turnOnAsk);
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
  avatarOf?: AvatarOf,
  readLocally = false,
): InboxListItem {
  const request = approval.request;
  const avatar = avatarOf?.(request.agentId);
  const name = agentNameOf(request.agentId);
  const command = (request.commandPreview?.trim() || request.command.trim()).split("\n")[0] ?? "";
  const takeOn = request.openCommand === true;
  return {
    id: `approval:${approval.id}`,
    kind: takeOn ? "takeon" : "command",
    // Approvals and take-on cards have no server read state; unread until clicked in this browser.
    ...(expired ? { kindWord: "Expired" } : { unread: !readLocally }),
    from: name || "Agent",
    ...(avatar ? { avatar } : {}),
    project: "",
    title: approvalTitle(request, name),
    preview: command,
    ago: minutesAgo(approval.createdAtMs, now),
    source: { type: "approval", approval, expired },
    atMs: approval.createdAtMs,
  };
}

export function itemFromShareRequest(request: ShareRequestView, now: number, readLocally = false): InboxListItem {
  const atMs = request.createdAt ?? now;
  return {
    id: `share:${request.requestId}`,
    kind: "share",
    from: request.displayName || "Someone",
    // A person from outside: their own picture if they gave one, else the anonymous person, never a made-up face.
    avatar: { name: request.displayName, person: true },
    project: request.installation || "",
    title: `Asks to join the chat “${request.shareName}”`,
    preview: request.host ? `From ${request.host}` : "",
    ago: minutesAgo(atMs, now),
    // Join requests have no server read state; unread until clicked in this browser.
    unread: !readLocally,
    source: { type: "share", request },
    atMs,
  };
}

export function itemFromMail(
  message: MailboxAlert,
  agentNameOf: (id: string | null | undefined) => string | undefined,
  now: number,
  /** The job's own title and its project's name, when known: the row is named for the job (with the jobs' briefcase). */
  job: { jobTitle?: string; projectName?: string } = {},
): InboxListItem {
  const atMs = Date.parse(message.sentAt);
  const negative = isNegativeMailboxAlert(message);
  return {
    id: `mail:${message.id}`,
    kind: negative ? "job" : "finished",
    from: job.jobTitle || agentNameOf(message.fromAgentId) || "Job",
    project: job.projectName ?? "",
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
  avatarOf?: AvatarOf,
): InboxListItem {
  const sender = agentNameOf(alert.agentId) ?? "Agent";
  const avatar = avatarOf?.(alert.agentId);
  return {
    id: `reply:${alert.chatId}`,
    kind: "reply",
    from: sender,
    ...(avatar ? { avatar } : {}),
    project: "",
    title: alert.chatTitle ? `${sender} replied in ${alert.chatTitle}` : `${sender} replied`,
    preview: alert.preview ?? "",
    ago: minutesAgo(alert.ts, now),
    unread: true,
    source: { type: "reply", alert },
    atMs: alert.ts,
  };
}

export function itemFromHeldQueue(
  alert: HeldQueueAlert,
  agentNameOf: (id: string | null | undefined) => string | undefined,
  now: number,
  avatarOf?: AvatarOf,
  projectNameOf?: (projectId: string | null | undefined) => string | undefined,
  readLocally = false,
): InboxListItem {
  const sender = agentNameOf(alert.agentId) ?? "Agent";
  const avatar = avatarOf?.(alert.agentId);
  const chatTitle = alert.chatTitle?.trim();
  return {
    id: `held:${alert.sessionKey}`,
    kind: "held",
    kindWord: "Held",
    stateMark: "held",
    from: sender,
    ...(avatar ? { avatar } : {}),
    project: alert.projectName ?? projectNameOf?.(alert.projectId) ?? "",
    title: chatTitle ? `Message held in ${chatTitle}` : "Message held in chat",
    preview: formatInboxHeldPreview(alert.deliveryIssue, alert.hasAttachments),
    ago: minutesAgo(alert.updatedAt, now),
    unread: !readLocally,
    source: { type: "held", alert },
    atMs: alert.updatedAt,
  };
}

/** Does this item ask something of the operator (Needs you), or only tell them (Updates)? */
export function itemNeedsYou(item: InboxListItem): boolean {
  switch (item.source.type) {
    case "entry":
      return entryNeedsYou(item.source.row, item.source.vaultState);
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

/** What an action prompt does, if this entry carries one the app can run (`useOperatorActionRunner`'s rule). */
export function entryAction(raw: unknown): OperatorRequestAction | null {
  return raw && typeof raw === "object" ? runnableAction(raw as Pick<OperatorRequest, "action">) : null;
}

/** What the pick-one state counts: an ask's state mark, the asker's name and when it came. */
export type PickOneItem = Pick<InboxItem, "id" | "from" | "stateMark"> & { atMs: number };

/**
 * "2 need your answer · 1 updated · 1 waiting on Mai": the waiting list's asks by where they stand. The agent is named
 * when one agent has them all, else "waiting on agents". Rows with no state mark of their own (an approval, a reply
 * with no answer yet) are "more", so the parts always add up to the Needs you count.
 */
export function pickOneSummary(items: readonly PickOneItem[]): string {
  const answer = items.filter((i) => i.stateMark === "ask").length;
  const working = items.filter((i) => i.stateMark === "working");
  const replies = items.filter((i) => i.stateMark === "new").length;
  const updated = items.filter((i) => i.stateMark === "updated").length;
  const more = items.length - answer - working.length - replies - updated;
  const parts: string[] = [];
  if (answer) parts.push(`${answer} need${answer === 1 ? "s" : ""} your answer`);
  if (replies) parts.push(`${replies} new repl${replies === 1 ? "y" : "ies"}`);
  if (updated) parts.push(`${updated} updated`);
  if (working.length) {
    const names = new Set(working.map((i) => i.from));
    parts.push(`${working.length} waiting on ${names.size === 1 ? [...names][0] : "agents"}`);
  }
  if (more) parts.push(`${more} more`);
  return parts.join(" · ");
}

/** The oldest ask that waits on his answer, else the oldest ask: what Open the oldest opens. */
export function oldestAsk(items: readonly PickOneItem[]): PickOneItem | null {
  const byAge = (list: readonly PickOneItem[]) => list.reduce<PickOneItem | null>((a, b) => (!a || b.atMs < a.atMs ? b : a), null);
  return byAge(items.filter((i) => i.stateMark === "ask")) ?? byAge(items);
}
