import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

/**
 * Regression test for #18264: Runtime announcement delivery loop.
 *
 * When `runSubagentAnnounceFlow` repeatedly returns `false` (deferred),
 * `finalizeSubagentCleanup` must eventually give up rather than retrying
 * forever via the max-retry and expiration guards.
 */

vi.mock("../config/config.js", () => ({
  loadConfig: () => ({
    session: { store: "/tmp/test-store", mainKey: "main" },
    agents: {},
  }),
}));

vi.mock("../config/sessions.js", () => ({
  loadSessionStore: () => ({
    "agent:main:subagent:child-1": { sessionId: "sess-child-1", updatedAt: 1 },
    "agent:main:subagent:expired-child": { sessionId: "sess-expired", updatedAt: 1 },
    "agent:main:subagent:retry-budget": { sessionId: "sess-retry", updatedAt: 1 },
  }),
  resolveAgentIdFromSessionKey: (key: string) => {
    const match = key.match(/^agent:([^:]+)/);
    return match?.[1] ?? "main";
  },
  resolveMainSessionKey: () => "agent:main:main",
  resolveStorePath: () => "/tmp/test-store",
  updateSessionStore: vi.fn(),
}));

vi.mock("../gateway/call.js", () => ({
  callGateway: vi.fn().mockResolvedValue({ status: "ok" }),
}));

vi.mock("../infra/agent-events.js", () => ({
  QUEUED_LIFECYCLE_PHASE: "queued",
  onAgentEvent: vi.fn().mockReturnValue(() => {}),
}));

vi.mock("./subagent-announce.js", () => ({
  runSubagentAnnounceFlow: vi.fn().mockResolvedValue(false),
}));

const removeAttachmentsDir = vi.fn().mockResolvedValue(undefined);
vi.mock("./subagent-attachments.js", () => ({
  removeAttachmentsDir,
}));

const emitSubagentEndedHookOnce = vi.fn().mockResolvedValue(true);
vi.mock("./subagent-registry-completion.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./subagent-registry-completion.js")>();
  return {
    ...actual,
    emitSubagentEndedHookOnce,
  };
});

const loadSubagentRegistryFromDisk = vi.fn(() => new Map());
const saveSubagentRegistryToDisk = vi.fn();

vi.mock("./subagent-registry.store.js", () => ({
  loadSubagentRegistryFromDisk,
  saveSubagentRegistryToDisk,
}));

vi.mock("./subagent-announce-queue.js", () => ({
  resetAnnounceQueuesForTests: vi.fn(),
}));

vi.mock("./timeout.js", () => ({
  resolveAgentTimeoutMs: () => 60_000,
}));

