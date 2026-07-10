import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  __testing,
  closeTeamChatThread,
  closeTeamChatThreadStore,
  acknowledgeTeamChatPost,
  enqueueTeamChatPost,
  findPairTeamChatThread,
  getTeamChatPost,
  getTeamChatThread,
  listPendingTeamChatPosts,
  openTeamChatThread,
  recordTeamChatRun,
  releaseTeamChatTurn,
  reserveTeamChatTurn,
  resumeTeamChatThread,
  setTeamChatDbPathForTests,
  withTeamChatThreadLock,
} from "./thread-store.js";

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-chat-thread-store-"));
  setTeamChatDbPathForTests(path.join(tempDir, "team-chat.db"));
  __testing.resetQueues();
});

afterEach(() => {
  closeTeamChatThreadStore();
  setTeamChatDbPathForTests(null);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function openPair(turnBudget = 2) {
  return openTeamChatThread({
    requesterAgentId: "main",
    requesterSessionKey: "agent:main:main",
    targetAgentId: "researcher",
    createdBy: "agent:main:main",
    turnBudget,
    now: 100,
  });
}

describe("team chat thread store", () => {
  it("reuses the stable pair thread and creates a dedicated target session", () => {
    const first = openPair();
    const second = openPair();
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.thread.threadId).toBe(first.thread.threadId);
    expect(first.thread.targetSessionKey).toBe(
      `agent:researcher:subagent:a2a-${first.thread.threadId}`,
    );
    expect(
      findPairTeamChatThread({
        requesterSessionKey: "agent:main:main",
        targetAgentId: "researcher",
      }),
    ).toEqual(first.thread);
  });

  it("reuses an explicit target thread without colliding with the agent pair", () => {
    const params = {
      kind: "explicit" as const,
      requesterAgentId: "main",
      requesterSessionKey: "agent:main:main",
      targetAgentId: "researcher",
      targetSessionKey: "agent:researcher:main",
      createdBy: "agent:main:main",
      turnBudget: 3,
    };
    const first = openTeamChatThread(params);
    const second = openTeamChatThread(params);
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.thread.threadId).toBe(first.thread.threadId);
    expect(second.thread.targetSessionKey).toBe("agent:researcher:main");
  });

  it("allows the last budgeted turn, then pauses until resumed", () => {
    const { thread } = openPair(2);
    const first = reserveTeamChatTurn(thread.threadId, 200);
    expect(first).toMatchObject({ allowed: true, pausedAfter: false });
    const second = reserveTeamChatTurn(thread.threadId, 300);
    expect(second).toMatchObject({ allowed: true, pausedAfter: true });
    expect(second.thread).toMatchObject({ state: "paused", turnsUsed: 2 });
    expect(reserveTeamChatTurn(thread.threadId, 400)).toMatchObject({
      allowed: false,
      reason: "paused",
    });

    expect(
      resumeTeamChatThread({ threadId: thread.threadId, turnBudget: 4, now: 500 }),
    ).toMatchObject({
      state: "open",
      turnBudget: 4,
      turnsUsed: 0,
    });
  });

  it("releases a failed turn and reopens a budget pause", () => {
    const { thread } = openPair(1);
    expect(reserveTeamChatTurn(thread.threadId)).toMatchObject({ pausedAfter: true });
    expect(releaseTeamChatTurn(thread.threadId)).toMatchObject({ state: "open", turnsUsed: 0 });
  });

  it("records runs and closes threads", () => {
    const { thread } = openPair();
    expect(recordTeamChatRun(thread.threadId, "run-1", 200)).toMatchObject({ lastRunId: "run-1" });
    expect(closeTeamChatThread(thread.threadId, 300)).toMatchObject({ state: "closed" });
    expect(resumeTeamChatThread({ threadId: thread.threadId })).toMatchObject({ state: "closed" });
    expect(getTeamChatThread(thread.threadId)).toMatchObject({ state: "closed" });
  });

  it("durably queues next-turn posts until acknowledged", () => {
    const { thread } = openPair();
    const post = enqueueTeamChatPost({
      threadId: thread.threadId,
      targetSessionKey: thread.targetSessionKey,
      postId: "post-1",
      now: 200,
      descriptor: {
        message: "A note for later",
        teamChat: {
          threadId: thread.threadId,
          fromAgentId: "main",
          fromSessionKey: "agent:main:main",
          toAgentId: "researcher",
          toSessionKey: thread.targetSessionKey,
          deliveryMode: "next-turn",
          direction: "incoming",
        },
      },
    });
    expect(post.postId).toBe("post-1");
    expect(listPendingTeamChatPosts(thread.targetSessionKey)).toMatchObject([
      { postId: "post-1", descriptor: { message: "A note for later" } },
    ]);
    closeTeamChatThreadStore();
    expect(listPendingTeamChatPosts(thread.targetSessionKey)).toHaveLength(1);
    expect(acknowledgeTeamChatPost("post-1")).toBe(true);
    expect(listPendingTeamChatPosts(thread.targetSessionKey)).toEqual([]);
    expect(getTeamChatPost("post-1")).toMatchObject({
      postId: "post-1",
      deliveredAt: expect.any(Number),
    });
    expect(
      enqueueTeamChatPost({
        threadId: thread.threadId,
        targetSessionKey: thread.targetSessionKey,
        postId: "post-1",
        now: 999,
        descriptor: {
          message: "A duplicate retry",
          teamChat: post.descriptor.teamChat,
        },
      }),
    ).toMatchObject({
      postId: "post-1",
      createdAt: 200,
      descriptor: { message: "A note for later" },
    });
  });

  it("serializes operations within one thread", async () => {
    const order: string[] = [];
    let releaseFirst: (() => void) | undefined;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const first = withTeamChatThreadLock("thread-1", async () => {
      order.push("first-start");
      await firstGate;
      order.push("first-end");
    });
    const second = withTeamChatThreadLock("thread-1", async () => {
      order.push("second");
    });
    await Promise.resolve();
    expect(order).toEqual(["first-start"]);
    releaseFirst?.();
    await Promise.all([first, second]);
    expect(order).toEqual(["first-start", "first-end", "second"]);
  });
});
