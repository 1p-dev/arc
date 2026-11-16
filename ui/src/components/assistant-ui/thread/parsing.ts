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

// The context marker itself used to be declared here "for parity" and was
// never read: nothing in this file or anywhere else imported it, while the
// event marker below does the matching. A spare copy of a string that has two
// accepted spellings is how the wrong one gets copied into a new reader, so it
// is gone. The one reader that needs it, the completion card, holds the pair
// itself (components/chat/InternalTaskCompletionCard.tsx).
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

// Sentry (formerly "heartbeat") ack + poll detection. Accept the legacy
// HEARTBEAT_OK token / HEARTBEAT.md prompt as well as the new SENTRY ones so
// in-flight messages from older runtimes still render as the right badge.
export const SENTRY_OK_RE = /^\s*(?:SENTRY_OK|HEARTBEAT_OK)\s*$/;
export const SENTRY_POLL_RE = /Read (?:SENTRY|HEARTBEAT)\.md if it exists/;
export const SCHEDULED_REMINDER_RE = /A scheduled reminder has been triggered/;
export const ASYNC_COMMAND_RE = /An async command you ran earlier has completed/;
const REMINDER_CONTENT_RE = /The reminder content is:\s*\n*([\s\S]*?)(?:\n\n(?:Handle this reminder|Please relay this reminder))/;
export const SYSTEM_EVENT_RE = /^System:\s*\[.*?\]/;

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
// The single-bracket spelling ([e:say] ... [/e:say]) opens and closes a block
// too, in any pairing: a model sometimes writes it, and the voice-bot and the
// telephony filter read both. The double form stays the canonical one written.
// A tag inside inline code or a fenced block is text about the tag, not an open.
// The voice-bot speaks only that; on screen it renders as a "voice quote"
// widget while the rest renders as normal markdown. An unclosed block runs to
// the end of the text (matches the bot, which treats it as closing at end of
// response). Returns the message split into ordered parts; `hasSay` is false
// when there is no say block so callers can fast-path to plain rendering.
export type SayPart = { type: "text" | "say"; content: string };

export const SAY_BLOCK_OPEN = "[[e:say]]";
export const SAY_BLOCK_CLOSE = "[[/e:say]]";
const SAY_OPENS = [SAY_BLOCK_OPEN, "[e:say]"] as const;
const SAY_CLOSES = [SAY_BLOCK_CLOSE, "[/e:say]"] as const;
/** Every say tag in both spellings, each double before the single it contains, so a double goes whole. */
const SAY_TAGS = [...SAY_OPENS, ...SAY_CLOSES] as const;

/** Whether the text holds a say tag in either spelling. */
export function hasSayTag(text: string): boolean {
  return SAY_TAGS.some((tag) => text.includes(tag));
}

/**
 * The text without its say tags, in either spelling; the words between them stay.
 * A tag inside inline code or a fenced block is text about the tag and stays as
 * written, the rule {@link parseSayBlocks} reads by; inside a say block a close
 * is a close wherever it sits, as there. A tag cut off at the very end is
 * dropped, as the voice-bot and the telephony filter drop it.
 */
export function stripSayTags(text: string): string {
  let out = "";
  let from = 0;
  for (;;) {
    const tag = findOutsideCode(text, SAY_TAGS, from);
    if (!tag) return out + trimUnfinishedTag(text, from);
    out += text.slice(from, tag.index);
    from = tag.index + tag.length;
    if (!SAY_OPENS.some((open) => text.startsWith(open, tag.index))) continue;
    const close = findSayMarker(text, SAY_CLOSES, from);
    if (!close) return out + trimUnfinishedClose(text.slice(from));
    out += text.slice(from, close.index);
    from = close.index + close.length;
  }
}

/** The end of the run of the character at `from`. */
function runEnd(text: string, from: number): number {
  let end = from;
  while (text[end] === text[from]) end++;
  return end;
}

/**
 * The code run that starts at `i`: any run of backticks opens a code span, a run
 * of tildes opens a fence from three (a shorter one is plain text, as `~~` is
 * strikethrough), the same rule the voice-bot and the telephony filter read.
 */
function codeRunAt(text: string, i: number): { char: string; length: number; end: number } | null {
  const char = text[i];
  if (char !== "`" && char !== "~") return null;
  const end = runEnd(text, i);
  return char === "`" || end - i >= 3 ? { char, length: end - i, end } : null;
}

/** Where a code span that opened with a run of `length` of `char` ends, looking from `from`: at the next run of exactly that many, and for an inline backtick span (fewer than three) at the line end too. */
function endOfCodeSpan(text: string, from: number, char: string, length: number): number {
  const inline = char === "`" && length < 3;
  let i = from;
  while (i < text.length) {
    if (text[i] === "\n" && inline) return i + 1;
    if (text[i] === char) {
      const end = runEnd(text, i);
      if (end - i === length) return end;
      i = end;
      continue;
    }
    i++;
  }
  return text.length;
}

