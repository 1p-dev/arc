import { describe, expect, it } from "vitest";
import {
  collectPrunableEndedKeepRunIds,
  ENDED_KEEP_RUN_RETENTION_MS,
  isEndedKeepRunPastRetention,
  resolveDeferredCleanupDecision,
} from "./subagent-registry-cleanup.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

function makeEntry(overrides: Partial<SubagentRunRecord> = {}): SubagentRunRecord {
  return {
    runId: "run-1",
    childSessionKey: "agent:main:subagent:child",
    requesterSessionKey: "agent:main:main",
    requesterDisplayKey: "main",
    task: "test",
    cleanup: "keep",
    createdAt: 0,
    endedAt: 1_000,
    ...overrides,
  };
}

describe("resolveDeferredCleanupDecision", () => {
  const now = 2_000;

  it("defers completion-message cleanup while descendants are still pending", () => {
    const decision = resolveDeferredCleanupDecision({
      entry: makeEntry({ expectsCompletionMessage: true }),
      now,
      activeDescendantRuns: 2,
      announceExpiryMs: 5 * 60_000,
      announceCompletionHardExpiryMs: 30 * 60_000,
      maxAnnounceRetryCount: 3,
      deferDescendantDelayMs: 1_000,
      resolveAnnounceRetryDelayMs: () => 2_000,
    });

    expect(decision).toEqual({ kind: "defer-descendants", delayMs: 1_000 });
  });

  it("hard-expires completion-message cleanup when descendants never settle", () => {
    const decision = resolveDeferredCleanupDecision({
      entry: makeEntry({ expectsCompletionMessage: true, endedAt: now - (30 * 60_000 + 1) }),
      now,
      activeDescendantRuns: 1,
      announceExpiryMs: 5 * 60_000,
      announceCompletionHardExpiryMs: 30 * 60_000,
      maxAnnounceRetryCount: 3,
      deferDescendantDelayMs: 1_000,
      resolveAnnounceRetryDelayMs: () => 2_000,
    });

    expect(decision).toEqual({ kind: "give-up", reason: "expiry" });
  });

  it("keeps regular expiry behavior for non-completion flows", () => {
    const decision = resolveDeferredCleanupDecision({
      entry: makeEntry({ expectsCompletionMessage: false, endedAt: now - (5 * 60_000 + 1) }),
      now,
      activeDescendantRuns: 0,
      announceExpiryMs: 5 * 60_000,
      announceCompletionHardExpiryMs: 30 * 60_000,
      maxAnnounceRetryCount: 3,
      deferDescendantDelayMs: 1_000,
      resolveAnnounceRetryDelayMs: () => 2_000,
    });

    expect(decision).toEqual({ kind: "give-up", reason: "expiry", retryCount: 1 });
  });

  it("uses retry backoff for completion-message flows once descendants are settled", () => {
    const decision = resolveDeferredCleanupDecision({
      entry: makeEntry({ expectsCompletionMessage: true, announceRetryCount: 1 }),
      now,
      activeDescendantRuns: 0,
      announceExpiryMs: 5 * 60_000,
      announceCompletionHardExpiryMs: 30 * 60_000,
      maxAnnounceRetryCount: 3,
      deferDescendantDelayMs: 1_000,
      resolveAnnounceRetryDelayMs: (retryCount) => retryCount * 1_000,
    });

    expect(decision).toEqual({ kind: "retry", retryCount: 2, resumeDelayMs: 2_000 });
  });
});

