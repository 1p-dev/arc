/**
 * Player One's own MCP for the harness sessions the manager runs: whether a
 * session is connected, its credential's life, and the line its first prompt
 * carries (`mcp-server/harness-session/`).
 *
 * A session is connected when its backend connects that harness to Player
 * One's MCP (`AcpRuntime.connectsPlayerOneMcp`, which the acpx plugin answers
 * per harness) and the session has a starter to report to. The manager calls
 * `connectHarnessSessionMcp` before every start or resume of the session's
 * runtime and before every turn, and `disconnectHarnessSessionMcp` whenever
 * it lets the runtime go. So a credential lives exactly as long as the
 * runtime it was handed to, with no clock on it, and a runtime started again
 * gets a new one.
 */

import type { PlayerOneConfig } from "../../config/config.js";
import { resolveGatewayPort } from "../../config/paths.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  ensureHarnessSessionCredential,
  revokeHarnessSessionCredential,
} from "../../mcp-server/harness-session/credential.js";
import { harnessSessionStarter } from "../../mcp-server/harness-session/standing.js";
import { MCP_HTTP_PATH } from "../../mcp-server/path.js";
import type { AcpRuntime } from "../runtime/types.js";

const log = createSubsystemLogger("mcp");

/**
 * What a connected harness session is told on its first prompt, after the
 * host's rules and ahead of its task (operator, 2026-11-13). The same words
 * are in the acp-router and harness setup skills.
 */
export const MANAGER_RESPOND_BRIEF =
  "To report to whoever started you, or ask them something, call `manager_respond` on the Player One MCP. Use it for results and real blockers, not progress chatter.";

/**
 * The loopback address a harness on this machine reaches the MCP at, or
 * undefined when it cannot: a gateway serving TLS has a certificate the
 * harness's client would not trust on 127.0.0.1.
 */
export function playerOneMcpLoopbackUrl(cfg: PlayerOneConfig): string | undefined {
  if (cfg.gateway?.tls?.enabled === true) {
    return undefined;
  }
  return `http://127.0.0.1:${resolveGatewayPort(cfg)}${MCP_HTTP_PATH}`;
}

/**
 * Makes sure a session that should be connected holds a credential for its
 * starter, and that one that should not holds none. Answers whether it is
 * connected.
 */
export function connectHarnessSessionMcp(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  agent: string;
  runtime: AcpRuntime;
  entry: SessionEntry | undefined;
}): boolean {
  const starterSessionKey = harnessSessionStarter(params.entry);
  const url = playerOneMcpLoopbackUrl(params.cfg);
  if (!starterSessionKey || !url || params.runtime.connectsPlayerOneMcp?.({ agent: params.agent }) !== true) {
    disconnectHarnessSessionMcp(params.sessionKey);
    return false;
  }
  const { credentialId, minted } = ensureHarnessSessionCredential({
    sessionKey: params.sessionKey,
    starterSessionKey,
    agent: params.agent,
    url,
  });
  if (minted) {
    log.info(
      `evt=mcp_harness_session_credential_minted credential=${credentialId} session=${params.sessionKey} agent=${params.agent}`,
    );
  }
  return true;
}

/** Revokes the session's credential, if it has one: its runtime is gone or is about to be started again. */
export function disconnectHarnessSessionMcp(sessionKey: string): void {
  const credentialId = revokeHarnessSessionCredential(sessionKey);
  if (credentialId) {
    log.info(`evt=mcp_harness_session_credential_revoked credential=${credentialId} session=${sessionKey}`);
  }
}

/** A connected session's first task, led by the line that tells it how to report. */
export function withManagerRespondBrief(task: string): string {
  return `${MANAGER_RESPOND_BRIEF}\n\n${task}`;
}
