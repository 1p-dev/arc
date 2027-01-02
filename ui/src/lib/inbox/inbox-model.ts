/**
 * The Inbox page's pure model, ported line for line from Live arc's `runtime/assets/apps/arc-live/inbox-model.js`:
 * normalising operator_requests rows from `operator.inboxList` / `operator.inboxListAll` into scannable email-like
 * Waiting and History rows, computing the fixed one-word state slot (Replied, Updated, Answering, No reply yet, Info,
 * or empty), deriving priority and deadlines, filtering by free tags, and holding row positions until the list is next
 * opened when an entry's ask changes.
 *
 * Pure: `now` is always an argument, with no DOM reads or writes, so unit tests run it directly. The parity test
 * (`inbox-model.test.ts`) holds it to the script's results.
 */
import { questionPlain } from "@/lib/question-text";
import { noticeSplitOf } from "./notice-split";
import { vaultRequestIdOf } from "./vault-request";

/** Where an entry came from, as the server sends it. */
export type InboxRequestSource = {
  kind?: string | null;
  agentId?: string | null;
  sessionKey?: string | null;
  displayName?: string | null;
  agentName?: string | null;
  flowName?: string | null;
  jobName?: string | null;
  label?: string | null;
  [key: string]: unknown;
};

/** One operator_requests row from `operator.inboxList` / `operator.inboxListAll`. Loose: the model guards every read. */
export type InboxRequest = {
  id?: string | number | null;
  question?: string | null;
  tagline?: string | null;
  context?: string | null;
  status?: string | null;
  urgency?: string | null;
  priority?: string | null;
  reason?: string | null;
  inboxKind?: string | null;
  expectReply?: boolean | null;
  expectsReply?: boolean | null;
  tags?: unknown[] | null;
  options?: unknown[] | null;
  recommendation?: string | null;
  deadline?: string | number | null;
  createdAt?: string | number | null;
  updatedAt?: string | number | null;
  answeredAt?: string | number | null;
  dismissedAt?: string | number | null;
  replyTurnAt?: string | number | null;
  agentRepliedAt?: string | number | null;
  conversationState?: string | null;
  /** Earliest scheduled retry time while Arc still retries an outage/cooldown wait (keeps state "answering"). */
  nextAttemptAt?: string | number | null;
  /** The server's mark (`toRequest` in the runtime's registry): revised in place and not yet read. */
  updated?: boolean | null;
  /** The stored column's name, as older shapes and some readers carry it. */
  updatedMark?: boolean | number | null;
  unread?: boolean | null;
  replyTo?: string | null;
  source?: InboxRequestSource | null;
  projectId?: string | null;
  projectName?: string | null;
  recipientDisplayName?: string | null;
  recipientContactId?: string | null;
  channels?: unknown[] | null;
  answer?: string | null;
  answeredVia?: string | null;
  answeredFrom?: {
    displayName?: string | null;
    person?: { id?: string | null; name?: string | null } | null;
    [key: string]: unknown;
  } | null;
  cancelReason?: string | null;
  /** Vault request identity sent by the server (`vault-access:` / `vault-capability:`), never the stored dedupeKey. */
  vaultRequest?: { kind: "access" | "capability"; id: string } | null;
  /** Outcome sentence written when an agent closes an entry or when an answered entry records what happened, and when. */
  outcome?: string | null;
  closedAt?: string | number | null;
  [key: string]: unknown;
};

export type InboxUrgency = "urgent" | "normal" | "low";
export type InboxPriority = "high" | "normal" | "low";
export type ConversationState = "" | "replied" | "no_reply" | "answering" | "not_delivered" | "refused";
export type WaitingState = "info" | "updated" | "replied" | "answering" | "no_reply" | "not_delivered" | "refused" | "waiting";
export type HistoryOutcomeKind =
  | "answered"
  | "approved"
  | "denied"
  | "settled_in_conversation"
  | "dismissed"
  | "expired"
  | "withdrawn"
  | "info"
  | "opened"
  | "test";

/** Lookups that name senders and projects. */
export type InboxRowOptions = {
  namesBySession?: Record<string, string>;
  namesByAgent?: Record<string, string>;
  projectNames?: Record<string, string>;
  forOthers?: boolean;
};

export type InboxSender = { agentId: string; name: string; sessionKey: string; hasChat: boolean };

export type AskSignature = {
  question: string;
  optionsKey: string;
  recommendation: string;
  priorityRank: number;
  deadlineMs: number | null;
};

export type WaitingRow = {
  id: string;
  raw: InboxRequest | null | undefined;
  agent: InboxSender;
  projectId: string;
  project: string;
  tag: string;
  freeTags: string[];
  subject: string;
  tagline: string;
  recipientName: string;
  channels: string[];
  forOthers: boolean;
  state: WaitingState;
  stateLabel: string;
  priority: InboxPriority;
  priorityRank: number;
  urgency: InboxUrgency;
  urgentReason: string;
  unread: boolean;
  isInfo: boolean;
  updatedMark: boolean;
  dueSoon: boolean;
  deadlineMs: number | null;
  createdMs: number | null;
  updatedMs: number | null;
  timeLabel: string;
  timeMs: number | null;
  askSig: AskSignature;
};

export type HistoryRow = {
  id: string;
  raw: InboxRequest | null | undefined;
  agent: InboxSender;
  projectId: string;
  project: string;
  tag: string;
  freeTags: string[];
  subject: string;
  outcomeKind: HistoryOutcomeKind;
  outcomeLabel: string;
  outcomeSummary: string;
  settledMs: number | null;
  timeLabel: string;
};

