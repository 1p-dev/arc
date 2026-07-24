import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import type { DeliverSessionInputParams } from "../session-input/types.js";
import { createAgentChatRuntime } from "./runtime.js";
import {
  closeTeamChatThreadStore,
  findPairTeamChatThread,
  getTeamChatThread,
  listPendingTeamChatPosts,
  openTeamChatThread,
  recordTeamChatRun,
  setTeamChatDbPathForTests,
} from "./thread-store.js";

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-chat-runtime-"));
  setTeamChatDbPathForTests(path.join(tempDir, "team-chat.db"));
});

afterEach(() => {
  closeTeamChatThreadStore();
  setTeamChatDbPathForTests(null);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function config(): OpenClawConfig {
  return {
    tools: { sessions: { visibility: "all" } },
    session: { agentToAgent: { maxPingPongTurns: 7 } },
  } as OpenClawConfig;
}

function configWithAllow(allow: string[]): OpenClawConfig {
  return {
    tools: {
      sessions: { visibility: "all" },
      agentToAgent: { enabled: true, allow },
    },
    session: { agentToAgent: { maxPingPongTurns: 7 } },
  } as OpenClawConfig;
}

function openPair() {
  return openTeamChatThread({
    requesterAgentId: "main",
    requesterSessionKey: "agent:main:main",
    targetAgentId: "researcher",
    createdBy: "agent:main:main",
  }).thread;
}

describe("agent chat runtime", () => {
  it.each(["close", "resume"])(
    "rejects the retired %s action without opening a thread",
    async (action) => {
      const gateway = vi.fn();
      const execute = createAgentChatRuntime({
        agentSessionKey: "agent:main:main",
        config: config(),
        callGateway: gateway as never,
      });

      const result = await execute({ action, agentId: "researcher" });

      expect(result.details).toMatchObject({
        status: "error",
        error: `Unsupported action: ${action}`,
      });
      expect(
        findPairTeamChatThread({
          requesterSessionKey: "agent:main:main",
          targetAgentId: "researcher",
        }),
      ).toBeUndefined();
      expect(gateway).not.toHaveBeenCalled();
    },
  );

  it("applies A2A grants and revocations on the same runtime", async () => {
    let liveConfig = configWithAllow(["main"]);
    const execute = createAgentChatRuntime({
      agentSessionKey: "agent:main:main",
      loadConfig: () => liveConfig,
      callGateway: vi.fn() as never,
    });

    const denied = await execute({ action: "open", agentId: "researcher" });
    expect(denied.details).toMatchObject({ status: "forbidden" });

    liveConfig = configWithAllow(["main", "researcher"]);
    const opened = await execute({ action: "open", agentId: "researcher" });
    expect(opened.details).toMatchObject({ status: "ok", created: true });
    const threadId = (opened.details as { thread?: { threadId?: string } }).thread?.threadId;
    expect(threadId).toBeTruthy();

    liveConfig = configWithAllow(["main"]);
    const status = await execute({ action: "status", threadId });
    expect(status.details).toMatchObject({ status: "ok" });

    const waited = await execute({ action: "wait", threadId, runId: "run-after-revoke" });
    expect(waited.details).toMatchObject({ status: "forbidden" });

    const relabelled = await execute({ action: "set-label", threadId, newLabel: "Blocked" });
    expect(relabelled.details).toMatchObject({ status: "forbidden" });

    const revoked = await execute({
      action: "post",
      threadId,
      message: "This must not be queued after revocation",
    });
    expect(revoked.details).toMatchObject({ status: "forbidden" });
    expect(listPendingTeamChatPosts("agent:researcher:main")).toEqual([]);
  });

  it("returns after first-contact acceptance even when legacy wait inputs are present", async () => {
    const thread = openPair();
    const gateway = vi.fn();
    const spawn = vi.fn(async () => ({
      status: "accepted" as const,
      runId: "run-1",
      childSessionKey: thread.targetSessionKey,
    }));
    const execute = createAgentChatRuntime(
      {
        agentSessionKey: "agent:main:main",
        config: config(),
        callGateway: gateway as never,
      },
      { spawnSubagent: spawn as never },
    );

    const result = await execute({
      action: "send",
      threadId: thread.threadId,
      message: "Find the answer",
      wait: true,
      timeoutSeconds: 300,
    });

    expect(spawn).toHaveBeenCalledWith(
      expect.objectContaining({
        task: "Find the answer",
        agentId: "researcher",
        sessionKey: thread.targetSessionKey,
        cleanup: "keep",
        expectsCompletionMessage: false,
        suppressCompletionAnnounce: true,
        teamChat: expect.objectContaining({
          captureReply: true,
          replyRoute: { deliver: false, channel: "webchat" },
        }),
      }),
      expect.objectContaining({ agentSessionKey: "agent:main:main" }),
    );
    expect(result.details).toMatchObject({
      status: "accepted",
      runId: "run-1",
      teamChatMessages: [
        {
          message: "Find the answer",
          teamChat: {
            direction: "outgoing",
            chain: { id: expect.any(String), hop: 1 },
          },
        },
      ],
    });
    expect((result.details as { reply?: unknown }).reply).toBeUndefined();
    expect(JSON.stringify(result.content)).not.toContain("teamChatMessages");
    expect(getTeamChatThread(thread.threadId)).toMatchObject({ lastRunId: "run-1" });
    expect(getTeamChatThread(thread.threadId)).not.toHaveProperty("state");
    expect(getTeamChatThread(thread.threadId)).not.toHaveProperty("turnsUsed");
    expect(gateway).not.toHaveBeenCalled();
  });

  it("captures the exact external route without polling after an existing-target send", async () => {
    const thread = openTeamChatThread({
      kind: "explicit",
      requesterAgentId: "main",
      requesterSessionKey: "agent:main:main",
      targetAgentId: "researcher",
      targetSessionKey: "agent:researcher:main",
      createdBy: "agent:main:main",
    }).thread;
    const gateway = vi.fn();
    const deliverSessionInput = vi.fn(async (_params: DeliverSessionInputParams) => ({
      deliveryId: "delivery-1",
      status: "queued" as const,
    }));
    const execute = createAgentChatRuntime(
      {
        agentSessionKey: "agent:main:main",
        agentChannel: "telegram",
        agentAccountId: "ops",
        agentTo: "telegram:operator-chat",
        agentThreadId: 42,
        agentGroupId: "operator-group",
        agentGroupChannel: "telegram",
        agentGroupSpace: "operator-space",
        config: config(),
        callGateway: gateway as never,
      },
      { deliverSessionInput },
    );

    const result = await execute({
      action: "send",
      threadId: thread.threadId,
      message: "Work in the background",
      wait: true,
      timeoutSeconds: 300,
      jobId: "job-1",
      taskId: "task-1",
    });

    expect(result.details).toMatchObject({
      status: "accepted",
      runId: expect.any(String),
      teamChatMessages: [{ message: "Work in the background" }],
    });
    expect(gateway).not.toHaveBeenCalled();
    expect(deliverSessionInput).toHaveBeenCalledOnce();
    expect(deliverSessionInput.mock.calls[0]?.[0]).toMatchObject({
      sessionKey: thread.targetSessionKey,
      idempotencyKey: expect.any(String),
      steerMode: "defer",
      input: {
        kind: "user",
        text: "Work in the background",
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: "agent:main:main",
          sourceTool: "oc_agent_chat",
        },
        teamChat: {
          captureReply: true,
          record: {
            deliveryMode: "wake",
            direction: "incoming",
            jobId: "job-1",
            taskId: "task-1",
          },
          replyRoute: {
            deliver: true,
            channel: "telegram",
            accountId: "ops",
            to: "telegram:operator-chat",
            threadId: "42",
            groupId: "operator-group",
            groupChannel: "telegram",
            groupSpace: "operator-space",
          },
        },
      },
    });
    expect((result.details as { runId: string }).runId).toBe(
      deliverSessionInput.mock.calls[0]?.[0]?.idempotencyKey,
    );
  });

  it("keeps explicit diagnostic waits status-only and caps them at 30 seconds", async () => {
    const thread = openPair();
    recordTeamChatRun(thread.threadId, "wait-run");
    const gateway = vi.fn(async (request: { method: string; params?: Record<string, unknown> }) => {
      if (request.method === "agent.wait") {
        return { status: "ok", endedAt: 1234 };
      }
      throw new Error(`unexpected method ${request.method}`);
    });
    const execute = createAgentChatRuntime({
      agentSessionKey: "agent:main:main",
      config: config(),
      callGateway: gateway as never,
    });

    const result = await execute({
      action: "wait",
      threadId: thread.threadId,
      timeoutSeconds: 300,
    });

    expect(result.details).toMatchObject({ status: "ok", endedAt: 1234 });
    expect(result.details).not.toHaveProperty("reply");
    expect(gateway.mock.calls[0]?.[0]).toEqual({
      method: "agent.wait",
      params: { runId: "wait-run", timeoutMs: 30_000 },
      timeoutMs: 32_000,
    });
    expect(gateway).toHaveBeenCalledTimes(1);
  });

  it("does not cancel a target when an explicit diagnostic wait times out", async () => {
    const thread = openPair();
    recordTeamChatRun(thread.threadId, "timed-out-run");
    const gateway = vi.fn(async (request: { method: string; params?: Record<string, unknown> }) => {
      if (request.method === "agent.wait") {
        return { status: "timeout", endedAt: 1234 };
      }
      throw new Error(`unexpected method ${request.method}`);
    });
    const execute = createAgentChatRuntime({
      agentSessionKey: "agent:main:main",
      config: config(),
      callGateway: gateway as never,
    });

    const result = await execute({
      action: "wait",
      threadId: thread.threadId,
      timeoutSeconds: 1,
    });

    expect(result.details).toMatchObject({ status: "timeout", endedAt: 1234 });
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(gateway.mock.calls[0]?.[0]).toMatchObject({
      method: "agent.wait",
      params: { runId: "timed-out-run", timeoutMs: 1_000 },
    });
  });

  it("rejects send and post to the calling session", async () => {
    const thread = openTeamChatThread({
      kind: "explicit",
      requesterAgentId: "main",
      requesterSessionKey: "agent:main:main",
      targetAgentId: "main",
      targetSessionKey: "agent:main:main",
      createdBy: "agent:main:main",
    }).thread;
    const gateway = vi.fn();
    const execute = createAgentChatRuntime({
      agentSessionKey: "agent:main:main",
      config: config(),
      callGateway: gateway as never,
    });

    const sent = await execute({ action: "send", threadId: thread.threadId, message: "loop" });
    const posted = await execute({ action: "post", threadId: thread.threadId, message: "loop" });
    const status = await execute({ action: "status", threadId: thread.threadId });

    expect(sent.details).toMatchObject({
      status: "error",
      error: "Team chat cannot target the calling session.",
    });
    expect(posted.details).toMatchObject({
      status: "error",
      error: "Team chat cannot target the calling session.",
    });
    expect(status.details).toMatchObject({ status: "ok" });
    expect(gateway).not.toHaveBeenCalled();
  });

  it("queues a durable next-turn post without waking the target", async () => {
    const thread = openPair();
    recordTeamChatRun(thread.threadId, "prior-run");
    const gateway = vi.fn();
    const execute = createAgentChatRuntime({
      agentSessionKey: "agent:main:main",
      config: config(),
      callGateway: gateway as never,
    });

    const result = await execute({
      action: "post",
      threadId: thread.threadId,
      message: "Read this on your next turn",
      idempotencyKey: "post-1",
      jobId: "job-1",
      taskId: "task-1",
    });

    expect(gateway).not.toHaveBeenCalled();
    expect(result.details).toMatchObject({
      status: "posted",
      postId: "post-1",
      sessionKey: thread.targetSessionKey,
      teamChatMessages: [
        {
          message: "Read this on your next turn",
          teamChat: {
            deliveryMode: "next-turn",
            direction: "outgoing",
            jobId: "job-1",
            taskId: "task-1",
          },
        },
      ],
    });
    expect(listPendingTeamChatPosts(thread.targetSessionKey)).toMatchObject([
      {
        postId: "post-1",
        descriptor: {
          message: "Read this on your next turn",
          teamChat: { direction: "incoming", deliveryMode: "next-turn" },
        },
      },
    ]);

    const retried = await execute({
      action: "post",
      threadId: thread.threadId,
      message: "Read this on your next turn",
      idempotencyKey: "post-1",
      jobId: "job-1",
      taskId: "task-1",
    });
    expect(retried.details).toMatchObject({ status: "posted", postId: "post-1" });
    expect(getTeamChatThread(thread.threadId)).not.toHaveProperty("turnsUsed");
  });

  it("limits only the current causal chain to 14 waking sends", async () => {
    const thread = openPair();
    recordTeamChatRun(thread.threadId, "prior-run");
    const gateway = vi.fn();
    const deliverSessionInput = vi.fn(async (_params: DeliverSessionInputParams) => ({
      deliveryId: "delivery-hop",
      status: "queued" as const,
    }));
    const atHop13 = createAgentChatRuntime(
      {
        agentSessionKey: "agent:main:main",
        teamChatChain: { id: "chain-1", hop: 13 },
        config: config(),
        callGateway: gateway as never,
      },
      { deliverSessionInput },
    );

    const fourteenth = await atHop13({
      action: "send",
      threadId: thread.threadId,
      message: "One final hand-off",
    });

    expect(fourteenth.details).toMatchObject({
      status: "accepted",
      teamChatMessages: [
        { teamChat: { direction: "outgoing", chain: { id: "chain-1", hop: 14 } } },
      ],
    });
    expect(deliverSessionInput.mock.calls[0]?.[0]).toMatchObject({
      input: { teamChat: { record: { chain: { id: "chain-1", hop: 14 } } } },
    });

    deliverSessionInput.mockClear();
    const atHop14 = createAgentChatRuntime(
      {
        agentSessionKey: "agent:main:main",
        teamChatChain: { id: "chain-1", hop: 14 },
        config: config(),
        callGateway: gateway as never,
      },
      { deliverSessionInput },
    );
    const blocked = await atHop14({
      action: "send",
      threadId: thread.threadId,
      message: "This would be hop 15",
    });

    expect(blocked.details).toMatchObject({
      status: "error",
      code: "team_chat_causal_hop_limit",
      threadId: thread.threadId,
      chain: { id: "chain-1", hop: 14 },
    });
    expect(deliverSessionInput).not.toHaveBeenCalled();

    const independent = createAgentChatRuntime(
      {
        agentSessionKey: "agent:main:main",
        config: config(),
        callGateway: gateway as never,
      },
      { deliverSessionInput },
    );
    const fresh = await independent({
      action: "send",
      threadId: thread.threadId,
      message: "A later independent turn",
    });

    expect(fresh.details).toMatchObject({
      status: "accepted",
      teamChatMessages: [{ teamChat: { chain: { id: expect.any(String), hop: 1 } } }],
    });
    const freshChain = (
      fresh.details as { teamChatMessages: Array<{ teamChat: { chain: { id: string } } }> }
    ).teamChatMessages[0]?.teamChat.chain.id;
    expect(freshChain).not.toBe("chain-1");
  });

  it("does not consume the causal hop for a non-waking post", async () => {
    const thread = openPair();
    recordTeamChatRun(thread.threadId, "prior-run");
    const execute = createAgentChatRuntime({
      agentSessionKey: "agent:main:main",
      teamChatChain: { id: "chain-1", hop: 14 },
      config: config(),
      callGateway: vi.fn() as never,
    });

    const result = await execute({
      action: "post",
      threadId: thread.threadId,
      message: "Read this later",
      idempotencyKey: "post-after-limit",
    });

    expect(result.details).toMatchObject({
      status: "posted",
      teamChatMessages: [
        { teamChat: { deliveryMode: "next-turn", chain: { id: "chain-1", hop: 14 } } },
      ],
    });
  });
});
