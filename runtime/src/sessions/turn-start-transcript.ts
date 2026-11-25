/**
 * WHICH TURN IS THE SESSION'S LATEST, after a restart (PR #205 round 3, P2; T-inside-rule).
 *
 * Every embedded run mints a turn-start id as it starts (`agents/pi-embedded-runner/run.ts`, `randomUUID`), writes it
 * on the session's row with the turn's origin (`lastTurnStart.turnStartId`, `persistSessionTurnStart`), and stamps it
 * on every user-role message the run persists to the transcript (`playerOneTurnStart`,
 * `agents/session-tool-result-guard-wrapper.ts`). After a restart the process remembers no turn, so a system entry (a
 * lock grant, a restart resume) continues what the row's start records only when the transcript's latest stamped
 * message carries the same id. Any other answer (no id on the row, none in the transcript, a different one, a
 * transcript that will not read) gives no origin, so the entry is outside.
 *
 * So a failed start write fails closed by itself: the turn still runs and stamps its own id on its messages, while
 * the row keeps the earlier turn's id, and the two no longer match.
 *
 * NOBODY BUT THE RUNTIME WRITES THE ID. It is minted by the run, never taken from a caller, and it is a field on the
 * persisted message record, which the runtime sets over anything already there. A message's text is content inside
 * that record: a body that spells the field out is a string, never the field.
 */

import crypto from "node:crypto";
import { loadConfig } from "../config/config.js";
import { resolveSessionFilePath, resolveSessionFilePathOptions, resolveStorePath } from "../config/sessions/paths.js";
import { resolveSessionEntryByKey } from "../config/sessions/store.js";
import { parseAgentSessionKey } from "./session-key-utils.js";
import { readTranscriptTailText } from "./transcript-tail-text.js";
import { latestTurnStartIdOfTranscriptText, turnStartIdOfSessionRow } from "./turn-start-stamp.js";

/** The session's row and its transcript's tail text, as the two reads below take them. Throws as the store throws. */
function readRowAndTail(
  sessionKey: string,
): { entry: Record<string, unknown> | undefined; tail: string | undefined } | undefined {
  const agentId = parseAgentSessionKey(sessionKey)?.agentId;
  if (!agentId) {
    return undefined;
  }
  const storePath = resolveStorePath(loadConfig().session?.store, { agentId });
  const entry = resolveSessionEntryByKey(storePath, sessionKey)?.entry as Record<string, unknown> | undefined;
  const sessionId = typeof entry?.sessionId === "string" ? entry.sessionId : undefined;
  if (!sessionId) {
    return { entry, tail: undefined };
  }
  const transcriptPath = resolveSessionFilePath(
    sessionId,
    entry as { sessionFile?: string },
    resolveSessionFilePathOptions({ agentId, storePath }),
  );
  return { entry, tail: readTranscriptTailText(transcriptPath) };
}

/**
 * Whether the start a session's row records is its transcript's latest turn: the same turn-start id on both. False
 * for anything else, a row or transcript that will not read included. Never throws.
 */
export function readSessionTurnStartIsLatest(sessionKey: string): boolean {
  try {
    const read = readRowAndTail(sessionKey);
    const rowId = turnStartIdOfSessionRow(read?.entry);
    if (!rowId || read?.tail === undefined) {
      return false;
    }
    return latestTurnStartIdOfTranscriptText(read.tail) === rowId;
  } catch {
    return false;
  }
}

/**
 * Whether a session predates turn starts: its row records no turn start at all, and its transcript, which reads,
 * holds no message stamped with one. No build that writes them has run a turn in it, since such a build records the
 * start on the row before the turn runs and stamps every user message it persists. Its latest turn is then the one the
 * row's `lastTurn` records, as it was before turn starts existed (the roll of #208: an operator's chat woken by its own
 * exec's completion was refused, 25 Nov 2026). False for anything else, a row or transcript that will not read
 * included. Never throws.
 */
export function readSessionPredatesTurnStarts(sessionKey: string): boolean {
  try {
    const read = readRowAndTail(sessionKey);
    if (!read?.entry || read.entry.lastTurnStart !== undefined || read.tail === undefined) {
      return false;
    }
    return latestTurnStartIdOfTranscriptText(read.tail) === undefined;
  } catch {
    return false;
  }
}

/**
 * The turn-start id a run writes on the row (`persistSessionTurnStart`) and on the messages it persists: a new one,
 * minted here, for a turn that starts; and for a run that RESUMES a failed turn whose message is already in the
 * transcript (`resumeFailedTurn`, a fallback retry or a restart's resume), the id that message carries, so the row's
 * start and the transcript's latest turn still agree after a second restart (T-inside-rule, item 17). A transcript
 * that names none, or will not read, gets a new id, which matches nothing: the next restart reads no origin.
 */
export function turnStartIdForRun(
  run: { resumeFailedTurn?: boolean; sessionFile?: string },
  deps: { mint: () => string; readTail?: (transcriptPath: string) => string | undefined } = {
    mint: () => crypto.randomUUID(),
  },
): string {
  if (run.resumeFailedTurn === true && run.sessionFile) {
    const tail = (deps.readTail ?? readTranscriptTailText)(run.sessionFile);
    const resumed = tail === undefined ? undefined : latestTurnStartIdOfTranscriptText(tail);
    if (resumed) {
      return resumed;
    }
  }
  return deps.mint();
}
