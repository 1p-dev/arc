/**
 * What a person should read in a one- or two-line preview of a chat's latest
 * line: the Active Agents cards, chat lists, anything that quotes a transcript
 * row out of context.
 *
 * Transcripts carry rows the runtime wrote for the model, not for a person, and
 * a preview that quotes them raw shows `[[oc:task-event]] {"type":...}` under a
 * "You" label. The thread itself swaps each of those rows for a card
 * (`components/assistant-ui/thread/UserMessage.tsx`); this is the same reading
 * for a line of text: a control event becomes a short summary built from its
 * payload (never its ids) or nothing at all, the runtime's riders and
 * envelopes are cut away, and what is left is the person's or the agent's own
 * words. `source` says who the line really comes from, so a caller labels a
 * job's event "Job" instead of the row's `user` role.
 *
 * Every convention read here is runtime-authored text with a fixed shape, never
 * the words of the person or the model:
 *
 *   - `[[oc:<kind>]] {json}` control events (`coordinator-wake.ts`,
 *     `task-spawn-worker.ts`, `lifecycle/cancel.ts`, `silent-exit-reminder.ts`,
 *     `jobs/workers.ts`, the UI's own `jobsApi.ts` restart nudge, tools-loaded,
 *     hidden kickoffs, voice warm-up, a2a copy lines);
 *   - `[[e:<kind> ...]]` external events (inbound flow messages, web page
 *     replies, job-needs-input, voice interrupts, page events, `[[e:say]]`);
 *   - the `[Team Chat Message]:` transport wrapper and the CLI team-chat block;
 *   - `[Subagent Context]` / `[Subagent Task]:` kickoffs and the
 *     `Runtime context (internal):` completion block;
 *   - `[system]` / `[System message]` system entries, the `System: [...]` event
 *     block a person's row once carried, cron and reminder prompts, sentry polls
 *     and acknowledgements;
 *   - HTML-comment riders (`<!-- ui_response:... -->`, `<!-- site-context -->`,
 *     `<!-- clientId -->`), reasoning tags, NO_REPLY and artifact blocks;
 *   - a card's answer (`title: action`, `key: value` lines and the
 *     `ui_response` marker, `runtime/src/ui-cards/compose.ts`), which reads
 *     as the chat's receipt does (`ui-cards/chat/answerSummary.ts`), never as
 *     its `answers/...` lines (operator ruling, 2026-10-20). Only for a line
 *     the caller says is the runtime's own preview of a transcript row
 *     (`{ cardAnswers: true }`): the runtime's preview readers neutralise every
 *     marker except on the row it stamped as a card's answer
 *     (`previewTextWithoutForgedMarkers`), so the marker there is its word and
 *     not a stranger's. Any other text, an agent's live reply included, keeps
 *     a marker as the words it is.
 *
 * Pure and total: any string in, a preview out, never a throw. The runtime's
 * `sessions.preview` cuts each row at a character budget, so a payload often
 * arrives as truncated JSON; fields are read leniently from what is there.
 */
import {
  INTERNAL_EVENT_MARKER,
  parseSubagentContext,
  stripSayTags,
  SUBAGENT_CONTEXT_MARKER,
} from "@/components/assistant-ui/thread/parsing";
import { describeUiResponse } from "@/components/ui-cards/chat/answerSummary";
import { readUiResponsePreview } from "@/components/ui-cards/chat/uiResponseEntry";
import { internalContextMarkerIndex } from "@/lib/internal-context-marker";
import { unwrapInternalTaskCompletionEnvelope } from "@/lib/internal-task-completion";
import { parseAssistantTaggedText, sanitizeAssistantText } from "@/lib/sanitize-text";

/**
 * Who a preview line really comes from.
 * - `author`: the row's own role is right (the person, or the agent replying).
 * - `job`: the job runtime (task events, cancellations, follow-ups, restarts).
 * - `coordinator`: a coordinator assigning a worker its task.
 * - `teammate`: another agent's team-chat message.
 * - `task`: a subagent's brief, or a child task's completion.
 * - `inbound`: a message a flow caught, or a reply a web page sent.
 * - `schedule`: a scheduled run or reminder firing.
 */
export type ChatPreviewSource = "author" | "job" | "coordinator" | "teammate" | "task" | "inbound" | "schedule";

export interface ChatPreview {
  /** The words to show, line breaks kept; empty when nothing human is left. */
  text: string;
  source: ChatPreviewSource;
}

