/**
 * Shared access boundary for tools that read or mutate the operator's own contact card
 * (`operator_notes`, `notification_modes`).
 *
 * One rule, shared by both tools:
 * - Refuses sandboxed/jailed agents and missing agent ids (`access_denied`).
 * - Refuses hosted A2A chats started by another instance (`access_denied`).
 * - When `refuseOutsideOrigins` is true (`notification_modes`), also refuses outside
 *   turns carrying untrusted third-party input (`direct`, `group`, `contact`, `phone`,
 *   `remote`, `hook`) before any read or write (`access_denied`).
 */

import { resolveA2aHostedTurn } from "../../../a2a/conversation/hosted-turn.js";
import { isContactOrigin, type MessageOrigin } from "../../../sessions/message-origin.js";
import { isAgentJailed } from "../../policy/local-resource-principal.js";

export type OperatorCardToolAccessResult = { readonly ok: true } | { readonly ok: false; readonly message: string };

export function checkOperatorCardToolAccess(params: {
  readonly agentId: string;
  readonly sessionKey: string;
  readonly subject: string;
  readonly origin?: MessageOrigin;
  readonly refuseOutsideOrigins?: boolean;
}): OperatorCardToolAccessResult {
  if (!params.agentId || isAgentJailed(params.agentId, { sessionKey: params.sessionKey })) {
    return {
      ok: false,
      message: `${params.subject} are not available to a sandboxed agent.`,
    };
  }
  if (params.sessionKey && resolveA2aHostedTurn(params.sessionKey)) {
    return {
      ok: false,
      message: `${params.subject} are not available in a chat somebody on another instance started. Use them only in the operator's own chats.`,
    };
  }
  if (params.refuseOutsideOrigins) {
    if (isContactOrigin(params.origin) || params.origin === "remote" || params.origin === "hook") {
      return {
        ok: false,
        message: `${params.subject} are not available on an outside turn (${params.origin}).`,
      };
    }
  }
  return { ok: true };
}
