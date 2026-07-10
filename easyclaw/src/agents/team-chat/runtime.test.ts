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
    const gateway = vi.fn(async (request: { method: string; params?: Record<string, unknown> }) => {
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
    expect(gateway.mock.calls.filter(([request]) => request.method === "agent.wait")).toHaveLength(
      1,
    );
    expect(gateway.mock.calls.filter(([request]) => request.method === "agent")).toHaveLength(0);
  });

  it("reports the outgoing card before an explicit correlated wait completes", async () => {
    const thread = openPair();
    let resolveWait: ((value: { status: string }) => void) | undefined;
    const wait = new Promise<{ status: string }>((resolve) => {
      resolveWait = resolve;
    });
    const gateway = vi.fn(async (request: { method: string }) => {
      if (request.method === "agent.wait") return await wait;
      if (request.method === "chat.history") {
        return {
          messages: [
            {
              role: "assistant",
              content: [{ type: "text", text: "Finished reply" }],
              teamChat: {
                threadId: thread.threadId,
                fromAgentId: "researcher",
                fromSessionKey: thread.targetSessionKey,
                toAgentId: "main",
                deliveryMode: "wake",
                direction: "outgoing",
                runId: "wait-run",
              },
            },
          ],
        };
      }
      throw new Error(`unexpected method ${request.method}`);
    });
    const execute = createAgentChatRuntime(
      {
        agentSessionKey: "agent:main:main",
        config: config(),
        callGateway: gateway as never,
      },
      {
        spawnSubagent: vi.fn(async () => ({
          status: "accepted" as const,
          runId: "wait-run",
          childSessionKey: thread.targetSessionKey,
        })) as never,
      },
    );
    const onUpdate = vi.fn();

    const pending = execute(
      {
        action: "send",
        threadId: thread.threadId,
        message: "Show this immediately",
        wait: true,
        timeoutSeconds: 30,
      },
      onUpdate,
    );

    await vi.waitFor(() => {
      expect(onUpdate).toHaveBeenCalledTimes(1);
    });
    expect(onUpdate.mock.calls[0]?.[0]).toMatchObject({
      details: {
        status: "accepted",
        runId: "wait-run",
        teamChatMessages: [
          {
            message: "Show this immediately",
            teamChat: { direction: "outgoing", runId: "wait-run" },
          },
        ],
      },
    });

    resolveWait?.({ status: "ok" });
    const result = await pending;
    expect(result.details).toMatchObject({
      reply: "Finished reply",
      teamChatMessages: [
        { teamChat: { direction: "outgoing" } },
        { teamChat: { direction: "incoming" } },
      ],
    });
  });

  it("returns immediately by default then wakes the sender once on the original external route", async () => {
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
    let waitCalls = 0;
    const woke = new Promise<void>((resolve) => {
      resolveWake = resolve;
    });
    const gateway = vi.fn(async (request: { method: string; params?: Record<string, unknown> }) => {
      if (request.method === "agent" && request.params?.sessionKey === thread.targetSessionKey) {
        return { runId: "run-2" };
      }
      if (request.method === "agent.wait") {
        waitCalls += 1;
        return waitCalls === 1 ? { status: "timeout" } : { status: "ok" };
      }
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
      jobId: "job-1",
      taskId: "task-1",
    });
    expect(result.details).toMatchObject({
      status: "accepted",
      teamChatMessages: [{ message: "Work in the background" }],
    });
    await woke;
    const targetCall = gateway.mock.calls.find(
      ([request]) =>
        request.method === "agent" && request.params?.sessionKey === thread.targetSessionKey,
    )?.[0];
    expect(targetCall?.params).toMatchObject({
      message: "Work in the background",
      teamChat: {
        record: {
          deliveryMode: "wake",
          direction: "incoming",
          jobId: "job-1",
          taskId: "task-1",
        },
      },
    });
    const wakeCall = gateway.mock.calls.find(
      ([request]) => request.method === "agent" && request.params?.sessionKey === "agent:main:main",
    )?.[0];
    expect(wakeCall?.params).toMatchObject({
      message: "Background answer",
      idempotencyKey: "team-chat-wake:run-2",
      deliver: true,
      channel: "telegram",
      accountId: "ops",
      to: "telegram:operator-chat",
      threadId: "42",
      groupId: "operator-group",
      groupChannel: "telegram",
      groupSpace: "operator-space",
      teamChat: {
        captureReply: false,
        record: { direction: "incoming", fromAgentId: "researcher", toAgentId: "main" },
      },
    });
    expect(gateway.mock.calls.filter(([request]) => request.method === "agent.wait")).toHaveLength(
      2,
    );
    expect(
      gateway.mock.calls.filter(
        ([request]) =>
          request.method === "agent" && request.params?.sessionKey === "agent:main:main",
      ),
    ).toHaveLength(1);
  });

  it("attaches one late reply turn after a waited timeout and keeps webchat internal", async () => {
    const thread = openTeamChatThread({
      kind: "explicit",
      requesterAgentId: "main",
      requesterSessionKey: "agent:main:main",
      targetAgentId: "researcher",
      targetSessionKey: "agent:researcher:main",
      createdBy: "agent:main:main",
      turnBudget: 7,
    }).thread;
    let waitCalls = 0;
    let resolveWake: (() => void) | undefined;
    const woke = new Promise<void>((resolve) => {
      resolveWake = resolve;
    });
    const gateway = vi.fn(async (request: { method: string; params?: Record<string, unknown> }) => {
      if (request.method === "agent" && request.params?.sessionKey === thread.targetSessionKey) {
        return { runId: "run-timeout" };
      }
      if (request.method === "agent.wait") {
        waitCalls += 1;
        return waitCalls === 1 ? { status: "timeout" } : { status: "ok" };
      }
      if (request.method === "chat.history") {
        return {
          messages: [
            {
              role: "assistant",
              content: [{ type: "text", text: "Late answer" }],
              teamChat: {
                threadId: thread.threadId,
                fromAgentId: "researcher",
                fromSessionKey: thread.targetSessionKey,
                toAgentId: "main",
                deliveryMode: "wake",
                direction: "outgoing",
                runId: "run-timeout",
              },
            },
          ],
        };
      }
      if (request.method === "agent" && request.params?.sessionKey === "agent:main:main") {
        resolveWake?.();
        return { runId: "wake-timeout" };
      }
      throw new Error(`unexpected method ${request.method}`);
    });
    const execute = createAgentChatRuntime({
      agentSessionKey: "agent:main:main",
      agentChannel: "webchat",
      agentAccountId: "stale-account",
      agentTo: "telegram:stale-target",
      agentThreadId: 99,
      config: config(),
      callGateway: gateway as never,
    });

    const result = await execute({
      action: "send",
      threadId: thread.threadId,
      message: "Keep working after my wait expires",
      wait: true,
      timeoutSeconds: 1,
    });
    expect(result.details).toMatchObject({
      status: "timeout",
      teamChatMessages: [{ message: "Keep working after my wait expires" }],
    });
    expect((result.details as { teamChatMessages?: unknown[] }).teamChatMessages).toHaveLength(1);

    await woke;
    expect(waitCalls).toBe(2);
    const wakeCalls = gateway.mock.calls.filter(
      ([request]) => request.method === "agent" && request.params?.sessionKey === "agent:main:main",
    );
    expect(wakeCalls).toHaveLength(1);
    expect(wakeCalls[0]?.[0].params).toMatchObject({
      message: "Late answer",
      idempotencyKey: "team-chat-wake:run-timeout",
      deliver: false,
      channel: "webchat",
      teamChat: {
        captureReply: false,
        record: { direction: "incoming", fromAgentId: "researcher", toAgentId: "main" },
      },
    });
    expect(wakeCalls[0]?.[0].params).not.toHaveProperty("to");
    expect(wakeCalls[0]?.[0].params).not.toHaveProperty("accountId");
    expect(wakeCalls[0]?.[0].params).not.toHaveProperty("threadId");
    expect(wakeCalls[0]?.[0].params).not.toHaveProperty("groupId");
    expect(wakeCalls[0]?.[0].params).not.toHaveProperty("groupChannel");
    expect(wakeCalls[0]?.[0].params).not.toHaveProperty("groupSpace");
  });

  it("stops listening when agent.wait reports a terminal timeout", async () => {
    const thread = openTeamChatThread({
      kind: "explicit",
      requesterAgentId: "main",
      requesterSessionKey: "agent:main:main",
      targetAgentId: "researcher",
      targetSessionKey: "agent:researcher:main",
      createdBy: "agent:main:main",
      turnBudget: 7,
    }).thread;
    let resolveWait: (() => void) | undefined;
    const waitObserved = new Promise<void>((resolve) => {
      resolveWait = resolve;
    });
    const gateway = vi.fn(async (request: { method: string; params?: Record<string, unknown> }) => {
      if (request.method === "agent" && request.params?.sessionKey === thread.targetSessionKey) {
        return { runId: "timed-out-run" };
      }
      if (request.method === "agent.wait") {
        resolveWait?.();
        return { status: "timeout", endedAt: 1234 };
      }
      throw new Error(`unexpected method ${request.method}`);
    });
    const execute = createAgentChatRuntime({
      agentSessionKey: "agent:main:main",
      config: config(),
      callGateway: gateway as never,
    });

    await execute({
      action: "send",
      threadId: thread.threadId,
      message: "Try this work",
      wait: false,
    });

    await waitObserved;
    await Promise.resolve();
    await Promise.resolve();
    expect(gateway.mock.calls.filter(([request]) => request.method === "agent.wait")).toHaveLength(
      1,
    );
    expect(
      gateway.mock.calls.filter(([request]) => request.method === "chat.history"),
    ).toHaveLength(0);
    expect(
      gateway.mock.calls.filter(
        ([request]) =>
          request.method === "agent" && request.params?.sessionKey === "agent:main:main",
      ),
    ).toHaveLength(0);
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