describe("announce loop guard (#18264)", () => {
  let registry: typeof import("./subagent-registry.js");
  let announceFn: ReturnType<typeof vi.fn>;

  beforeAll(async () => {
    registry = await import("./subagent-registry.js");
    const subagentAnnounce = await import("./subagent-announce.js");
    announceFn = vi.mocked(subagentAnnounce.runSubagentAnnounceFlow);
  });

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    loadSubagentRegistryFromDisk.mockClear();
    loadSubagentRegistryFromDisk.mockReturnValue(new Map());
    saveSubagentRegistryToDisk.mockClear();
    vi.clearAllMocks();
  });

  test("SubagentRunRecord has announceRetryCount and lastAnnounceRetryAt fields", () => {
    registry.resetSubagentRegistryForTests();

    const now = Date.now();
    // Add a run that has already ended and exhausted retries
    registry.addSubagentRunForTests({
      runId: "test-loop-guard",
      childSessionKey: "agent:main:subagent:child-1",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "agent:main:main",
      task: "test task",
      cleanup: "keep",
      createdAt: now - 60_000,
      startedAt: now - 55_000,
      endedAt: now - 50_000,
      announceRetryCount: 3,
      lastAnnounceRetryAt: now - 10_000,
    });

    const runs = registry.listSubagentRunsForRequester("agent:main:main");
    const entry = runs.find((r) => r.runId === "test-loop-guard");
    expect(entry).toBeDefined();
    expect(entry!.announceRetryCount).toBe(3);
    expect(entry!.lastAnnounceRetryAt).toBeDefined();
  });

  test.each([
    {
      name: "expired entries with high retry count are skipped by resumeSubagentRun",
      createEntry: (now: number) => ({
        // Ended 10 minutes ago (well past ANNOUNCE_EXPIRY_MS of 5 min).
        runId: "test-expired-loop",
        childSessionKey: "agent:main:subagent:expired-child",
        requesterSessionKey: "agent:main:main",
        requesterDisplayKey: "agent:main:main",
        task: "expired test task",
        cleanup: "keep" as const,
        createdAt: now - 15 * 60_000,
        startedAt: now - 14 * 60_000,
        endedAt: now - 10 * 60_000,
        announceRetryCount: 3,
        lastAnnounceRetryAt: now - 9 * 60_000,
      }),
    },
    {
      name: "entries over retry budget are marked completed without announcing",
      createEntry: (now: number) => ({
        runId: "test-retry-budget",
        childSessionKey: "agent:main:subagent:retry-budget",
        requesterSessionKey: "agent:main:main",
        requesterDisplayKey: "agent:main:main",
        task: "retry budget test",
        cleanup: "keep" as const,
        createdAt: now - 2 * 60_000,
        startedAt: now - 90_000,
        endedAt: now - 60_000,
        announceRetryCount: 3,
        lastAnnounceRetryAt: now - 30_000,
      }),
    },
  ])("$name", ({ createEntry }) => {
    announceFn.mockClear();
    registry.resetSubagentRegistryForTests();

    const entry = createEntry(Date.now());
    loadSubagentRegistryFromDisk.mockReturnValue(new Map([[entry.runId, entry]]));

    // Initialization attempts resume once, then gives up for exhausted entries.
    registry.initSubagentRegistry();

    expect(announceFn).not.toHaveBeenCalled();
    const runs = registry.listSubagentRunsForRequester("agent:main:main");
    const stored = runs.find((run) => run.runId === entry.runId);
    expect(stored?.cleanupCompletedAt).toBeDefined();
  });

  test("expired completion-message entries are still resumed for announce", async () => {
    announceFn.mockReset();
    announceFn.mockResolvedValueOnce(true);
    registry.resetSubagentRegistryForTests();

    const now = Date.now();
    const runId = "test-expired-completion-message";
    loadSubagentRegistryFromDisk.mockReturnValue(
      new Map([
        [
          runId,
          {
            runId,
            childSessionKey: "agent:main:subagent:child-1",
            requesterSessionKey: "agent:main:main",
            requesterDisplayKey: "agent:main:main",
            task: "completion announce after long descendants",
            cleanup: "keep" as const,
            createdAt: now - 20 * 60_000,
            startedAt: now - 19 * 60_000,
            endedAt: now - 10 * 60_000,
            cleanupHandled: false,
            expectsCompletionMessage: true,
          },
        ],
      ]),
    );

    registry.initSubagentRegistry();
    await Promise.resolve();
    await Promise.resolve();

    expect(announceFn).toHaveBeenCalledTimes(1);
  });

  test("announce rejection resets cleanupHandled so retries can resume", async () => {
    announceFn.mockReset();
    announceFn.mockRejectedValueOnce(new Error("announce failed"));
    registry.resetSubagentRegistryForTests();

    const now = Date.now();
    const runId = "test-announce-rejection";
    loadSubagentRegistryFromDisk.mockReturnValue(
      new Map([
        [
          runId,
          {
            runId,
            childSessionKey: "agent:main:subagent:child-1",
            requesterSessionKey: "agent:main:main",
            requesterDisplayKey: "agent:main:main",
            task: "rejection test",
            cleanup: "keep" as const,
            createdAt: now - 30_000,
            startedAt: now - 20_000,
            endedAt: now - 10_000,
            cleanupHandled: false,
          },
        ],
      ]),
    );

    registry.initSubagentRegistry();
    await Promise.resolve();
    await Promise.resolve();

    const runs = registry.listSubagentRunsForRequester("agent:main:main");
    const stored = runs.find((run) => run.runId === runId);
    expect(stored?.cleanupHandled).toBe(false);
    expect(stored?.cleanupCompletedAt).toBeUndefined();
    expect(stored?.announceRetryCount).toBe(1);
    expect(stored?.lastAnnounceRetryAt).toBeTypeOf("number");
  });

  test("completion-message run with cleanupHandled=true at 29m defers give-up until 30m without re-announcing", async () => {
    announceFn.mockClear();
    removeAttachmentsDir.mockClear();
    emitSubagentEndedHookOnce.mockClear();
    registry.resetSubagentRegistryForTests();

    const now = Date.now();
    const runId = "test-completion-29m";
    loadSubagentRegistryFromDisk.mockReturnValue(
      new Map([
        [
          runId,
          {
            runId,
            childSessionKey: "agent:main:subagent:child-1",
            requesterSessionKey: "agent:main:main",
            requesterDisplayKey: "main",
            task: "completion run restored at 29m",
            cleanup: "keep" as const,
            createdAt: now - 30 * 60_000,
            startedAt: now - 29.5 * 60_000,
            endedAt: now - 29 * 60_000,
            cleanupHandled: true,
            expectsCompletionMessage: true,
            attachmentsDir: "/tmp/att-29m",
          },
        ],
      ]),
    );

    registry.initSubagentRegistry();
    await vi.advanceTimersByTimeAsync(0);

    const beforeExpiry = registry.listSubagentRunsForRequester("agent:main:main").find((r) => r.runId === runId);
    expect(announceFn).not.toHaveBeenCalled();
    expect(beforeExpiry?.cleanupCompletedAt).toBeUndefined();
    expect(emitSubagentEndedHookOnce).not.toHaveBeenCalled();
    expect(removeAttachmentsDir).not.toHaveBeenCalled();

    // Crossing the 30m hard-expiry boundary settles the run automatically.
    await vi.advanceTimersByTimeAsync(2 * 60_000);

    const afterExpiry = registry.listSubagentRunsForRequester("agent:main:main").find((r) => r.runId === runId);
    expect(announceFn).not.toHaveBeenCalled();
    expect(afterExpiry?.cleanupCompletedAt).toBeDefined();
    expect(removeAttachmentsDir).toHaveBeenCalledWith("/tmp/att-29m");
    expect(emitSubagentEndedHookOnce).toHaveBeenCalledWith(
      expect.objectContaining({
        entry: expect.objectContaining({ runId }),
      }),
    );
  });

  test("completion-message run with cleanupHandled=true at 31m gives up immediately via finalize path", async () => {
    announceFn.mockClear();
    removeAttachmentsDir.mockClear();
    emitSubagentEndedHookOnce.mockClear();
    registry.resetSubagentRegistryForTests();

    const now = Date.now();
    const runId = "test-completion-31m";
    loadSubagentRegistryFromDisk.mockReturnValue(
      new Map([
        [
          runId,
          {
            runId,
            childSessionKey: "agent:main:subagent:child-1",
            requesterSessionKey: "agent:main:main",
            requesterDisplayKey: "main",
            task: "completion run restored at 31m",
            cleanup: "keep" as const,
            createdAt: now - 32 * 60_000,
            startedAt: now - 31.5 * 60_000,
            endedAt: now - 31 * 60_000,
            cleanupHandled: true,
            expectsCompletionMessage: true,
            attachmentsDir: "/tmp/att-31m",
          },
        ],
      ]),
    );

    registry.initSubagentRegistry();
    await vi.advanceTimersByTimeAsync(0);

    const stored = registry.listSubagentRunsForRequester("agent:main:main").find((r) => r.runId === runId);
    expect(announceFn).not.toHaveBeenCalled();
    expect(stored?.cleanupCompletedAt).toBeDefined();
    expect(removeAttachmentsDir).toHaveBeenCalledWith("/tmp/att-31m");
    expect(emitSubagentEndedHookOnce).toHaveBeenCalledWith(
      expect.objectContaining({
        entry: expect.objectContaining({ runId }),
      }),
    );
  });

  test("resume give-up on retry-limit and expiry removes unretained attachments and emits deferred ended hook", async () => {
    announceFn.mockClear();
    removeAttachmentsDir.mockClear();
    emitSubagentEndedHookOnce.mockClear();
    registry.resetSubagentRegistryForTests();

    const now = Date.now();
    loadSubagentRegistryFromDisk.mockReturnValue(
      new Map([
        [
          "test-retry-finalize",
          {
            runId: "test-retry-finalize",
            childSessionKey: "agent:main:subagent:retry-budget",
            requesterSessionKey: "agent:main:main",
            requesterDisplayKey: "main",
            task: "retry-limit completion run",
            cleanup: "keep" as const,
            createdAt: now - 5 * 60_000,
            startedAt: now - 4 * 60_000,
            endedAt: now - 3 * 60_000,
            announceRetryCount: 3,
            expectsCompletionMessage: true,
            attachmentsDir: "/tmp/att-retry-unretained",
          },
        ],
        [
          "test-expiry-retained",
          {
            runId: "test-expiry-retained",
            childSessionKey: "agent:main:subagent:expired-child",
            requesterSessionKey: "agent:main:main",
            requesterDisplayKey: "main",
            task: "expired run with retained attachments",
            cleanup: "keep" as const,
            createdAt: now - 15 * 60_000,
            startedAt: now - 14 * 60_000,
            endedAt: now - 10 * 60_000,
            expectsCompletionMessage: false,
            attachmentsDir: "/tmp/att-retained",
            retainAttachmentsOnKeep: true,
          },
        ],
      ]),
    );

    registry.initSubagentRegistry();
    await vi.advanceTimersByTimeAsync(0);

    const runs = registry.listSubagentRunsForRequester("agent:main:main");
    expect(runs.find((r) => r.runId === "test-retry-finalize")?.cleanupCompletedAt).toBeDefined();
    expect(runs.find((r) => r.runId === "test-expiry-retained")?.cleanupCompletedAt).toBeDefined();
    expect(removeAttachmentsDir).toHaveBeenCalledTimes(1);
    expect(removeAttachmentsDir).toHaveBeenCalledWith("/tmp/att-retry-unretained");
    expect(emitSubagentEndedHookOnce).toHaveBeenCalledTimes(1);
    expect(emitSubagentEndedHookOnce).toHaveBeenCalledWith(
      expect.objectContaining({
        entry: expect.objectContaining({ runId: "test-retry-finalize" }),
      }),
    );
  });

  test("overlapping give-ups while first is awaiting run attachments, hook, log, and bookkeeping only once", async () => {
    const { defaultRuntime } = await import("../runtime.js");
    const logSpy = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
    announceFn.mockReset();
    announceFn.mockResolvedValueOnce(false);
    removeAttachmentsDir.mockReset();
    emitSubagentEndedHookOnce.mockClear();
    registry.resetSubagentRegistryForTests();

    let resolveAttachments!: () => void;
    removeAttachmentsDir.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveAttachments = resolve;
        }),
    );

    const now = Date.now();
    const runId = "test-overlapping-give-up";
    loadSubagentRegistryFromDisk.mockReturnValue(
      new Map([
        [
          runId,
          {
            runId,
            childSessionKey: "agent:main:subagent:child-1",
            requesterSessionKey: "agent:main:main",
            requesterDisplayKey: "main",
            task: "overlapping give-up race",
            cleanup: "keep" as const,
            createdAt: now - 32 * 60_000,
            startedAt: now - 31.5 * 60_000,
            endedAt: now - 31 * 60_000,
            announceRetryCount: 2,
            cleanupHandled: false,
            expectsCompletionMessage: true,
            attachmentsDir: "/tmp/att-overlap",
          },
        ],
      ]),
    );

    try {
      // First give-up enters via finalizeSubagentCleanup and pauses on attachment removal.
      registry.initSubagentRegistry();
      await vi.advanceTimersByTimeAsync(0);

      expect(removeAttachmentsDir).toHaveBeenCalledTimes(1);
      expect(
        registry.listSubagentRunsForRequester("agent:main:main").find((r) => r.runId === runId)?.cleanupCompletedAt,
      ).toBeUndefined();

      // A second resume attempt triggers scheduleResumeGiveUp while the first is still awaiting.
      registry.markSubagentRunForSteerRestart(runId);
      registry.clearSubagentRunSteerRestart(runId);
      await vi.advanceTimersByTimeAsync(0);

      resolveAttachments();
      await vi.advanceTimersByTimeAsync(0);

      const stored = registry.listSubagentRunsForRequester("agent:main:main").find((r) => r.runId === runId);
      expect(stored?.cleanupCompletedAt).toBeDefined();
      expect(removeAttachmentsDir).toHaveBeenCalledTimes(1);
      expect(emitSubagentEndedHookOnce).toHaveBeenCalledTimes(1);
      const giveUpLogs = logSpy.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes("Subagent announce give up"));
      expect(giveUpLogs).toHaveLength(1);
    } finally {
      logSpy.mockRestore();
      removeAttachmentsDir.mockReset();
      removeAttachmentsDir.mockResolvedValue(undefined);
    }
  });
});
