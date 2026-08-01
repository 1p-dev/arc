import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { INBOUND_CONTEXT_CUSTOM_TYPE } from "../../sessions/transcript-records.js";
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
            replyGuidance: index === 0,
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
    expect(
      sessionManager
        .getEntries()
        .map((entry) =>
          entry.type === "custom_message"
            ? `custom:${entry.customType}`
            : entry.type === "message"
              ? `message:${String((entry.message as { content?: unknown }).content)}`
              : entry.type,
        ),
    ).toEqual([`custom:${INBOUND_CONTEXT_CUSTOM_TYPE}`, "message:First", "message:Second"]);
    expect(sessionManager.getEntries()[0]).toMatchObject({
      type: "custom_message",
      customType: INBOUND_CONTEXT_CUSTOM_TYPE,
      display: false,
      details: {
        source: "request_context",
        idempotencyKey: "team-chat-post:post-1:context",
      },
      content: expect.stringContaining(
        'teammate(action="send", sessionKey="agent:main:main", message="<reply>")',
      ),
    });
    expect(listPendingTeamChatPosts(thread.targetSessionKey)).toEqual([]);
    expect(
      drainPendingTeamChatPostsIntoSessionManager(sessionManager, thread.targetSessionKey),
    ).toBe(0);
  });
});
