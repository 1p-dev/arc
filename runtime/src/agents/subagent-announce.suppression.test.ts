/**
 * The two announce suppressions, which had no test at all.
 *
 * `runSubagentAnnounceFlow` treats every run-end as "the subagent's task
 * completed" and posts an announce to the parent. Two run-ends are not
 * completions, and each one produced a live incident:
 *
 *   - A worker that called `tools_load` ends its turn with NO_REPLY so the
 *     platform can re-fire with the freshly loaded tools attached. The parent
 *     saw a "task completed" whose Result block was the tools_load JSON.
 *   - A job coordinator dispatches a task and ends its dispatch turn while the
 *     worker runs. The operator saw a false "Task completed" bubble the moment
 *     the worker went active, tens of seconds before any work was done
 *     (2026-06-08). The real lifecycle event arrives on the coordinator's
 *     LATER run.
 *
 * Both are LIVE, in-memory, fail-open checks: they reset on restart, so a
 * leaked marker can only let a false announce through -- which is the status
 * quo -- and can never wedge a real completion. That is the opposite of the
 * persisted descendant count, which fails closed and drops real completions,
 * and it is why neither of these is allowed to become durable.
 *
 * The gate is the FIRST thing the flow does, so a suppressed call must not
 * read the session store at all. That read is the control: without it, both
 * cases return false and the assertion could not fail.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const sessionEntryReads: string[] = [];

vi.mock("../config/sessions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/sessions.js")>()),
  resolveAgentIdFromSessionKey: () => "main",
  resolveStorePath: () => "/tmp/sessions-suppression.json",
  resolveMainSessionKey: () => "agent:main:main",
  SessionStore: {
    get: (_storePath: string, sessionKey: string) => {
      sessionEntryReads.push(sessionKey);
      return undefined;
    },
  },
}));

vi.mock("./pi-embedded.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./pi-embedded.js")>()),
  isEmbeddedPiRunActive: () => false,
  queueEmbeddedPiMessage: () => false,
  waitForEmbeddedPiRunEnd: async () => true,
}));

vi.mock("../gateway/call.js", () => ({
  callGateway: vi.fn(async () => ({ messages: [] })),
}));

const { runSubagentAnnounceFlow } = await import("./subagent-announce.js");
const { clearAutoBumpPending, markAutoBumpPending, peekAutoBumpPending } = await import(
  "./announce-suppression/auto-bump.js"
);
const { clearWorkerInFlight, markWorkerInFlight } = await import(
  "./announce-suppression/worker-inflight.js"
);

const COORDINATOR = "agent:coordinator:job-1:run-1";
const WORKER = "agent:worker:job-1:task-1";
const DISPATCHED = "agent:worker:job-1:task-dispatched";
const SUBWORKER = "agent:worker:job-1:task-sub";

function announceParams(childSessionKey: string) {
  return {
    childSessionKey,
    childRunId: "run-x",
    requesterSessionKey: "agent:main:main",
    requesterDisplayKey: "agent:main:main",
    task: "do the thing",
    timeoutMs: 1_000,
    cleanup: "keep" as const,
  };
}

beforeEach(() => {
  sessionEntryReads.length = 0;
  // The trackers are process-wide by design; clear what these cases mark
  // through their own public paths.
  clearWorkerInFlight(DISPATCHED);
  clearWorkerInFlight(SUBWORKER);
  clearAutoBumpPending(COORDINATOR);
  clearAutoBumpPending(WORKER);
});

describe("the announce a coordinator's dispatch turn must not produce", () => {
  it("suppresses the announce while that coordinator has a worker in flight", async () => {
    markWorkerInFlight(COORDINATOR, DISPATCHED);

    await expect(runSubagentAnnounceFlow(announceParams(COORDINATOR))).resolves.toBe(false);
    // The gate is ahead of everything: a suppressed run touches nothing.
    expect(sessionEntryReads).toEqual([]);
  });

  it("does not suppress a DIFFERENT session's run-end", async () => {
    // The control, and the reason the check is per session key rather than a
    // process-wide flag: one coordinator waiting must not mute every announce
    // on the box.
    markWorkerInFlight(COORDINATOR, DISPATCHED);

    await runSubagentAnnounceFlow(announceParams(WORKER));
    // Past the gate: the flow went on to resolve the child's session entry.
    expect(sessionEntryReads[0]).toBe(WORKER);
  });

  it("announces normally once the last worker has cleared", async () => {
    markWorkerInFlight(COORDINATOR, DISPATCHED);
    clearWorkerInFlight(DISPATCHED);

    await runSubagentAnnounceFlow(announceParams(COORDINATOR));
    // Past the gate: the flow went on to resolve the child's session entry.
    expect(sessionEntryReads[0]).toBe(COORDINATOR);
  });

  it("announces normally when nothing is tracking at all", async () => {
    // Fail open: no tracker, no suppression. A restart clears the tracker, and
    // the worst that can happen is the false announce we already had.
    await runSubagentAnnounceFlow(announceParams(COORDINATOR));
    // Past the gate: the flow went on to resolve the child's session entry.
    expect(sessionEntryReads[0]).toBe(COORDINATOR);
  });
});

describe("the announce a tools_load continuation must not produce", () => {
  it("suppresses the announce while an auto-bump follow-up is pending", async () => {
    markAutoBumpPending(WORKER);

    await expect(runSubagentAnnounceFlow(announceParams(WORKER))).resolves.toBe(false);
    expect(sessionEntryReads).toEqual([]);
  });

  it("is checked ahead of the in-flight worker gate", async () => {
    // Order matters because the auto-bump marker is CONSUMED on read: if the
    // worker gate suppressed first, the marker would survive and mute the
    // follow-up's own genuine announce as well.
    markAutoBumpPending(WORKER);
    markWorkerInFlight(WORKER, SUBWORKER);

    await expect(runSubagentAnnounceFlow(announceParams(WORKER))).resolves.toBe(false);
    // Spent, so the follow-up's run-end announces normally.
    expect(peekAutoBumpPending(WORKER)).toBe(false);
  });

  it("does not suppress a session whose follow-up marker was already spent", async () => {
    markAutoBumpPending(WORKER);
    clearAutoBumpPending(WORKER);

    await runSubagentAnnounceFlow(announceParams(WORKER));
    // Past the gate: the flow went on to resolve the child's session entry.
    expect(sessionEntryReads[0]).toBe(WORKER);
  });
});
