import { listOpenOperatorQuestionsDeliveredTo } from "../channels/operator/registry.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { normalizeInputProvenance, readFlowInputSource } from "../sessions/input-provenance.js";
import { readSessionLastTurnOrigin } from "../sessions/session-origin.js";
import { isTypedSystemEntry } from "../sessions/system-entry-reader.js";
import { readMidTurnInputProvenance } from "../sessions/transcript-records.js";
import { readTranscriptTailBranch } from "../sessions/transcript-tail-branch.js";
import { TURN_START_MESSAGE_FIELD } from "../sessions/turn-start-stamp.js";
import { readSessionTurnStartIsLatest } from "../sessions/turn-start-transcript.js";
import { appendSystemEntry } from "./system-entry.js";

/**
 * One line in a chat whose turn a restart cut short while the operator's own
 * message was being handled, when questions from other chats wait there.
 *
 * That message may have been the answer to one. The turn that would have
 * passed it on is gone, and the turn the start resumes is not the operator's,
 * so it may not (`channels/operator/operator-answer-run-gate.ts`): the
 * question stays open until the operator answers again.
 */

const log = createSubsystemLogger("active-runs");

/** The chat UI shows a `system-notice` from this source as a quiet strip (`ui/src/lib/system-entry-visibility.ts`). */
export const QUESTION_OPEN_NOTICE_SOURCE = "operator-question-open";

const MAX_NAMED = 3;
const MAX_QUESTION = 160;

type Entry = { timestamp?: unknown; type?: unknown; message?: unknown; details?: unknown };

/** The start id of the turn an entry belongs to, on the entries that carry one (`sessions/turn-start-stamp.ts`). */
function turnStartIdOf(entry: Entry): string | undefined {
  const carrier = (entry.type === "message" ? entry.message : entry.details) as Record<string, unknown> | undefined;
  const id = carrier?.[TURN_START_MESSAGE_FIELD];
  return typeof id === "string" && id ? id : undefined;
}

/** Whether an entry is words the operator typed: a turn's own message, or one that joined it. */
function isOperatorsWords(entry: Entry, turnIsOperators: boolean): boolean {
  const joined = readMidTurnInputProvenance(entry);
  if (joined) {
    return joined.kind === "external_user" && joined.origin === "operator";
  }
  const message = entry.type === "message" ? (entry.message as { role?: unknown; provenance?: unknown }) : undefined;
  if (!turnIsOperators || message?.role !== "user" || isTypedSystemEntry(message)) {
    return false;
  }
  const provenance = normalizeInputProvenance(message.provenance);
  return (!provenance || provenance.kind === "external_user") && !readFlowInputSource(provenance);
}

/** When the operator last wrote in the transcript's latest turn; undefined when they did not, or it can't be read. */
function operatorWroteAt(sessionKey: string, transcriptPath: string): number | undefined {
  const turnIsOperators =
    readSessionLastTurnOrigin(sessionKey) === "operator" && readSessionTurnStartIsLatest(sessionKey);
  let latestTurn: string | undefined;
  let wroteAt: number | undefined;
  readTranscriptTailBranch({
    transcriptPath,
    maxEntries: Number.POSITIVE_INFINITY,
    stopWhen: (entry: Entry) => {
      const turn = turnStartIdOf(entry);
      if (!turn) {
        return false;
      }
      latestTurn ??= turn;
      if (turn !== latestTurn) {
        return true;
      }
      if (!isOperatorsWords(entry, turnIsOperators)) {
        return false;
      }
      wroteAt = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : undefined;
      return true;
    },
  });
  return wroteAt;
}

function quoted(question: string): string {
  const line = question.trim().replace(/\s+/g, " ");
  return `“${line.length > MAX_QUESTION ? `${line.slice(0, MAX_QUESTION - 1)}…` : line}”`;
}

/** Says only what is known: the message that was cut off may have been an answer, or about something else. */
export function composeQuestionOpenNotice(questions: readonly string[]): string {
  const cutOff = "Arc restarted while your last message was being handled, and";
  if (questions.length === 1) {
    return `${cutOff} this question is still open: ${quoted(questions[0] ?? "")}. If you had answered it, please answer again, here or in the Inbox.`;
  }
  const named = questions.slice(0, MAX_NAMED).map(quoted).join(", ");
  const more = questions.length > MAX_NAMED ? ` and ${questions.length - MAX_NAMED} more` : "";
  return `${cutOff} these questions are still open: ${named}${more}. If you had answered one of them, please answer again, here or in the Inbox.`;
}

/** Never throws: a notice is no reason to fail the start's recovery. */
export function noticeQuestionsOpenAfterRestart(run: {
  sessionKey: string;
  runId: string;
  transcriptPath: string | null;
}): void {
  try {
    const open = run.transcriptPath ? listOpenOperatorQuestionsDeliveredTo(run.sessionKey) : [];
    if (!run.transcriptPath || open.length === 0) {
      return;
    }
    const wroteAt = operatorWroteAt(run.sessionKey, run.transcriptPath);
    const waiting = wroteAt === undefined ? [] : open.filter((request) => Date.parse(request.createdAt) <= wroteAt);
    if (waiting.length === 0) {
      return;
    }
    const written = appendSystemEntry({
      sessionKey: run.sessionKey,
      type: "system-notice",
      severity: "info",
      text: composeQuestionOpenNotice(waiting.map((request) => request.question)),
      data: { source: QUESTION_OPEN_NOTICE_SOURCE, requestIds: waiting.map((request) => request.id) },
      idempotencyKey: `${QUESTION_OPEN_NOTICE_SOURCE}:${run.runId}`,
    });
    log.info(`evt=question-open-after-restart session=${run.sessionKey} open=${waiting.length} written=${written.ok}`);
  } catch (error) {
    log.warn(`evt=question-open-after-restart-failed session=${run.sessionKey}: ${String(error)}`);
  }
}
