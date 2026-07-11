import crypto from "node:crypto";
import type { callGateway } from "../../gateway/call.js";
import type {
  TeamChatRecord,
  TeamChatReplyRoute,
  TeamChatRunContext,
} from "../../sessions/team-chat.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";
import { AGENT_LANE_NESTED } from "../lanes.js";
import type { spawnSubagentDirect } from "../subagent-spawn.js";
import { jsonResult } from "../tools/common.js";
import {
  resolveAgentChatTarget,
  type AgentChatRuntimeOptions,
  type AgentChatToolContext,
} from "./target.js";
import {
  enqueueTeamChatPost,
  getTeamChatPost,
  getTeamChatThread,
  openTeamChatThread,
  recordTeamChatRun,
  releaseTeamChatTurn,
  reserveTeamChatTurn,
  type TeamChatThread,
  withTeamChatThreadLock,
} from "./thread-store.js";

export type TeamChatRuntimeDeps = {
  callGateway: typeof callGateway;
  spawnSubagent: typeof spawnSubagentDirect;
};

type OrientedThread = {
  thread: TeamChatThread;
  senderAgentId: string;
  senderSessionKey: string;
  recipientAgentId: string;
  recipientSessionKey: string;
  firstContact: boolean;
};

export type StartedTeamChatExchange = {
  thread: TeamChatThread;
  runId: string;
  outgoing: TeamChatRecord;
  incoming: TeamChatRecord;
  pausedAfter: boolean;
};

export function teamChatThreadStatus(thread: TeamChatThread) {
  return {
    threadId: thread.threadId,
    state: thread.state,
    requesterAgentId: thread.requesterAgentId,
    requesterSessionKey: thread.requesterSessionKey,
    targetAgentId: thread.targetAgentId,
    targetSessionKey: thread.targetSessionKey,
    turnBudget: thread.turnBudget,
    turnsUsed: thread.turnsUsed,
    turnsRemaining: Math.max(0, thread.turnBudget - thread.turnsUsed),
    pausedReason: thread.pausedReason,
    lastRunId: thread.lastRunId,
  };
}

function orientThread(
  thread: TeamChatThread,
  context: AgentChatToolContext,
): OrientedThread | undefined {
  if (context.requesterSessionKey === thread.requesterSessionKey) {
    return {
      thread,
      senderAgentId: thread.requesterAgentId,
      senderSessionKey: thread.requesterSessionKey,
      recipientAgentId: thread.targetAgentId,
      recipientSessionKey: thread.targetSessionKey,
      firstContact: thread.kind === "pair" && !thread.lastRunId,
    };
  }
  if (context.requesterSessionKey === thread.targetSessionKey) {
    return {
      thread,
      senderAgentId: thread.targetAgentId,
      senderSessionKey: thread.targetSessionKey,
      recipientAgentId: thread.requesterAgentId,
      recipientSessionKey: thread.requesterSessionKey,
      firstContact: false,
    };
  }
  return undefined;
}

export async function resolveTeamChatThread(params: {
  args: Record<string, unknown>;
  context: AgentChatToolContext;
  deps: TeamChatRuntimeDeps;
  turnBudget: number;
}): Promise<
  | { ok: true; oriented: OrientedThread; created: boolean }
  | { ok: false; result: ReturnType<typeof jsonResult> }
> {
  const threadId = typeof params.args.threadId === "string" ? params.args.threadId.trim() : "";
  if (threadId) {
    const thread = getTeamChatThread(threadId);
    if (!thread) {
      return { ok: false, result: jsonResult({ status: "error", error: "Thread not found." }) };
    }
    const oriented = orientThread(thread, params.context);
    if (!oriented) {
      return {
        ok: false,
        result: jsonResult({
          status: "forbidden",
          error: "This session is not a thread participant.",
        }),
      };
    }
    return { ok: true, oriented, created: false };
  }

  const target = await resolveAgentChatTarget({
    context: params.context,
    sessionKey: typeof params.args.sessionKey === "string" ? params.args.sessionKey : undefined,
    label: typeof params.args.label === "string" ? params.args.label : undefined,
    agentId: typeof params.args.agentId === "string" ? params.args.agentId : undefined,
    callGateway: params.deps.callGateway,
  });
  if (!target.ok) {
    return {
      ok: false,
      result: jsonResult({
        status: target.status,
        error: target.error,
        sessionKey: target.sessionKey,
      }),
    };
  }
  const opened = openTeamChatThread({
    kind: target.target.kind,
    requesterAgentId: params.context.requesterAgentId,
    requesterSessionKey: params.context.requesterSessionKey,
    targetAgentId: target.target.targetAgentId,
    targetSessionKey: target.target.targetSessionKey,
    createdBy: params.context.requesterSessionKey,
    turnBudget: params.turnBudget,
  });
  const oriented = orientThread(opened.thread, params.context);
  if (!oriented) {
    return {
      ok: false,
      result: jsonResult({ status: "error", error: "Could not orient the new thread." }),
    };
  }
  return { ok: true, oriented, created: opened.created };
}

