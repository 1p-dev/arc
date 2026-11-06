// Retention for runs on a Sidekick computer: keep the head so paging
// continues where the result stopped, expire on the run's own clock, and leave
// a tombstone so an expired id is not mistaken for one that never existed.
//
// private-repo/1p/plans/sidekick/sections/05-full-access.md gateway item 4 ("head is kept"), and the
// standing rule that retention is memory this gateway holds
// (engram/concepts/decisions/exec-memory-governance.md): every one of these
// has a ceiling.

import { beforeEach, describe, expect, it } from "vitest";
import {
  addSession,
  appendOutput,
  clearFinished,
  deleteSession,
  getFinishedSession,
  getPrunedSession,
  markExited,
  pruneFinishedSessionsForTests,
  resetProcessRegistryForTests,
} from "./bash-process-registry.js";
import { createProcessSessionFixture } from "./bash-process-registry.test-helpers.js";

const MINUTE = 60_000;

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
});
