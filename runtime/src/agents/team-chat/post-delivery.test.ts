import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

    expect(drainPendingTeamChatPostsIntoSessionManager(sessionManager, thread.targetSessionKey)).toBe(2);
    const messages = sessionManager
      .getEntries()
      .filter((entry) => entry.type === "message")
      .map((entry) => entry.message);
    // Every incoming post gets a `:context` guidance entry: the reply route is
    // attached on each delivery, while the etiquette rules are rationed by
    // replyGuidance (full text on post-1, route-only on post-2).
    expect(messages).toMatchObject([
      { role: "user", content: "First", teamChat: { deliveryMode: "next-turn" } },
      {
        role: "user",
        idempotencyKey: "team-chat-post:post-1:context",
        provenance: { kind: "internal_system" },
        playerOneSystem: { type: "team-chat-guidance" },
      },
      { role: "user", content: "Second", teamChat: { deliveryMode: "next-turn" } },
      {
        role: "user",
        idempotencyKey: "team-chat-post:post-2:context",
        provenance: { kind: "internal_system" },
        playerOneSystem: { type: "team-chat-guidance" },
      },
    ]);
    expect(
      sessionManager
        .getEntries()
        .map((entry) =>
          entry.type === "message" ? `message:${String((entry.message as { content?: unknown }).content)}` : entry.type,
        ),
    ).toEqual([
      "message:First",
      expect.stringContaining(
        'message:[system] Use teammate(action="send", sessionKey="agent:main:main", message="<reply>")',
      ),
      "message:Second",
      expect.stringContaining(
        'message:[system] Use teammate(action="send", sessionKey="agent:main:main", message="<reply>")',
      ),
    ]);
    expect(sessionManager.getEntries()[0]).toMatchObject({
      type: "message",
      message: {
        content: "First",
      },
    });
    expect(sessionManager.getEntries()[1]).toMatchObject({
      type: "message",
      message: {
        idempotencyKey: "team-chat-post:post-1:context",
        playerOneSystem: { type: "team-chat-guidance" },
        content: expect.stringContaining('teammate(action="send", sessionKey="agent:main:main", message="<reply>")'),
      },
    });
    // post-1 carries the full etiquette; post-2 (replyGuidance: false) only
    // repeats the reply route.
    const guidanceContent = (index: number) =>
      String((sessionManager.getEntries()[index] as { message?: { content?: unknown } }).message?.content);
    expect(guidanceContent(1)).toContain("Otherwise stay silent.");
    expect(guidanceContent(3)).not.toContain("Otherwise stay silent.");
    expect(listPendingTeamChatPosts(thread.targetSessionKey)).toEqual([]);
    expect(drainPendingTeamChatPostsIntoSessionManager(sessionManager, thread.targetSessionKey)).toBe(0);
  });

  it("returns immediately without scanning sessionManager.getEntries() when no posts are pending", () => {
    const sessionManager = guardSessionManager(SessionManager.inMemory(), {
      sessionKey: "agent:researcher:subagent:empty-queue",
    });
    const getEntriesSpy = vi.spyOn(sessionManager, "getEntries");

    expect(drainPendingTeamChatPostsIntoSessionManager(sessionManager, "agent:researcher:subagent:empty-queue")).toBe(
      0,
    );
    expect(getEntriesSpy).not.toHaveBeenCalled();
  });
});