function buildRunContext(
  record: TeamChatRecord,
  replyRoute: TeamChatReplyRoute,
): TeamChatRunContext {
  return { record, captureReply: true, replyRoute };
}

export async function startTeamChatExchange(params: {
  oriented: OrientedThread;
  message: string;
  context: AgentChatToolContext;
  options: AgentChatRuntimeOptions;
  deps: TeamChatRuntimeDeps;
  replyRoute: TeamChatReplyRoute;
  jobId?: string;
  taskId?: string;
}): Promise<
  | { ok: true; exchange: StartedTeamChatExchange }
  | { ok: false; result: ReturnType<typeof jsonResult> }
> {
  return await withTeamChatThreadLock(params.oriented.thread.threadId, async () => {
    const current = getTeamChatThread(params.oriented.thread.threadId);
    if (!current) {
      return { ok: false, result: jsonResult({ status: "error", error: "Thread not found." }) };
    }
    const oriented = orientThread(current, params.context);
    if (!oriented) {
      return {
        ok: false,
        result: jsonResult({ status: "forbidden", error: "This session is not a participant." }),
      };
    }
    const reserved = reserveTeamChatTurn(current.threadId);
    if (!reserved.allowed || !reserved.thread) {
      return {
        ok: false,
        result: jsonResult({
          status: reserved.reason === "paused" ? "paused" : "error",
          error:
            reserved.reason === "paused"
              ? "Team chat turn budget is exhausted. Resume the thread with a fresh budget."
              : `Team chat thread is ${reserved.reason ?? "unavailable"}.`,
          thread: reserved.thread ? teamChatThreadStatus(reserved.thread) : undefined,
        }),
      };
    }

    const runSeed = crypto.randomUUID();
    const incoming: TeamChatRecord = {
      threadId: current.threadId,
      fromAgentId: oriented.senderAgentId,
      fromSessionKey: oriented.senderSessionKey,
      toAgentId: oriented.recipientAgentId,
      toSessionKey: oriented.recipientSessionKey,
      deliveryMode: "wake",
      direction: "incoming",
      runId: runSeed,
      jobId: params.jobId,
      taskId: params.taskId,
      paused: reserved.pausedAfter || undefined,
      notice: reserved.pausedAfter ? "turn_budget_paused" : undefined,
    };
    const provenance = {
      kind: "inter_session" as const,
      sourceSessionKey: oriented.senderSessionKey,
      sourceChannel: params.options.agentChannel,
      sourceTool: "oc_agent_chat",
    };

    let runId: string = runSeed;
    try {
      if (oriented.firstContact) {
        const spawned = await params.deps.spawnSubagent(
          {
            task: params.message,
            label: `team-chat-${oriented.senderAgentId}-${current.threadId.slice(0, 8)}`,
            agentId: oriented.recipientAgentId,
            sessionKey: oriented.recipientSessionKey,
            mode: "run",
            cleanup: "keep",
            expectsCompletionMessage: false,
            suppressCompletionAnnounce: true,
            inputProvenance: provenance,
            teamChat: buildRunContext(incoming, params.replyRoute),
          },
          {
            agentSessionKey: oriented.senderSessionKey,
            agentChannel: params.options.agentChannel,
            agentAccountId: params.options.agentAccountId,
            agentTo: params.options.agentTo,
            agentThreadId: params.options.agentThreadId,
            agentGroupId: params.options.agentGroupId,
            agentGroupChannel: params.options.agentGroupChannel,
            agentGroupSpace: params.options.agentGroupSpace,
            workspaceDir: params.options.workspaceDir,
          },
        );
        if (spawned.status !== "accepted" || !spawned.runId) {
          throw new Error(spawned.error ?? "Team chat target failed to spawn.");
        }
        runId = spawned.runId;
      } else {
        const response = await params.deps.callGateway<{ runId?: string }>({
          method: "agent",
          params: {
            message: params.message,
            sessionKey: oriented.recipientSessionKey,
            idempotencyKey: runSeed,
            deliver: false,
            channel: INTERNAL_MESSAGE_CHANNEL,
            lane: AGENT_LANE_NESTED,
            inputProvenance: provenance,
            teamChat: buildRunContext(incoming, params.replyRoute),
          },
          timeoutMs: 10_000,
        });
        runId = response?.runId?.trim() || runSeed;
      }
    } catch (error) {
      releaseTeamChatTurn(current.threadId);
      return {
        ok: false,
        result: jsonResult({
          status: "error",
          error: error instanceof Error ? error.message : String(error),
          threadId: current.threadId,
          sessionKey: oriented.recipientSessionKey,
        }),
      };
    }

    const updated = recordTeamChatRun(current.threadId, runId) ?? reserved.thread;
    return {
      ok: true,
      exchange: {
        thread: updated,
        runId,
        incoming: { ...incoming, runId },
        outgoing: { ...incoming, direction: "outgoing", runId },
        pausedAfter: reserved.pausedAfter === true,
      },
    };
  });
}

