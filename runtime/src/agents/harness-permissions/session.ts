import type { SessionEntry } from "../../config/sessions.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { ENGRAM_AGENT_ID, PASSTHROUGH_AGENT_ID } from "../../projects/types.js";
import { isAcpSessionKey, isValidAgentId, normalizeAgentId, parseAgentSessionKey } from "../../routing/session-key.js";
import { readSessionTarget } from "../../sessions/session-target.js";
import { getAgentHarness } from "../agent-harness/store.js";
import { readHarnessAgentForRefusal } from "./agent-reading.js";

const log = createSubsystemLogger("acp-session-authority");

/**
 * Whose chat a session key is, as far as coding harnesses decide it, for the
 * one session-principal check (`agents/session-agent-authority.ts`): an ACP
 * chat is allowed or refused by `isAuthorizedAcpSession`; a harness agent's key
 * that is no ACP chat, such as `agent:claude:main`, is refused, since its turns
 * run on its harness and never on Arc's own runner (plan `harness-agents`,
 * part 2), so an embedded agent with no prompt of its own is never started for
 * it; any other key is not the harness rules' to answer. A harness agent whose
 * row cannot be read is still refused (`agent-reading.ts`).
 */
export function harnessSessionKeyAuthority(params: {
  sessionKey: string;
  entry: SessionEntry | undefined;
  agentId: string;
}): "allowed" | "refused" | "not_a_harness_key" {
  if (isAcpSessionKey(params.sessionKey)) {
    return isAuthorizedAcpSession(params.sessionKey, params.entry) ? "allowed" : "refused";
  }
  const target = readSessionTarget({ sessionKey: params.sessionKey, entry: params.entry });
  if (target.status === "invalid" || (target.status === "valid" && target.target.kind !== "native")) {
    return "refused";
  }
  return readHarnessAgentForRefusal(params.agentId) === "ordinary" ? "not_a_harness_key" : "refused";
}

/**
 * ACP key shape is routing metadata, not authority. Generic runtime surfaces
 * may address an ACP chat only after the trusted ACP runtime has initialized
 * matching metadata on an existing session entry.
 *
 * Matching means one of two things (round contract 3, plan `harness-agents`):
 * the key's agent is the harness itself (`agent:claude:acp:<uuid>` with
 * `acp.agent` `claude`, the chats from before harness agents and those of the
 * seeded `claude` and `codex`), or the key's agent is a harness agent whose
 * `agent_harness` row names that harness (`agent:robin:acp:<uuid>` with
 * `acp.agent` `claude`, when robin runs on Claude Code). Any other agent's key
 * carrying a harness's metadata is refused, and so is every key while the row
 * cannot be read.
 */
export function isAuthorizedAcpSession(
  sessionKey: string | undefined | null,
  entry: SessionEntry | undefined,
): boolean {
  if (!entry?.sessionId?.trim() || !entry.acp || !isAcpSessionKey(sessionKey)) {
    return false;
  }
  const target = readSessionTarget({ sessionKey, entry });
  if (target.status === "invalid" || (target.status === "valid" && target.target.kind !== "harness")) {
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
  const harness = normalizeAgentId(metadataAgentId);
  if (target.status === "valid") {
    if (normalizeAgentId(target.target.harness) !== harness) {
      return false;
    }
    return agentId === harness || harnessOfAgent(agentId) !== undefined;
  }
  return agentId === harness || harnessOfAgent(agentId) === harness;
}

/** How long one read failure is not said again: this check runs on every ACP turn and lookup. */
const READ_FAILURE_LOG_EVERY_MS = 10 * 60_000;
let readFailureLogged: { reason: string; at: number } | undefined;

/** The harness an agent's row names; undefined when it has none or the row cannot be read, which refuses. */
function harnessOfAgent(agentId: string): string | undefined {
  try {
    return getAgentHarness(agentId)?.harness;
  } catch (error) {
    const reason = formatErrorMessage(error);
    const now = Date.now();
    if (readFailureLogged?.reason !== reason || now - readFailureLogged.at >= READ_FAILURE_LOG_EVERY_MS) {
      readFailureLogged = { reason, at: now };
      log.warn(
        `agent harness rows could not be read, so harness agents' ACP chats are refused (agent ${agentId}): ${reason}`,
      );
    }
    return undefined;
  }
}
