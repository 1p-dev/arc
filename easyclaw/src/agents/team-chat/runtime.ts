import crypto from "node:crypto";
import type { AgentToolUpdateCallback } from "@mariozechner/pi-agent-core";
import { callGateway } from "../../gateway/call.js";
import { createPluginRuntime } from "../../plugins/runtime/index.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import type {
  TeamChatCausalChain,
  TeamChatMessageDescriptor,
  TeamChatReplyRoute,
} from "../../sessions/team-chat.js";
import {
  normalizeTeamChatCausalChain,
  TEAM_CHAT_MAX_CAUSAL_HOPS,
  TEAM_CHAT_SYNC_WAIT_MAX_SECONDS,
} from "../../sessions/team-chat.js";
import {
  INTERNAL_MESSAGE_CHANNEL,
  isDeliverableMessageChannel,
} from "../../utils/message-channel.js";
import { spawnSubagentDirect } from "../subagent-spawn.js";
import { jsonResult, textResult } from "../tools/common.js";
import {
  queueTeamChatPost,
  resolveTeamChatThread,
  startTeamChatExchange,
  teamChatThreadStatus,
  type TeamChatRuntimeDeps,
} from "./runtime-thread.js";
import {
  checkAgentChatTargetAccess,
  resolveAgentChatToolContext,
  type AgentChatRuntimeOptions,
} from "./target.js";
import { findPairTeamChatThread } from "./thread-store.js";

const TEAM_CHAT_ACTIONS = new Set(["send", "post", "wait", "open", "status", "set-label"]);
const gatewaySessionInput = createPluginRuntime({
  allowGatewaySessionInputBinding: true,
}).sessionInput;

function nextWakeChain(current: TeamChatCausalChain | undefined): TeamChatCausalChain {
  return {
    id: current?.id ?? crypto.randomUUID(),
    hop: (current?.hop ?? 0) + 1,
  };
}

function buildReplyRoute(options: AgentChatRuntimeOptions): TeamChatReplyRoute {
  const channel = options.agentChannel;
  const to = options.agentTo?.trim();
  const deliver = Boolean(channel && isDeliverableMessageChannel(channel) && to);
  if (!deliver) {
    return { deliver: false, channel: INTERNAL_MESSAGE_CHANNEL };
  }
  const threadId =
    options.agentThreadId == null ? undefined : String(options.agentThreadId).trim() || undefined;
  return {
    deliver: true,
    channel,
    to,
    accountId: options.agentAccountId?.trim() || undefined,
    threadId,
    groupId: options.agentGroupId?.trim() || undefined,
    groupChannel: options.agentGroupChannel?.trim() || undefined,
    groupSpace: options.agentGroupSpace?.trim() || undefined,
  };
}

function publicResult(
  payload: Record<string, unknown>,
  teamChatMessages?: TeamChatMessageDescriptor[],
) {
  return textResult(JSON.stringify(payload, null, 2), {
    ...payload,
    ...(teamChatMessages && teamChatMessages.length > 0 ? { teamChatMessages } : {}),
  });
}

async function waitForRunStatus(params: {
  deps: TeamChatRuntimeDeps;
  runId: string;
  timeoutMs: number;
}): Promise<{ status: string; error?: string; endedAt?: number }> {
  try {
    const wait = await params.deps.callGateway<{
      status?: string;
      error?: string;
      endedAt?: number;
    }>({
      method: "agent.wait",
      params: { runId: params.runId, timeoutMs: params.timeoutMs },
      timeoutMs: params.timeoutMs + 2_000,
    });
    return {
      status: wait?.status ?? "error",
      error: wait?.error,
      endedAt: wait?.endedAt,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: message.includes("gateway timeout") ? "timeout" : "error", error: message };
  }
}

