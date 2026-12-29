import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { describeRunStatus } from "../auto-reply/reply/subagents-utils.js";

const noop = () => {};
let lifecycleHandler:
  | ((evt: {
      stream?: string;
      runId: string;
      data?: {
        phase?: string;
        startedAt?: number;
        endedAt?: number;
        aborted?: boolean;
        abortReason?: string;
        error?: string;
        cooldownResetAt?: number;
      };
    }) => void)
  | undefined;

vi.mock("../gateway/call.js", () => ({
  callGateway: vi.fn(async (opts: unknown) => {
    const request = opts as { method?: string };
    if (request.method === "agent.wait") {
      return { status: "timeout" };
    }
    return {};
  }),
}));

vi.mock("../infra/agent-events.js", () => ({
  QUEUED_LIFECYCLE_PHASE: "queued",
  onAgentEvent: vi.fn((handler: typeof lifecycleHandler) => {
    lifecycleHandler = handler;
    return noop;
  }),
}));

vi.mock("../config/config.js", () => ({
  loadConfig: vi.fn(() => ({
    agents: { defaults: { subagents: { archiveAfterMinutes: 0 } } },
  })),
}));

vi.mock("../config/sessions.js", () => {
  const sessionStore = new Proxy<Record<string, { sessionId: string; updatedAt: number }>>(
    {},
    {
      get(target, prop, receiver) {
        if (typeof prop !== "string" || prop in target) {
          return Reflect.get(target, prop, receiver);
        }
        return { sessionId: `sess-${prop}`, updatedAt: 1 };
      },
    },
  );

  return {
    loadSessionStore: vi.fn(() => sessionStore),
    resolveAgentIdFromSessionKey: (key: string) => {
      const match = key.match(/^agent:([^:]+)/);
      return match?.[1] ?? "main";
    },
    resolveMainSessionKey: () => "agent:main:main",
    resolveStorePath: () => "/tmp/test-store",
    updateSessionStore: vi.fn(),
  };
});

const announceSpy = vi.fn(async (_params: unknown) => true);
const runSubagentEndedHookMock = vi.fn(async (_event?: unknown, _ctx?: unknown) => {});
const emitSessionLifecycleEventMock = vi.fn();
vi.mock("./subagent-announce.js", () => ({
  runSubagentAnnounceFlow: announceSpy,
}));

vi.mock("../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: vi.fn(() => ({
    hasHooks: (hookName: string) => hookName === "subagent_ended",
    runSubagentEnded: runSubagentEndedHookMock,
  })),
}));

vi.mock("../sessions/session-lifecycle-events.js", () => ({
  emitSessionLifecycleEvent: emitSessionLifecycleEventMock,
}));

vi.mock("./subagent-registry.store.js", () => ({
  loadSubagentRegistryFromDisk: vi.fn(() => new Map()),
  saveSubagentRegistryToDisk: vi.fn(() => {}),
}));

