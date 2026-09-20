/**
 * The host agent's answer, on the exchange that asked for it.
 *
 * A peer sends a message, the agent that runs here answers, and that answer
 * goes back down the stream the peer is already holding open. This is the whole
 * of the reply path for a message inside a task, and it is the standard A2A
 * shape rather than an Easy one: `docs/conversations.md` puts replies and
 * questions on responses, streaming and task updates, and a general A2A client
 * with no inbound endpoint of its own gets exactly this and nothing less.
 *
 * WHY NOT A CALL BACK TO THE PEER. It was the first design and it was wrong
 * twice over. It needs an address for the importer, which nothing records and
 * which a peer must not be allowed to assert; and it needs the importer to be
 * reachable from the internet, which an instance behind NAT is not. Streaming
 * needs neither. A proactive message AFTER the exchange has ended is a
 * different mechanism with a different authorisation, and it is not this one.
 *
 * TWO LAYERS, AND THE SPLIT IS THE POINT. `conversation/reply-source.ts` knows
 * what the agent said and applies the projection; this module knows how the
 * protocol carries it. Nothing here reads a transcript and nothing there
 * touches the SDK, so the projection's one allowlist stays in the layer that
 * holds the records.
 *
 * THE MESSAGE ID IS THE TRANSCRIPT ENTRY ID, deliberately. The peer deduplicates
 * on it, and a row has exactly one entry id for the life of the conversation,
 * so a redelivered frame is the same message rather than a second one.
 */

import type { StreamResponse } from "@a2a-js/sdk";
import {
  type A2aConversationOutput,
  type A2aReplyWatchDeps,
  watchA2aConversationReplies,
} from "../conversation/reply-source.js";
import type { A2aHopAdvance } from "../conversation/hop-guard.js";
import type { TeamChatCausalChain } from "../../sessions/team-chat.js";
import { notifyA2aTaskState } from "../conversation/native-state.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { advanceA2aContextChain } from "../store/contexts.js";
import { recordA2aTaskState } from "../store/tasks.js";
import type { A2aPublicPart, A2aProjectable } from "../projection/public.js";
import type { A2aContext } from "../store/types.js";
import { writeEasyWireEnvelope } from "../wire/envelope.js";
import { a2aSdkTaskStateName } from "./sdk-mapping.js";
import type { A2aSdk } from "./sdk-load.js";
import { logA2aRefusal } from "./refusals.js";

const log = createSubsystemLogger("a2a-protocol");

/** The generator the stream drives, so a test can hand it a scripted one. */
export type A2aReplyWatcher = (params: {
  localSessionKey: string;
  sinceEntryId?: string;
  project?: (item: A2aProjectable) => A2aPublicPart[] | null;
  deps?: A2aReplyWatchDeps;
}) => AsyncGenerator<A2aConversationOutput, void, undefined>;

export type A2aReplyStreamDeps = {
  sdk: A2aSdk;
  watchReplies?: A2aReplyWatcher;
  /** The projection the handler was given, threaded down to the row reader. */
  project?: (item: A2aProjectable) => A2aPublicPart[] | null;
  /** Advance the conversation's durable chain, so the loop is bounded outbound too. */
  advanceChain?: (contextKey: string) => Promise<A2aHopAdvance>;
  watchDeps?: A2aReplyWatchDeps;
  now?: () => number;
};

function sdkParts(parts: readonly A2aPublicPart[]): Array<Record<string, unknown>> {
  return parts.map((part) =>
    part.kind === "text"
      ? { text: part.text }
      : {
          filename: part.name,
          ...(part.mimeType ? { mediaType: part.mimeType } : {}),
          url: part.uri,
        },
  );
}

/**
 * Everything the conversation's agent says for this task, until it settles.
 *
 * Each reply is a `working` status carrying the message, which is the frame the
 * client already reads as both a state and a message; the terminal frame is
 * `completed` when the turn genuinely finished. A watch that hit its deadline
 * yields NOTHING terminal on purpose: the run outlived the peer's patience, the
 * task is not finished, and saying otherwise would be the optimism
 * `docs/conversations.md` forbids.
 *
 * THE CHAIN IS ADVANCED PER REPLY, so an agent answering an agent across two
 * instances walks the same bound a local exchange walks. At the bound the
 * reply is not sent: the exchange is over, and the peer is told the task
 * failed rather than left holding a stream that has quietly stopped saying
 * anything.
 */
