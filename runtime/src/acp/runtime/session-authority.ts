import type { SessionEntry } from "../../config/sessions.js";
import { ENGRAM_AGENT_ID, PASSTHROUGH_AGENT_ID } from "../../projects/types.js";
import {
  isAcpSessionKey,
  isValidAgentId,
  normalizeAgentId,
  parseAgentSessionKey,
} from "../../routing/session-key.js";

/**
 * ACP key shape is routing metadata, not authority. Generic gateway surfaces
 * may address an ACP chat only after the trusted ACP runtime has initialized
 * matching metadata on an existing session entry.
 */
export function isAuthorizedAcpSession(
  sessionKey: string | undefined | null,
  entry: SessionEntry | undefined,
): boolean {
  if (!entry?.sessionId?.trim() || !entry.acp || !isAcpSessionKey(sessionKey)) {
    return false;
  }
  const parsed = parseAgentSessionKey(sessionKey);
  const metadataAgentId = entry.acp.agent?.trim();
  if (!parsed || !isValidAgentId(parsed.agentId) || !isValidAgentId(metadataAgentId)) {
    return false;
  }
  const agentId = normalizeAgentId(parsed.agentId);
  if (agentId === ENGRAM_AGENT_ID || agentId === PASSTHROUGH_AGENT_ID) {
    return false;
  }
  return agentId === normalizeAgentId(metadataAgentId);
}