type Req = InboxRequest | null | undefined;

const MINUTE = 60000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Time after an operator reply turn with no agent reply before state becomes "No reply yet" (10 min). */
export const NO_REPLY_YET_MS = 10 * MINUTE;
/** Threshold for highlighting an upcoming deadline in warning colour (2 hours). */
export const DUE_SOON_MS = 2 * HOUR;
/** Default Dismiss Undo window (10 seconds). */
export const DISMISS_UNDO_MS = 10000;

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const SYSTEM_TAG_PREFIXES = ["source:", "kind:", "recipient:", "channel:", "flow:", "project:", "scope:"];
const PRIORITY_RANK: Record<InboxPriority, number> = { high: 0, normal: 1, low: 2 };
const MACHINE_CANCEL_REASONS: Record<string, true> = {
  cancelled_by_operator: true,
  superseded: true,
  replaced: true,
  test_send: true,
  expired: true,
  timed_out: true,
};

function pad(n: number): string {
  return n < 10 ? "0" + n : String(n);
}

function parseMs(value: unknown): number | null {
  if (typeof value === "number" && isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (isFinite(parsed)) return parsed;
  }
  return null;
}

function clock(ms: number): string {
  const d = new Date(ms);
  return pad(d.getHours()) + ":" + pad(d.getMinutes());
}

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** Compact age as shown in the list's far-right column ("just now", "12m", "2h", "3d"). */
export function compactAge(ms: number | null, now?: number): string {
  if (ms === null || !isFinite(ms)) return "";
  const diff = Math.max(0, (now || Date.now()) - ms);
  if (diff < MINUTE) return "just now";
  if (diff < HOUR) return Math.floor(diff / MINUTE) + "m";
  if (diff < 48 * HOUR) return Math.floor(diff / HOUR) + "h";
  return Math.floor(diff / DAY) + "d";
}

/** Deadline label for waiting rows ("Due 00:30", "Due Thu", "Due 18 Dec", or "Was due ..." once passed). */
export function deadlineLabel(deadlineMs: number | null, now?: number): string {
  if (deadlineMs === null || !isFinite(deadlineMs)) return "";
  const d = new Date(deadlineMs);
  const t = new Date(now || Date.now());
  const diff = deadlineMs - t.getTime();
  const prefix = diff <= 0 ? "Was due " : "Due ";
  if (sameDay(d, t) || (diff > 0 && diff < 18 * HOUR)) {
    return prefix + clock(deadlineMs);
  }
  if (diff > 0 && diff < 6 * DAY) {
    return prefix + DAYS[d.getDay()];
  }
  return prefix + d.getDate() + " " + MONTHS[d.getMonth()];
}

/**
 * A question's words alone, as `ArcLiveQuestion.plain` (`runtime/assets/apps/arc-live/question.js`) gives them on the
 * Live arc page: Arc's own reader (`questionPlain`, shipped to apps as `PlayerOneUI.questionText.plain`), else the
 * text as it is when the reader fails.
 */
function questionWords(text: string): string {
  try {
    const words = questionPlain(text);
    return typeof words === "string" ? words : text;
  } catch {
    return text;
  }
}

