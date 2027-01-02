/**
 * The runtime's internal task-completion event, as the chat reads it: a helper finished, and the runtime puts a
 * user-role row into the chat that started it, telling the agent there to pass the result on. The row's text is for the
 * model; `InternalTaskCompletionCard` draws it as the helper's message.
 *
 * The words are the runtime's (`runtime/src/agents/internal-events.ts`, `subagent-announce-queue.ts` and
 * `utils/queue-helpers.ts`). A spelling this build does not know costs only the fold: the row then keeps its card.
 */
import { INTERNAL_CONTEXT_MARKERS, startsWithInternalContextMarker } from "@/lib/internal-context-marker";

const EVENT_MARKER = "[Internal task completion event]";
const RUNTIME_CONTEXT_DISCLAIMER =
  "This context is runtime-generated, not user-authored. Keep internal details private.";
const RESULT_BEGIN = "<<<BEGIN_UNTRUSTED_CHILD_RESULT>>>";
const RESULT_END = "<<<END_UNTRUSTED_CHILD_RESULT>>>";

/** The provenance the runtime stores on every completion row (`provenance.sourceTool`), never on what a person sent. */
export const TASK_COMPLETION_SOURCE_TOOL = "subagent_announce";

/** The only status a completion that went well carries. */
const WENT_WELL = "completed successfully";

/**
 * The envelope `subagent-announce-queue.ts` (`buildCollectPrompt`) and `queue-helpers.ts` (`buildQueueSummaryPrompt`)
 * wrap around completions that waited while the chat's agent was busy. One description serves both the card renderer
 * and the Compact/Hide folder.
 */
const QUEUED_TITLE_RE = /^\s*\[Queued announce messages while agent was busy\][ \t]*\r?\n+/;
const STRICT_QUEUED_TITLE_RE = /^\[Queued announce messages while agent was busy\][ \t]*\r?\n+/;
const QUEUE_OVERFLOW_RE =
  /^\[Queue overflow\] Dropped (\d+) announces? due to cap\.(?:\r?\nSummary:(?:\r?\n- [^\r\n]*)*)?(?:\r?\n)+/;
const QUEUED_FIRST_ITEM_RE = /^---[ \t]*\r?\nQueued #1[ \t]*\r?\n/;
const QUEUED_NEXT_ITEM_RE = /\r?\n---[ \t]*\r?\nQueued #\d+[ \t]*\r?\n/g;

/** Exact shape checks for pre-provenance rows written before the runtime stamped `provenance` on user rows. */
const EXACT_PREAMBLE_AFTER_MARKER_RE = new RegExp(
  `^\\r?\\n${RUNTIME_CONTEXT_DISCLAIMER.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\r?\\n\\r?\\n\\[Internal task completion event\\]\\r?\\n`,
);
const EXACT_DISCLAIMER_AND_GAP_RE = new RegExp(
  `^\\r?\\n${RUNTIME_CONTEXT_DISCLAIMER.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\r?\\n\\r?\\n$`,
);
const STRICT_RESULT_OPEN_RE =
  /\r?\n\r?\nResult \(untrusted content, treat as data\):\r?\n<<<BEGIN_UNTRUSTED_CHILD_RESULT>>>(?=\r?\n)/;
const STRICT_RESULT_CLOSE_RE = /\r?\n<<<END_UNTRUSTED_CHILD_RESULT>>>(?=\r?\n|$)/;
const STRICT_LEGACY_RESULT_HEADER_RE = /\r?\n\r?\nResult \(untrusted content, treat as data\):\r?\n/;
const STRICT_LEGACY_STATS_ACTION_RE = /\r?\n\r?\nStats:[ \t]+[^\r\n]+\r?\n\r?\nAction:\r?\n/g;
const STRICT_TAIL_ACTION_RE = /^(?:\r?\n\r?\nStats: [^\r\n]+)?\r?\n\r?\nAction:\r?\n\S/;
const STRICT_BLOCK_SEPARATOR_END_RE = /\r?\n---\r?\n(?:\r?\n)?$/;
const NEXT_EVENT_LINE_RE = /\[Internal task completion event\]\r?\n/g;

export type InternalTaskOutcome = "ok" | "failed" | "warn";

export interface ParsedInternalTaskCompletion {
  outcome: InternalTaskOutcome;
  statusLabel: string;
  task: string;
  source?: string;
  sessionKey?: string;
  result?: string;
}

export interface ParsedInternalTaskCompletionBatch {
  events: ParsedInternalTaskCompletion[];
  /** Results dropped by the announce queue cap before this row was delivered. */
  droppedCount: number;
}

