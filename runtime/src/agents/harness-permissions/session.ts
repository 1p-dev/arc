import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { ENGRAM_AGENT_ID, PASSTHROUGH_AGENT_ID } from "../../projects/types.js";
import { isAcpSessionKey, isValidAgentId, normalizeAgentId, parseAgentSessionKey } from "../../routing/session-key.js";
import { readSessionTarget } from "../../sessions/session-target.js";
import { readHarnessAgentState } from "../agent-harness/execution-kind.js";
import { isOrdinaryAgentAuthorizedForHarnessTarget } from "../agent-harness/ordinary-eligibility.js";
import { getAgentHarness } from "../agent-harness/store.js";
import { readHarnessAgentForRefusal } from "./agent-reading.js";

const log = createSubsystemLogger("acp-session-authority");

function isAuthorizedOrdinaryHarnessSessionEntry(params: {
  sessionKey: string;
  entry: SessionEntry | undefined;
  cfg?: PlayerOneConfig;
}): boolean {
  const { sessionKey, entry, cfg } = params;
  if (!entry?.sessionId?.trim() || !entry.acp) {
    return false;
  }
  const target = readSessionTarget({ sessionKey, entry });
  if (target.status !== "valid" || target.target.kind !== "harness") {
    return false;
  }
  const parsed = parseAgentSessionKey(sessionKey);
  const metadataAgentId = entry.acp.agent?.trim();
  if (!parsed || !isValidAgentId(parsed.agentId) || !isValidAgentId(metadataAgentId)) {
    return false;
  }
  const agentId = normalizeAgentId(parsed.agentId);
  const harness = normalizeAgentId(metadataAgentId);
  if (normalizeAgentId(target.target.harness) !== harness) {
    return false;
  }
  return isOrdinaryAgentAuthorizedForHarnessTarget({
    agentId,
    harness: target.target.harness,
    placeKind: target.target.place.kind,
    ...(target.target.place.kind === "sidekick" ? { nodeId: target.target.place.nodeId } : {}),
    ...(cfg ? { cfg } : {}),
  });
}

/**
 * Whose chat a session key is, as far as coding harnesses decide it, for the
 * one session-principal check (`agents/session-agent-authority.ts`): an ACP
 * chat is allowed or refused by `isAuthorizedAcpSession`; a harness agent's key
 * that is no ACP chat, such as `agent:claude:main`, is refused, since its turns
 * run on its harness and never on Arc's own runner (plan `harness-agents`,
 * part 2), so an embedded agent with no prompt of its own is never started for
 * it; an ordinary-form key carrying a runtime-recorded harness `sessionTarget`
 * gains harness authority only from that recorded target for an eligible
 * ordinary trusted agent; any other key is not the harness rules' to answer. A
 * harness agent whose row cannot be read is still refused (`agent-reading.ts`).
 */
export function harnessSessionKeyAuthority(params: {
  sessionKey: string;
  entry: SessionEntry | undefined;
  agentId: string;
  cfg?: PlayerOneConfig;
}): "allowed" | "refused" | "not_a_harness_key" {
  if (isAcpSessionKey(params.sessionKey)) {
    return isAuthorizedAcpSession(params.sessionKey, params.entry, params.cfg) ? "allowed" : "refused";
  }
  const target = readSessionTarget({ sessionKey: params.sessionKey, entry: params.entry });
  if (target.status === "invalid") {
    return "refused";
  }
  if (target.status === "valid" && target.target.kind === "harness") {
    return isAuthorizedOrdinaryHarnessSessionEntry({
      sessionKey: params.sessionKey,
      entry: params.entry,
      ...(params.cfg ? { cfg: params.cfg } : {}),
    })
      ? "allowed"
      : "refused";
  }
  if (target.status === "valid" && target.target.kind === "native") {
    const state = readHarnessAgentState(params.agentId);
    if (state === "unreadable") {
      return "refused";
    }
    if (state === "harness") {
      try {
        if (getAgentHarness(params.agentId)?.readOnly) {
          return "refused";
        }
      } catch {
        return "refused";
      }
    }
    return "not_a_harness_key";
  }
  return readHarnessAgentForRefusal(params.agentId) === "ordinary" ? "not_a_harness_key" : "refused";
}

/**
 * ACP key shape is routing metadata, not authority. Generic runtime surfaces
 * may address an ACP chat only after the trusted ACP runtime has initialized
 * matching metadata on an existing session entry.
 */
export function isAuthorizedAcpSession(
  sessionKey: string | undefined | null,
  entry: SessionEntry | undefined,
  cfg?: PlayerOneConfig,
): boolean {
  if (!sessionKey || !entry?.sessionId?.trim() || !entry.acp || !isAcpSessionKey(sessionKey)) {
    return false;
  }
  const target = readSessionTarget({ sessionKey, entry });
  if (target.status === "invalid") {
    return false;
  }
  const validHarnessTarget = target.status === "valid" ? target.target : undefined;
  if (validHarnessTarget && validHarnessTarget.kind !== "harness") {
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
  if (validHarnessTarget) {
    if (normalizeAgentId(validHarnessTarget.harness) !== harness) {
      return false;
    }
    if (agentId === harness || harnessOfAgent(agentId) !== undefined) {
      return true;
    }
    return isOrdinaryAgentAuthorizedForHarnessTarget({
      agentId,
      harness: validHarnessTarget.harness,
      placeKind: validHarnessTarget.place.kind,
      ...(validHarnessTarget.place.kind === "sidekick" ? { nodeId: validHarnessTarget.place.nodeId } : {}),
      ...(cfg ? { cfg } : {}),
    });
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
