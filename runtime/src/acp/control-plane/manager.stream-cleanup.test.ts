import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionAcpMeta } from "../../config/sessions/types.js";
import type { AcpRuntime, AcpRuntimeCapabilities } from "../runtime/types.js";

const hoisted = vi.hoisted(() => {
  const listAcpSessionEntriesMock = vi.fn();
  const readAcpSessionEntryMock = vi.fn();
  const upsertAcpSessionMetaMock = vi.fn();
  const requireAcpRuntimeBackendMock = vi.fn();
  return {
    listAcpSessionEntriesMock,
    readAcpSessionEntryMock,
    upsertAcpSessionMetaMock,
    requireAcpRuntimeBackendMock,
  };
});

vi.mock("../runtime/session-meta.js", () => ({
  listAcpSessionEntries: (params: unknown) => hoisted.listAcpSessionEntriesMock(params),
  // The real read returns the stored row as `entry` with its `acp` beside it (`session-meta.ts`), and the manager reads
  // `entry` (`resolveSession`). Fixtures here give only `acp`, so fill `entry` from it the way the real read would.
  readAcpSessionEntry: (params: unknown) => {
    const read = hoisted.readAcpSessionEntryMock(params) as { acp?: unknown; entry?: unknown } | null | undefined;
    if (!read || read.entry !== undefined || read.acp === undefined) {
      return read;
    }
    return { ...read, entry: { acp: read.acp } };
  },
  upsertAcpSessionMeta: (params: unknown) => hoisted.upsertAcpSessionMetaMock(params),
}));

