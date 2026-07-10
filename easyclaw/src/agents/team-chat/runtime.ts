import type { AgentToolUpdateCallback } from "@mariozechner/pi-agent-core";
import { callGateway } from "../../gateway/call.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { normalizeAgentId, resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import type { TeamChatMessageDescriptor, TeamChatRecord } from "../../sessions/team-chat.js";
import { normalizeTeamChatRecord } from "../../sessions/team-chat.js";
import {
  INTERNAL_MESSAGE_CHANNEL,
  isDeliverableMessageChannel,
} from "../../utils/message-channel.js";
import { AGENT_LANE_NESTED } from "../lanes.js";
import { spawnSubagentDirect } from "../subagent-spawn.js";
import { jsonResult, textResult } from "../tools/common.js";
import { extractAssistantText } from "../tools/sessions-helpers.js";
import { resolvePingPongTurns } from "../tools/sessions-send-helpers.js";
import { runSessionsSendA2AFlow } from "../tools/sessions-send-tool.a2a.js";
import {
  queueTeamChatPost,
  resolveTeamChatThread,
  startTeamChatExchange,
  teamChatThreadStatus,
  type StartedTeamChatExchange,
  type TeamChatRuntimeDeps,
} from "./runtime-thread.js";
import {
  checkAgentChatTargetAccess,
  resolveAgentChatToolContext,
  type AgentChatRuntimeOptions,
} from "./target.js";
import {
  closeTeamChatThread,
  findPairTeamChatThread,
  resumeTeamChatThread,
} from "./thread-store.js";

const log = createSubsystemLogger("agents/team-chat");
const TEAM_CHAT_SILENT_REPLIES = new Set(["NO_REPLY", "REPLY_SKIP", "ANNOUNCE_SKIP"]);
const TEAM_CHAT_BACKGROUND_WAIT_SLICES = 60;

function publicResult(
  payload: Record<string, unknown>,
  teamChatMessages?: TeamChatMessageDescriptor[],
) {
  return textResult(JSON.stringify(payload, null, 2), {
    ...payload,
    ...(teamChatMessages && teamChatMessages.length > 0 ? { teamChatMessages } : {}),
  });
}

async function waitForReply(params: {
  deps: TeamChatRuntimeDeps;
  runId: string;
  sessionKey: string;
  timeoutMs: number;
}): Promise<{ status: string; error?: string; reply?: string; endedAt?: number }> {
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
    if (wait?.status !== "ok") {
      return {
        status: wait?.status ?? "error",
        error: wait?.error,
        endedAt: wait?.endedAt,
      };
    }
    const history = await params.deps.callGateway<{ messages?: unknown[] }>({
      method: "chat.history",
      params: { sessionKey: params.sessionKey, limit: 100 },
      timeoutMs: 10_000,
    });
    const messages = Array.isArray(history?.messages) ? history.messages : [];
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (!message || typeof message !== "object") continue;
      if ((message as { role?: unknown }).role !== "assistant") continue;
      const record = normalizeTeamChatRecord((message as { teamChat?: unknown }).teamChat);
      if (!record || record.runId !== params.runId) continue;
      const reply = extractAssistantText(message)?.trim();
      if (reply && !TEAM_CHAT_SILENT_REPLIES.has(reply)) return { status: "ok", reply };
    }
    return { status: "ok" };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: message.includes("gateway timeout") ? "timeout" : "error", error: message };
  }
}

async function waitForTerminalReply(params: {
  deps: TeamChatRuntimeDeps;
  runId: string;
  sessionKey: string;
}): Promise<{ status: string; error?: string; reply?: string; endedAt?: number }> {
  let waited: { status: string; error?: string; reply?: string; endedAt?: number } = {
    status: "timeout",
  };
  for (let attempt = 0; attempt < TEAM_CHAT_BACKGROUND_WAIT_SLICES; attempt += 1) {
    waited = await waitForReply({ ...params, timeoutMs: 60_000 });
    if (waited.status !== "timeout" || waited.endedAt != null) {
      return waited;
    }
  }
  return waited;
}

function replyRecord(exchange: StartedTeamChatExchange): TeamChatRecord {
  return {
    ...exchange.incoming,
    fromAgentId: exchange.incoming.toAgentId,
    fromSessionKey: exchange.incoming.toSessionKey ?? exchange.thread.targetSessionKey,
    toAgentId: exchange.incoming.fromAgentId,
    toSessionKey: exchange.incoming.fromSessionKey,
    direction: "incoming",
    paused: exchange.pausedAfter || undefined,
  };
}

