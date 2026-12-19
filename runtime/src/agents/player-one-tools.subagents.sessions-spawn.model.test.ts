import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getCallGatewayMock,
  getSessionsSpawnTool,
  resetSessionsSpawnConfigOverride,
  setSessionsSpawnConfigOverride,
} from "./player-one-tools.subagents.sessions-spawn.test-harness.js";
import "./test-helpers/fast-core-tools.js";
import { resetSubagentRegistryForTests } from "./subagent-registry.js";
import { SUBAGENT_SPAWN_ACCEPTED_NOTE } from "./subagent-spawn.js";

vi.mock("../plugins/runtime/index.js", () => ({
  createPluginRuntime: () => ({ sessionInput: { deliver: vi.fn() } }),
}));

const callGatewayMock = getCallGatewayMock();
type GatewayCall = { method?: string; params?: unknown };
type SessionsSpawnConfigOverride = Parameters<typeof setSessionsSpawnConfigOverride>[0];

function mockLongRunningSpawnFlow(params: {
  calls: GatewayCall[];
  acceptedAtBase: number;
  patch?: (request: GatewayCall) => Promise<unknown>;
}) {
  let agentCallCount = 0;
  callGatewayMock.mockImplementation(async (opts: unknown) => {
    const request = opts as GatewayCall;
    params.calls.push(request);
    if (request.method === "sessions.patch") {
      if (params.patch) {
        return await params.patch(request);
      }
      return { ok: true };
    }
    if (request.method === "agent") {
      agentCallCount += 1;
      return {
        runId: `run-${agentCallCount}`,
        status: "accepted",
        acceptedAt: params.acceptedAtBase + agentCallCount,
      };
    }
    if (request.method === "agent.wait") {
      return { status: "timeout" };
    }
    if (request.method === "sessions.delete") {
      return { ok: true };
    }
    return {};
  });
}

function mockPatchAndSingleAgentRun(params: { calls: GatewayCall[]; runId: string }) {
  callGatewayMock.mockImplementation(async (opts: unknown) => {
    const request = opts as GatewayCall;
    params.calls.push(request);
    if (request.method === "sessions.patch") {
      return { ok: true };
    }
    if (request.method === "agent") {
      return { runId: params.runId, status: "accepted" };
    }
    return {};
  });
}

async function expectSpawnUsesConfiguredModel(params: {
  config?: SessionsSpawnConfigOverride;
  runId: string;
  callId: string;
  expectedModel: string;
}) {
  if (params.config) {
    setSessionsSpawnConfigOverride(params.config);
  } else {
    resetSessionsSpawnConfigOverride();
  }
  const calls: GatewayCall[] = [];
  mockPatchAndSingleAgentRun({ calls, runId: params.runId });

  const tool = await getSessionsSpawnTool({
    agentSessionKey: "agent:research:main",
    agentChannel: "discord",
  });

  const result = await tool.execute(params.callId, {
    task: "do thing",
  });
  expect(result.details).toMatchObject({
    status: "accepted",
    modelApplied: true,
  });

  const patchCall = calls.find(
    (call) => call.method === "sessions.patch" && (call.params as { model?: string })?.model,
  );
  expect(patchCall?.params).toMatchObject({
    model: params.expectedModel,
  });
  // A CONFIGURED default is the operator's, not an agent's choice, so it must
  // NOT be stamped: the one pin writer reads this to decide whether to apply
  // the agent-only catalogue refusal, and an operator keeps the latitude to
  // configure a model ahead of a stale catalogue.
  expect(patchCall?.params).not.toHaveProperty("initiatedBy");
}

/**
 * The negative twin of the helper above: the spawn is accepted, the child is
 * patched, and NO model rides that patch. `expectSpawnUsesConfiguredModel` is
 * its control on the same harness -- the same fixture does pin a model when
 * one is actually configured, so an empty result here is an observation
 * rather than an inert mock.
 */
async function expectSpawnPinsNoModel(params: { config?: SessionsSpawnConfigOverride; runId: string; callId: string }) {
  if (params.config) {
    setSessionsSpawnConfigOverride(params.config);
  } else {
    resetSessionsSpawnConfigOverride();
  }
  const calls: GatewayCall[] = [];
  mockPatchAndSingleAgentRun({ calls, runId: params.runId });

  const tool = await getSessionsSpawnTool({
    agentSessionKey: "agent:research:main",
    agentChannel: "discord",
  });

  const result = await tool.execute(params.callId, { task: "do thing" });
  expect(result.details).toMatchObject({ status: "accepted" });
  expect((result.details as { modelApplied?: boolean }).modelApplied).toBeUndefined();

  // The child IS patched -- the scope/depth/role patch still goes out, so an
  // absent model is a real absence and not a missing call.
  const patchCalls = calls.filter((call) => call.method === "sessions.patch");
  expect(patchCalls.length).toBeGreaterThan(0);
  for (const call of patchCalls) {
    expect((call.params as { model?: string })?.model).toBeUndefined();
  }
}

