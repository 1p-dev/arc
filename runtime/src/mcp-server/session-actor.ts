import {
  readHarnessBetweenTurnsOrigin,
  readHarnessReportTurn,
  readHarnessTurnOrigin,
} from "../acp/control-plane/harness-turn-origin.js";
import type { TurnOrigin } from "../sessions/message-origin.js";
import type { HarnessSessionPrincipal } from "./harness-session/credential.js";
import { requireHarnessSessionStanding } from "./tools/session-standing.js";

/**
 * Who the session tools (`tools/session-tools.ts`) and the agent tools served
 * beside them act for: a harness session (`harness-session/`), as its own
 * agent in its own session, reporting to its starter when it has one
 * (`harnessSessionActor`, here).
 *
 * Every field is built by the server from what authenticated the request,
 * never from anything the request carries.
 */
export type McpSessionActor = {
  /** For logs and nothing else: `credential=hs_...`, never a secret. */
  logId: string;
  /** The session its journal entries, lock claims and messages are written and held as. */
  sessionKey: string;
  /** The one chat `manager_respond` reaches; absent when nobody started the session (a chat the operator opened). */
  starterSessionKey?: string;
  /**
   * The agent it acts as: `context_search` searches as it, in `sessionKey`,
   * so a harness finds what its agent can find and no more: the harness
   * session's own agent.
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
   * `refusal`.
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
   * The turn a report to its starter (`manager_respond`) and its own messages to other sessions speak from: a
   * harness session's report on its work (`readHarnessReportTurn`, which asks `reportTurnFor`), with its current
   * turn's run when one runs. Absent: `turn()`.
   */
  reportTurn?(): { runId?: string; origin: TurnOrigin };
  /**
   * The origin carried into `outside-turn-gate` when the harness calls an agent tool between turns
   * (`readHarnessBetweenTurnsOrigin`, T-b491e53fd0ad): the session's starting origin narrowed by its latest turn.
   */
  betweenTurnsOrigin?(): TurnOrigin;
};

/** The actor for a harness session: its own agent, in its own session, reporting to its starter when it has one. */
export function harnessSessionActor(session: HarnessSessionPrincipal): McpSessionActor {
  return {
    logId: `credential=${session.credentialId}`,
    sessionKey: session.sessionKey,
    ...(session.starterSessionKey ? { starterSessionKey: session.starterSessionKey } : {}),
    // The harness agent itself (harness agents plan, part 5), as the credential was bound to it.
    agentId: session.agentId,
    speakerKey: session.sessionKey,
    requireStanding: (refusal) => requireHarnessSessionStanding(session, refusal),
    turn: () => readHarnessTurnOrigin(session.sessionKey),
    reportTurn: () => readHarnessReportTurn(session.sessionKey),
    betweenTurnsOrigin: () => readHarnessBetweenTurnsOrigin(session.sessionKey),
  };
}
