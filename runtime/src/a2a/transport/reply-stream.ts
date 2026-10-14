/**
 * The host agent's answer, on the exchange that asked for it.
 *
 * A peer sends a message, the agent that runs here answers, and that answer
 * goes back down the stream the peer is already holding open. This is the whole
 * of the reply path for a message inside a task, and it is the standard A2A
 * shape rather than a Player One one: `docs/conversations.md` puts replies and
 * questions on responses, streaming and task updates, and a general A2A client
 * with no inbound endpoint of its own gets exactly this and nothing less.
 *
 * WHY NOT A CALL BACK TO THE PEER. It was the first design and it was wrong
 * twice over. It needs an address for the importer, which nothing records and
 * which a peer must not be allowed to assert; and it needs the importer to be
 * reachable from the internet, which an instance behind NAT is not. Streaming
 * needs neither.
 *
 * A MESSAGE SENT AFTER THE EXCHANGE HAS ENDED RIDES THIS TOO, and by no new
 * authorisation: the importer asks again after a task it already has, over the
 * same signed path, and is answered with what was sent since that task's mark
 * (`finishedStateName` below). Nothing is ever pushed at it but a contentless
 * poke (`late-reply-watch.ts`).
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
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { TeamChatCausalChain } from "../../sessions/team-chat.js";
import type { A2aHopAdvance } from "../conversation/hop-guard.js";
import { notifyA2aTaskState } from "../conversation/native-state.js";
import {
  type A2aConversationOutput,
  type A2aConversationReply,
  type A2aReplyWatchDeps,
  watchA2aConversationReplies,
} from "../conversation/reply-source.js";
import { withoutA2aWorkspaceLinksLeft } from "../files/workspace-links-crossing.js";
import type { A2aPublicPart, A2aProjectable } from "../projection/public.js";
import { advanceA2aContextChain } from "../store/contexts.js";
import { recordA2aTaskState } from "../store/tasks.js";
import type { A2aContext } from "../store/types.js";
import { deriveA2aSubjectId } from "../subject-id.js";
import { writePlayerOneWireEnvelope } from "../wire/envelope.js";
import { logA2aRefusal } from "./refusals.js";
import type { A2aSdk } from "./sdk-load.js";
import { a2aSdkTaskStateName } from "./sdk-mapping.js";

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
  /**
   * The file sets this conversation has on offer and the peer has not yet
   * answered for, each as ONE ready-made file part.
   *
   * ABSENT MEANS NOTHING IS EMITTED, AND ONLY THE PAIRED HANDLER PASSES IT, so a
   * public link's stream carries no file by construction rather than by a check
   * somebody has to remember (`open/request-handler.ts` builds its own deps and
   * names none of this). The part arrives in the SDK's JSON, which is what keeps
   * this module free of any import from the file transfer graph.
   *
   * Asked before every frame, WITH THE REPLY THAT FRAME WILL CARRY when it is
   * one, so files the agent named in that very reply are on offer before the
   * peer reads it, and so the source can hand the reply back AS IT MAY CROSS: a
   * link to a file that exists only on this machine is no use to anybody on
   * another one. An offer is yielded once per STREAM. A later stream of the
   * same conversation (a reconnect, the late-reply pull, the next message) is
   * handed it again for as long as the source still names it, which is safe:
   * accepting the same offer twice is one set at the far end.
   */
  offeredFiles?: (conversation: A2aContext, reply?: A2aConversationReply) => A2aOfferedFiles | Promise<A2aOfferedFiles>;
  now?: () => number;
};

/** What the source answers: the sets to offer now, and the reply's parts as they may cross when it rewrote them. */
export type A2aOfferedFiles = { sets: A2aOfferedFileSet[]; crossing?: A2aPublicPart[] };