export async function queueTeamChatPost(params: {
  oriented: OrientedThread;
  message: string;
  context: AgentChatToolContext;
  postId?: string;
  jobId?: string;
  taskId?: string;
}): Promise<
  | { ok: true; exchange: StartedTeamChatExchange; postId: string }
  | { ok: false; result: ReturnType<typeof jsonResult> }
> {
  return await withTeamChatThreadLock(params.oriented.thread.threadId, async () => {
    const current = getTeamChatThread(params.oriented.thread.threadId);
    if (!current) {
      return { ok: false, result: jsonResult({ status: "error", error: "Thread not found." }) };
    }
    const oriented = orientThread(current, params.context);
    if (!oriented) {
      return {
        ok: false,
        result: jsonResult({ status: "forbidden", error: "This session is not a participant." }),
      };
    }
    if (oriented.firstContact) {
      return {
        ok: false,
        result: jsonResult({
          status: "error",
          error: "Use send for first contact so the target agent is spawned and briefed.",
        }),
      };
    }
    if (params.postId) {
      const existing = getTeamChatPost(params.postId);
      if (existing) {
        const samePost =
          existing.threadId === current.threadId &&
          existing.targetSessionKey === oriented.recipientSessionKey &&
          existing.descriptor.message === params.message &&
          (!params.jobId || existing.descriptor.teamChat.jobId === params.jobId) &&
          (!params.taskId || existing.descriptor.teamChat.taskId === params.taskId);
        if (!samePost) {
          return {
            ok: false,
            result: jsonResult({
              status: "error",
              error: "This idempotency key is already used by a different team-chat post.",
            }),
          };
        }
        const incoming = existing.descriptor.teamChat;
        return {
          ok: true,
          postId: existing.postId,
          exchange: {
            thread: current,
            runId: existing.postId,
            incoming,
            outgoing: { ...incoming, direction: "outgoing" },
            pausedAfter: incoming.paused === true,
          },
        };
      }
    }
    const reserved = reserveTeamChatTurn(current.threadId);
    if (!reserved.allowed || !reserved.thread) {
      return {
        ok: false,
        result: jsonResult({
          status: reserved.reason === "paused" ? "paused" : "error",
          error:
            reserved.reason === "paused"
              ? "Team chat turn budget is exhausted. Resume the thread with a fresh budget."
              : `Team chat thread is ${reserved.reason ?? "unavailable"}.`,
        }),
      };
    }
    const postId = params.postId?.trim() || crypto.randomUUID();
    const incoming: TeamChatRecord = {
      threadId: current.threadId,
      fromAgentId: oriented.senderAgentId,
      fromSessionKey: oriented.senderSessionKey,
      toAgentId: oriented.recipientAgentId,
      toSessionKey: oriented.recipientSessionKey,
      deliveryMode: "next-turn",
      direction: "incoming",
      runId: postId,
      jobId: params.jobId,
      taskId: params.taskId,
      paused: reserved.pausedAfter || undefined,
      notice: reserved.pausedAfter ? "turn_budget_paused" : undefined,
    };
    try {
      const stored = enqueueTeamChatPost({
        postId,
        threadId: current.threadId,
        targetSessionKey: oriented.recipientSessionKey,
        descriptor: {
          message: params.message,
          teamChat: incoming,
          provenance: {
            kind: "inter_session",
            sourceSessionKey: oriented.senderSessionKey,
            sourceTool: "oc_agent_chat",
          },
        },
      });
      if (
        stored.threadId !== current.threadId ||
        stored.targetSessionKey !== oriented.recipientSessionKey ||
        stored.descriptor.message !== params.message
      ) {
        throw new Error("This idempotency key is already used by a different team-chat post.");
      }
    } catch (error) {
      releaseTeamChatTurn(current.threadId);
      return {
        ok: false,
        result: jsonResult({
          status: "error",
          error: error instanceof Error ? error.message : String(error),
        }),
      };
    }
    return {
      ok: true,
      postId,
      exchange: {
        thread: reserved.thread,
        runId: postId,
        incoming,
        outgoing: { ...incoming, direction: "outgoing" },
        pausedAfter: reserved.pausedAfter === true,
      },
    };
  });
}
