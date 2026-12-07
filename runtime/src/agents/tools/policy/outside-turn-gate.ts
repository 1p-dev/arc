import { isEngramAgentId } from "../../../engram/runtime-policy.js";
import { type TurnOrigin, turnIsInside } from "../../../sessions/message-origin.js";
import { readPublicAgentMark } from "../../../sessions/public-chat-marks.js";
import type { TurnUseContext } from "../../../sessions/turn-use-context.js";
import { readAgentJailStatus } from "../../policy/local-resource-principal.js";
import { normalizeToolName } from "../../tool-policy-shared.js";
import { readRunTurnOrigin } from "../../turn-origin.js";

/**
 * THE ONE DISPATCH GATE FOR OUTSIDE TURNS (T-1207-owner-flag-at-dispatch).
 *
 * A turn carries the owner flag (`TurnOrigin.origin === "operator"`, positively
 * inside and not marked `sessionRefused`) from whoever started the chain. Every
 * tool call — through an agent run (`pi-tools.before-tool-call.ts`,
 * `pi-tool-definition-adapter.ts`), a direct skill command dispatch
 * (`auto-reply/reply/get-reply-inline-actions.ts`), or the external tool door
 * (`gateway/agent-tool-door-invoke.ts`, `/tools/invoke` and session MCP) —
 * passes here once at dispatch.
 *
 * On an outside turn, only the tight allowlist below runs (`OUTSIDE_TURN_ALLOWLIST`):
 * communication back to teammates/operator, public web lookup, and
 * `tools_load`/`skills_load`. Every other tool (including `read`, `memory_search`,
 * `memory_get`, `context_search`) is refused with the same exact sentence
 * (`OUTSIDE_TURN_REFUSAL_MESSAGE`) and error code (`outside_turn`), naming no
 * policy, account, key or setting.
 *
 * Sandboxed/jailed agents and public agents (`public_agent_marks`) are outside
 * this gate: their own jail already bounds them, and they serve strangers from
 * their own workspace and memory spaces. Coordinator-owned Engram sleep sessions
 * likewise keep their own admission boundary unchanged.
 */

export const OUTSIDE_TURN_ERROR_CODE = "outside_turn" as const;

export const OUTSIDE_TURN_REFUSAL_MESSAGE = "This isn't available for other people's chats.";

/**
 * Normalized tool names (via `normalizeToolName`, so `oc_` aliases fold in)
 * that an outside turn may invoke at dispatch (Plan Owner ruling, 7 Dec 22:20).
 */
export const OUTSIDE_TURN_ALLOWLIST: ReadonlySet<string> = new Set([
  "teammate",
  "teammate_send",
  "operator_notify",
  "operator_ask",
  "web_search",
  "web_fetch",
  "tools_load",
  "skills_load",
]);

export type OutsideTurnGateContext = {
  toolName: string;
  agentId?: string;
  sessionKey?: string;
  runId?: string;
  /** Resolved turn origin for direct dispatch paths without a held runId (e.g. skill tool commands). */
  turnOrigin?: TurnOrigin;
  /** Explicit owner authorization from the external door (gateway token/password on `/tools/invoke`). */
  ownerAuthorized?: boolean;
  /** Turn use context when no runId is held (e.g. session MCP door `sessionTurnUseContext`). */
  useContext?: TurnUseContext;
  /** Whether the calling agent is sandboxed/jailed (keeps its own jail unchanged). */
  sandboxed?: boolean;
};

export type OutsideTurnGateVerdict =
  | { allowed: true }
  | { allowed: false; code: typeof OUTSIDE_TURN_ERROR_CODE; reason: string };

/** Pure. Whether `toolName` is on the outside-turn allowlist. */
export function isToolAllowedOnOutsideTurn(toolName: string): boolean {
  return OUTSIDE_TURN_ALLOWLIST.has(normalizeToolName(toolName));
}

/**
 * Pure. Whether a resolved turn origin carries the owner flag for the dispatch
 * gate: positively operator-originated (`turnIsInside`: not unreadable, not a
 * door default, not unverified), or a direct phone call from the operator's own
 * number (`origin === "phone" && ownerPhoneTurn === true && passedOn === false`,
 * which keeps owner tools while `turnIsInside` stays false so the paired
 * computer and coding harnesses remain refused; Frank, 24 Nov 2026), and not
 * marked `sessionRefused` (e.g. a hosted, group, or contact chat).
 */
export function turnOriginHasOwnerFlag(turn: TurnOrigin | undefined): boolean {
  if (
    turn === undefined ||
    turn.sessionRefused === true ||
    turn.unreadable === true ||
    turn.unverifiedReason !== undefined
  ) {
    return false;
  }
  return turnIsInside(turn) || (turn.origin === "phone" && turn.ownerPhoneTurn === true && turn.passedOn === false);
}

/**
 * Whether `agentId` is positively known to be jailed/sandboxed or marked public
 * (`public_agent_marks`). Fails closed (`false`) on unknown/unreadable state so a
 * broken config or DB read can never skip the gate for `main`.
 */
function isSandboxedOrPublicAgent(ctx: Pick<OutsideTurnGateContext, "agentId" | "sandboxed">): boolean {
  if (ctx.sandboxed === true) {
    return true;
  }
  const agentId = ctx.agentId?.trim();
  if (!agentId) {
    return false;
  }
  if (readAgentJailStatus(agentId) === "jailed") {
    return true;
  }
  try {
    return readPublicAgentMark(agentId) === "marked";
  } catch {
    return false;
  }
}

/**
 * Decide whether a single tool dispatch may proceed.
 */
export function checkOutsideTurnToolCall(ctx: OutsideTurnGateContext): OutsideTurnGateVerdict {
  if (isToolAllowedOnOutsideTurn(ctx.toolName)) {
    return { allowed: true };
  }
  if (isSandboxedOrPublicAgent(ctx)) {
    return { allowed: true };
  }
  if (ctx.agentId && isEngramAgentId(ctx.agentId)) {
    return { allowed: true };
  }
  if (ctx.ownerAuthorized === true) {
    return { allowed: true };
  }
  if (ctx.turnOrigin !== undefined) {
    if (turnOriginHasOwnerFlag(ctx.turnOrigin)) {
      return { allowed: true };
    }
    return { allowed: false, code: OUTSIDE_TURN_ERROR_CODE, reason: OUTSIDE_TURN_REFUSAL_MESSAGE };
  }
  if (ctx.runId !== undefined) {
    const turn = readRunTurnOrigin(ctx.runId);
    if (turnOriginHasOwnerFlag(turn)) {
      return { allowed: true };
    }
    return { allowed: false, code: OUTSIDE_TURN_ERROR_CODE, reason: OUTSIDE_TURN_REFUSAL_MESSAGE };
  }
  if (ctx.useContext !== undefined) {
    if (ctx.useContext.outside === false) {
      return { allowed: true };
    }
    return { allowed: false, code: OUTSIDE_TURN_ERROR_CODE, reason: OUTSIDE_TURN_REFUSAL_MESSAGE };
  }
  return { allowed: false, code: OUTSIDE_TURN_ERROR_CODE, reason: OUTSIDE_TURN_REFUSAL_MESSAGE };
}
