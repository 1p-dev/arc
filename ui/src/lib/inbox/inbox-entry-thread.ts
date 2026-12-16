/**
 * An Inbox entry read for its own page: its thread as chat rows for the real Thread, and the rules for what the page
 * offers (answer, reply, explain), ported from Live arc's entry view (runtime/assets/apps/arc-live/inbox-entry.js).
 * Plain values only.
 */
import type { OperatorInboxThreadResult } from "../../../../runtime/src/channels/operator/inbox-conversation-contract";
import type { ChatContentBlock, RawChatMessage } from "@/lib/message-converter";
import { historyRowOf, isForOthers, isInfoEntry, waitingRowOf, type HistoryRow, type InboxRequest, type WaitingRow } from "./inbox-model";

/** The entry's opening body as the first agent row: its words, then its cards, drawn by the chat's own card. */
export function bodyRowOf(thread: OperatorInboxThreadResult, request: InboxRequest | null): RawChatMessage | null {
  const body = thread.body;
  const markdown = typeof body?.markdown === "string" ? body.markdown.trim() : "";
  const uiIds = Array.isArray(body?.uiIds) ? body.uiIds.filter((id): id is string => typeof id === "string" && id.startsWith("ui_")) : [];
  if (!markdown && uiIds.length === 0) return null;
  const content: ChatContentBlock[] = [];
  if (markdown) content.push({ type: "text", text: markdown } as ChatContentBlock);
  for (const uiId of uiIds) {
    const callId = `inbox-body:${uiId}`;
    content.push({ type: "toolCall", id: callId, name: "ui_show", arguments: { uiId } } as unknown as ChatContentBlock);
    content.push({ type: "tool_result", tool_use_id: callId, content: JSON.stringify({ uiId }) } as unknown as ChatContentBlock);
  }
  const created = request?.createdAt;
  const createdAt = typeof created === "string" || typeof created === "number" ? new Date(created) : undefined;
  return {
    role: "assistant",
    content,
    ...(createdAt && !Number.isNaN(createdAt.getTime()) ? { createdAt } : {}),
    messageId: `inbox-body:${thread.id}`,
  };
}

/**
 * An entry with no body opens on its own words: its question, as its title, and its one-liner, as the agent's first
 * row, drawn as a body would be. The body is optional for the agent ("when the description is enough, write no body"),
 * so without this an entry could open on an empty thread.
 */
export function askRowOf(request: InboxRequest | null, entryId: string): RawChatMessage | null {
  const question = typeof request?.question === "string" ? request.question.trim() : "";
  const tagline = typeof request?.tagline === "string" ? request.tagline.trim() : "";
  if (!question && !tagline) return null;
  const text = [question ? `**${question}**` : "", tagline].filter(Boolean).join("\n\n");
  const created = request?.createdAt;
  const createdAt = typeof created === "string" || typeof created === "number" ? new Date(created) : undefined;
  return {
    role: "assistant",
    content: [{ type: "text", text } as ChatContentBlock],
    ...(createdAt && !Number.isNaN(createdAt.getTime()) ? { createdAt } : {}),
    messageId: `inbox-ask:${entryId}`,
  };
}

/**
 * The entry's thread as chat rows: the body first (or, with no body, the entry's question and one-liner), then what
 * the operator and the agent said about it. `given` is the list's copy of the entry, for when the thread has none.
 */
export function entryThreadRows(thread: OperatorInboxThreadResult | null, given: InboxRequest | null = null): RawChatMessage[] {
  if (!thread) return [];
  const request = ((thread.request ?? given) ?? null) as InboxRequest | null;
  const rows: RawChatMessage[] = [];
  const body = bodyRowOf(thread, request) ?? askRowOf(request, thread.id);
  if (body) rows.push(body);
  for (const message of thread.messages ?? []) {
    if (!message || !Array.isArray(message.parts)) continue;
    const at = new Date(message.at);
    rows.push({
      role: message.role === "operator" ? "user" : "assistant",
      content: message.parts as unknown as ChatContentBlock[],
      ...(Number.isNaN(at.getTime()) ? {} : { createdAt: at }),
      messageId: `inbox-thread:${message.id}`,
    });
  }
  return rows;
}

/** Settled (in History): any status but pending, or an answer or dismissal already stamped. Live arc's own rule. */
export function isEntrySettled(request: InboxRequest | null | undefined): boolean {
  if (!request) return false;
  const status = typeof request.status === "string" ? request.status.toLowerCase() : "";
  if (status && status !== "pending") return true;
  return Boolean(request.answeredAt || request.dismissedAt);
}

/** The entry's options as plain answers, from strings or `{ label }` objects. */
export function entryOptions(request: InboxRequest | null | undefined): string[] {
  const out: string[] = [];
  for (const option of request?.options ?? []) {
    const label = typeof option === "string" ? option : (option as { label?: unknown } | null)?.label;
    if (typeof label === "string" && label.trim() && !out.includes(label.trim())) out.push(label.trim());
  }
  return out;
}

export type EntryOffer = {
  settled: boolean;
  /** Waiting on someone else: read-only, with Dismiss kept. */
  forOthers: boolean;
  isInfo: boolean;
  /** The composer answers the entry: open, the operator's own, and the entry has someone to reply to. */
  canReply: boolean;
  /** The answer bar shows. */
  showBar: boolean;
  /** "Explain more" shows on the bar. */
  canExplain: boolean;
  options: string[];
};

/**
 * What the page offers, as Live arc's entry did: the bar while open and the operator's own (options, a reply or an
 * information entry's Done), the composer when the entry has a reply target, Explain more when it can be asked.
 */
export function entryOfferOf(thread: OperatorInboxThreadResult | null, request: InboxRequest | null | undefined): EntryOffer {
  const settled = isEntrySettled(request);
  const forOthers = request ? isForOthers(request) : false;
  const isInfo = request ? isInfoEntry(request) : false;
  const options = entryOptions(request);
  const hasReplyTarget = Boolean(thread?.replyTarget);
  const canReply = !settled && !forOthers && hasReplyTarget;
  const showBar = !settled && !forOthers && (options.length > 0 || canReply || isInfo);
  const canExplain = canReply && (request?.explainable === true || hasReplyTarget);
  return { settled, forOthers, isInfo, canReply, showBar, canExplain, options };
}

/** The header's row: one made from the thread's own copy of the entry, else the one the list handed over. */
export function entryRowOf(
  thread: OperatorInboxThreadResult | null,
  given: WaitingRow | HistoryRow | null,
  now?: number,
): { waiting: WaitingRow | null; history: HistoryRow | null } {
  const request = (thread?.request ?? given?.raw ?? null) as InboxRequest | null;
  if (!request) {
    if (given && "outcomeKind" in given) return { waiting: null, history: given };
    return { waiting: (given as WaitingRow | null) ?? null, history: null };
  }
  if (isEntrySettled(request)) return { waiting: null, history: historyRowOf(request, now) };
  return { waiting: waitingRowOf(request, now, isForOthers(request) ? { forOthers: true } : null), history: null };
}
