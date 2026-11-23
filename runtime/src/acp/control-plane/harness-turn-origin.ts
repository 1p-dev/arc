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

import { holdRunTurnOrigin } from "../../agents/turn-origin.js";
import { type TurnOrigin, turnProvenanceStamp } from "../../sessions/message-origin.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import type { AcpRunTurnInput } from "./manager.types.js";

/** A harness session's current turn: its run and its origin, as the MCP door reads them. */
export type HarnessTurn = { runId?: string; origin: TurnOrigin };

const currentRunOfSession = resolveGlobalSingleton(Symbol.for("player-one.acp.harnessTurnRuns"), () => ({
  bySession: new Map<string, { runId: string; origin: TurnOrigin }>(),
})).bySession;

/** The origin of each session's last turn that settled, for a report it sends between turns (`readHarnessReportTurn`). */
const lastSettledOfSession = resolveGlobalSingleton(Symbol.for("player-one.acp.harnessTurnLastSettled"), () => ({
  bySession: new Map<string, TurnOrigin>(),
})).bySession;

const slotOf = (sessionKey: string): string => sessionKey.trim().toLowerCase();

/**
 * Holds a harness turn's origin while it runs; the returned function lets it
 * go. A newer turn of the same session replaces an older one, and letting the
 * older go never clears the newer's.
 */
export function holdHarnessTurnOrigin(params: { sessionKey: string; runId: string; origin: TurnOrigin }): () => void {
  const runId = params.runId.trim();
  const slot = slotOf(params.sessionKey);
  if (!runId || !slot) {
    return () => {};
  }
  // The turn's origin alone: a reader's `messageOrigin` is the message's, not the turn's.
  // With the scheduled jobs it descends from, so what the harness sends on its session MCP carries them too.
  const origin: TurnOrigin = { ...turnProvenanceStamp(params.origin), passedOn: params.origin.passedOn };
  const releaseRun = holdRunTurnOrigin(runId, origin, params.sessionKey);
  const held = { runId, origin };
  currentRunOfSession.set(slot, held);
  return () => {
    releaseRun();
    if (currentRunOfSession.get(slot) === held) {
      currentRunOfSession.delete(slot);
      lastSettledOfSession.set(slot, origin);
    }
  };
}

/** The session's current turn, or an unstamped one (outside) when none is running. */
export function readHarnessTurnOrigin(sessionKey: string): HarnessTurn {
  const held = currentRunOfSession.get(slotOf(sessionKey));
  return held ? { runId: held.runId, origin: { ...held.origin } } : { origin: { passedOn: true } };
}

/**
 * The turn a harness session's report to its starter (`manager_respond`) speaks
 * from: its current turn, else, between turns, its last settled turn's origin,
 * passed on. A harness that reports after its turn ended (a background command
 * finished, its own follow-up) is still carrying on the work that turn gave
 * it, as the runtime's own entry in a session continues its last turn
 * (`sessions/message-origin.ts`, `resolveTurnOrigin`). Before, it reported as
 * outside, and its manager could not answer, message or stop it from the turn
 * the report woke (23 Nov 2026). Only the report reads this: the tools a
 * harness is served between turns still judge it outside
 * (`readHarnessTurnOrigin`). A session no turn of this process settled, a
 * restart included, has none and reports as outside.
 */
export function readHarnessReportTurn(sessionKey: string): TurnOrigin {
  const current = readHarnessTurnOrigin(sessionKey);
  if (current.runId) {
    return current.origin;
  }
  const last = lastSettledOfSession.get(slotOf(sessionKey));
  return last ? { ...last, passedOn: true } : current.origin;
}

/** Forgets a session's last settled turn: its session ended, or a test is done. */
export function forgetHarnessReportTurn(sessionKey: string): void {
  lastSettledOfSession.delete(slotOf(sessionKey));
}

/**
 * A turn's input with its origin held from the moment it takes the session to
 * the moment it gives it back, around whatever hooks the caller set.
 */
export function withHarnessTurnOrigin(input: AcpRunTurnInput, origin: TurnOrigin): AcpRunTurnInput {
  let release: (() => void) | undefined;
  return {
    ...input,
    onTurnStart: async () => {
      release?.();
      release = holdHarnessTurnOrigin({ sessionKey: input.sessionKey, runId: input.requestId, origin });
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
  lastSettledOfSession.clear();
}
