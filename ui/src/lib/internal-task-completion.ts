/**
 * The runtime's internal task-completion event, as the chat reads it: a helper finished, and the runtime puts a
 * user-role row into the chat that started it, telling the agent there to pass the result on. The row's text is for the
 * model; `InternalTaskCompletionCard` draws it as the helper's message.
 *
 * The words are the runtime's (`runtime/src/agents/internal-events.ts` and `subagent-announce-queue.ts`). A spelling
 * this build does not know costs only the fold: the row then keeps its card.
 */
import { startsWithInternalContextMarker } from "@/lib/internal-context-marker";

const EVENT_MARKER = "[Internal task completion event]";
const RESULT_BEGIN = "<<<BEGIN_UNTRUSTED_CHILD_RESULT>>>";
const RESULT_END = "<<<END_UNTRUSTED_CHILD_RESULT>>>";

/** The provenance the runtime stores on every completion row (`provenance.sourceTool`), never on what a person sent. */
export const TASK_COMPLETION_SOURCE_TOOL = "subagent_announce";

/** The only status a completion that went well carries. */
const WENT_WELL = "completed successfully";

/**
 * What the runtime puts before completions that waited for a busy agent. A note about results it had to drop comes
 * between the title and the first item, so such a row does not match, and stays in view.
 */
const QUEUED_HEADER = /^\s*\[Queued announce messages while agent was busy\]\s+---\s+Queued #1\s+/;

export type InternalTaskOutcome = "ok" | "failed" | "warn";

export interface ParsedInternalTaskCompletion {
  outcome: InternalTaskOutcome;
  statusLabel: string;
  task: string;
  source?: string;
  sessionKey?: string;
  result?: string;
}

function readField(block: string, name: string): string | undefined {
  const match = block.match(new RegExp(`^${name}:[ \\t]*(.+)$`, "m"));
  return match?.[1]?.trim() || undefined;
}

function classifyStatus(statusLabel: string): InternalTaskOutcome {
  const s = statusLabel.toLowerCase();
  if (/(error|fail)/.test(s)) return "failed";
  if (/timeout/.test(s)) return "warn";
  if (/(success|completed|\bok\b)/.test(s)) return "ok";
  return "warn";
}

/**
 * Detects the internal task-completion prompt on a user message and parses
 * every event block it carries (multiple events are joined with `---`).
 * Returns null for normal user messages or when no block parses, so the
 * message falls through to the next renderer (team-chat card via provenance).
 */
export function parseInternalTaskCompletionMarker(
  text: string,
): ParsedInternalTaskCompletion[] | null {
  if (!startsWithInternalContextMarker(text)) return null;
  const events: ParsedInternalTaskCompletion[] = [];
  const parts = text.split(EVENT_MARKER).slice(1);
  for (const block of parts) {
    const statusLabel = readField(block, "status") ?? "unknown";
    const beginIdx = block.indexOf(RESULT_BEGIN);
    const endIdx = block.indexOf(RESULT_END);
    const result =
      beginIdx >= 0 && endIdx > beginIdx
        ? block.slice(beginIdx + RESULT_BEGIN.length, endIdx).trim()
        : undefined;
    events.push({
      outcome: classifyStatus(statusLabel),
      statusLabel,
      task: readField(block, "task") ?? "(untitled)",
      source: readField(block, "source"),
      sessionKey: readField(block, "session_key"),
      result: result && result !== "(no output)" ? result : undefined,
    });
  }
  return events.length > 0 ? events : null;
}

/**
 * The sessions whose tasks a completion row reports, when every one of them went well; null for any other row, which
 * keeps its card. An event that names no session adds none.
 *
 * The text alone proves nothing, since a person can paste it: ask only for a row the runtime marked
 * (`TASK_COMPLETION_SOURCE_TOOL`). A task's title is free text too and stands above the status, so every status line
 * has to say it went well, not just the first, and the result has to begin once: a title that begins one of its own
 * would hide the status below it.
 */
export function sessionsOfCompletionsThatWentWell(text: string): string[] | null {
  if (!startsWithInternalContextMarker(text.replace(QUEUED_HEADER, ""))) return null;
  const blocks = text.split(EVENT_MARKER).slice(1);
  if (blocks.length === 0) return null;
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
