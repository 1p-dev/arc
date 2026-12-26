/**
 * Where a coding harness's turn came from, recorded when its prompt is
 * delivered and held while the turn runs, so the agent tools its session MCP
 * serves (`mcp-server/tools/session-agent-tools.ts`) judge the turn as an
 * agent's run judges its own (`agents/turn-origin.ts`): whether it is from
 * inside this installation (`teammate` start, pins) and whether it may reach
 * the operator's paired devices (`agents/tools/policy/operator-devices.ts`).
 *
 * The origin is read once from the message that starts the turn, as an
 * embedded run reads it (`readTurnOrigin`), by the two callers that deliver a
 * harness's prompt (`commands/agent.ts`, `auto-reply/reply/dispatch-acp.ts`).
 * It is held under the turn's run id (`holdRunTurnOrigin`) from the moment
 * the turn takes the session (`onTurnStart`) to the moment it gives it back
 * (`onTurnSettled`), and the session remembers which run is its current one.
 * Between turns, and for a turn nobody recorded (a `/acp steer`), the session
 * has no current run, and its MCP calls are judged as an unstamped turn:
 * outside. That is the fail-closed answer, never the operator's.
 *
 * Who may drive a harness is the harness rules' to say
 * (`agents/harness-permissions/drive.ts`, `harnessTurnOutsideRefusal`), with
 * the origin read here, at the two doors that deliver a harness's prompt.
 */

import { holdRunTurnOrigin, markRunFromOtherAgent, reportTurnFor } from "../../agents/turn-origin.js";
import { clearOperatorAnswerRunGate, operatorJoinedRun } from "../../channels/operator/operator-answer-run-gate.js";
import {
  type MessageOrigin,
  moreOutsideOrigin,
  type TurnOrigin,
  type TurnOriginUnverifiedReason,
  turnProvenanceStamp,
} from "../../sessions/message-origin.js";
import {
  readSessionLastTurnOrigin,
  readSessionLastTurnRecorded,
  readSessionOrigin,
  readSessionPreTurnStartLastTurn,
} from "../../sessions/session-origin.js";
import { scheduledJobsStamp } from "../../sessions/turn-scheduled-jobs.js";
import * as turnStartTranscript from "../../sessions/turn-start-transcript.js";
import type { TurnUseContext } from "../../sessions/turn-use-context.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import type { AcpRunTurnInput } from "./manager.types.js";
import { bindOperatorTurnReader } from "./operator-turn-slot.js";

/**
 * A harness session's current turn: its run and its origin, as the MCP door reads them, and whether its door found it
 * a person's own message in this chat (`isPersonsOwnChatTurn`), which the harness's pool reads (A-1127-11). Never true
 * between turns or for a turn nobody recorded.
 */
export type HarnessTurn = {
  runId?: string;
  origin: TurnOrigin;
  personsOwnChat?: true;
  /**
   * What the turn is for the accounts it may use (`sessions/turn-use-context.ts`), read by its door with the origin.
   * Absent between turns and for a turn nobody recorded: the pool then judges it unknown (from outside, fail closed).
   */
  useContext?: TurnUseContext;
};

const LAST_TURN_MEMORY_LIMIT = 4096;

const currentRunOfSession = resolveGlobalSingleton(Symbol.for("player-one.acp.harnessTurnRuns"), () => ({
  bySession: new Map<
    string,
    { runId: string; origin: TurnOrigin; personsOwnChat: boolean; useContext?: TurnUseContext }
  >(),
})).bySession;

const lastTurnOriginOfSession = resolveGlobalSingleton(Symbol.for("player-one.acp.harnessLastTurnOrigins"), () => ({
  bySession: new Map<string, TurnOrigin>(),
})).bySession;

const slotOf = (sessionKey: string): string => sessionKey.trim().toLowerCase();

function rememberLastTurnOrigin(slot: string, origin: TurnOrigin): void {
  lastTurnOriginOfSession.delete(slot);
  lastTurnOriginOfSession.set(slot, { ...origin });
  while (lastTurnOriginOfSession.size > LAST_TURN_MEMORY_LIMIT) {
    const oldest = lastTurnOriginOfSession.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    lastTurnOriginOfSession.delete(oldest);
  }
}