describe("player-one-tools: subagents (sessions_spawn model + thinking)", () => {
  beforeEach(() => {
    resetSessionsSpawnConfigOverride();
    resetSubagentRegistryForTests();
    callGatewayMock.mockClear();
  });

  it("sessions_spawn applies a model to the child session", async () => {
    const calls: GatewayCall[] = [];
    mockLongRunningSpawnFlow({ calls, acceptedAtBase: 3000 });

    const tool = await getSessionsSpawnTool({
      agentSessionKey: "discord:group:req",
      agentChannel: "discord",
    });

    const result = await tool.execute("call3", {
      task: "do thing",
      runTimeoutSeconds: 1,
      model: "claude-haiku-4-5",
      cleanup: "keep",
    });
    expect(result.details).toMatchObject({
      status: "accepted",
      note: SUBAGENT_SPAWN_ACCEPTED_NOTE,
      modelApplied: true,
    });

    const patchIndex = calls.findIndex((call) => call.method === "sessions.patch");
    const modelPatchIndex = calls.findIndex(
      (call) => call.method === "sessions.patch" && (call.params as { model?: string })?.model,
    );
    const agentIndex = calls.findIndex((call) => call.method === "agent");
    expect(patchIndex).toBeGreaterThan(-1);
    expect(modelPatchIndex).toBeGreaterThan(-1);
    expect(agentIndex).toBeGreaterThan(-1);
    expect(patchIndex).toBeLessThan(agentIndex);
    expect(modelPatchIndex).toBeLessThan(agentIndex);
    const patchCalls = calls.filter((call) => call.method === "sessions.patch");
    expect(patchCalls[0]?.params).toMatchObject({
      key: expect.stringContaining("subagent:"),
      spawnDepth: 1,
    });
    expect(calls[modelPatchIndex]?.params).toMatchObject({
      key: expect.stringContaining("subagent:"),
      model: "claude-haiku-4-5",
    });
  });

  it("sessions_spawn marks a CALLER-NAMED model as the agent's pin", async () => {
    // The strictness lives in the one pin writer and is gated on this
    // property: without it a spawned child's invented model is written as
    // though the operator had configured it, so nothing refuses, nothing rolls
    // back, and the run falls down the chain onto whatever the router has next
    // (probe int-11 on server1, 2026-09-09 -- an aborted job worker on a paid
    // model). The teammate and session-status paths always passed it.
    const calls: GatewayCall[] = [];
    mockLongRunningSpawnFlow({ calls, acceptedAtBase: 3200 });

    const tool = await getSessionsSpawnTool({
      agentSessionKey: "discord:group:req",
      agentChannel: "discord",
    });

    await tool.execute("call-initiated-by", {
      task: "do thing",
      runTimeoutSeconds: 1,
      model: "claude-haiku-4-5",
      cleanup: "keep",
    });

    const patchCall = calls.find(
      (call) => call.method === "sessions.patch" && (call.params as { model?: string })?.model,
    );
    expect(patchCall?.params).toMatchObject({
      model: "claude-haiku-4-5",
      initiatedBy: "agent",
    });
  });

  it("sessions_spawn persists a subagent capability routing scope", async () => {
    const calls: GatewayCall[] = [];
    mockLongRunningSpawnFlow({ calls, acceptedAtBase: 3500 });

    const tool = await getSessionsSpawnTool({
      agentSessionKey: "agent:main:main",
      agentChannel: "webchat",
    });

    const result = await tool.execute("call-capability-scope", {
      task: "research the issue",
      taskType: "research",
    });

    expect(result.details).toMatchObject({ status: "accepted" });
    expect(
      calls.find(
        (call) =>
          call.method === "sessions.patch" && (call.params as { subagentRoutingScope?: string })?.subagentRoutingScope,
      )?.params,
    ).toMatchObject({ subagentRoutingScope: "reasoning" });
    expect(calls.find((call) => call.method === "agent")?.params).toMatchObject({
      routingScope: "reasoning",
    });
  });

  it("sessions_spawn forwards thinking overrides to the agent run", async () => {
    const calls: Array<{ method?: string; params?: unknown }> = [];

    callGatewayMock.mockImplementation(async (opts: unknown) => {
      const request = opts as { method?: string; params?: unknown };
      calls.push(request);
      if (request.method === "agent") {
        return { runId: "run-thinking", status: "accepted" };
      }
      return {};
    });

    const tool = await getSessionsSpawnTool({
      agentSessionKey: "discord:group:req",
      agentChannel: "discord",
    });

    const result = await tool.execute("call-thinking", {
      task: "do thing",
      thinking: "high",
    });
    expect(result.details).toMatchObject({
      status: "accepted",
    });

    const agentCall = calls.find((call) => call.method === "agent");
    expect(agentCall?.params).toMatchObject({
      thinking: "high",
    });
  });

  it("sessions_spawn rejects invalid thinking levels", async () => {
    const calls: Array<{ method?: string }> = [];

    callGatewayMock.mockImplementation(async (opts: unknown) => {
      const request = opts as { method?: string };
      calls.push(request);
      return {};
    });

    const tool = await getSessionsSpawnTool({
      agentSessionKey: "discord:group:req",
      agentChannel: "discord",
    });

    const result = await tool.execute("call-thinking-invalid", {
      task: "do thing",
      thinking: "banana",
    });
    expect(result.details).toMatchObject({
      status: "error",
    });
    const errorDetails = result.details as { error?: unknown };
    expect(String(errorDetails.error)).toMatch(/Invalid thinking level/i);
    expect(calls).toHaveLength(0);
  });

  it("sessions_spawn applies default subagent model from defaults config", async () => {
    await expectSpawnUsesConfiguredModel({
      config: {
        session: { mainKey: "main", scope: "per-sender" },
        agents: { defaults: { subagents: { model: "minimax/MiniMax-M2.7" } } },
      },
      runId: "run-default-model",
      callId: "call-default-model",
      expectedModel: "minimax/MiniMax-M2.7",
    });
  });

  it("sessions_spawn pins NO model when no model config is set", async () => {
    // [BEHAVIOUR, D1 2026-08-31] This used to pin the runtime default
    // (`${DEFAULT_PROVIDER}/${DEFAULT_MODEL}`), resolved from an agent-only
    // routing context. That answer cannot see the child's taskKind or scope,
    // and pinning it outranked the child's own run-time resolution.
    await expectSpawnPinsNoModel({
      runId: "run-runtime-default-model",
      callId: "call-runtime-default-model",
    });
  });

  it("sessions_spawn prefers per-agent subagent model over defaults", async () => {
    await expectSpawnUsesConfiguredModel({
      config: {
        session: { mainKey: "main", scope: "per-sender" },
        agents: {
          defaults: { subagents: { model: "minimax/MiniMax-M2.7" } },
          list: [{ id: "research", subagents: { model: "opencode/claude" } }],
        },
      },
      runId: "run-agent-model",
      callId: "call-agent-model",
      expectedModel: "opencode/claude",
    });
  });

  it("sessions_spawn does NOT copy the router's answer onto the child session", async () => {
    // agents.*.model.primary is a LEGACY key: the Model Router resolves from
    // the routing store, and config reaches it only through the one-time
    // migration the runtime runs at boot. Seed the equivalent rule instead.
    //
    // The store MUST be env-pointed at a file: vitest instantiates the routing
    // module several times under this harness's mock graph (four instances
    // observed), each with its own :memory: db, so a rule written through any
    // imported module instance is invisible to the instance the spawn path
    // uses. The env var is process-wide, so every instance opens the same file.
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sessions-spawn-routing-"));
    process.env.PLAYER_ONE_TEST_ROUTING_DB = path.join(dir, "routing.db");
    // Curated model: the router drops chain entries the catalogue does not know.
    const routedPrimary = "zai/glm-4.7";
    const store = await import("./routing/store.js");
    const { flushRouterCaches } = await import("./routing/router.js");
    store.closeRoutingStore();
    flushRouterCaches();
    store.writeRoutingTable({
      lists: {},
      rules: [
        {
          id: "test-research-primary",
          position: 0,
          enabled: true,
          when: [{ provider: "agent", value: "research" }],
          use: { models: [routedPrimary] },
        },
      ],
    } as never);
    try {
      // [BEHAVIOUR, D1 2026-08-31] This used to pin `routedPrimary` -- the
      // router's own answer, copied onto the session as an override. The
      // routed model is still what the child RUNS on; it is now resolved by
      // the child's run, where the rest of its context (taskKind, capability
      // scope) is available too, instead of being frozen here.
      await expectSpawnPinsNoModel({
        config: {
          session: { mainKey: "main", scope: "per-sender" },
          agents: {
            defaults: { model: { primary: "minimax/MiniMax-M2.7" } },
            list: [{ id: "research", model: { primary: routedPrimary } }],
          },
        },
        runId: "run-agent-primary-model",
        callId: "call-agent-primary-model",
      });
    } finally {
      delete process.env.PLAYER_ONE_TEST_ROUTING_DB;
      store.closeRoutingStore();
      flushRouterCaches();
    }
  });

  it("sessions_spawn fails when model patch is rejected", async () => {
    const calls: GatewayCall[] = [];
    mockLongRunningSpawnFlow({
      calls,
      acceptedAtBase: 4000,
      patch: async (request) => {
        const model = (request.params as { model?: unknown } | undefined)?.model;
        if (model === "bad-model") {
          throw new Error("invalid model: bad-model");
        }
        return { ok: true };
      },
    });

    const tool = await getSessionsSpawnTool({
      agentSessionKey: "main",
      agentChannel: "whatsapp",
    });

    const result = await tool.execute("call4", {
      task: "do thing",
      runTimeoutSeconds: 1,
      model: "bad-model",
    });
    expect(result.details).toMatchObject({
      status: "error",
    });
    // The gateway's own wording (`invalid model: bad-model`) is translated
    // into the one sentence every model-choice surface says, so an agent gets
    // the model spelled back and the remedy named rather than a bare code.
    const error = (result.details as { error?: string }).error ?? "";
    expect(error).toContain('"bad-model"');
    expect(error).toContain("nothing was substituted");
    expect(calls.some((call) => call.method === "agent")).toBe(false);
  });

  it("sessions_spawn fails when the patch REFUSES the model on its result", async () => {
    // #488 and the agent-catalogue arm beside it ride the result rather than
    // throwing, so a spawn that only watched for an exception would report a
    // started child running on a model nobody picked.
    const calls: GatewayCall[] = [];
    mockLongRunningSpawnFlow({
      calls,
      acceptedAtBase: 4100,
      patch: async (request) => {
        const model = (request.params as { model?: unknown } | undefined)?.model;
        if (model === "refused-model") {
          return {
            modelRefused: {
              candidate: "anthropic/refused-model",
              message: 'Model "anthropic/refused-model" is not in this instance\'s model catalogue.',
            },
          };
        }
        return { ok: true };
      },
    });

    const tool = await getSessionsSpawnTool({
      agentSessionKey: "main",
      agentChannel: "whatsapp",
    });

    const result = await tool.execute("call-refused", {
      task: "do thing",
      runTimeoutSeconds: 1,
      model: "refused-model",
    });

    expect(result.details).toMatchObject({ status: "error" });
    expect((result.details as { error?: string }).error ?? "").toContain("refused-model");
    expect(calls.some((call) => call.method === "agent")).toBe(false);
    // And the half-made row goes with it. `sessions.patch` is not
    // all-or-nothing: it applies the spawn-depth, role and control-scope
    // fields while the model arm refuses, so without this delete every refused
    // spawn left a session row carrying those three and nothing else -- no
    // model, no transcript, no index entry (probe int-11 on server1, 2026-09-09).
    expect(
      calls.some(
        (call) => call.method === "sessions.delete" && (call.params as { key?: string })?.key?.includes("subagent:"),
      ),
    ).toBe(true);
  });

  it("sessions_spawn supports legacy timeoutSeconds alias", async () => {
    let spawnedTimeout: number | undefined;

    callGatewayMock.mockImplementation(async (opts: unknown) => {
      const request = opts as { method?: string; params?: unknown };
      if (request.method === "agent") {
        const params = request.params as { timeout?: number } | undefined;
        spawnedTimeout = params?.timeout;
        return { runId: "run-1", status: "accepted", acceptedAt: 1000 };
      }
      return {};
    });

    const tool = await getSessionsSpawnTool({
      agentSessionKey: "main",
      agentChannel: "whatsapp",
    });

    const result = await tool.execute("call5", {
      task: "do thing",
      timeoutSeconds: 2,
    });
    expect(result.details).toMatchObject({
      status: "accepted",
      runId: "run-1",
    });
    expect(spawnedTimeout).toBe(2);
  });
});