/** A short label for a non-author source, for the line above a preview. */
export const CHAT_PREVIEW_SOURCE_LABEL: Record<Exclude<ChatPreviewSource, "author">, string> = {
  job: "Job",
  coordinator: "Coordinator",
  teammate: "Teammate",
  task: "Task",
  inbound: "Inbound message",
  schedule: "Scheduled",
};

const NOTHING: ChatPreview = { text: "", source: "author" };

// The session-delivery layer's local stamp, `[Sat 2026-05-23 09:56 GMT+2] `.
const LEADING_STAMP_RE = /^\s*\[[A-Za-z]{3} \d{4}-\d{2}-\d{2} \d{2}:\d{2}[^\]\n]*\][ \t]*/;
// Runtime lateness banners (`queued-message-lateness.ts`, `timer-callback-lateness.ts`), matched by exact shape at the
// start of the row; a standalone pasted banner with no message after it stays untouched, while a truncated mid-banner
// head (no closing `]`) reads as nothing.
const ISO_UTC_SOURCE = "\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z";
const AGE_LABEL_SOURCE = "\\d+ (?:s|min)|\\d+ h(?: \\d+ min)?";
const DELAYED_QUEUED_BANNER_RE = new RegExp(
  `^\\[Delayed queued message: sent ${ISO_UTC_SOURCE} \\((?:${AGE_LABEL_SOURCE}) ago\\); ` +
    `(?:crossed|no) gateway restart(?:; superseded by ${ISO_UTC_SOURCE} message)?\\. ` +
    `Verify it is still current before acting\\.\\](?:\\r?\\n)+`,
);
const CUT_DELAYED_QUEUED_BANNER_RE = new RegExp(`^\\[Delayed queued message: sent ${ISO_UTC_SOURCE}[^\\]\\n]*$`);
const EARLIER_WAITING_START = "[Earlier message waiting: ";
const EARLIER_WAITING_BANNER_RE = new RegExp(
  `^\\[Earlier message waiting: (?:1 earlier message from this sender \\(sent ${ISO_UTC_SOURCE}\\) was still waiting when this one was passed on\\. If you haven't had it yet, it comes separately` +
    `|\\d+ earlier messages from this sender \\(the oldest sent ${ISO_UTC_SOURCE}\\) were still waiting when this one was passed on\\. Any you haven't had yet come separately)\\.\\](?:\\r?\\n)+`,
);
const CUT_EARLIER_WAITING_BANNER_RE = /^\[Earlier message waiting: [^\]\n]*$/;
const LATE_TIMER_BANNER_RE = new RegExp(
  `^\\[Late timer callback: due at ${ISO_UTC_SOURCE}, delivered \\d+ min late\\.` +
    `(?: The scheduler fired it \\d+ min late, at ${ISO_UTC_SOURCE}, and it then waited \\d+ min for this chat\\.` +
    `| It fired on time and waited \\d+ min for this chat's turn to end\\.)?` +
    `(?: The load governor had deferred it \\([^)\\r\\n]+\\)\\.)?\\](?:\\r?\\n)+`,
);
const CUT_LATE_TIMER_BANNER_RE = new RegExp(`^\\[Late timer callback: due at ${ISO_UTC_SOURCE}[^\\]\\n]*$`);
// Any one bracketed stamp directly in front of a marker (the card parsers allow the same).
const STAMP_BEFORE_MARKER_RE = /^\s*\[[^\]\n]*\][ \t]+(?=\[\[(?:oc|e):)/;
const TEAM_CHAT_PREFIX_RE = /^\s*\[Team Chat Message\]\s*:\s*/i;
// CLI transcripts keep the model-facing team-chat block (`message-converter.ts`).
const TEAM_CHAT_MODEL_BLOCK_RE = /^\s*\[Team chat\b[^\]\n]*\]\n\[thread=[^\]\n]*\]\s*/;
// The queued-event block once prefixed to a person's row: `System: ...` lines, a blank line, the words.
const SYSTEM_EVENTS_BLOCK_RE = /^(?:System: [^\n]*\n)*System: [^\n]*\n\n(?=\S)/;
const SYSTEM_EVENT_LINE_RE = /^\s*System:\s*\[/;
const SYSTEM_ENTRY_RE = /^\s*\[(?:system|System message)\]/i;
const SAY_ROW_RE = /^(?:\[\[e:say\]\]|\[e:say\])/;
const MARKER_HEAD_RE = /^\[\[(oc|e):([a-z0-9-]+)/i;
const SCHEDULED_REMINDER_RE = /A scheduled reminder has been triggered/;
const REMINDER_CONTENT_RE = /The reminder content is:\s*\n*([\s\S]*?)(?:\n\n(?:Handle this reminder|Please relay this reminder)|$)/;
const SENTRY_POLL_RE = /Read (?:SENTRY|HEARTBEAT)\.md if it exists/;
const SENTRY_ACK_RE = /^\s*(?:SENTRY_OK|HEARTBEAT_OK)\s*$/;
const ASYNC_COMMAND_RE = /^\s*(?:System:\s*\[[^\]\n]*\]\s*)?An async command you ran earlier has completed/;
const CRON_TRIGGER_RE = /^\[cron:[a-f0-9-]+\s+([^\]\n]*)\]/;
const JOB_COMPLETION_RE = /^\[job-completion\]/;
const JOB_COMPLETION_TITLE_RE = /\*\*Job complete:\s*(.*?)\*\*/;
// Collected announce batch (`subagent-announce-queue.ts` + `queue-helpers.ts`): exact title line followed by
// `---` or `[Queue overflow]`, including previews cut at 75 chars by `toWireSessionRow` before any event body.
const QUEUED_ANNOUNCE_BATCH_RE =
  /^\[Queued announce messages while agent was busy\][ \t]*\n+(?:---[ \t]*(?:\n|$)|\[Queue overflow\])/;
// Complete `[Response interrupted ...]` notices, or one cut off at a preview truncation tail (`...` / `…`) before its closing `]`.
// Stopping at `[` as well as `]` and `\n` keeps each scan inside one marker: linear.
const ABORT_NOTICES_RE = /\[Response interrupted[^[\]\n]*(?:\]|(?:\.\.\.|…)$)/g;
const BRIEF_DELIMITER = "--- BRIEF FOLLOWS ---";

/** Control events with nothing for a person to read. */
const SILENT_MARKERS = new Set([
  "oc:tools-loaded",
  "oc:hidden-kickoff",
  "oc:voice-warmup",
  "oc:a2a-copy",
  "e:page-event",
]);

/*
 * Linear time throughout: the Active Agents page feeds a streaming reply of any
 * length through here on every frame, so no pattern may retry from every start
 * position across a long run of one character class (a hex dump, a base64 blob,
 * a run of spaces). Such a pattern measured 20s on 100k characters.
 */

/** The text without its hidden `<!-- ... -->` comments; one with no close (cut off) runs to the end. */
function stripComments(text: string): string {
  let out = "";
  let from = 0;
  for (;;) {
    const open = text.indexOf("<!--", from);
    if (open === -1) return out + text.slice(from);
    out += text.slice(from, open);
    const close = text.indexOf("-->", open + 4);
    if (close === -1) return out;
    from = close + 3;
  }
}

function preview(text: string, source: ChatPreviewSource): ChatPreview {
  const trimmed = text.trim();
  return trimmed ? { text: trimmed, source } : NOTHING;
}

/** `Label: detail`, or the label alone when there is no detail. */
function labelled(label: string, detail: string | undefined): string {
  const clean = detail?.replace(/\s+/g, " ").trim();
  return clean ? `${label}: ${clean}` : label;
}

/**
 * One string field of a JSON payload. A whole payload parses normally; a payload
 * cut short by the preview's character budget is read field by field, and a
 * field that is itself cut short is dropped rather than shown half-escaped.
 */
function payloadField(payload: string, key: string): string | undefined {
  try {
    const data: unknown = JSON.parse(payload);
    if (data && typeof data === "object" && !Array.isArray(data)) {
      const value = (data as Record<string, unknown>)[key];
      return typeof value === "string" ? value : undefined;
    }
    return undefined;
  } catch {
    // Truncated or malformed: read the field from the text that did arrive.
  }
  const match = payload.match(new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`));
  if (!match) return undefined;
  try {
    const value: unknown = JSON.parse(`"${match[1]}"`);
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The first line a person would read in a brief: no blank lines, no skill-loading preamble, no "Task:" label. */
function firstMeaningfulLine(text: string): string | undefined {
  return text
    .split("\n")
    .map((line) => line.replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|>\s*)/, "").trim())
    .find((line) => line.length > 0 && !/^First:\s*skills_load\b/i.test(line))
    ?.replace(/^Task:\s*/i, "")
    .replace(/\*\*/g, "")
    .trim();
}

interface Marker {
  /** `oc:task-event`, `e:web-page-reply`, ... */
  kind: string;
  /** Everything after the closing `]]`. */
  after: string;
  /** The rest of the marker's own line: an `[[oc:*]]` event's JSON payload. */
  payload: string;
  /** The lines below the marker line. */
  body: string;
  /** The `key=value` attributes inside an `[[e:* ...]]` head. */
  attrs: string;
  /** The head was cut off before its closing `]]`: no payload, no body. */
  cut: boolean;
}

function readMarker(text: string): Marker | null {
  const head = text.match(MARKER_HEAD_RE);
  if (!head) return null;
  const kind = `${head[1].toLowerCase()}:${head[2].toLowerCase()}`;
  const close = text.indexOf("]]");
  // The preview's character budget can end inside a long head (an inbound
  // message's subject): the kind and the attributes that arrived whole are all there is.
  if (close === -1) return { kind, after: "", payload: "", body: "", attrs: text.slice(head[0].length), cut: true };
  const after = text.slice(close + 2);
  const newline = after.indexOf("\n");
  return {
    kind,
    after,
    payload: (newline === -1 ? after : after.slice(0, newline)).trim(),
    body: newline === -1 ? "" : after.slice(newline + 1),
    attrs: text.slice(head[0].length, close),
    cut: false,
  };
}

/** One attribute's value; a quoted value cut off before its closing quote reads as missing. */
function attr(attrs: string, key: string): string | undefined {
  const match = attrs.match(new RegExp(`\\b${key}=(?:"([^"]*)"|([^"\\s]\\S*))`));
  return match ? (match[1] ?? match[2]) : undefined;
}

function taskEvent(payload: string): string {
  const type = payloadField(payload, "type");
  const title = payloadField(payload, "taskTitle");
  if (type === "completed") return labelled("Task completed", title);
  if (type === "dropped") return labelled("Task dropped", title);
  if (type === "failed") {
    return labelled(payloadField(payload, "taskReason") === "operator_stop" ? "Task stopped" : "Task failed", title);
  }
  return labelled("Task update", title);
}

function workerTaskInit(body: string): string {
  const delimiter = body.indexOf(BRIEF_DELIMITER);
  // Without the delimiter the lines are the runtime's boot instructions, not the brief.
  const brief = delimiter === -1 ? "" : body.slice(delimiter + BRIEF_DELIMITER.length);
  return labelled("Task assigned", firstMeaningfulLine(brief));
}

function reasonOf(text: string): string | undefined {
  return text.match(/^Reason:\s*(.+)$/m)?.[1];
}

function summariseMarker(marker: Marker, wrapperSource: ChatPreviewSource): ChatPreview {
  if (SILENT_MARKERS.has(marker.kind)) return NOTHING;
  // An orchestration event cut off inside its head has no payload left to summarise.
  if (marker.cut && marker.kind.startsWith("oc:")) return NOTHING;
  switch (marker.kind) {
    case "oc:task-event":
      return preview(taskEvent(marker.payload), "job");
    case "oc:worker-task-init":
      return preview(workerTaskInit(marker.body), "coordinator");
    case "oc:gateway-restart":
      return preview(labelled("Resumed after a restart", payloadField(marker.payload, "taskTitle")), "job");
    case "oc:job-cancelled":
      return preview(labelled("Job cancelled", reasonOf(marker.after)), "job");
    case "oc:worker-cancelled":
      return preview(labelled("Worker cancelled", reasonOf(marker.after)), "job");
    case "oc:silent-exit-reminder":
      return preview("Task follow-up", "job");
    case "e:job-needs-input":
      return preview(labelled("Job needs input", firstMeaningfulLine(cleanProse(marker.body))), "job");
    case "e:inbound-flow-message": {
      const body = cleanProse(marker.after);
      const from = attr(marker.attrs, "from")?.replace(/\s*<[^>]*>\s*$/, "").trim();
      return preview(body || labelled("Inbound message", from), "inbound");
    }
    case "e:web-page-reply": {
      // The trailing fenced data block is for the agent; the prose is the reply
      // (the newlines left in front of the fence are trimmed with the prose).
      const prose = marker.after.replace(/```(?:json)?\s*\n[\s\S]*?(?:\n```\s*)?$/, "");
      return preview(cleanProse(prose) || "Reply from a web page", "inbound");
    }
    case "e:voice-interrupt": {
      // The note is for the model; the caller's own words follow the first blank line.
      const split = marker.after.indexOf("\n\n");
      return preview(split === -1 ? "" : cleanProse(marker.after.slice(split + 2)), wrapperSource);
    }
    default:
      // Any other orchestration event is the runtime talking to the model.
      if (marker.kind.startsWith("oc:")) return NOTHING;
      // An external event's body is someone's words (a say row never gets here: `readPreview` reads it as the agent's own prose).
      return preview(cleanProse(marker.after), wrapperSource);
  }
}

/**
 * The runtime's completion block for a subagent or cron child. Read field by
 * field: the preview's budget often ends the block before its `task:` line, and
 * the block is still a completion with nothing else in it for a person.
 */
function internalCompletion(text: string): ChatPreview {
  const block = text.slice(Math.max(0, text.indexOf(INTERNAL_EVENT_MARKER)));
  const field = (name: string) => block.match(new RegExp(`^${name}:[ \\t]*(.+)$`, "m"))?.[1]?.trim();
  const status = field("status")?.toLowerCase() ?? "";
  const subject = field("source") === "cron" ? "Scheduled task" : "Subagent";
  const outcome = /(error|fail)/.test(status) ? "failed" : /timeout|timed out/.test(status) ? "timed out" : "finished";
  return preview(labelled(`${subject} ${outcome}`, field("task")), "task");
}

function subagentKickoff(text: string): ChatPreview {
  const parsed = parseSubagentContext(text);
  if (!parsed) return NOTHING;
  if (parsed.taskLabel) return preview(parsed.taskLabel, "task");
  return parsed.children.length > 0 ? preview("Subagent results arrived", "task") : NOTHING;
}

/**
 * Ordinary words with the riders taken off: hidden comments (a cut-off one
 * runs to the end), internal context and everything after it, marker lines,
 * inline markers, reasoning, NO_REPLY and artifact blocks.
 */
function cleanProse(text: string): string {
  let out = text;
  const internal = internalContextMarkerIndex(out);
  if (internal !== -1) out = out.slice(0, internal);
  // Say tags go by the chat's own rule (both spellings, a tag in code stays as written), so the generic marker
  // scan below leaves them alone.
  out = stripSayTags(stripComments(out))
    .replace(/^[ \t]*\[\[oc:[^\n]*$/gm, "")
    // Stopping at `[` as well as `]` keeps each scan inside one marker: linear.
    .replace(/\[\[(?!\/?e:say\]\])\/?(?:oc|e):[^[\]\n]*\]\]/g, "")
    .replace(ABORT_NOTICES_RE, "");
  out = sanitizeAssistantText(parseAssistantTaggedText(out).text);
  return out
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export type ChatPreviewOptions = {
  /**
   * The line is the runtime's preview of a transcript row (`sessions.preview`, a session's `lastMessagePreview` or the
   * catalogue's `lastText`), where a card's answer marker survives only on a row the runtime stamped: read one as the
   * answer's receipt. Off by default, so text the runtime did not vouch for never draws as an answered card.
   */
  cardAnswers?: boolean;
};

/**
 * Strip a leading runtime lateness banner (`[Delayed queued message: ...]` or `[Late timer callback: ...]`) when
 * followed by message text; a standalone pasted banner or mid-message quote stays untouched.
 */
export function stripRuntimeLatenessBannerForPreview(text: string): string {
  if (text.startsWith(EARLIER_WAITING_START)) {
    const match = EARLIER_WAITING_BANNER_RE.exec(text);
    const rest = match ? text.slice(match[0].length) : "";
    return rest.trim() ? stripRuntimeLatenessBannerForPreview(rest) : text;
  }
  if (text.startsWith("[Delayed queued message: sent ")) {
    const match = DELAYED_QUEUED_BANNER_RE.exec(text);
    if (match) {
      const rest = text.slice(match[0].length);
      if (rest.trim()) return rest;
    }
  } else if (text.startsWith("[Late timer callback: due at ")) {
    const match = LATE_TIMER_BANNER_RE.exec(text);
    if (match) {
      const rest = text.slice(match[0].length);
      if (rest.trim()) return rest;
    }
  }
  return text;
}

function isCutRuntimeLatenessBanner(text: string): boolean {
  if (text.startsWith(EARLIER_WAITING_START)) {
    const match = EARLIER_WAITING_BANNER_RE.exec(text);
    return match ? isCutRuntimeLatenessBanner(text.slice(match[0].length)) : CUT_EARLIER_WAITING_BANNER_RE.test(text);
  }
  if (text.startsWith("[Delayed queued message: sent ")) {
    return CUT_DELAYED_QUEUED_BANNER_RE.test(text);
  }
  if (text.startsWith("[Late timer callback: due at ")) {
    return CUT_LATE_TIMER_BANNER_RE.test(text);
  }
  return false;
}

/** Read one raw transcript line as a preview. */
export function chatPreview(raw: string | null | undefined, options: ChatPreviewOptions = {}): ChatPreview {
  if (typeof raw !== "string" || !raw.trim()) return NOTHING;
  try {
    return readPreview(raw, options.cardAnswers === true);
  } catch {
    // Every step above is total; this guard keeps a future one from blanking a page.
    return NOTHING;
  }
}

/** The words of {@link chatPreview} alone. */
export function chatPreviewText(raw: string | null | undefined, options: ChatPreviewOptions = {}): string {
  return chatPreview(raw, options).text;
}

function readPreview(raw: string, cardAnswers: boolean): ChatPreview {
  let text = raw.replace(/\r\n?/g, "\n");
  let source: ChatPreviewSource = "author";

  text = text.replace(LEADING_STAMP_RE, "");
  if (isCutRuntimeLatenessBanner(text)) return NOTHING;
  text = stripRuntimeLatenessBannerForPreview(text);
  if (TEAM_CHAT_PREFIX_RE.test(text)) {
    source = "teammate";
    text = text.replace(TEAM_CHAT_PREFIX_RE, "");
  } else if (TEAM_CHAT_MODEL_BLOCK_RE.test(text)) {
    source = "teammate";
    text = text.replace(TEAM_CHAT_MODEL_BLOCK_RE, "");
  }
  text = text.replace(STAMP_BEFORE_MARKER_RE, "").trimStart();

  // A row that opens with a say tag is the agent's own speech, whichever spelling it used: it reads as prose, so the
  // tag is taken off with the rest of the row in view (a backtick inside the block cannot hide its close).
  if (!SAY_ROW_RE.test(text)) {
    const marker = readMarker(text);
    if (marker) return summariseMarker(marker, source);
    // A marker head cut off before it even names its kind is still the runtime's.
    if (/^\[\[(?:oc|e):/i.test(text)) return NOTHING;
  }

  // A system entry's body is context for the model, never somebody's words.
  if (SYSTEM_ENTRY_RE.test(text)) return NOTHING;
  if (SENTRY_ACK_RE.test(text) || SENTRY_POLL_RE.test(text) || ASYNC_COMMAND_RE.test(text)) return NOTHING;
  if (SCHEDULED_REMINDER_RE.test(text)) {
    return preview(cleanProse(text.match(REMINDER_CONTENT_RE)?.[1] ?? ""), "schedule");
  }
  // Queued events in front of a person's words: the words. Events alone: nothing.
  text = text.replace(SYSTEM_EVENTS_BLOCK_RE, "");
  if (SYSTEM_EVENT_LINE_RE.test(text)) return NOTHING;

  const cron = text.match(CRON_TRIGGER_RE);
  if (cron) return preview(cron[1], "schedule");
  if (JOB_COMPLETION_RE.test(text)) {
    return preview(labelled("Job complete", text.match(JOB_COMPLETION_TITLE_RE)?.[1]), "job");
  }

  if (QUEUED_ANNOUNCE_BATCH_RE.test(text)) {
    return preview("Subagent results arrived", "task");
  }
  const completionEnvelope = unwrapInternalTaskCompletionEnvelope(text);
  if (completionEnvelope) return internalCompletion(completionEnvelope.body);
  const internal = internalContextMarkerIndex(text);
  if (internal !== -1 && !text.slice(0, internal).trim()) return internalCompletion(text);
  if (text.startsWith(INTERNAL_EVENT_MARKER)) return internalCompletion(text);
  if (text.startsWith(SUBAGENT_CONTEXT_MARKER)) return subagentKickoff(text);

  // A card's answer reads as its receipt, with no card at hand: labels from the keys, a secret as the vault's word.
  const answer = cardAnswers ? readUiResponsePreview(text) : null;
  if (answer) return preview(describeUiResponse(answer, null).text, source);

  return preview(cleanProse(text), source);
}
