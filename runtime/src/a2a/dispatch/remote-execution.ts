/**
 * The one question every local dispatch path asks before it prepares anything:
 * does this agent run here?
 *
 * BEFORE THE LOCAL PREPARATION, NOT AFTER IT. `docs/architecture.md` requires
 * the remote branch to come before local model and workspace state is built, and
 * that is the difference between a clean branch and a half-built local turn that
 * has to be unwound. In `chat.send` this is asked immediately after the session
 * agent id is resolved and before the reply pipeline picks a model; in the
 * teammate tool it is asked before the target check opens a thread.
 *
 * REGISTRATION IS NOT DISPATCH ELIGIBILITY. An imported agent is rostered,
 * assignable and shown while it is revoked or offline
 * (`engram/concepts/decisions/agent-registration-authority.md`). The decision
 * here is capability, and every non-local answer carries a reason a person can
 * act on rather than the generic "unknown agent" the session-authority check
 * produces for the same id.
 *
 * NO TRANSPORT IS A RUNTIME FACT. `contract.ts`'s
 * `A2A_REMOTE_DISPATCH_AVAILABLE` is the compile-time statement that the feature
 * exists; `getA2aTransport()` is whether anything in this process can actually
 * carry the work. Both are asked, so the refusal is truthful at every stage of
 * the build rather than only while a constant happens to be false.
 *
 * NEVER MAIN. A refusal is a refusal. `docs/architecture.md`: removal,
 * revocation or offline state produces an explicit pending or failure outcome
 * instead of falling back to main or running the imported registration locally.
 */

import { A2A_TARGET_UNAVAILABLE_REASONS } from "../contract.js";
import type { A2aExchangeRefusal, A2aExchangeState } from "../conversation/native-state.js";
import { type A2aImportedTarget, resolveImportedA2aTarget } from "../service.js";
import { type A2aTransport, getA2aTransport } from "../transport/types.js";

export type A2aExecutionDecision =
  /** An ordinary local agent. Carry on exactly as before. */
  | { kind: "local" }
  /** Somebody else's agent, and this process can reach it. */
  | { kind: "remote"; target: A2aImportedTarget; transport: A2aTransport }
  /** Somebody else's agent, and it cannot be reached. Never run it here. */
  | { kind: "refused"; reason: A2aExchangeRefusal; target?: A2aImportedTarget; state: A2aExchangeState };

function refused(reason: A2aExchangeRefusal, target?: A2aImportedTarget): A2aExecutionDecision {
  return { kind: "refused", reason, ...(target ? { target } : {}), state: { status: "refused", reason } };
}

/**
 * Where this agent id executes.
 *
 * `not_imported` from the resolver means an ordinary local agent, which is how
 * a caller tells "dispatch this here" from "this is somebody else's". Every
 * other broken-chain answer denies: an `a2a` registration with no mapping must
 * never quietly execute on the local runtime.
 */
export function resolveA2aExecution(agentId: string | null | undefined): A2aExecutionDecision {
  if (!agentId) {
    return { kind: "local" };
  }
  const resolution = resolveImportedA2aTarget(agentId);
  if (!resolution.ok) {
    return resolution.reason === "not_imported" ? { kind: "local" } : refused(resolution.reason);
  }
  const target = resolution.target;
  if (!target.dispatchable) {
    return refused(target.reason ?? A2A_TARGET_UNAVAILABLE_REASONS.noTransport, target);
  }
  const transport = getA2aTransport();
  if (!transport) {
    // The grant is live and the feature is compiled in, and still nothing in
    // this process can carry the turn. Saying `no_transport` here rather than
    // letting the caller assume a transport keeps the roster, the tool and the
    // page telling an operator the same true thing.
    return refused(A2A_TARGET_UNAVAILABLE_REASONS.noTransport, target);
  }
  return { kind: "remote", target, transport };
}

/**
 * One sentence per reason, for a caller that has to say no to a person.
 *
 * Worded here rather than at each call site so chat, the teammate tool and any
 * later surface refuse in the same words for the same cause. It is a sentence
 * for a log or a CLI; the Connections page words the same tokens its own way.
 */
export function describeA2aExecutionRefusal(reason: A2aExchangeRefusal, agentId: string): string {
  switch (reason) {
    case "grant_revoked":
      return `"${agentId}" runs on another instance and its access was revoked. Pair again to restore it.`;
    case "grant_pending":
      return `"${agentId}" runs on another instance and nobody has approved the connection yet.`;
    case "no_transport":
      return `"${agentId}" runs on another instance and this instance cannot reach it yet.`;
    case "direct_chat_only":
      return `"${agentId}" runs on another instance and only a chat with it can reach it. This way in is not available yet.`;
    case "no_return_channel":
      return "That conversation was started by another instance, and this way in is not open to it. Write to your agent privately from the chat itself; the other instance does not see that.";
    case "unmapped":
      return `"${agentId}" is registered as a remote agent with no connection behind it. Remove it or pair again.`;
    case "unknown_grant":
    case "unknown_publication":
    case "unknown_peer":
      return `"${agentId}" is registered as a remote agent and the connection behind it is incomplete. Remove it or pair again.`;
    case "grant_budget_exceeded":
      return `"${agentId}" runs on another instance, which is limiting how much this connection may ask of it right now. Try again shortly.`;
    case "peer_unreachable":
      return `"${agentId}" runs on another instance that did not answer.`;
    case "peer_refused":
      return `"${agentId}" runs on another instance, which refused the request.`;
    case "wire_version_unsupported":
      return `"${agentId}" runs on another instance speaking a version of the connection this one cannot read.`;
    case "hop_limit_exceeded":
      return `This exchange with "${agentId}" has gone back and forth too many times and was stopped. Start it again with what you need.`;
    case "unknown_context":
      return `That conversation with "${agentId}" is not one this instance knows.`;
    case "chat_deleted":
      return `That conversation with "${agentId}" has been deleted.`;
    case "return_route_unreadable":
      return `That conversation with "${agentId}" has no destination this instance can read, so nothing was sent.`;
    case "files_not_offered":
      return `The files attached to this message could not be offered to the instance "${agentId}" runs on, so the message was not sent. Try again, or send it without them.`;
    case "nothing_to_send":
      return `Nothing in that message could be sent to "${agentId}".`;
    case "message_too_large":
      return `That message is too long to send to "${agentId}" in one turn. Send less text, or send it as a file.`;
    case "unknown_target":
    case "not_imported":
      return `"${agentId}" cannot be reached.`;
  }
}
