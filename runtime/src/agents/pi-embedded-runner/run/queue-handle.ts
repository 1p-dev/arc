import type { AgentSession } from "@earendil-works/pi-coding-agent/core/agent-session";
import {
  createEmbeddedRunSourceId,
  type EmbeddedPiQueueHandle,
  type EmbeddedRunOrigin,
  type EmbeddedRunSteeringClosure,
} from "../runs.js";
import type { RunEmbeddedPiAgentParams } from "./params.js";

/**
 * Whether pi is running a turn on `session` that a mid-turn steer can join.
 *
 * pi keeps two flags, and a run started one way sets only one of them.
 * `AgentSession.isStreaming` is set by `AgentSession.prompt` for the whole run,
 * its retries and compaction continuations included. `agent.state.isStreaming`
 * is set by the agent loop for every run, however it started. A model-fallback
 * continuation (`continueFailedTurn`) and a typed system-entry turn
 * (`input-system-entry.ts`) start through `agent.continue()`, which never sets
 * the session flag, so reading that flag alone refused every steer for those
 * runs as `not_streaming` from start to finish. On mai on 2026-10-18 such a run
 * was registered and running tools the whole time, and the teammate replies sent
 * to it waited about 14 minutes, until it ended. Both kinds of run drain pi's
 * steering queue at each tool-call seam, so either flag means a steer can join.
 *
 * Neither flag is set between turns or once a run has finished, and a
 * compacting run is refused on its own check (`isCompacting`).
 */
export function isAgentSessionStreaming(session: Pick<AgentSession, "isStreaming" | "agent">): boolean {
  return session.isStreaming || session.agent.state.isStreaming;
}

/**
 * Why the attempt's run takes no mid-turn message, or undefined when it takes
 * them (`runs.ts` `EmbeddedRunSteeringClosure`). The owner's one turn in a chat
 * another instance opened holds the owner's tools, a scheduled task's run in an
 * existing chat is the job's run, and a typed system-entry turn run without
 * tools or with its reply hidden would answer a message that joined it without
 * tools, or not at all; so no other message joins any of them mid-turn, and
 * each waits for a turn of its own. A model-fallback continuation of an
 * ordinary turn, and a system-entry turn with tools and a visible reply, stay
 * open.
 */
export function resolveRunSteeringClosure(
  params: Pick<
    RunEmbeddedPiAgentParams,
    | "ownerAuthoritySource"
    | "closedToSteering"
    | "inputSystemEntry"
    | "inputSystemEntries"
    | "disableTools"
    | "suppressAssistantDisplay"
  >,
): EmbeddedRunSteeringClosure | undefined {
  if (params.ownerAuthoritySource === "owner-turn") {
    return "owner-turn";
  }
  if (params.closedToSteering) {
    return params.closedToSteering;
  }
  const systemEntryTurn = params.inputSystemEntry !== undefined || (params.inputSystemEntries?.length ?? 0) > 0;
  return systemEntryTurn && (params.disableTools || params.suppressAssistantDisplay)
    ? "passive-system-entry"
    : undefined;
}

/**
 * The handle an attempt registers for its run (`setActiveEmbeddedRun`): how a
 * mid-turn message is steered into the run, whether the run takes one now, and
 * how it is aborted.
 */
export function createEmbeddedRunQueueHandle(params: {
  session: AgentSession;
  isCompacting: () => boolean;
  abort: () => void;
  origin: EmbeddedRunOrigin;
  closedToSteering?: EmbeddedRunSteeringClosure;
}): EmbeddedPiQueueHandle {
  const { session } = params;
  return {
    queueMessage: async (text: string) => {
      await session.steer(text);
    },
    // Mid-run injection: reaches the LLM (pi converts custom -> user) and
    // persists as one custom_message. Player One's readers may project its clean
    // details.displayText while the model-facing content stays hidden.
    // Mirrors the sessions_yield steer. Returns
    // the exact object pushed onto pi's steering queue -- pi re-emits it by
    // reference at the drain seam and steering-pending.ts uses identity to
    // detect the drain.
    steerCustom: (message) => {
      const msg = {
        role: "custom" as const,
        customType: message.customType,
        content: message.content,
        display: message.display ?? false,
        details: message.details,
        timestamp: Date.now(),
      };
      session.agent.steer(msg);
      return msg;
    },
    steerMessage: (message) => {
      session.agent.steer(message);
      return message;
    },
    isStreaming: () => isAgentSessionStreaming(session),
    isCompacting: params.isCompacting,
    abort: params.abort,
    origin: params.origin,
    sourceId: createEmbeddedRunSourceId(params.origin),
    ...(params.closedToSteering ? { closedToSteering: params.closedToSteering } : {}),
  };
}
