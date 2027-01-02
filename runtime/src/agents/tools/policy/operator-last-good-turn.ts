/**
 * Turn and session eligibility for using the last-good in-memory tool policy
 * when the settings file cannot be read.
 *
 * Kept separate from `allowlist.ts` so `allowlist.ts` remains a lower-level
 * policy leaf with no static import cycles through `hosted-turn.ts`,
 * `turn-origin.ts`, or `inside-session.ts`.
 */

import { resolveA2aHostedAdmission } from "../../../a2a/conversation/hosted-turn.js";
import { normalizeAgentId, resolveAgentIdFromSessionKey } from "../../../routing/session-key.js";
import { turnIsInside } from "../../../sessions/message-origin.js";
import { chatKindOf, isA2aSessionKeyShape } from "../../../sessions/session-key-utils.js";
import {
  agentPrincipalOnRegistration,
  readAgentJailStatus,
  resolveAgentLocalResourcePrincipal,
} from "../../policy/local-resource-principal.js";
import { isHeldRunOwnerTurn, readHeldRunTurnOrigin } from "../../turn-origin.js";
import type { AllowlistReadOptions } from "./allowlist.js";
import { insideSessionPassesOn } from "./inside-session.js";

/**
 * Turn and session identity used to decide whether an unreadable settings file
 * may serve the last good in-memory tool policy: only the operator's own
 * unjailed local agent in a direct chat of the operator's own.
 */
export type AllowlistTurnContext = {
  sessionKey?: string;
  senderIsOwner?: boolean;
  runId?: string;
};

/**
 * True only when this turn is the operator's own direct turn with an unjailed
 * local agent registered on this instance, in the operator's own chat (never a
 * jailed, remote, or unregistered agent, never a hosted/A2A, shared, contact,
 * cron, helper/subagent, harness, passed-on, or withheld-authority turn).
 */
export function isOperatorOwnAgentInOwnChat(agentId: string, turnContext: AllowlistTurnContext | undefined): boolean {
  if (!turnContext || turnContext.senderIsOwner !== true) {
    return false;
  }
  const sessionKey = turnContext.sessionKey?.trim();
  const runId = turnContext.runId?.trim();
  if (!sessionKey || !runId) {
    return false;
  }
  if (resolveAgentIdFromSessionKey(sessionKey) !== normalizeAgentId(agentId)) {
    return false;
  }
  if (isA2aSessionKeyShape(sessionKey) || chatKindOf(sessionKey) !== "user") {
    return false;
  }
  if (!isHeldRunOwnerTurn(runId, sessionKey)) {
    return false;
  }
  const turn = readHeldRunTurnOrigin(runId);
  if (
    !turn ||
    !turnIsInside(turn) ||
    turn.sessionRefused === true ||
    turn.ownerAuthorityWithheld === true ||
    turn.passedOn === true
  ) {
    return false;
  }
  if (agentPrincipalOnRegistration(agentId) === null) {
    return false;
  }
  if (readAgentJailStatus(agentId, { sessionKey }) !== "not_jailed") {
    return false;
  }
  if (resolveAgentLocalResourcePrincipal(agentId, { sessionKey }) !== "local") {
    return false;
  }
  if (resolveA2aHostedAdmission(sessionKey) !== null) {
    return false;
  }
  return insideSessionPassesOn(sessionKey);
}

/**
 * Build allowlist read options for a turn. Returns undefined when no turn
 * context is given so bare callers remain fail-closed without changing their
 * call signature.
 */
export function operatorLastGoodAllowlistOptions(
  agentId: string,
  turnContext: AllowlistTurnContext | undefined,
): AllowlistReadOptions | undefined {
  if (!turnContext) {
    return undefined;
  }
  return {
    allowLastGood: () => isOperatorOwnAgentInOwnChat(agentId, turnContext),
  };
}
