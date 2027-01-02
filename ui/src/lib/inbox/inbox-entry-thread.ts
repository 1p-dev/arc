/**
 * An Inbox entry read for its own page: its thread as chat rows for the real Thread, and the rules for what the page
 * offers (answer, reply, explain), ported from Live arc's entry view (runtime/assets/apps/arc-live/inbox-entry.js).
 * Plain values only.
 */
import type { OperatorInboxThreadResult } from "@/gateway/inbox-conversation-wire";
import type { ChatContentBlock, RawChatMessage } from "@/lib/message-converter";
import { questionPlain } from "@/lib/question-text";
import { historyRowOf, isEntrySettled, isForOthers, isInfoEntry, waitingRowOf, type HistoryRow, type InboxRequest, type WaitingRow } from "./inbox-model";
import { noticeSplitOf } from "./notice-split";
import { vaultRequestIdOf, vaultRowTitle } from "./vault-request";

/**
 * The entry's conversation as chat rows: only what the operator and the agent said about it. The entry itself (its
 * title, description, body and choices) is drawn once, in its own card above the conversation (`entryCardOf`), never
 * as a chat row, so nothing said in the conversation can look like it changes the entry.
 */
export function entryThreadRows(thread: OperatorInboxThreadResult | null): RawChatMessage[] {
  if (!thread) return [];
  const rows: RawChatMessage[] = [];
  for (const message of thread.messages ?? []) {
    if (!message || !Array.isArray(message.parts)) continue;
    const at = new Date(message.at);
    rows.push({
      role: message.role === "operator" ? "user" : "assistant",
      content: message.parts as unknown as ChatContentBlock[],
      ...(message.system ? { system: message.system } : {}),
      ...(Number.isNaN(at.getTime()) ? {} : { createdAt: at }),
      messageId: `inbox-thread:${message.id}`,
    });
  }
  return rows;
}

/** The runs whose answer the thread carries: an agent's row names the reply run it came from. */
export function answeredRunIds(thread: OperatorInboxThreadResult | null): string[] {
  return (thread?.messages ?? []).flatMap((message) => (message?.role === "agent" && !message.system && message.runId ? [message.runId] : []));
}

/** What a settled entry says in place of its reply box, by how it ended. */
export function closedEntryNotice(outcome: HistoryRow["outcomeKind"] | undefined): string {
  if (outcome === "withdrawn") return "This entry was withdrawn.";
  if (outcome === "expired") return "This entry has expired.";
  return "This entry is settled.";
}

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const sameWords = (a: string, b: string) => a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();
const msOf = (value: unknown): number | null => {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
};

export type EntryCardOption = {
  /** What a press answers with, and what the button says. */
  label: string;
  /** What this choice does, drawn beside its own button. */
  effect?: string;
  /** A lucide icon name the agent gave the choice. */
  icon?: string;
};

export type EntryCardPrevious = { question?: string; oneLiner?: string; description?: string; body?: string };

/** Everything the entry's card draws, from the entry as stored. */
export type EntryCard = {
  question: string;
  /** The one-liner, when it says more than the title. */
  oneLiner: string;
  /** The description (stored as `context`), in full, when it says more than the one-liner. */
  description: string;
  /** True when `description` came from splitting a notice's `question`, keeping HTML literal and remote images as chips. */
  untrustedDescription?: boolean;
  /** The body's words and its cards. */
  body: { markdown: string; uiIds: string[] };
  /** Current entry revision when known, so controls reset when a revision lands. */
  revision?: number | null;
  askedMs: number | null;
  /** The agent changed the entry: `revisions` holds the earlier versions, newest first. */
  updated: { ms: number | null; previous: EntryCardPrevious } | null;
  /** The choices, the recommended one first, each with its own effect. */
  options: EntryCardOption[];
  recommendation: string;
};

/** The effect of each choice, from `optionDetails` (the server's per-option list) or `optionEffects` (label to effect). */
function effectsOf(request: InboxRequest): Map<string, { effect?: string; icon?: string }> {
  const out = new Map<string, { effect?: string; icon?: string }>();
  const effects = request.optionEffects;
  if (effects && typeof effects === "object") {
    for (const [label, effect] of Object.entries(effects as Record<string, unknown>)) {
      if (text(effect)) out.set(label.trim(), { effect: text(effect) });
    }
  }
  const meta = request.optionMeta;
  if (meta && typeof meta === "object") {
    for (const [label, m] of Object.entries(meta as Record<string, unknown>)) {
      const icon = text((m as { icon?: unknown } | null)?.icon);
      if (icon) out.set(label.trim(), { ...out.get(label.trim()), icon });
    }
  }
  if (Array.isArray(request.optionDetails)) {
    for (const detail of request.optionDetails as Array<{ label?: unknown; effect?: unknown; icon?: unknown }>) {
      const label = text(detail?.label);
      if (!label) continue;
      const known = out.get(label) ?? {};
      out.set(label, { effect: text(detail.effect) || known.effect, icon: text(detail.icon) || known.icon });
    }
  }
  return out;
}