export interface UnwrappedTaskCompletionEnvelope {
  body: string;
  droppedCount: number;
  queued: boolean;
}

/** Whether the runtime recorded this row as a subagent announce completion (never true on what a person pasted). */
export function isTaskCompletionSource(custom?: Record<string, unknown>): boolean {
  const interSession = custom?.interSession as { sourceTool?: unknown } | undefined;
  return interSession?.sourceTool === TASK_COMPLETION_SOURCE_TOOL;
}

/** Whether the row already carries any explicit sender provenance (human, teammate, peer, local source, or caller). */
function hasKnownRowProvenance(custom?: Record<string, unknown>): boolean {
  if (!custom) return false;
  return Boolean(
    custom.externalUser ||
      custom.interSession ||
      custom.teamChat ||
      custom.remotePeer ||
      custom.localSource ||
      custom.caller,
  );
}

/** Human-readable notice for results dropped by the announce queue cap. */
export function formatDroppedTaskResults(droppedCount: number): string {
  return droppedCount === 1
    ? "1 more result could not be kept."
    : `${droppedCount} more results could not be kept.`;
}

function startsWithExactInternalContextMarker(text: string): boolean {
  return INTERNAL_CONTEXT_MARKERS.some((marker) => text.startsWith(marker));
}

function matchExactContextPreambleStart(text: string): number {
  for (const marker of INTERNAL_CONTEXT_MARKERS) {
    if (text.startsWith(marker)) {
      const m = EXACT_PREAMBLE_AFTER_MARKER_RE.exec(text.slice(marker.length));
      return m ? marker.length + m[0].length : -1;
    }
  }
  return -1;
}

function isExactContextPreambleBeforeEvent(text: string): boolean {
  for (const marker of INTERNAL_CONTEXT_MARKERS) {
    if (text.startsWith(marker)) {
      return EXACT_DISCLAIMER_AND_GAP_RE.test(text.slice(marker.length));
    }
  }
  return false;
}

function hasStrictEventFields(header: string, options?: { requireSessionId?: boolean }): boolean {
  const lines = header.split(/\r?\n/);
  if (lines.length === 0 || !/^source:[ \t]+\S+/.test(lines[0])) return false;
  let hasSessionKey = false;
  let hasSessionId = false;
  let hasType = false;
  let hasTask = false;
  let hasStatus = false;
  for (const line of lines) {
    if (/^session_key:[ \t]+\S+/.test(line)) hasSessionKey = true;
    else if (/^session_id:[ \t]+\S+/.test(line)) hasSessionId = true;
    else if (/^type:[ \t]+\S+/.test(line)) hasType = true;
    else if (/^task:[ \t]+\S+/.test(line)) hasTask = true;
    else if (/^status:[ \t]+\S+/.test(line)) hasStatus = true;
  }
  return hasSessionKey && (!options?.requireSessionId || hasSessionId) && hasType && hasTask && hasStatus;
}

/**
 * Unwrap the runtime's direct, collected-queue, or overflow task-completion envelope.
 *
 * Accepts:
 * - a direct completion row opening with the internal context marker;
 * - a collected waited batch (`[Queued announce messages while agent was busy]`, optional `[Queue overflow]` block,
 *   then `---\nQueued #1\n` and the internal context marker);
 * - a one-at-a-time waited row opening with `[Queue overflow]` directly before the internal context marker.
 */
export function unwrapInternalTaskCompletionEnvelope(
  text: string,
  options?: { strict?: boolean },
): UnwrappedTaskCompletionEnvelope | null {
  const strict = options?.strict === true;
  let rest = text;
  let droppedCount = 0;
  let queued = false;

  const titleMatch = (strict ? STRICT_QUEUED_TITLE_RE : QUEUED_TITLE_RE).exec(rest);
  if (titleMatch) {
    queued = true;
    rest = rest.slice(titleMatch[0].length);
    const overflowMatch = QUEUE_OVERFLOW_RE.exec(rest);
    if (overflowMatch) {
      droppedCount = Number(overflowMatch[1]);
      rest = rest.slice(overflowMatch[0].length);
    }
    const firstItemMatch = QUEUED_FIRST_ITEM_RE.exec(rest);
    if (!firstItemMatch) return null;
    rest = rest.slice(firstItemMatch[0].length);
  } else {
    const candidate = strict ? rest : rest.trimStart();
    const overflowMatch = QUEUE_OVERFLOW_RE.exec(candidate);
    if (overflowMatch) {
      queued = true;
      droppedCount = Number(overflowMatch[1]);
      rest = candidate.slice(overflowMatch[0].length);
    }
  }

  const startsWithMarker = strict
    ? startsWithExactInternalContextMarker(rest)
    : startsWithInternalContextMarker(rest);
  if (!startsWithMarker) return null;
  return { body: rest, droppedCount, queued };
}

