import { readHarnessTurnOrigin } from "../acp/control-plane/harness-turn-origin.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import type { TurnOrigin } from "../sessions/message-origin.js";
import type { HarnessSessionPrincipal } from "./harness-session/credential.js";
import { requireHarnessSessionStanding } from "./tools/session-standing.js";

/**
 * Who the session tools (`tools/session-tools.ts`) act for: the one small
 * interface the two principals that open them share, so `manager_respond`,
 * `journal`, `lock`, `teammate_send` and `context_search` have one
 * implementation each.
 *
 * - A harness session Player One started (`harness-session/`) acts as its own
 *   session and reports to its starter (`harnessSessionActor`, here).
 * - A harness on a paired computer or a server, on the seat key its starter
 *   had made (`seat-actor.ts`), acts as the seat's holder, which is also the
 *   chat it reports to, and marks everything it writes as the harness's.
 *
 * Every field is built by the server from what authenticated the request,
 * never from anything the request carries.
 */
export type McpSessionActor = {
  /** For logs and nothing else: `credential=hs_...` or `seat=ak_...`, never a secret. */
  logId: string;
  /** The session its journal entries, lock claims and messages are written and held as. */
  sessionKey: string;
  /** The one chat `manager_respond` reaches. */
  starterSessionKey: string;
  /**
   * The starter's agent: `context_search` searches as it, in the starter's
   * project, so a harness finds what that agent can find and no more.
   */
  agentId: string;
  /**
   * The key its report is spoken under (`mcp:<speakerKey>`) and its retry keys
   * are scoped to. Never the key of a session it acts as, so a report never
   * reads as from the starter itself.
   */
  speakerKey: string;
  /**
   * Whether it still stands, asked at every call: answers the name its
   * starter sees it by, or throws `McpToolError("unavailable")` with
   * `refusal`, or with the actor's own refusal when it has a clearer one.
   */
  requireStanding(refusal: string): string;
  /**
   * The turn it acts in now, read at each call: what a message it sends
   * carries, and what the agent tools it is served judge inside and the
   * operator's devices by. A harness session's is the origin its current ACP
   * turn recorded (`acp/control-plane/harness-turn-origin.ts`), with that
   * turn's run, and an unstamped one (outside) between turns.
   */
  turn(): { runId?: string; origin: TurnOrigin };
  /**
   * Set when the actor acts as a session it is not (a seat, as its holder):
   * how what it writes shows that it came from the harness. Absent for a
   * harness session, which writes as itself.
   */
  mark?: {
    /** The journal entry's `who`, from the holder's own. */
    journalWho(holderWho: string): string;
    /**
     * The task id a journal write is filed under, from the one the harness
     * gave: its own, so its entries never set the status of the holder's task.
     */
    journalTaskId(taskId: string): string;
    /** A teammate message's text, led by who really sent it. */
    message(displayName: string, text: string): string;
  };
};

/** The actor for a harness session Player One started: itself, reporting to its starter. */
export function harnessSessionActor(session: HarnessSessionPrincipal): McpSessionActor {
  return {
    logId: `credential=${session.credentialId}`,
    sessionKey: session.sessionKey,
    starterSessionKey: session.starterSessionKey,
    // The starter's agent, not the harness's own: `agent:claude:acp:...` names the harness.
    agentId: resolveAgentIdFromSessionKey(session.starterSessionKey),
    speakerKey: session.sessionKey,
    requireStanding: (refusal) => requireHarnessSessionStanding(session, refusal),
    turn: () => readHarnessTurnOrigin(session.sessionKey),
  };
}
