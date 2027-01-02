/**
 * When a claim granted from the queue starts to count: as its session's turn starts, not at the grant (`decide.ts`,
 * `GRANT_START_LIMIT_MS`). A session that is in a turn already has started, so its time runs from the grant, however
 * long the command it is waiting for. Otherwise two things show the turn, and the first of them starts the time:
 *
 * - the grant's own entry is written into the chat, by the turn it opened or the running one it joined;
 * - a turn of the session starts. A coding harness reads the grant in its prompt, so nothing else shows it there. Its
 *   turn is announced before it waits for a machine seat or a computer's stream place, which an agent with a seat
 *   setting cannot read the grant without: neither sign starts it until the seat is held (`isHarnessSeatPending`),
 *   and `startSeatedGrants` starts it then.
 */

import { isHarnessSeatPending } from "../acp/harness-seat.js";
import { getAgentRunContext, onAgentEvent } from "../infra/agent-events.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { onSessionTranscriptUpdate } from "../sessions/transcript-events.js";
import { startClaim } from "./decide.js";
import { lockGrantClaimIdFromMessage, lockPassedOverDelivery } from "./notice.js";
import { lockServiceState as state } from "./service-state.js";
import { changeResource, listUnstartedGrants, readLockRow } from "./store.js";
import type { LockRow } from "./types.js";

const log = createSubsystemLogger("locks");

/** Far more turns than run at once; a run whose end was never announced goes with the oldest. */
const REMEMBERED_RUNS = 2_048;

/** Whether the session is in a turn now, as this process saw it start and not end. */
export function sessionIsInTurn(sessionKey: string): boolean {
  const key = sessionKey.toLowerCase();
  return [...state.runningTurns.values()].includes(key);
}

function noteTurn(runId: string, sessionKey: string): void {
  state.runningTurns.delete(runId);
  state.runningTurns.set(runId, sessionKey.toLowerCase());
  if (state.runningTurns.size > REMEMBERED_RUNS) {
    state.runningTurns.delete(state.runningTurns.keys().next().value ?? "");
  }
}

let afterSeatedStart: (() => Promise<void>) | undefined;

/** Start the claim's time, if it is granted and has not started. True when it was started here. */
export async function startGrantedClaim(claimId: string): Promise<boolean> {
  const claim = readLockRow(claimId);
  // A coding agent that waits for its machine seat cannot read the grant yet: its time starts with the seat.
  if (
    claim?.state !== "held" ||
    claim.startBy === undefined ||
    isHarnessSeatPending(claim.sessionKey, claim.resource)
  ) {
    return false;
  }
  const now = state.deps.now();
  return await changeResource(claim.resource, (rows) => {
    // Read again under the change: the lock may have gone to the next in line since.
    const own = rows.find((row) => row.id === claimId && row.state === "held" && row.startBy !== undefined);
    return { write: { update: own ? [startClaim(own, now)] : [] }, result: own !== undefined };
  });
}

/** The session has its machine seat and its stream place: start the grants it was waiting to read. */
export async function startSeatedGrants(sessionKey: string): Promise<void> {
  try {
    for (const claim of listUnstartedGrants(sessionKey)) {
      if (await startGrantedClaim(claim.id)) {
        await afterSeatedStart?.();
      }
    }
  } catch (error) {
    log.warn(`evt=lock-grant-start-failed error=${String(error)}`);
  }
}

/**
 * The grant reached the chat just as the lock went to the next in line: every check before it still saw the claim held.
 * The session has read that the lock is its own, so it is told that it is not.
 */
async function correctPassedOver(claim: LockRow): Promise<void> {
  await state.deps.deliver(lockPassedOverDelivery(claim));
  log.info(`evt=lock-grant-corrected resource=${claim.resource} claim=${claim.id}`);
}

/** Follow the two signs until the returned function is called. `changed` runs after a claim's time has started. */
export function watchGrantStarts(changed: () => Promise<void>): () => void {
  afterSeatedStart = changed;
  const run = (work: () => Promise<boolean>) => {
    void work()
      .then((started) => (started ? changed() : undefined))
      .catch((error: unknown) => log.warn(`evt=lock-grant-start-failed error=${String(error)}`));
  };
  const stopTranscript = onSessionTranscriptUpdate(({ message }) => {
    const claimId = lockGrantClaimIdFromMessage(message);
    if (!claimId) {
      return;
    }
    run(async () => {
      const started = await startGrantedClaim(claimId);
      const claim = started ? undefined : readLockRow(claimId);
      if (claim?.state === "waiting" && claim.passedOver) {
        await correctPassedOver(claim);
      }
      return started;
    });
  });
  const stopTurns = onAgentEvent((event) => {
    if (event.stream !== "lifecycle") {
      return;
    }
    const { phase, fallbackPending } = event.data;
    if (phase === "end" || (phase === "error" && fallbackPending !== true)) {
      state.runningTurns.delete(event.runId);
    }
    if (phase !== "start") {
      return;
    }
    const sessionKey = event.sessionKey ?? getAgentRunContext(event.runId)?.sessionKey;
    if (!sessionKey) {
      return;
    }
    noteTurn(event.runId, sessionKey);
    run(async () => {
      let started = false;
      for (const claim of listUnstartedGrants(sessionKey)) {
        started = (await startGrantedClaim(claim.id)) || started;
      }
      return started;
    });
  });
  return () => {
    stopTranscript();
    stopTurns();
    state.runningTurns.clear();
    afterSeatedStart = undefined;
  };
}
