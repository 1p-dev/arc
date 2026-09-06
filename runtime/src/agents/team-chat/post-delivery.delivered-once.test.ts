/**
 * A teammate reply is delivered exactly once, however many times the receiver
 * wakes.
 *
 * The 0.3.196 shakedown reported teammate replies "re-delivered
 * byte-identically" (finding N8). Reading the run log back, the six arrivals it
 * counted were six DISTINCT scenario replies, each arriving once, ten to
 * fourteen minutes after the driver had already collected the same text from
 * the verdict file on disk -- the driver's word "re-delivery" meant "content I
 * already had", not "the same message twice". The defect there is delivery
 * latency into a busy receiver, and the driver names it as such ("the delivery
 * lag above is why the interrupt window was missed").
 *
 * These cases are the control for that reading, and the standing guard for the
 * property it depends on: the delivered mark on the post row is what stops a
 * second delivery, so it must survive a receiver that wakes with a FRESH
 * session manager -- the ordinary case, because a new turn builds its leaf from
 * the transcript and the in-memory idempotency set is rebuilt from whatever the
 * transcript kept. If the mark ever stopped being the authority, the count here
 * climbs with the wake cycles and this fails; the sibling suite's second-drain
 * assertion would not, because it reuses one session manager.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { guardSessionManager } from "../session-tool-result-guard-wrapper.js";
import { drainPendingTeamChatPostsIntoSessionManager } from "./post-delivery.js";
import {
  acknowledgeTeamChatPost,
  closeTeamChatThreadStore,
  enqueueTeamChatPost,
  getTeamChatPost,
  listPendingTeamChatPosts,
  openTeamChatThread,
  setTeamChatDbPathForTests,
} from "./thread-store.js";

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-chat-delivered-once-"));
  setTeamChatDbPathForTests(path.join(tempDir, "team-chat.db"));
});

afterEach(() => {
  closeTeamChatThreadStore();
  setTeamChatDbPathForTests(null);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function openThread() {
  return openTeamChatThread({
    requesterAgentId: "main",
    requesterSessionKey: "agent:main:main",
    targetAgentId: "receiver",
    createdBy: "agent:main:main",
  }).thread;
}

function queueReply(threadId: string, targetSessionKey: string, postId: string, message: string) {
  enqueueTeamChatPost({
    threadId,
    targetSessionKey,
    postId,
    now: 100,
    descriptor: {
      message,
      teamChat: {
        threadId,
        replyGuidance: false,
        fromAgentId: "main",
        fromSessionKey: "agent:main:main",
        toAgentId: "receiver",
        toSessionKey: targetSessionKey,
        deliveryMode: "next-turn",
        direction: "incoming",
      },
    },
  });
}

function freshReceiver(sessionKey: string) {
  return guardSessionManager(SessionManager.inMemory(), { sessionKey });
}

function contentsOf(sessionManager: ReturnType<typeof freshReceiver>): string[] {
  return sessionManager
    .getEntries()
    .filter((entry) => entry.type === "message")
    .map((entry) => String((entry.message as { content?: unknown }).content));
}

describe("a queued teammate reply is delivered once across repeated wakes", () => {
  it("delivers on the first wake and never again, however many wakes follow", () => {
    const thread = openThread();
    queueReply(thread.threadId, thread.targetSessionKey, "post-1", "verdict: good");

    let delivered = 0;
    const wakes: number[] = [];
    for (let wake = 0; wake < 5; wake += 1) {
      // A fresh session manager per wake, because that is what an idle receiver
      // waking on a later turn actually gets.
      const count = drainPendingTeamChatPostsIntoSessionManager(
        freshReceiver(thread.targetSessionKey),
        thread.targetSessionKey,
      );
      wakes.push(count);
      delivered += count;
    }

    expect(wakes).toEqual([1, 0, 0, 0, 0]);
    expect(delivered).toBe(1);
    expect(listPendingTeamChatPosts(thread.targetSessionKey)).toEqual([]);
  });

  it("appends the reply text to exactly one wake's transcript leaf", () => {
    const thread = openThread();
    queueReply(thread.threadId, thread.targetSessionKey, "post-1", "verdict: good");

    const first = freshReceiver(thread.targetSessionKey);
    drainPendingTeamChatPostsIntoSessionManager(first, thread.targetSessionKey);
    const second = freshReceiver(thread.targetSessionKey);
    drainPendingTeamChatPostsIntoSessionManager(second, thread.targetSessionKey);

    expect(contentsOf(first)).toContain("verdict: good");
    expect(contentsOf(second)).not.toContain("verdict: good");
  });

  it("the delivered mark on the row is the authority, and it is one-way", () => {
    const thread = openThread();
    queueReply(thread.threadId, thread.targetSessionKey, "post-1", "verdict: good");
    expect(getTeamChatPost("post-1")?.deliveredAt).toBeUndefined();

    expect(acknowledgeTeamChatPost("post-1")).toBe(true);
    const markedAt = getTeamChatPost("post-1")?.deliveredAt;
    expect(typeof markedAt).toBe("number");

    // A second acknowledgement changes nothing and reports that it changed
    // nothing, so a caller cannot resurrect a delivered post by re-running.
    expect(acknowledgeTeamChatPost("post-1")).toBe(false);
    expect(getTeamChatPost("post-1")?.deliveredAt).toBe(markedAt);
    expect(
      drainPendingTeamChatPostsIntoSessionManager(freshReceiver(thread.targetSessionKey), thread.targetSessionKey),
    ).toBe(0);
  });

  it("CONTROL: a second, undelivered reply is still delivered on the next wake", () => {
    // Without this, every case above would pass for a drain that had stopped
    // delivering anything at all.
    const thread = openThread();
    queueReply(thread.threadId, thread.targetSessionKey, "post-1", "verdict: good");
    expect(
      drainPendingTeamChatPostsIntoSessionManager(freshReceiver(thread.targetSessionKey), thread.targetSessionKey),
    ).toBe(1);

    queueReply(thread.threadId, thread.targetSessionKey, "post-2", "verdict: weak");
    const later = freshReceiver(thread.targetSessionKey);
    expect(drainPendingTeamChatPostsIntoSessionManager(later, thread.targetSessionKey)).toBe(1);
    expect(contentsOf(later)).toContain("verdict: weak");
    expect(contentsOf(later)).not.toContain("verdict: good");
  });
});