function unverifiedReasonForTranscriptCheck(
  status: Exclude<turnStartTranscript.TurnStartTranscriptCheck["status"], "matched">,
): TurnOriginUnverifiedReason {
  switch (status) {
    case "scan-cap-exceeded":
      return "turn-start-scan-cap";
    case "unreadable":
      return "unreadable-transcript";
    case "mismatched":
      return "turn-start-mismatch";
    case "missing":
      return "no-turn-start";
  }
}

function checkPersistedTurnStartLatest(sessionKey: string): turnStartTranscript.TurnStartTranscriptCheck {
  let readCheck: typeof turnStartTranscript.readSessionTurnStartCheck | undefined;
  try {
    readCheck =
      typeof turnStartTranscript.readSessionTurnStartCheck === "function"
        ? turnStartTranscript.readSessionTurnStartCheck
        : undefined;
  } catch {
    readCheck = undefined;
  }
  if (readCheck) {
    return readCheck(sessionKey);
  }
  try {
    return typeof turnStartTranscript.readSessionTurnStartIsLatest === "function" &&
      turnStartTranscript.readSessionTurnStartIsLatest(sessionKey)
      ? { status: "matched" }
      : { status: "mismatched" };
  } catch {
    return { status: "unreadable" };
  }
}

function verifyPersistedOperatorTurnStart(sessionKey: string): TurnOrigin {
  const check = checkPersistedTurnStartLatest(sessionKey);
  if (check.status === "matched") {
    return { origin: "operator", passedOn: true };
  }
  let predatesTurnStarts = false;
  if (check.status !== "scan-cap-exceeded") {
    try {
      predatesTurnStarts =
        typeof turnStartTranscript.readSessionPredatesTurnStarts === "function" &&
        turnStartTranscript.readSessionPredatesTurnStarts(sessionKey);
    } catch {
      predatesTurnStarts = false;
    }
  }
  if (predatesTurnStarts) {
    const ended = readSessionPreTurnStartLastTurn(sessionKey);
    return { ...turnProvenanceStamp({ ...ended, passedOn: true }), passedOn: true };
  }
  return { passedOn: true, unverifiedReason: unverifiedReasonForTranscriptCheck(check.status) };
}

function combineBetweenTurnsOrigin(
  rowOrigin: MessageOrigin | undefined,
  lastTurnOrigin: TurnOrigin | undefined,
  hasLastTurn: boolean,
): TurnOrigin {
  const stampedLast = lastTurnOrigin ? turnProvenanceStamp(lastTurnOrigin) : undefined;
  const lastOrigin = stampedLast?.origin;
  const lastUnproven =
    lastTurnOrigin?.unreadable === true ||
    lastTurnOrigin?.doorDefault === true ||
    lastTurnOrigin?.sessionRefused === true ||
    lastTurnOrigin?.unverifiedReason !== undefined;
  const marks = {
    ...(lastTurnOrigin?.unreadable ? { unreadable: true as const } : {}),
    ...(lastTurnOrigin?.doorDefault ? { doorDefault: true as const } : {}),
    ...(lastTurnOrigin?.sessionRefused ? { sessionRefused: true as const } : {}),
    ...(lastTurnOrigin?.unverifiedReason ? { unverifiedReason: lastTurnOrigin.unverifiedReason } : {}),
    ...(stampedLast ? scheduledJobsStamp(stampedLast) : {}),
  };

  if (!hasLastTurn) {
    return rowOrigin !== undefined ? { origin: rowOrigin, passedOn: true } : { passedOn: true };
  }
  // An "api" origin on either the session row or the latest turn must never be
  // weakened to another outside origin (e.g. "contact") or dropped to undefined,
  // because `outside-turn-gate` enforces the api allowlist even for sandboxed agents.
  if (rowOrigin === "api" || lastOrigin === "api") {
    return { origin: "api", passedOn: true, ...marks };
  }
  if (lastUnproven || lastOrigin === undefined || rowOrigin === undefined) {
    return { passedOn: true, ...marks };
  }
  const effective = moreOutsideOrigin(rowOrigin, lastOrigin);
  return effective !== undefined ? { origin: effective, passedOn: true, ...marks } : { passedOn: true, ...marks };
}

