import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionAcpMeta } from "../../config/sessions/types.js";
import { registerAcpRuntimeBackend, unregisterAcpRuntimeBackend } from "../runtime/registry.js";
import type { AcpRuntime } from "../runtime/types.js";
import { AcpSessionManager } from "./manager.js";

/**
 * Hosted installs still carry `acp.backend: "acpx"`, the plugin Arc's own client (`arc`) replaced on 21 Nov 2026, and
 * their chats' session records name it too (Ops' fleet survey for A-1126-25: 35 of 36 installs). The migration leaves
 * the value, since the registry reads `acpx` as `arc`; this runs a harness session's turn through the real registry
 * with only `arc` registered, so a config that still says `acpx` keeps starting sessions.
 */

const KEY = "agent:claude:acp:retired-acpx-1";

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

// Every harness session runs only through Arc's endpoint (`harness-endpoint.ts`): here its reads answer that the
// session routes, so the test keeps to the backend's id.
vi.mock("./harness-endpoint.runtime.js", () => ({
  harnessPoolRoutingAccount: async () => "routes",
  harnessSessionWasRouted: async () => true,
  readHarnessEndpointModels: async () => ({ main: "claude-opus-5-5", served: [] }),
  ensureHarnessSessionKey: async () => ({ keyId: "ak_test" }),
  endTakenHarnessSessionKey: async () => {},
  checkHarnessSessionPoolAllowed: async () => ({ ok: true }),
}));

// The config as those installs hold it.
const cfg = { acp: { enabled: true, backend: "acpx", dispatch: { enabled: true } } } as const;

function createArcRuntime() {
  const runTurn = vi.fn(async function* () {
    yield { type: "text_delta" as const, text: "on arc" };
    yield { type: "done" as const };
  });
  const ensureSession = vi.fn(async (input: { sessionKey: string }) => ({
    sessionKey: input.sessionKey,
    backend: "arc",
    runtimeSessionName: `${input.sessionKey}:runtime`,
  }));
  const runtime: AcpRuntime = {
    ensureSession,
    runTurn,
    getCapabilities: vi.fn(async () => ({ controls: ["session/status" as const] })),
    getStatus: vi.fn(async () => ({ summary: "status=alive", details: { status: "alive" } })),
    setMode: vi.fn(async () => {}),
    setConfigOption: vi.fn(async () => {}),
    cancel: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    routesThroughEndpoint: () => true,
  };
  return { runtime, runTurn, ensureSession };
}

describe("a config that still says acp.backend acpx", () => {
  afterEach(() => {
    unregisterAcpRuntimeBackend("arc");
  });

  it("starts its harness session on Arc's own client, the only backend registered", async () => {
    const { runtime, runTurn, ensureSession } = createArcRuntime();
    registerAcpRuntimeBackend({ id: "arc", runtime });

    await new AcpSessionManager().runTurn({ cfg, sessionKey: KEY, text: "hello", mode: "prompt", requestId: "run-1" });

    expect(ensureSession).toHaveBeenCalled();
    expect(runTurn).toHaveBeenCalledTimes(1);
  });
});