function announceExternal(params: {
  exchange: StartedTeamChatExchange;
  message: string;
  reply: string;
  options: AgentChatRuntimeOptions;
}) {
  void runSessionsSendA2AFlow({
    targetSessionKey:
      params.exchange.incoming.toSessionKey ?? params.exchange.thread.targetSessionKey,
    displayKey: params.exchange.incoming.toSessionKey ?? params.exchange.thread.targetSessionKey,
    message: params.message,
    announceTimeoutMs: 30_000,
    maxPingPongTurns: 0,
    requesterSessionKey: params.exchange.incoming.fromSessionKey,
    requesterChannel: params.options.agentChannel,
    roundOneReply: params.reply,
  });
}

async function wakeSender(params: {
  deps: TeamChatRuntimeDeps;
  exchange: StartedTeamChatExchange;
  reply: string;
  options: AgentChatRuntimeOptions;
}) {
  const record = replyRecord(params.exchange);
  const channel = params.options.agentChannel;
  const to = params.options.agentTo?.trim();
  const external = channel && isDeliverableMessageChannel(channel) && to;
  const accountId = params.options.agentAccountId?.trim();
  const threadId =
    params.options.agentThreadId == null ? undefined : String(params.options.agentThreadId).trim();
  const groupId = params.options.agentGroupId?.trim();
  const groupChannel = params.options.agentGroupChannel?.trim();
  const groupSpace = params.options.agentGroupSpace?.trim();
  await params.deps.callGateway({
    method: "agent",
    params: {
      message: params.reply,
      sessionKey: record.toSessionKey,
      idempotencyKey: `team-chat-wake:${params.exchange.runId}`,
      deliver: Boolean(external),
      channel: external ? channel : INTERNAL_MESSAGE_CHANNEL,
      ...(external ? { to } : {}),
      ...(external && accountId ? { accountId } : {}),
      ...(external && threadId ? { threadId } : {}),
      ...(external && groupId ? { groupId } : {}),
      ...(external && groupChannel ? { groupChannel } : {}),
      ...(external && groupSpace ? { groupSpace } : {}),
      lane: AGENT_LANE_NESTED,
      inputProvenance: {
        kind: "inter_session",
        sourceSessionKey: record.fromSessionKey,
        sourceTool: "oc_agent_chat",
      },
      teamChat: { record, captureReply: false },
    },
    timeoutMs: 10_000,
  });
}

function attachLateReplyDelivery(params: {
  deps: TeamChatRuntimeDeps;
  exchange: StartedTeamChatExchange;
  message: string;
  options: AgentChatRuntimeOptions;
}) {
  void waitForTerminalReply({
    deps: params.deps,
    runId: params.exchange.runId,
    sessionKey: params.exchange.incoming.toSessionKey ?? params.exchange.thread.targetSessionKey,
  })
    .then(async (waited) => {
      if (!waited.reply) return;
      announceExternal({
        exchange: params.exchange,
        message: params.message,
        reply: waited.reply,
        options: params.options,
      });
      await wakeSender({
        deps: params.deps,
        exchange: params.exchange,
        reply: waited.reply,
        options: params.options,
      });
    })
    .catch((error) => {
      log.warn(`team chat background delivery failed: ${String(error)}`);
    });
}

