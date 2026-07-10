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

  it("properly spawns first contact and correlates the waited reply by run id", async () => {
    const thread = openPair(1);
    const gateway = vi.fn(async (request: { method: string }) => {
      if (request.method === "agent.wait") return { status: "ok" };
      if (request.method === "chat.history") {
        return {
          messages: [
            {
              role: "assistant",
              content: [{ type: "text", text: "stale" }],
              teamChat: {
                threadId: thread.threadId,
                fromAgentId: "researcher",
                fromSessionKey: thread.targetSessionKey,
                toAgentId: "main",
                deliveryMode: "wake",
                direction: "outgoing",
                runId: "stale-run",
              },
            },
            {
              role: "assistant",
              content: [{ type: "text", text: "Exact answer" }],
              teamChat: {
                threadId: thread.threadId,
                fromAgentId: "researcher",
                fromSessionKey: thread.targetSessionKey,
                toAgentId: "main",
                deliveryMode: "wake",
                direction: "outgoing",
                runId: "run-1",
              },
            },
            {
              role: "assistant",
              content: [{ type: "text", text: "NO_REPLY" }],
              teamChat: {
                threadId: thread.threadId,
                fromAgentId: "researcher",
                fromSessionKey: thread.targetSessionKey,
                toAgentId: "main",
                deliveryMode: "wake",
                direction: "outgoing",
                runId: "run-1",
              },
            },
          ],
        };
      }
      throw new Error(`unexpected method ${request.method}`);
    });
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
      timeoutSeconds: 5,
    });

    expect(spawn).toHaveBeenCalledWith(
      expect.objectContaining({
        task: "Find the answer",
        agentId: "researcher",
        sessionKey: thread.targetSessionKey,
        cleanup: "keep",
        expectsCompletionMessage: false,
        suppressCompletionAnnounce: true,
        teamChat: expect.objectContaining({ captureReply: true }),
      }),
      expect.objectContaining({ agentSessionKey: "agent:main:main" }),
    );
    const details = result.details as {
      reply?: string;
      teamChatMessages?: Array<{ message: string; teamChat: { direction: string } }>;
    };
    expect(details.reply).toBe("Exact answer");
    expect(details.teamChatMessages).toMatchObject([
      {
        message: "Find the answer",
        teamChat: {
          direction: "outgoing",
          paused: true,
          notice: "turn_budget_paused",
        },
      },
      {
        message: "Exact answer",
        teamChat: {
          direction: "incoming",
          paused: true,
          notice: "turn_budget_paused",
        },
      },
    ]);
    expect(JSON.stringify(result.content)).not.toContain("teamChatMessages");
    expect(getTeamChatThread(thread.threadId)).toMatchObject({
      state: "paused",
      turnsUsed: 1,
      lastRunId: "run-1",
    });
  });

  it("returns immediately then wakes the sender with a typed reply", async () => {
    const thread = openTeamChatThread({
      kind: "explicit",
      requesterAgentId: "main",
      requesterSessionKey: "agent:main:main",
      targetAgentId: "researcher",
      targetSessionKey: "agent:researcher:main",
      createdBy: "agent:main:main",
      turnBudget: 7,
    }).thread;
    let resolveWake: (() => void) | undefined;
    const woke = new Promise<void>((resolve) => {
      resolveWake = resolve;
    });
    const gateway = vi.fn(async (request: { method: string; params?: Record<string, unknown> }) => {
      if (request.method === "agent" && request.params?.sessionKey === thread.targetSessionKey) {
        return { runId: "run-2" };
      }
      if (request.method === "agent.wait") return { status: "ok" };
      if (request.method === "chat.history") {
        return {
          messages: [
            {
              role: "assistant",
              content: [{ type: "text", text: "Background answer" }],
              teamChat: {
                threadId: thread.threadId,
                fromAgentId: "researcher",
                fromSessionKey: thread.targetSessionKey,
                toAgentId: "main",
                deliveryMode: "wake",
                direction: "outgoing",
                runId: "run-2",
              },
            },
          ],
        };
      }
      if (request.method === "agent" && request.params?.sessionKey === "agent:main:main") {
        resolveWake?.();
        return { runId: "wake-run" };
      }
      throw new Error(`unexpected method ${request.method}`);
    });
    const execute = createAgentChatRuntime({
      agentSessionKey: "agent:main:main",
      config: config(),
      callGateway: gateway as never,
    });

    const result = await execute({
      action: "send",
      threadId: thread.threadId,
      message: "Work in the background",
      wait: false,
    });
    expect(result.details).toMatchObject({
      status: "accepted",
      teamChatMessages: [{ message: "Work in the background" }],
    });
    await woke;
    const wakeCall = gateway.mock.calls.find(
      ([request]) => request.method === "agent" && request.params?.sessionKey === "agent:main:main",
    )?.[0];
    expect(wakeCall?.params).toMatchObject({
      message: "Background answer",
      teamChat: {
        captureReply: false,
        record: { direction: "incoming", fromAgentId: "researcher", toAgentId: "main" },
      },
    });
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
