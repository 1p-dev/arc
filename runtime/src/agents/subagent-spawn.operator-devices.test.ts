import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RunAnswerFacts } from "./answer-target-of-run.js";
import { installAcceptedSubagentGatewayMock } from "./test-helpers/subagent-gateway.js";

const hoisted = vi.hoisted(() => ({
  callGatewayMock: vi.fn(),
  configOverride: {} as Record<string, unknown>,
  loadConfigMock: vi.fn(),
  registerSubagentRunMock: vi.fn(),
}));

vi.mock("../gateway/call.js", () => ({
  callGateway: (opts: unknown) => hoisted.callGatewayMock(opts),
}));

vi.mock("../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/config.js")>();
  return {
    ...actual,
    loadConfig: () => hoisted.loadConfigMock(),
  };
});

vi.mock("@earendil-works/pi-ai/oauth", async () => {
  const actual = await vi.importActual<typeof import("@earendil-works/pi-ai/oauth")>("@earendil-works/pi-ai/oauth");
  return {
    ...actual,
    getOAuthApiKey: () => "",
    getOAuthProviders: () => [],
  };
});

vi.mock("./subagent-registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./subagent-registry.js")>();
  return {
    ...actual,
    countActiveRunsForSession: () => 0,
    registerSubagentRun: (args: unknown) => hoisted.registerSubagentRunMock(args),
  };
});

vi.mock("./subagent-announce.js", () => ({
  buildSubagentSystemPrompt: () => "system-prompt",
  captureSubagentCompletionReply: vi.fn(),
  runSubagentAnnounceFlow: vi.fn(),
}));

vi.mock("./subagent-depth.js", () => ({
  getSubagentDepthFromSessionStore: () => 0,
}));

vi.mock("./session-model-authority.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./session-model-authority.js")>();
  return {
    ...actual,
    // This suite is about workspace inheritance, not model choice: keep the
    // spawn pinning nothing so no session patch depends on a catalogue.
    resolveSessionModelChoice: () => ({ source: "chain", effortSource: "ladder" }),
  };
});

vi.mock("./sandbox/runtime-status.js", () => ({
  resolveSandboxRuntimeStatus: () => ({ sandboxed: false }),
}));

vi.mock("../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: () => ({ hasHooks: () => false }),
}));

vi.mock("../utils/delivery-context.js", () => ({
  normalizeDeliveryContext: (value: unknown) => value,
}));

vi.mock("./tools/sessions-helpers.js", () => ({
  resolveMainSessionAlias: () => ({ mainKey: "main", alias: "main" }),
  resolveInternalSessionKey: ({ key }: { key?: string }) => key ?? "agent:main:main",
  resolveDisplaySessionKey: ({ key }: { key?: string }) => key ?? "agent:main:main",
}));

vi.mock("../projects/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../projects/store.js")>();
  return {
    ...actual,
    inheritSessionProjectId: () => "default",
  };
});

function lineagePatch(): Record<string, unknown> | undefined {
  const call = hoisted.callGatewayMock.mock.calls.find(([request]) => {
    const req = request as { method?: string; params?: Record<string, unknown> };
    return req.method === "sessions.patch" && typeof req.params?.spawnedBy === "string";
  });
  return (call?.[0] as { params?: Record<string, unknown> } | undefined)?.params;
}

function firstTask(): Record<string, unknown> | undefined {
  const call = hoisted.callGatewayMock.mock.calls.find(
    ([request]) => (request as { method?: string }).method === "agent",
  );
  return (call?.[0] as { params?: Record<string, unknown> } | undefined)?.params;
}

async function spawnFrom(operatorDeviceTurn: Record<string, unknown> | undefined, runAnswer?: RunAnswerFacts) {
  const { spawnSubagentDirect } = await import("./subagent-spawn.js");
  return spawnSubagentDirect({ task: "look at the PC", agentId: "main" }, {
    agentSessionKey: "agent:main:main",
    agentChannel: "whatsapp",
    ...(operatorDeviceTurn ? { operatorDeviceTurn } : {}),
    ...(runAnswer ? { runAnswer } : {}),
    resolveAgentProjectScope: () => ({ projectId: "default", agentIds: new Set(["main"]) }),
  } as never);
}

/**
 * A helper keeps the origin of the turn that started it (`sessions/message-origin.ts`):
 * the spawn records it on the same patch that records its parentage, and the
 * helper's first task carries it, so a contact's turn reaches nothing through
 * a helper that it could not reach itself.
 */
