import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import { createAgentChatRuntime } from "./runtime.js";
import {
  closeTeamChatThreadStore,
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

function openPair(turnBudget = 7) {
  return openTeamChatThread({
    requesterAgentId: "main",
    requesterSessionKey: "agent:main:main",
    targetAgentId: "researcher",
    createdBy: "agent:main:main",
    turnBudget,
  }).thread;
}

describe("agent chat runtime", () => {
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
    const thread = openPair(1);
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
            paused: true,
            notice: "turn_budget_paused",
          },
        },
      ],
    });
    expect((result.details as { reply?: unknown }).reply).toBeUndefined();
    expect(JSON.stringify(result.content)).not.toContain("teamChatMessages");
    expect(getTeamChatThread(thread.threadId)).toMatchObject({
      state: "paused",
      turnsUsed: 1,
      lastRunId: "run-1",
    });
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
      turnBudget: 7,
    }).thread;
    const gateway = vi.fn(async (request: { method: string; params?: Record<string, unknown> }) => {
      if (request.method === "agent") {
        return { runId: "run-2" };
      }
      throw new Error(`unexpected method ${request.method}`);
    });
    const execute = createAgentChatRuntime({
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
    });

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
      runId: "run-2",
      teamChatMessages: [{ message: "Work in the background" }],
    });
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(gateway.mock.calls[0]?.[0]).toMatchObject({
      method: "agent",
      params: {
        sessionKey: thread.targetSessionKey,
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
      turnBudget: 7,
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
    expect(getTeamChatThread(thread.threadId)).toMatchObject({ turnsUsed: 1 });
  });
});
