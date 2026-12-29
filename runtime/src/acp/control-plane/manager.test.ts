import { setTimeout as scheduleNativeTimeout } from "node:timers";
import { setTimeout as sleep } from "node:timers/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { AcpSessionRuntimeOptions, SessionAcpMeta } from "../../config/sessions/types.js";
import { TimeoutError } from "../../infra/timeout.js";
import type { AcpRuntime, AcpRuntimeCapabilities } from "../runtime/types.js";

const hoisted = vi.hoisted(() => {
  const listAcpSessionEntriesMock = vi.fn();
  const readAcpSessionEntryMock = vi.fn();
  const upsertAcpSessionMetaMock = vi.fn();
  const requireAcpRuntimeBackendMock = vi.fn();
  const checkHarnessSessionPoolAllowedMock = vi.fn();
  return {
    listAcpSessionEntriesMock,
    readAcpSessionEntryMock,
    upsertAcpSessionMetaMock,
    requireAcpRuntimeBackendMock,
    checkHarnessSessionPoolAllowedMock,
  };
});

vi.mock("../runtime/session-meta.js", () => ({
  listAcpSessionEntries: (params: unknown) => hoisted.listAcpSessionEntriesMock(params),
  readAcpSessionEntry: (params: unknown) => {
    const res: unknown = hoisted.readAcpSessionEntryMock(params);
    if (res && typeof res === "object" && !("entry" in res) && "acp" in res) {
      return {
        ...(res as Record<string, unknown>),
        entry: { acp: (res as { acp?: SessionAcpMeta }).acp },
      };
    }
    return res;
  },
  upsertAcpSessionMeta: (params: unknown) => hoisted.upsertAcpSessionMetaMock(params),
}));

// Every harness session runs only through Arc's endpoint, or does not start (`harness-endpoint.ts`): here the endpoint's
// reads answer that the session routes, so these tests keep to what they are about.
vi.mock("./harness-endpoint.runtime.js", () => ({
  harnessPoolRoutingAccount: async () => "routes",
  harnessSessionWasRouted: async () => true,
  readHarnessEndpointModels: async () => ({ main: "claude-opus-5-5", served: [] }),
  ensureHarnessSessionKey: async () => ({ keyId: "ak_test" }),
  endTakenHarnessSessionKey: async () => {},
  checkHarnessSessionPoolAllowed: (params: unknown) => hoisted.checkHarnessSessionPoolAllowedMock(params),
}));

vi.mock("../runtime/registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../runtime/registry.js")>();
  return {
    ...actual,
    requireAcpRuntimeBackend: (backendId?: string) => hoisted.requireAcpRuntimeBackendMock(backendId),
  };
});

let AcpSessionManager: typeof import("./manager.js").AcpSessionManager;
let AcpRuntimeError: typeof import("../runtime/errors.js").AcpRuntimeError;

const baseCfg = {
  acp: {
    enabled: true,
    backend: "acpx",
    dispatch: { enabled: true },
  },
} as const;

function createRuntime(): {
  runtime: AcpRuntime;
  ensureSession: ReturnType<typeof vi.fn>;
  runTurn: ReturnType<typeof vi.fn>;
  cancel: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  getCapabilities: ReturnType<typeof vi.fn>;
  getStatus: ReturnType<typeof vi.fn>;
  setMode: ReturnType<typeof vi.fn>;
  setConfigOption: ReturnType<typeof vi.fn>;
} {
  const ensureSession = vi.fn(async (input: { sessionKey: string; agent: string; mode: "persistent" | "oneshot" }) => ({
    sessionKey: input.sessionKey,
    backend: "acpx",
    runtimeSessionName: `${input.sessionKey}:${input.mode}:runtime`,
  }));
  const runTurn = vi.fn(async function* () {
    yield { type: "done" as const };
  });
  const cancel = vi.fn(async () => {});
  const close = vi.fn(async () => {});
  const getCapabilities = vi.fn(
    async (): Promise<AcpRuntimeCapabilities> => ({
      controls: ["session/set_mode", "session/set_config_option", "session/status"],
    }),
  );
  const getStatus = vi.fn(async () => ({
    summary: "status=alive",
    details: { status: "alive" },
  }));
  const setMode = vi.fn(async () => {});
  const setConfigOption = vi.fn(async () => {});
  return {
    runtime: {
      ensureSession,
      runTurn,
      getCapabilities,
      getStatus,
      setMode,
      setConfigOption,
      cancel,
      close,
      routesThroughEndpoint: () => true,
    },
    ensureSession,
    runTurn,
    cancel,
    close,
    getCapabilities,
    getStatus,
    setMode,
    setConfigOption,
  };
}

function readySessionMeta(overrides: Partial<SessionAcpMeta> = {}): SessionAcpMeta {
  return {
    backend: "acpx",
    agent: "codex",
    runtimeSessionName: "runtime-1",
    mode: "persistent" as const,
    state: "idle" as const,
    lastActivityAt: Date.now(),
    ...overrides,
  };
}

function extractStatesFromUpserts(): SessionAcpMeta["state"][] {
  const states: SessionAcpMeta["state"][] = [];
  for (const [firstArg] of hoisted.upsertAcpSessionMetaMock.mock.calls) {
    const payload = firstArg as {
      mutate: (
        current: SessionAcpMeta | undefined,
        entry: { acp?: SessionAcpMeta } | undefined,
      ) => SessionAcpMeta | null | undefined;
    };
    const current = readySessionMeta();
    const next = payload.mutate(current, { acp: current });
    if (next?.state) {
      states.push(next.state);
    }
  }
  return states;
}

function extractRuntimeOptionsFromUpserts(): Array<AcpSessionRuntimeOptions | undefined> {
  const options: Array<AcpSessionRuntimeOptions | undefined> = [];
  for (const [firstArg] of hoisted.upsertAcpSessionMetaMock.mock.calls) {
    const payload = firstArg as {
      mutate: (
        current: SessionAcpMeta | undefined,
        entry: { acp?: SessionAcpMeta } | undefined,
      ) => SessionAcpMeta | null | undefined;
    };
    const current = readySessionMeta();
    const next = payload.mutate(current, { acp: current });
    if (next) {
      options.push(next.runtimeOptions);
    }
  }
  return options;
}

