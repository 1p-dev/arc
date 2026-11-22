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
    // Only a changed starter keeps the run: it is the moment between a move's row and its re-mint, and the harness
    // process goes on, so the re-mint is the same run and its bridge keeps Arc's MCP. A session that is gone, or a
    // harness turned off, ends the run, so a process the manager never closed gets nothing back when the harness is
    // turned on again (`harness-session/credential.ts`, "One run of the harness"; security review of lane L).
    revokeHarnessSessionCredential(session.sessionKey, Date.now(), { keepRun: standing.reason === "starter_changed" });
    log.info(
      `evt=mcp_harness_session_refused credential=${session.credentialId} reason=${standing.reason} session=${session.sessionKey}`,
    );
    throw new McpToolError("unavailable", refusal);
  }
  return standing.displayName;
}