/** A bare `workspace://` address in text: not already a markdown link's target (`](…)`) or an autolink (`<…>`). */
const BARE_WORKSPACE_LINK = /(?<![(<\w])workspace:\/\/[^\s<>"'`()[\]]+/g;

/**
 * The description's bare workspace addresses, drawn as the body draws its links: a document card. The chat's renderer
 * links only a markdown link or a web address, so a bare one showed as raw text. One the body already shows is left
 * out rather than shown twice; any other becomes a link named by its file.
 */
export function descriptionLinks(description: string, bodyMarkdown: string): string {
  const out = description.replace(BARE_WORKSPACE_LINK, (match) => {
    const address = match.replace(/[.,;:!?]+$/, "");
    const tail = match.slice(address.length);
    if (bodyMarkdown.includes(address)) return tail;
    const file = address.split("/").filter(Boolean).pop() ?? address;
    let name = file;
    try {
      name = decodeURIComponent(file);
    } catch {
      // A malformed escape: the file's name as written.
    }
    return `[${name}](${address})${tail}`;
  });
  return out.replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * The entry's card: the title once, the one-liner, the description in full, the body in full, each choice with its
 * own effect, and an edit shown as an edit (whether there was one from `revisions`; when, from the waiting entry's
 * `updatedAt`). `thread` is the entry's own read; `request` the entry as stored (the thread's copy, else the list's).
 */
export function entryCardOf(thread: OperatorInboxThreadResult | null, request: InboxRequest | null): EntryCard {
  const req = (request ?? {}) as InboxRequest;
  const isArcFeedNotice = req.source?.kind === "system" && req.source?.id === "arc-notice";
  const rawQuestion = isArcFeedNotice ? text(req.question) : questionPlain(text(req.question)) || text(req.question);
  const vault = vaultRequestIdOf(req) !== null;
  const split = isArcFeedNotice ? null : noticeSplitOf(req, isInfoEntry(req), vault, thread?.body);
  const question = vault ? vaultRowTitle(rawQuestion) : split ? split.title : rawQuestion;
  const tagline = text(req.tagline);
  const dupTag = split && [question, split.body, rawQuestion].some((s) => sameWords(questionPlain(tagline) || tagline, questionPlain(s) || s));
  const oneLiner = tagline && !sameWords(tagline, question) && !dupTag ? tagline : "";
  const context = vault ? "" : text(req.context);
  const reqRevision = typeof req.revision === "number" && Number.isFinite(req.revision) ? req.revision : null;
  const threadRevision = typeof thread?.revision === "number" && Number.isFinite(thread.revision) ? thread.revision : null;
  const reqNewerThanThread = reqRevision !== null && threadRevision !== null && reqRevision > threadRevision;
  const reqBody = req.body && typeof req.body === "object" ? (req.body as { markdown?: unknown; uiIds?: unknown }) : null;
  const bodySource = reqNewerThanThread ? (reqBody ?? thread?.body) : (thread?.body ?? reqBody);
  const markdown = text(bodySource?.markdown);
  const description = split
    ? descriptionLinks(split.body, markdown)
    : context && !sameWords(context, oneLiner) && !sameWords(context, question)
      ? isArcFeedNotice ? context : descriptionLinks(context, markdown)
      : "";
  const uiIds = Array.isArray(bodySource?.uiIds)
    ? (bodySource.uiIds as unknown[]).filter((id): id is string => typeof id === "string" && id.startsWith("ui_"))
    : [];

  const revisions = Array.isArray(req.revisions) ? (req.revisions as Array<Record<string, unknown>>) : [];
  const latest = revisions[0];
  let updated: EntryCard["updated"] = null;
  if (latest && typeof latest === "object") {
    const before = {
      question: text(latest.question),
      oneLiner: text(latest.tagline),
      description: text(latest.context),
      body: text((latest.body as { markdown?: unknown } | undefined)?.markdown),
    };
    const previous: EntryCardPrevious = {};
    if (before.question && !sameWords(before.question, split ? text(req.question) : question)) previous.question = before.question;
    if (before.oneLiner && !sameWords(before.oneLiner, tagline)) previous.oneLiner = before.oneLiner;
    if (before.description && !sameWords(before.description, context)) previous.description = before.description;
    if (before.body !== markdown && (before.body || markdown)) previous.body = before.body;
    // When the change was made: while the entry waits, its own `updatedAt` is the last edit of its ask or body (the
    // runtime's update sets it; a revision's `updatedAt` is when that earlier version was written, not when it was
    // replaced). Settling stamps `updatedAt` with the answer or close instead, so a settled entry's edit has no time.
    updated = { ms: isEntrySettled(req) ? null : msOf(req.updatedAt), previous };
  }

  const recommendation = text(req.recommendation);
  const details = effectsOf(req);
  const labels = entryOptions(req);
  const ordered = recommendation && labels.includes(recommendation) ? [recommendation, ...labels.filter((l) => l !== recommendation)] : labels;
  const options = ordered.map((label) => ({ label, ...details.get(label) }));

  return { question, oneLiner, description, ...((split || isArcFeedNotice) && description ? { untrustedDescription: true } : {}), body: { markdown, uiIds }, revision: reqRevision ?? threadRevision, askedMs: msOf(req.createdAt), updated, options, recommendation };
}

export { isEntrySettled };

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
  const canReply = !settled && !forOthers && hasReplyTarget && !(isInfo && Boolean(request?.action));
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

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "22:46": the Inbox entry's 24-hour clock time. */
export function entryClockLabel(ms: number): string {
  const at = new Date(ms);
  return `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
}

/** "22:46", with "(16 Dec)" when not today: the entry's own times, as the card says them. */
export function entryTimeLabel(ms: number, now: number = Date.now()): string {
  const at = new Date(ms);
  const today = new Date(now);
  const hhmm = entryClockLabel(ms);
  const sameDay = at.getFullYear() === today.getFullYear() && at.getMonth() === today.getMonth() && at.getDate() === today.getDate();
  return sameDay ? hhmm : `${hhmm} (${at.getDate()} ${MONTHS[at.getMonth()]})`;
}
