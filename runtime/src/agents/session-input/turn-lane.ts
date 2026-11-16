import { resolveA2aOpenTurn } from "../../a2a/open/turn.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { CommandLane } from "../../process/lanes.js";
import { isAcpSessionKey } from "../../sessions/session-key-utils.js";
import { isTeamExcludedSessionKey, leadKeyOf } from "../../sessions/session-lineage.js";
import { isManagerRole } from "../../sessions/session-role.js";

type TurnLaneEntry = Pick<
  SessionEntry,
  "reportsTo" | "spawnedBy" | "parentSessionKey" | "role" | "childSessionKeys" | "acp"
>;

/**
 * Is this chat a team worker: a chat below another chat that leads nobody?
 *
 * Below another chat means it has a lead (`leadKeyOf`: who it reports to, who
 * started it, or a dashboard child's parent). Leading means its role is the
 * manager's or it has started a chat of its own (`childSessionKeys`, which
 * every spawner writes): a job's coordinator carries no role and leads its
 * workers all the same. So a manager's workers, a top chat's own helpers and
 * `sessions_spawn` helpers are workers; the operator's top chat and every chat
 * that leads, at any depth, are not. A scheduled or flow run and an API chat
 * are never in a team (`isTeamExcludedSessionKey`), and a coding harness keeps
 * its own turns.
 */
export function isTeamWorkerSession(sessionKey: string, entry: TurnLaneEntry | undefined): boolean {
  if (!entry || entry.acp || isAcpSessionKey(sessionKey)) {
    return false;
  }
  if (!leadKeyOf(entry) || isTeamExcludedSessionKey(sessionKey)) {
    return false;
  }
  return !isManagerRole(entry.role) && !entry.childSessionKeys?.length;
}

/**
 * The command lane a queued session-input turn runs on, or undefined for
 * `main`.
 *
 * `main` is a few wide (`agents.defaults.maxConcurrent`, four on mai) and FIFO,
 * and the operator's own chat runs there. Work the operator is not waiting on
 * directly queues elsewhere, so it cannot fill every slot ahead of them:
 *
 *  - an Engram-admitted run: the Engram lane;
 *  - a public link's visitor: the visitor lane (`a2a/open`, lane {08f});
 *  - a team worker's turn: the subagent lane, where a `sessions_spawn`
 *    helper's turns already run. Protocol test 3 (mai, 2026-11-16): four
 *    writers held every `main` slot and a message to their manager waited 82 s
 *    behind them.
 *
 * The operator's top chat and every chat that leads keep `main`, and so does
 * the operator's own message typed into a worker's chat (`operatorTyped`: a
 * user input with no provenance, which is how the web chat sends a person's
 * words; every agent, peer, flow and runtime input names where it came from),
 * because the operator is waiting on that turn.
 */
export function resolveSessionInputTurnLane(params: {
  sessionKey: string;
  entry: TurnLaneEntry | undefined;
  engramAdmitted: boolean;
  operatorTyped: boolean;
}): string | undefined {
  if (params.engramAdmitted) {
    return CommandLane.Engram;
  }
  if (resolveA2aOpenTurn(params.sessionKey)) {
    return CommandLane.Open;
  }
  if (!params.operatorTyped && isTeamWorkerSession(params.sessionKey, params.entry)) {
    return CommandLane.Subagent;
  }
  return undefined;
}