export function createAgentChatRuntime(
  options: AgentChatRuntimeOptions = {},
  overrides?: Partial<TeamChatRuntimeDeps>,
) {
  const deps: TeamChatRuntimeDeps = {
    callGateway: overrides?.callGateway ?? options.callGateway ?? callGateway,
    spawnSubagent: overrides?.spawnSubagent ?? spawnSubagentDirect,
    deliverSessionInput:
      overrides?.deliverSessionInput ?? ((params) => gatewaySessionInput.deliver(params)),
  };
  return async (args: Record<string, unknown>, _onUpdate?: AgentToolUpdateCallback<unknown>) => {
    // Tool instances live for the whole embedded attempt, but site_admin can
    // change A2A policy during that attempt. Resolve against the current
    // config for every execution so grants and revocations apply immediately.
    const context = resolveAgentChatToolContext(options);
    const action = typeof args.action === "string" ? args.action.trim().toLowerCase() : "send";
    if (!TEAM_CHAT_ACTIONS.has(action)) {
      return jsonResult({ status: "error", error: `Unsupported action: ${action}` });
    }
    const parentChain = normalizeTeamChatCausalChain(options.teamChatChain);
    if (action === "send" && parentChain && parentChain.hop >= TEAM_CHAT_MAX_CAUSAL_HOPS) {
      return jsonResult({
        status: "error",
        code: "team_chat_causal_hop_limit",
        error: `This team-chat chain reached the ${TEAM_CHAT_MAX_CAUSAL_HOPS}-hop loop limit. A new independent turn can continue the conversation.`,
        threadId: typeof args.threadId === "string" ? args.threadId.trim() || undefined : undefined,
        chain: parentChain,
        maxHops: TEAM_CHAT_MAX_CAUSAL_HOPS,
      });
    }

    if (action === "status" && typeof args.threadId !== "string") {
      const agentId = typeof args.agentId === "string" ? args.agentId.trim() : "";
      const thread = agentId
        ? findPairTeamChatThread({
            requesterSessionKey: context.requesterSessionKey,
            targetAgentId: normalizeAgentId(agentId),
          })
        : undefined;
      return thread
        ? publicResult({ status: "ok", thread: teamChatThreadStatus(thread) })
        : jsonResult({ status: "error", error: "Thread not found." });
    }

    const resolved = await resolveTeamChatThread({
      args,
      context,
      deps,
    });
    if (!resolved.ok) {
      return resolved.result;
    }
    const { oriented } = resolved;

    if (
      (action === "send" || action === "post") &&
      oriented.senderSessionKey === oriented.recipientSessionKey
    ) {
      return jsonResult({ status: "error", error: "Team chat cannot target the calling session." });
    }

    if (action === "open" || action === "status") {
      return publicResult({
        status: "ok",
        created: action === "open" ? resolved.created : undefined,
        thread: teamChatThreadStatus(oriented.thread),
      });
    }
    if (action === "set-label" || action === "wait" || action === "send" || action === "post") {
      // Resolving by agentId/sessionKey checks access while opening the thread.
      // Existing threadIds must be checked again before any remote read or
      // mutation so later A2A revocations take effect within the same attempt.
      const access = await checkAgentChatTargetAccess({
        context,
        targetSessionKey: oriented.recipientSessionKey,
      });
      if (!access.ok) {
        return jsonResult({ status: access.status, error: access.error });
      }
    }
    if (action === "set-label") {
      const label = typeof args.newLabel === "string" ? args.newLabel.trim() : "";
      if (!label) {
        return jsonResult({ status: "error", error: "newLabel is required." });
      }
      try {
        await deps.callGateway({
          method: "sessions.patch",
          params: { key: oriented.recipientSessionKey, label },
          timeoutMs: 10_000,
        });
        return publicResult({
          status: "ok",
          threadId: oriented.thread.threadId,
          sessionKey: oriented.recipientSessionKey,
          label,
        });
      } catch (error) {
        return jsonResult({
          status: "error",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (action === "wait") {
      const runId =
        (typeof args.runId === "string" && args.runId.trim()) || oriented.thread.lastRunId;
      if (!runId) {
        return jsonResult({ status: "error", error: "Thread has no run to wait for." });
      }
      const timeoutSeconds =
        typeof args.timeoutSeconds === "number" && Number.isFinite(args.timeoutSeconds)
          ? Math.min(TEAM_CHAT_SYNC_WAIT_MAX_SECONDS, Math.max(0, args.timeoutSeconds))
          : TEAM_CHAT_SYNC_WAIT_MAX_SECONDS;
      const waited = await waitForRunStatus({
        deps,
        runId,
        timeoutMs: Math.floor(timeoutSeconds * 1_000),
      });
      return publicResult({
        ...waited,
        runId,
        threadId: oriented.thread.threadId,
        sessionKey: oriented.recipientSessionKey,
      });
    }
    if (action !== "send" && action !== "post") {
      return jsonResult({ status: "error", error: `Unsupported action: ${action}` });
    }

    const message = typeof args.message === "string" ? args.message.trim() : "";
    if (!message) {
      return jsonResult({ status: "error", error: "message is required." });
    }
    if (action === "post") {
      const posted = await queueTeamChatPost({
        oriented,
        message,
        context,
        chain: parentChain,
        postId: typeof args.idempotencyKey === "string" ? args.idempotencyKey : undefined,
        jobId: typeof args.jobId === "string" ? args.jobId.trim() || undefined : undefined,
        taskId: typeof args.taskId === "string" ? args.taskId.trim() || undefined : undefined,
      });
      if (!posted.ok) {
        return posted.result;
      }
      return publicResult(
        {
          status: "posted",
          postId: posted.postId,
          thread: teamChatThreadStatus(posted.exchange.thread),
          sessionKey: posted.exchange.incoming.toSessionKey,
        },
        [
          {
            message,
            teamChat: posted.exchange.outgoing,
            provenance: {
              kind: "inter_session",
              sourceSessionKey: posted.exchange.outgoing.fromSessionKey,
              sourceTool: "oc_agent_chat",
            },
          },
        ],
      );
    }
    const jobId = typeof args.jobId === "string" ? args.jobId.trim() || undefined : undefined;
    const taskId = typeof args.taskId === "string" ? args.taskId.trim() || undefined : undefined;
    const chain = nextWakeChain(parentChain);
    const started = await startTeamChatExchange({
      oriented,
      message,
      context,
      options,
      deps,
      replyRoute: buildReplyRoute(options),
      chain,
      jobId,
      taskId,
    });
    if (!started.ok) {
      return started.result;
    }
    const exchange = started.exchange;
    const outgoingDescriptor: TeamChatMessageDescriptor = {
      message,
      teamChat: exchange.outgoing,
      provenance: {
        kind: "inter_session",
        sourceSessionKey: exchange.outgoing.fromSessionKey,
        sourceTool: "oc_agent_chat",
      },
    };

    return publicResult(
      {
        status: "accepted",
        runId: exchange.runId,
        thread: teamChatThreadStatus(exchange.thread),
        sessionKey: exchange.incoming.toSessionKey,
      },
      [outgoingDescriptor],
    );
  };
}