export async function* streamA2aConversationReplies(params: {
  conversation: A2aContext;
  peerTaskId: string;
  grantId: string;
  publishedAgentName: string;
  sinceEntryId?: string;
  deps: A2aReplyStreamDeps;
}): AsyncGenerator<StreamResponse, void, undefined> {
  const sdk = params.deps.sdk;
  const now = params.deps.now ?? Date.now;
  const watch = params.deps.watchReplies ?? watchA2aConversationReplies;
  const advanceChain = params.deps.advanceChain ?? ((contextKey: string) => advanceA2aContextChain(contextKey));
  // What this task actually produced, reported at `settle`. Declared before the
  // frames so the settle closure reads the final counts and not a snapshot.
  let projected = 0;
  let rowsRead = 0;
  // ONE HOP PER TURN, NOT PER ROW, because that is what one hop means
  // everywhere else. A local teammate send takes exactly one
  // (`agents/team-chat/runtime.ts`: `nextWakeChain` on the send), and a host's
  // answer to a peer is one causal step whether the agent wrote it in one
  // assistant row or five. Advancing per projected ROW made an ordinary turn
  // cost five, so a bound meant as a loop guard measured conversation length
  // instead. Taken lazily on the first row, so a turn that answers with
  // nothing spends nothing.
  let turnChain: TeamChatCausalChain | undefined;

  const statusFrame = (state: string, message?: Record<string, unknown>): StreamResponse =>
    sdk.StreamResponse.fromJSON({
      statusUpdate: {
        taskId: params.peerTaskId,
        contextId: params.conversation.peerContextId,
        status: {
          state,
          timestamp: new Date(now()).toISOString(),
          ...(message ? { message } : {}),
        },
      },
    });

  /**
   * End the task, and say what it produced.
   *
   * A TASK THAT COMPLETES HAVING SENT NOTHING IS LEGITIMATE AND MUST NOT BE
   * INVISIBLE. An agent may end a turn with a tool call and no text, so this is
   * neither an error nor a refusal; but it is also exactly what a broken
   * projection looks like, and when that happened every other observable stayed
   * green -- the task said `completed`, the peer's client saw a clean terminal
   * frame, and the only tell was a hop chain that had not advanced. One line
   * and one count, so an operator and a test can see it directly.
   */
  const settle = async (state: "completed" | "failed"): Promise<StreamResponse> => {
    const stored = await recordA2aTaskState({
      contextKey: params.conversation.contextKey,
      grantId: params.grantId,
      peerTaskId: params.peerTaskId,
      state,
      now,
    });
    if (state === "completed" && projected === 0) {
      log.info(
        `evt=a2a_task_completed_silent grant=${params.grantId} context=${params.conversation.contextKey}` +
          ` task=${params.peerTaskId} rowsRead=${rowsRead} projected=0`,
      );
    }
    notifyA2aTaskState({
      grantId: params.grantId,
      contextKey: params.conversation.contextKey,
      taskKey: stored.taskKey,
      localSessionKey: params.conversation.localSessionKey,
      state: stored.state,
      cancelRequested: stored.cancelRequestedAtMs !== undefined,
      ...(stored.localJobId ? { localJobId: stored.localJobId } : {}),
      projectedMessages: projected,
      atMs: now(),
    });
    return statusFrame(a2aSdkTaskStateName(state) ?? "TASK_STATE_UNSPECIFIED", undefined);
  };

  for await (const output of watch({
    localSessionKey: params.conversation.localSessionKey,
    ...(params.sinceEntryId ? { sinceEntryId: params.sinceEntryId } : {}),
    ...(params.deps.project ? { project: params.deps.project } : {}),
    ...(params.deps.watchDeps ? { deps: params.deps.watchDeps } : {}),
  })) {
    if (output.kind === "settled") {
      rowsRead = output.rowsRead ?? rowsRead;
      if (output.resynced) {
        // Not a refusal: the answer still crossed. It is the one observable for
        // a chat being compacted, rewound or simply written faster than one
        // read walks while a peer is waiting on it, so it is reported.
        log.info(
          `evt=a2a_reply_mark_resynchronised grant=${params.grantId} context=${params.conversation.contextKey}` +
            ` task=${params.peerTaskId} times=${output.resynced}`,
        );
      }
      if (output.reason === "turn_settled") {
        yield await settle("completed");
      } else if (output.reason === "unreadable") {
        logA2aRefusal({ stage: "reply_stream", reason: "chat_deleted", detail: output.detail ?? "" });
        yield await settle("failed");
      } else {
        // Deadline. Nothing terminal, on purpose: see the docstring.
        logA2aRefusal({ stage: "reply_stream", reason: "deadline", detail: output.detail ?? "" });
      }
      return;
    }

    if (!turnChain) {
      const hop = await advanceChain(params.conversation.contextKey);
      if (!hop.ok) {
        logA2aRefusal({
          stage: "reply_stream",
          reason: "hop_limit_exceeded",
          detail: `hop ${hop.hop} of ${hop.limit}`,
        });
        yield await settle("failed");
        return;
      }
      turnChain = hop.chain;
    }

    projected += 1;
    yield statusFrame(a2aSdkTaskStateName("working") ?? "TASK_STATE_WORKING", {
      messageId: output.reply.entryId,
      contextId: params.conversation.peerContextId,
      taskId: params.peerTaskId,
      role: "ROLE_AGENT",
      parts: sdkParts(output.reply.parts),
      metadata: writeEasyWireEnvelope({
        author: { kind: "agent", displayName: params.publishedAgentName },
        contextId: params.conversation.peerContextId,
        chain: turnChain,
      }),
    });
  }
}
