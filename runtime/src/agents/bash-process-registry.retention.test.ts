// Retention for runs on a Sidekick computer: keep the head so paging
// continues where the result stopped, expire on the run's own clock, and leave
// a tombstone so an expired id is not mistaken for one that never existed.
//
// private-repo/1p/plans/sidekick/sections/05-full-access.md gateway item 4 ("head is kept"), and the
// standing exec memory-governance rule that retention is memory this gateway
// holds: every one of these has a ceiling.

import { beforeEach, describe, expect, it } from "vitest";
import {
  addSession,
  appendOutput,
  clearFinished,
  deleteSession,
  getFinishedSession,
  getPrunedSession,
  markExited,
  POST_READ_FINISHED_GRACE_MS,
  pruneFinishedSessionsForTests,
  resetProcessRegistryForTests,
  UNREAD_FINISHED_TTL_MS,
} from "./bash-process-registry.js";
import { createProcessSessionFixture } from "./bash-process-registry.test-helpers.js";
import { createProcessTool } from "./bash-tools.process.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function nodeSession(id: string, overrides: { maxOutputChars?: number; retainMs?: number } = {}) {
  return createProcessSessionFixture({
    id,
    command: "Get-ChildItem",
    maxOutputChars: overrides.maxOutputChars ?? 100,
    backgrounded: true,
    retainHead: true,
    retainMs: overrides.retainMs ?? 30 * MINUTE,
  });
}

