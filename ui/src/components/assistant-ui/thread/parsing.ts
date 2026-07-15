// Text parsing for system-injected messages: subagent context, internal task
// completion events, system-event markers, and assistant interrupt prefixes.
// All pure functions -- the JSX cards that consume these live in `cards.tsx`.

// ── Subagent context message parsing ─────────────────────────────────

export interface ParsedChildResult {
  label: string;
  status: string;
  result: string;
}

export interface ParsedSubagentContext {
  taskLabel: string;
  children: ParsedChildResult[];
  /** Any remaining text after extracting the structured parts. */
  remainder: string;
}

export const SUBAGENT_CONTEXT_MARKER = "[Subagent Context]";
const CHILD_RESULTS_HEADER = "Child completion results:";
const UNTRUSTED_BEGIN = "<<<BEGIN_UNTRUSTED_CHILD_RESULT>>>";
const UNTRUSTED_END = "<<<END_UNTRUSTED_CHILD_RESULT>>>";

// Metadata keys to hide from the instruction text (shown in the card header)
const SUBAGENT_META_KEYS = new Set(["Job ID", "Run ID", "Strategy"]);

export function breakSentences(text: string): string {
  return text.replace(/([.!?])\s+(?=[A-Z])/g, "$1\n\n");
}

export function parseSubagentContext(text: string): ParsedSubagentContext | undefined {
  if (!text.includes(SUBAGENT_CONTEXT_MARKER)) return undefined;

  const lines = text.split("\n");

  // Extract task label -- three formats:
  //   "Task: X" (wake), "[Subagent Task]: X" (spawn),
  //   "resuming coordination of job: \"X\"" (coordinator resume)
  let taskLabel = "";
  for (const line of lines) {
    const spawnMatch = line.match(/^\[Subagent Task\]:\s*(.+)/);
    if (spawnMatch) { taskLabel = spawnMatch[1].trim(); continue; }
    if (line.startsWith("Task: ")) { taskLabel = line.slice(6).trim(); break; }
    const resumeMatch = line.match(/resuming coordination of job:\s*"(.+?)"/);
    if (resumeMatch) { taskLabel = `Resume: ${resumeMatch[1]}`; break; }
  }

  // Extract child completion results (wake messages only)
  const children: ParsedChildResult[] = [];
  const childResultsIdx = text.indexOf(CHILD_RESULTS_HEADER);
  if (childResultsIdx !== -1) {
    const childSection = text.slice(childResultsIdx + CHILD_RESULTS_HEADER.length);
    const entryPattern = /\d+\.\s+(.+?)\nstatus:\s*(.+?)\n/g;
    let match: RegExpExecArray | null;
    while ((match = entryPattern.exec(childSection)) !== null) {
      const label = match[1].trim();
      const status = match[2].trim();
      const afterMatch = childSection.slice(match.index + match[0].length);
      const beginIdx = afterMatch.indexOf(UNTRUSTED_BEGIN);
      const endIdx = afterMatch.indexOf(UNTRUSTED_END);
      let result = "(no output)";
      if (beginIdx !== -1 && endIdx !== -1 && endIdx > beginIdx) {
        result = afterMatch.slice(beginIdx + UNTRUSTED_BEGIN.length, endIdx).trim();
      }
      children.push({ label, status, result });
    }
  }

  // Build remainder: the actual instruction/content text, stripping boilerplate.
  // Preserve empty lines so markdown paragraph breaks survive.
  const remainderLines: string[] = [];
  let inChildSection = false;
  let inUntrusted = false;
  let collecting = false; // true once we pass the boilerplate header
  for (const line of lines) {
    if (line.startsWith(SUBAGENT_CONTEXT_MARKER)) continue;
    if (line.match(/^\[Subagent Task\]:/)) continue;
    if (line.startsWith("Task: ") && line.slice(6).trim() === taskLabel) continue;
    if (line.includes(CHILD_RESULTS_HEADER)) { inChildSection = true; continue; }
    if (line.includes(UNTRUSTED_BEGIN)) { inUntrusted = true; continue; }
    if (line.includes(UNTRUSTED_END)) { inUntrusted = false; continue; }
    if (inUntrusted) continue;
    if (inChildSection && /^\d+\.\s/.test(line)) continue;
    if (inChildSection && /^status:\s/.test(line)) continue;
    if (inChildSection && line.startsWith("Child result (untrusted")) continue;
    // Strip metadata lines (Job ID, Run ID, Strategy)
    const metaMatch = line.match(/^(\w[\w\s]*?):\s/);
    if (metaMatch && SUBAGENT_META_KEYS.has(metaMatch[1])) continue;
    // "Instruction:" label -- keep the content after it
    if (line.startsWith("Instruction: ")) {
      collecting = true;
      remainderLines.push(line.slice("Instruction: ".length));
      continue;
    }
    // Once we start collecting, keep everything (including empty lines)
    if (collecting) {
      remainderLines.push(line);
    } else if (line.trim().length > 0) {
      collecting = true;
      remainderLines.push(line);
    }
  }

  if (!taskLabel && children.length === 0) return undefined;

  // Trim leading/trailing blank lines
  while (remainderLines.length > 0 && remainderLines[0].trim() === "") remainderLines.shift();
  while (remainderLines.length > 0 && remainderLines[remainderLines.length - 1].trim() === "") remainderLines.pop();

  return {
    taskLabel,
    children,
    remainder: remainderLines.join("\n"),
  };
}