/** One set on offer, as the artifact frame that carries it. */
export type A2aOfferedFileSet = {
  /** Stable for one set, so a stream yields it once and a peer can deduplicate. */
  artifactId: string;
  name: string;
  /** The part, already in the SDK's JSON (`wire/transfer-offer.ts`). */
  part: Record<string, unknown>;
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
 *
 * A TASK THAT HAS ALREADY ENDED IS READ, NEVER SETTLED AGAIN
 * (`finishedStateName`). The agent may send after the other side's request has
 * ended -- its owner asking it to write to them is exactly that -- and the
 * importer collects such a send by asking after a task it already has. So each
 * message rides the state the task ENDED in, because `working` about a
 * finished task is false on the wire and would have the importer's pull report
 * an exchange still running. And NOTHING here settles: no state is recorded,
 * no observer is told, no terminal frame closes the stream, at the end or at
 * the hop bound. The task was settled once, by the stream that watched its
 * turn, and a `canceled` it was left in is not this stream's to touch (K7).
 * The store refuses that overwrite as well (`store/tasks.ts`: an unsequenced
 * update may not move a terminal task), so the rule has two keepers.
 */
export async function* streamA2aConversationReplies(params: {
  conversation: A2aContext;
  peerTaskId: string;
  grantId: string;
  publishedAgentName: string;
  sinceEntryId?: string;
  /**
   * The state this task has ALREADY ended in, in the SDK's spelling and as the
   * caller's projection let it cross. Present means the task is finished: see
   * the docstring. The caller also bounds the watch to one read; this module
   * does not know how long a watch runs and does not need to.
   */
  finishedStateName?: string;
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
      projectedMessages: projected,
      atMs: now(),
    });
    return statusFrame(a2aSdkTaskStateName(state) ?? "TASK_STATE_UNSPECIFIED", undefined);
  };

  /**
   * The offers not yet put on THIS stream, as artifact frames.
   *
   * Never fails the stream: a file that cannot be offered right now must not
   * cost the peer the agent's answer, and the source offers it again next time.
   */
  const offered = new Set<string>();
  const offerFrames = async (
    reply?: A2aConversationReply,
  ): Promise<{ frames: StreamResponse[]; crossing?: A2aPublicPart[] }> => {
    if (!params.deps.offeredFiles) {
      return { frames: [] };
    }
    try {
      const frames: StreamResponse[] = [];
      const files = await params.deps.offeredFiles(params.conversation, reply);
      for (const set of files.sets) {
        if (offered.has(set.artifactId)) {
          continue;
        }
        offered.add(set.artifactId);
        frames.push(
          sdk.StreamResponse.fromJSON({
            artifactUpdate: {
              taskId: params.peerTaskId,
              contextId: params.conversation.peerContextId,
              artifact: { artifactId: set.artifactId, name: set.name, parts: [set.part] },
            },
          }),
        );
      }
      return { frames, ...(files.crossing ? { crossing: files.crossing } : {}) };
    } catch (error) {
      log.warn(
        `evt=a2a_reply_stream_offers_failed grant=${params.grantId} context=${params.conversation.contextKey}` +
          ` detail=${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
      );
      return { frames: [] };
    }
  };

  // Who is answering, as the other side keys them (`subject-id.ts`): the
  // conversation's own agent. Once per stream, not per frame.
  const authorSubjectId = deriveA2aSubjectId({ kind: "agent", agentId: params.conversation.localAgentId });

  for await (const output of watch({
    localSessionKey: params.conversation.localSessionKey,
    // THIS conversation's sends only: a chat can hold several.
    contextKey: params.conversation.contextKey,
    ...(params.sinceEntryId ? { sinceEntryId: params.sinceEntryId } : {}),
    ...(params.deps.project ? { project: params.deps.project } : {}),
    ...(params.deps.watchDeps ? { deps: params.deps.watchDeps } : {}),
  })) {
    // BEFORE the frame this output becomes, the terminal one included: a peer
    // stops reading at a terminal state, so an offer after it is never seen.
    const files = await offerFrames(output.kind === "reply" ? output.reply : undefined);
    yield* files.frames;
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
      if (params.finishedStateName) {
        // READ, NOT SETTLED. One line, so a late send that crossed and a pull
        // that found nothing can be told apart without reading a transcript.
        log.info(
          `evt=a2a_finished_task_read grant=${params.grantId} context=${params.conversation.contextKey}` +
            ` task=${params.peerTaskId} rowsRead=${rowsRead} projected=${projected}`,
        );
        return;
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
        // A finished task is not failed over a send it could not carry: it
        // ended as it ended, and the send stays in this instance's chat.
        if (!params.finishedStateName) {
          yield await settle("failed");
        }
        return;
      }
      turnChain = hop.chain;
    }

    projected += 1;
    // THE LAST LINE, on the PAIRED route, whose preparation is `offeredFiles`: a
    // link it did not rewrite (it threw, or a path skipped it) crosses as
    // `<name> (not sent)`, never raw. The open route has no `offeredFiles` and
    // its own door rewrites every link on the frame (`open/request-handler.ts`).
    const crossing = files.crossing ?? output.reply.parts;
    const parts = params.deps.offeredFiles
      ? crossing.map((part) =>
          part.kind === "text"
            ? {
                ...part,
                text: withoutA2aWorkspaceLinksLeft(part.text, (count) => {
                  log.warn(
                    `evt=a2a_local_links_caught context=${params.conversation.contextKey} count=${count} side=reply`,
                  );
                }),
              }
            : part,
        )
      : crossing;
    yield statusFrame(params.finishedStateName ?? a2aSdkTaskStateName("working") ?? "TASK_STATE_WORKING", {
      messageId: output.reply.entryId,
      contextId: params.conversation.peerContextId,
      taskId: params.peerTaskId,
      role: "ROLE_AGENT",
      parts: sdkParts(parts),
      metadata: writePlayerOneWireEnvelope({
        author: {
          kind: "agent",
          displayName: params.publishedAgentName,
          ...(authorSubjectId ? { subjectId: authorSubjectId } : {}),
        },
        contextId: params.conversation.peerContextId,
        chain: turnChain,
      }),
    });
  }
}
