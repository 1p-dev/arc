import { isAuthorizedAcpSession } from "../acp/runtime/session-authority.js";
import type { EasyConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import { isEngramAgentId } from "../engram/runtime-policy.js";
import { isAcpSessionKey, isValidAgentId, parseAgentSessionKey } from "../routing/session-key.js";
import { isRegisteredAgentId, resolveSessionAgentId } from "./agent-scope.js";

/** Canonical authority check for a session principal at an execution boundary. */
export function isAuthorizedSessionAgent(params: {
  cfg: EasyConfig;
  sessionKey: string;
  entry?: SessionEntry;
}): boolean {
  const parsed = parseAgentSessionKey(params.sessionKey);
  if (params.sessionKey.trim().toLowerCase().startsWith("agent:") && !parsed) {
    return false;
  }
  if (parsed && !isValidAgentId(parsed.agentId)) {
    return false;
  }
  const agentId = resolveSessionAgentId({ sessionKey: params.sessionKey, config: params.cfg });
  if (isEngramAgentId(agentId) || agentId === "passthrough") {
    return false;
  }
  if (isAcpSessionKey(params.sessionKey)) {
    return isAuthorizedAcpSession(params.sessionKey, params.entry);
  }
  return isRegisteredAgentId(params.cfg, agentId);
}