describe("AcpSessionManager", () => {
  beforeEach(async () => {
    vi.resetModules();
    ({ AcpSessionManager } = await import("./manager.js"));
    ({ AcpRuntimeError } = await import("../runtime/errors.js"));
    vi.useRealTimers();
    hoisted.listAcpSessionEntriesMock.mockReset().mockResolvedValue([]);
    hoisted.readAcpSessionEntryMock.mockReset();
    hoisted.upsertAcpSessionMetaMock.mockReset().mockResolvedValue(null);
    hoisted.requireAcpRuntimeBackendMock.mockReset();
    hoisted.checkHarnessSessionPoolAllowedMock.mockReset().mockResolvedValue({ ok: true });
  });

  it("marks ACP-shaped sessions without metadata as stale", () => {
    hoisted.readAcpSessionEntryMock.mockReturnValue(null);
    const manager = new AcpSessionManager();

    const resolved = manager.resolveSession({
      cfg: baseCfg,
      sessionKey: "agent:codex:acp:session-1",
    });

    expect(resolved.kind).toBe("stale");
    if (resolved.kind !== "stale") {
      return;
    }
    expect(resolved.error.code).toBe("ACP_SESSION_INIT_FAILED");
    expect(resolved.error.message).toContain("ACP metadata is missing");
  });

  it("canonicalizes the main alias before ACP rehydrate after restart", async () => {
    const runtimeState = createRuntime();
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: runtimeState.runtime,
    });
    hoisted.readAcpSessionEntryMock.mockImplementation((paramsUnknown: unknown) => {
      const sessionKey = (paramsUnknown as { sessionKey?: string }).sessionKey;
      if (sessionKey !== "agent:main:main") {
        return null;
      }
      return {
        sessionKey,
        storeSessionKey: sessionKey,
        acp: {
          ...readySessionMeta(),
          agent: "main",
          runtimeSessionName: sessionKey,
        },
      };
    });

    const manager = new AcpSessionManager();
    const cfg = {
      ...baseCfg,
      session: { mainKey: "main" },
      agents: { list: [{ id: "main", default: true }] },
    } as PlayerOneConfig;

    await manager.runTurn({
      cfg,
      sessionKey: "main",
      text: "after restart",
      mode: "prompt",
      requestId: "r-main",
    });

    expect(hoisted.readAcpSessionEntryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        cfg,
        sessionKey: "agent:main:main",
      }),
    );
    expect(runtimeState.ensureSession).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: "main",
        sessionKey: "agent:main:main",
      }),
    );
  });

  it("serializes concurrent turns for the same ACP session", async () => {
    const runtimeState = createRuntime();
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: runtimeState.runtime,
    });
    hoisted.readAcpSessionEntryMock.mockReturnValue({
      sessionKey: "agent:codex:acp:session-1",
      storeSessionKey: "agent:codex:acp:session-1",
      acp: readySessionMeta(),
    });

    let inFlight = 0;
    let maxInFlight = 0;
    runtimeState.runTurn.mockImplementation(async function* (_input: { requestId: string }) {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await sleep(10);
        yield { type: "done" };
      } finally {
        inFlight -= 1;
      }
    });

    const manager = new AcpSessionManager();
    const first = manager.runTurn({
      cfg: baseCfg,
      sessionKey: "agent:codex:acp:session-1",
      text: "first",
      mode: "prompt",
      requestId: "r1",
    });
    const second = manager.runTurn({
      cfg: baseCfg,
      sessionKey: "agent:codex:acp:session-1",
      text: "second",
      mode: "prompt",
      requestId: "r2",
    });
    await Promise.all([first, second]);

    expect(maxInFlight).toBe(1);
    expect(runtimeState.runTurn).toHaveBeenCalledTimes(2);
  });

  it("rejects a queued turn promptly when its caller aborts before the actor is free", async () => {
    const runtimeState = createRuntime();
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: runtimeState.runtime,
    });
    hoisted.readAcpSessionEntryMock.mockReturnValue({
      sessionKey: "agent:codex:acp:session-1",
      storeSessionKey: "agent:codex:acp:session-1",
      acp: readySessionMeta(),
    });

    let firstTurnStarted = false;
    let releaseFirstTurn: (() => void) | undefined;
    runtimeState.runTurn.mockImplementation(async function* (input: { requestId: string }) {
      if (input.requestId === "r1") {
        firstTurnStarted = true;
        await new Promise<void>((resolve) => {
          releaseFirstTurn = resolve;
        });
      }
      yield { type: "done" as const };
    });

    const manager = new AcpSessionManager();
    const first = manager.runTurn({
      cfg: baseCfg,
      sessionKey: "agent:codex:acp:session-1",
      text: "first",
      mode: "prompt",
      requestId: "r1",
    });
    await vi.waitFor(() => {
      expect(firstTurnStarted).toBe(true);
    });

    const abortController = new AbortController();
    const second = manager.runTurn({
      cfg: baseCfg,
      sessionKey: "agent:codex:acp:session-1",
      text: "second",
      mode: "prompt",
      requestId: "r2",
      signal: abortController.signal,
    });
    abortController.abort();

    const secondOutcome = await Promise.race([
      second.then(
        () => ({ status: "resolved" as const }),
        (error) => ({ status: "rejected" as const, error }),
      ),
      new Promise<{ status: "pending" }>((resolve) => {
        scheduleNativeTimeout(() => resolve({ status: "pending" }), 100);
      }),
    ]);

    releaseFirstTurn?.();
    await first;
    await vi.waitFor(() => {
      expect(manager.getObservabilitySnapshot(baseCfg).turns.queueDepth).toBe(0);
    });

    expect(secondOutcome.status).toBe("rejected");
    if (secondOutcome.status !== "rejected") {
      return;
    }
    expect(secondOutcome.error).toBeInstanceOf(AcpRuntimeError);
    expect(secondOutcome.error).toMatchObject({
      code: "ACP_TURN_FAILED",
      message: "ACP operation aborted.",
    });
    expect(runtimeState.runTurn).toHaveBeenCalledTimes(1);
  });

  it("times out a hung persistent turn without closing the session and lets queued work continue", async () => {
    vi.useFakeTimers();
    try {
      const runtimeState = createRuntime();
      hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
        id: "acpx",
        runtime: runtimeState.runtime,
      });
      hoisted.readAcpSessionEntryMock.mockReturnValue({
        sessionKey: "agent:codex:acp:session-1",
        storeSessionKey: "agent:codex:acp:session-1",
        acp: readySessionMeta(),
      });

      let firstTurnStarted = false;
      runtimeState.runTurn.mockImplementation(async function* (input: { requestId: string }) {
        if (input.requestId === "r1") {
          firstTurnStarted = true;
          await new Promise(() => {});
        }
        yield { type: "done" as const };
      });

      const manager = new AcpSessionManager();
      const cfg = {
        ...baseCfg,
        agents: {
          defaults: {
            timeoutSeconds: 1,
          },
        },
      } as PlayerOneConfig;

      const first = manager.runTurn({
        cfg,
        sessionKey: "agent:codex:acp:session-1",
        text: "first",
        mode: "prompt",
        requestId: "r1",
      });
      void first.catch(() => undefined);
      await vi.waitFor(() => {
        expect(firstTurnStarted).toBe(true);
      });

      const second = manager.runTurn({
        cfg,
        sessionKey: "agent:codex:acp:session-1",
        text: "second",
        mode: "prompt",
        requestId: "r2",
      });

      await vi.advanceTimersByTimeAsync(3_500);

      await expect(first).rejects.toMatchObject({
        code: "ACP_TURN_FAILED",
        message: "ACP turn timed out after 1s.",
      });
      await expect(second).resolves.toBeUndefined();

      expect(runtimeState.ensureSession).toHaveBeenCalledTimes(1);
      expect(runtimeState.runTurn).toHaveBeenCalledTimes(2);
      // The second prompt aborts the hung turn on arrival (cancel and send); a
      // runtime that ignores the abort is still ended by the turn's timeout.
      expect(runtimeState.cancel).toHaveBeenCalledWith(
        expect.objectContaining({
          reason: "turn-timeout",
        }),
      );
      expect(runtimeState.close).not.toHaveBeenCalled();
      expect(manager.getObservabilitySnapshot(cfg)).toMatchObject({
        runtimeCache: {
          activeSessions: 1,
        },
        turns: {
          active: 0,
          queueDepth: 0,
          completed: 1,
          failed: 1,
        },
      });

      const states = extractStatesFromUpserts();
      expect(states).toContain("error");
      expect(states.at(-1)).toBe("idle");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps timed-out runtime handles counted until timeout cleanup finishes", async () => {
    vi.useFakeTimers();
    try {
      const runtimeState = createRuntime();
      runtimeState.cancel.mockImplementation(() => new Promise(() => {}));
      hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
        id: "acpx",
        runtime: runtimeState.runtime,
      });
      hoisted.readAcpSessionEntryMock.mockImplementation((paramsUnknown: unknown) => {
        const sessionKey = (paramsUnknown as { sessionKey?: string }).sessionKey ?? "";
        return {
          sessionKey,
          storeSessionKey: sessionKey,
          acp: {
            ...readySessionMeta(),
            runtimeSessionName: `runtime:${sessionKey}`,
          },
        };
      });

      let firstTurnStarted = false;
      runtimeState.runTurn.mockImplementation(async function* (input: { requestId: string }) {
        if (input.requestId === "r1") {
          firstTurnStarted = true;
          await new Promise(() => {});
        }
        yield { type: "done" as const };
      });

      const manager = new AcpSessionManager();
      const cfg = {
        ...baseCfg,
        acp: {
          ...baseCfg.acp,
          maxConcurrentSessions: 1,
        },
        agents: {
          defaults: {
            timeoutSeconds: 1,
          },
        },
      } as PlayerOneConfig;

      const first = manager.runTurn({
        cfg,
        sessionKey: "agent:codex:acp:session-a",
        text: "first",
        mode: "prompt",
        requestId: "r1",
      });
      void first.catch(() => undefined);
      await vi.waitFor(() => {
        expect(firstTurnStarted).toBe(true);
      });

      await vi.advanceTimersByTimeAsync(4_500);

      await expect(first).rejects.toMatchObject({
        code: "ACP_TURN_FAILED",
        message: "ACP turn timed out after 1s.",
      });
      expect(manager.getObservabilitySnapshot(cfg).runtimeCache.activeSessions).toBe(1);

      await expect(
        manager.runTurn({
          cfg,
          sessionKey: "agent:codex:acp:session-b",
          text: "second",
          mode: "prompt",
          requestId: "r2",
        }),
      ).rejects.toMatchObject({
        code: "ACP_SESSION_INIT_FAILED",
        message: expect.stringContaining("max concurrent sessions"),
      });
      expect(runtimeState.ensureSession).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  describe("timed-out oneshot cleanup grace", () => {
    async function timeOutOneshotTurn(close: () => Promise<void>) {
      const runtimeState = createRuntime();
      runtimeState.close.mockImplementation(close);
      hoisted.requireAcpRuntimeBackendMock.mockReturnValue({ id: "acpx", runtime: runtimeState.runtime });
      hoisted.readAcpSessionEntryMock.mockReturnValue({
        sessionKey: "agent:codex:acp:oneshot-1",
        storeSessionKey: "agent:codex:acp:oneshot-1",
        acp: readySessionMeta({ mode: "oneshot" }),
      });
      let turnStarted = false;
      runtimeState.runTurn.mockImplementation(async function* () {
        turnStarted = true;
        await new Promise(() => {});
        yield { type: "done" as const };
      });
      const manager = new AcpSessionManager();
      const cfg = { ...baseCfg, agents: { defaults: { timeoutSeconds: 1 } } } as PlayerOneConfig;
      const turn = manager.runTurn({
        cfg,
        sessionKey: "agent:codex:acp:oneshot-1",
        text: "work",
        mode: "prompt",
        requestId: "r1",
      });
      void turn.catch(() => undefined);
      await vi.waitFor(() => {
        expect(turnStarted).toBe(true);
      });
      // The turn's deadline (1 s plus 1 s) and the 2 s cleanup grace.
      await vi.advanceTimersByTimeAsync(4_500);
      await expect(turn).rejects.toMatchObject({ code: "ACP_TURN_FAILED", message: "ACP turn timed out after 1s." });
      expect(runtimeState.close).toHaveBeenCalledWith(expect.objectContaining({ reason: "turn-timeout" }));
      return { activeSessions: () => manager.getObservabilitySnapshot(cfg).runtimeCache.activeSessions };
    }

    it("stops waiting for a hung close at the grace, and releases the handle once the close settles", async () => {
      vi.useFakeTimers();
      try {
        let finishClose!: () => void;
        const { activeSessions } = await timeOutOneshotTurn(
          () =>
            new Promise<void>((resolve) => {
              finishClose = resolve;
            }),
        );
        expect(activeSessions()).toBe(1);

        finishClose();
        await vi.advanceTimersByTimeAsync(0);
        expect(activeSessions()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("counts a close that fails inside the grace as finished, even with a TimeoutError of its own", async () => {
      vi.useFakeTimers();
      try {
        const { activeSessions } = await timeOutOneshotTurn(async () => {
          throw new TimeoutError("acpx close", 50);
        });
        expect(activeSessions()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("runs turns for different ACP sessions in parallel", async () => {
    const runtimeState = createRuntime();
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: runtimeState.runtime,
    });
    hoisted.readAcpSessionEntryMock.mockImplementation((paramsUnknown: unknown) => {
      const sessionKey = (paramsUnknown as { sessionKey?: string }).sessionKey ?? "";
      return {
        sessionKey,
        storeSessionKey: sessionKey,
        acp: {
          ...readySessionMeta(),
          runtimeSessionName: `runtime:${sessionKey}`,
        },
      };
    });

    let inFlight = 0;
    let maxInFlight = 0;
    runtimeState.runTurn.mockImplementation(async function* () {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await sleep(15);
        yield { type: "done" as const };
      } finally {
        inFlight -= 1;
      }
    });

    // Both sessions route through Arc's endpoint, told so by the deps themselves rather than the module's mock.
    const { DEFAULT_DEPS } = await import("./manager.types.js");
    const manager = new AcpSessionManager({
      ...DEFAULT_DEPS,
      harnessEndpoint: {
        routingAccount: async () => "routes",
        wasRouted: async () => true,
        servedModels: async () => ({ main: "gpt-6", served: [] }),
        ensureKey: async () => true,
        endKey: async () => {},
      },
    });
    await Promise.all([
      manager.runTurn({
        cfg: baseCfg,
        sessionKey: "agent:codex:acp:session-a",
        text: "first",
        mode: "prompt",
        requestId: "r1",
      }),
      manager.runTurn({
        cfg: baseCfg,
        sessionKey: "agent:codex:acp:session-b",
        text: "second",
        mode: "prompt",
        requestId: "r2",
      }),
    ]);

    expect(maxInFlight).toBe(2);
  });

  it("serializes racing turns on the same ACP session (human turn vs relayed turn)", async () => {
    // Direct webchat typing can race a parent-relayed teammate turn into the
    // same child session. The per-session actor queue must run them one after
    // the other -- never interleaved inside the runtime.
    const runtimeState = createRuntime();
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: runtimeState.runtime,
    });
    hoisted.readAcpSessionEntryMock.mockReturnValue({
      sessionKey: "agent:claude:acp:session-1",
      storeSessionKey: "agent:claude:acp:session-1",
      acp: readySessionMeta({ agent: "claude" }),
    });

    let inFlight = 0;
    let maxInFlight = 0;
    const turnOrder: string[] = [];
    runtimeState.runTurn.mockImplementation(async function* (input: unknown) {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      turnOrder.push((input as { text?: string }).text ?? "");
      try {
        await sleep(15);
        yield { type: "done" as const };
      } finally {
        inFlight -= 1;
      }
    });

    const manager = new AcpSessionManager();
    await Promise.all([
      manager.runTurn({
        cfg: baseCfg,
        sessionKey: "agent:claude:acp:session-1",
        text: "human turn",
        mode: "prompt",
        requestId: "human-run",
      }),
      manager.runTurn({
        cfg: baseCfg,
        sessionKey: "agent:claude:acp:session-1",
        text: "relayed turn",
        mode: "prompt",
        requestId: "relay-run",
      }),
    ]);

    expect(maxInFlight).toBe(1);
    expect(turnOrder).toHaveLength(2);
    expect(runtimeState.runTurn).toHaveBeenCalledTimes(2);
  });

  it("reuses runtime session handles for repeat turns in the same manager process", async () => {
    const runtimeState = createRuntime();
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: runtimeState.runtime,
    });
    hoisted.readAcpSessionEntryMock.mockReturnValue({
      sessionKey: "agent:codex:acp:session-1",
      storeSessionKey: "agent:codex:acp:session-1",
      acp: readySessionMeta(),
    });

    const manager = new AcpSessionManager();
    await manager.runTurn({
      cfg: baseCfg,
      sessionKey: "agent:codex:acp:session-1",
      text: "first",
      mode: "prompt",
      requestId: "r1",
    });
    await manager.runTurn({
      cfg: baseCfg,
      sessionKey: "agent:codex:acp:session-1",
      text: "second",
      mode: "prompt",
      requestId: "r2",
    });

    expect(runtimeState.ensureSession).toHaveBeenCalledTimes(1);
    expect(runtimeState.runTurn).toHaveBeenCalledTimes(2);
  });

  it("reuses cached runtime handles when the backend reports a dead queue owner", async () => {
    // "dead" only means the detached queue owner is gone (the steady state
    // under runtime isolation); prompt revives the recorded session, so the
    // cached handle stays usable and no re-ensure/replace cycle runs.
    const runtimeState = createRuntime();
    runtimeState.getStatus
      // The first turn's advertised-model read, before the model is sent.
      .mockResolvedValueOnce({
        summary: "status=alive",
        details: { status: "alive" },
      })
      .mockResolvedValueOnce({
        summary: "status=alive",
        details: { status: "alive" },
      })
      .mockResolvedValueOnce({
        summary: "status=dead",
        details: { status: "dead" },
      })
      .mockResolvedValueOnce({
        summary: "status=alive",
        details: { status: "alive" },
      });
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: runtimeState.runtime,
    });
    hoisted.readAcpSessionEntryMock.mockReturnValue({
      sessionKey: "agent:codex:acp:session-1",
      storeSessionKey: "agent:codex:acp:session-1",
      acp: readySessionMeta(),
    });

    const manager = new AcpSessionManager();
    await manager.runTurn({
      cfg: baseCfg,
      sessionKey: "agent:codex:acp:session-1",
      text: "first",
      mode: "prompt",
      requestId: "r1",
    });
    await manager.runTurn({
      cfg: baseCfg,
      sessionKey: "agent:codex:acp:session-1",
      text: "second",
      mode: "prompt",
      requestId: "r2",
    });

    expect(runtimeState.ensureSession).toHaveBeenCalledTimes(1);
    expect(runtimeState.getStatus).toHaveBeenCalledTimes(4);
    expect(runtimeState.runTurn).toHaveBeenCalledTimes(2);
  });

  it("evicts cached runtime handles when the backend reports the session record missing", async () => {
    const runtimeState = createRuntime();
    runtimeState.getStatus
      // The first turn's advertised-model read, before the model is sent.
      .mockResolvedValueOnce({
        summary: "status=alive",
        details: { status: "alive" },
      })
      .mockResolvedValueOnce({
        summary: "status=alive",
        details: { status: "alive" },
      })
      .mockResolvedValueOnce({
        summary: "status=no-session",
        details: { status: "no-session" },
      })
      .mockResolvedValueOnce({
        summary: "status=alive",
        details: { status: "alive" },
      });
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: runtimeState.runtime,
    });
    hoisted.readAcpSessionEntryMock.mockReturnValue({
      sessionKey: "agent:codex:acp:session-1",
      storeSessionKey: "agent:codex:acp:session-1",
      acp: readySessionMeta(),
    });

    const manager = new AcpSessionManager();
    await manager.runTurn({
      cfg: baseCfg,
      sessionKey: "agent:codex:acp:session-1",
      text: "first",
      mode: "prompt",
      requestId: "r1",
    });
    await manager.runTurn({
      cfg: baseCfg,
      sessionKey: "agent:codex:acp:session-1",
      text: "second",
      mode: "prompt",
      requestId: "r2",
    });

    expect(runtimeState.ensureSession).toHaveBeenCalledTimes(2);
    expect(runtimeState.runTurn).toHaveBeenCalledTimes(2);
  });

  it("rehydrates runtime handles after a manager restart", async () => {
    const runtimeState = createRuntime();
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: runtimeState.runtime,
    });
    hoisted.readAcpSessionEntryMock.mockReturnValue({
      sessionKey: "agent:codex:acp:session-1",
      storeSessionKey: "agent:codex:acp:session-1",
      acp: readySessionMeta(),
    });

    const managerA = new AcpSessionManager();
    await managerA.runTurn({
      cfg: baseCfg,
      sessionKey: "agent:codex:acp:session-1",
      text: "before restart",
      mode: "prompt",
      requestId: "r1",
    });
    const managerB = new AcpSessionManager();
    await managerB.runTurn({
      cfg: baseCfg,
      sessionKey: "agent:codex:acp:session-1",
      text: "after restart",
      mode: "prompt",
      requestId: "r2",
    });

    expect(runtimeState.ensureSession).toHaveBeenCalledTimes(2);
  });

  it("passes persisted ACP backend session identity back into ensureSession for configured bindings after restart", async () => {
    const runtimeState = createRuntime();
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: runtimeState.runtime,
    });
    const sessionKey = "agent:codex:acp:binding:discord:default:deadbeef";
    hoisted.readAcpSessionEntryMock.mockImplementation((paramsUnknown: unknown) => {
      const key = (paramsUnknown as { sessionKey?: string }).sessionKey ?? sessionKey;
      return {
        sessionKey: key,
        storeSessionKey: key,
        acp: {
          ...readySessionMeta(),
          runtimeSessionName: key,
          identity: {
            state: "resolved",
            source: "status",
            acpxSessionId: "acpx-sid-1",
            lastUpdatedAt: Date.now(),
          },
        },
      };
    });

    const manager = new AcpSessionManager();
    await manager.runTurn({
      cfg: baseCfg,
      sessionKey,
      text: "after restart",
      mode: "prompt",
      requestId: "r-binding-restart",
    });

    expect(runtimeState.ensureSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey,
        agent: "codex",
        resumeSessionId: "acpx-sid-1",
      }),
    );
  });

  it("does not resume persisted ACP identity for oneshot sessions after restart", async () => {
    const runtimeState = createRuntime();
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: runtimeState.runtime,
    });
    const sessionKey = "agent:codex:acp:binding:discord:default:oneshot";
    hoisted.readAcpSessionEntryMock.mockImplementation((paramsUnknown: unknown) => {
      const key = (paramsUnknown as { sessionKey?: string }).sessionKey ?? sessionKey;
      return {
        sessionKey: key,
        storeSessionKey: key,
        acp: {
          ...readySessionMeta(),
          runtimeSessionName: key,
          mode: "oneshot",
          identity: {
            state: "resolved",
            source: "status",
            acpxSessionId: "acpx-sid-oneshot",
            lastUpdatedAt: Date.now(),
          },
        },
      };
    });

    const manager = new AcpSessionManager();
    await manager.runTurn({
      cfg: baseCfg,
      sessionKey,
      text: "after restart",
      mode: "prompt",
      requestId: "r-binding-oneshot",
    });

    expect(runtimeState.ensureSession).toHaveBeenCalledTimes(1);
    const ensureInput = runtimeState.ensureSession.mock.calls[0]?.[0] as
      | { resumeSessionId?: string; mode?: string }
      | undefined;
    expect(ensureInput).toMatchObject({
      sessionKey,
      agent: "codex",
      mode: "oneshot",
    });
    expect(ensureInput?.resumeSessionId).toBeUndefined();
  });

  // 25 Nov 2026: a restart's resume met the harness's computer not connected, fell back to a fresh session, and the next
  // message ran on it, writing its id over the stored one. Frank: fail, hold it, resume it on its original session.
  it.each([
    ["the adapter fails to resume it", "failed to resume persisted ACP session"],
    // The case both of that day's failed resumes hit (10:29:14 Malta, 09:29:14Z): the harness's computer was away for
    // a few seconds at the boot resume. The text is `checkHarnessComputer`'s, as `computer-session.ts` throws it.
    [
      "its computer is not connected",
      "workstation1-wsl is not connected now, so Claude Code cannot start there. Open Sidekick on it, then send again.",
    ],
  ])(
    "holds a session whose stored id cannot be resumed (%s): the turn fails, nothing fresh is opened, the stored id stays",
    async (_case, reason) => {
      const runtimeState = createRuntime();
      runtimeState.ensureSession.mockImplementation(async (inputUnknown: unknown) => {
        const input = inputUnknown as {
          sessionKey: string;
          agent: string;
          mode: "persistent" | "oneshot";
          resumeSessionId?: string;
        };
        if (input.resumeSessionId) {
          throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", reason);
        }
        return {
          sessionKey: input.sessionKey,
          backend: "acpx",
          runtimeSessionName: `${input.sessionKey}:${input.mode}:runtime`,
          backendSessionId: "acpx-sid-fresh",
        };
      });
      runtimeState.getStatus.mockResolvedValue({
        summary: "status=alive",
        backendSessionId: "acpx-sid-fresh",
        details: { status: "alive" },
      });
      hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
        id: "acpx",
        runtime: runtimeState.runtime,
      });
      const sessionKey = "agent:codex:acp:binding:discord:default:retry-fresh";
      let currentMeta: SessionAcpMeta = {
        ...readySessionMeta(),
        runtimeSessionName: sessionKey,
        identity: {
          state: "resolved",
          source: "status",
          acpxSessionId: "acpx-sid-stale",
          lastUpdatedAt: Date.now(),
        },
      };
      hoisted.readAcpSessionEntryMock.mockImplementation((paramsUnknown: unknown) => {
        const key = (paramsUnknown as { sessionKey?: string }).sessionKey ?? sessionKey;
        return {
          sessionKey: key,
          storeSessionKey: key,
          acp: currentMeta,
        };
      });
      hoisted.upsertAcpSessionMetaMock.mockImplementation(async (paramsUnknown: unknown) => {
        const params = paramsUnknown as {
          mutate: (
            current: SessionAcpMeta | undefined,
            entry: { acp?: SessionAcpMeta } | undefined,
          ) => SessionAcpMeta | null | undefined;
        };
        const next = params.mutate(currentMeta, { acp: currentMeta });
        if (next) {
          currentMeta = next;
        }
        return {
          sessionId: "session-1",
          updatedAt: Date.now(),
          acp: currentMeta,
        };
      });

      const manager = new AcpSessionManager();
      const turn = () =>
        manager.runTurn({
          cfg: baseCfg,
          sessionKey,
          text: "after restart",
          mode: "prompt",
          requestId: "r-binding-held",
        });
      await expect(turn()).rejects.toMatchObject({
        code: "ACP_SESSION_INIT_FAILED",
        message: expect.stringContaining(`could not be resumed: ${reason.replace(/\.$/u, "")}. It is held`),
      });

      // Only the stored session was asked for, never one in its place, and its id is as it was.
      expect(runtimeState.ensureSession).toHaveBeenCalledTimes(1);
      expect(runtimeState.ensureSession.mock.calls[0]?.[0]).toMatchObject({
        sessionKey,
        agent: "codex",
        resumeSessionId: "acpx-sid-stale",
      });
      expect(currentMeta.identity?.acpxSessionId).toBe("acpx-sid-stale");

      // The next message asks for the same stored session again, and resumes it once it can be.
      runtimeState.ensureSession.mockImplementation(async (inputUnknown: unknown) => {
        const input = inputUnknown as { sessionKey: string; mode: "persistent" | "oneshot"; resumeSessionId?: string };
        return {
          sessionKey: input.sessionKey,
          backend: "acpx",
          runtimeSessionName: `${input.sessionKey}:${input.mode}:runtime`,
          backendSessionId: input.resumeSessionId ?? "acpx-sid-new",
        };
      });
      runtimeState.getStatus.mockResolvedValue({
        summary: "status=alive",
        backendSessionId: "acpx-sid-stale",
        details: { status: "alive" },
      });
      await turn();
      expect(runtimeState.ensureSession).toHaveBeenCalledTimes(2);
      expect(runtimeState.ensureSession.mock.calls[1]?.[0]).toMatchObject({ resumeSessionId: "acpx-sid-stale" });
      expect(currentMeta.identity?.acpxSessionId).toBe("acpx-sid-stale");
    },
  );

  it("enforces acp.maxConcurrentSessions when opening new runtime handles", async () => {
    const runtimeState = createRuntime();
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: runtimeState.runtime,
    });
    hoisted.readAcpSessionEntryMock.mockImplementation((paramsUnknown: unknown) => {
      const sessionKey = (paramsUnknown as { sessionKey?: string }).sessionKey ?? "";
      return {
        sessionKey,
        storeSessionKey: sessionKey,
        acp: {
          ...readySessionMeta(),
          runtimeSessionName: `runtime:${sessionKey}`,
        },
      };
    });
    const limitedCfg = {
      acp: {
        ...baseCfg.acp,
        maxConcurrentSessions: 1,
      },
    } as PlayerOneConfig;

    const manager = new AcpSessionManager();
    await manager.runTurn({
      cfg: limitedCfg,
      sessionKey: "agent:codex:acp:session-a",
      text: "first",
      mode: "prompt",
      requestId: "r1",
    });

    await expect(
      manager.runTurn({
        cfg: limitedCfg,
        sessionKey: "agent:codex:acp:session-b",
        text: "second",
        mode: "prompt",
        requestId: "r2",
      }),
    ).rejects.toMatchObject({
      code: "ACP_SESSION_INIT_FAILED",
      message: expect.stringContaining("max concurrent sessions"),
    });
    expect(runtimeState.ensureSession).toHaveBeenCalledTimes(1);
  });

  it("enforces acp.maxConcurrentSessions during initializeSession", async () => {
    const runtimeState = createRuntime();
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: runtimeState.runtime,
    });
    hoisted.upsertAcpSessionMetaMock.mockResolvedValue({
      sessionKey: "agent:codex:acp:session-a",
      storeSessionKey: "agent:codex:acp:session-a",
      acp: readySessionMeta(),
    });
    const limitedCfg = {
      acp: {
        ...baseCfg.acp,
        maxConcurrentSessions: 1,
      },
    } as PlayerOneConfig;

    const manager = new AcpSessionManager();
    await manager.initializeSession({
      cfg: limitedCfg,
      sessionKey: "agent:codex:acp:session-a",
      agent: "codex",
      mode: "persistent",
    });

    await expect(
      manager.initializeSession({
        cfg: limitedCfg,
        sessionKey: "agent:codex:acp:session-b",
        agent: "codex",
        mode: "persistent",
      }),
    ).rejects.toMatchObject({
      code: "ACP_SESSION_INIT_FAILED",
      message: expect.stringContaining("max concurrent sessions"),
    });
    expect(runtimeState.ensureSession).toHaveBeenCalledTimes(1);
  });

  it("drops cached runtime handles when close tolerates backend-unavailable errors", async () => {
    const runtimeState = createRuntime();
    runtimeState.close.mockRejectedValueOnce(
      new AcpRuntimeError("ACP_BACKEND_UNAVAILABLE", "runtime temporarily unavailable"),
    );
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: runtimeState.runtime,
    });
    hoisted.readAcpSessionEntryMock.mockImplementation((paramsUnknown: unknown) => {
      const sessionKey = (paramsUnknown as { sessionKey?: string }).sessionKey ?? "";
      return {
        sessionKey,
        storeSessionKey: sessionKey,
        acp: {
          ...readySessionMeta(),
          runtimeSessionName: `runtime:${sessionKey}`,
        },
      };
    });
    const limitedCfg = {
      acp: {
        ...baseCfg.acp,
        maxConcurrentSessions: 1,
      },
    } as PlayerOneConfig;

    const manager = new AcpSessionManager();
    await manager.runTurn({
      cfg: limitedCfg,
      sessionKey: "agent:codex:acp:session-a",
      text: "first",
      mode: "prompt",
      requestId: "r1",
    });

    const closeResult = await manager.closeSession({
      cfg: limitedCfg,
      sessionKey: "agent:codex:acp:session-a",
      reason: "manual-close",
      allowBackendUnavailable: true,
    });
    expect(closeResult.runtimeClosed).toBe(false);
    expect(closeResult.runtimeNotice).toContain("temporarily unavailable");

    await expect(
      manager.runTurn({
        cfg: limitedCfg,
        sessionKey: "agent:codex:acp:session-b",
        text: "second",
        mode: "prompt",
        requestId: "r2",
      }),
    ).resolves.toBeUndefined();
    expect(runtimeState.ensureSession).toHaveBeenCalledTimes(2);
  });

  it("evicts idle cached runtimes before enforcing max concurrent limits", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-02-23T00:00:00.000Z"));
      const runtimeState = createRuntime();
      hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
        id: "acpx",
        runtime: runtimeState.runtime,
      });
      hoisted.readAcpSessionEntryMock.mockImplementation((paramsUnknown: unknown) => {
        const sessionKey = (paramsUnknown as { sessionKey?: string }).sessionKey ?? "";
        return {
          sessionKey,
          storeSessionKey: sessionKey,
          acp: {
            ...readySessionMeta(),
            runtimeSessionName: `runtime:${sessionKey}`,
          },
        };
      });
      const cfg = {
        acp: {
          ...baseCfg.acp,
          maxConcurrentSessions: 1,
          runtime: {
            ttlMinutes: 0.01,
          },
        },
      } as PlayerOneConfig;

      const manager = new AcpSessionManager();
      await manager.runTurn({
        cfg,
        sessionKey: "agent:codex:acp:session-a",
        text: "first",
        mode: "prompt",
        requestId: "r1",
      });

      vi.advanceTimersByTime(2_000);
      await manager.runTurn({
        cfg,
        sessionKey: "agent:codex:acp:session-b",
        text: "second",
        mode: "prompt",
        requestId: "r2",
      });

      expect(runtimeState.ensureSession).toHaveBeenCalledTimes(2);
      expect(runtimeState.close).toHaveBeenCalledWith(
        expect.objectContaining({
          reason: "idle-evicted",
          handle: expect.objectContaining({
            sessionKey: "agent:codex:acp:session-a",
          }),
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("tracks ACP turn latency and error-code observability", async () => {
    const runtimeState = createRuntime();
    runtimeState.runTurn.mockImplementation(async function* (input: { requestId: string }) {
      if (input.requestId === "fail") {
        throw new Error("runtime exploded");
      }
      yield { type: "done" as const };
    });
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: runtimeState.runtime,
    });
    hoisted.readAcpSessionEntryMock.mockImplementation((paramsUnknown: unknown) => {
      const sessionKey = (paramsUnknown as { sessionKey?: string }).sessionKey ?? "";
      return {
        sessionKey,
        storeSessionKey: sessionKey,
        acp: {
          ...readySessionMeta(),
          runtimeSessionName: `runtime:${sessionKey}`,
        },
      };
    });

    const manager = new AcpSessionManager();
    await manager.runTurn({
      cfg: baseCfg,
      sessionKey: "agent:codex:acp:session-1",
      text: "ok",
      mode: "prompt",
      requestId: "ok",
    });
    await expect(
      manager.runTurn({
        cfg: baseCfg,
        sessionKey: "agent:codex:acp:session-1",
        text: "boom",
        mode: "prompt",
        requestId: "fail",
      }),
    ).rejects.toMatchObject({
      code: "ACP_TURN_FAILED",
    });

    const snapshot = manager.getObservabilitySnapshot(baseCfg);
    expect(snapshot.turns.completed).toBe(1);
    expect(snapshot.turns.failed).toBe(1);
    expect(snapshot.turns.active).toBe(0);
    expect(snapshot.turns.queueDepth).toBe(0);
    expect(snapshot.errorsByCode.ACP_TURN_FAILED).toBe(1);
  });

  it("rolls back ensured runtime sessions when metadata persistence fails", async () => {
    const runtimeState = createRuntime();
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: runtimeState.runtime,
    });
    hoisted.upsertAcpSessionMetaMock.mockRejectedValueOnce(new Error("disk full"));

    const manager = new AcpSessionManager();
    await expect(
      manager.initializeSession({
        cfg: baseCfg,
        sessionKey: "agent:codex:acp:session-1",
        agent: "codex",
        mode: "persistent",
      }),
    ).rejects.toThrow("disk full");
    expect(runtimeState.close).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: "init-meta-failed",
        handle: expect.objectContaining({
          sessionKey: "agent:codex:acp:session-1",
        }),
      }),
    );
  });

  it("cancels a running turn when a new prompt arrives, and runs the new prompt next in the same session", async () => {
    // Operator, 2026-11-13: a message to a running harness turn, from the
    // operator, a teammate or a manager, cancels that turn and is sent at once.
    const runtimeState = createRuntime();
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({ id: "acpx", runtime: runtimeState.runtime });
    hoisted.readAcpSessionEntryMock.mockReturnValue({
      sessionKey: "agent:claude:acp:session-1",
      storeSessionKey: "agent:claude:acp:session-1",
      acp: readySessionMeta({ agent: "claude" }),
    });
    const turnOrder: string[] = [];
    let firstEntered = false;
    let firstSignal: AbortSignal | undefined;
    runtimeState.runTurn.mockImplementation(async function* (input: { text?: string; signal?: AbortSignal }) {
      turnOrder.push(input.text ?? "");
      if (input.text === "long task") {
        firstEntered = true;
        firstSignal = input.signal;
        await new Promise<void>((resolve) => {
          if (input.signal?.aborted) {
            resolve();
            return;
          }
          input.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        yield { type: "done" as const, stopReason: "cancelled" };
        return;
      }
      yield { type: "done" as const, stopReason: "end_turn" };
    });

    const hooks: string[] = [];
    const manager = new AcpSessionManager();
    const first = manager.runTurn({
      cfg: baseCfg,
      sessionKey: "agent:claude:acp:session-1",
      text: "long task",
      mode: "prompt",
      requestId: "run-1",
      onTurnStart: () => void hooks.push("start run-1"),
      onTurnSettled: ({ failed, cancelled, supersededBy }) =>
        void hooks.push(`settled run-1 failed=${failed} cancelled=${cancelled} by=${supersededBy}`),
    });
    await vi.waitFor(() => expect(firstEntered).toBe(true));
    const second = manager.runTurn({
      cfg: baseCfg,
      sessionKey: "agent:claude:acp:session-1",
      text: "change of plan",
      mode: "prompt",
      requestId: "run-2",
      sentBy: "operator",
      onTurnStart: () => void hooks.push("start run-2"),
      onTurnSettled: ({ failed, cancelled }) =>
        void hooks.push(`settled run-2 failed=${failed} cancelled=${cancelled}`),
    });
    await Promise.all([first, second]);

    // The running turn's own abort is the cancel (the backend sends it), so no second cancel can reach the next prompt.
    expect(firstSignal?.aborted).toBe(true);
    expect(runtimeState.cancel).not.toHaveBeenCalled();
    expect(turnOrder).toEqual(["long task", "change of plan"]);
    // The first turn gives the session back before the second takes it, so their transcript writes never overlap.
    // The settled hook says which turn was cut short on purpose: the first one, never the one that replaced it,
    // and who sent the prompt that cut it, for its end to name.
    expect(hooks).toEqual([
      "start run-1",
      "settled run-1 failed=false cancelled=true by=operator",
      "start run-2",
      "settled run-2 failed=false cancelled=false",
    ]);
    // The cancelled turn ends as a cancelled turn, not a failed one.
    expect(extractStatesFromUpserts()).not.toContain("error");
  });

  it("a stop from a session above cuts the running turn as cancelled, and says so only while one runs", async () => {
    // Arc for coding: "a manager can start a harness at once and stop it at once".
    const runtimeState = createRuntime();
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({ id: "acpx", runtime: runtimeState.runtime });
    hoisted.readAcpSessionEntryMock.mockReturnValue({
      sessionKey: "agent:claude:acp:session-1",
      storeSessionKey: "agent:claude:acp:session-1",
      acp: readySessionMeta({ agent: "claude" }),
    });
    let entered = false;
    runtimeState.runTurn.mockImplementation(async function* (input: { signal?: AbortSignal }) {
      entered = true;
      await new Promise<void>((resolve) => {
        input.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      yield { type: "done" as const, stopReason: "cancelled" };
    });
    const settled: string[] = [];
    const manager = new AcpSessionManager();
    expect(manager.cancelTurnForStop("agent:claude:acp:session-1")).toBe(false);

    const turn = manager.runTurn({
      cfg: baseCfg,
      sessionKey: "agent:claude:acp:session-1",
      text: "long task",
      mode: "prompt",
      requestId: "run-1",
      onTurnSettled: ({ failed, cancelled }) => void settled.push(`failed=${failed} cancelled=${cancelled}`),
    });
    await vi.waitFor(() => expect(entered).toBe(true));
    expect(manager.cancelTurnForStop("agent:claude:acp:session-1")).toBe(true);
    await turn;

    expect(settled).toEqual(["failed=false cancelled=true"]);
    expect(manager.cancelTurnForStop("agent:claude:acp:session-1")).toBe(false);
  });

  it("a stop or a halt between turns ends the harness's processes and keeps its session, never mid-turn", async () => {
    // mai, 1 Dec 2026 (T-59c7588d86f3): idle harness sessions halted or killed kept their adapter process, each a
    // process stream on the paired computer, until the computer's cap refused every new session.
    const runtimeState = createRuntime();
    const endProcesses = vi.fn(async (_input: { handle: { sessionKey: string }; reason: string }) => true);
    const releaseHold = vi.fn();
    const holdForTurn = vi.fn((_input: { handle: { sessionKey: string } }) => releaseHold);
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: { ...runtimeState.runtime, endProcesses, holdForTurn },
    });
    hoisted.readAcpSessionEntryMock.mockReturnValue({
      sessionKey: "agent:codex:acp:session-1",
      storeSessionKey: "agent:codex:acp:session-1",
      acp: readySessionMeta({ agent: "codex" }),
    });
    let release: () => void = () => {};
    let entered = false;
    runtimeState.runTurn.mockImplementation(async function* () {
      entered = true;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      yield { type: "done" as const, stopReason: "end_turn" };
    });
    const manager = new AcpSessionManager();
    // Nothing held for it yet: nothing to end.
    expect(manager.endSessionProcesses("agent:codex:acp:session-1", "halted")).toBe(false);

    const running = manager.runTurn({
      cfg: baseCfg,
      sessionKey: "agent:codex:acp:session-1",
      text: "work",
      mode: "prompt",
      requestId: "run-1",
    });
    await vi.waitFor(() => expect(entered).toBe(true));
    // Held in use from the turn's start, before its key files and controls, until it ends (review of #733, P2-1).
    expect(holdForTurn).toHaveBeenCalledTimes(1);
    expect(holdForTurn.mock.calls[0]?.[0]).toMatchObject({ handle: { sessionKey: "agent:codex:acp:session-1" } });
    expect(releaseHold).not.toHaveBeenCalled();
    // A halt while the turn runs waits behind it: the turn is never cut by this.
    expect(manager.endSessionProcesses("agent:codex:acp:session-1", "halted")).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(endProcesses).not.toHaveBeenCalled();
    release();
    await running;
    expect(releaseHold).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(endProcesses).toHaveBeenCalledTimes(1));
    expect(endProcesses.mock.calls[0]?.[0]).toMatchObject({
      handle: { sessionKey: "agent:codex:acp:session-1" },
      reason: "halted",
    });

    // A kill or a stop of the idle session: no turn to cut, and its processes end.
    expect(manager.cancelTurnForStop("agent:codex:acp:session-1")).toBe(false);
    await vi.waitFor(() => expect(endProcesses).toHaveBeenCalledTimes(2));
    expect(endProcesses.mock.calls[1]?.[0]).toMatchObject({ reason: "stopped" });
    // The session stays held, to resume at its manager's next message.
    expect(runtimeState.close).not.toHaveBeenCalled();
  });

  it("runs a message sent after a finished turn and a stalled one, even when the harness ignores the cancel", async () => {
    // Codex chat on mai, 2026-11-13: the first turn finished, the second message
    // never produced anything, and the next one, 40 s later, never started. A
    // harness that does not answer its cancel must not hold the session.
    vi.useFakeTimers();
    try {
      const runtimeState = createRuntime();
      hoisted.requireAcpRuntimeBackendMock.mockReturnValue({ id: "acpx", runtime: runtimeState.runtime });
      hoisted.readAcpSessionEntryMock.mockReturnValue({
        sessionKey: "agent:codex:acp:session-1",
        storeSessionKey: "agent:codex:acp:session-1",
        acp: readySessionMeta(),
      });
      const turnOrder: string[] = [];
      const events: string[] = [];
      runtimeState.runTurn.mockImplementation(async function* (input: { text?: string }) {
        turnOrder.push(input.text ?? "");
        if (input.text === "second message") {
          // Never answers, and never ends, whatever the cancel says.
          await new Promise<void>(() => {});
        }
        yield { type: "text_delta" as const, text: `reply to ${input.text}`, stream: "output" };
        yield { type: "done" as const, stopReason: "end_turn" };
      });
      const manager = new AcpSessionManager();
      const send = (text: string, requestId: string) =>
        manager.runTurn({
          cfg: baseCfg,
          sessionKey: "agent:codex:acp:session-1",
          text,
          mode: "prompt",
          requestId,
          onEvent: (event) => {
            if (event.type === "text_delta") {
              events.push(event.text);
            }
          },
        });

      await send("first message", "run-1");
      const second = send("second message", "run-2");
      await vi.advanceTimersByTimeAsync(40_000);
      expect(turnOrder).toEqual(["first message", "second message"]);
      const third = send("third message", "run-3");
      await vi.advanceTimersByTimeAsync(20_000);
      await Promise.all([second, third]);

      expect(turnOrder).toEqual(["first message", "second message", "third message"]);
      expect(events).toEqual(["reply to first message", "reply to third message"]);
      expect(runtimeState.cancel).toHaveBeenCalled();
      expect(extractStatesFromUpserts()).not.toContain("error");
      expect(extractStatesFromUpserts().at(-1)).toBe("idle");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not cancel a running turn for a steer", async () => {
    const runtimeState = createRuntime();
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({ id: "acpx", runtime: runtimeState.runtime });
    hoisted.readAcpSessionEntryMock.mockReturnValue({
      sessionKey: "agent:codex:acp:session-1",
      storeSessionKey: "agent:codex:acp:session-1",
      acp: readySessionMeta(),
    });
    let firstEntered = false;
    let releaseFirst: () => void = () => {};
    runtimeState.runTurn.mockImplementation(async function* (input: { text?: string }) {
      if (input.text === "long task") {
        firstEntered = true;
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      yield { type: "done" as const };
    });

    const manager = new AcpSessionManager();
    const first = manager.runTurn({
      cfg: baseCfg,
      sessionKey: "agent:codex:acp:session-1",
      text: "long task",
      mode: "prompt",
      requestId: "run-1",
    });
    await vi.waitFor(() => expect(firstEntered).toBe(true));
    const steer = manager.runTurn({
      cfg: baseCfg,
      sessionKey: "agent:codex:acp:session-1",
      text: "also check the tests",
      mode: "steer",
      requestId: "run-2",
    });
    await sleep(10);
    expect(runtimeState.cancel).not.toHaveBeenCalled();
    releaseFirst();
    await Promise.all([first, steer]);
    expect(runtimeState.cancel).not.toHaveBeenCalled();
  });

  it("asks skipTurn when a waiting turn takes the session, and runs nothing for it when it says skip", async () => {
    // A notice that waited behind a turn its manager's halt cut must see the halt.
    const runtimeState = createRuntime();
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({ id: "acpx", runtime: runtimeState.runtime });
    hoisted.readAcpSessionEntryMock.mockReturnValue({
      sessionKey: "agent:codex:acp:session-1",
      storeSessionKey: "agent:codex:acp:session-1",
      acp: readySessionMeta(),
    });
    let firstEntered = false;
    let releaseFirst: () => void = () => {};
    runtimeState.runTurn.mockImplementation(async function* (input: { text?: string }) {
      if (input.text === "long task") {
        firstEntered = true;
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      yield { type: "done" as const };
    });

    const manager = new AcpSessionManager();
    const first = manager.runTurn({
      cfg: baseCfg,
      sessionKey: "agent:codex:acp:session-1",
      text: "long task",
      mode: "prompt",
      requestId: "run-1",
    });
    await vi.waitFor(() => expect(firstEntered).toBe(true));
    let halted = false;
    const hooks: string[] = [];
    const notice = manager.runTurn({
      cfg: baseCfg,
      sessionKey: "agent:codex:acp:session-1",
      text: "You now hold the lock",
      mode: "steer",
      requestId: "run-2",
      skipTurn: () => halted,
      onTurnStart: () => void hooks.push("start"),
      onTurnSettled: () => void hooks.push("settled"),
    });
    await sleep(10);
    // Asked when it takes the session, not when it was queued.
    halted = true;
    releaseFirst();
    await Promise.all([first, notice]);
    expect(runtimeState.runTurn).toHaveBeenCalledTimes(1);
    expect(hooks).toEqual([]);
  });

  it("leaves a one-shot session's running task to finish, since a one-shot session does not resume", async () => {
    const runtimeState = createRuntime();
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({ id: "acpx", runtime: runtimeState.runtime });
    hoisted.readAcpSessionEntryMock.mockReturnValue({
      sessionKey: "agent:codex:acp:session-1",
      storeSessionKey: "agent:codex:acp:session-1",
      acp: readySessionMeta({ mode: "oneshot" }),
    });
    let firstEntered = false;
    let firstSignal: AbortSignal | undefined;
    let releaseFirst: () => void = () => {};
    runtimeState.runTurn.mockImplementation(async function* (input: { text?: string; signal?: AbortSignal }) {
      if (input.text === "task") {
        firstEntered = true;
        firstSignal = input.signal;
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      yield { type: "done" as const };
    });

    const manager = new AcpSessionManager();
    const first = manager.runTurn({
      cfg: baseCfg,
      sessionKey: "agent:codex:acp:session-1",
      text: "task",
      mode: "prompt",
      requestId: "run-1",
    });
    await vi.waitFor(() => expect(firstEntered).toBe(true));
    const second = manager.runTurn({
      cfg: baseCfg,
      sessionKey: "agent:codex:acp:session-1",
      text: "a question",
      mode: "prompt",
      requestId: "run-2",
    });
    await sleep(10);
    expect(firstSignal?.aborted).toBe(false);
    releaseFirst();
    await Promise.all([first, second]);
  });

  it("preempts an active turn on cancel and returns to idle state", async () => {
    const runtimeState = createRuntime();
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: runtimeState.runtime,
    });
    hoisted.readAcpSessionEntryMock.mockReturnValue({
      sessionKey: "agent:codex:acp:session-1",
      storeSessionKey: "agent:codex:acp:session-1",
      acp: readySessionMeta(),
    });

    let enteredRun = false;
    runtimeState.runTurn.mockImplementation(async function* (input: { signal?: AbortSignal }) {
      enteredRun = true;
      await new Promise<void>((resolve) => {
        if (input.signal?.aborted) {
          resolve();
          return;
        }
        input.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      yield { type: "done" as const, stopReason: "cancel" };
    });

    const manager = new AcpSessionManager();
    const runPromise = manager.runTurn({
      cfg: baseCfg,
      sessionKey: "agent:codex:acp:session-1",
      text: "long task",
      mode: "prompt",
      requestId: "run-1",
    });
    await vi.waitFor(() => {
      expect(enteredRun).toBe(true);
    });

    await manager.cancelSession({
      cfg: baseCfg,
      sessionKey: "agent:codex:acp:session-1",
      reason: "manual-cancel",
    });
    await runPromise;

    expect(runtimeState.cancel).toHaveBeenCalledTimes(1);
    expect(runtimeState.cancel).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: "manual-cancel",
      }),
    );
    const states = extractStatesFromUpserts();
    expect(states).toContain("running");
    expect(states).toContain("idle");
    expect(states).not.toContain("error");
  });

  it("cleans actor-tail bookkeeping after session turns complete", async () => {
    const runtimeState = createRuntime();
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: runtimeState.runtime,
    });
    hoisted.readAcpSessionEntryMock.mockImplementation((paramsUnknown: unknown) => {
      const sessionKey = (paramsUnknown as { sessionKey?: string }).sessionKey ?? "";
      return {
        sessionKey,
        storeSessionKey: sessionKey,
        acp: {
          ...readySessionMeta(),
          runtimeSessionName: `runtime:${sessionKey}`,
        },
      };
    });
    runtimeState.runTurn.mockImplementation(async function* () {
      yield { type: "done" as const };
    });

    const manager = new AcpSessionManager();
    await manager.runTurn({
      cfg: baseCfg,
      sessionKey: "agent:codex:acp:session-a",
      text: "first",
      mode: "prompt",
      requestId: "r1",
    });
    await manager.runTurn({
      cfg: baseCfg,
      sessionKey: "agent:codex:acp:session-b",
      text: "second",
      mode: "prompt",
      requestId: "r2",
    });

    const internals = manager as unknown as {
      actorTailBySession: Map<string, Promise<void>>;
    };
    expect(internals.actorTailBySession.size).toBe(0);
  });

  it("surfaces backend failures raised after a done event", async () => {
    const runtimeState = createRuntime();
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: runtimeState.runtime,
    });
    hoisted.readAcpSessionEntryMock.mockReturnValue({
      sessionKey: "agent:codex:acp:session-1",
      storeSessionKey: "agent:codex:acp:session-1",
      acp: readySessionMeta(),
    });
    runtimeState.runTurn.mockImplementation(async function* () {
      yield { type: "done" as const };
      throw new Error("acpx exited with code 1");
    });

    const manager = new AcpSessionManager();
    await expect(
      manager.runTurn({
        cfg: baseCfg,
        sessionKey: "agent:codex:acp:session-1",
        text: "do work",
        mode: "prompt",
        requestId: "run-1",
      }),
    ).rejects.toMatchObject({
      code: "ACP_TURN_FAILED",
      message: "acpx exited with code 1",
    });

    const states = extractStatesFromUpserts();
    expect(states).toContain("running");
    expect(states).toContain("error");
    expect(states.at(-1)).toBe("error");
  });

  it("calls the prompt-sending hook after the turn takes the session and just before the harness gets the prompt", async () => {
    const runtimeState = createRuntime();
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({ id: "acpx", runtime: runtimeState.runtime });
    hoisted.readAcpSessionEntryMock.mockReturnValue({
      sessionKey: "agent:codex:acp:session-1",
      storeSessionKey: "agent:codex:acp:session-1",
      acp: readySessionMeta(),
      entry: { sessionId: "s-1", updatedAt: 1, acp: readySessionMeta() },
    });
    const order: string[] = [];
    runtimeState.runTurn.mockImplementation(async function* () {
      order.push("prompt");
      yield { type: "done" as const, stopReason: "end_turn" };
    });

    const manager = new AcpSessionManager();
    await manager.runTurn({
      cfg: baseCfg,
      sessionKey: "agent:codex:acp:session-1",
      text: "do work",
      mode: "prompt",
      requestId: "run-1",
      onTurnStart: () => void order.push("start"),
      onPromptSending: () => void order.push("prompt-sending"),
      onTurnSettled: () => void order.push("settled"),
    });

    expect(order).toEqual(["start", "prompt-sending", "prompt", "settled"]);
  });

  it("never calls the prompt-sending hook for a turn already aborted before its prompt", async () => {
    const runtimeState = createRuntime();
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({ id: "acpx", runtime: runtimeState.runtime });
    hoisted.readAcpSessionEntryMock.mockReturnValue({
      sessionKey: "agent:codex:acp:session-1",
      storeSessionKey: "agent:codex:acp:session-1",
      acp: readySessionMeta(),
      entry: { sessionId: "s-1", updatedAt: 1, acp: readySessionMeta() },
    });
    const order: string[] = [];
    const controller = new AbortController();
    runtimeState.runTurn.mockImplementation(async function* () {
      order.push("prompt");
      yield { type: "done" as const, stopReason: "cancelled" };
    });

    const manager = new AcpSessionManager();
    await manager
      .runTurn({
        cfg: baseCfg,
        sessionKey: "agent:codex:acp:session-1",
        text: "do work",
        mode: "prompt",
        requestId: "run-1",
        signal: controller.signal,
        // Aborted as the turn takes the session: whatever follows sends no prompt the hook may vouch for.
        onTurnStart: () => {
          order.push("start");
          controller.abort();
        },
        onPromptSending: () => void order.push("prompt-sending"),
      })
      .catch(() => undefined);

    expect(order).not.toContain("prompt-sending");
  });

  it("never calls the prompt-sending hook for a turn whose harness could not be made ready", async () => {
    const runtimeState = createRuntime();
    runtimeState.ensureSession.mockRejectedValue(new Error("acpx exited with code 1"));
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({ id: "acpx", runtime: runtimeState.runtime });
    hoisted.readAcpSessionEntryMock.mockReturnValue({
      sessionKey: "agent:codex:acp:session-1",
      storeSessionKey: "agent:codex:acp:session-1",
      acp: { ...readySessionMeta(), state: "running" },
      entry: { sessionId: "s-1", updatedAt: 1, acp: { ...readySessionMeta(), state: "running" } },
    });
    const order: string[] = [];

    const manager = new AcpSessionManager();
    await expect(
      manager.runTurn({
        cfg: baseCfg,
        sessionKey: "agent:codex:acp:session-1",
        text: "do work",
        mode: "prompt",
        requestId: "run-1",
        onTurnStart: () => void order.push("start"),
        onPromptSending: () => void order.push("prompt-sending"),
        onTurnSettled: () => void order.push("settled"),
      }),
    ).rejects.toThrow();

    expect(order).toEqual(["start", "settled"]);
    expect(runtimeState.runTurn).not.toHaveBeenCalled();
  });

  it("marks the session as errored when runtime ensure fails before turn start", async () => {
    const runtimeState = createRuntime();
    runtimeState.ensureSession.mockRejectedValue(new Error("acpx exited with code 1"));
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: runtimeState.runtime,
    });
    hoisted.readAcpSessionEntryMock.mockReturnValue({
      sessionKey: "agent:codex:acp:session-1",
      storeSessionKey: "agent:codex:acp:session-1",
      acp: {
        ...readySessionMeta(),
        state: "running",
      },
    });

    const manager = new AcpSessionManager();
    await expect(
      manager.runTurn({
        cfg: baseCfg,
        sessionKey: "agent:codex:acp:session-1",
        text: "do work",
        mode: "prompt",
        requestId: "run-1",
      }),
    ).rejects.toMatchObject({
      code: "ACP_SESSION_INIT_FAILED",
      message: "acpx exited with code 1",
    });

    const states = extractStatesFromUpserts();
    expect(states).not.toContain("running");
    expect(states.at(-1)).toBe("error");
  });

  it("persists runtime mode changes through setSessionRuntimeMode", async () => {
    const runtimeState = createRuntime();
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: runtimeState.runtime,
    });
    hoisted.readAcpSessionEntryMock.mockReturnValue({
      sessionKey: "agent:codex:acp:session-1",
      storeSessionKey: "agent:codex:acp:session-1",
      acp: readySessionMeta(),
    });

    const manager = new AcpSessionManager();
    const options = await manager.setSessionRuntimeMode({
      cfg: baseCfg,
      sessionKey: "agent:codex:acp:session-1",
      runtimeMode: "plan",
    });

    expect(runtimeState.setMode).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: "plan",
      }),
    );
    expect(options.runtimeMode).toBe("plan");
    expect(extractRuntimeOptionsFromUpserts().some((entry) => entry?.runtimeMode === "plan")).toBe(true);
  });

  it("reapplies persisted controls on next turn after runtime option updates", async () => {
    const runtimeState = createRuntime();
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: runtimeState.runtime,
    });

    let currentMeta: SessionAcpMeta = {
      ...readySessionMeta(),
      runtimeOptions: {
        runtimeMode: "plan",
      },
    };
    hoisted.readAcpSessionEntryMock.mockImplementation((paramsUnknown: unknown) => {
      const sessionKey = (paramsUnknown as { sessionKey?: string }).sessionKey ?? "agent:codex:acp:session-1";
      return {
        sessionKey,
        storeSessionKey: sessionKey,
        acp: currentMeta,
      };
    });
    hoisted.upsertAcpSessionMetaMock.mockImplementation(async (paramsUnknown: unknown) => {
      const params = paramsUnknown as {
        mutate: (
          current: SessionAcpMeta | undefined,
          entry: { acp?: SessionAcpMeta } | undefined,
        ) => SessionAcpMeta | null | undefined;
      };
      const next = params.mutate(currentMeta, { acp: currentMeta });
      if (next) {
        currentMeta = next;
      }
      return {
        sessionId: "session-1",
        updatedAt: Date.now(),
        acp: currentMeta,
      };
    });

    const manager = new AcpSessionManager();
    await manager.setSessionConfigOption({
      cfg: baseCfg,
      sessionKey: "agent:codex:acp:session-1",
      key: "model",
      value: "openai-codex/gpt-5.4",
    });
    expect(runtimeState.setMode).not.toHaveBeenCalled();

    await manager.runTurn({
      cfg: baseCfg,
      sessionKey: "agent:codex:acp:session-1",
      text: "do work",
      mode: "prompt",
      requestId: "run-1",
    });

    expect(runtimeState.setMode).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: "plan",
      }),
    );
  });

  it("reconciles persisted ACP session identifiers from runtime status after a turn", async () => {
    const runtimeState = createRuntime();
    runtimeState.ensureSession.mockResolvedValue({
      sessionKey: "agent:codex:acp:session-1",
      backend: "acpx",
      runtimeSessionName: "runtime-1",
      backendSessionId: "acpx-stale",
      agentSessionId: "agent-stale",
    });
    runtimeState.getStatus.mockResolvedValue({
      summary: "status=alive",
      backendSessionId: "acpx-fresh",
      agentSessionId: "agent-fresh",
      details: { status: "alive" },
    });
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: runtimeState.runtime,
    });

    let currentMeta: SessionAcpMeta = {
      ...readySessionMeta(),
      identity: {
        state: "resolved",
        source: "status",
        acpxSessionId: "acpx-stale",
        agentSessionId: "agent-stale",
        lastUpdatedAt: Date.now(),
      },
    };
    hoisted.readAcpSessionEntryMock.mockImplementation((paramsUnknown: unknown) => {
      const sessionKey = (paramsUnknown as { sessionKey?: string }).sessionKey ?? "agent:codex:acp:session-1";
      return {
        sessionKey,
        storeSessionKey: sessionKey,
        acp: currentMeta,
      };
    });
    hoisted.upsertAcpSessionMetaMock.mockImplementation(async (paramsUnknown: unknown) => {
      const params = paramsUnknown as {
        mutate: (
          current: SessionAcpMeta | undefined,
          entry: { acp?: SessionAcpMeta } | undefined,
        ) => SessionAcpMeta | null | undefined;
      };
      const next = params.mutate(currentMeta, { acp: currentMeta });
      if (next) {
        currentMeta = next;
      }
      return {
        sessionId: "session-1",
        updatedAt: Date.now(),
        acp: currentMeta,
      };
    });

    const manager = new AcpSessionManager();
    await manager.runTurn({
      cfg: baseCfg,
      sessionKey: "agent:codex:acp:session-1",
      text: "do work",
      mode: "prompt",
      requestId: "run-1",
    });

    // One read for the advertised models before the turn, one for the identifiers after it.
    expect(runtimeState.getStatus).toHaveBeenCalledTimes(2);
    expect(currentMeta.identity?.acpxSessionId).toBe("acpx-fresh");
    expect(currentMeta.identity?.agentSessionId).toBe("agent-fresh");
  });

  it("reconciles pending ACP identities during startup scan", async () => {
    const runtimeState = createRuntime();
    runtimeState.getStatus.mockResolvedValue({
      summary: "status=alive",
      acpxRecordId: "acpx-record-1",
      backendSessionId: "acpx-session-1",
      agentSessionId: "agent-session-1",
      details: { status: "alive" },
    });
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: runtimeState.runtime,
    });

    let currentMeta: SessionAcpMeta = {
      ...readySessionMeta(),
      identity: {
        state: "pending",
        source: "ensure",
        acpxSessionId: "acpx-stale",
        lastUpdatedAt: Date.now(),
      },
    };
    const sessionKey = "agent:codex:acp:session-1";
    hoisted.listAcpSessionEntriesMock.mockResolvedValue([
      {
        cfg: baseCfg,
        storePath: "/tmp/sessions-acp.json",
        sessionKey,
        storeSessionKey: sessionKey,
        entry: {
          sessionId: "session-1",
          updatedAt: Date.now(),
          acp: currentMeta,
        },
        acp: currentMeta,
      },
    ]);
    hoisted.readAcpSessionEntryMock.mockImplementation((paramsUnknown: unknown) => {
      const key = (paramsUnknown as { sessionKey?: string }).sessionKey ?? sessionKey;
      return {
        sessionKey: key,
        storeSessionKey: key,
        acp: currentMeta,
      };
    });
    hoisted.upsertAcpSessionMetaMock.mockImplementation(async (paramsUnknown: unknown) => {
      const params = paramsUnknown as {
        mutate: (
          current: SessionAcpMeta | undefined,
          entry: { acp?: SessionAcpMeta } | undefined,
        ) => SessionAcpMeta | null | undefined;
      };
      const next = params.mutate(currentMeta, { acp: currentMeta });
      if (next) {
        currentMeta = next;
      }
      return {
        sessionId: "session-1",
        updatedAt: Date.now(),
        acp: currentMeta,
      };
    });

    const manager = new AcpSessionManager();
    const result = await manager.reconcilePendingSessionIdentities({ cfg: baseCfg });

    expect(result).toMatchObject({
      checked: 1,
      resolved: 1,
      failed: 0,
      unresolved: 0,
      abandoned: 0,
      skipped: 0,
    });
    expect(result.failures).toEqual([]);
    expect(result.pendingByAgent).toEqual({ codex: 1 });
    expect(currentMeta.identity?.state).toBe("resolved");
    expect(currentMeta.identity?.acpxRecordId).toBe("acpx-record-1");
    expect(currentMeta.identity?.acpxSessionId).toBe("acpx-session-1");
    expect(currentMeta.identity?.agentSessionId).toBe("agent-session-1");
  });

  it("skips startup identity reconciliation for already resolved sessions", async () => {
    const runtimeState = createRuntime();
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: runtimeState.runtime,
    });
    const sessionKey = "agent:codex:acp:session-1";
    const resolvedMeta: SessionAcpMeta = {
      ...readySessionMeta(),
      identity: {
        state: "resolved",
        source: "status",
        acpxSessionId: "acpx-sid-1",
        agentSessionId: "agent-sid-1",
        lastUpdatedAt: Date.now(),
      },
    };
    hoisted.listAcpSessionEntriesMock.mockResolvedValue([
      {
        cfg: baseCfg,
        storePath: "/tmp/sessions-acp.json",
        sessionKey,
        storeSessionKey: sessionKey,
        entry: {
          sessionId: "session-1",
          updatedAt: Date.now(),
          acp: resolvedMeta,
        },
        acp: resolvedMeta,
      },
    ]);

    const manager = new AcpSessionManager();
    const result = await manager.reconcilePendingSessionIdentities({ cfg: baseCfg });

    expect(result).toMatchObject({
      checked: 0,
      resolved: 0,
      failed: 0,
      unresolved: 0,
      abandoned: 0,
      skipped: 0,
    });
    expect(result.failures).toEqual([]);
    expect(result.pendingByAgent).toEqual({});
    expect(runtimeState.getStatus).not.toHaveBeenCalled();
    expect(runtimeState.ensureSession).not.toHaveBeenCalled();
  });

  describe("startup identity reconcile reporting and give-up rule", () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const sessionKey = "agent:claude:acp:session-9";

    function seedPendingSession(identity: SessionAcpMeta["identity"], lastActivityAt: number) {
      let currentMeta: SessionAcpMeta = {
        ...readySessionMeta({ agent: "claude", lastActivityAt }),
        ...(identity ? { identity } : {}),
      };
      hoisted.listAcpSessionEntriesMock.mockResolvedValue([
        {
          cfg: baseCfg,
          storePath: "/tmp/sessions-acp.json",
          sessionKey,
          storeSessionKey: sessionKey,
          entry: { sessionId: "session-9", updatedAt: lastActivityAt, acp: currentMeta },
          acp: currentMeta,
        },
      ]);
      hoisted.readAcpSessionEntryMock.mockImplementation(() => ({
        sessionKey,
        storeSessionKey: sessionKey,
        acp: currentMeta,
      }));
      hoisted.upsertAcpSessionMetaMock.mockImplementation(async (paramsUnknown: unknown) => {
        const params = paramsUnknown as {
          mutate: (
            current: SessionAcpMeta | undefined,
            entry: { acp?: SessionAcpMeta } | undefined,
          ) => SessionAcpMeta | null | undefined;
        };
        const next = params.mutate(currentMeta, { acp: currentMeta });
        if (next) {
          currentMeta = next;
        }
        return { sessionId: "session-9", updatedAt: Date.now(), acp: currentMeta };
      });
      return () => currentMeta;
    }

    it("names the reason and the session instead of a bare failure count", async () => {
      // The mai shape: the acpx backend is registered but not yet healthy when
      // the sweep runs, so every pending session fails at the same gate.
      const runtimeState = createRuntime();
      hoisted.requireAcpRuntimeBackendMock.mockImplementation(() => {
        throw new AcpRuntimeError("ACP_BACKEND_UNAVAILABLE", "ACP runtime backend is currently unavailable.");
      });
      const readMeta = seedPendingSession(
        { state: "pending", source: "ensure", acpxRecordId: "record-9", lastUpdatedAt: Date.now() },
        Date.now(),
      );

      const manager = new AcpSessionManager();
      const result = await manager.reconcilePendingSessionIdentities({ cfg: baseCfg });

      expect(result).toMatchObject({ checked: 1, resolved: 0, failed: 1, abandoned: 0, skipped: 0 });
      expect(result.failures).toEqual([{ reason: "backend_unavailable", count: 1, sessionKeys: [sessionKey] }]);
      expect(result.pendingByAgent).toEqual({ claude: 1 });
      expect(runtimeState.ensureSession).not.toHaveBeenCalled();
      // A live session is recorded but not given up on: the reason says nothing
      // about the session.
      expect(readMeta().identity?.reconcile).toMatchObject({
        attempts: 1,
        lastReason: "backend_unavailable",
      });
      expect(readMeta().identity?.reconcile?.abandonedAt).toBeUndefined();
      expect(readMeta().identity?.state).toBe("pending");
    });

    it("gives up on a pending identity that has been idle past the bound", async () => {
      hoisted.requireAcpRuntimeBackendMock.mockImplementation(() => {
        throw new AcpRuntimeError("ACP_BACKEND_UNAVAILABLE", "ACP runtime backend is currently unavailable.");
      });
      const idleAt = Date.now() - 40 * DAY_MS;
      const readMeta = seedPendingSession(
        { state: "pending", source: "ensure", acpxRecordId: "record-9", lastUpdatedAt: idleAt },
        idleAt,
      );

      const manager = new AcpSessionManager();
      const result = await manager.reconcilePendingSessionIdentities({ cfg: baseCfg });

      expect(result).toMatchObject({ checked: 1, failed: 1, abandoned: 1, skipped: 0 });
      expect(result.oldestPendingAt).toBe(idleAt);
      expect(readMeta().identity?.reconcile?.abandonedAt).toBeGreaterThan(0);
      expect(readMeta().identity?.reconcile?.lastReason).toBe("backend_unavailable");
      // Still pending, so a real turn resolves it as it always did.
      expect(readMeta().identity?.state).toBe("pending");
      expect(readMeta().lastActivityAt).toBe(idleAt);
    });

    it("skips an identity an earlier boot gave up on, and spawns nothing for it", async () => {
      const runtimeState = createRuntime();
      hoisted.requireAcpRuntimeBackendMock.mockReturnValue({ id: "acpx", runtime: runtimeState.runtime });
      const idleAt = Date.now() - 40 * DAY_MS;
      seedPendingSession(
        {
          state: "pending",
          source: "ensure",
          lastUpdatedAt: idleAt,
          reconcile: {
            attempts: 1,
            lastReason: "backend_unavailable",
            lastAttemptAt: idleAt,
            firstFailedAt: idleAt,
            abandonedAt: idleAt,
          },
        },
        idleAt,
      );

      const manager = new AcpSessionManager();
      const result = await manager.reconcilePendingSessionIdentities({ cfg: baseCfg });

      expect(result).toMatchObject({ checked: 1, resolved: 0, failed: 0, abandoned: 0, skipped: 1 });
      expect(result.failures).toEqual([]);
      expect(result.pendingByAgent).toEqual({ claude: 1 });
      expect(runtimeState.ensureSession).not.toHaveBeenCalled();
      expect(hoisted.upsertAcpSessionMetaMock).not.toHaveBeenCalled();
    });

    it("records an attempt that finishes without a stable session id", async () => {
      const runtimeState = createRuntime();
      runtimeState.getStatus.mockResolvedValue({ summary: "status=alive", details: { status: "alive" } });
      hoisted.requireAcpRuntimeBackendMock.mockReturnValue({ id: "acpx", runtime: runtimeState.runtime });
      const readMeta = seedPendingSession(
        { state: "pending", source: "ensure", acpxRecordId: "record-9", lastUpdatedAt: Date.now() },
        Date.now(),
      );

      const manager = new AcpSessionManager();
      const result = await manager.reconcilePendingSessionIdentities({ cfg: baseCfg });

      expect(result).toMatchObject({ checked: 1, resolved: 0, failed: 0, unresolved: 1 });
      expect(result.failures).toEqual([{ reason: "runtime_unresolved", count: 1, sessionKeys: [sessionKey] }]);
      expect(readMeta().identity?.reconcile?.lastReason).toBe("runtime_unresolved");
    });

    it("reports a failed session scan instead of dropping it into verbose logging", async () => {
      hoisted.listAcpSessionEntriesMock.mockRejectedValue(new Error("sessions store unreadable"));

      const manager = new AcpSessionManager();
      const result = await manager.reconcilePendingSessionIdentities({ cfg: baseCfg });

      expect(result).toMatchObject({ checked: 0, failed: 1 });
      expect(result.failures).toEqual([{ reason: "runtime_error", count: 1, sessionKeys: [] }]);
    });
  });

  it("preserves existing ACP session identifiers when ensure returns none", async () => {
    const runtimeState = createRuntime();
    runtimeState.ensureSession.mockResolvedValue({
      sessionKey: "agent:codex:acp:session-1",
      backend: "acpx",
      runtimeSessionName: "runtime-2",
    });
    runtimeState.getStatus.mockResolvedValue({
      summary: "status=alive",
      details: { status: "alive" },
    });
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: runtimeState.runtime,
    });
    hoisted.readAcpSessionEntryMock.mockReturnValue({
      sessionKey: "agent:codex:acp:session-1",
      storeSessionKey: "agent:codex:acp:session-1",
      acp: {
        ...readySessionMeta(),
        identity: {
          state: "resolved",
          source: "status",
          acpxSessionId: "acpx-stable",
          agentSessionId: "agent-stable",
          lastUpdatedAt: Date.now(),
        },
      },
    });

    const manager = new AcpSessionManager();
    const status = await manager.getSessionStatus({
      cfg: baseCfg,
      sessionKey: "agent:codex:acp:session-1",
    });

    expect(status.identity?.acpxSessionId).toBe("acpx-stable");
    expect(status.identity?.agentSessionId).toBe("agent-stable");
  });

  it("applies persisted runtime options before running turns", async () => {
    const runtimeState = createRuntime();
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: runtimeState.runtime,
    });
    hoisted.readAcpSessionEntryMock.mockReturnValue({
      sessionKey: "agent:codex:acp:session-1",
      storeSessionKey: "agent:codex:acp:session-1",
      acp: {
        ...readySessionMeta(),
        runtimeOptions: {
          runtimeMode: "plan",
          model: "openai-codex/gpt-5.4",
          permissionProfile: "strict",
          timeoutSeconds: 120,
        },
      },
    });

    const manager = new AcpSessionManager();
    await manager.runTurn({
      cfg: baseCfg,
      sessionKey: "agent:codex:acp:session-1",
      text: "do work",
      mode: "prompt",
      requestId: "run-1",
    });

    expect(runtimeState.setMode).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: "plan",
      }),
    );
    // The model and effort are separate adapter controls in ACPX 0.12+.
    expect(runtimeState.setConfigOption).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "model",
        value: "gpt-5.4",
      }),
    );
    expect(runtimeState.setConfigOption).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "thought_level",
        value: "high",
      }),
    );
    expect(runtimeState.setConfigOption).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "approval_policy",
        value: "strict",
      }),
    );
    expect(runtimeState.setConfigOption).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "timeout",
        value: "120",
      }),
    );
  });

  it("names a pinned model the harness does not advertise in the turn's first status line, and sends none", async () => {
    // old tracker #852: the pin is dropped so the agent keeps its own default,
    // and the turn says so before the harness's own events. Fake ids only.
    const runtimeState = createRuntime();
    runtimeState.getStatus.mockResolvedValue({
      summary: "status=alive",
      availableModels: ["some-cli-only-model"],
      currentModel: "some-cli-only-model",
      details: { status: "alive" },
    });
    runtimeState.runTurn.mockImplementation(async function* () {
      yield { type: "text_delta" as const, text: "done" };
      yield { type: "done" as const };
    });
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: runtimeState.runtime,
    });
    hoisted.readAcpSessionEntryMock.mockReturnValue({
      sessionKey: "agent:codex:acp:session-1",
      storeSessionKey: "agent:codex:acp:session-1",
      acp: { ...readySessionMeta(), runtimeOptions: { model: "operator-typed-model" }, modelPinned: true },
    });
    const events: Array<{ type: string; text?: string }> = [];

    const manager = new AcpSessionManager();
    await manager.runTurn({
      cfg: baseCfg,
      sessionKey: "agent:codex:acp:session-1",
      text: "do work",
      mode: "prompt",
      requestId: "run-1",
      onEvent: (event) => {
        events.push(event as { type: string; text?: string });
      },
    });

    expect(events[0]).toEqual({
      type: "status",
      text: "The codex agent doesn't offer operator-typed-model, the model pinned for it; used its own default, some-cli-only-model.",
      modelNotice: true,
    });
    expect(events.map((event) => event.type)).toEqual(["status", "text_delta", "done"]);
    expect(runtimeState.setConfigOption).not.toHaveBeenCalledWith(expect.objectContaining({ key: "model" }));
  });

  it.each(["oneshot", "persistent"] as const)(
    "records the model the agent reports as current on a %s session's row (old tracker #852)",
    async (mode) => {
      // A pin the agent lacks is not sent, so the agent's own current model is
      // the one used, and the row says so after the turn. Fake ids only.
      const runtimeState = createRuntime();
      runtimeState.getStatus.mockResolvedValue({
        summary: "status=alive",
        availableModels: ["some-cli-only-model"],
        currentModel: "some-cli-only-model",
        details: { status: "alive" },
      });
      hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
        id: "acpx",
        runtime: runtimeState.runtime,
      });
      let currentMeta: SessionAcpMeta = {
        ...readySessionMeta({ mode }),
        runtimeOptions: { model: "operator-typed-model" },
      };
      hoisted.readAcpSessionEntryMock.mockImplementation((paramsUnknown: unknown) => {
        const sessionKey = (paramsUnknown as { sessionKey?: string }).sessionKey ?? "agent:codex:acp:session-1";
        return { sessionKey, storeSessionKey: sessionKey, acp: currentMeta };
      });
      hoisted.upsertAcpSessionMetaMock.mockImplementation(async (paramsUnknown: unknown) => {
        const params = paramsUnknown as {
          mutate: (
            current: SessionAcpMeta | undefined,
            entry: { acp?: SessionAcpMeta } | undefined,
          ) => SessionAcpMeta | null | undefined;
        };
        const next = params.mutate(currentMeta, { acp: currentMeta });
        if (next) {
          currentMeta = next;
        }
        return { sessionId: "session-1", updatedAt: Date.now(), acp: currentMeta };
      });

      const manager = new AcpSessionManager();
      await manager.runTurn({
        cfg: baseCfg,
        sessionKey: "agent:codex:acp:session-1",
        text: "do work",
        mode: "prompt",
        requestId: "run-1",
      });

      expect(currentMeta.currentModel).toBe("some-cli-only-model");
      // It survives the state writes around the turn.
      expect(currentMeta.state).toBe("idle");
    },
  );

  it("follows the model a persistent session's agent reports after the turn", async () => {
    // Before the prompt (the controls' read and their confirmation) the agent
    // reports one model; the post-turn status reports another, and the row
    // follows it.
    const runtimeState = createRuntime();
    const before = { summary: "status=alive", currentModel: "cli-model-before", details: { status: "alive" } };
    runtimeState.getStatus
      .mockResolvedValueOnce(before)
      .mockResolvedValueOnce(before)
      .mockResolvedValue({ summary: "status=alive", currentModel: "cli-model-after", details: { status: "alive" } });
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: runtimeState.runtime,
    });
    let currentMeta: SessionAcpMeta = readySessionMeta();
    hoisted.readAcpSessionEntryMock.mockImplementation((paramsUnknown: unknown) => {
      const sessionKey = (paramsUnknown as { sessionKey?: string }).sessionKey ?? "agent:codex:acp:session-1";
      return { sessionKey, storeSessionKey: sessionKey, acp: currentMeta };
    });
    hoisted.upsertAcpSessionMetaMock.mockImplementation(async (paramsUnknown: unknown) => {
      const params = paramsUnknown as {
        mutate: (
          current: SessionAcpMeta | undefined,
          entry: { acp?: SessionAcpMeta } | undefined,
        ) => SessionAcpMeta | null | undefined;
      };
      const next = params.mutate(currentMeta, { acp: currentMeta });
      if (next) {
        currentMeta = next;
      }
      return { sessionId: "session-1", updatedAt: Date.now(), acp: currentMeta };
    });

    const manager = new AcpSessionManager();
    await manager.runTurn({
      cfg: baseCfg,
      sessionKey: "agent:codex:acp:session-1",
      text: "do work",
      mode: "prompt",
      requestId: "run-1",
    });

    expect(runtimeState.getStatus).toHaveBeenCalledTimes(3);
    expect(currentMeta.currentModel).toBe("cli-model-after");
  });

  it("returns unsupported-control error when backend does not support set_config_option", async () => {
    const runtimeState = createRuntime();
    const unsupportedRuntime: AcpRuntime = {
      ensureSession: runtimeState.ensureSession as AcpRuntime["ensureSession"],
      runTurn: runtimeState.runTurn as AcpRuntime["runTurn"],
      getCapabilities: vi.fn(async () => ({ controls: [] })),
      cancel: runtimeState.cancel as AcpRuntime["cancel"],
      close: runtimeState.close as AcpRuntime["close"],
      routesThroughEndpoint: () => true,
    };
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: unsupportedRuntime,
    });
    hoisted.readAcpSessionEntryMock.mockReturnValue({
      sessionKey: "agent:codex:acp:session-1",
      storeSessionKey: "agent:codex:acp:session-1",
      acp: readySessionMeta(),
    });

    const manager = new AcpSessionManager();
    await expect(
      manager.setSessionConfigOption({
        cfg: baseCfg,
        sessionKey: "agent:codex:acp:session-1",
        key: "model",
        value: "gpt-5.4",
      }),
    ).rejects.toMatchObject({
      code: "ACP_BACKEND_UNSUPPORTED_CONTROL",
    });
  });

  it("rejects invalid runtime option values before backend controls run", async () => {
    const runtimeState = createRuntime();
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: runtimeState.runtime,
    });
    hoisted.readAcpSessionEntryMock.mockReturnValue({
      sessionKey: "agent:codex:acp:session-1",
      storeSessionKey: "agent:codex:acp:session-1",
      acp: readySessionMeta(),
    });

    const manager = new AcpSessionManager();
    await expect(
      manager.setSessionConfigOption({
        cfg: baseCfg,
        sessionKey: "agent:codex:acp:session-1",
        key: "timeout",
        value: "not-a-number",
      }),
    ).rejects.toMatchObject({
      code: "ACP_INVALID_RUNTIME_OPTION",
    });
    expect(runtimeState.setConfigOption).not.toHaveBeenCalled();

    await expect(
      manager.updateSessionRuntimeOptions({
        cfg: baseCfg,
        sessionKey: "agent:codex:acp:session-1",
        patch: { cwd: "relative/path" },
      }),
    ).rejects.toMatchObject({
      code: "ACP_INVALID_RUNTIME_OPTION",
    });
  });

  it("can close and clear metadata when backend is unavailable", async () => {
    hoisted.readAcpSessionEntryMock.mockReturnValue({
      sessionKey: "agent:codex:acp:session-1",
      storeSessionKey: "agent:codex:acp:session-1",
      acp: readySessionMeta(),
    });
    hoisted.requireAcpRuntimeBackendMock.mockImplementation(() => {
      throw new AcpRuntimeError(
        "ACP_BACKEND_MISSING",
        "ACP runtime backend is not configured. Install and enable the acpx runtime plugin.",
      );
    });

    const manager = new AcpSessionManager();
    const result = await manager.closeSession({
      cfg: baseCfg,
      sessionKey: "agent:codex:acp:session-1",
      reason: "manual-close",
      allowBackendUnavailable: true,
      clearMeta: true,
    });

    expect(result.runtimeClosed).toBe(false);
    expect(result.runtimeNotice).toContain("not configured");
    expect(result.metaCleared).toBe(true);
    expect(hoisted.upsertAcpSessionMetaMock).toHaveBeenCalled();
  });

  it("surfaces metadata clear errors during closeSession", async () => {
    hoisted.readAcpSessionEntryMock.mockReturnValue({
      sessionKey: "agent:codex:acp:session-1",
      storeSessionKey: "agent:codex:acp:session-1",
      acp: readySessionMeta(),
    });
    hoisted.requireAcpRuntimeBackendMock.mockImplementation(() => {
      throw new AcpRuntimeError(
        "ACP_BACKEND_MISSING",
        "ACP runtime backend is not configured. Install and enable the acpx runtime plugin.",
      );
    });
    hoisted.upsertAcpSessionMetaMock.mockRejectedValueOnce(new Error("disk locked"));

    const manager = new AcpSessionManager();
    await expect(
      manager.closeSession({
        cfg: baseCfg,
        sessionKey: "agent:codex:acp:session-1",
        reason: "manual-close",
        allowBackendUnavailable: true,
        clearMeta: true,
      }),
    ).rejects.toThrow("disk locked");
  });

  it("fails closed when the session's settled pool refuses the harness on turn resume", async () => {
    const runtimeState = createRuntime();
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: runtimeState.runtime,
    });
    hoisted.readAcpSessionEntryMock.mockReturnValue({
      sessionKey: "agent:codex:acp:session-1",
      storeSessionKey: "agent:codex:acp:session-1",
      acp: readySessionMeta(),
    });
    hoisted.checkHarnessSessionPoolAllowedMock.mockResolvedValueOnce({
      ok: false,
      code: "pool_harness_not_allowed",
      error: 'Account pool "Strict" does not allow Codex. Nothing was started.',
    });

    const manager = new AcpSessionManager();
    await expect(
      manager.runTurn({
        cfg: baseCfg,
        sessionKey: "agent:codex:acp:session-1",
        text: "blocked turn",
        mode: "prompt",
        requestId: "r-pool-refused",
      }),
    ).rejects.toMatchObject({
      code: "ACP_SESSION_INIT_FAILED",
      message: expect.stringContaining("does not allow Codex"),
    });
    expect(runtimeState.ensureSession).not.toHaveBeenCalled();
    expect(runtimeState.runTurn).not.toHaveBeenCalled();
  });

  it("withdraws a queued turn waiting on the session actor before it starts without calling onTurnStart or cutting the running turn", async () => {
    const runtimeState = createRuntime();
    let releaseFirst!: () => void;
    let firstEntered!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      firstEntered = resolve;
    });
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    runtimeState.runTurn.mockImplementation(async function* (input: { requestId: string }) {
      if (input.requestId === "r-first") {
        firstEntered();
        await firstGate;
      }
      yield { type: "text_delta", text: `done:${input.requestId}` };
      yield { type: "done", stopReason: "end_turn" };
    });
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: runtimeState.runtime,
    });
    hoisted.readAcpSessionEntryMock.mockReturnValue({
      sessionKey: "agent:codex:acp:session-1",
      storeSessionKey: "agent:codex:acp:session-1",
      acp: readySessionMeta(),
    });

    const manager = new AcpSessionManager();
    const firstTurn = manager.runTurn({
      cfg: baseCfg,
      sessionKey: "agent:codex:acp:session-1",
      text: "first turn",
      mode: "prompt",
      requestId: "r-first",
    });
    await firstStarted;

    const withdraw = new AbortController();
    const secondOnStart = vi.fn();
    const secondOnSettled = vi.fn();
    const secondTurn = manager.runTurn({
      cfg: baseCfg,
      sessionKey: "agent:codex:acp:session-1",
      text: "waiting notice",
      mode: "steer",
      requestId: "r-second",
      withdrawSignal: withdraw.signal,
      onTurnStart: secondOnStart,
      onTurnSettled: secondOnSettled,
    });

    await sleep(25);
    expect(secondOnStart).not.toHaveBeenCalled();
    expect(runtimeState.cancel).not.toHaveBeenCalled();

    withdraw.abort(new Error("operator takes precedence"));
    await expect(secondTurn).rejects.toMatchObject({
      name: "CommandLaneWithdrawnError",
      commandLaneCancelled: true,
    });
    expect(secondOnStart).not.toHaveBeenCalled();
    expect(secondOnSettled).not.toHaveBeenCalled();

    releaseFirst();
    await firstTurn;
    await sleep(25);
    expect(secondOnStart).not.toHaveBeenCalled();
    expect(secondOnSettled).not.toHaveBeenCalled();
    expect(runtimeState.runTurn).toHaveBeenCalledTimes(1);
  });

  it("does not withdraw an ACP turn once it has taken the session actor and called onTurnStart", async () => {
    const runtimeState = createRuntime();
    let releaseFirst!: () => void;
    let firstEntered!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      firstEntered = resolve;
    });
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    runtimeState.runTurn.mockImplementation(async function* () {
      firstEntered();
      await firstGate;
      yield { type: "text_delta", text: "ok" };
      yield { type: "done", stopReason: "end_turn" };
    });
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: runtimeState.runtime,
    });
    hoisted.readAcpSessionEntryMock.mockReturnValue({
      sessionKey: "agent:codex:acp:session-1",
      storeSessionKey: "agent:codex:acp:session-1",
      acp: readySessionMeta(),
    });

    const withdraw = new AbortController();
    const onTurnStart = vi.fn();
    const manager = new AcpSessionManager();
    const turn = manager.runTurn({
      cfg: baseCfg,
      sessionKey: "agent:codex:acp:session-1",
      text: "already running",
      mode: "prompt",
      requestId: "r-started",
      withdrawSignal: withdraw.signal,
      onTurnStart,
    });

    await firstStarted;
    expect(onTurnStart).toHaveBeenCalledTimes(1);

    withdraw.abort(new Error("operator takes precedence"));
    releaseFirst();
    await expect(turn).resolves.toBeUndefined();
    expect(runtimeState.cancel).not.toHaveBeenCalled();
  });
});
