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

import { holdRunTurnOrigin, reportTurnFor } from "../../agents/turn-origin.js";
import { type TurnOrigin, turnProvenanceStamp } from "../../sessions/message-origin.js";
import type { TurnUseContext } from "../../sessions/turn-use-context.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import type { AcpRunTurnInput } from "./manager.types.js";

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

const currentRunOfSession = resolveGlobalSingleton(Symbol.for("player-one.acp.harnessTurnRuns"), () => ({
  bySession: new Map<
    string,
    { runId: string; origin: TurnOrigin; personsOwnChat: boolean; useContext?: TurnUseContext }
  >(),
})).bySession;

const slotOf = (sessionKey: string): string => sessionKey.trim().toLowerCase();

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
  const origin: TurnOrigin = { ...turnProvenanceStamp(params.origin), passedOn: params.origin.passedOn };
  const releaseRun = holdRunTurnOrigin(runId, origin, params.sessionKey, params.useContext);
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
}
