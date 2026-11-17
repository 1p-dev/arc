import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionAcpMeta } from "../../config/sessions/types.js";
import { harnessWaitIsOver, harnessWaitOf } from "../harness-wait.js";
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
    if (next === null) {
      return null;
    }
    const nextEntry = { ...entry, acp: next };
    hoisted.store.set(params.sessionKey, nextEntry);
    return nextEntry;
  },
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

    expect(await manager.recordWait({ cfg, sessionKey: "agent:claude:acp:nobody", until: 5_000 })).toBe(false);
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

  it("ignores a record that is not whole", () => {
    expect(harnessWaitOf(KEY, undefined)).toBeUndefined();
    expect(harnessWaitOf(KEY, {})).toBeUndefined();
    expect(
      harnessWaitOf(KEY, { waiting: { until: Number.NaN, since: 1, reason: "all-accounts-resting" } }),
    ).toBeUndefined();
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
