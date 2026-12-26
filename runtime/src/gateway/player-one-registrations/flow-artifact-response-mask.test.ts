/**
 * Gateway RPC and agent tool responses mask flow and provider artifact
 * commands and omit `artifact.env` while leaving stored records unchanged.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOnePluginApi } from "../../plugins/types.js";

const SAMPLE_TOKEN = ["ek", "live", "a1b2c3d4e5f60718293a4b5c"].join("_");
const RAW_ARTIFACT = {
  command: "node",
  args: ["artifact.mjs", "--api-key", "top-secret-arg", "--header", `Authorization: Bearer ${SAMPLE_TOKEN}`],
  cwd: "/workspace/flows/demo",
  env: { INTERNAL_SETTING: "env-setting-value" },
};

const mocks = vi.hoisted(() => ({
  getFlowBuild: vi.fn(),
  listFlowBuilds: vi.fn(),
  getLatestSuccessfulFlowBuild: vi.fn(),
  getRun: vi.fn(),
  listRuns: vi.fn(),
  countRuns: vi.fn(),
  listEvents: vi.fn(),
  getRunTree: vi.fn(),
  saveRunResult: vi.fn(),
  applyTransition: vi.fn(),
  startArtifactRun: vi.fn(),
  stopArtifactRun: vi.fn(),
  runFlowPatchConfig: vi.fn(),
  runFlowInstantiate: vi.fn(),
  reconcileChannelProvidersOnce: vi.fn(),
  startChannelProviderReconciler: vi.fn(),
  discoverFlowProviders: vi.fn(),
  listFlowProviders: vi.fn(),
  getFlowProvider: vi.fn(),
  setFlowProviderState: vi.fn(),
  listFlowProviderEvents: vi.fn(),
  listProviderSupervisorRuns: vi.fn(),
  startFlowProvider: vi.fn(),
  stopFlowProviderRun: vi.fn(),
  buildProviderApprovalSummary: vi.fn(),
  registerFlowRuntimeLocalBridgeHandlers: vi.fn(),
}));

vi.mock("../../flowdown/builds/registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../flowdown/builds/registry.js")>()),
  getFlowBuild: mocks.getFlowBuild,
  listFlowBuilds: mocks.listFlowBuilds,
  getLatestSuccessfulFlowBuild: mocks.getLatestSuccessfulFlowBuild,
}));

vi.mock("../../flowdown/store/runs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../flowdown/store/runs.js")>()),
  getRun: mocks.getRun,
  listRuns: mocks.listRuns,
  countRuns: mocks.countRuns,
  listEvents: mocks.listEvents,
  getRunTree: mocks.getRunTree,
  saveRunResult: mocks.saveRunResult,
  applyTransition: mocks.applyTransition,
}));

vi.mock("../../flowdown/runtime/artifact-runner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../flowdown/runtime/artifact-runner.js")>()),
  startArtifactRun: mocks.startArtifactRun,
  stopArtifactRun: mocks.stopArtifactRun,
}));

vi.mock("../../flowdown/runtime/build-gateway.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../flowdown/runtime/build-gateway.js")>()),
  runFlowPatchConfig: mocks.runFlowPatchConfig,
  runFlowInstantiate: mocks.runFlowInstantiate,
}));

vi.mock("../../flowdown/ingress/channel-provider-reconciler.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../flowdown/ingress/channel-provider-reconciler.js")>()),
  reconcileChannelProvidersOnce: mocks.reconcileChannelProvidersOnce,
  startChannelProviderReconciler: mocks.startChannelProviderReconciler,
}));

vi.mock("../../flowdown/store/provider-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../flowdown/store/provider-registry.js")>()),
  discoverFlowProviders: mocks.discoverFlowProviders,
  listFlowProviders: mocks.listFlowProviders,
  getFlowProvider: mocks.getFlowProvider,
  setFlowProviderState: mocks.setFlowProviderState,
  listFlowProviderEvents: mocks.listFlowProviderEvents,
}));

vi.mock("../../flowdown/runtime/provider-supervisor.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../flowdown/runtime/provider-supervisor.js")>()),
  listProviderSupervisorRuns: mocks.listProviderSupervisorRuns,
  startFlowProvider: mocks.startFlowProvider,
  stopFlowProviderRun: mocks.stopFlowProviderRun,
}));

vi.mock("../../flowdown/runtime/provider-approval.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../flowdown/runtime/provider-approval.js")>()),
  buildProviderApprovalSummary: mocks.buildProviderApprovalSummary,
}));

vi.mock("../../flowdown/runtime/local-bridge.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../flowdown/runtime/local-bridge.js")>()),
  registerFlowRuntimeLocalBridgeHandlers: mocks.registerFlowRuntimeLocalBridgeHandlers,
}));

const { createFlowRuntimeHandlers } = await import("./flowRuntimeGateway.js");
const { registerFlowdownUiRpcs } = await import("../../flowdown/rpc.js");
const { registerFlowProviderGateway } = await import("./flowProviderRuntime.js");
const { createFlowRunsEventsTool, createFlowRunsStartTool, createFlowRunsTreeTool } =
  await import("./runtime/flowRunsTool.js");
const { createFlowPatchTool } = await import("./runtime/flowPatchTool.js");
const { createFlowInstantiateTool } = await import("./runtime/flowInstantiateTool.js");

function makeBuild() {
  return {
    id: "flow_build_1",
    workspaceId: "ws_1",
    flowName: "demo-flow",
    flowPath: "/workspace/flows/demo/FLOW.md",
    executionProjectId: "proj_1",
    shape: "state-machine",
    runtimeVersion: null,
    sourceHash: "a".repeat(64),
    artifact: { ...RAW_ARTIFACT, args: [...RAW_ARTIFACT.args], env: { ...RAW_ARTIFACT.env } },
    acceptance: null,
    specHashes: {},
    status: "built" as const,
    createdAt: "2026-12-23T12:00:00.000Z",
    acceptedAt: "2026-12-23T12:00:00.000Z",
    acceptedRevision: 1,
    artifactAvailable: true,
    cleanedAt: null,
    supersededAt: null,
    supersededBy: null,
    retiredAt: null,
    entryPointInputSchema: null,
  };
}

function makeRun() {
  return {
    id: "run_1",
    flowName: "demo-flow",
    flowPath: "/workspace/flows/demo/FLOW.md",
    status: "running",
    parentRunId: null,
    callerStep: null,
    depth: 0,
    currentStep: null,
    activeDispatchId: null,
    currentAttempt: 1,
    inputs: {},
    steps: {},
    waitState: null,
    triggeredBy: { kind: "manual", ref: "flow.runs.start" },
    agentId: "main",
    sessionId: "flow-artifact:main:1",
    workspaceId: "ws_1",
    projectId: "proj_1",
    mode: "live",
    shape: "state-machine",
    buildId: "flow_build_1",
    sourceHash: "a".repeat(64),
    artifactSnapshot: { ...RAW_ARTIFACT, args: [...RAW_ARTIFACT.args], env: { ...RAW_ARTIFACT.env } },
    startedAt: "2026-12-23T12:00:00.000Z",
    updatedAt: "2026-12-23T12:00:00.000Z",
    completedAt: null,
    eventCount: 2,
    errorCount: 0,
    retryCount: 0,
  };
}

function makeEvents() {
  return [
    {
      id: "ev_1",
      runId: "run_1",
      parentRunId: null,
      dispatchId: null,
      ts: 1,
      kind: "artifact_started",
      step: null,
      attemptNo: null,
      payload: {
        command: RAW_ARTIFACT.command,
        args: [...RAW_ARTIFACT.args],
        cwd: RAW_ARTIFACT.cwd,
        pid: 100,
      },
      triggeredBy: "runtime",
    },
    {
      id: "ev_2",
      runId: "run_1",
      parentRunId: null,
      dispatchId: null,
      ts: 2,
      kind: "artifact_resumed",
      step: null,
      attemptNo: null,
      payload: {
        command: RAW_ARTIFACT.command,
        args: [...RAW_ARTIFACT.args],
        cwd: RAW_ARTIFACT.cwd,
        pid: 101,
      },
      triggeredBy: "runtime",
    },
  ];
}

function makeProvider() {
  const artifact = { ...RAW_ARTIFACT, args: [...RAW_ARTIFACT.args], env: { ...RAW_ARTIFACT.env } };
  return {
    id: "prov_1",
    workspaceId: "ws_1",
    name: "demo-provider",
    description: "Demo provider",
    path: "/workspace/trigger-providers/demo/PROVIDER.md",
    kind: "poller",
    state: "active",
    manifestHash: "b".repeat(64),
    manifest: { name: "demo-provider", artifact: { ...artifact, args: [...artifact.args], env: { ...artifact.env } } },
    artifact,
    createdAt: "2026-12-23T12:00:00.000Z",
    updatedAt: "2026-12-23T12:00:00.000Z",
    approvedAt: "2026-12-23T12:00:00.000Z",
    approvedBy: "operator",
    lastError: null,
    managedBy: "compiled-artifact",
  };
}

function makeProviderRun() {
  return {
    id: "prun_1",
    providerId: "prov_1",
    workspaceId: "ws_1",
    status: "running",
    kind: "poller",
    pid: 200,
    command: {
      command: RAW_ARTIFACT.command,
      args: [...RAW_ARTIFACT.args],
      cwd: RAW_ARTIFACT.cwd,
      dryRun: false,
    },
    startedAt: "2026-12-23T12:00:00.000Z",
    stoppedAt: null,
    lastHeartbeatAt: null,
    restartCount: 0,
    stdout: "",
    stderr: "",
    lastError: null,
  };
}

function assertMaskedPayload(payload: unknown): void {
  const json = JSON.stringify(payload);
  expect(json).not.toContain("top-secret-arg");
  expect(json).not.toContain(SAMPLE_TOKEN);
  expect(json).not.toContain("env-setting-value");
  expect(json).not.toContain("INTERNAL_SETTING");
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("flowRuntimeGateway outbound masking", () => {
  it("masks build, run, and event responses across all flow.* handlers while keeping stored records raw", async () => {
    const storedBuild = makeBuild();
    const storedRun = makeRun();
    const storedEvents = makeEvents();
    mocks.getFlowBuild.mockReturnValue(storedBuild);
    mocks.listFlowBuilds.mockReturnValue([storedBuild]);
    mocks.getLatestSuccessfulFlowBuild.mockReturnValue(storedBuild);
    mocks.getRun.mockReturnValue(storedRun);
    mocks.listRuns.mockReturnValue([storedRun]);
    mocks.countRuns.mockReturnValue(1);
    mocks.listEvents.mockReturnValue(storedEvents);
    mocks.startArtifactRun.mockResolvedValue(storedRun);
    mocks.stopArtifactRun.mockResolvedValue(storedRun);
    mocks.saveRunResult.mockResolvedValue(undefined);
    mocks.applyTransition.mockResolvedValue(storedRun);

    const handlers = createFlowRuntimeHandlers({ runtime: {} } as unknown as PlayerOnePluginApi);

    const buildGet = await handlers.get("flow.builds.get")!({ buildId: "flow_build_1" });
    const buildList = await handlers.get("flow.builds.list")!({});
    const runStart = await handlers.get("flow.runs.start")!({
      workspaceId: "ws_1",
      flowName: "demo-flow",
      __artifactAllowed: true,
    });
    const runStop = await handlers.get("flow.runs.stop")!({ runId: "run_1" });
    const runGet = await handlers.get("flow.runs.get")!({ runId: "run_1" });
    const runList = await handlers.get("flow.runs.list")!({});
    const runEvents = await handlers.get("flow.runs.events")!({ runId: "run_1" });
    const saveResult = await handlers.get("flow.runtime.saveResult")!({
      runId: "run_1",
      result: { ok: true },
      __grantValidated: true,
    });

    for (const answer of [buildGet, buildList, runStart, runStop, runGet, runList, runEvents, saveResult]) {
      assertMaskedPayload(answer);
    }

    // Stored records remain untouched for launching and resuming runs.
    expect(storedBuild.artifact.args).toContain("top-secret-arg");
    expect(storedBuild.artifact.env).toEqual({ INTERNAL_SETTING: "env-setting-value" });
    expect(storedRun.artifactSnapshot.args).toContain("top-secret-arg");
    expect(storedRun.artifactSnapshot.env).toEqual({ INTERNAL_SETTING: "env-setting-value" });
    expect(storedEvents[0].payload.args).toContain("top-secret-arg");
  });

  it("masks launch-failure error text returned by flow.runs.start", async () => {
    const storedBuild = makeBuild();
    mocks.getLatestSuccessfulFlowBuild.mockReturnValue(storedBuild);
    mocks.startArtifactRun.mockRejectedValueOnce(new Error("spawn env PASSWORD=launchpass /missing ENOENT"));

    const handlers = createFlowRuntimeHandlers({ runtime: {} } as unknown as PlayerOnePluginApi);

    let thrown: unknown;
    try {
      await handlers.get("flow.runs.start")!({
        workspaceId: "ws_1",
        flowName: "demo-flow",
        __artifactAllowed: true,
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).not.toContain("launchpass");
  });
});

describe("flowdown.* UI RPC outbound masking", () => {
  it("masks getRun, getRunEvents, getRunTree, listRuns, and cancelRun responses", async () => {
    const storedRun = makeRun();
    const storedEvents = makeEvents();
    mocks.getRun.mockReturnValue(storedRun);
    mocks.listEvents.mockReturnValue(storedEvents);
    mocks.getRunTree.mockReturnValue({ runs: [storedRun], events: storedEvents });
    mocks.listRuns.mockReturnValue([storedRun]);
    mocks.countRuns.mockReturnValue(1);
    mocks.stopArtifactRun.mockResolvedValue(storedRun);

    const methods = new Map<
      string,
      (ctx: { params?: Record<string, unknown>; respond: (ok: boolean, data: unknown) => void }) => Promise<void> | void
    >();
    registerFlowdownUiRpcs({
      registerGatewayMethod: (method, handler) => {
        methods.set(method, handler);
      },
    });

    const invoke = async (method: string, params: Record<string, unknown>) => {
      let answer: { ok: boolean; data: unknown } | undefined;
      await methods.get(method)!({
        params,
        respond: (ok, data) => {
          answer = { ok, data };
        },
      });
      return answer!;
    };

    for (const answer of [
      await invoke("flowdown.getRun", { runId: "run_1" }),
      await invoke("flowdown.getRunEvents", { runId: "run_1" }),
      await invoke("flowdown.getRunTree", { runId: "run_1" }),
      await invoke("flowdown.listRuns", {}),
      await invoke("flowdown.cancelRun", { runId: "run_1" }),
    ]) {
      expect(answer.ok).toBe(true);
      assertMaskedPayload(answer.data);
    }

    expect(storedRun.artifactSnapshot.env).toEqual({ INTERNAL_SETTING: "env-setting-value" });
  });
});

describe("flow agent tools outbound masking", () => {
  it("masks flow_runs_events, flow_runs_tree, flow_patch, and flow_instantiate results", async () => {
    const storedBuild = makeBuild();
    const storedRun = makeRun();
    const storedEvents = makeEvents();
    mocks.listEvents.mockReturnValue(storedEvents);
    mocks.getRunTree.mockReturnValue({ runs: [storedRun], events: storedEvents });
    mocks.runFlowPatchConfig.mockResolvedValue({
      patched: ["threshold"],
      bindingsPath: "/workspace/flows/demo/bindings.json",
      build: storedBuild,
      acceptance: { status: "passed", runId: "r", events: 1, runs: [] },
    });
    mocks.runFlowInstantiate.mockResolvedValue({
      flowName: "demo-variant",
      flowPath: "/workspace/flows/demo-variant/FLOW.md",
      flowDir: "/workspace/flows/demo-variant",
      build: storedBuild,
      acceptance: { status: "passed", runId: "r", events: 1, runs: [] },
      inheritedFiles: [],
      overridesApplied: [],
    });

    const eventsRes = await createFlowRunsEventsTool().execute("call-1", { runId: "run_1" });
    const treeRes = await createFlowRunsTreeTool().execute("call-2", { runId: "run_1" });
    const patchRes = await createFlowPatchTool().execute("call-3", {
      workspaceId: "ws_1",
      flowName: "demo-flow",
      set: { threshold: 10 },
    });
    const instRes = await createFlowInstantiateTool().execute("call-4", {
      workspaceId: "ws_1",
      sourceFlowName: "demo-flow",
      newFlowName: "demo-variant",
    });

    for (const res of [eventsRes, treeRes, patchRes, instRes]) {
      expect(res.status).toBe("ok");
      assertMaskedPayload(res);
    }

    mocks.startArtifactRun.mockRejectedValueOnce(new Error("spawn env PASSWORD=toollaunch /missing ENOENT"));
    const failedStart = await createFlowRunsStartTool().execute("call-5", {
      workspaceId: "ws_1",
      flowName: "demo-flow",
      artifact: { command: "node", args: ["artifact.mjs"] },
    });
    expect(failedStart.status).toBe("error");
    expect(JSON.stringify(failedStart)).not.toContain("toollaunch");
  });
});

describe("flowProviderRuntime outbound masking", () => {
  it("masks provider and provider-run responses across flow.providers.* methods", async () => {
    const storedProvider = makeProvider();
    const storedProviderRun = makeProviderRun();
    mocks.discoverFlowProviders.mockResolvedValue([storedProvider]);
    mocks.listFlowProviders.mockReturnValue([storedProvider]);
    mocks.getFlowProvider.mockReturnValue(storedProvider);
    mocks.setFlowProviderState.mockReturnValue(storedProvider);
    mocks.listFlowProviderEvents.mockReturnValue([]);
    mocks.listProviderSupervisorRuns.mockReturnValue([storedProviderRun]);
    mocks.startFlowProvider.mockResolvedValue(storedProviderRun);
    mocks.stopFlowProviderRun.mockResolvedValue(storedProviderRun);
    mocks.buildProviderApprovalSummary.mockResolvedValue({
      provider: storedProvider,
      ready: true,
      checks: [],
      matchingFlows: [],
      recentRuns: [storedProviderRun],
      recentEvents: [],
      eventTypes: [],
      requiredCredentials: [],
      allowedHosts: [],
      hasProviderScript: true,
      hasBuildReport: true,
      hasSuccessfulSample: true,
    });

    const methods = new Map<
      string,
      (ctx: {
        params?: Record<string, unknown>;
        respond: (ok: boolean, data?: unknown) => void;
      }) => Promise<void> | void
    >();
    registerFlowProviderGateway({
      registerGatewayMethod: (method: string, handler: unknown) => {
        methods.set(
          method,
          handler as (ctx: {
            params?: Record<string, unknown>;
            respond: (ok: boolean, data?: unknown) => void;
          }) => Promise<void> | void,
        );
      },
    } as unknown as PlayerOnePluginApi);

    const invoke = async (method: string, params: Record<string, unknown> = {}) => {
      let answer: { ok: boolean; data?: unknown } | undefined;
      await methods.get(method)!({
        params,
        respond: (ok, data) => {
          answer = { ok, data };
        },
      });
      return answer!;
    };

    for (const answer of [
      await invoke("flow.providers.list"),
      await invoke("flow.providers.get", { providerId: "prov_1" }),
      await invoke("flow.providers.register"),
      await invoke("flow.providers.sample", { providerId: "prov_1" }),
      await invoke("flow.providers.start", { providerId: "prov_1" }),
      await invoke("flow.providers.stop", { providerId: "prov_1" }),
      await invoke("flow.providers.restart", { providerId: "prov_1" }),
      await invoke("flow.providers.runs", { providerId: "prov_1" }),
      await invoke("flow.providers.approval", { providerId: "prov_1" }),
      await invoke("flow.providers.setState", { providerId: "prov_1", state: "active" }),
    ]) {
      expect(answer.ok).toBe(true);
      assertMaskedPayload(answer.data);
    }

    const gotProvider = (await invoke("flow.providers.get", { providerId: "prov_1" })).data as {
      provider: { artifact: Record<string, unknown>; manifest: { artifact: Record<string, unknown> } };
    };
    const gotRuns = (await invoke("flow.providers.runs", { providerId: "prov_1" })).data as {
      runs: Array<{ command: Record<string, unknown> }>;
    };
    expect("args" in gotProvider.provider.artifact).toBe(false);
    expect("args" in gotProvider.provider.manifest.artifact).toBe(false);
    expect("args" in gotRuns.runs[0].command).toBe(false);

    expect(storedProvider.artifact.env).toEqual({ INTERNAL_SETTING: "env-setting-value" });
    expect(storedProviderRun.command.args).toContain("top-secret-arg");

    mocks.startFlowProvider.mockRejectedValueOnce(new Error("spawn env PASSWORD=provstart /missing ENOENT"));
    const failedStart = await invoke("flow.providers.start", { providerId: "prov_1" });
    expect(failedStart.ok).toBe(false);
    expect(JSON.stringify(failedStart.data)).not.toContain("provstart");
  });
});