export function createAgentChatRuntime(
  options: AgentChatRuntimeOptions = {},
  overrides?: Partial<TeamChatRuntimeDeps>,
) {
  const deps: TeamChatRuntimeDeps = {
    callGateway: overrides?.callGateway ?? options.callGateway ?? callGateway,
    spawnSubagent: overrides?.spawnSubagent ?? spawnSubagentDirect,
  };
  return async (args: Record<string, unknown>, onUpdate?: AgentToolUpdateCallback<unknown>) => {
    // Tool instances live for the whole embedded attempt, but site_admin can
    // change A2A policy during that attempt. Resolve against the current
    // config for every execution so grants and revocations apply immediately.
    const context = resolveAgentChatToolContext(options);
    const defaultBudget = Math.max(1, resolvePingPongTurns(context.cfg));
    const action = typeof args.action === "string" ? args.action.trim().toLowerCase() : "send";
    const requestedBudget =
      typeof args.turnBudget === "number" && Number.isFinite(args.turnBudget)
        ? Math.max(1, Math.floor(args.turnBudget))
        : defaultBudget;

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
      turnBudget: requestedBudget,
    });
    if (!resolved.ok) return resolved.result;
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
    if (action === "close") {
      const closed = closeTeamChatThread(oriented.thread.threadId);
      return publicResult({
        status: "ok",
        thread: closed ? teamChatThreadStatus(closed) : undefined,
      });
    }
    if (action === "resume") {
      const resumed = resumeTeamChatThread({
        threadId: oriented.thread.threadId,
        turnBudget: requestedBudget,
      });
      return publicResult({
        status: "ok",
        thread: resumed ? teamChatThreadStatus(resumed) : undefined,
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
      if (!label) return jsonResult({ status: "error", error: "newLabel is required." });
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
      if (!runId) return jsonResult({ status: "error", error: "Thread has no run to wait for." });
      const timeoutSeconds =
        typeof args.timeoutSeconds === "number" ? Math.max(0, args.timeoutSeconds) : 30;
      const waited = await waitForReply({
        deps,
        runId,
        sessionKey: oriented.recipientSessionKey,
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
    if (!message) return jsonResult({ status: "error", error: "message is required." });
    if (action === "post") {
      const posted = await queueTeamChatPost({
        oriented,
        message,
        context,
        postId: typeof args.idempotencyKey === "string" ? args.idempotencyKey : undefined,
        jobId: typeof args.jobId === "string" ? args.jobId.trim() || undefined : undefined,
        taskId: typeof args.taskId === "string" ? args.taskId.trim() || undefined : undefined,
      });
      if (!posted.ok) return posted.result;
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
    const started = await startTeamChatExchange({
      oriented,
      message,
      context,
      options,
      deps,
      jobId,
      taskId,
    });
    if (!started.ok) return started.result;
    const exchange = started.exchange;
    const shouldWait = args.wait === true;
    const timeoutSeconds =
      typeof args.timeoutSeconds === "number" && Number.isFinite(args.timeoutSeconds)
        ? Math.max(0, args.timeoutSeconds)
        : 30;
    const outgoingDescriptor: TeamChatMessageDescriptor = {
      message,
      teamChat: exchange.outgoing,
      provenance: {
        kind: "inter_session",
        sourceSessionKey: exchange.outgoing.fromSessionKey,
        sourceTool: "oc_agent_chat",
      },
    };

    // A synchronous wait deliberately keeps the tool call open until the
    // correlated reply arrives. Surface the accepted outgoing message through
    // pi's existing tool-progress channel so an open chat can render it now;
    // the durable copy still stays adjacent to the eventual tool result.
    if (shouldWait && timeoutSeconds > 0) {
      onUpdate?.(
        publicResult(
          {
            status: "accepted",
            runId: exchange.runId,
            thread: teamChatThreadStatus(exchange.thread),
            sessionKey: exchange.incoming.toSessionKey,
          },
          [outgoingDescriptor],
        ),
      );
    }

    if (!shouldWait || timeoutSeconds === 0) {
      attachLateReplyDelivery({ deps, exchange, message, options });
      return publicResult(
        {
          status: "accepted",
          runId: exchange.runId,
          thread: teamChatThreadStatus(exchange.thread),
          sessionKey: exchange.incoming.toSessionKey,
        },
        [outgoingDescriptor],
      );
    }

    const waited = await waitForReply({
      deps,
      runId: exchange.runId,
      sessionKey: exchange.incoming.toSessionKey ?? exchange.thread.targetSessionKey,
      timeoutMs: Math.floor(timeoutSeconds * 1_000),
    });
    const descriptors: TeamChatMessageDescriptor[] = [outgoingDescriptor];
    if (waited.reply) {
      descriptors.push({ message: waited.reply, teamChat: replyRecord(exchange) });
      announceExternal({ exchange, message, reply: waited.reply, options });
    } else if (waited.status === "timeout") {
      attachLateReplyDelivery({ deps, exchange, message, options });
    }
    return publicResult(
      {
        status: waited.status,
        error: waited.error,
        reply: waited.reply,
        runId: exchange.runId,
        thread: teamChatThreadStatus(exchange.thread),
        sessionKey: exchange.incoming.toSessionKey,
      },
      descriptors,
    );
  };
}

export const __testing = {
  resolveAgentIdFromSessionKey,
};