describe("node run retention", () => {
  beforeEach(() => {
    resetProcessRegistryForTests();
  });

  it("keeps the head of the output, not the tail", () => {
    const session = nodeSession("node1", { maxOutputChars: 10 });
    addSession(session);
    appendOutput(session, "stdout", "0123456789");
    appendOutput(session, "stdout", "abcdef");
    expect(session.aggregated).toBe("0123456789");
    expect(session.truncated).toBe(true);
    // The total is still counted honestly, so the marker can name it.
    expect(session.totalOutputChars).toBe(16);
  });

  it("still keeps the tail for a local session, which has no retainHead", () => {
    const session = createProcessSessionFixture({ id: "local1", maxOutputChars: 10, backgrounded: true });
    addSession(session);
    appendOutput(session, "stdout", "0123456789");
    appendOutput(session, "stdout", "abcdef");
    expect(session.aggregated).toBe("6789abcdef");
  });

  it("expires on the run's own retention, not only the global one", () => {
    const shortLived = nodeSession("node2", { retainMs: 2 * MINUTE });
    addSession(shortLived);
    appendOutput(shortLived, "stdout", "done");
    markExited(shortLived, 0, null, "completed");
    expect(getFinishedSession("node2")?.aggregated).toBe("done");

    // The global TTL is 30 minutes; this run asked for two.
    pruneFinishedSessionsForTests(Date.now() + 3 * MINUTE);
    expect(getFinishedSession("node2")).toBeUndefined();
  });

  it("leaves a tombstone naming the expiry, not silence", () => {
    const session = nodeSession("node3", { retainMs: 2 * MINUTE });
    addSession(session);
    appendOutput(session, "stdout", "output that will expire");
    markExited(session, 1, null, "failed");
    pruneFinishedSessionsForTests(Date.now() + 3 * MINUTE);

    const pruned = getPrunedSession("node3");
    expect(pruned?.status).toBe("failed");
    expect(pruned?.exitCode).toBe(1);
    expect(pruned?.retainMs).toBe(2 * MINUTE);
    // The tombstone is a fact about the run, never a copy of its output.
    expect(JSON.stringify(pruned)).not.toContain("output that will expire");
  });

  it("does not expire a run that is still inside its retention", () => {
    const session = nodeSession("node4", { retainMs: 30 * MINUTE });
    addSession(session);
    appendOutput(session, "stdout", "still here");
    markExited(session, 0, null, "completed");
    pruneFinishedSessionsForTests(Date.now() + 3 * MINUTE);
    expect(getFinishedSession("node4")?.aggregated).toBe("still here");
    expect(getPrunedSession("node4")).toBeUndefined();
  });

  it("leaves no tombstone when the agent removed the session itself", () => {
    const session = nodeSession("node5");
    addSession(session);
    markExited(session, 0, null, "completed");
    deleteSession("node5");
    expect(getPrunedSession("node5")).toBeUndefined();

    const cleared = nodeSession("node6");
    addSession(cleared);
    markExited(cleared, 0, null, "completed");
    clearFinished();
    expect(getPrunedSession("node6")).toBeUndefined();
  });

  describe("unread finished output retention for session-started commands", () => {
    const STARTER = "agent:main:subagent:a2a-83c06e1d";
    const OTHER = "agent:main:subagent:a2a-other";

    it("keeps unread finished output for up to 24 h, then prunes after 5 min once the starter reads it", async () => {
      const session = nodeSession("a2a-run-1", { maxOutputChars: 50, retainMs: 30 * MINUTE });
      session.sessionKey = STARTER;
      addSession(session);
      appendOutput(session, "stdout", "line-1\nline-2\nline-3");
      markExited(session, 0, null, "completed");
      const endedAt = getFinishedSession("a2a-run-1")!.endedAt;

      // Still readable after 45 min and 23 h while unread by its starter (even though retainMs is 30 m).
      pruneFinishedSessionsForTests(endedAt + 45 * MINUTE);
      expect(getFinishedSession("a2a-run-1")?.aggregated).toBe("line-1\nline-2\nline-3");
      pruneFinishedSessionsForTests(endedAt + 23 * HOUR);
      expect(getFinishedSession("a2a-run-1")?.aggregated).toBe("line-1\nline-2\nline-3");

      // A read from a different session does not mark the starter's output as read.
      const otherTool = createProcessTool({ sessionKey: OTHER });
      await otherTool.execute("call-other", { action: "log", sessionId: "a2a-run-1" });
      expect(getFinishedSession("a2a-run-1")?.outputReadAt).toBeUndefined();

      // Starter reads the output via process log; it stays pageable for 5 more minutes.
      const starterTool = createProcessTool({ sessionKey: STARTER });
      const logResult = await starterTool.execute("call-starter-1", { action: "log", sessionId: "a2a-run-1" });
      expect(logResult.details).toMatchObject({ status: "completed" });
      const readAt = getFinishedSession("a2a-run-1")?.outputReadAt;
      expect(typeof readAt).toBe("number");

      pruneFinishedSessionsForTests(readAt! + POST_READ_FINISHED_GRACE_MS - 1_000);
      expect(getFinishedSession("a2a-run-1")?.aggregated).toBe("line-1\nline-2\nline-3");

      pruneFinishedSessionsForTests(readAt! + POST_READ_FINISHED_GRACE_MS + 1_000);
      expect(getFinishedSession("a2a-run-1")).toBeUndefined();
      expect(getPrunedSession("a2a-run-1")).toBeDefined();
    });

    it("prunes unread output after 24 h and keeps the per-run output size cap intact", () => {
      const session = createProcessSessionFixture({
        id: "local-cap-1",
        maxOutputChars: 12,
        backgrounded: true,
      });
      session.sessionKey = STARTER;
      addSession(session);
      appendOutput(session, "stdout", "0123456789abcdefghij");
      markExited(session, 0, null, "completed");

      const finished = getFinishedSession("local-cap-1");
      expect(finished?.aggregated).toBe("89abcdefghij");
      expect(finished?.truncated).toBe(true);

      pruneFinishedSessionsForTests(finished!.endedAt + UNREAD_FINISHED_TTL_MS - 1_000);
      expect(getFinishedSession("local-cap-1")).toBeDefined();

      pruneFinishedSessionsForTests(finished!.endedAt + UNREAD_FINISHED_TTL_MS + 1_000);
      expect(getFinishedSession("local-cap-1")).toBeUndefined();
      expect(getPrunedSession("local-cap-1")?.retainMs).toBe(UNREAD_FINISHED_TTL_MS);
    });
  });
});