vi.mock("./harness-endpoint.runtime.js", () => ({
  harnessPoolRoutingAccount: async () => "routes",
  harnessSessionWasRouted: async () => true,
  readHarnessEndpointModels: async () => ({ main: "claude-opus-5-5", served: [] }),
  ensureHarnessSessionKey: async () => ({ keyId: "ak_test" }),
  endTakenHarnessSessionKey: async () => {},
  checkHarnessSessionPoolAllowed: async () => ({ ok: true }),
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
    backend: "arc",
    dispatch: { enabled: true },
  },
} as const satisfies Partial<PlayerOneConfig>;

function createRuntime() {
  let seq = 0;
  const ensureSession = vi.fn(
    async (input: { sessionKey: string; agent: string; mode: "persistent" | "oneshot"; cwd?: string }) => {
      seq += 1;
      return {
        sessionKey: input.sessionKey,
        backend: "arc",
        runtimeSessionName: `${input.sessionKey}:${seq}`,
        ...(input.cwd ? { cwd: input.cwd } : {}),
      };
    },
  );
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
  const runtime: AcpRuntime = {
    ensureSession,
    runTurn,
    getCapabilities,
    getStatus,
    setMode,
    setConfigOption,
    cancel,
    close,
    routesThroughEndpoint: () => true,
  };
  return { runtime, ensureSession, runTurn, cancel, close, getStatus };
}

function readyMeta(overrides: Partial<SessionAcpMeta> = {}): SessionAcpMeta {
  return {
    backend: "arc",
    agent: "codex",
    runtimeSessionName: "runtime:codex:1",
    mode: "persistent",
    cwd: "/work/a",
    state: "idle",
    lastActivityAt: Date.now(),
    identity: {
      state: "resolved",
      source: "status",
      acpxSessionId: "acp-stored-1",
      lastUpdatedAt: Date.now(),
    },
    ...overrides,
  };
}

describe("AcpSessionManager stream cleanup and no-extra-launch invariants", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    ({ AcpSessionManager } = await import("./manager.js"));
    ({ AcpRuntimeError } = await import("../runtime/errors.js"));
    hoisted.listAcpSessionEntriesMock.mockReturnValue([]);
    hoisted.upsertAcpSessionMetaMock.mockResolvedValue(null);
  });

  it("closes the displaced cached runtime handle when updateSessionRuntimeOptions changes cwd", async () => {
    const rt = createRuntime();
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({ id: "arc", runtime: rt.runtime });
    let storedMeta = readyMeta({ cwd: "/work/a" });
    hoisted.readAcpSessionEntryMock.mockImplementation(() => ({
      sessionKey: "agent:codex:acp:s-cwd",
      storeSessionKey: "agent:codex:acp:s-cwd",
      acp: storedMeta,
    }));
    hoisted.upsertAcpSessionMetaMock.mockImplementation(
      async (params: {
        mutate: (current: SessionAcpMeta | undefined, entry: { acp?: SessionAcpMeta }) => SessionAcpMeta | null;
      }) => {
        const next = params.mutate(storedMeta, { acp: storedMeta });
        if (next) {
          storedMeta = next;
        }
        return null;
      },
    );

    const manager = new AcpSessionManager();
    await manager.runTurn({
      cfg: baseCfg as PlayerOneConfig,
      sessionKey: "agent:codex:acp:s-cwd",
      text: "hello",
      mode: "prompt",
      requestId: "r1",
    });
    expect(rt.ensureSession).toHaveBeenCalledTimes(1);
    expect(rt.close).not.toHaveBeenCalled();

    await manager.updateSessionRuntimeOptions({
      cfg: baseCfg as PlayerOneConfig,
      sessionKey: "agent:codex:acp:s-cwd",
      patch: { cwd: "/work/b" },
    });

    expect(rt.close).toHaveBeenCalledTimes(1);
    expect(rt.close).toHaveBeenCalledWith(
      expect.objectContaining({
        handle: expect.objectContaining({ sessionKey: "agent:codex:acp:s-cwd" }),
        reason: "runtime-options-cwd-changed",
      }),
    );
    expect(rt.ensureSession).toHaveBeenCalledTimes(1);
  });

  it("closes a displaced cached handle on config mismatch even if the replacement ensureSession fails", async () => {
    const rt = createRuntime();
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({ id: "arc", runtime: rt.runtime });
    let storedMeta = readyMeta({ cwd: "/work/a" });
    hoisted.readAcpSessionEntryMock.mockImplementation(() => ({
      sessionKey: "agent:codex:acp:s-mismatch",
      storeSessionKey: "agent:codex:acp:s-mismatch",
      acp: storedMeta,
    }));

    const manager = new AcpSessionManager();
    await manager.runTurn({
      cfg: baseCfg as PlayerOneConfig,
      sessionKey: "agent:codex:acp:s-mismatch",
      text: "first",
      mode: "prompt",
      requestId: "r1",
    });
    expect(rt.ensureSession).toHaveBeenCalledTimes(1);

    // Persisted cwd changed externally while cached handle still points at /work/a.
    storedMeta = readyMeta({ cwd: "/work/b" });
    rt.ensureSession.mockRejectedValueOnce(new Error("spawn refused"));

    await expect(
      manager.runTurn({
        cfg: baseCfg as PlayerOneConfig,
        sessionKey: "agent:codex:acp:s-mismatch",
        text: "second",
        mode: "prompt",
        requestId: "r2",
      }),
    ).rejects.toThrow();

    expect(rt.close).toHaveBeenCalledTimes(1);
    expect(rt.close).toHaveBeenCalledWith(
      expect.objectContaining({
        handle: expect.objectContaining({ sessionKey: "agent:codex:acp:s-mismatch" }),
        reason: "runtime-handle-replaced",
      }),
    );
  });

  it("closes an uncached session without calling ensureSession (no extra launch)", async () => {
    const rt = createRuntime();
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({ id: "arc", runtime: rt.runtime });
    hoisted.readAcpSessionEntryMock.mockReturnValue({
      sessionKey: "agent:codex:acp:s-uncached",
      storeSessionKey: "agent:codex:acp:s-uncached",
      acp: readyMeta(),
    });

    const manager = new AcpSessionManager();
    const result = await manager.closeSession({
      cfg: baseCfg as PlayerOneConfig,
      sessionKey: "agent:codex:acp:s-uncached",
      reason: "manual-close",
    });

    expect(result.runtimeClosed).toBe(true);
    expect(rt.ensureSession).not.toHaveBeenCalled();
    expect(rt.close).toHaveBeenCalledTimes(1);
    expect(rt.close).toHaveBeenCalledWith({
      handle: expect.objectContaining({
        sessionKey: "agent:codex:acp:s-uncached",
        backend: "arc",
        runtimeSessionName: "runtime:codex:1",
        cwd: "/work/a",
      }),
      reason: "manual-close",
    });
  });

  it("resets runtime options on an uncached session without calling ensureSession (no extra launch)", async () => {
    const rt = createRuntime();
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({ id: "arc", runtime: rt.runtime });
    hoisted.readAcpSessionEntryMock.mockReturnValue({
      sessionKey: "agent:codex:acp:s-reset",
      storeSessionKey: "agent:codex:acp:s-reset",
      acp: readyMeta(),
    });

    const manager = new AcpSessionManager();
    await manager.resetSessionRuntimeOptions({
      cfg: baseCfg as PlayerOneConfig,
      sessionKey: "agent:codex:acp:s-reset",
    });

    expect(rt.ensureSession).not.toHaveBeenCalled();
    expect(rt.close).toHaveBeenCalledTimes(1);
    expect(rt.close).toHaveBeenCalledWith({
      handle: expect.objectContaining({
        sessionKey: "agent:codex:acp:s-reset",
        backend: "arc",
        runtimeSessionName: "runtime:codex:1",
      }),
      reason: "reset-runtime-options",
    });
  });

  it("still surfaces backend unavailable on uncached closeSession when allowBackendUnavailable is true", async () => {
    hoisted.readAcpSessionEntryMock.mockReturnValue({
      sessionKey: "agent:codex:acp:s-missing",
      storeSessionKey: "agent:codex:acp:s-missing",
      acp: readyMeta(),
    });
    hoisted.requireAcpRuntimeBackendMock.mockImplementation(() => {
      throw new AcpRuntimeError("ACP_BACKEND_MISSING", "backend missing");
    });

    const manager = new AcpSessionManager();
    const result = await manager.closeSession({
      cfg: baseCfg as PlayerOneConfig,
      sessionKey: "agent:codex:acp:s-missing",
      reason: "manual-close",
      allowBackendUnavailable: true,
    });

    expect(result.runtimeClosed).toBe(false);
    expect(result.runtimeNotice).toContain("backend missing");
  });
});
