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
 * NOBODY OUTSIDE DRIVES A HARNESS. A harness runs on the host with full
 * access to its folder, so a turn whose origin may not reach the operator's
 * own machines may not give it work either: a contact's, another instance's
 * (an outside harness on an API key included) and an unstamped one are
 * refused here, however they reached the session, before the harness sees
 * them (`harnessTurnOutsideRefusal`). The line is the paired-device rule's
 * (`originReachesOperatorDevices`): the operator's own turns and this
 * installation's own hooks, scheduled jobs and API clients (the local CLI's
 * `agentCommand` among them) pass, since the operator set each of them up.
 * This is the floor every door meets; a teammate message is held to the
 * stricter rule a start is (only a turn from inside), and its sender is told
 * at the send itself (`agents/team-chat/harness-target.ts`).
 */

import { holdRunTurnOrigin } from "../../agents/turn-origin.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { originReachesOperatorDevices, originStamp, type TurnOrigin } from "../../sessions/message-origin.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import type { AcpRunTurnInput } from "./manager.types.js";

const log = createSubsystemLogger("acp");

/** A harness session's current turn: its run and its origin, as the MCP door reads them. */
export type HarnessTurn = { runId?: string; origin: TurnOrigin };

const currentRunOfSession = resolveGlobalSingleton(Symbol.for("player-one.acp.harnessTurnRuns"), () => ({
  bySession: new Map<string, { runId: string; origin: TurnOrigin }>(),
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
  const origin: TurnOrigin = { ...originStamp(params.origin.origin), passedOn: params.origin.passedOn };
  const releaseRun = holdRunTurnOrigin(runId, origin, params.sessionKey);
  const held = { runId, origin };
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
  return held ? { runId: held.runId, origin: { ...held.origin } } : { origin: { passedOn: true } };
}

/**
 * The refusal for a turn that may not drive a harness, or undefined when it
 * may (`originReachesOperatorDevices`). Logged once here, where the turn is
 * refused.
 */
export function harnessTurnOutsideRefusal(sessionKey: string, origin: TurnOrigin): string | undefined {
  if (originReachesOperatorDevices(origin.origin)) {
    return undefined;
  }
  log.info(
    `evt=harness-turn-refused reason=outside origin=${origin.origin ?? "none"} passedOn=${origin.passedOn} session=${sessionKey}`,
  );
  return (
    "A coding harness runs on this machine with full access to its folder, so only the operator's own turns and " +
    "this installation's own jobs, hooks and API clients may give it work. This message came from somebody " +
    "outside, so the harness was not given it."
  );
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
}
