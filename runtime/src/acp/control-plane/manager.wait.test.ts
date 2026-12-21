import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionAcpMeta } from "../../config/sessions/types.js";
import { carryHarnessWait, harnessWaitIsOver, harnessWaitOf } from "../harness-wait.js";
import type { AcpRuntime, AcpRuntimeEvent } from "../runtime/types.js";

/**
 * The record of a harness session that waits for an account to reset, and the
 * manager's read of whether it holds a live turn: the two things the heartbeat
 * (`gateway/harness-heartbeat.ts`) reads from the control plane.
 */

const hoisted = vi.hoisted(() => ({
  store: new Map<string, { acp?: SessionAcpMeta }>(),
  requireAcpRuntimeBackendMock: vi.fn(),
}));

vi.mock("../runtime/session-meta.js", () => ({
  listAcpSessionEntries: async () => [],
  readAcpSessionEntry: (params: { sessionKey: string }) => {
    const entry = hoisted.store.get(params.sessionKey);
    return entry ? { sessionKey: params.sessionKey, storeSessionKey: params.sessionKey, entry, acp: entry.acp } : null;
  },
  upsertAcpSessionMeta: async (params: {
    sessionKey: string;
    mutate: (current: SessionAcpMeta | undefined, entry: { acp?: SessionAcpMeta } | undefined) => unknown;
  }) => {
    const entry = hoisted.store.get(params.sessionKey);
    const next = params.mutate(entry?.acp, entry) as SessionAcpMeta | null | undefined;
    if (next === undefined) {
      return entry ?? null;
    }
    // As the real store does (`upsertAcpSessionMeta`): `null` drops the block and persists the row, when there is one.
    if (next === null) {
      if (!entry) {
        return null;
      }
      const { acp: _dropped, ...rest } = entry;
      hoisted.store.set(params.sessionKey, rest);
      return rest;
    }
    const nextEntry = { ...entry, acp: next };
    hoisted.store.set(params.sessionKey, nextEntry);
    return nextEntry;
  },
}));

// Every harness session runs only through Arc's endpoint, or does not start (`harness-endpoint.ts`): here the endpoint's
// reads answer that the session routes, so these tests keep to what they are about.
vi.mock("./harness-endpoint.runtime.js", () => ({
  harnessPoolRoutingAccount: async () => "routes",
  harnessSessionWasRouted: async () => true,
  readHarnessEndpointModels: async () => ({ main: "claude-opus-5-5", served: [] }),
  ensureHarnessSessionKey: async () => ({ keyId: "ak_test" }),
  endTakenHarnessSessionKey: async () => {},
  checkHarnessSessionPoolAllowed: async () => ({ ok: true }),
}));

vi.mock("../runtime/registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../runtime/registry.js")>()),
  requireAcpRuntimeBackend: (backendId?: string) => hoisted.requireAcpRuntimeBackendMock(backendId),
}));

let AcpSessionManager: typeof import("./manager.js").AcpSessionManager;

const cfg = { acp: { enabled: true, backend: "acpx", dispatch: { enabled: true } } } as const;
const KEY = "agent:claude:acp:wait-1";

function runtimeWith(turn: () => AsyncGenerator<AcpRuntimeEvent>): AcpRuntime {
  return {
    ensureSession: async (input) => ({
      sessionKey: input.sessionKey,
      backend: "acpx",
      runtimeSessionName: `${input.sessionKey}:${input.mode}:runtime-1`,
    }),
    runTurn: () => turn(),
    getStatus: async () => ({ summary: "status=alive", details: { status: "alive" } }),
    getCapabilities: async () => ({ controls: ["session/status"] }),
    setMode: async () => {},
    setConfigOption: async () => {},
    cancel: async () => {},
    close: async () => {},
    routesThroughEndpoint: () => true,
  };
}