/** Strip simple markdown syntax for one-line list subjects and taglines. */
function plainLine(text: unknown): string {
  let raw = typeof text === "string" ? text : "";
  if (!raw) return "";
  raw = questionWords(raw);
  return raw
    .replace(/\r?\n+/g, " ")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Normalise urgency including legacy DB values on mai:
 *   - "critical" -> "urgent"
 *   - "fyi" -> "low" (NEVER maps to Info; Info comes from entry kind only)
 */
export function normalizeUrgency(raw: unknown): InboxUrgency {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (value === "urgent" || value === "critical") return "urgent";
  if (value === "low" || value === "fyi" || value === "quiet") return "low";
  return "normal";
}

/** Extract the raw tags array cleanly. */
function tagsOf(req: Req): string[] {
  return Array.isArray(req && req.tags)
    ? req.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
    : [];
}

function hasTag(tags: string[], exact: string): boolean {
  for (let i = 0; i < tags.length; i += 1) {
    if (tags[i].toLowerCase() === exact) return true;
  }
  return false;
}

/**
 * Whether an entry is addressed to someone other than the operator. The server stamps the primary operator's own
 * contact id on every ordinary entry, so a recipient id or name alone says nothing: only its `recipient:other` tag does.
 */
export function isForOthers(req: Req): boolean {
  return hasTag(tagsOf(req), "recipient:other");
}

function tagValue(tags: string[], prefix: string): string {
  for (let i = 0; i < tags.length; i += 1) {
    if (tags[i].slice(0, prefix.length).toLowerCase() === prefix) {
      return tags[i].slice(prefix.length).trim();
    }
  }
  return "";
}

function isSystemTag(tag: string): boolean {
  const lower = tag.toLowerCase();
  for (let i = 0; i < SYSTEM_TAG_PREFIXES.length; i += 1) {
    if (lower.indexOf(SYSTEM_TAG_PREFIXES[i]) === 0) return true;
  }
  return false;
}

/** Free tags (lowercase slugs without system prefixes), stripped of any leading `#`. */
export function freeTagsOf(req: Req): string[] {
  const tags = tagsOf(req);
  const out: string[] = [];
  const seen: Record<string, boolean> = {};
  for (let i = 0; i < tags.length; i += 1) {
    const t = tags[i].trim();
    if (!t || isSystemTag(t)) continue;
    const slug = t.charAt(0) === "#" ? t.slice(1).trim().toLowerCase() : t.toLowerCase();
    if (!slug || seen[slug]) continue;
    seen[slug] = true;
    out.push(slug);
  }
  return out;
}

/**
 * Information-only classification: strictly from entry kind, NEVER from urgency.
 * A low-urgency question is still a question.
 */
export function isInfoEntry(req: Req): boolean {
  if (!req) return false;
  if (req.inboxKind === "notice") return true;
  if (req.expectReply === false || req.expectsReply === false) return true;
  const tags = tagsOf(req);
  if (hasTag(tags, "kind:info") || hasTag(tags, "kind:notice") || hasTag(tags, "kind:test")) return true;
  return false;
}

/** Normalise priority ("high" | "normal" | "low"), with sensible fallback for pre-s1 rows. */
export function normalizePriority(req: Req, urgency: string, isInfo: boolean): InboxPriority {
  const raw = req && typeof req.priority === "string" ? req.priority.trim().toLowerCase() : "";
  if (raw === "high" || raw === "normal" || raw === "low") return raw;
  if (urgency === "urgent") return "high";
  if (isInfo) return "low";
  return "normal";
}

/** Compute live conversation state for a waiting entry, advancing answering -> no_reply on the 10-min mark. */
export function conversationStateOf(req: Req, now?: number): ConversationState {
  if (!req) return "";
  if (req.conversationState === "not_delivered") return "not_delivered";
  if (req.conversationState === "refused" && !isEntrySettled(req)) return "refused";
  if (req.conversationState === "answering" && parseMs(req.nextAttemptAt) !== null) return "answering";
  const replyTurnMs = parseMs(req.replyTurnAt);
  const agentRepliedMs = parseMs(req.agentRepliedAt);
  if (replyTurnMs !== null) {
    if (agentRepliedMs !== null && agentRepliedMs >= replyTurnMs) return "replied";
    if ((now || Date.now()) - replyTurnMs >= NO_REPLY_YET_MS) return "no_reply";
    return "answering";
  }
  if (req.conversationState === "replied") return "replied";
  if (req.conversationState === "no_reply_yet" || req.conversationState === "no_reply") return "no_reply";
  if (req.conversationState === "answering") return "answering";
  return "";
}

/** Revised in place and not yet read: the server sends `updated: true`; older shapes carry `updatedMark`. */
export function isUpdatedEntry(req: Pick<InboxRequest, "updated" | "updatedMark"> | null | undefined): boolean {
  if (!req) return false;
  return req.updated === true || req.updatedMark === true || req.updatedMark === 1;
}

/**
 * Fixed one-word row state slot for Waiting rows:
 *   "info" | "updated" | "replied" | "answering" | "no_reply" | "waiting"
 */
export function waitingStateOf(req: Req, now?: number): WaitingState {
  const conv = conversationStateOf(req, now);
  if (conv === "not_delivered" || conv === "refused") return conv;
  if (isInfoEntry(req)) return "info";
  if (isUpdatedEntry(req)) return "updated";
  if (conv) return conv;
  return "waiting";
}

export const STATE_LABELS: Readonly<Record<WaitingState, string>> = Object.freeze({
  waiting: "",
  replied: "Replied",
  updated: "Updated",
  answering: "Answering",
  no_reply: "No reply yet",
  not_delivered: "Reply not sent",
  refused: "Couldn't answer",
  info: "Info",
});

function isUnreadState(state: WaitingState): boolean {
  return state === "waiting" || state === "replied" || state === "updated" || state === "not_delivered";
}

/** Unread flag: follows server `req.unread` when present, falling back to state only when absent. */
function isUnreadRow(req: Req, state: WaitingState): boolean {
  if (req && typeof req.unread === "boolean") return req.unread;
  return isUnreadState(state);
}

function titleCaseWord(raw: unknown): string {
  const clean = String(raw || "")
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return "";
  return clean
    .split(" ")
    .map((w) => (w ? w.charAt(0).toUpperCase() + w.slice(1) : ""))
    .join(" ");
}

function looksLikeRawId(text: unknown): boolean {
  if (!text) return true;
  const s = String(text).trim();
  if (!s) return true;
  if (/^agent:[^:]+:/i.test(s)) return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) return true;
  if (/^[0-9a-f]{12,}$/i.test(s)) return true;
  return false;
}

/** The agent a session key belongs to (`agent:<id>:...`), or "" (`ArcLiveDom.agentOfKey`). */
function agentOfKey(sessionKey: unknown): string {
  // The agent id in "agent:<id>:...", as Live arc's dom.agentOfKey reads it.
  return (typeof sessionKey === "string" && /^agent:([^:]+):/.exec(sessionKey)?.[1]) || "";
}

/** Whether an entry came from Arc itself rather than an agent (`source.kind === "system"`, or legacy system/ui without a chat). */
export function isFromArc(req: Req): boolean {
  const src = req?.source;
  if (!src) return false;
  if (src.kind === "system") return true;
  if (src.kind === "agent" && !src.sessionKey?.trim()) {
    const id = src.agentId?.trim();
    return id === "system" || id === "ui";
  }
  return false;
}

