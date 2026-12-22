import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionAcpMeta } from "../../config/sessions/types.js";
import { __testing as startupTesting, holdAcpBackendsForStartup } from "../runtime/backend-startup.js";
import { AcpRuntimeError } from "../runtime/errors.js";
import type { AcpRuntime } from "../runtime/types.js";
import { AcpSessionManager } from "./manager.js";

/**
 * Roll 55 on mai: the gateway restarted mid-turn, and the boot resumed the
 * harness's turn 1.4 s before acpx registered its backend. The turn failed with
 * "ACP runtime backend is not configured" and, consumed when claimed, was never
 * run again. A turn at boot now waits for its backend and runs once it is there.
 */

const hoisted = vi.hoisted(() => ({
  requireAcpRuntimeBackendMock: vi.fn(),
}));

const KEY = "agent:claude:acp:restart-1";

vi.mock("../runtime/session-meta.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../runtime/session-meta.js")>()),
  listAcpSessionEntries: async () => [],
  readAcpSessionEntry: (params: { sessionKey: string }) => {
    const acp = {
      backend: "acpx",
      agent: "claude",
      runtimeSessionName: "runtime-1",
      mode: "persistent",
      state: "idle",
      lastActivityAt: Date.now(),
    } satisfies SessionAcpMeta;
    // The manager reads the row's `entry.acp` (`resolveSession`), as the real read returns it (`session-meta.ts`).
    return { sessionKey: params.sessionKey, storeSessionKey: params.sessionKey, entry: { acp }, acp };
  },
  upsertAcpSessionMeta: async () => null,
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

const cfg = { acp: { enabled: true, backend: "acpx", dispatch: { enabled: true } } } as const;

function createRuntime() {
  const ensureSession = vi.fn(async (input: { sessionKey: string }) => ({
    sessionKey: input.sessionKey,
    backend: "acpx",
    runtimeSessionName: `${input.sessionKey}:runtime`,
  }));
  const runTurn = vi.fn(async function* () {
    yield { type: "text_delta" as const, text: "resumed" };
    yield { type: "done" as const };
  });
  const runtime: AcpRuntime = {
    ensureSession,
    runTurn,
    getCapabilities: vi.fn(async () => ({
      controls: ["session/set_mode" as const, "session/set_config_option" as const, "session/status" as const],
    })),
    getStatus: vi.fn(async () => ({ summary: "status=alive", details: { status: "alive" } })),
    setMode: vi.fn(async () => {}),
    setConfigOption: vi.fn(async () => {}),
    cancel: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    routesThroughEndpoint: () => true,
  };
  return { runtime, ensureSession, runTurn };
}

function resumeTurn(manager: AcpSessionManager) {
  return manager.runTurn({ cfg, sessionKey: KEY, text: "resume", mode: "steer", requestId: "restart-run" });
}

describe("an ACP turn at boot and its backend", () => {
  beforeEach(() => {
    hoisted.requireAcpRuntimeBackendMock.mockReset();
  });
  afterEach(() => {
    startupTesting.resetAcpBackendStartupForTests();
  });

  it("is resumed once the backend registers and is ready, not failed", async () => {
    const { runtime, runTurn } = createRuntime();
    holdAcpBackendsForStartup();
    let calls = 0;
    hoisted.requireAcpRuntimeBackendMock.mockImplementation(() => {
      calls += 1;
      if (calls === 1) {
        throw new AcpRuntimeError("ACP_BACKEND_MISSING", "ACP runtime backend is not configured.");
      }
      if (calls === 2) {
        throw new AcpRuntimeError("ACP_BACKEND_UNAVAILABLE", "ACP runtime backend is currently unavailable.");
      }
      return { id: "acpx", runtime };
    });

    await resumeTurn(new AcpSessionManager());

    expect(calls).toBe(3);
    expect(runTurn).toHaveBeenCalledTimes(1);
  });

  it("fails at once when plugin services have started without one", async () => {
    holdAcpBackendsForStartup()();
    hoisted.requireAcpRuntimeBackendMock.mockImplementation(() => {
      throw new AcpRuntimeError("ACP_BACKEND_MISSING", "ACP runtime backend is not configured.");
    });

    await expect(resumeTurn(new AcpSessionManager())).rejects.toMatchObject({ code: "ACP_BACKEND_MISSING" });
    expect(hoisted.requireAcpRuntimeBackendMock).toHaveBeenCalledTimes(1);
  });

  it("does not wait outside a boot", async () => {
    hoisted.requireAcpRuntimeBackendMock.mockImplementation(() => {
      throw new AcpRuntimeError("ACP_BACKEND_UNAVAILABLE", "ACP runtime backend is currently unavailable.");
    });

    await expect(resumeTurn(new AcpSessionManager())).rejects.toMatchObject({ code: "ACP_BACKEND_UNAVAILABLE" });
    expect(hoisted.requireAcpRuntimeBackendMock).toHaveBeenCalledTimes(1);
  });

  it("forwards waitForComputer on a turn ensure and omits it on non-turn operations", async () => {
    const { runtime, ensureSession } = createRuntime();
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({ id: "acpx", runtime });
    const controller = new AbortController();
    const manager = new AcpSessionManager();

    await manager.runTurn({
      cfg,
      sessionKey: KEY,
      text: "resume",
      mode: "steer",
      requestId: "restart-run",
      signal: controller.signal,
    });
    // The turn forwards its own seat-wait signal, which the caller's signal aborts (`manager.core.ts`, runTurn), not the
    // caller's signal object itself.
    expect(ensureSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: KEY,
        waitForComputer: { signal: expect.any(AbortSignal) },
      }),
    );

    const statusManager = new AcpSessionManager();
    await statusManager.getSessionStatus({ cfg, sessionKey: KEY });
    const lastEnsureCall = ensureSession.mock.calls.at(-1)?.[0] as { waitForComputer?: unknown } | undefined;
    expect(lastEnsureCall?.waitForComputer).toBeUndefined();
  });
});
