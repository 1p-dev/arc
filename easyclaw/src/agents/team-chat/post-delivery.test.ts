import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import { SessionManager } from "@mariozechner/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { guardSessionManager } from "../session-tool-result-guard-wrapper.js";
import { drainPendingTeamChatPostsIntoSessionManager } from "./post-delivery.js";
import {
  closeTeamChatThreadStore,
  enqueueTeamChatPost,
  listPendingTeamChatPosts,
  openTeamChatThread,
  setTeamChatDbPathForTests,
} from "./thread-store.js";

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-chat-post-delivery-"));
  setTeamChatDbPathForTests(path.join(tempDir, "team-chat.db"));
});

afterEach(() => {
  closeTeamChatThreadStore();
  setTeamChatDbPathForTests(null);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("next-turn team chat delivery", () => {
  it("appends queued posts in order and acknowledges them", () => {
    const thread = openTeamChatThread({
      requesterAgentId: "main",
      requesterSessionKey: "agent:main:main",
      targetAgentId: "researcher",
      createdBy: "agent:main:main",
      turnBudget: 7,
    }).thread;
    for (const [index, message] of ["First", "Second"].entries()) {
      enqueueTeamChatPost({
        threadId: thread.threadId,
        targetSessionKey: thread.targetSessionKey,
        postId: `post-${index + 1}`,
        now: 100 + index,
        descriptor: {
          message,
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
    }
    const sessionManager = guardSessionManager(SessionManager.inMemory(), {
      sessionKey: thread.targetSessionKey,
    });

    expect(
      drainPendingTeamChatPostsIntoSessionManager(sessionManager, thread.targetSessionKey),
    ).toBe(2);
    const messages = sessionManager
      .getEntries()
      .filter((entry) => entry.type === "message")
      .map((entry) => entry.message as AgentMessage);
    expect(messages).toMatchObject([
      { role: "user", content: "First", teamChat: { deliveryMode: "next-turn" } },
      { role: "user", content: "Second", teamChat: { deliveryMode: "next-turn" } },
    ]);
    expect(listPendingTeamChatPosts(thread.targetSessionKey)).toEqual([]);
    expect(
      drainPendingTeamChatPostsIntoSessionManager(sessionManager, thread.targetSessionKey),
    ).toBe(0);
  });
});