/** Resolve a human-readable sender `{ agentId, name, sessionKey, hasChat }`, never a raw id. */
export function senderOf(req: Req, opts?: InboxRowOptions | null): InboxSender {
  const src: InboxRequestSource = (req && req.source) || {};
  const namesBySession = (opts && opts.namesBySession) || {};
  const namesByAgent = (opts && opts.namesByAgent) || {};
  const replyTarget =
    (req && typeof req.replyTo === "string" && req.replyTo.trim()) ||
    (src.kind === "agent" && typeof src.sessionKey === "string" && src.sessionKey.trim()) ||
    "";
  const sessionKey = (typeof src.sessionKey === "string" && src.sessionKey.trim()) || replyTarget;
  let agentId = "";
  if (typeof src.agentId === "string" && src.agentId.trim()) {
    agentId = src.agentId.trim();
  } else if (sessionKey) {
    agentId = agentOfKey(sessionKey);
  }

  let name = "";
  if (typeof src.displayName === "string" && !looksLikeRawId(src.displayName)) name = src.displayName.trim();
  else if (typeof src.agentName === "string" && !looksLikeRawId(src.agentName)) name = src.agentName.trim();
  else if (typeof src.flowName === "string" && !looksLikeRawId(src.flowName)) name = src.flowName.trim();
  else if (typeof src.jobName === "string" && !looksLikeRawId(src.jobName)) name = src.jobName.trim();
  else if (typeof src.label === "string" && !looksLikeRawId(src.label)) name = src.label.trim();
  else if (sessionKey && namesBySession[sessionKey]) name = namesBySession[sessionKey];
  else if (agentId && namesByAgent[agentId]) name = namesByAgent[agentId];
  else if (src.kind === "flow") name = "Flow";
  else if (src.kind === "job") name = "Job";
  else if (src.kind === "cron") name = "Scheduled";
  else if (src.kind === "webhook") name = "Webhook";
  else if (src.kind === "harness") name = "Harness";
  else if (src.kind === "contact") name = "Contact";
  else if (src.kind === "system" || agentId === "system" || agentId === "ui") name = "Arc";
  else if (agentId && !looksLikeRawId(agentId)) name = titleCaseWord(agentId);
  else name = "Agent";

  const hasChat = Boolean(replyTarget);
  return {
    agentId: agentId === "system" || agentId === "ui" ? "" : agentId,
    name: name,
    sessionKey: replyTarget,
    hasChat: hasChat,
  };
}

/** Resolve a human-readable project name for All-projects row chips. */
function projectNameOf(req: Req, opts?: InboxRowOptions | null): string {
  const projectNames = (opts && opts.projectNames) || {};
  if (req && typeof req.projectName === "string" && req.projectName.trim() && !looksLikeRawId(req.projectName)) {
    return req.projectName.trim();
  }
  const pid = (req && typeof req.projectId === "string" && req.projectId.trim()) || tagValue(tagsOf(req), "project:");
  if (pid && projectNames[pid]) return projectNames[pid];
  if (pid && !looksLikeRawId(pid)) return titleCaseWord(pid);
  return "";
}

/** Build the one-line tagline, falling back to the first clean line of context without duplicating subject. */
function taglineOf(req: Req, subject: string, fallbackText?: string): string {
  const explicit = req && typeof req.tagline === "string" ? plainLine(req.tagline) : "";
  if (explicit) return explicit;
  const ctx = (req && typeof req.context === "string" && req.context) || fallbackText || "";
  if (!ctx) return "";
  const lines = ctx.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const cleaned = plainLine(lines[i].replace(/^\s*[-*•]\s+/, ""));
    if (!cleaned) continue;
    if (cleaned.toLowerCase() === subject.toLowerCase()) continue;
    return cleaned;
  }
  return "";
}

/** Primary display tag beside the sender name in single-project view ("#ui", "#approval", or ""). */
function displayTagOf(req: Req, freeTags: string[]): string {
  if (freeTags.length > 0) return "#" + freeTags[0];
  if (req && req.inboxKind === "approval") return "#approval";
  if (req && req.source && req.source.kind === "flow") return "#flow";
  return "";
}

function optionLabel(o: unknown): string {
  if (typeof o === "string") return o.trim();
  const label = o && (o as { label?: unknown }).label;
  return typeof label === "string" ? label.trim() : "";
}

/** Ask fingerprint used to detect when an entry's ask changed (settled default: bump on next open). */
export function askSignatureOf(req: Req): AskSignature {
  const urgency = normalizeUrgency(req && req.urgency);
  const info = isInfoEntry(req);
  const priority = normalizePriority(req, urgency, info);
  const opts = Array.isArray(req && req.options) ? req.options.map(optionLabel).filter(Boolean) : [];
  return {
    question: plainLine(req && req.question),
    optionsKey: opts.join("\u001f"),
    recommendation: req && typeof req.recommendation === "string" ? req.recommendation.trim() : "",
    priorityRank: PRIORITY_RANK[priority],
    deadlineMs: parseMs(req && req.deadline),
  };
}

/**
 * Whether the entry's ask changed between two snapshots:
 * its question line, its buttons/recommendation, or its priority or deadline moving closer.
 * Rewording only the body/context/tagline returns false.
 */
export function askChanged(prev: AskSignature | null | undefined, next: AskSignature | null | undefined): boolean {
  if (!prev || !next) return false;
  if (next.question !== prev.question) return true;
  if (next.optionsKey !== prev.optionsKey) return true;
  if (next.recommendation !== prev.recommendation) return true;
  if (next.priorityRank < prev.priorityRank) return true;
  if (next.deadlineMs !== null && (prev.deadlineMs === null || next.deadlineMs < prev.deadlineMs)) return true;
  return false;
}

const CHANNEL_LABELS: Record<string, string> = {
  webchat: "Web",
  telegram: "Telegram",
  whatsapp: "WhatsApp",
  email: "Email",
  slack: "Slack",
  discord: "Discord",
  signal: "Signal",
  imessage: "iMessage",
  imsg: "iMessage",
  googlechat: "Google Chat",
  "google-chat": "Google Chat",
  gchat: "Google Chat",
  irc: "IRC",
  "internet-relay-chat": "IRC",
  line: "LINE",
  msteams: "Microsoft Teams",
  matrix: "Matrix",
  bluebubbles: "BlueBubbles",
  zalo: "Zalo",
  zalouser: "Zalo",
  sms: "SMS",
};