// ── Internal task completion event parsing ───────────────────────────

// Retained for parity with the runtime marker family even though only the
// event marker is matched below.
export const INTERNAL_CONTEXT_MARKER = "OpenClaw runtime context (internal):";
export const INTERNAL_EVENT_MARKER = "[Internal task completion event]";

export interface ParsedInternalEvent {
  task: string;
  status: string;
  result: string;
  statsLine?: string;
  /** Session key of the subagent that produced the event. Parsed from the
   *  `session_key:` line in the internal marker. */
  sessionKey?: string;
  /** Agent id parsed from the session key (e.g. `agent:jude:subagent:...` →
   *  `jude`), used to render the agent's avatar on the completion card. */
  agentId?: string;
}

export interface ParsedInternalContext {
  events: ParsedInternalEvent[];
  /** Any remaining text (e.g. Action instructions -- hidden from the user). */
  remainder: string;
}

export function parseInternalContext(text: string): ParsedInternalContext | undefined {
  if (!text.includes(INTERNAL_EVENT_MARKER)) return undefined;

  // Split on --- separators to handle multiple events
  const blocks = text.split(/\n---\n/);
  const events: ParsedInternalEvent[] = [];

  for (const block of blocks) {
    if (!block.includes(INTERNAL_EVENT_MARKER)) continue;

    const lines = block.split("\n");
    let task = "";
    let status = "";
    let statsLine = "";
    let sessionKey = "";

    for (const line of lines) {
      if (line.startsWith("task: ")) task = line.slice(6).trim();
      else if (line.startsWith("status: ")) status = line.slice(8).trim();
      else if (line.startsWith("Stats: ")) statsLine = line.trim();
      else if (line.startsWith("session_key: ")) sessionKey = line.slice(13).trim();
    }

    // Extract untrusted result
    let result = "(no output)";
    const beginIdx = block.indexOf(UNTRUSTED_BEGIN);
    const endIdx = block.indexOf(UNTRUSTED_END);
    if (beginIdx !== -1 && endIdx !== -1 && endIdx > beginIdx) {
      result = block.slice(beginIdx + UNTRUSTED_BEGIN.length, endIdx).trim();
    }

    if (task) {
      // session_key format: `agent:<id>:(aa|subagent|...):*` — the id sits at
      // index 1. We use it to look up the agent's avatar on the card so the
      // operator can identify which agent emitted the completion.
      const agentId = sessionKey.startsWith("agent:") ? sessionKey.split(":")[1] : undefined;
      events.push({ task, status, result, statsLine: statsLine || undefined, sessionKey: sessionKey || undefined, agentId });
    }
  }

  if (events.length === 0) return undefined;
  return { events, remainder: "" };
}

/** Map internal event status strings to our status style keys. */
export function normaliseEventStatus(raw: string): string {
  const lower = raw.toLowerCase();
  if (lower.includes("success") || lower === "ok" || lower === "done") return "ok";
  if (lower.includes("error") || lower.includes("fail")) return "error";
  if (lower.includes("timeout")) return "timeout";
  return "unknown";
}

const STATUS_STYLES: Record<string, { bg: string; text: string; label: string }> = {
  ok: { bg: "bg-[hsl(var(--status-done)/0.12)]", text: "text-[hsl(var(--status-done))] dark:text-[hsl(var(--status-done))]", label: "Done" },
  error: { bg: "bg-destructive/12", text: "text-destructive dark:text-destructive", label: "Error" },
  timeout: { bg: "bg-[hsl(var(--status-warn)/0.12)]", text: "text-[hsl(var(--status-warn))] dark:text-[hsl(var(--status-warn))]", label: "Timeout" },
  unknown: { bg: "bg-zinc-500/15", text: "text-zinc-500", label: "Unknown" },
};

