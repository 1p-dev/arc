import type { AgentSession } from "@earendil-works/pi-coding-agent/core/agent-session";
import { withTimeout } from "../../../infra/timeout.js";
import { getRawSessionAppendMessage } from "../../session-tool-result-guard.js";
import {
  createEmbeddedRunSourceId,
  type EmbeddedPiQueueHandle,
  type EmbeddedRunOrigin,
  type EmbeddedRunSteeringClosure,
} from "../runs.js";
import type { RunEmbeddedPiAgentParams } from "./params.js";
import { unsteerFromSession } from "./unsteer.js";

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
    | "compactOnly"
  >,
): EmbeddedRunSteeringClosure | undefined {
  // A run that only compacts makes no model call a message could join.
  if (params.compactOnly) {
    return "compaction";
  }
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
  abort: (reason?: unknown) => void;
  origin: EmbeddedRunOrigin;
  closedToSteering?: EmbeddedRunSteeringClosure;
  /** The run holds the owner's authority for its turn (`EmbeddedPiQueueHandle.ownerTurn`). */
  ownerTurn?: boolean;
  /** That authority is the session's own stamp (`EmbeddedPiQueueHandle.ownerBySessionStamp`). */
  ownerBySessionStamp?: boolean;
  /**
   * The attempt's run signal. Once it has aborted (Stop, a run timeout, a
   * yield) the run is ending and answers nothing more, so a steer is refused
   * as not streaming and its sender's fallback gives it a turn of its own.
   * pi's flags stay set while it unwinds, so they cannot say this.
   */
  runAbortSignal: AbortSignal;
  /** The run this handle is, whose held turn origin the steer check reads at push (`steerEmbeddedPiMessages`). */
  runId?: string;
  /** The turn's own start id (`EmbeddedPiQueueHandle.turnStartId`). */
  turnStartId?: string;
}): EmbeddedPiQueueHandle {
  const { session } = params;
  return {
    ...(params.runId ? { runId: params.runId } : {}),
    ...(params.turnStartId ? { turnStartId: params.turnStartId } : {}),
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
    // Until pi drains it at a seam, a steer can still be taken back (unsteer.ts).
    unsteer: (refs) => unsteerFromSession(session, refs, params.runAbortSignal),
    isStreaming: () => !params.runAbortSignal.aborted && isAgentSessionStreaming(session),
    isCompacting: params.isCompacting,
    abort: params.abort,
    origin: params.origin,
    sourceId: createEmbeddedRunSourceId(params.origin),
    ...(params.closedToSteering ? { closedToSteering: params.closedToSteering } : {}),
    ...(params.ownerTurn ? { ownerTurn: true } : {}),
    ...(params.ownerBySessionStamp ? { ownerBySessionStamp: true } : {}),
    ...(session?.sessionManager
      ? {
          passiveTranscriptWriter: {
            sessionManager: session.sessionManager,
            rawAppendMessage: getRawSessionAppendMessage(session.sessionManager),
          },
        }
      : {}),
  };
}

/**
 * Stop the attempt's run, as its `abortRun` does on Stop, a run timeout or an
 * outside abort: the run's own signal, then every message still queued in pi
 * is taken out of the run, then pi is aborted. Returns whether pi held any.
 *
 * pi runs the agent again after any run while a message is queued, an aborted
 * one included (the tail of `AgentSession._handlePostAgentRun` returns
 * `agent.hasQueuedMessages()`), and its agent loop reads the steering queue at
 * a tool-call seam after an abort as well. Behind the attempt's stream guard
 * (`run-abort-stream-guard.ts`) that turn's model call is answered as aborted,
 * so a user's message queued when Stop landed was drained into an empty
 * aborted turn and settled as delivered: taken and never answered, with
 * neither webchat's paused queue nor a channel's requeue getting it back
 * (#71). Taken out here, it never enters the stopped run, and the attempt's
 * teardown settles it lost with reason "aborted"
 * (`flushPendingMidTurnSteersForSession`), as it does for a continue run
 * (`continue-agent-run.ts`). pi can only clear its queues whole, so an
 * untracked runtime steer (subagent announce, disk safeguard) goes too: it has
 * no owner to hand it back to, and is dropped as it is when a stopped continue
 * run's session is disposed.
 *
 * A yield stops the run through the signal alone (`attempt.ts`), because it
 * queues its own interrupt message for pi to read first.
 */
export function stopEmbeddedRun(params: {
  session: Pick<AgentSession, "agent" | "clearQueue" | "abort">;
  runAbortController: AbortController;
  reason: unknown;
  /** Runs before pi is aborted: the attempt aborts a compaction in flight. */
  beforeSessionAbort?: () => void;
}): boolean {
  params.runAbortController.abort(params.reason);
  const heldQueuedMessages = params.session.agent.hasQueuedMessages();
  if (heldQueuedMessages) {
    params.session.clearQueue();
  }
  params.beforeSessionAbort?.();
  void params.session.abort();
  return heldQueuedMessages;
}

/** How long a run stopped before its prompt waits for pi to finish that prompt. */
const STOPPED_PROMPT_SETTLE_MS = 5_000;

/**
 * Wait for pi's prompt in a run that was stopped before the prompt began, so
 * the caller's words are in the transcript before the attempt tears down.
 *
 * A voice turn whose caller left while it waited in the session lane starts
 * with its abort already fired: the attempt stops the run, then prompts. pi
 * appends the user message a few async steps into `prompt()`, and the
 * attempt's `abortable` rejects at once on a fired signal, so the teardown
 * could dispose the session first and whether the words landed was a race.
 * Behind the stream guard (`run-abort-stream-guard.ts`) the prompt's model
 * call is answered as aborted, so waiting for it reaches no provider and runs
 * no tool; it ends with the words and an empty aborted reply. The wait is
 * bounded and never throws, and the attempt then treats the stop as before.
 */
export async function settleStoppedRunPrompt(prompting: Promise<unknown>): Promise<void> {
  try {
    await withTimeout(() => prompting, { timeoutMs: STOPPED_PROMPT_SETTLE_MS, label: "stopped run prompt" });
  } catch {
    // A prompt that failed or outlived the bound leaves the stop as it was.
  }
}