describe("subagent registry steer restarts", () => {
  let mod: typeof import("./subagent-registry.js");
  let reactivate: typeof import("../gateway/session-subagent-reactivation.js").reactivateCompletedSubagentSession;
  type RegisterSubagentRunInput = Parameters<typeof mod.registerSubagentRun>[0];
  const MAIN_REQUESTER_SESSION_KEY = "agent:main:main";
  const MAIN_REQUESTER_DISPLAY_KEY = "main";

  beforeAll(async () => {
    mod = await import("./subagent-registry.js");
    reactivate = (await import("../gateway/session-subagent-reactivation.js")).reactivateCompletedSubagentSession;
  });

  const flushAnnounce = async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
  };

  const withPendingAgentWait = async <T>(
    run: () => Promise<T>,
    onWait?: (settle: (result: unknown) => void) => void,
  ): Promise<T> => {
    const callGateway = vi.mocked((await import("../gateway/call.js")).callGateway);
    const originalCallGateway = callGateway.getMockImplementation();
    callGateway.mockImplementation(async (request: unknown) => {
      const typed = request as { method?: string };
      if (typed.method === "agent.wait") {
        return new Promise<unknown>((resolve) => onWait?.(resolve));
      }
      if (originalCallGateway) {
        return originalCallGateway(request as Parameters<typeof callGateway>[0]);
      }
      return {};
    });

    try {
      return await run();
    } finally {
      if (originalCallGateway) {
        callGateway.mockImplementation(originalCallGateway);
      }
    }
  };

  const createDeferredAnnounceResolver = (): ((value: boolean) => void) => {
    let resolveAnnounce!: (value: boolean) => void;
    announceSpy.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          resolveAnnounce = resolve;
        }),
    );
    return (value: boolean) => {
      resolveAnnounce(value);
    };
  };

  const registerCompletionModeRun = (
    runId: string,
    childSessionKey: string,
    task: string,
    options: Partial<Pick<RegisterSubagentRunInput, "spawnMode">> = {},
  ): void => {
    registerRun({
      runId,
      childSessionKey,
      task,
      expectsCompletionMessage: true,
      requesterOrigin: {
        channel: "discord",
        to: "channel:123",
        accountId: "work",
      },
      ...options,
    });
  };

  const registerRun = (
    params: {
      runId: string;
      childSessionKey: string;
      task: string;
      requesterSessionKey?: string;
      requesterDisplayKey?: string;
    } & Partial<Pick<RegisterSubagentRunInput, "spawnMode" | "requesterOrigin" | "expectsCompletionMessage">>,
  ): void => {
    mod.registerSubagentRun({
      runId: params.runId,
      childSessionKey: params.childSessionKey,
      requesterSessionKey: params.requesterSessionKey ?? MAIN_REQUESTER_SESSION_KEY,
      requesterDisplayKey: params.requesterDisplayKey ?? MAIN_REQUESTER_DISPLAY_KEY,
      requesterOrigin: params.requesterOrigin,
      task: params.task,
      cleanup: "keep",
      spawnMode: params.spawnMode,
      expectsCompletionMessage: params.expectsCompletionMessage,
    });
  };

  const listMainRuns = () => mod.listSubagentRunsForRequester(MAIN_REQUESTER_SESSION_KEY);

  const emitLifecycleEnd = (
    runId: string,
    data: {
      startedAt?: number;
      endedAt?: number;
      aborted?: boolean;
      abortReason?: string;
      error?: string;
    } = {},
  ) => {
    lifecycleHandler?.({
      stream: "lifecycle",
      runId,
      data: {
        phase: "end",
        ...data,
      },
    });
  };

  const replaceRunAfterSteer = (params: {
    previousRunId: string;
    nextRunId: string;
    fallback?: ReturnType<typeof listMainRuns>[number];
  }) => {
    const replaced = mod.replaceSubagentRunAfterSteer({
      previousRunId: params.previousRunId,
      nextRunId: params.nextRunId,
      fallback: params.fallback,
    });
    expect(replaced).toBe(true);

    const runs = listMainRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0].runId).toBe(params.nextRunId);
    return runs[0];
  };

  afterEach(async () => {
    announceSpy.mockClear();
    announceSpy.mockResolvedValue(true);
    runSubagentEndedHookMock.mockClear();
    emitSessionLifecycleEventMock.mockClear();
    lifecycleHandler = undefined;
    mod.resetSubagentRegistryForTests({ persist: false });
  });

  it("suppresses announce for interrupted runs and only announces the replacement run", async () => {
    registerRun({
      runId: "run-old",
      childSessionKey: "agent:main:subagent:steer",
      task: "initial task",
    });

    const previous = listMainRuns()[0];
    expect(previous?.runId).toBe("run-old");

    const marked = mod.markSubagentRunForSteerRestart("run-old");
    expect(marked).toBe(true);

    emitLifecycleEnd("run-old");

    await flushAnnounce();
    expect(announceSpy).not.toHaveBeenCalled();
    expect(runSubagentEndedHookMock).not.toHaveBeenCalled();
    expect(emitSessionLifecycleEventMock).not.toHaveBeenCalled();

    replaceRunAfterSteer({
      previousRunId: "run-old",
      nextRunId: "run-new",
      fallback: previous,
    });

    emitLifecycleEnd("run-new");

    await flushAnnounce();
    expect(announceSpy).toHaveBeenCalledTimes(1);
    expect(runSubagentEndedHookMock).toHaveBeenCalledTimes(1);
    expect(runSubagentEndedHookMock).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "run-new",
      }),
      expect.objectContaining({
        runId: "run-new",
      }),
    );

    const announce = (announceSpy.mock.calls[0]?.[0] ?? {}) as { childRunId?: string };
    expect(announce.childRunId).toBe("run-new");
  });

  it("defers subagent_ended hook for completion-mode runs until announce delivery resolves", async () => {
    await withPendingAgentWait(async () => {
      const resolveAnnounce = createDeferredAnnounceResolver();
      registerCompletionModeRun(
        "run-completion-delayed",
        "agent:main:subagent:completion-delayed",
        "completion-mode task",
      );

      emitLifecycleEnd("run-completion-delayed");

      await flushAnnounce();
      expect(runSubagentEndedHookMock).not.toHaveBeenCalled();

      resolveAnnounce(true);
      await flushAnnounce();

      expect(runSubagentEndedHookMock).toHaveBeenCalledTimes(1);
      expect(runSubagentEndedHookMock).toHaveBeenCalledWith(
        expect.objectContaining({
          targetSessionKey: "agent:main:subagent:completion-delayed",
          reason: "subagent-complete",
          sendFarewell: true,
        }),
        expect.objectContaining({
          runId: "run-completion-delayed",
          requesterSessionKey: MAIN_REQUESTER_SESSION_KEY,
        }),
      );
    });
  });

  it("does not emit subagent_ended on completion for persistent session-mode runs", async () => {
    await withPendingAgentWait(async () => {
      const resolveAnnounce = createDeferredAnnounceResolver();
      registerCompletionModeRun(
        "run-persistent-session",
        "agent:main:subagent:persistent-session",
        "persistent session task",
        { spawnMode: "session" },
      );

      emitLifecycleEnd("run-persistent-session");

      await flushAnnounce();
      expect(runSubagentEndedHookMock).not.toHaveBeenCalled();

      resolveAnnounce(true);
      await flushAnnounce();

      expect(runSubagentEndedHookMock).not.toHaveBeenCalled();
      const run = listMainRuns()[0];
      expect(run?.runId).toBe("run-persistent-session");
      expect(run?.cleanupCompletedAt).toBeTypeOf("number");
      expect(run?.endedHookEmittedAt).toBeUndefined();
    });
  });

  it("clears announce retry state when replacing after steer restart", () => {
    registerRun({
      runId: "run-retry-reset-old",
      childSessionKey: "agent:main:subagent:retry-reset",
      task: "retry reset",
    });

    const previous = listMainRuns()[0];
    expect(previous?.runId).toBe("run-retry-reset-old");
    if (previous) {
      previous.announceRetryCount = 2;
      previous.lastAnnounceRetryAt = Date.now();
    }

    const run = replaceRunAfterSteer({
      previousRunId: "run-retry-reset-old",
      nextRunId: "run-retry-reset-new",
      fallback: previous,
    });
    expect(run.announceRetryCount).toBeUndefined();
    expect(run.lastAnnounceRetryAt).toBeUndefined();
  });

  it("clears terminal lifecycle state when replacing after steer restart", async () => {
    registerRun({
      runId: "run-terminal-state-old",
      childSessionKey: "agent:main:subagent:terminal-state",
      task: "terminal state",
    });

    const previous = listMainRuns()[0];
    expect(previous?.runId).toBe("run-terminal-state-old");
    if (previous) {
      previous.endedHookEmittedAt = Date.now();
      previous.endedReason = "subagent-complete";
      previous.endedAt = Date.now();
      previous.outcome = { status: "ok" };
    }

    const run = replaceRunAfterSteer({
      previousRunId: "run-terminal-state-old",
      nextRunId: "run-terminal-state-new",
      fallback: previous,
    });
    expect(run.endedHookEmittedAt).toBeUndefined();
    expect(run.endedReason).toBeUndefined();

    emitLifecycleEnd("run-terminal-state-new");

    await flushAnnounce();
    expect(runSubagentEndedHookMock).toHaveBeenCalledTimes(1);
    expect(runSubagentEndedHookMock).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "run-terminal-state-new",
      }),
      expect.objectContaining({
        runId: "run-terminal-state-new",
      }),
    );
    expect(emitSessionLifecycleEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:subagent:terminal-state",
        reason: "subagent-status",
      }),
    );
  });

  it("clears frozen completion fields when replacing after steer restart", () => {
    registerRun({
      runId: "run-frozen-old",
      childSessionKey: "agent:main:subagent:frozen",
      task: "frozen result reset",
    });

    const previous = listMainRuns()[0];
    expect(previous?.runId).toBe("run-frozen-old");
    if (previous) {
      previous.frozenResultText = "stale frozen completion";
      previous.frozenResultCapturedAt = Date.now();
      previous.cleanupCompletedAt = Date.now();
      previous.cleanupHandled = true;
    }

    const run = replaceRunAfterSteer({
      previousRunId: "run-frozen-old",
      nextRunId: "run-frozen-new",
      fallback: previous,
    });

    expect(run.frozenResultText).toBeUndefined();
    expect(run.frozenResultCapturedAt).toBeUndefined();
    expect(run.cleanupCompletedAt).toBeUndefined();
    expect(run.cleanupHandled).toBe(false);
  });

  it("preserves cumulative session timing across steer replacement runs", () => {
    registerRun({
      runId: "run-runtime-old",
      childSessionKey: "agent:main:subagent:runtime",
      task: "keep timing stable",
    });

    const previous = listMainRuns()[0];
    expect(previous?.runId).toBe("run-runtime-old");
    if (!previous) {
      throw new Error("missing previous run");
    }

    previous.startedAt = 1_000;
    previous.sessionStartedAt = 1_000;
    previous.endedAt = 121_000;
    previous.accumulatedRuntimeMs = 0;
    previous.outcome = { status: "ok" };

    const replaced = mod.replaceSubagentRunAfterSteer({
      previousRunId: "run-runtime-old",
      nextRunId: "run-runtime-new",
      fallback: previous,
    });
    expect(replaced).toBe(true);

    const next = listMainRuns().find((entry) => entry.runId === "run-runtime-new");
    expect(next).toBeDefined();
    expect(mod.getSubagentSessionStartedAt(next)).toBe(1_000);
    expect(next?.accumulatedRuntimeMs).toBe(120_000);

    if (!next?.startedAt) {
      throw new Error("missing next startedAt");
    }
    next.endedAt = next.startedAt + 30_000;
    expect(mod.getSubagentSessionRuntimeMs(next, next.endedAt)).toBe(150_000);
  });

  it("preserves frozen completion as fallback when replacing for wake continuation", () => {
    registerRun({
      runId: "run-wake-old",
      childSessionKey: "agent:main:subagent:wake",
      task: "wake result fallback",
    });

    const previous = listMainRuns()[0];
    expect(previous?.runId).toBe("run-wake-old");
    if (previous) {
      previous.outcome = { status: "ok" };
      previous.frozenResultText = "final summary before wake";
      previous.frozenResultCapturedAt = 1234;
    }

    const replaced = mod.replaceSubagentRunAfterSteer({
      previousRunId: "run-wake-old",
      nextRunId: "run-wake-new",
      fallback: previous,
      preserveFrozenResultFallback: true,
    });
    expect(replaced).toBe(true);

    const run = listMainRuns().find((entry) => entry.runId === "run-wake-new");
    expect(run).toMatchObject({
      frozenResultText: undefined,
      fallbackFrozenResultText: "final summary before wake",
      fallbackFrozenResultCapturedAt: 1234,
    });
  });

  describe("a finished report when a new turn replaces its run", () => {
    const CHILD = "agent:main:subagent:reporter";
    const REPORT = "the report";
    const run = (runId: string) => listMainRuns().find((entry) => entry.runId === runId);
    const fallbackOf = (runId: string) =>
      (
        announceSpy.mock.calls.find(([call]) => (call as { childRunId?: string }).childRunId === runId)?.[0] as
          | { fallbackReply?: string }
          | undefined
      )?.fallbackReply;

    /** Ends the run with `text`; `announce` is what its announce answers, or a promise it waits on. */
    const endWith = async (runId: string, text: string, announce: boolean | Promise<boolean>) => {
      const entry = run(runId);
      if (!entry) {
        throw new Error(`no run ${runId}`);
      }
      entry.frozenResultText = text;
      announceSpy.mockImplementationOnce(async () => await announce);
      emitLifecycleEnd(runId);
      await flushAnnounce();
      await flushAnnounce();
    };

    it.each([
      ["waits", false, "run-next", REPORT],
      ["was sent", true, "run-next", undefined],
      ["is being sent", new Promise<boolean>(() => {}), "run-next", undefined],
      ["was left out of an announce that wakes the helper", new Promise<boolean>(() => {}), "announce:x:wake", REPORT],
    ])("which %s", async (_state, announce, nextRunId, carried) => {
      await withPendingAgentWait(async () => {
        registerRun({ runId: "run-report", childSessionKey: CHILD, task: "report" });
        await endWith("run-report", REPORT, announce);

        expect(reactivate({ sessionKey: CHILD, runId: nextRunId })).toBe(true);
        await endWith(nextRunId, "NO_REPLY", true);

        expect(run(nextRunId)).toBeDefined();
        expect(fallbackOf(nextRunId)).toBe(carried);
      });
    });

    /** A run that ends on an account's cooldown: the registry keeps it as waiting and announces nothing. */
    const endOnCooldown = async (runId: string, lastWordsInChat: string) => {
      const entry = run(runId);
      if (!entry) {
        throw new Error(`no run ${runId}`);
      }
      entry.frozenResultText = lastWordsInChat;
      const endedAt = Date.now();
      lifecycleHandler?.({
        stream: "lifecycle",
        runId,
        data: { phase: "error", error: "cooling down", endedAt, cooldownResetAt: endedAt + 60_000 },
      });
      await flushAnnounce();
      expect(run(runId)?.outcome?.status).toBe("waiting");
    };

    it("is not sent again by way of a run that paused before it said anything", async () => {
      await withPendingAgentWait(async () => {
        registerRun({ runId: "run-report", childSessionKey: CHILD, task: "report" });
        await endWith("run-report", REPORT, true);
        reactivate({ sessionKey: CHILD, runId: "run-paused" });
        await endOnCooldown("run-paused", REPORT);
        reactivate({ sessionKey: CHILD, runId: "run-last" });
        await endWith("run-last", "NO_REPLY", true);

        expect(run("run-last")).toBeDefined();
        expect(fallbackOf("run-last")).toBeUndefined();
      });
    });

    it.each(["a paused run", "a run that asked for no announce"])("still arrives by way of %s", async (by) => {
      await withPendingAgentWait(async () => {
        registerRun({ runId: "run-report", childSessionKey: CHILD, task: "report" });
        await endWith("run-report", REPORT, false);
        reactivate({ sessionKey: CHILD, runId: "run-between" });
        if (by === "a paused run") {
          await endOnCooldown("run-between", "older words");
        } else {
          await endWith("run-between", "ANNOUNCE_SKIP", false);
        }
        reactivate({ sessionKey: CHILD, runId: "run-last" });
        await endWith("run-last", "NO_REPLY", true);

        expect(fallbackOf("run-last")).toBe(REPORT);
      });
    });

    it("is carried on by a second silent turn, and by a steer that restarts one", async () => {
      await withPendingAgentWait(async () => {
        registerRun({ runId: "run-report", childSessionKey: CHILD, task: "report" });
        await endWith("run-report", REPORT, false);
        reactivate({ sessionKey: CHILD, runId: "run-silent" });
        await endWith("run-silent", "NO_REPLY", false);
        reactivate({ sessionKey: CHILD, runId: "run-steered" });
        replaceRunAfterSteer({ previousRunId: "run-steered", nextRunId: "run-last" });
        await endWith("run-last", "NO_REPLY", true);

        expect(fallbackOf("run-last")).toBe(REPORT);
      });
    });
  });

  it("restores announce for a finished run when steer replacement dispatch fails", async () => {
    registerRun({
      runId: "run-failed-restart",
      childSessionKey: "agent:main:subagent:failed-restart",
      task: "initial task",
    });

    expect(mod.markSubagentRunForSteerRestart("run-failed-restart")).toBe(true);

    emitLifecycleEnd("run-failed-restart");

    await flushAnnounce();
    expect(announceSpy).not.toHaveBeenCalled();

    expect(mod.clearSubagentRunSteerRestart("run-failed-restart")).toBe(true);
    await flushAnnounce();

    expect(announceSpy).toHaveBeenCalledTimes(1);
    const announce = (announceSpy.mock.calls[0]?.[0] ?? {}) as { childRunId?: string };
    expect(announce.childRunId).toBe("run-failed-restart");
  });

  // Arc run 5 on mai: the operator's Stop in a worker's own chat ended its run
  // aborted, and the registry recorded a timeout, so the row read "timeout"
  // and the relay to its manager said "timed out".
  it.each([
    ["user_stop", "stopped", "killed"],
    ["stop_command", "stopped", "killed"],
    ["request_timeout", "timeout", "timeout"],
  ])("records a run aborted by %s as %s, its session as %s", async (abortReason, outcome, sessionStatus) => {
    await withPendingAgentWait(async () => {
      const runId = `run-aborted-${abortReason}`;
      registerRun({ runId, childSessionKey: `agent:main:subagent:${abortReason}`, task: "stop me" });
      emitLifecycleEnd(runId, { aborted: true, abortReason });
      await flushAnnounce();

      const run = listMainRuns().find((entry) => entry.runId === runId);
      expect(run?.outcome).toEqual({ status: outcome });
      expect(mod.resolveSubagentSessionStatus(run)).toBe(sessionStatus);
      const announce = announceSpy.mock.calls.find(
        (call) => (call[0] as { childRunId?: string }).childRunId === runId,
      )?.[0] as { outcome?: unknown } | undefined;
      expect(announce?.outcome).toEqual({ status: outcome });
    });
  });

  it("marks killed runs terminated and inactive", async () => {
    const childSessionKey = "agent:main:subagent:killed";

    registerRun({
      runId: "run-killed",
      childSessionKey,
      task: "kill me",
    });

    expect(mod.isSubagentSessionRunActive(childSessionKey)).toBe(true);
    const updated = mod.markSubagentRunTerminated({
      childSessionKey,
      reason: "manual kill",
    });
    expect(updated).toBe(1);
    expect(mod.isSubagentSessionRunActive(childSessionKey)).toBe(false);

    const run = listMainRuns()[0];
    expect(run?.outcome).toEqual({ status: "error", error: "manual kill" });
    expect(run?.cleanupHandled).toBe(true);
    expect(typeof run?.cleanupCompletedAt).toBe("number");
    expect(runSubagentEndedHookMock).toHaveBeenCalledWith(
      {
        targetSessionKey: childSessionKey,
        targetKind: "subagent",
        reason: "subagent-killed",
        sendFarewell: true,
        accountId: undefined,
        runId: "run-killed",
        endedAt: expect.any(Number),
        outcome: "killed",
        error: "manual kill",
      },
      {
        runId: "run-killed",
        childSessionKey,
        requesterSessionKey: MAIN_REQUESTER_SESSION_KEY,
      },
    );
  });

  it("recovers announce cleanup when a completion that finished before the kill arrives after its marker", async () => {
    await withPendingAgentWait(async () => {
      const childSessionKey = "agent:main:subagent:kill-race";
      registerRun({
        runId: "run-kill-race",
        childSessionKey,
        task: "race test",
      });

      expect(mod.markSubagentRunTerminated({ runId: "run-kill-race", reason: "manual kill" })).toBe(1);
      expect(listMainRuns()[0]?.suppressAnnounceReason).toBe("killed");
      expect(listMainRuns()[0]?.cleanupHandled).toBe(true);
      expect(typeof listMainRuns()[0]?.cleanupCompletedAt).toBe("number");

      // The run finished a minute before the kill landed; its end was only
      // processed after it.
      emitLifecycleEnd("run-kill-race", { endedAt: Date.now() - 60_000 });
      await flushAnnounce();
      await flushAnnounce();

      expect(announceSpy).toHaveBeenCalledTimes(1);
      const announce = (announceSpy.mock.calls[0]?.[0] ?? {}) as { childRunId?: string };
      expect(announce.childRunId).toBe("run-kill-race");

      const run = listMainRuns()[0];
      expect(run?.endedReason).toBe("subagent-complete");
      expect(run?.outcome?.status).not.toBe("error");
      expect(describeRunStatus(run)).toBe("done");
      expect(run?.suppressAnnounceReason).toBeUndefined();
      expect(run?.cleanupHandled).toBe(true);
      expect(typeof run?.cleanupCompletedAt).toBe("number");
      expect(runSubagentEndedHookMock).toHaveBeenCalledTimes(1);
    });
  });

  // A stopped run's own end says `aborted: true`, which reads as "timed out".
  // Taken as a late completion, it lifted the kill's suppression and handed a
  // killed child's "timed out" to the manager that had just stopped it, which
  // then started a turn (arc lane E review, 2026-11-10).
  it("keeps a killed run's record and announces nothing when the stop's own aborted end arrives", async () => {
    const childSessionKey = "agent:main:subagent:stopped-by-manager";
    registerRun({
      runId: "run-stopped",
      childSessionKey,
      task: "stopped from above",
    });

    expect(mod.markSubagentRunTerminated({ runId: "run-stopped", reason: "killed" })).toBe(1);
    emitLifecycleEnd("run-stopped", { aborted: true });
    await flushAnnounce();
    await flushAnnounce();

    expect(announceSpy).not.toHaveBeenCalled();
    const run = listMainRuns()[0];
    expect(run?.endedReason).toBe("subagent-killed");
    expect(run?.outcome).toEqual({ status: "error", error: "killed" });
    expect(run?.suppressAnnounceReason).toBe("killed");
  });

  // A halt can make the run it cuts raise. Its lifecycle error landed after the
  // kill, past the retry grace window, and overwrote the kill's `endedReason`:
  // the run lists and the sessions list then read "failed" for a stopped run.
  it("keeps a killed run stopped when its own lifecycle error arrives late, and reads a real failure as failed", async () => {
    await withPendingAgentWait(async () => {
      vi.useFakeTimers();
      try {
        registerRun({ runId: "run-cut", childSessionKey: "agent:main:subagent:cut", task: "cut work" });
        registerRun({ runId: "run-real", childSessionKey: "agent:main:subagent:real", task: "real work" });

        expect(mod.markSubagentRunTerminated({ runId: "run-cut", reason: "killed" })).toBe(1);
        const error = (runId: string) =>
          lifecycleHandler?.({
            stream: "lifecycle",
            runId,
            data: { phase: "error", error: "aborted", endedAt: 1_000 },
          });
        error("run-cut");
        error("run-real");
        await vi.advanceTimersByTimeAsync(20_000);

        const runNamed = (runId: string) => {
          const run = listMainRuns().find((entry) => entry.runId === runId);
          if (!run) {
            throw new Error(`no run ${runId}`);
          }
          return run;
        };
        const cut = runNamed("run-cut");
        expect(cut.endedReason).toBe("subagent-killed");
        expect(cut.outcome).toEqual({ status: "error", error: "killed" });
        expect(describeRunStatus(cut)).toBe("stopped");
        expect(mod.resolveSubagentSessionStatus(cut)).toBe("killed");
        expect(
          announceSpy.mock.calls.some((call) => (call[0] as { childRunId?: string }).childRunId === "run-cut"),
        ).toBe(false);

        const real = runNamed("run-real");
        expect(real.endedReason).toBe("subagent-error");
        expect(describeRunStatus(real)).toBe("failed");
        expect(mod.resolveSubagentSessionStatus(real)).toBe("failed");
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // Check 5 of roll 112: a cancelled `sleep` returned a clean result, the worker
  // ended clean, and that end overwrote the kill's `endedReason`: the lists read
  // "done" for a run its manager had stopped. The kill wins over a completion of
  // the run it cut; a run that was done before the kill is done.
  it("reads a killed run as stopped when its clean end arrives after the kill, and a run that ended first as done", async () => {
    await withPendingAgentWait(async () => {
      registerRun({ runId: "run-cut-clean", childSessionKey: "agent:main:subagent:cut-clean", task: "cut" });
      registerRun({ runId: "run-early", childSessionKey: "agent:main:subagent:early", task: "early" });
      registerRun({ runId: "run-plain", childSessionKey: "agent:main:subagent:plain", task: "plain" });

      emitLifecycleEnd("run-early");
      await flushAnnounce();
      // The kill finds the run already over and marks nothing.
      expect(mod.markSubagentRunTerminated({ runId: "run-early", reason: "killed" })).toBe(0);

      expect(mod.markSubagentRunTerminated({ runId: "run-cut-clean", reason: "killed" })).toBe(1);
      emitLifecycleEnd("run-cut-clean", { endedAt: Date.now() + 5_000 });
      emitLifecycleEnd("run-plain");
      await flushAnnounce();
      await flushAnnounce();

      const runNamed = (runId: string) => {
        const run = listMainRuns().find((entry) => entry.runId === runId);
        if (!run) {
          throw new Error(`no run ${runId}`);
        }
        return run;
      };
      const cut = runNamed("run-cut-clean");
      expect(cut.endedReason).toBe("subagent-killed");
      expect(cut.outcome).toEqual({ status: "error", error: "killed" });
      expect(describeRunStatus(cut)).toBe("stopped");
      expect(mod.resolveSubagentSessionStatus(cut)).toBe("killed");
      expect(
        announceSpy.mock.calls.some((call) => (call[0] as { childRunId?: string }).childRunId === "run-cut-clean"),
      ).toBe(false);

      for (const id of ["run-early", "run-plain"]) {
        expect(describeRunStatus(runNamed(id))).toBe("done");
        expect(mod.resolveSubagentSessionStatus(runNamed(id))).toBe("done");
      }
    });
  });

  // agent.wait reports the cut run "ok" when its cancelled command returned a
  // clean result. Written onto the entry before the completion was judged, its
  // time replaced the kill's and the kill's own record was lost.
  it("keeps a killed run stopped when agent.wait reports it ended ok after the kill", async () => {
    let settleWait: ((result: unknown) => void) | undefined;
    await withPendingAgentWait(
      async () => {
        registerRun({ runId: "run-wait-ok", childSessionKey: "agent:main:subagent:wait-ok", task: "wait" });
        await flushAnnounce();
        expect(mod.markSubagentRunTerminated({ runId: "run-wait-ok", reason: "killed" })).toBe(1);
        const killedAt = listMainRuns()[0]?.endedAt;

        settleWait?.({ status: "ok", endedAt: Date.now() + 5_000 });
        await flushAnnounce();
        await flushAnnounce();

        const run = listMainRuns()[0];
        expect(run?.endedReason).toBe("subagent-killed");
        expect(run?.outcome).toEqual({ status: "error", error: "killed" });
        expect(run?.endedAt).toBe(killedAt);
        expect(describeRunStatus(run)).toBe("stopped");
        expect(announceSpy).not.toHaveBeenCalled();
      },
      (settle) => {
        settleWait = settle;
      },
    );
  });

  it("retries deferred parent cleanup after a descendant announces", async () => {
    let parentAttempts = 0;
    announceSpy.mockImplementation(async (params: unknown) => {
      const typed = params as { childRunId?: string };
      if (typed.childRunId === "run-parent") {
        parentAttempts += 1;
        return parentAttempts >= 2;
      }
      return true;
    });

    registerRun({
      runId: "run-parent",
      childSessionKey: "agent:main:subagent:parent",
      task: "parent task",
    });
    registerRun({
      runId: "run-child",
      childSessionKey: "agent:main:subagent:parent:subagent:child",
      requesterSessionKey: "agent:main:subagent:parent",
      requesterDisplayKey: "parent",
      task: "child task",
    });

    emitLifecycleEnd("run-parent");
    await flushAnnounce();

    emitLifecycleEnd("run-child");
    await flushAnnounce();

    const childRunIds = announceSpy.mock.calls.map((call) => ((call[0] ?? {}) as { childRunId?: string }).childRunId);
    expect(childRunIds.filter((id) => id === "run-parent")).toHaveLength(2);
    expect(childRunIds.filter((id) => id === "run-child")).toHaveLength(1);
  });

  it("retries completion-mode announce delivery with backoff and then gives up after retry limit", async () => {
    await withPendingAgentWait(async () => {
      vi.useFakeTimers();
      try {
        announceSpy.mockResolvedValue(false);

        registerCompletionModeRun("run-completion-retry", "agent:main:subagent:completion", "completion retry");

        emitLifecycleEnd("run-completion-retry");

        await vi.advanceTimersByTimeAsync(0);
        expect(announceSpy).toHaveBeenCalledTimes(1);
        expect(listMainRuns()[0]?.announceRetryCount).toBe(1);

        await vi.advanceTimersByTimeAsync(999);
        expect(announceSpy).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(announceSpy).toHaveBeenCalledTimes(2);
        expect(listMainRuns()[0]?.announceRetryCount).toBe(2);

        await vi.advanceTimersByTimeAsync(1_999);
        expect(announceSpy).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(1);
        expect(announceSpy).toHaveBeenCalledTimes(3);
        expect(listMainRuns()[0]?.announceRetryCount).toBe(3);

        await vi.advanceTimersByTimeAsync(4_001);
        expect(announceSpy).toHaveBeenCalledTimes(3);
        expect(listMainRuns()[0]?.cleanupCompletedAt).toBeTypeOf("number");
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("keeps completion cleanup pending while descendants are still active", async () => {
    announceSpy.mockResolvedValue(false);

    registerCompletionModeRun("run-parent-expiry", "agent:main:subagent:parent-expiry", "parent completion expiry");
    registerRun({
      runId: "run-child-active",
      childSessionKey: "agent:main:subagent:parent-expiry:subagent:child-active",
      requesterSessionKey: "agent:main:subagent:parent-expiry",
      requesterDisplayKey: "parent-expiry",
      task: "child still running",
    });

    emitLifecycleEnd("run-parent-expiry", {
      startedAt: Date.now() - 7 * 60_000,
      endedAt: Date.now() - 6 * 60_000,
    });

    await flushAnnounce();

    const parentHookCall = runSubagentEndedHookMock.mock.calls.find((call) => {
      const event = call[0] as { runId?: string; reason?: string };
      return event.runId === "run-parent-expiry" && event.reason === "subagent-complete";
    });
    expect(parentHookCall).toBeUndefined();
    const parent = mod
      .listSubagentRunsForRequester(MAIN_REQUESTER_SESSION_KEY)
      .find((entry) => entry.runId === "run-parent-expiry");
    expect(parent?.cleanupCompletedAt).toBeUndefined();
    expect(parent?.cleanupHandled).toBe(false);
  });
});