export function statusStyle(status: string) {
  return STATUS_STYLES[status] ?? STATUS_STYLES.unknown;
}

// ── System event markers ─────────────────────────────────────────────

// Matches both the canonical user-stop notice and the reason-tagged form
// "[Response interrupted: <reason>]" emitted for non-user aborts.
export const ABORT_NOTICE_RE = /\[Response interrupted(?::\s*[^\]]+|\s+by user)?\]/;

/** Pull the human reason out of an abort notice, if present. */
export function parseAbortNoticeReason(text: string): string | null {
  const m = text.match(/\[Response interrupted(?::\s*([^\]]+)|\s+by user)?\]/);
  if (!m) return null;
  return m[1]?.trim() ?? "You stopped this response.";
}
// Sentry (formerly "heartbeat") ack + poll detection. Accept the legacy
// HEARTBEAT_OK token / HEARTBEAT.md prompt as well as the new SENTRY ones so
// in-flight messages from older gateways still render as the right badge.
export const SENTRY_OK_RE = /^\s*(?:SENTRY_OK|HEARTBEAT_OK)\s*$/;
export const SENTRY_POLL_RE = /Read (?:SENTRY|HEARTBEAT)\.md if it exists/;
export const SCHEDULED_REMINDER_RE = /A scheduled reminder has been triggered/;
export const ASYNC_COMMAND_RE = /An async command you ran earlier has completed/;
const REMINDER_CONTENT_RE = /The reminder content is:\s*\n*([\s\S]*?)(?:\n\n(?:Handle this reminder|Please relay this reminder))/;
export const SYSTEM_EVENT_RE = /^System:\s*\[.*?\]/;

// Error bubbles built locally by useChatSync: "**Error:** `<msg>`" with an
// optional "_Model: `<model>`_" footer. Parsed so the renderer can show a
// styled red container instead of raw markdown (the "Error:"/"Model:" labels
// are dropped -- the container conveys that).
//
// Parsed procedurally rather than with one balanced-backtick regex because the
// provider message itself can contain backticks (e.g. Anthropic wraps
// `tool_use_id` / `tool_result` in code spans). The old `([^`]*)` capture broke
// on those inner backticks, so the whole bubble fell through to raw markdown --
// the "Error:" / "Model:" labels and code boxes the user is complaining about.
export function parseErrorBubble(text: string): { message: string; model?: string } | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("**Error:**")) return null;
  let rest = trimmed.slice("**Error:**".length).trim();

  // Split off an optional trailing model footer: "_Model: `<model>`_".
  let model: string | undefined;
  const footer = rest.match(/\n+\s*_Model:\s*`?([^`\n]*)`?_\s*$/);
  if (footer) {
    model = footer[1].trim() || undefined;
    rest = rest.slice(0, footer.index).trimEnd();
  }

  // The producer wraps the body in a single pair of backticks; strip that outer
  // pair, then strip any remaining backticks (markdown artefacts that would
  // render literally in the card's plain-text body) and the leading warning
  // sign (the card draws its own alert icon).
  if (rest.startsWith("`") && rest.endsWith("`") && rest.length >= 2) {
    rest = rest.slice(1, -1);
  }
  const message = rest.replace(/`/g, "").replace(/^\s*⚠️?\s*/, "").trim();
  if (!message) return null;
  return { message, model };
}

const JOB_COMPLETION_RE = /^\[job-completion\]/;
const JOB_COMPLETION_TITLE_RE = /\*\*Job complete:\s*(.*?)\*\*/;
const CRON_TRIGGER_RE = /^\[cron:[a-f0-9-]+\s+(.*?)\]\s*([\s\S]*)/;

export function parseReminderContent(text: string): string {
  const m = text.match(REMINDER_CONTENT_RE);
  if (m) return m[1].trim();
  // Fallback: extract content after "System: [timestamp]" prefix
  const first = text.split("\n")[0];
  const pfx = first.match(/^System:\s*\[.*?\]\s*(.*)/);
  if (pfx) return pfx[1].trim();
  return text.split("\n")[0].trim();
}

export function parseSystemEventContent(text: string): string {
  const first = text.split("\n")[0];
  const m = first.match(/^System:\s*\[.*?\]\s*(.*)/);
  return m ? m[1].trim() : first.trim();
}

export function parseJobCompletion(text: string): { title: string; summary: string } | null {
  if (!JOB_COMPLETION_RE.test(text)) return null;
  const titleMatch = text.match(JOB_COMPLETION_TITLE_RE);
  const title = titleMatch ? titleMatch[1].trim() : "Untitled";
  // Summary is everything after the **Job complete: ...** line
  const afterTitle = text.replace(JOB_COMPLETION_RE, "").replace(JOB_COMPLETION_TITLE_RE, "").trim();
  return { title, summary: afterTitle };
}

