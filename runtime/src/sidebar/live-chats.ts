import type { DatabaseSync } from "node:sqlite";
import { getAcpSessionManager } from "../acp/control-plane/manager.js";
import { QUEUED_RUNS } from "../agents/pi-embedded-runner/queued-runs.js";
import { listActiveEmbeddedRuns, WAITING_TURNS } from "../agents/pi-embedded-runner/runs.js";
import { waitingSessions as waitingForComputer } from "../agents/session-input/computer-wait.js";
import { timerState as cooldownTimers } from "../gateway/session-cooldown-wake.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { getTurnBudgetSnapshot } from "../process/turn-budget.js";
import { normalizeSessionKey } from "../sessions/session-key-utils.js";

/**
 * The chats that are at work now: a turn is running, waits to start or to be
 * tried again, or waits for an account's limit to reset or for its computer to
 * connect.
 *
 * Read from what this process holds and never from a chat's stored status: a
 * stored `running` can outlive a restart, and `done` only says that the last
 * turn ended. Each source is as long as the work going on, not as the number of
 * chats, so it can be read for every page of the chat list.
 */
export function listChatsAtWork(db: DatabaseSync = getPlayerOneDb(), nowMs: number = Date.now()): string[] {
  const acp = getAcpSessionManager();
  // Messages kept back until an account's limit resets or an outage ends (0 = no known reset).
  const parked = db
    .prepare(
      `SELECT DISTINCT session_key AS key
         FROM session_input_queue
        WHERE available_at > ? AND cooldown_until IS NOT NULL`,
    )
    .all(nowMs) as Array<{ key: string }>;
  const keys = [
    ...listActiveEmbeddedRuns().map((run) => run.sessionKey),
    ...[...WAITING_TURNS.values()].map((turn) => turn.sessionKey),
    ...[...QUEUED_RUNS.values()].map((run) => run.sessionKey),
    ...getTurnBudgetSnapshot().waiting.map((turn) => turn.sessionKey),
    ...acp.liveSessionKeys().filter((key) => acp.hasLiveTurn(key)),
    ...cooldownTimers().bySession.keys(),
    ...waitingForComputer,
    ...parked.map((row) => row.key),
  ];
  return [...new Set(keys.map((key) => normalizeSessionKey(key)).filter(Boolean))];
}