/** A single-spelling tag that ends the text right behind a `[` may be the tail of a double one that was cut off: not a tag, as the voice-bot reads it. */
function isTailOfCutDouble(text: string, index: number, marker: string): boolean {
  return (marker === "[e:say]" || marker === "[/e:say]") && index > 0 && text[index - 1] === "[" && index + marker.length === text.length;
}

/** The first of `markers` at or after `from` that is not inside inline code or a fenced block: such a tag is text about the tag, as the voice-bot and the telephony filter read it. */
function findOutsideCode(text: string, markers: readonly string[], from: number): { index: number; length: number } | null {
  let i = from;
  while (i < text.length) {
    const run = codeRunAt(text, i);
    if (run) {
      i = endOfCodeSpan(text, run.end, run.char, run.length);
      continue;
    }
    if (text[i] === "[") {
      const marker = markers.find((candidate) => text.startsWith(candidate, i));
      if (marker && !isTailOfCutDouble(text, i, marker)) return { index: i, length: marker.length };
    }
    i++;
  }
  return null;
}

/** Whether `upTo` lies outside every code span or fence that starts at or after `from`. */
function isOutsideCode(text: string, from: number, upTo: number): boolean {
  let i = from;
  while (i < upTo) {
    const run = codeRunAt(text, i);
    if (run) {
      i = endOfCodeSpan(text, run.end, run.char, run.length);
      if (i > upTo) return false;
      continue;
    }
    i++;
  }
  return true;
}

/** The first say open at or after `from` that is not inside code. */
function findSayOpen(text: string, from: number): { index: number; length: number } | null {
  return findOutsideCode(text, SAY_OPENS, from);
}

/** The leftmost marker at or after `from`, as its index and length. */
function findSayMarker(text: string, markers: readonly string[], from: number): { index: number; length: number } | null {
  let best: { index: number; length: number } | null = null;
  for (const marker of markers) {
    let index = text.indexOf(marker, from);
    // Only the last occurrence can end the text, and then nothing follows it.
    if (index !== -1 && isTailOfCutDouble(text, index, marker)) index = -1;
    if (index !== -1 && (!best || index < best.index)) best = { index, length: marker.length };
  }
  return best;
}

/** Where the text ends in a cut-off prefix of one of `markers` (never the whole marker), at or after `from`; -1 when it does not. */
function cutTagStart(text: string, from: number, markers: readonly string[]): number {
  let best = -1;
  for (const marker of markers) {
    for (let length = Math.min(marker.length - 1, text.length - from); length >= 1; length--) {
      const start = text.length - length;
      if (text.startsWith(marker.slice(0, length), start)) {
        if (best === -1 || start < best) best = start;
        break;
      }
    }
  }
  return best;
}

/** The text from `from` without a say tag cut off at its end, outside code and outside a say block. A lone `[` or `[[` stays: that is a bracket, not yet a tag. */
function trimUnfinishedTag(text: string, from: number): string {
  const start = cutTagStart(text, from, SAY_TAGS);
  if (start === -1 || !text.slice(start).includes("e") || !isOutsideCode(text, from, start)) return text.slice(from);
  return text.slice(from, start);
}

/** What a say block says without a close tag cut off at its end: never speech, so never shown as the quote either. */
function trimUnfinishedClose(spoken: string): string {
  const start = cutTagStart(spoken, 0, SAY_CLOSES);
  return start === -1 ? spoken : spoken.slice(0, start);
}

/** Wrap words that were spoken aloud so they render as the voice quote. */
export function wrapSayBlock(spoken: string): string {
  return `${SAY_BLOCK_OPEN}${spoken}${SAY_BLOCK_CLOSE}`;
}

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
  if (!findSayOpen(text, 0)) return { parts: [{ type: "text", content: trimUnfinishedTag(text, 0) }], hasSay: false };

  const parts: SayPart[] = [];
  let i = 0;
  while (i < text.length) {
    const open = findSayOpen(text, i);
    if (!open) {
      parts.push({ type: "text", content: trimUnfinishedTag(text, i) });
      break;
    }
    if (open.index > i) parts.push({ type: "text", content: text.slice(i, open.index) });
    const innerStart = open.index + open.length;
    const close = findSayMarker(text, SAY_CLOSES, innerStart);
    if (!close) {
      // Unclosed: the rest of the message is spoken content, less a close tag cut off at its end.
      parts.push({ type: "say", content: trimUnfinishedClose(text.slice(innerStart)) });
      break;
    }
    parts.push({ type: "say", content: text.slice(innerStart, close.index) });
    i = close.index + close.length;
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