/**
 * Holds a harness turn's origin while it runs; the returned function lets it
 * go. A newer turn of the same session replaces an older one, and letting the
 * older go never clears the newer's.
 */
export function holdHarnessTurnOrigin(params: {
  sessionKey: string;
  runId: string;
  origin: TurnOrigin;
  personsOwnChat?: boolean;
  useContext?: TurnUseContext;
}): () => void {
  const runId = params.runId.trim();
  const slot = slotOf(params.sessionKey);
  if (!runId || !slot) {
    return () => {};
  }
  // The turn's origin alone: a reader's `messageOrigin` is the message's, not the turn's.
  // With the scheduled jobs it descends from, so what the harness sends on its session MCP carries them too.
  const origin: TurnOrigin = {
    ...turnProvenanceStamp(params.origin),
    passedOn: params.origin.passedOn,
    ...(params.origin.ownerAuthorityWithheld ? { ownerAuthorityWithheld: true as const } : {}),
  };
  const releaseRun = holdRunTurnOrigin(runId, origin, params.sessionKey, params.useContext);
  const lastOrigin: TurnOrigin = {
    ...origin,
    ...(params.origin.unreadable ? { unreadable: true as const } : {}),
    ...(params.origin.doorDefault ? { doorDefault: true as const } : {}),
    ...(params.origin.sessionRefused ? { sessionRefused: true as const } : {}),
    ...(params.origin.unverifiedReason ? { unverifiedReason: params.origin.unverifiedReason } : {}),
  };
  rememberLastTurnOrigin(slot, lastOrigin);
  if (params.origin.fromOtherAgent) {
    markRunFromOtherAgent(runId);
    // Left by an earlier turn under a run id the chat's turns share: the operator's word then is not one now.
    if (operatorJoinedRun(runId)) {
      clearOperatorAnswerRunGate(runId);
    }
  }
  const held = {
    runId,
    origin,
    personsOwnChat: params.personsOwnChat === true,
    ...(params.useContext ? { useContext: { ...params.useContext } } : {}),
  };
  currentRunOfSession.set(slot, held);
  return () => {
    releaseRun();
    if (currentRunOfSession.get(slot) === held) {
      currentRunOfSession.delete(slot);
    }
  };
}

/** The session's current turn, or an unstamped one (outside) when none is running. */
export function readHarnessTurnOrigin(sessionKey: string): HarnessTurn {
  const held = currentRunOfSession.get(slotOf(sessionKey));
  return held
    ? {
        runId: held.runId,
        origin: { ...held.origin },
        ...(held.personsOwnChat ? { personsOwnChat: true as const } : {}),
        ...(held.useContext ? { useContext: { ...held.useContext } } : {}),
      }
    : { origin: { passedOn: true } };
}

/**
 * The origin carried by a harness session's MCP tool call between turns, for
 * `outside-turn-gate` (`session-agent-tools.ts`, T-b491e53fd0ad): the durable
 * origin recorded when the harness session was started (`readSessionOrigin`),
 * narrowed by the session's active or latest turn (in-process via
 * `holdHarnessTurnOrigin`, or persisted `lastTurnStart` after a restart).
 *
 * - An operator-started harness whose turns are operator turns keeps
 *   `{ origin: "operator", passedOn: true }`, so it is not failed closed on a
 *   missing `runId`.
 * - An outside-started harness (origin `"api"`, `"direct"`, `"remote"`,
 *   `"contact"`, etc.) or one whose latest turn was outside carries that
 *   origin so `outside-turn-gate` judges it with `isOutsideTurnForGate` like
 *   any other turn — including refusing `"api"` non-allowlisted tools even on
 *   currently sandboxed agents.
 * - An unrecorded or unreadable session fails closed as outside.
 */