export function parseCronTrigger(text: string): { name: string; prompt: string } | null {
  const m = text.match(CRON_TRIGGER_RE);
  if (!m) return null;
  const name = m[1].trim();
  // Strip boilerplate: "Current time: ..." line and the trailing delivery instructions
  const raw = m[2].trim();
  const cleaned = raw
    .replace(/Current time:.*$/m, "")
    .replace(/Return your summary as plain text;[\s\S]*$/, "")
    .trim();
  return { name, prompt: cleaned };
}

// ── Voice interrupt marker parsing ───────────────────────────────────
// The voice-bot prepends this to the caller's next message when they cut the
// assistant off mid-speech (bot.py). External-event marker family `[[e:*]]`:
//
//   [[e:voice-interrupt]] The user interrupted while you were saying: "<said>".
//   If asked to continue, pick up from where you left off. Do not mention this note.
//
//   <the caller's actual next utterance>
//
// `<said>` (the first quoted span) drives the widget; the rest of the note is
// model-facing and hidden from the thread. The body after the blank line is
// the caller's real message and renders normally. The session-delivery layer
// may stamp a leading `[<timestamp>] ` before the marker -- tolerate one.
const VOICE_INTERRUPT_MARKER = "[[e:voice-interrupt]]";

// ── Voice "say" block parsing ────────────────────────────────────────
// Assistant voice replies wrap the spoken part in [[e:say]] ... [[/e:say]].
// The voice-bot speaks only that; on screen it renders as a "voice quote"
// widget while the rest renders as normal markdown. An unclosed block runs to
// the end of the text (matches the bot, which treats it as closing at end of
// response). Returns the message split into ordered parts; `hasSay` is false
// when there is no say block so callers can fast-path to plain rendering.
export type SayPart = { type: "text" | "say"; content: string };

const VOICE_CONTROL_TAG_RE = /\[[^\][\r\n]{1,100}\]/g;

/** Remove inline speech-engine controls from the user-visible voice quote.
 *  The raw say-block text stays untouched for the voice-bot pipeline. */
export function stripVoiceControlTagsForDisplay(text: string): string {
  return text
    .replace(VOICE_CONTROL_TAG_RE, " ")
    .replace(/[ \t]+([,.;!?])/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/^[ \t]+|[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function parseSayBlocks(text: string): { parts: SayPart[]; hasSay: boolean } {
  const OPEN = "[[e:say]]";
  const CLOSE = "[[/e:say]]";
  if (!text.includes(OPEN)) return { parts: [{ type: "text", content: text }], hasSay: false };

  const parts: SayPart[] = [];
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf(OPEN, i);
    if (open === -1) {
      if (i < text.length) parts.push({ type: "text", content: text.slice(i) });
      break;
    }
    if (open > i) parts.push({ type: "text", content: text.slice(i, open) });
    const innerStart = open + OPEN.length;
    const close = text.indexOf(CLOSE, innerStart);
    if (close === -1) {
      // Unclosed: the rest of the message is spoken content.
      parts.push({ type: "say", content: text.slice(innerStart) });
      break;
    }
    parts.push({ type: "say", content: text.slice(innerStart, close) });
    i = close + CLOSE.length;
  }
  // Drop empty fragments left by adjacent markers / whitespace-only gaps.
  const cleaned = parts.filter((p) => p.content.trim().length > 0);
  return { parts: cleaned.length ? cleaned : parts, hasSay: true };
}

export function parseInterruptPrefix(text: string): { interruptedAt: string | null; cleanText: string } {
  let work = text;
  const ts = text.match(/^\s*\[[^\]]*\]\s+(?=\[\[e:voice-interrupt\]\])/);
  if (ts) work = text.slice(ts[0].length);
  if (!work.startsWith(VOICE_INTERRUPT_MARKER)) return { interruptedAt: null, cleanText: text };

  const after = work.slice(VOICE_INTERRUPT_MARKER.length);
  // The note and the caller's utterance are separated by the first blank line.
  const splitIdx = after.indexOf("\n\n");
  const note = splitIdx >= 0 ? after.slice(0, splitIdx) : after;
  const cleanText = splitIdx >= 0 ? after.slice(splitIdx + 2).trim() : "";
  // The interrupted phrase is the first quoted span in the note; fall back to
  // the whole note text if the wording ever drifts.
  const quoted = note.match(/"([^"]*)"/);
  const interruptedAt = (quoted ? quoted[1] : note).trim();
  return { interruptedAt, cleanText };
}