describe("collectPrunableEndedKeepRunIds", () => {
  const now = 100 * 60 * 60_000;
  const expiredAt = now - ENDED_KEEP_RUN_RETENTION_MS - 1_000;
  const recentAt = now - ENDED_KEEP_RUN_RETENTION_MS + 60_000;

  it("prunes settled keep runs past retention and keeps recent, active, unsettled, and delete-mode runs", () => {
    const keepExpired = makeEntry({
      runId: "keep-expired",
      childSessionKey: "agent:main:subagent:keep-expired",
      endedAt: expiredAt,
      cleanupCompletedAt: expiredAt + 500,
      cleanupHandled: true,
    });
    const keepLateCleanup = makeEntry({
      runId: "keep-late-cleanup",
      childSessionKey: "agent:main:subagent:keep-late-cleanup",
      endedAt: expiredAt,
      cleanupCompletedAt: recentAt,
      cleanupHandled: true,
    });
    const runs = new Map<string, SubagentRunRecord>([
      ["keep-expired", keepExpired],
      [
        "keep-recent",
        makeEntry({
          runId: "keep-recent",
          childSessionKey: "agent:main:subagent:keep-recent",
          endedAt: recentAt,
          cleanupCompletedAt: recentAt + 500,
          cleanupHandled: true,
        }),
      ],
      ["keep-late-cleanup", keepLateCleanup],
      [
        "keep-active",
        makeEntry({
          runId: "keep-active",
          childSessionKey: "agent:main:subagent:keep-active",
          endedAt: undefined,
          cleanupCompletedAt: undefined,
        }),
      ],
      [
        "keep-unsettled",
        makeEntry({
          runId: "keep-unsettled",
          childSessionKey: "agent:main:subagent:keep-unsettled",
          endedAt: expiredAt,
          cleanupCompletedAt: undefined,
        }),
      ],
      [
        "delete-expired",
        makeEntry({
          runId: "delete-expired",
          childSessionKey: "agent:main:subagent:delete-expired",
          cleanup: "delete",
          endedAt: expiredAt,
          cleanupCompletedAt: expiredAt + 500,
          archiveAtMs: expiredAt + 60_000,
        }),
      ],
    ]);

    expect(isEndedKeepRunPastRetention(keepExpired, now)).toBe(true);
    expect(isEndedKeepRunPastRetention(keepLateCleanup, now)).toBe(false);
    expect(collectPrunableEndedKeepRunIds({ runs, now })).toEqual(["keep-expired"]);
  });

  it("preserves ended keep children of a pending parent and ended keep ancestors of a pending descendant", () => {
    const leafPending = makeEntry({
      runId: "leaf-pending",
      childSessionKey: "agent:main:subagent:gp:subagent:p:subagent:leaf",
      requesterSessionKey: "agent:main:subagent:gp:subagent:p",
      endedAt: expiredAt,
      cleanupCompletedAt: undefined,
    });
    const runs = new Map<string, SubagentRunRecord>([
      [
        "grandparent-ended",
        makeEntry({
          runId: "grandparent-ended",
          childSessionKey: "agent:main:subagent:gp",
          requesterSessionKey: "agent:main:main",
          endedAt: expiredAt,
          cleanupCompletedAt: expiredAt + 100,
          cleanupHandled: true,
        }),
      ],
      [
        "parent-ended",
        makeEntry({
          runId: "parent-ended",
          childSessionKey: "agent:main:subagent:gp:subagent:p",
          requesterSessionKey: "agent:main:subagent:gp",
          endedAt: expiredAt,
          cleanupCompletedAt: expiredAt + 100,
          cleanupHandled: true,
        }),
      ],
      ["leaf-pending", leafPending],
      [
        "sibling-child-of-pending",
        makeEntry({
          runId: "sibling-child-of-pending",
          childSessionKey: "agent:main:subagent:gp:subagent:p:subagent:leaf:subagent:sub",
          requesterSessionKey: "agent:main:subagent:gp:subagent:p:subagent:leaf",
          endedAt: expiredAt,
          cleanupCompletedAt: expiredAt + 100,
          cleanupHandled: true,
        }),
      ],
      [
        "unrelated-expired",
        makeEntry({
          runId: "unrelated-expired",
          childSessionKey: "agent:main:subagent:unrelated",
          requesterSessionKey: "agent:main:main",
          endedAt: expiredAt,
          cleanupCompletedAt: expiredAt + 100,
          cleanupHandled: true,
        }),
      ],
    ]);

    expect(collectPrunableEndedKeepRunIds({ runs, now })).toEqual(["unrelated-expired"]);

    // Once the leaf finishes cleanup, the whole expired tree becomes prunable.
    runs.set("leaf-pending", {
      ...leafPending,
      cleanupCompletedAt: expiredAt + 200,
      cleanupHandled: true,
    });
    expect(collectPrunableEndedKeepRunIds({ runs, now })).toEqual([
      "grandparent-ended",
      "parent-ended",
      "leaf-pending",
      "sibling-child-of-pending",
      "unrelated-expired",
    ]);
  });
});