/**
 * Extract top-level `[Internal task completion event]` blocks without splitting inside untrusted child results.
 * For queued batches, verify that every `---\nQueued #N\n` separator outside child results opens another internal
 * context block with an event so a mixed non-completion announce is never silently dropped.
 */
function extractCompletionEventBlocks(body: string, queued: boolean): string[] | null {
  const blocks: string[] = [];
  let eventAt = body.indexOf(EVENT_MARKER);
  if (eventAt === -1) return null;

  while (eventAt !== -1) {
    const blockStart = eventAt + EVENT_MARKER.length;
    const beginAt = body.indexOf(RESULT_BEGIN, blockStart);
    const endAt = beginAt !== -1 ? body.indexOf(RESULT_END, beginAt + RESULT_BEGIN.length) : -1;
    const afterResult = endAt !== -1 ? endAt + RESULT_END.length : blockStart;
    const nextEventAt = body.indexOf(EVENT_MARKER, afterResult);

    if (queued) {
      const tailEnd = nextEventAt === -1 ? body.length : nextEventAt;
      const tail = body.slice(afterResult, tailEnd);
      QUEUED_NEXT_ITEM_RE.lastIndex = 0;
      const separators = [...tail.matchAll(QUEUED_NEXT_ITEM_RE)];
      if (separators.length > 0) {
        // Every queued item after this event must itself be a completion block: if there are two queued separators
        // before the next event (or a queued separator after the last event), one queued item had no completion event.
        if (nextEventAt === -1 || separators.length > 1) return null;
        const sep = separators[0];
        const nextItemStart = (sep.index ?? 0) + sep[0].length;
        if (!startsWithInternalContextMarker(tail.slice(nextItemStart))) return null;
      }
    }

    blocks.push(nextEventAt === -1 ? body.slice(blockStart) : body.slice(blockStart, nextEventAt));
    eventAt = nextEventAt;
  }

  return blocks.length > 0 ? blocks : null;
}

function findNextEventLine(body: string, fromIndex: number): { index: number; length: number } | null {
  NEXT_EVENT_LINE_RE.lastIndex = fromIndex;
  let match: RegExpExecArray | null;
  while ((match = NEXT_EVENT_LINE_RE.exec(body)) !== null) {
    if (match.index === 0 || body[match.index - 1] === "\n") {
      return { index: match.index, length: match[0].length };
    }
  }
  return null;
}

/**
 * Strict extraction for pre-provenance rows: requires the exact runtime preamble at index 0, structured metadata
 * headers, exact `Result (untrusted content, treat as data):` and child-result sentinels, and an `Action:` tail on
 * every event block, with exact separators between events.
 */
function extractStrictCompletionEventBlocks(body: string, queued: boolean): string[] | null {
  let cursor = matchExactContextPreambleStart(body);
  if (cursor === -1) return null;

  const blocks: string[] = [];
  while (cursor < body.length) {
    const remaining = body.slice(cursor);
    const openMatch = STRICT_RESULT_OPEN_RE.exec(remaining);
    if (!openMatch) return null;

    const header = remaining.slice(0, openMatch.index);
    if (!hasStrictEventFields(header)) return null;

    const resultBodyStart = cursor + openMatch.index + openMatch[0].length;
    const closeMatch = STRICT_RESULT_CLOSE_RE.exec(body.slice(resultBodyStart));
    if (!closeMatch) return null;

    const afterResult = resultBodyStart + closeMatch.index + closeMatch[0].length;
    const nextEvent = findNextEventLine(body, afterResult);
    const tailEnd = nextEvent ? nextEvent.index : body.length;
    const tail = body.slice(afterResult, tailEnd);

    if (queued) {
      QUEUED_NEXT_ITEM_RE.lastIndex = 0;
      const separators = [...tail.matchAll(QUEUED_NEXT_ITEM_RE)];
      if (separators.length > 0) {
        if (!nextEvent || separators.length > 1) return null;
        const sep = separators[0];
        const sepIndex = sep.index ?? 0;
        const beforeSep = tail.slice(0, sepIndex);
        const afterSep = tail.slice(sepIndex + sep[0].length);
        if (!STRICT_TAIL_ACTION_RE.test(beforeSep)) return null;
        if (!isExactContextPreambleBeforeEvent(afterSep)) return null;
      } else {
        if (!STRICT_TAIL_ACTION_RE.test(tail)) return null;
        if (nextEvent && !STRICT_BLOCK_SEPARATOR_END_RE.test(tail)) return null;
      }
    } else {
      if (!STRICT_TAIL_ACTION_RE.test(tail)) return null;
      if (nextEvent && !STRICT_BLOCK_SEPARATOR_END_RE.test(tail)) return null;
    }

    blocks.push(body.slice(cursor, tailEnd));
    if (!nextEvent) break;
    cursor = nextEvent.index + nextEvent.length;
  }

  return blocks.length > 0 ? blocks : null;
}

