import { isHarnessSessionRow } from "../../acp/runtime/session-meta.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

/**
 * The fields an `agent` request may carry and still be only the operator's
 * words. Anything else (a lane, a provenance, a system entry, a delivery
 * target, an override, a card press, attachments) is a caller with a
 * dispatch of its own to make, and keeps it.
 */
const PLAIN_MESSAGE_FIELDS = new Set(["message", "agentId", "sessionKey", "idempotencyKey", "deliver"]);

/** The page's own context for the operator's words: plain only on the operator's own send (`senderIsOwner`). */
const OPERATOR_CONTEXT_FIELDS = new Set(["extraSystemPrompt"]);

/**
 * Does this `agent` request join the session's running turn, as the web chat's
 * own mid-turn send does?
 *
 * A teammate's message to a running session is steered into its current run
 * (`steerMode: "interrupt"`, agents/team-chat/runtime-thread.ts), and the web
 * chat sends with `chat.send` while a run is going, which steers too. An
 * `agent` request went straight to the run queue and waited behind the whole
 * running turn: protocol test 4 (mai, 2026-11-16), the operator spoke in a
 * worker's chat 16 s into its run and the message waited 86 s, past five
 * tool-call seams, for the run to end. The operator's word must be at least as
 * prompt as a teammate's.
 *
 * The page's own context for the words (`extraSystemPrompt`: the chat page's
 * panels note and skill nudges, voice repair's instruction) counts as part of
 * them, on the operator's own send only: anyone else's keeps its own dispatch.
 * Every send from the chat page carries one, so without it no message
 * typed there joined a turn the page had not started: a scheduled task's run on
 * mai at 23:32:41 on 26 Nov 2026 kept the operator waiting 36 s
 * (T-9d2b4e6a1f37). It goes on with the words through chat.send, as the
 * message's hidden context.
 *
 * Only a request that carries nothing but the operator's words, from a
 * connection that is not the runtime's own, to a session with a run going. A
 * coding harness's chat keeps its own turns, and so does the passthrough
 * agent's (`agentIsPassthrough`), which `chat.send` does not serve. A retry of
 * a request that went this way is answered from the `agent:` record the
 * handler writes for it, before this is asked.
 *
 * The jobs page's prompts take this path too (ui `jobsApi.ts`: a task added
 * to a run, a task retried), and joining a running coordinator turn is
 * intended: the job's own task events already reach a running coordinator
 * that way (session-input's default steer, jobs/orchestrator/coordinator-wake.ts),
 * and a run's first prompt goes to a new coordinator chat, which has no turn
 * to join.
 */
export function agentRequestJoinsRunningTurn(params: {
  request: Record<string, unknown>;
  client: GatewayRequestHandlerOptions["client"];
  sessionKey: string;
  sessionEntry?: { acp?: unknown } | null;
  runActive: boolean;
  agentIsPassthrough: boolean;
  /** The sender holds the owner's authority (agent.ts `senderIsOwner`), so the page's context is the operator's. */
  senderIsOwner?: boolean;
}): boolean {
  if (!params.runActive) {
    return false;
  }
  if (
    params.client?.internal ||
    params.agentIsPassthrough ||
    isHarnessSessionRow(params.sessionKey, params.sessionEntry)
  ) {
    return false;
  }
  if (typeof params.request.message !== "string" || !params.request.message.trim()) {
    return false;
  }
  if (params.request.deliver === true) {
    return false;
  }
  return Object.keys(params.request).every(
    (field) =>
      PLAIN_MESSAGE_FIELDS.has(field) ||
      (params.senderIsOwner === true && OPERATOR_CONTEXT_FIELDS.has(field)) ||
      params.request[field] === undefined,
  );
}