describe("a harness session that waits for an account to reset", () => {
  beforeEach(async () => {
    vi.resetModules();
    ({ AcpSessionManager } = await import("./manager.js"));
    hoisted.store.clear();
    hoisted.requireAcpRuntimeBackendMock.mockReset();
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: runtimeWith(async function* () {
        yield { type: "done" as const };
      }),
    });
  });

  afterEach(() => {
    hoisted.store.clear();
  });

  it("records the wait on the session's own row, where the heartbeat reads it", async () => {
    const manager = new AcpSessionManager();
    await manager.initializeSession({ cfg, sessionKey: KEY, agent: "claude", mode: "persistent" });

    const recorded = await manager.recordWait({ cfg, sessionKey: KEY, until: 5_000, now: 1_000 });

    expect(recorded).toBe(true);
    const wait = harnessWaitOf(KEY, hoisted.store.get(KEY)?.acp);
    expect(wait).toEqual({ sessionKey: KEY, until: 5_000, since: 1_000, reason: "all-accounts-resting" });
    expect(harnessWaitIsOver(wait!, 4_999)).toBe(false);
    expect(harnessWaitIsOver(wait!, 5_000)).toBe(true);
  });

  it("records nothing for a session with no ACP record", async () => {
    const manager = new AcpSessionManager();
    const plain = {};
    hoisted.store.set("agent:main:plain", plain);

    expect(await manager.recordWait({ cfg, sessionKey: "agent:claude:acp:nobody", until: 5_000 })).toBe(false);
    // A row with no acp block: nothing recorded, and the row not rewritten (`manager.wait.store.test.ts` on the real store).
    expect(await manager.recordWait({ cfg, sessionKey: "agent:main:plain", until: 5_000 })).toBe(false);
    expect(hoisted.store.get("agent:main:plain")).toBe(plain);
  });

  it("ends the wait when the next turn starts, so a resumed session is not resumed again", async () => {
    const manager = new AcpSessionManager();
    await manager.initializeSession({ cfg, sessionKey: KEY, agent: "claude", mode: "persistent" });
    await manager.recordWait({ cfg, sessionKey: KEY, until: 5_000, now: 1_000 });
    expect(hoisted.store.get(KEY)?.acp?.waiting).toBeDefined();

    await manager.runTurn({ cfg, sessionKey: KEY, text: "continue", mode: "prompt", requestId: "r-1" });

    expect(hoisted.store.get(KEY)?.acp?.waiting).toBeUndefined();
    expect(hoisted.store.get(KEY)?.acp?.state).toBe("idle");
  });

  it("keeps the wait through the cut turn's own last writes, so the lane that records it need not write last", async () => {
    const manager = new AcpSessionManager();
    // The limit is met while the turn runs: the wait is recorded, then the
    // turn fails, and its failure and the bookkeeping after it write the row.
    // Set before the session starts: the manager keeps the runtime it started with.
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: runtimeWith(async function* () {
        await manager.recordWait({ cfg, sessionKey: KEY, until: 5_000, now: 1_000 });
        yield { type: "error" as const, message: "the harness stopped" };
      }),
    });
    await manager.initializeSession({ cfg, sessionKey: KEY, agent: "claude", mode: "persistent" });

    await expect(
      manager.runTurn({ cfg, sessionKey: KEY, text: "work", mode: "prompt", requestId: "r-cut" }),
    ).rejects.toThrow();

    const acp = hoisted.store.get(KEY)?.acp;
    expect(acp?.state).toBe("error");
    expect(harnessWaitOf(KEY, acp)).toMatchObject({ until: 5_000, since: 1_000 });
  });

  it("keeps the wait through a handle's re-ensure and an identity reconcile, which are no turn", async () => {
    const first = new AcpSessionManager();
    await first.initializeSession({ cfg, sessionKey: KEY, agent: "claude", mode: "persistent" });
    await first.recordWait({ cfg, sessionKey: KEY, until: 5_000, now: 1_000 });
    // Another manager holds no handle for it: its status read ensures one under
    // a new name and learns the session's ids, and both rewrite the row.
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: {
        ...runtimeWith(async function* () {
          yield { type: "done" as const };
        }),
        ensureSession: async (input: { sessionKey: string }) => ({
          sessionKey: input.sessionKey,
          backend: "acpx",
          runtimeSessionName: `${input.sessionKey}:runtime-2`,
        }),
        getStatus: async () => ({
          summary: "status=alive",
          backendSessionId: "backend-2",
          agentSessionId: "agent-2",
          details: { status: "alive" },
        }),
      },
    });

    await new AcpSessionManager().getSessionStatus({ cfg, sessionKey: KEY });

    const acp = hoisted.store.get(KEY)?.acp;
    expect(acp?.runtimeSessionName).toBe(`${KEY}:runtime-2`);
    expect(acp?.identity?.agentSessionId).toBe("agent-2");
    expect(harnessWaitOf(KEY, acp)).toMatchObject({ until: 5_000, since: 1_000 });
  });

  it("keeps the wait through a runtime options write, which is no turn", async () => {
    const manager = new AcpSessionManager();
    await manager.initializeSession({ cfg, sessionKey: KEY, agent: "claude", mode: "persistent" });
    await manager.recordWait({ cfg, sessionKey: KEY, until: 5_000, now: 1_000 });

    await manager.updateSessionRuntimeOptions({ cfg, sessionKey: KEY, patch: { timeoutSeconds: 90 } });

    const acp = hoisted.store.get(KEY)?.acp;
    expect(acp?.runtimeOptions?.timeoutSeconds).toBe(90);
    expect(harnessWaitOf(KEY, acp)).toMatchObject({ until: 5_000, since: 1_000 });
  });

  it("ends the wait on a cancel: whoever stopped the session does not want it sent on at the reset", async () => {
    const manager = new AcpSessionManager();
    await manager.initializeSession({ cfg, sessionKey: KEY, agent: "claude", mode: "persistent" });
    await manager.recordWait({ cfg, sessionKey: KEY, until: 5_000, now: 1_000 });

    await manager.cancelSession({ cfg, sessionKey: KEY, reason: "stop" });

    expect(hoisted.store.get(KEY)?.acp?.waiting).toBeUndefined();
  });

  it("is carried by a write made while its turn still runs: the limit is met, and the wait recorded, during the turn", () => {
    const waiting = { until: 5_000, since: 1_000, reason: "all-accounts-resting" } as const;

    expect(carryHarnessWait({ waiting })).toEqual({ waiting });
    expect(carryHarnessWait({})).toEqual({});
    expect(carryHarnessWait(undefined)).toEqual({});
  });

  it("ends the wait when the endpoint serves the session again, and leaves the rest of its record as it was", async () => {
    const manager = new AcpSessionManager();
    await manager.initializeSession({ cfg, sessionKey: KEY, agent: "claude", mode: "persistent" });
    await manager.recordWait({ cfg, sessionKey: KEY, until: 5_000, now: 1_000 });
    const { waiting: _waiting, ...before } = hoisted.store.get(KEY)?.acp ?? ({} as SessionAcpMeta);

    // A wait for another reset is not the one the caller saw: left.
    await manager.clearWait({ cfg, sessionKey: KEY, until: 9_000 });
    expect(hoisted.store.get(KEY)?.acp?.waiting).toBeDefined();

    await manager.clearWait({ cfg, sessionKey: KEY, until: 5_000 });

    expect(hoisted.store.get(KEY)?.acp).toEqual(before);
    // Nothing to end: no write.
    const untouched = hoisted.store.get(KEY);
    await manager.clearWait({ cfg, sessionKey: KEY });
    expect(hoisted.store.get(KEY)).toBe(untouched);
  });

  it("ignores a record that is not whole", () => {
    expect(harnessWaitOf(KEY, undefined)).toBeUndefined();
    expect(harnessWaitOf(KEY, {})).toBeUndefined();
    expect(
      harnessWaitOf(KEY, { waiting: { until: Number.NaN, since: 1, reason: "all-accounts-resting" } }),
    ).toBeUndefined();
  });

  describe("given up by the heartbeat", () => {
    const running = async (manager: InstanceType<typeof AcpSessionManager>) => {
      await manager.initializeSession({ cfg, sessionKey: KEY, agent: "claude", mode: "persistent" });
      const entry = hoisted.store.get(KEY)!;
      // As a crash leaves it: the row says running, and no turn is live.
      hoisted.store.set(KEY, { ...entry, acp: { ...entry.acp!, state: "running", lastActivityAt: 1_000 } });
    };

    it("stops saying it is running, so no later beat or process finds it cut off again", async () => {
      const manager = new AcpSessionManager();
      await running(manager);

      const givenUp = await manager.giveUpCutOff({ cfg, sessionKey: KEY, of: { kind: "orphan", since: 1_000 } });

      expect(givenUp).toBe(true);
      const acp = hoisted.store.get(KEY)?.acp;
      expect(acp?.state).toBe("error");
      expect(acp?.lastError).toBe("The turn was cut off, and it was not resumed.");
      expect(acp?.lastActivityAt).toBeGreaterThan(1_000);
    });

    it("is left as it is when a turn has run since: the row no longer says running", async () => {
      const manager = new AcpSessionManager();
      await manager.initializeSession({ cfg, sessionKey: KEY, agent: "claude", mode: "persistent" });
      const before = hoisted.store.get(KEY)?.acp;

      expect(await manager.giveUpCutOff({ cfg, sessionKey: KEY, of: { kind: "orphan", since: 1_000 } })).toBe(false);
      expect(hoisted.store.get(KEY)?.acp).toEqual(before);
    });

    it("is left as it is while a turn is live, whatever its row says", async () => {
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
        id: "acpx",
        runtime: runtimeWith(async function* () {
          await gate;
          yield { type: "done" as const };
        }),
      });
      const manager = new AcpSessionManager();
      await manager.initializeSession({ cfg, sessionKey: KEY, agent: "claude", mode: "persistent" });
      const turn = manager.runTurn({ cfg, sessionKey: KEY, text: "long job", mode: "prompt", requestId: "r-live" });
      await vi.waitFor(() => expect(hoisted.store.get(KEY)?.acp?.state).toBe("running"));

      expect(await manager.giveUpCutOff({ cfg, sessionKey: KEY, of: { kind: "orphan", since: 1_000 } })).toBe(false);
      expect(hoisted.store.get(KEY)?.acp?.state).toBe("running");

      release();
      await turn;
    });

    it("has its wait ended, and only the wait it was given up for", async () => {
      const manager = new AcpSessionManager();
      await manager.initializeSession({ cfg, sessionKey: KEY, agent: "claude", mode: "persistent" });
      await manager.recordWait({ cfg, sessionKey: KEY, until: 5_000, now: 1_000 });

      const other = await manager.giveUpCutOff({
        cfg,
        sessionKey: KEY,
        of: { kind: "reset", until: 9_000, since: 6_000 },
      });
      expect(other).toBe(false);
      expect(hoisted.store.get(KEY)?.acp?.waiting).toBeDefined();

      const same = await manager.giveUpCutOff({
        cfg,
        sessionKey: KEY,
        of: { kind: "reset", until: 5_000, since: 1_000 },
      });
      expect(same).toBe(true);
      expect(hoisted.store.get(KEY)?.acp?.waiting).toBeUndefined();
      expect(hoisted.store.get(KEY)?.acp?.state).toBe("idle");
    });
  });

  it("holds a live turn while one runs, and not before or after", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({
      id: "acpx",
      runtime: runtimeWith(async function* () {
        await gate;
        yield { type: "done" as const };
      }),
    });
    const manager = new AcpSessionManager();
    await manager.initializeSession({ cfg, sessionKey: KEY, agent: "claude", mode: "persistent" });
    expect(manager.hasLiveTurn(KEY)).toBe(false);

    const running = manager.runTurn({ cfg, sessionKey: KEY, text: "long job", mode: "prompt", requestId: "r-live" });
    await vi.waitFor(() => expect(manager.hasLiveTurn(KEY)).toBe(true));
    expect(hoisted.store.get(KEY)?.acp?.state).toBe("running");

    release();
    await running;
    expect(manager.hasLiveTurn(KEY)).toBe(false);
  });
});
