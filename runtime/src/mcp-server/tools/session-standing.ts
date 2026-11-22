import { createSubsystemLogger } from "../../logging/subsystem.js";
import { type HarnessSessionPrincipal, revokeHarnessSessionCredential } from "../harness-session/credential.js";
import { readHarnessSessionStanding } from "../harness-session/standing.js";
import { McpToolError } from "../tool-definition.js";

const log = createSubsystemLogger("mcp");

/**
 * The session a harness credential speaks for, checked at every use by every
 * session tool (`harness-session/standing.ts`): a session that no longer
 * stands as it was bound has its credential revoked, and the call is refused
 * with `refusal`. Answers the name its starter sees it by.
 */
export function requireHarnessSessionStanding(session: HarnessSessionPrincipal, refusal: string): string {
  const standing = readHarnessSessionStanding(session);
  if (!standing.ok) {
    // The harness process goes on, so its run does: a move's re-mint, or the next turn's, is the same run, and its
    // bridge keeps Arc's MCP (`harness-session/credential.ts`, "One run of the harness").
    revokeHarnessSessionCredential(session.sessionKey, Date.now(), { keepRun: true });
    log.info(
      `evt=mcp_harness_session_refused credential=${session.credentialId} reason=${standing.reason} session=${session.sessionKey}`,
    );
    throw new McpToolError("unavailable", refusal);
  }
  return standing.displayName;
}