function formatChannelLabel(raw: string): string {
  const trimmed = raw.trim();
  const key = trimmed.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(CHANNEL_LABELS, key)) return CHANNEL_LABELS[key];
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

/** Settled (in History): any status but pending, or an answer or dismissal already stamped. Live arc's own rule. */
export function isEntrySettled(request: InboxRequest | null | undefined): boolean {
  if (!request) return false;
  const status = typeof request.status === "string" ? request.status.toLowerCase() : "";
  if (status && status !== "pending") return true;
  return Boolean(request.answeredAt || request.dismissedAt);
}

/** A waiting entry's deadline for display: future deadlines as on the row, plus passed deadlines while still open. */
export function waitingDeadlineMs(
  row: Pick<WaitingRow, "isInfo" | "deadlineMs" | "askSig" | "raw"> | null | undefined,
  now?: number,
): number | null {
  if (!row || row.isInfo) return null;
  const settled = isEntrySettled(row.raw);
  if (row.deadlineMs !== null) {
    if (settled && now !== undefined && row.deadlineMs <= now) return null;
    return row.deadlineMs;
  }
  if (settled) return null;
  return row.askSig?.deadlineMs ?? null;
}

/** Normalise one Waiting entry into a view row. */
export function waitingRowOf(req: Req, now?: number, opts?: InboxRowOptions | null): WaitingRow {
  const at = now || Date.now();
  const urgency = normalizeUrgency(req && req.urgency);
  const info = isInfoEntry(req);
  const priority = normalizePriority(req, urgency, info);
  const state = waitingStateOf(req, at);
  const sender = senderOf(req, opts);
  const freeTags = freeTagsOf(req);
  const split = noticeSplitOf(req, info, vaultRequestIdOf(req) !== null);
  const subject = (split ? split.title : plainLine(req && req.question)) || "Untitled entry";
  const tagline = taglineOf(req, subject, split?.body);
  const createdMs = parseMs(req && req.createdAt);
  const updatedMs = parseMs(req && req.updatedAt) || createdMs;
  const deadlineMs = parseMs(req && req.deadline);
  const hasFutureDeadline = !info && deadlineMs !== null && deadlineMs > at;
  const dueSoon = hasFutureDeadline && deadlineMs - at <= DUE_SOON_MS;
  const timeLabel = hasFutureDeadline ? deadlineLabel(deadlineMs, at) : compactAge(updatedMs || createdMs, at);
  const timeMs = hasFutureDeadline ? deadlineMs : updatedMs || createdMs;
  const recipientName =
    (req && typeof req.recipientDisplayName === "string" && req.recipientDisplayName.trim()) ||
    (req && typeof req.recipientContactId === "string" && req.recipientContactId.trim()) ||
    "";
  const channels = Array.isArray(req && req.channels)
    ? req.channels.filter((c): c is string => typeof c === "string" && c.trim().length > 0).map(formatChannelLabel)
    : [];
  const forOthers = Boolean((opts && opts.forOthers) || isForOthers(req));

  return {
    id: String((req && req.id) || ""),
    raw: req,
    agent: sender,
    projectId: (req && req.projectId) || tagValue(tagsOf(req), "project:") || "",
    project: projectNameOf(req, opts),
    tag: displayTagOf(req, freeTags),
    freeTags: freeTags,
    subject: subject,
    tagline: tagline,
    recipientName: recipientName,
    channels: channels,
    forOthers: forOthers,
    state: state,
    stateLabel: STATE_LABELS[state] || "",
    priority: priority,
    priorityRank: PRIORITY_RANK[priority],
    urgency: urgency,
    urgentReason: urgency === "urgent" && req && typeof req.reason === "string" ? req.reason.trim() : "",
    unread: isUnreadRow(req, state),
    isInfo: info,
    updatedMark: isUpdatedEntry(req),
    dueSoon: dueSoon,
    deadlineMs: hasFutureDeadline ? deadlineMs : null,
    createdMs: createdMs,
    updatedMs: updatedMs,
    timeLabel: timeLabel,
    timeMs: timeMs,
    askSig: askSignatureOf(req),
  };
}

/** What the Waiting sort reads of a row. */
export type SortableRow = Pick<WaitingRow, "id" | "state" | "priorityRank" | "deadlineMs" | "updatedMs" | "createdMs">;

function bucketOf(row: SortableRow): number {
  if (row.state === "info") return 2;
  if (row.state === "answering") return 1;
  return 0;
}

/**
 * Canonical Waiting list sort:
 *   1. Entries bumped by an ask change (only once applied on next list open), newest bump first.
 *   2. Waiting/Replied/Updated/No-reply first, then Answering, then Info.
 *   3. Priority: high -> normal -> low.
 *   4. Earliest deadline first (entries with a deadline ahead of those without).
 *   5. Newest updatedAt/createdAt first, then id.
 */
