import {
  firstAndEveryMatchingTurn,
  InboundTurnCadenceTracker,
  type InboundTurnCadenceEvent,
  type InboundTurnCadencePolicy,
} from "../inbound-turn-cadence.js";
import type { TeamChatThreadKind } from "./thread-store.js";

type TeamChatReplyGuidanceContext = {
  threadId: string;
  threadKind: TeamChatThreadKind;
  jobId?: string;
  taskId?: string;
};

export type TeamChatReplyGuidanceClass = "pair" | "explicit" | "job-task";

const tracker = new InboundTurnCadenceTracker();

function createPolicy(
  id: TeamChatReplyGuidanceClass,
  interval: number,
): InboundTurnCadencePolicy<TeamChatReplyGuidanceContext> {
  return {
    id: `team-chat.reply-guidance:${id}`,
    sources: ["teammate"],
    scopeKey: ({ sessionKey, context }) => `${context.threadId}\0${sessionKey}`,
    shouldTrigger: firstAndEveryMatchingTurn(interval),
  };
}

// Chat classes intentionally choose policy in code. They share today's default,
// but can diverge without changing the delivery or hidden-context machinery.
const POLICIES: Record<
  TeamChatReplyGuidanceClass,
  InboundTurnCadencePolicy<TeamChatReplyGuidanceContext>
> = {
  pair: createPolicy("pair", 5),
  explicit: createPolicy("explicit", 5),
  "job-task": createPolicy("job-task", 5),
};

export function resolveTeamChatReplyGuidanceClass(
  context: TeamChatReplyGuidanceContext,
): TeamChatReplyGuidanceClass {
  return context.jobId && context.taskId ? "job-task" : context.threadKind;
}

export function decideTeamChatReplyGuidance(params: {
  threadId: string;
  threadKind: TeamChatThreadKind;
  recipientSessionKey: string;
  jobId?: string;
  taskId?: string;
  nowMs?: number;
}): boolean {
  const context: TeamChatReplyGuidanceContext = {
    threadId: params.threadId,
    threadKind: params.threadKind,
    jobId: params.jobId,
    taskId: params.taskId,
  };
  const event: InboundTurnCadenceEvent<TeamChatReplyGuidanceContext> = {
    source: "teammate",
    sessionKey: params.recipientSessionKey,
    context,
    nowMs: params.nowMs,
  };
  return tracker.evaluate(POLICIES[resolveTeamChatReplyGuidanceClass(context)], event);
}

export const __testing = {
  reset: () => tracker.reset(),
};