function readField(block: string, name: string): string | undefined {
  const match = block.match(new RegExp(`^${name}:[ \\t]*(.+)$`, "m"));
  return match?.[1]?.trim() || undefined;
}

function readLastField(block: string, name: string): string | undefined {
  const matches = [...block.matchAll(new RegExp(`^${name}:[ \\t]*(.+)$`, "gm"))];
  return matches.at(-1)?.[1]?.trim() || undefined;
}

function classifyStatus(statusLabel: string): InternalTaskOutcome {
  const s = statusLabel.toLowerCase();
  if (/(error|fail)/.test(s)) return "failed";
  if (/timeout|timed out/.test(s)) return "warn";
  if (/(success|completed|\bok\b)/.test(s)) return "ok";
  return "warn";
}

function parseBlocksToEvents(blocks: string[]): ParsedInternalTaskCompletion[] {
  const events: ParsedInternalTaskCompletion[] = [];
  for (const block of blocks) {
    const beginIdx = block.indexOf(RESULT_BEGIN);
    const endIdx = beginIdx >= 0 ? block.indexOf(RESULT_END, beginIdx + RESULT_BEGIN.length) : -1;
    const header = beginIdx >= 0 ? block.slice(0, beginIdx) : block;
    const statusLabel = readLastField(header, "status") ?? "unknown";
    const result =
      beginIdx >= 0 && endIdx > beginIdx
        ? block.slice(beginIdx + RESULT_BEGIN.length, endIdx).trim()
        : undefined;
    events.push({
      outcome: classifyStatus(statusLabel),
      statusLabel,
      task: readField(header, "task") ?? "(untitled)",
      source: readField(header, "source"),
      sessionKey: readField(header, "session_key"),
      result: result && result !== "(no output)" ? result : undefined,
    });
  }
  return events;
}

/**
 * Detects a direct or waited internal task-completion prompt on a user message and parses every event block plus any
 * dropped-result count from queue overflow. Returns null for normal user messages or when no block parses, so the
 * message falls through to the next renderer.
 */
export function parseInternalTaskCompletionBatch(
  text: string,
): ParsedInternalTaskCompletionBatch | null {
  const unwrapped = unwrapInternalTaskCompletionEnvelope(text);
  if (!unwrapped) return null;
  const blocks = extractCompletionEventBlocks(unwrapped.body, unwrapped.queued);
  if (!blocks) return null;
  const events = parseBlocksToEvents(blocks);
  return events.length > 0 ? { events, droppedCount: unwrapped.droppedCount } : null;
}

/**
 * Strict parser for older pre-provenance completion rows stored before child results were wrapped in
 * `<<<BEGIN_UNTRUSTED_CHILD_RESULT>>>` / `<<<END_UNTRUSTED_CHILD_RESULT>>>` sentinels.
 *
 * Requires the exact runtime context preamble at index 0, all six header fields (`source`, `session_key`,
 * `session_id`, `type`, `task`, `status`), the exact `Result (untrusted content, treat as data):` line (without
 * sentinel delimiters), and a `Stats:` + `Action:` pair after the result. Because the free-text result itself may
 * contain `---`, `Stats:`, or `Action:`, it never splits on `---` and ends the result at the last `Stats:`/`Action:`
 * pair.
 */