describe("spawnSubagentDirect and the origin of the turn that spawns", () => {
  beforeEach(async () => {
    vi.resetModules();
    hoisted.callGatewayMock.mockClear();
    hoisted.loadConfigMock.mockReset();
    hoisted.registerSubagentRunMock.mockClear();
    hoisted.loadConfigMock.mockImplementation(() => ({
      session: { mainKey: "main", scope: "per-sender" },
      agents: { list: [{ id: "main", workspace: "/tmp/workspace-main" }] },
    }));
    installAcceptedSubagentGatewayMock(hoisted.callGatewayMock);
  });

  it("starts a helper a contact's turn spawns outside: its row and its first task carry the contact's origin", async () => {
    const result = await spawnFrom({ sessionKey: "agent:main:main", origin: { origin: "contact", passedOn: false } });
    expect(result.status, JSON.stringify(result)).toBe("accepted");
    expect(lineagePatch()).toMatchObject({ spawnedBy: "agent:main:main", messageOrigin: "contact" });
    expect(firstTask()?.inputProvenance).toMatchObject({ kind: "inter_session", origin: "contact" });
  });

  it("reads the origin the spawning run holds", async () => {
    const { holdRunTurnOrigin } = await import("./turn-origin.js");
    holdRunTurnOrigin("run-spawning", { origin: "remote", passedOn: true }, "agent:main:main");
    const result = await spawnFrom({ sessionKey: "agent:main:main", runId: "run-spawning" });
    expect(result.status, JSON.stringify(result)).toBe("accepted");
    expect(lineagePatch()).toMatchObject({ messageOrigin: "remote" });
    expect(firstTask()?.inputProvenance).toMatchObject({ origin: "remote" });
  });

  it("registers a helper with where the answer of the run that spawns it goes", async () => {
    const answerTarget = { channel: "telegram", to: "-1001" };
    const result = await spawnFrom(
      { sessionKey: "agent:main:main", origin: { origin: "operator", passedOn: false } },
      { answerTarget },
    );
    expect(result.status, JSON.stringify(result)).toBe("accepted");
    expect(hoisted.registerSubagentRunMock).toHaveBeenCalledWith(expect.objectContaining({ answerTarget }));
  });

  it("starts a helper the operator's own turn spawns inside", async () => {
    const result = await spawnFrom({ sessionKey: "agent:main:main", origin: { origin: "operator", passedOn: false } });
    expect(result.status, JSON.stringify(result)).toBe("accepted");
    expect(lineagePatch()).toMatchObject({ spawnedBy: "agent:main:main", messageOrigin: "operator" });
    expect(firstTask()?.inputProvenance).toMatchObject({ origin: "operator" });
  });

  // The review of lane G (eddd3a0a5b), G1: a helper a scheduled turn spawned carried the origin and not the jobs, so
  // its message to a coding harness was judged as the operator's.
  it("records on a helper a scheduled turn spawns the jobs that turn descends from, and its first task carries them", async () => {
    const { holdRunTurnOrigin } = await import("./turn-origin.js");
    holdRunTurnOrigin(
      "run-scheduled",
      { origin: "operator", passedOn: false, scheduledJobs: ["job-worker"] },
      "agent:main:main",
    );
    const result = await spawnFrom({ sessionKey: "agent:main:main", runId: "run-scheduled" });
    expect(result.status, JSON.stringify(result)).toBe("accepted");
    expect(lineagePatch()).toMatchObject({ messageOrigin: "operator", scheduledJobs: ["job-worker"] });
    expect(firstTask()?.inputProvenance).toMatchObject({ origin: "operator", scheduledJobs: ["job-worker"] });
  });

  it("records nothing on a helper a turn with no origin spawns, and leaves its first task unstamped", async () => {
    const { holdRunTurnOrigin } = await import("./turn-origin.js");
    holdRunTurnOrigin("run-no-origin", { passedOn: true }, "agent:main:main");
    const result = await spawnFrom({ sessionKey: "agent:main:main", runId: "run-no-origin" });
    expect(result.status, JSON.stringify(result)).toBe("accepted");
    expect(lineagePatch()?.messageOrigin).toBeUndefined();
    expect(firstTask()?.inputProvenance).not.toHaveProperty("origin");
  });

  // T-inside-rule, item 7: a caller (a plugin, any caller of spawn) naming another session's operator run borrowed its
  // origin. A run must be a live run of the requesting session, as the runtime holds it.
  it("refuses a run of another session, and starts nothing", async () => {
    const { holdRunTurnOrigin } = await import("./turn-origin.js");
    holdRunTurnOrigin("run-of-frank", { origin: "operator", passedOn: false }, "agent:main:telegram:direct:597");
    const result = await spawnFrom({ sessionKey: "agent:main:main", runId: "run-of-frank" });
    expect(result.status).toBe("forbidden");
    expect(lineagePatch()).toBeUndefined();
  });

  it("refuses a run nobody holds, even with an origin stated beside it", async () => {
    const result = await spawnFrom({
      sessionKey: "agent:main:main",
      runId: "run-nobody-holds",
      origin: { origin: "operator", passedOn: false },
    });
    expect(result.status).toBe("forbidden");
    expect(lineagePatch()).toBeUndefined();
  });

  it("control: a live run of the requesting session spawns with that run's origin", async () => {
    const { holdRunTurnOrigin } = await import("./turn-origin.js");
    holdRunTurnOrigin("run-own", { origin: "operator", passedOn: false }, "agent:main:main");
    const result = await spawnFrom({ sessionKey: "agent:main:main", runId: "run-own" });
    expect(result.status, JSON.stringify(result)).toBe("accepted");
    expect(lineagePatch()).toMatchObject({ messageOrigin: "operator" });
  });
});