export function readHarnessBetweenTurnsOrigin(sessionKey: string): TurnOrigin {
  const slot = slotOf(sessionKey);
  const inProcessTurn = slot ? (currentRunOfSession.get(slot)?.origin ?? lastTurnOriginOfSession.get(slot)) : undefined;
  let rowOrigin: MessageOrigin | undefined;
  try {
    rowOrigin = readSessionOrigin(sessionKey);
  } catch {
    return {
      ...(inProcessTurn?.origin === "api" ? { origin: "api" as const } : {}),
      passedOn: true,
      unreadable: true,
    };
  }
  if (inProcessTurn !== undefined) {
    return combineBetweenTurnsOrigin(rowOrigin, inProcessTurn, true);
  }
  let persistedRecorded = false;
  let persistedOrigin: MessageOrigin | undefined;
  try {
    persistedRecorded = readSessionLastTurnRecorded(sessionKey);
    if (persistedRecorded) {
      persistedOrigin = readSessionLastTurnOrigin(sessionKey);
    }
  } catch {
    return {
      ...(rowOrigin === "api" ? { origin: "api" as const } : {}),
      passedOn: true,
      unreadable: true,
    };
  }
  if (!persistedRecorded) {
    return combineBetweenTurnsOrigin(rowOrigin, undefined, false);
  }
  const persistedTurn: TurnOrigin =
    persistedOrigin === "operator"
      ? verifyPersistedOperatorTurnStart(sessionKey)
      : { ...(persistedOrigin ? { origin: persistedOrigin } : {}), passedOn: true };
  return combineBetweenTurnsOrigin(rowOrigin, persistedTurn, true);
}

/**
 * The turn a harness session's report to its starter (`manager_respond`) and its own `teammate` sends speak from:
 * the report on its work the runtime gives any session (`reportTurnFor`, `agents/turn-origin.ts`), with its current
 * turn's run, else its latest run, ended in this process, and never wider than its session's own record. A harness
 * an outside turn started reports as outside, whatever its last turn held (the #176 re-check, Bram 13:44), and the
 * parent-stream relay (`acp-spawn-parent-stream.ts`) gives the same answer. Only these read it: the other tools a
 * harness is served between turns still judge it outside (`readHarnessTurnOrigin`).
 */
export function readHarnessReportTurn(sessionKey: string): HarnessTurn {
  const current = readHarnessTurnOrigin(sessionKey);
  return {
    ...(current.runId ? { runId: current.runId } : {}),
    origin: reportTurnFor({ ...(current.runId ? { runId: current.runId } : {}), sessionKey }),
  };
}

/**
 * A turn's input with its origin held from the moment it takes the session to
 * the moment it gives it back, around whatever hooks the caller set.
 */
export function withHarnessTurnOrigin(
  input: AcpRunTurnInput,
  origin: TurnOrigin,
  facts: { personsOwnChat?: boolean; useContext?: TurnUseContext } = {},
): AcpRunTurnInput {
  let release: (() => void) | undefined;
  return {
    ...input,
    ...(facts.personsOwnChat ? { ownChatTurn: true } : {}),
    onTurnStart: async () => {
      release?.();
      release = holdHarnessTurnOrigin({
        sessionKey: input.sessionKey,
        runId: input.requestId,
        origin,
        ...(facts.personsOwnChat ? { personsOwnChat: true } : {}),
        ...(facts.useContext ? { useContext: facts.useContext } : {}),
      });
      await input.onTurnStart?.();
    },
    onTurnSettled: async (outcome) => {
      release?.();
      release = undefined;
      await input.onTurnSettled?.(outcome);
    },
  };
}

export function resetHarnessTurnOriginsForTests(): void {
  currentRunOfSession.clear();
  lastTurnOriginOfSession.clear();
}

// The start route reads whether a session's running turn is the operator's own through this slot (it words a
// sign-in's refusal for the operator only): a held turn whose origin is the operator's, not passed on, and verified.
bindOperatorTurnReader((sessionKey) => {
  const { origin } = readHarnessTurnOrigin(sessionKey);
  return origin.origin === "operator" && origin.passedOn === false && !origin.unverifiedReason;
});