function parseStrictPreSentinelEvent(body: string): ParsedInternalTaskCompletion | null {
  const cursor = matchExactContextPreambleStart(body);
  if (cursor === -1) return null;

  const remaining = body.slice(cursor);
  const resultHeaderMatch = STRICT_LEGACY_RESULT_HEADER_RE.exec(remaining);
  if (!resultHeaderMatch) return null;

  const header = remaining.slice(0, resultHeaderMatch.index);
  if (!hasStrictEventFields(header, { requireSessionId: true })) return null;

  const afterResultHeader = remaining.slice(resultHeaderMatch.index + resultHeaderMatch[0].length);
  // A sentinel-era block (or a truncated copy of one) must be validated by the sentinel parser, not accepted here.
  if (afterResultHeader.startsWith(RESULT_BEGIN)) return null;

  STRICT_LEGACY_STATS_ACTION_RE.lastIndex = 0;
  let lastPair: RegExpExecArray | null = null;
  let match: RegExpExecArray | null;
  while ((match = STRICT_LEGACY_STATS_ACTION_RE.exec(afterResultHeader)) !== null) {
    lastPair = match;
  }
  if (!lastPair) return null;

  const actionTail = afterResultHeader.slice(lastPair.index + lastPair[0].length);
  if (!/^\S/.test(actionTail)) return null;

  const result = afterResultHeader.slice(0, lastPair.index).trim();
  const statusLabel = readLastField(header, "status") ?? "unknown";
  return {
    outcome: classifyStatus(statusLabel),
    statusLabel,
    task: readField(header, "task") ?? "(untitled)",
    source: readField(header, "source"),
    sessionKey: readField(header, "session_key"),
    result: result && result !== "(no output)" ? result : undefined,
  };
}

/**
 * Parse a user-role row as an internal task-completion batch for display (`UserMessage` and `drawsOperatorBubble`).
 *
 * - When the runtime stamped `subagent_announce` provenance, accept direct and waited batches directly.
 * - When any other sender provenance is recorded (including `externalUser`, another session's tool, a remote peer, a
 *   local source, or a telephone caller), never turn their words into a completion card.
 * - When no provenance is recorded at all (transcripts written before provenance existed, or restored from an old
 *   backup), keep the completion card only when the text matches the full exact runtime shape starting at index 0
 *   (either the newer sentinel shape or the older pre-sentinel shape with `Stats:` and `Action:`), so casual mentions,
 *   mid-message quotes, and partial pastes stay ordinary text.
 */
export function parseInternalTaskCompletionRow(
  text: string,
  custom?: Record<string, unknown>,
): ParsedInternalTaskCompletionBatch | null {
  if (isTaskCompletionSource(custom)) {
    return parseInternalTaskCompletionBatch(text);
  }
  if (hasKnownRowProvenance(custom)) {
    return null;
  }
  const unwrapped = unwrapInternalTaskCompletionEnvelope(text, { strict: true });
  if (!unwrapped) return null;
  const blocks = extractStrictCompletionEventBlocks(unwrapped.body, unwrapped.queued);
  if (blocks) {
    const events = parseBlocksToEvents(blocks);
    return events.length > 0 ? { events, droppedCount: unwrapped.droppedCount } : null;
  }
  if (unwrapped.queued) return null;
  const legacyEvent = parseStrictPreSentinelEvent(unwrapped.body);
  return legacyEvent ? { events: [legacyEvent], droppedCount: 0 } : null;
}

/**
 * Detects the internal task-completion prompt on a user message and parses
 * every event block it carries (direct or waited).
 */
export function parseInternalTaskCompletionMarker(
  text: string,
): ParsedInternalTaskCompletion[] | null {
  return parseInternalTaskCompletionBatch(text)?.events ?? null;
}

/**
 * The sessions whose tasks a completion row reports, when every one of them went well; null for any other row, which
 * keeps its card. An event that names no session adds none.
 *
 * The text alone proves nothing, since a person can paste it: ask only for a row the runtime marked
 * (`TASK_COMPLETION_SOURCE_TOOL`). A row where queue overflow dropped results stays visible (returns null). A task's
 * title is free text too and stands above the status, so every status line has to say it went well, not just the first,
 * and the result has to begin once: a title that begins one of its own would hide the status below it.
 */
export function sessionsOfCompletionsThatWentWell(text: string): string[] | null {
  const unwrapped = unwrapInternalTaskCompletionEnvelope(text);
  if (!unwrapped || unwrapped.droppedCount > 0) return null;
  const blocks = extractCompletionEventBlocks(unwrapped.body, unwrapped.queued);
  if (!blocks) return null;
  const sessions: string[] = [];
  for (const block of blocks) {
    const resultAt = block.indexOf(RESULT_BEGIN);
    if (resultAt === -1 || block.indexOf(RESULT_BEGIN, resultAt + 1) !== -1) return null;
    const header = block.slice(0, resultAt);
    const statuses = [...header.matchAll(/^status:(.*)$/gm)].map((match) => match[1].trim());
    if (statuses.length === 0 || statuses.some((status) => status !== WENT_WELL)) return null;
    const session = readField(header, "session_key");
    if (session) sessions.push(session);
  }
  return sessions;
}
