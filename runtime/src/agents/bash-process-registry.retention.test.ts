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
  markFinishedSessionRead,
  MAX_FINISHED_OUTPUT_CHARS,
  MAX_FINISHED_SESSIONS,
  MAX_UNREAD_FINISHED_PER_SESSION,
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

  describe("unread finished output retention for commands that wake their starter", () => {
    const STARTER = "agent:main:subagent:a2a-83c06e1d";
    const OTHER = "agent:main:subagent:a2a-other";

    it("keeps unread finished output for up to 24 h, then prunes after 5 min once the starter reads it", async () => {
      const session = nodeSession("a2a-run-1", { maxOutputChars: 50, retainMs: 30 * MINUTE });
      session.sessionKey = STARTER;
      session.completionCallbackRegistered = true;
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
      session.completionCallbackRegistered = true;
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

    it("keeps the plain TTL for a session-started run with no completion callback", () => {
      const session = nodeSession("no-callback-1", { retainMs: 30 * MINUTE });
      session.sessionKey = STARTER;
      addSession(session);
      appendOutput(session, "stdout", "not owed a wake");
      markExited(session, 0, null, "completed");
      const finished = getFinishedSession("no-callback-1");
      expect(finished?.unreadRetainMs).toBeUndefined();

      pruneFinishedSessionsForTests(finished!.endedAt + 31 * MINUTE);
      expect(getFinishedSession("no-callback-1")).toBeUndefined();
      expect(getPrunedSession("no-callback-1")?.retainMs).toBe(30 * MINUTE);
      expect(getPrunedSession("no-callback-1")?.evictedByCap).toBeUndefined();
    });
  });

  describe("finished output caps", () => {
    function finish(
      id: string,
      opts: { starter?: string; callback?: boolean; output?: string; maxOutputChars?: number } = {},
    ) {
      const session = createProcessSessionFixture({
        id,
        backgrounded: true,
        maxOutputChars: opts.maxOutputChars ?? 1_000,
      });
      if (opts.starter) {
        session.sessionKey = opts.starter;
      }
      session.completionCallbackRegistered = opts.callback ?? true;
      addSession(session);
      appendOutput(session, "stdout", opts.output ?? `out-${id}`);
      markExited(session, 0, null, "completed");
      return getFinishedSession(id);
    }

    it("holds at most MAX_FINISHED_SESSIONS and evicts read runs before the oldest unread", () => {
      // Spread starters so the per-session cap stays out of this test.
      const starterOf = (i: number) => `agent:main:subagent:a2a-s${i % 10}`;
      for (let i = 0; i < MAX_FINISHED_SESSIONS; i += 1) {
        finish(`run-${i}`, { starter: starterOf(i) });
      }
      // A newer run that its starter has read, and the oldest one unread.
      expect(markFinishedSessionRead("run-150", starterOf(150))).toBe(true);

      finish("run-overflow-1", { starter: starterOf(1) });
      expect(getFinishedSession("run-150")).toBeUndefined();
      expect(getFinishedSession("run-0")).toBeDefined();
      expect(getPrunedSession("run-150")?.evictedByCap).toBe("count");

      // No read run left: the oldest unread goes next.
      finish("run-overflow-2", { starter: starterOf(2) });
      expect(getFinishedSession("run-0")).toBeUndefined();
      expect(getFinishedSession("run-1")).toBeDefined();
      expect(getPrunedSession("run-0")?.evictedByCap).toBe("count");

      let count = 0;
      for (let i = 0; i < MAX_FINISHED_SESSIONS; i += 1) {
        if (getFinishedSession(`run-${i}`)) {
          count += 1;
        }
      }
      expect(count + 2).toBe(MAX_FINISHED_SESSIONS);
    });

    it("expires runs past their retention before evicting any unread run", () => {
      const starterOf = (i: number) => `agent:main:subagent:a2a-e${i % 10}`;
      // Plain-TTL runs, then age them past the 30 min TTL.
      for (let i = 0; i < MAX_FINISHED_SESSIONS; i += 1) {
        finish(`old-${i}`, { starter: starterOf(i), callback: i >= 5 });
      }
      for (let i = 0; i < 5; i += 1) {
        getFinishedSession(`old-${i}`)!.endedAt -= 31 * MINUTE;
      }
      finish("fresh", { starter: starterOf(0) });
      // One expired run made room; it carries the expiry tombstone, not a cap one.
      expect(getFinishedSession("old-0")).toBeUndefined();
      expect(getPrunedSession("old-0")?.evictedByCap).toBeUndefined();
      expect(getFinishedSession("old-5")).toBeDefined();
    });

    it("holds aggregated output under MAX_FINISHED_OUTPUT_CHARS", () => {
      const big = 2_000_000;
      const runs = Math.ceil(MAX_FINISHED_OUTPUT_CHARS / big) + 2;
      for (let i = 0; i < runs; i += 1) {
        finish(`big-${i}`, {
          starter: `agent:main:subagent:a2a-b${i}`,
          output: "x".repeat(big),
          maxOutputChars: big,
        });
      }
      let total = 0;
      let kept = 0;
      for (let i = 0; i < runs; i += 1) {
        const finished = getFinishedSession(`big-${i}`);
        if (finished) {
          kept += 1;
          total += finished.aggregated.length + finished.tail.length;
        }
      }
      expect(total).toBeLessThanOrEqual(MAX_FINISHED_OUTPUT_CHARS);
      expect(kept).toBeGreaterThan(0);
      // Oldest went first.
      expect(getFinishedSession("big-0")).toBeUndefined();
      expect(getPrunedSession("big-0")?.evictedByCap).toBe("chars");
      expect(getFinishedSession(`big-${runs - 1}`)).toBeDefined();
    });

    it("holds at most MAX_UNREAD_FINISHED_PER_SESSION unread runs per starter, without touching others", () => {
      const greedy = "agent:main:subagent:a2a-greedy";
      const quiet = "agent:main:subagent:a2a-quiet";
      finish("quiet-1", { starter: quiet });
      for (let i = 0; i < MAX_UNREAD_FINISHED_PER_SESSION + 3; i += 1) {
        finish(`greedy-${i}`, { starter: greedy });
      }
      for (let i = 0; i < 3; i += 1) {
        expect(getFinishedSession(`greedy-${i}`)).toBeUndefined();
        expect(getPrunedSession(`greedy-${i}`)?.evictedByCap).toBe("per-session");
      }
      expect(getFinishedSession("greedy-3")).toBeDefined();
      expect(getFinishedSession("quiet-1")).toBeDefined();
    });

    it("says plainly in process log that the cap dropped the output", async () => {
      const greedy = "agent:main:subagent:a2a-greedy";
      for (let i = 0; i < MAX_UNREAD_FINISHED_PER_SESSION + 1; i += 1) {
        finish(`said-${i}`, { starter: greedy });
      }
      const tool = createProcessTool({ sessionKey: greedy });
      const result = await tool.execute("call-capped", { action: "log", sessionId: "said-0" });
      const text = (result.content[0] as { text: string }).text;
      expect(text).toContain("dropped early");
      expect(text).toContain(`at most ${MAX_UNREAD_FINISHED_PER_SESSION} unread finished runs per session`);
      expect(text).not.toContain("out-said-0");
    });
  });
});