export function sortWaiting<T extends SortableRow>(rows: T[], bumpedAtById?: Record<string, number> | null): T[] {
  const bumps = bumpedAtById || {};
  return rows.slice().sort((a, b) => {
    const aBump = bumps[a.id] || 0;
    const bBump = bumps[b.id] || 0;
    if (aBump !== bBump) return bBump - aBump;
    const ba = bucketOf(a);
    const bb = bucketOf(b);
    if (ba !== bb) return ba - bb;
    if (a.priorityRank !== b.priorityRank) return a.priorityRank - b.priorityRank;
    const aHasD = a.deadlineMs !== null;
    const bHasD = b.deadlineMs !== null;
    if (aHasD !== bHasD) return aHasD ? -1 : 1;
    if (a.deadlineMs !== null && b.deadlineMs !== null && a.deadlineMs !== b.deadlineMs) return a.deadlineMs - b.deadlineMs;
    const aTs = a.updatedMs || a.createdMs || 0;
    const bTs = b.updatedMs || b.createdMs || 0;
    if (aTs !== bTs) return bTs - aTs;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/** What the order tracker reads of a row. */
export type TrackedRow = SortableRow & Pick<WaitingRow, "askSig">;

export type OrderTracker = {
  reopen: <T extends TrackedRow>(rows: T[], now?: number) => T[];
  orderWhileOpen: <T extends TrackedRow>(rows: T[], now?: number) => T[];
  forget: (id: string) => void;
  reset: () => void;
  hasPendingBumps: () => boolean;
};

/**
 * Tracks entry ask signatures and visual order so nothing jumps under the pointer while the list stays open:
 * - While the list is open, an entry whose ask changed or state changed updates in place.
 * - On the next list opening (`reopen()`), pending ask-change bumps apply and rows re-sort cleanly.
 */
export function createOrderTracker(): OrderTracker {
  let signatures: Record<string, AskSignature> = {};
  let pendingBumps: Record<string, number> = {};
  let activeBumps: Record<string, number> = {};
  let pinnedOrder: string[] | null = null;

  function record(rows: TrackedRow[], now?: number): void {
    const at = now || Date.now();
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      const prev = signatures[row.id];
      if (prev && askChanged(prev, row.askSig)) {
        pendingBumps[row.id] = at;
      }
      signatures[row.id] = row.askSig;
    }
  }

  /** Apply canonical order + any ask-change bumps (called on first load, tab open, return from entry, project switch). */
  function reopen<T extends TrackedRow>(rows: T[], now?: number): T[] {
    record(rows, now);
    const keys = Object.keys(pendingBumps);
    for (let i = 0; i < keys.length; i += 1) {
      activeBumps[keys[i]] = pendingBumps[keys[i]];
    }
    pendingBumps = {};
    const sorted = sortWaiting(rows, activeBumps);
    pinnedOrder = sorted.map((r) => r.id);
    return sorted;
  }

  /**
   * Order rows while the list is already open: existing rows keep their current slots so nothing moves under
   * the pointer; brand-new rows appear at the bottom of their natural bucket (or at the end), and ask-change
   * bumps wait for the next `reopen()`.
   */
  function orderWhileOpen<T extends TrackedRow>(rows: T[], now?: number): T[] {
    record(rows, now);
    if (!pinnedOrder) return reopen(rows, now);
    const pos: Record<string, number> = {};
    for (let i = 0; i < pinnedOrder.length; i += 1) pos[pinnedOrder[i]] = i;
    const existing: T[] = [];
    const newcomers: T[] = [];
    for (let j = 0; j < rows.length; j += 1) {
      if (pos[rows[j].id] !== undefined) existing.push(rows[j]);
      else newcomers.push(rows[j]);
    }
    existing.sort((a, b) => pos[a.id] - pos[b.id]);
    const sortedNew = sortWaiting(newcomers, activeBumps);
    const merged = existing.concat(sortedNew);
    pinnedOrder = merged.map((r) => r.id);
    return merged;
  }

  /** Drop a dismissed/removed entry from pinned order and bumps. */
  function forget(id: string): void {
    delete pendingBumps[id];
    delete activeBumps[id];
    if (pinnedOrder) {
      pinnedOrder = pinnedOrder.filter((x) => x !== id);
    }
  }

  function reset(): void {
    signatures = {};
    pendingBumps = {};
    activeBumps = {};
    pinnedOrder = null;
  }

  function hasPendingBumps(): boolean {
    return Object.keys(pendingBumps).length > 0;
  }

  return {
    reopen: reopen,
    orderWhileOpen: orderWhileOpen,
    forget: forget,
    reset: reset,
    hasPendingBumps: hasPendingBumps,
  };
}

/** Human-readable channel name for History's answered-from line. */
export function viaLabel(via: unknown, from?: { displayName?: unknown } | null): string {
  const v = typeof via === "string" ? via.trim().toLowerCase() : "";
  if (!v || v === "in-app") return "";
  if (v === "telegram") return "Telegram";
  if (v === "whatsapp") return "WhatsApp";
  if (v === "email") return "Email";
  if (v === "mcp") return "MCP";
  if (v === "arc-app") {
    const appName = from && typeof from.displayName === "string" ? from.displayName.trim() : "";
    return appName || "Live arc";
  }
  return titleCaseWord(v);
}

/**
 * The runtime's cancel reasons that are not a withdrawal: an entry stored `cancelled` with one of these was never
 * taken back by its agent. A copy of `INTERNAL_NON_WITHDRAWAL_CANCEL_REASONS` in the runtime's operator registry,
 * kept equal by a drift test (the UI never imports the runtime's sources).
 */
export const NON_WITHDRAWAL_CANCEL_REASONS: readonly string[] = Object.freeze([
  "notify_only",
  "info_only",
  "notice_read",
  "test_send",
  "runtime_tool_probe",
  "action_opened",
]);

/** A reason that is a code (`info_only`, `no-reply`, `x.y`), not words an agent wrote: never shown as it is. */
function isReasonCode(reason: string): boolean {
  const r = reason.toLowerCase();
  return Boolean(MACHINE_CANCEL_REASONS[r]) || NON_WITHDRAWAL_CANCEL_REASONS.includes(r) || /^[a-z0-9]+(?:[_.:-][a-z0-9]+)+$/.test(r);
}

function historyOutcomeKindOf(req: Req): HistoryOutcomeKind {
  const status = req && typeof req.status === "string" ? req.status.trim().toLowerCase() : "";
  if (status === "answered") {
    const outcomeText = req && typeof req.outcome === "string" ? plainLine(req.outcome) : "";
    return outcomeText ? "settled_in_conversation" : "answered";
  }
  if (status === "closed") return "settled_in_conversation";
  if (status === "dismissed") return "dismissed";
  if (status === "timed_out") return "expired";
  const reason = req && typeof req.cancelReason === "string" ? req.cancelReason.trim().toLowerCase() : "";
  if (vaultRequestIdOf(req)) {
    if (reason === "access_request_approve" || reason === "capability_request_approve") return "approved";
    if (reason === "access_request_deny" || reason === "capability_request_deny") return "denied";
    if (reason === "access_request_expired" || reason === "capability_request_expired") return "expired";
    if (
      reason === "access_request_cancelled" ||
      reason === "capability_request_cancelled" ||
      reason === "access_request_item_deleted" ||
      reason === "access_request_gone" ||
      reason === "capability_request_gone"
    ) {
      return "withdrawn";
    }
  } else if (reason === "expired") {
    return "expired";
  } else if (WITHDRAWN_BY_CHAT_PREFIX.test(reason)) {
    return "withdrawn";
  }
  if (reason === "action_opened") return "opened";
  if (reason === "test_send" || reason === "runtime_tool_probe") return "test";
  if (reason === "info_only" || reason === "notify_only" || isInfoEntry(req)) return "info";
  return "withdrawn";
}

export const HISTORY_OUTCOME_LABELS: Readonly<Record<HistoryOutcomeKind, string>> = Object.freeze({
  answered: "Answered",
  approved: "Approved",
  denied: "Denied",
  settled_in_conversation: "Settled",
  dismissed: "Dismissed",
  withdrawn: "Withdrawn",
  expired: "Expired",
  info: "Information",
  opened: "Opened",
  test: "Test",
});

/** Runtime's own wrapper on chat-initiated withdrawals (`own-questions.ts` `REASON_TEXT`). */
const WITHDRAWN_BY_CHAT_PREFIX = /^withdrawn by the asking chat(?::\s*|\s*$)/i;

function historyOutcomeSummary(req: Req, kind: HistoryOutcomeKind, agentName: string, settledMs: number | null): string {
  const atClock = settledMs !== null ? clock(settledMs) : "";
  const answerText = req && typeof req.answer === "string" ? plainLine(req.answer) : "";
  let reasonText = req && typeof req.cancelReason === "string" ? plainLine(req.cancelReason) : "";
  if (kind === "withdrawn" && reasonText) {
    reasonText = reasonText.replace(WITHDRAWN_BY_CHAT_PREFIX, "").trim();
  }
  if (reasonText && isReasonCode(reasonText)) reasonText = "";

  if (kind === "info") return "Nothing to answer";
  if (kind === "test") return "A test entry · nothing to answer";
  if (kind === "opened") return atClock ? "Opened by you at " + atClock : "Opened by you";
  if (kind === "approved" || kind === "denied") return atClock ? "you, " + atClock : "you";

  if (kind === "answered") {
    const via = viaLabel(req && req.answeredVia, req && req.answeredFrom);
    const personName =
      req && req.answeredFrom && req.answeredFrom.person && typeof req.answeredFrom.person.name === "string"
        ? req.answeredFrom.person.name.replace(/\s+/g, " ").trim()
        : "";
    const who = personName || "you";
    const by = atClock
      ? who + ", " + atClock + (via ? ", from " + via : "")
      : via
        ? personName
          ? personName + ", from " + via
          : "from " + via
        : who;
    return (answerText || "Answered") + " · " + by;
  }
  if (kind === "settled_in_conversation") {
    // Used when an agent closes an entry (`questions` close) or when an answered entry records an outcome sentence
    // (such as a system action), so the line names the sender rather than "you".
    const outcomeText = req && typeof req.outcome === "string" ? plainLine(req.outcome) : "";
    const lead = outcomeText || answerText || "Settled in conversation";
    return lead + " · " + agentName + (atClock ? ", " + atClock : "");
  }
  if (kind === "dismissed") {
    const base = isFromArc(req) ? "Dismissed" : "Dismissed · " + agentName + " was told";
    return reasonText ? base + " · " + reasonText : base;
  }
  if (kind === "expired" && vaultRequestIdOf(req)) return "Nobody decided it in time";
  if (kind === "expired") {
    const base = atClock ? "Expired unanswered at " + atClock : "Expired unanswered";
    return isFromArc(req) ? base : base + " · " + agentName + " was told";
  }
  if (kind === "withdrawn" && vaultRequestIdOf(req)) {
    const rawReason = req && typeof req.cancelReason === "string" ? req.cancelReason.trim().toLowerCase() : "";
    if (rawReason === "access_request_item_deleted") return "Vault item deleted";
    if (rawReason === "access_request_gone" || rawReason === "capability_request_gone") {
      return "No longer in the Vault";
    }
  }
  return reasonText ? "Withdrawn by " + agentName + " · " + reasonText : "Withdrawn by " + agentName;
}

/** Normalise one History entry into a view row. */
export function historyRowOf(req: Req, now?: number, opts?: InboxRowOptions | null): HistoryRow {
  const at = now || Date.now();
  const sender = senderOf(req, opts);
  const freeTags = freeTagsOf(req);
  const split = noticeSplitOf(req, isInfoEntry(req), vaultRequestIdOf(req) !== null);
  const subject = (split ? split.title : plainLine(req && req.question)) || "Untitled entry";
  const outcomeKind = historyOutcomeKindOf(req);
  const settledMs =
    parseMs(req && req.answeredAt) ||
    parseMs(req && req.dismissedAt) ||
    parseMs(req && req.cancelledAt) ||
    parseMs(req && req.closedAt) ||
    parseMs(req && req.updatedAt) ||
    parseMs(req && req.createdAt);

  return {
    id: String((req && req.id) || ""),
    raw: req,
    agent: sender,
    projectId: (req && req.projectId) || tagValue(tagsOf(req), "project:") || "",
    project: projectNameOf(req, opts),
    tag: displayTagOf(req, freeTags),
    freeTags: freeTags,
    subject: subject,
    outcomeKind: outcomeKind,
    outcomeLabel: HISTORY_OUTCOME_LABELS[outcomeKind] || "Withdrawn",
    outcomeSummary: historyOutcomeSummary(req, outcomeKind, sender.name, settledMs),
    settledMs: settledMs,
    timeLabel: compactAge(settledMs, at),
  };
}

/** What tag filtering reads of a row. */
export type TaggedRow = { freeTags?: string[] | null; tag?: string | null };

/** Distinct tag filter pills (`["All", "#ui", ...]`) from the current rows' free tags, capped at 12. */
export function tagFiltersOf(rows: TaggedRow[]): string[] {
  const pills = ["All"];
  const seen: Record<string, boolean> = {};
  for (let i = 0; i < rows.length; i += 1) {
    const list = rows[i].freeTags || [];
    for (let j = 0; j < list.length; j += 1) {
      const tag = "#" + list[j];
      if (!seen[tag]) {
        seen[tag] = true;
        pills.push(tag);
        if (pills.length >= 13) return pills;
      }
    }
    if (list.length === 0 && rows[i].tag && !seen[rows[i].tag]) {
      seen[rows[i].tag] = true;
      pills.push(rows[i].tag);
      if (pills.length >= 13) return pills;
    }
  }
  return pills;
}

/** Filter normalised rows by selected tag pill ("All" or "#slug"). */
export function filterByTag<T extends TaggedRow>(rows: T[], selectedTag?: string | null): T[] {
  if (!selectedTag || selectedTag === "All") return rows;
  const slug = selectedTag.charAt(0) === "#" ? selectedTag.slice(1).toLowerCase() : selectedTag.toLowerCase();
  return rows.filter((row) => {
    if (row.freeTags && row.freeTags.indexOf(slug) >= 0) return true;
    return row.tag && row.tag.toLowerCase() === "#" + slug;
  });
}

/** Actionable count for the Waiting switch (excludes info-only rows). */
export function waitingActionCount(rows: Array<{ isInfo?: boolean; state?: string }>): number {
  let n = 0;
  for (let i = 0; i < rows.length; i += 1) {
    if (!rows[i].isInfo && rows[i].state !== "info") n += 1;
  }
  return n;
}

/** Unread count for the Inbox tab badge. */
export function unreadCount(rows: Array<{ unread?: boolean } | null | undefined>): number {
  let n = 0;
  for (let i = 0; i < rows.length; i += 1) {
    if (rows[i] && rows[i].unread) n += 1;
  }
  return n;
}

/** A Live arc tree's chat, as `namesFromTree` reads it. */
export type InboxTreeSession = { key?: string | null; agentId?: string | null; title?: string | null; label?: string | null; [key: string]: unknown };
export type InboxTree = { sessions?: Array<InboxTreeSession | null | undefined> | null; [key: string]: unknown };

/**
 * Live arc's tree naming (`ArcLiveModel.divisionNamesOf` / `nameOf` in `runtime/assets/apps/arc-live/model.js`), handed
 * in rather than ported: without them a chat is named by its title, else its label.
 */
export type NamesFromTreeDeps = {
  divisionNamesOf?: (tree: InboxTree) => unknown;
  nameOf?: (session: InboxTreeSession, entry: null, divisionNames: unknown) => string;
};

/** Build a lookup map of sessionKey -> human name and agentId -> human name from an arc tree. */
export function namesFromTree(
  tree: InboxTree | null | undefined,
  deps?: NamesFromTreeDeps | null,
): { namesBySession: Record<string, string>; namesByAgent: Record<string, string> } {
  const bySession: Record<string, string> = {};
  const byAgent: Record<string, string> = {};
  if (!tree || !Array.isArray(tree.sessions)) return { namesBySession: bySession, namesByAgent: byAgent };
  const divNames = deps && typeof deps.divisionNamesOf === "function" ? deps.divisionNamesOf(tree) : {};
  for (let i = 0; i < tree.sessions.length; i += 1) {
    const s = tree.sessions[i];
    if (!s || !s.key) continue;
    const label = deps && typeof deps.nameOf === "function" ? deps.nameOf(s, null, divNames) : s.title || s.label || "";
    if (label && !looksLikeRawId(label)) {
      bySession[s.key] = label;
      const aid = s.agentId || agentOfKey(s.key);
      if (aid && !byAgent[aid]) byAgent[aid] = label;
    }
  }
  return { namesBySession: bySession, namesByAgent: byAgent };
}
