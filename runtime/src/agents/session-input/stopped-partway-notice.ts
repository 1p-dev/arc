/**
 * Tracks whether a queued session-input turn started observable or unobservable
 * work (a tool call, visible answer output, a spawned CLI subprocess, or an
 * ACP prompt already sent over the wire) so a failed turn is never repeated
 * partway through, and formats the chat notice telling the person it stopped
 * partway.
 */

import { onAgentEvent } from "../../infra/agent-events.js";
import { markAgentRunWorkWatched, onAgentRunWorkStarted, type AgentRunWorkKind } from "../../infra/agent-run-work.js";
import type { QueuedSessionInput } from "./types.js";

const WORK_KIND_PRIORITY: Record<AgentRunWorkKind, number> = {
  unobservable: 1,
  answer: 2,
  tool: 3,
};

function mergeWorkKind(current: AgentRunWorkKind | undefined, next: AgentRunWorkKind): AgentRunWorkKind {
  if (!current) {
    return next;
  }
  return WORK_KIND_PRIORITY[next] > WORK_KIND_PRIORITY[current] ? next : current;
}

/** Whether an `assistant` stream payload carries visible answer text or media. */
export function hasVisibleAssistantEventData(data: Record<string, unknown> | undefined): boolean {
  if (!data) {
    return false;
  }
  if (typeof data.delta === "string" && data.delta.trim().length > 0) {
    return true;
  }
  if (typeof data.text === "string" && data.text.trim().length > 0) {
    return true;
  }
  if (Array.isArray(data.mediaUrls) && data.mediaUrls.some((url) => typeof url === "string" && url.trim().length > 0)) {
    return true;
  }
  if (data.audioAsVoice === true) {
    return true;
  }
  return false;
}

function isPostCompactionPreTurnRunId(parentRunId: string, candidateRunId: string): boolean {
  return candidateRunId.startsWith(`${parentRunId}:post-compaction-check:`);
}

/**
 * Watches a queued run for any tool call, visible assistant output, or
 * unobservable external execution start (`cli-runner`, ACP `session/prompt`,
 * or an unexpected attempt throw). Also propagates tool/unobservable signals
 * from embedded `post-compaction-check` pre-turns running under child run ids.
 * Thinking-only output does not mark the turn as started.
 */
export function watchTurnWorkStarted(
  runId: string,
  opts?: { onStarted?: (kind: AgentRunWorkKind) => void; markWatched?: boolean },
): {
  started: () => AgentRunWorkKind | undefined;
  release: () => void;
} {
  let work: AgentRunWorkKind | undefined;
  const releaseWatched = opts?.markWatched === true ? markAgentRunWorkWatched(runId) : () => {};
  const record = (next: AgentRunWorkKind) => {
    const merged = mergeWorkKind(work, next);
    if (merged !== work) {
      work = merged;
      opts?.onStarted?.(merged);
    }
  };
  const stopAgentEvents = onAgentEvent((event) => {
    const isParent = event.runId === runId;
    if (!isParent) {
      if (event.stream === "tool" && isPostCompactionPreTurnRunId(runId, event.runId)) {
        record("tool");
      }
      return;
    }
    if (event.stream === "tool") {
      record("tool");
      return;
    }
    if (event.stream === "assistant" && hasVisibleAssistantEventData(event.data)) {
      record("answer");
      return;
    }
    if (event.stream === "lifecycle" && event.data.phase === "error" && event.data.overloadedEnd === "partway") {
      record("answer");
    }
  });
  const stopWorkEvents = onAgentRunWorkStarted((event) => {
    if (event.runId === runId) {
      record(event.kind);
      return;
    }
    if ((event.kind === "tool" || event.kind === "unobservable") && isPostCompactionPreTurnRunId(runId, event.runId)) {
      record(event.kind);
    }
  });
  return {
    started: () => work,
    release: () => {
      releaseWatched();
      stopAgentEvents();
      stopWorkEvents();
    },
  };
}

export function stoppedAfterPhrase(work: AgentRunWorkKind): string {
  switch (work) {
    case "tool":
      return "after running a tool";
    case "answer":
      return "after part of an answer was written";
    case "unobservable":
      return "after starting, so part of the work may already be done";
  }
}

/** Plain-English notice written in the target chat when a queued turn stopped partway. */
export function stoppedPartwayChatText(item: QueuedSessionInput, work: AgentRunWorkKind): string {
  const after = stoppedAfterPhrase(work);
  const input = item.payload.input;
  if (input.kind === "system") {
    const data = input.data;
    if (input.type === "operator-request" && data?.source === "operator-request") {
      if (data.event === "answered") {
        return `Your Inbox answer started a turn, but it stopped partway ${after}. Arc won't run it again; check what was done before trying again.`;
      }
      if (data.event === "reply") {
        return `Your Inbox reply started a turn, but it stopped partway ${after}. Arc won't run it again; check what was done before trying again.`;
      }
    }
    if (input.type === "timer-callback") {
      return `A scheduled timer's turn stopped partway ${after}. Arc won't run it again; check what was done before trying again.`;
    }
    if (input.type === "scheduled-task-alert") {
      return `A scheduled task alert's turn stopped partway ${after}. Arc won't run it again; check what was done before trying again.`;
    }
  }
  if (input.kind === "user" && input.teamChat?.record) {
    return `A message from another agent started a turn, but it stopped partway ${after}. Arc won't run it again; check what was done before trying again.`;
  }
  return `This turn stopped partway ${after}. Arc won't run it again; check what was done before trying again.`;
}
