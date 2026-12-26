import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  startArtifactRun: vi.fn(),
  stopArtifactRun: vi.fn(),
  getRun: vi.fn(),
  listEvents: vi.fn(),
  listAsks: vi.fn(),
  listOpenWaits: vi.fn(),
  newId: vi.fn(),
  vendorRuntimeIntoFlow: vi.fn(),
  cleanupFlowdownAcceptanceAppData: vi.fn(),
}));

vi.mock("../../runtime/src/flowdown/runtime/artifact-runner.js", () => ({
  FLOWDOWN_ACCEPTANCE_ATTEMPT_ENV: "FLOWDOWN_ACCEPTANCE_ATTEMPT_ID",
  FLOWDOWN_VAULT_BINDINGS_ENV: "FLOWDOWN_VAULT_BINDINGS_JSON",
  cleanupFlowdownAcceptanceAppData: mocks.cleanupFlowdownAcceptanceAppData,
  startArtifactRun: mocks.startArtifactRun,
  stopArtifactRun: mocks.stopArtifactRun,
  vendorRuntimeIntoFlow: mocks.vendorRuntimeIntoFlow,
  instantiateAgentFlowArtifact: vi.fn(),
  parseFlowVaultBindingDefinitions: (value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return [];
    const credentials = (value as { credentials?: unknown }).credentials;
    return Array.isArray(credentials) ? credentials : [];
  },
}));

vi.mock("../../runtime/src/flowdown/store/runs.js", () => ({
  appendRuntimeEvent: vi.fn(),
  clearRuns: vi.fn(),
  countRuns: vi.fn(),
  getRun: mocks.getRun,
  listEvents: mocks.listEvents,
  listRuns: vi.fn(),
  newId: mocks.newId,
  saveRunResult: vi.fn(),
}));

vi.mock("../../runtime/src/gateway/loopback/client.js", () => ({
  withLoopbackGateway: vi.fn(),
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
}));
vi.mock("../../runtime/src/gateway/loopback/subagent-backend.js", () => ({
  createLoopbackGatewaySubagentBackend: vi.fn(),
  createPluginSubagentBackend: vi.fn(),
  shouldFallbackToLoopbackSubagent: vi.fn(),
}));

vi.mock("../../runtime/src/flowdown/runtime/run-waits.js", () => ({
  listOpenWaits: mocks.listOpenWaits,
}));

vi.mock("../../runtime/src/flowdown/runtime/pending-asks.js", () => ({
  listAsks: mocks.listAsks,
}));

import { DEFAULT_PROJECT_ID, flowProjectEntityId, getProjectLink, linkEntity } from "player-one/plugin-sdk/projects";
import {
  removeFlowBuildArtifactDirectory,
  setFlowBuildArtifactRootForTests,
  stageFlowBuildArtifact,
} from "../../runtime/src/flowdown/builds/artifacts.js";
import { createFlowBuild } from "../../runtime/src/flowdown/builds/registry.js";
import {
  createFlowdownCompilerBuildAdmission,
  runAcceptanceSmoke,
  runAcceptanceSmokeSuite,
  runFlowBuild,
  runFlowInstantiate,
  runFlowPatchConfig,
} from "../../runtime/src/gateway/player-one-registrations/flowRuntimeGateway.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import {
  closeOrchestrationDb as closeDb,
  getOrchestrationDb as getDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";

let artifactRoot: string;

beforeEach(() => {
  artifactRoot = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-build-artifacts-"));
  setFlowBuildArtifactRootForTests(artifactRoot);
  let nextId = 0;
  mocks.newId.mockReset().mockImplementation(() => `test-id-${++nextId}`);
  mocks.startArtifactRun.mockReset().mockResolvedValue({ id: "validation-run" });
  mocks.stopArtifactRun.mockReset().mockResolvedValue(undefined);
  mocks.getRun.mockReset().mockReturnValue({
    id: "validation-run",
    status: "completed",
    terminalReason: null,
  });
  mocks.listEvents.mockReset().mockReturnValue([]);
  mocks.listAsks.mockReset().mockReturnValue([]);
  mocks.listOpenWaits.mockReset().mockReturnValue([
    {
      waitId: "initial-wait",
      runId: "validation-run",
      matcher: { kind: "correlation", id: "fixture-correlation" },
      status: "open",
    },
  ]);
  mocks.vendorRuntimeIntoFlow.mockReset().mockReturnValue({ runtimeVersion: "test-runtime" });
  mocks.cleanupFlowdownAcceptanceAppData.mockReset();
});

afterEach(() => {
  setFlowBuildArtifactRootForTests(null);
  // Promoted snapshots are sealed read-only, directories included, so a plain
  // recursive remove cannot unlink inside them. Unseal the tree the same way
  // the runtime does.
  removeFlowBuildArtifactDirectory(artifactRoot);
});

describe("Flowdown acceptance project context", () => {
  it("always starts validation smoke in Default Project", async () => {
    await runAcceptanceSmoke({
      workspaceId: "workspace",
      flowName: "shared-flow",
      flowPath: "C:/flows/shared-flow/FLOW.md",
      artifact: { command: process.execPath },
      smokeInput: {},
    });

    expect(mocks.startArtifactRun).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "workspace",
        flowName: "shared-flow",
        projectId: DEFAULT_PROJECT_ID,
        agentId: "passthrough",
        triggeredBy: { kind: "validation", ref: "flow.build.acceptance_smoke" },
      }),
    );
  });

  it("runs every smoke case independently and returns ordered evidence", async () => {
    mocks.startArtifactRun.mockResolvedValueOnce({ id: "run-a" }).mockResolvedValueOnce({ id: "run-b" });
    mocks.getRun.mockImplementation((runId: string) => ({
      id: runId,
      status: "completed",
      terminalReason: null,
    }));
    mocks.listEvents.mockImplementation(({ runId }: { runId: string }) => [
      {
        kind: "result_saved",
        payload: { result: { ok: true, code: runId === "run-a" ? "branch_a" : "branch_b" } },
      },
    ]);

    const result = await runAcceptanceSmokeSuite({
      workspaceId: "workspace",
      flowName: "branched-flow",
      flowPath: "C:/flows/branched-flow/FLOW.md",
      artifact: { command: process.execPath },
      cases: [
        {
          index: 0,
          name: "branch A",
          input: { branch: "a" },
          inputSource: "case-input",
          trigger: null,
          tape: [],
          expectedResultCode: "branch_a",
        },
        {
          index: 1,
          name: "branch B",
          input: { branch: "b" },
          inputSource: "case-input",
          trigger: null,
          tape: [],
          expectedResultCode: "branch_b",
        },
      ],
    });

    expect(mocks.startArtifactRun).toHaveBeenCalledTimes(2);
    expect(mocks.startArtifactRun.mock.calls.map(([call]) => call.input)).toEqual([{ branch: "a" }, { branch: "b" }]);
    const acceptanceAttemptIds = mocks.startArtifactRun.mock.calls.map(
      ([call]) => call.artifact.env.FLOWDOWN_ACCEPTANCE_ATTEMPT_ID,
    );
    expect(new Set(acceptanceAttemptIds)).toEqual(new Set([acceptanceAttemptIds[0]]));
    expect(mocks.cleanupFlowdownAcceptanceAppData).toHaveBeenCalledWith({
      workspaceId: "workspace",
      flowName: "branched-flow",
      acceptanceAttemptId: acceptanceAttemptIds[0],
    });
    expect(result).toMatchObject({
      status: "passed",
      runId: "run-a",
      events: 1,
      runs: [
        {
          caseIndex: 0,
          caseName: "branch A",
          runId: "run-a",
          runtimeStatus: "completed",
          result: { ok: true, code: "branch_a", failureReason: null },
          expectedResultCode: "branch_a",
        },
        {
          caseIndex: 1,
          caseName: "branch B",
          runId: "run-b",
          runtimeStatus: "completed",
          result: { ok: true, code: "branch_b", failureReason: null },
          expectedResultCode: "branch_b",
        },
      ],
    });
  });

  it("starts direct-callable case input with a direct invocation reason", async () => {
    mocks.listEvents.mockReturnValue([
      {
        kind: "result_saved",
        payload: { result: { ok: true, code: "done" } },
      },
    ]);

    await runAcceptanceSmokeSuite({
      workspaceId: "workspace",
      flowName: "direct-flow",
      flowPath: "C:/flows/direct-flow/FLOW.md",
      artifact: { command: process.execPath },
      directCallable: true,
      cases: [
        {
          index: 0,
          name: "direct call",
          input: { value: 42 },
          inputSource: "case-input",
          trigger: null,
          tape: [],
          expectedResultCode: "done",
        },
      ],
    });

    expect(mocks.startArtifactRun).toHaveBeenCalledWith(
      expect.objectContaining({
        invocationReason: "direct",
      }),
    );
  });

  it("keeps trigger fixtures on the trigger invocation reason for direct-callable flows", async () => {
    mocks.listEvents.mockReturnValue([
      {
        kind: "result_saved",
        payload: { result: { ok: true, code: "done" } },
      },
    ]);

    await runAcceptanceSmokeSuite({
      workspaceId: "workspace",
      flowName: "hybrid-flow",
      flowPath: "C:/flows/hybrid-flow/FLOW.md",
      artifact: { command: process.execPath },
      directCallable: true,
      cases: [
        {
          index: 0,
          name: "trigger fixture",
          input: { value: 42 },
          inputSource: "trigger-fixture",
          trigger: { kind: "event", eventType: "channel.message" },
          tape: [],
          expectedResultCode: "done",
        },
      ],
    });

    expect(mocks.startArtifactRun).toHaveBeenCalledWith(
      expect.objectContaining({
        invocationReason: "trigger",
      }),
    );
  });

  it("uses a fresh app-data boundary for each acceptance suite", async () => {
    mocks.listEvents.mockReturnValue([
      {
        kind: "result_saved",
        payload: { result: { ok: true, code: "done" } },
      },
    ]);
    const smokeCase = {
      index: 0,
      name: "done",
      input: {},
      inputSource: "case-input" as const,
      trigger: null,
      tape: [],
      expectedResultCode: "done",
    };

    await runAcceptanceSmokeSuite({
      workspaceId: "workspace",
      flowName: "isolated-flow",
      flowPath: "C:/flows/isolated-flow/FLOW.md",
      artifact: { command: process.execPath },
      cases: [smokeCase],
    });
    await runAcceptanceSmokeSuite({
      workspaceId: "workspace",
      flowName: "isolated-flow",
      flowPath: "C:/flows/isolated-flow/FLOW.md",
      artifact: { command: process.execPath },
      cases: [smokeCase],
    });

    const attemptIds = mocks.startArtifactRun.mock.calls.map(
      ([call]) => call.artifact.env.FLOWDOWN_ACCEPTANCE_ATTEMPT_ID,
    );
    expect(attemptIds[0]).not.toBe(attemptIds[1]);
    expect(mocks.cleanupFlowdownAcceptanceAppData).toHaveBeenCalledTimes(2);
  });

  it("keeps the promoted manifest contract aligned across acceptance, storage, triggers and replay", async () => {
    const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-manifest-authority-"));
    const sourceDir = nodePath.join(root, "flows", "manifest-source");
    const flowPath = nodePath.join(sourceDir, "FLOW.md");
    nodeFs.mkdirSync(sourceDir, { recursive: true });
    nodeFs.writeFileSync(flowPath, "# Flow: manifest-source\n\nRun the accepted branch.\n");
    nodeFs.writeFileSync(nodePath.join(sourceDir, "artifact.mjs"), "process.exit(0);\n");
    setPlayerOneDbPathForTests(nodePath.join(root, "1p.db"));
    setDbPathForTests(nodePath.join(root, "test.db"));
    linkEntity("flow", flowProjectEntityId("workspace", "manifest-source"), DEFAULT_PROJECT_ID);

    const triggerSubscriptions = [
      {
        kind: "event",
        eventType: "channel.message",
        channel: "email",
        filter: { accountId: "accepted-account" },
      },
    ];
    const smokeRuns = [
      {
        name: "accepted-case",
        input: { shared: "accepted", branch: "accepted" },
        tape: [],
      },
    ];
    const bindings = {
      credentials: [
        {
          name: "accepted_secret",
          bindingId: "binding-accepted",
          consumer: "manifest-source",
          purpose: "acceptance",
        },
      ],
    };
    const entryPoint = {
      inputSchema: { type: "object", properties: { branch: { type: "string" } } },
      exampleCall: "Run the accepted branch",
    };

    mocks.listEvents.mockReturnValue([
      {
        kind: "result_saved",
        payload: { result: { ok: true, code: "accepted" } },
      },
    ]);

    try {
      const accepted = await runFlowBuild(
        {
          workspaceId: "workspace",
          flowName: "manifest-source",
          flowPath,
          executionProjectId: DEFAULT_PROJECT_ID,
          shape: "llm-stepped",
          artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: sourceDir },
          triggerSubscriptions,
          smokeRuns,
          bindings,
          entryPoint,
          description: "Accepted manifest description",
          compileReport: {
            triggerSubscriptions: [
              {
                kind: "event",
                eventType: "channel.message",
                channel: "email",
                filter: { accountId: "stale-account" },
              },
            ],
            smokeInput: { shared: "stale" },
            smokeRuns: [{ name: "stale-case", input: { branch: "stale" } }],
            smokeTape: [{ for: "ask_human:step=stale", reply: "stale" }],
            bindings: {
              credentials: [
                {
                  name: "stale_secret",
                  bindingId: "binding-stale",
                  consumer: "manifest-source",
                  purpose: "stale",
                },
              ],
            },
            entryPoint: {
              inputSchema: { type: "string" },
              exampleCall: "Run the stale branch",
            },
            description: "Stale compile report description",
          },
        },
        createFlowdownCompilerBuildAdmission(),
      );

      const report = accepted.build.compileReport as Record<string, unknown>;
      expect(mocks.startArtifactRun.mock.calls[0]?.[0].input).toEqual({
        shared: "accepted",
        branch: "accepted",
      });
      expect(report).toMatchObject({
        triggerSubscriptions,
        smokeRuns,
        bindings,
        entryPoint,
        description: "Accepted manifest description",
      });
      expect(report).not.toHaveProperty("smokeInput");
      expect(report).not.toHaveProperty("smokeTape");
      expect(accepted.build.entryPointInputSchema).toEqual(entryPoint.inputSchema);
      expect(JSON.parse(accepted.build.artifact.env?.FLOWDOWN_VAULT_BINDINGS_JSON ?? "[]")).toEqual(
        bindings.credentials,
      );
      expect(accepted.triggers.subscriptions).toEqual([
        expect.objectContaining({
          declaration: expect.objectContaining({
            filter: expect.objectContaining({ accountId: "accepted-account" }),
          }),
        }),
      ]);

      const replayed = await runFlowInstantiate({
        workspaceId: "workspace",
        sourceFlowName: "manifest-source",
        newFlowName: "manifest-copy",
      });

      expect(mocks.startArtifactRun.mock.calls.map(([call]) => call.input)).toEqual([
        { shared: "accepted", branch: "accepted" },
        { shared: "accepted", branch: "accepted" },
      ]);
      expect(replayed.build.compileReport).toEqual(report);
      expect(replayed.build.executionProjectId).toBe(DEFAULT_PROJECT_ID);
      expect(
        getProjectLink(DEFAULT_PROJECT_ID, "flow", flowProjectEntityId("workspace", "manifest-copy")),
      ).not.toBeNull();
      expect(replayed.triggers).toEqual([
        expect.objectContaining({
          declaration: expect.objectContaining({
            filter: expect.objectContaining({ accountId: "accepted-account" }),
          }),
        }),
      ]);
    } finally {
      closeDb();
      closePlayerOneDb();
      setDbPathForTests(null);
      setPlayerOneDbPathForTests(null);
      nodeFs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects a completed trigger-only run that saved missing_input", async () => {
    mocks.listEvents.mockReturnValue([
      {
        kind: "result_saved",
        payload: { result: { data: { ok: false, code: "missing_input" } } },
      },
    ]);

    await expect(
      runAcceptanceSmoke({
        workspaceId: "workspace",
        flowName: "trigger-flow",
        flowPath: "C:/flows/trigger-flow/FLOW.md",
        artifact: { command: process.execPath },
        smokeInput: { trigger: { type: "event" }, payload: {} },
        smokeTape: [],
      }),
    ).rejects.toThrow(/missing_input/i);
  });

  it("reports a fixture failure before the generic tape-resume failure", async () => {
    mocks.getRun.mockReturnValue({
      id: "validation-run",
      status: "failed",
      terminalReason: "artifact_failed",
    });
    mocks.listEvents.mockReturnValue([
      {
        kind: "agent_call_failed",
        payload: {
          status: "acceptance_fixture_missing",
          message: "Flowdown acceptance reached agent call without an exact case-local fixture.",
        },
      },
    ]);

    await expect(
      runAcceptanceSmoke({
        workspaceId: "workspace",
        flowName: "agent-flow",
        flowPath: "C:/flows/agent-flow/FLOW.md",
        artifact: { command: process.execPath },
        smokeInput: {},
        smokeTape: [{ for: "ask_human:step=approve", reply: "yes" }],
        requireAgentFixtures: true,
      }),
    ).rejects.toThrow(/without an exact case-local fixture/i);
  });

  // #919: a refused agent call kills the artifact, and the build used to fail
  // with `exit_1`. The refusal is what says which agent and what to change.
  const REFUSAL =
    "runtime grant does not allow agent zz-reviewer. A compiled flow may call passthrough, the agent its run " +
    "belongs to, and each agent its FLOW.md names as `agent:<id>` under ## Requires. Name it as " +
    "`agent:zz-reviewer` in FLOW.md and rebuild, or omit agentId for a plain model call.";

  it("names the grant refusal instead of the exit code it caused (#919)", async () => {
    mocks.getRun.mockReturnValue({ id: "validation-run", status: "failed", terminalReason: "exit_1" });
    mocks.listEvents.mockReturnValue([
      { kind: "agent_call_started", payload: { agentId: "passthrough" } },
      {
        kind: "runtime_grant_refused",
        payload: { method: "flow.runtime.callAgent", agentId: "zz-reviewer", status: 403, message: REFUSAL },
      },
      { kind: "artifact_stderr", payload: { text: "FlowdownRuntimeError: HTTP 403" } },
      { kind: "artifact_failed", payload: { code: 1, signal: null } },
    ]);

    const failure = runAcceptanceSmoke({
      workspaceId: "workspace",
      flowName: "named-agent-flow",
      flowPath: "C:/flows/named-agent-flow/FLOW.md",
      artifact: { command: process.execPath },
      smokeInput: {},
    });

    await expect(failure).rejects.toThrow(
      "Flowdown acceptance smoke failed for run validation-run: " + REFUSAL + " (the run then ended exit_1)",
    );
  });

  it("adds the grant refusal to a failure it caused by another route (#919)", async () => {
    // An artifact that catches the 403 and falls back finishes on the wrong
    // business branch instead of dying; the refusal is still the reason.
    mocks.listEvents.mockReturnValue([
      { kind: "runtime_grant_refused", payload: { agentId: "zz-reviewer", status: 403, message: REFUSAL } },
      { kind: "result_saved", payload: { result: { ok: true, code: "reviewed_by_fallback" } } },
    ]);

    const failure = runAcceptanceSmoke({
      workspaceId: "workspace",
      flowName: "named-agent-flow",
      flowPath: "C:/flows/named-agent-flow/FLOW.md",
      artifact: { command: process.execPath },
      smokeInput: {},
      expectedResultCode: "reviewed",
    });

    await expect(failure).rejects.toThrow(
      /business outcome mismatch.*The runtime refused a call during this run: runtime grant does not allow agent zz-reviewer/s,
    );
  });

  it("leaves a failure with no grant refusal exactly as it was", async () => {
    mocks.getRun.mockReturnValue({ id: "validation-run", status: "failed", terminalReason: "exit_7" });
    mocks.listEvents.mockReturnValue([{ kind: "artifact_failed", payload: { code: 7, signal: null } }]);

    await expect(
      runAcceptanceSmoke({
        workspaceId: "workspace",
        flowName: "plain-failure",
        flowPath: "C:/flows/plain-failure/FLOW.md",
        artifact: { command: process.execPath },
        smokeInput: {},
      }),
    ).rejects.toThrow('Flowdown acceptance smoke failed for run validation-run: exit_7 ({"code":7,"signal":null})');
  });

  it("accepts suspended runs only for the tape-based contract", async () => {
    mocks.getRun.mockReturnValue({
      id: "validation-run",
      status: "suspended",
      terminalReason: null,
    });

    await expect(
      runAcceptanceSmoke({
        workspaceId: "workspace",
        flowName: "ask-flow",
        flowPath: "C:/flows/ask-flow/FLOW.md",
        artifact: { command: process.execPath },
        smokeInput: {},
        smokeTape: [],
      }),
    ).resolves.toMatchObject({ status: "passed", runtimeStatus: "suspended" });

    await expect(
      runAcceptanceSmoke({
        workspaceId: "workspace",
        flowName: "ask-flow",
        flowPath: "C:/flows/ask-flow/FLOW.md",
        artifact: { command: process.execPath },
        smokeInput: {},
        smokeTape: [],
        requireAgentFixtures: true,
      }),
    ).rejects.toThrow(/suspended/i);

    vi.useFakeTimers();
    try {
      const legacy = runAcceptanceSmoke({
        workspaceId: "workspace",
        flowName: "ask-flow",
        flowPath: "C:/flows/ask-flow/FLOW.md",
        artifact: { command: process.execPath },
        smokeInput: {},
        smokeTimeoutMs: 1_000,
      });
      const rejected = expect(legacy).rejects.toThrow(/timed out/i);
      await vi.advanceTimersByTimeAsync(1_100);
      await rejected;
    } finally {
      vi.useRealTimers();
    }
  });

  // #891: a run left behind by a smoke that gave up kept anything working for
  // it going, such as an ask_flow fixture delivery polling until the ask's 24 h
  // default. The smoke now stops it.
  it("stops the run of a smoke that gave up, and leaves passed or ended runs alone", async () => {
    mocks.getRun.mockReturnValue({ id: "validation-run", status: "suspended", terminalReason: null });
    await expect(
      runAcceptanceSmoke({
        workspaceId: "workspace",
        flowName: "ask-flow",
        flowPath: "C:/flows/ask-flow/FLOW.md",
        artifact: { command: process.execPath },
        smokeInput: {},
        smokeTape: [],
      }),
    ).resolves.toMatchObject({ status: "passed", runtimeStatus: "suspended" });
    expect(mocks.stopArtifactRun).not.toHaveBeenCalled();

    await expect(
      runAcceptanceSmoke({
        workspaceId: "workspace",
        flowName: "ask-flow",
        flowPath: "C:/flows/ask-flow/FLOW.md",
        artifact: { command: process.execPath },
        smokeInput: {},
        smokeTape: [],
        requireAgentFixtures: true,
      }),
    ).rejects.toThrow(/suspended/i);
    expect(mocks.stopArtifactRun).toHaveBeenCalledTimes(1);
    expect(mocks.stopArtifactRun).toHaveBeenCalledWith("validation-run", "acceptance_smoke_ended");

    mocks.stopArtifactRun.mockClear();
    mocks.getRun.mockReturnValue({ id: "validation-run", status: "running", terminalReason: null });
    mocks.stopArtifactRun.mockRejectedValueOnce(new Error("process already gone"));
    vi.useFakeTimers();
    try {
      const timedOut = runAcceptanceSmoke({
        workspaceId: "workspace",
        flowName: "ask-flow",
        flowPath: "C:/flows/ask-flow/FLOW.md",
        artifact: { command: process.execPath },
        smokeInput: {},
        smokeTimeoutMs: 1_000,
      });
      // A stop that fails does not hide why the smoke failed.
      const rejected = expect(timedOut).rejects.toThrow(/timed out/i);
      await vi.advanceTimersByTimeAsync(1_100);
      await rejected;
    } finally {
      vi.useRealTimers();
    }
    expect(mocks.stopArtifactRun).toHaveBeenCalledWith("validation-run", "acceptance_smoke_ended");

    mocks.stopArtifactRun.mockClear();
    mocks.getRun.mockReturnValue({ id: "validation-run", status: "completed", terminalReason: null });
    await expect(
      runAcceptanceSmoke({
        workspaceId: "workspace",
        flowName: "no-op-flow",
        flowPath: "C:/flows/no-op-flow/FLOW.md",
        artifact: { command: process.execPath },
        smokeInput: {},
        requireAgentFixtures: true,
      }),
    ).rejects.toThrow(/without saving a terminal result/i);
    expect(mocks.stopArtifactRun).not.toHaveBeenCalled();
  });

  it("rejects a modern completed case with no terminal semantic result", async () => {
    await expect(
      runAcceptanceSmoke({
        workspaceId: "workspace",
        flowName: "no-op-flow",
        flowPath: "C:/flows/no-op-flow/FLOW.md",
        artifact: { command: process.execPath },
        smokeInput: {},
        smokeTape: [],
        requireAgentFixtures: true,
      }),
    ).rejects.toThrow(/without saving a terminal result/i);
  });

  it("rejects a modern completed case whose saved terminal result is null", async () => {
    mocks.listEvents.mockReturnValue([
      {
        kind: "result_saved",
        payload: { result: null },
      },
    ]);

    await expect(
      runAcceptanceSmoke({
        workspaceId: "workspace",
        flowName: "null-result-flow",
        flowPath: "C:/flows/null-result-flow/FLOW.md",
        artifact: { command: process.execPath },
        smokeInput: {},
        smokeTape: [],
        requireAgentFixtures: true,
      }),
    ).rejects.toThrow(/ok:true/i);
  });

  it("rejects a successful result from the wrong business branch", async () => {
    mocks.listEvents.mockReturnValue([
      {
        kind: "result_saved",
        payload: { result: { ok: true, code: "already_notified" } },
      },
    ]);

    await expect(
      runAcceptanceSmoke({
        workspaceId: "workspace",
        flowName: "branch-proof-flow",
        flowPath: "C:/flows/branch-proof-flow/FLOW.md",
        artifact: { command: process.execPath },
        smokeInput: {},
        smokeTape: [],
        requireAgentFixtures: true,
        expectedResultCode: "notified",
      }),
    ).rejects.toThrow(/business outcome mismatch.*notified.*already_notified/i);
  });

  it("waits for a sub-flow fixture continuation instead of accepting the first suspension", async () => {
    mocks.getRun
      .mockReturnValueOnce({
        id: "validation-run",
        status: "suspended",
        terminalReason: null,
      })
      .mockReturnValueOnce({
        id: "validation-run",
        status: "running",
        terminalReason: null,
      })
      .mockReturnValue({
        id: "validation-run",
        status: "completed",
        terminalReason: null,
      });
    mocks.listEvents.mockReturnValue([
      {
        kind: "result_saved",
        payload: { result: { ok: true } },
      },
    ]);
    mocks.listAsks.mockReturnValue([
      {
        correlationId: "fixture-correlation",
        kind: "flow",
        status: "completed",
        ownerStep: null,
        target: { flowName: "child-flow" },
      },
    ]);

    await expect(
      runAcceptanceSmoke({
        workspaceId: "workspace",
        flowName: "parent-flow",
        flowPath: "C:/flows/parent-flow/FLOW.md",
        artifact: { command: process.execPath },
        smokeInput: {},
        smokeTape: [
          {
            for: "ask_flow:flowName=child-flow",
            payload: { ok: true },
          },
        ],
        requireAgentFixtures: true,
      }),
    ).resolves.toMatchObject({ status: "passed", runtimeStatus: "completed" });

    expect(mocks.getRun).toHaveBeenCalledTimes(3);
  });

  it("rejects a second uncontracted suspension after the sub-flow fixture was consumed", async () => {
    mocks.getRun.mockReturnValue({
      id: "validation-run",
      status: "suspended",
      terminalReason: null,
    });
    mocks.listEvents.mockReturnValue([
      {
        kind: "result_saved",
        payload: { result: { ok: true } },
      },
    ]);
    mocks.listAsks.mockReturnValue([
      {
        correlationId: "fixture-correlation",
        kind: "flow",
        status: "completed",
        ownerStep: null,
        target: { flowName: "child-flow" },
      },
      {
        correlationId: "human-correlation",
        kind: "human",
        status: "pending",
      },
    ]);
    mocks.listOpenWaits.mockReturnValue([
      {
        waitId: "human-wait",
        runId: "validation-run",
        matcher: { kind: "correlation", id: "human-correlation" },
        status: "open",
      },
    ]);

    await expect(
      runAcceptanceSmoke({
        workspaceId: "workspace",
        flowName: "parent-flow",
        flowPath: "C:/flows/parent-flow/FLOW.md",
        artifact: { command: process.execPath },
        smokeInput: {},
        smokeTape: [
          {
            for: "ask_flow:flowName=child-flow",
            payload: { ok: true },
          },
        ],
        requireAgentFixtures: true,
        smokeTimeoutMs: 1_000,
      }),
    ).rejects.toThrow(/suspended/i);

    // Two polls, then the failed smoke's one read to see whether its run still
    // needs stopping.
    expect(mocks.getRun).toHaveBeenCalledTimes(3);
    expect(mocks.stopArtifactRun).toHaveBeenCalledWith("validation-run", "acceptance_smoke_ended");
  });

  it("does not accept an unrelated suspension when an ask_flow fixture was never reached", async () => {
    vi.useFakeTimers();
    try {
      mocks.getRun.mockReturnValue({
        id: "validation-run",
        status: "suspended",
        terminalReason: null,
      });
      mocks.listAsks.mockReturnValue([]);
      mocks.listOpenWaits.mockReturnValue([
        {
          waitId: "timer-wait",
          runId: "validation-run",
          matcher: { kind: "event", eventType: "timer.fired" },
          status: "open",
        },
      ]);

      const smoke = runAcceptanceSmoke({
        workspaceId: "workspace",
        flowName: "parent-flow",
        flowPath: "C:/flows/parent-flow/FLOW.md",
        artifact: { command: process.execPath },
        smokeInput: {},
        smokeTape: [
          {
            for: "ask_flow:flowName=child-flow",
            payload: { ok: true },
          },
        ],
        requireAgentFixtures: true,
        smokeTimeoutMs: 1_000,
      });
      const rejected = expect(smoke).rejects.toThrow(/waiting for sub-flow fixture continuation/i);
      await vi.advanceTimersByTimeAsync(1_100);
      await rejected;
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps live bindings and REVIEW unchanged when patch acceptance fails", async () => {
    const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-patch-stage-"));
    const flowDir = nodePath.join(root, "flows", "patch-test");
    const flowPath = nodePath.join(flowDir, "FLOW.md");
    const bindingsPath = nodePath.join(flowDir, "bindings.json");
    const reviewPath = nodePath.join(flowDir, "REVIEW.md");
    nodeFs.mkdirSync(flowDir, { recursive: true });
    nodeFs.writeFileSync(flowPath, "# Flow: patch-test\n\n## Steps\n\n### Start\n\nReturn.\n");
    nodeFs.writeFileSync(nodePath.join(flowDir, "artifact.mjs"), "process.exit(1);\n");
    nodeFs.writeFileSync(bindingsPath, '{\n  "mode": "old"\n}\n');
    nodeFs.writeFileSync(reviewPath, "# Existing review\n");
    setDbPathForTests(nodePath.join(root, "test.db"));

    try {
      createFlowBuild({
        workspaceId: "workspace",
        flowName: "patch-test",
        flowPath,
        artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: flowDir },
        compileReport: { smokeRuns: [{ name: "patch", input: {} }] },
        status: "built",
      });

      let stagedConfig = "";
      let stagedPath = "";
      mocks.startArtifactRun.mockImplementation(async (params: { artifact: { acceptanceConfigPath?: string } }) => {
        stagedPath = params.artifact.acceptanceConfigPath ?? "";
        stagedConfig = nodeFs.readFileSync(stagedPath, "utf8");
        return { id: "validation-run" };
      });
      mocks.getRun.mockReturnValue({
        id: "validation-run",
        status: "failed",
        terminalReason: "injected smoke failure",
      });

      await expect(
        runFlowPatchConfig({
          workspaceId: "workspace",
          flowName: "patch-test",
          set: { mode: "new" },
          note: "must not be recorded",
        }),
      ).rejects.toThrow(/injected smoke failure/i);

      expect(JSON.parse(stagedConfig)).toEqual({ mode: "new" });
      // Staged where the runner takes an acceptance config (`resolveArtifactConfigPath`), never the copy's bindings.json.
      expect(nodePath.basename(stagedPath)).toMatch(/^\.bindings\.patch-[a-f0-9-]+\.json$/);
      expect(nodeFs.existsSync(stagedPath)).toBe(false);
      expect(nodeFs.readFileSync(bindingsPath, "utf8")).toBe('{\n  "mode": "old"\n}\n');
      expect(nodeFs.readFileSync(reviewPath, "utf8")).toBe("# Existing review\n");
      expect((getDb().prepare("SELECT count(*) AS count FROM flow_builds").get() as { count: number }).count).toBe(1);
    } finally {
      closeDb();
      setDbPathForTests(null);
      nodeFs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["bindings.json", "REVIEW.md"])(
    "refuses a patch before acceptance when the flow's %s is not UTF-8, changing nothing",
    async (file) => {
      const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-patch-not-utf8-"));
      const flowDir = nodePath.join(root, "flows", "patch-latin1");
      const flowPath = nodePath.join(flowDir, "FLOW.md");
      const target = nodePath.join(flowDir, file);
      nodeFs.mkdirSync(flowDir, { recursive: true });
      nodeFs.writeFileSync(flowPath, "# Flow: patch-latin1\n\n## Steps\n\n### Start\n\nReturn.\n");
      nodeFs.writeFileSync(nodePath.join(flowDir, "artifact.mjs"), "process.exit(0);\n");
      nodeFs.writeFileSync(nodePath.join(flowDir, "bindings.json"), '{"mode":"old"}\n');
      setDbPathForTests(nodePath.join(root, "test.db"));
      mocks.startArtifactRun.mockClear();

      try {
        createFlowBuild({
          workspaceId: "workspace",
          flowName: "patch-latin1",
          flowPath,
          artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: flowDir },
          compileReport: { smokeRuns: [{ name: "patch", input: {} }] },
          status: "built",
        });
        const bytes = Buffer.from('{"mode":"caf\u00e9"}\n', "latin1");
        nodeFs.writeFileSync(target, bytes);

        await expect(
          runFlowPatchConfig({
            workspaceId: "workspace",
            flowName: "patch-latin1",
            set: { mode: "new" },
            note: "a correction",
          }),
        ).rejects.toMatchObject({ code: "file_not_utf8" });

        expect(nodeFs.readFileSync(target).equals(bytes)).toBe(true);
        expect(mocks.startArtifactRun).not.toHaveBeenCalled();
        expect((getDb().prepare("SELECT count(*) AS count FROM flow_builds").get() as { count: number }).count).toBe(1);
      } finally {
        closeDb();
        setDbPathForTests(null);
        nodeFs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("promotes the same patched bindings snapshot that acceptance verified", async () => {
    const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-patch-promote-"));
    const flowDir = nodePath.join(root, "flows", "patch-promote");
    const flowPath = nodePath.join(flowDir, "FLOW.md");
    const bindingsPath = nodePath.join(flowDir, "bindings.json");
    nodeFs.mkdirSync(flowDir, { recursive: true });
    nodeFs.writeFileSync(flowPath, "# Flow: patch-promote\n\n## Steps\n\n### Start\n\nReturn.\n");
    nodeFs.writeFileSync(nodePath.join(flowDir, "artifact.mjs"), "process.exit(0);\n");
    nodeFs.writeFileSync(bindingsPath, '{\n  "mode": "old"\n}\n');
    setDbPathForTests(nodePath.join(root, "test.db"));
    mocks.getRun.mockReturnValue({
      id: "validation-run",
      status: "completed",
      terminalReason: null,
    });
    mocks.listEvents.mockReturnValue([
      {
        kind: "result_saved",
        payload: { result: { ok: true } },
      },
    ]);

    try {
      createFlowBuild({
        workspaceId: "workspace",
        flowName: "patch-promote",
        flowPath,
        artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: flowDir },
        compileReport: { smokeRuns: [{ name: "patch", input: {} }] },
        status: "built",
      });

      const result = await runFlowPatchConfig({
        workspaceId: "workspace",
        flowName: "patch-promote",
        set: { mode: "new" },
      });

      expect(result.patched).toEqual(["mode"]);
      expect(JSON.parse(nodeFs.readFileSync(result.bindingsPath, "utf8"))).toEqual({ mode: "new" });
      expect(
        JSON.parse(nodeFs.readFileSync(nodePath.join(result.build.artifact.cwd!, "bindings.json"), "utf8")),
      ).toEqual({ mode: "new" });
    } finally {
      closeDb();
      setDbPathForTests(null);
      nodeFs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform !== "win32")(
    "refuses to read or overwrite a symlinked bindings.json during flow_patch",
    async () => {
      const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-patch-symlink-"));
      const outside = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-patch-symlink-out-"));
      const flowDir = nodePath.join(root, "flows", "patch-symlink");
      const flowPath = nodePath.join(flowDir, "FLOW.md");
      const bindingsPath = nodePath.join(flowDir, "bindings.json");
      const outsideBindings = nodePath.join(outside, "secret.json");
      nodeFs.mkdirSync(flowDir, { recursive: true });
      nodeFs.writeFileSync(flowPath, "# Flow: patch-symlink\n\n## Steps\n\n### Start\n\nReturn.\n");
      nodeFs.writeFileSync(nodePath.join(flowDir, "artifact.mjs"), "process.exit(0);\n");
      nodeFs.writeFileSync(outsideBindings, '{\n  "mode": "outside"\n}\n');
      nodeFs.symlinkSync(outsideBindings, bindingsPath);
      setDbPathForTests(nodePath.join(root, "test.db"));
      mocks.getRun.mockReturnValue({
        id: "validation-run",
        status: "completed",
        terminalReason: null,
      });
      mocks.listEvents.mockReturnValue([
        {
          kind: "result_saved",
          payload: { result: { ok: true } },
        },
      ]);

      try {
        createFlowBuild({
          workspaceId: "workspace",
          flowName: "patch-symlink",
          flowPath,
          artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: flowDir },
          compileReport: { smokeRuns: [{ name: "patch", input: {} }] },
          status: "built",
        });

        await expect(
          runFlowPatchConfig({
            workspaceId: "workspace",
            flowName: "patch-symlink",
            set: { mode: "new" },
          }),
        ).rejects.toThrow(/workspace_file_symlink_not_allowed|symlink/i);

        expect(nodeFs.readFileSync(outsideBindings, "utf8")).toBe('{\n  "mode": "outside"\n}\n');
      } finally {
        closeDb();
        setDbPathForTests(null);
        nodeFs.rmSync(root, { recursive: true, force: true });
        nodeFs.rmSync(outside, { recursive: true, force: true });
      }
    },
  );

  it("refuses to reseal a tampered accepted snapshot through flow_patch", async () => {
    const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-patch-seal-"));
    const flowDir = nodePath.join(root, "flows", "patch-seal");
    const flowPath = nodePath.join(flowDir, "FLOW.md");
    nodeFs.mkdirSync(flowDir, { recursive: true });
    nodeFs.writeFileSync(flowPath, "# Flow: patch-seal\n\n## Steps\n\n### Start\n\nReturn.\n");
    nodeFs.writeFileSync(nodePath.join(flowDir, "artifact.mjs"), "process.exit(0);\n");
    nodeFs.writeFileSync(nodePath.join(flowDir, "bindings.json"), '{\n  "mode": "old"\n}\n');
    setDbPathForTests(nodePath.join(root, "test.db"));

    try {
      const staged = await stageFlowBuildArtifact(
        {
          command: process.execPath,
          args: ["artifact.mjs"],
          cwd: flowDir,
        },
        flowDir,
      );
      staged.createAcceptanceCopy().discard();
      const promoted = staged.promote();
      staged.retain();
      createFlowBuild({
        workspaceId: "workspace",
        flowName: "patch-seal",
        flowPath,
        artifact: promoted,
        compileReport: { smokeRuns: [{ name: "patch", input: {} }] },
      });
      const acceptedEntry = nodePath.join(promoted.cwd!, "artifact.mjs");
      nodeFs.chmodSync(acceptedEntry, 0o644);
      nodeFs.writeFileSync(acceptedEntry, "process.exit(99);\n");

      await expect(
        runFlowPatchConfig({
          workspaceId: "workspace",
          flowName: "patch-seal",
          set: { mode: "new" },
        }),
      ).rejects.toThrow(/bytes changed after acceptance/i);
      expect(mocks.startArtifactRun).not.toHaveBeenCalled();
      expect((getDb().prepare("SELECT count(*) AS count FROM flow_builds").get() as { count: number }).count).toBe(1);
    } finally {
      closeDb();
      setDbPathForTests(null);
      nodeFs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("makes an immutable snapshot editable before instantiating a renamed binding variant", async () => {
    const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-instantiate-seal-"));
    const sourceDir = nodePath.join(root, "flows", "source-sealed");
    const sourcePath = nodePath.join(sourceDir, "FLOW.md");
    const targetDir = nodePath.join(root, "flows", "target-sealed");
    nodeFs.mkdirSync(sourceDir, { recursive: true });
    nodeFs.writeFileSync(sourcePath, "# Flow: source-sealed\n\n## Steps\n\n### Start\n\nReturn.\n");
    nodeFs.writeFileSync(nodePath.join(sourceDir, "artifact.mjs"), "process.exit(0);\n");
    nodeFs.writeFileSync(nodePath.join(sourceDir, "bindings.json"), '{\n  "mode": "old"\n}\n');
    setDbPathForTests(nodePath.join(root, "test.db"));
    mocks.listEvents.mockReturnValue([
      {
        kind: "result_saved",
        payload: { result: { ok: true } },
      },
    ]);

    try {
      const staged = await stageFlowBuildArtifact(
        {
          command: process.execPath,
          args: ["artifact.mjs"],
          cwd: sourceDir,
        },
        sourceDir,
      );
      staged.createAcceptanceCopy().discard();
      const promoted = staged.promote();
      staged.retain();
      createFlowBuild({
        workspaceId: "workspace",
        flowName: "source-sealed",
        flowPath: sourcePath,
        artifact: promoted,
        compileReport: { smokeRuns: [{ name: "instantiate", input: {} }] },
      });

      const result = await runFlowInstantiate({
        workspaceId: "workspace",
        sourceFlowName: "source-sealed",
        newFlowName: "target-sealed",
        bindings: { mode: "new" },
      });

      expect(nodeFs.readFileSync(nodePath.join(targetDir, "FLOW.md"), "utf8")).toContain("# Flow: target-sealed");
      expect(JSON.parse(nodeFs.readFileSync(nodePath.join(targetDir, "bindings.json"), "utf8"))).toEqual({
        mode: "new",
      });
      expect(result.build.artifact.integrityVersion).toBe(2);
      expect(nodeFs.readFileSync(nodePath.join(promoted.cwd!, "FLOW.md"), "utf8")).toContain("# Flow: source-sealed");
    } finally {
      closeDb();
      setDbPathForTests(null);
      nodeFs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("removes a rejected instantiated flow so the same name can be retried", async () => {
    const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-instantiate-stage-"));
    const sourceDir = nodePath.join(root, "flows", "source-flow");
    const sourcePath = nodePath.join(sourceDir, "FLOW.md");
    const targetDir = nodePath.join(root, "flows", "target-flow");
    nodeFs.mkdirSync(sourceDir, { recursive: true });
    nodeFs.writeFileSync(sourcePath, "# Flow: source-flow\n\n## Steps\n\n### Start\n\nReturn.\n");
    nodeFs.writeFileSync(nodePath.join(sourceDir, "artifact.mjs"), "process.exit(0);\n");
    setDbPathForTests(nodePath.join(root, "test.db"));

    try {
      createFlowBuild({
        workspaceId: "workspace",
        flowName: "source-flow",
        flowPath: sourcePath,
        artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: sourceDir },
        compileReport: { smokeRuns: [{ name: "instantiate", input: {} }] },
        status: "built",
      });
      mocks.getRun.mockReturnValue({
        id: "validation-run",
        status: "failed",
        terminalReason: "injected smoke failure",
      });

      await expect(
        runFlowInstantiate({
          workspaceId: "workspace",
          sourceFlowName: "source-flow",
          newFlowName: "target-flow",
        }),
      ).rejects.toThrow(/injected smoke failure/i);

      expect(nodeFs.existsSync(sourceDir)).toBe(true);
      expect(nodeFs.existsSync(targetDir)).toBe(false);
      expect((getDb().prepare("SELECT count(*) AS count FROM flow_builds").get() as { count: number }).count).toBe(1);

      mocks.getRun.mockReturnValue({
        id: "validation-run",
        status: "completed",
        terminalReason: null,
      });
      mocks.listEvents.mockReturnValue([
        {
          kind: "result_saved",
          payload: { result: { ok: true } },
        },
      ]);

      await expect(
        runFlowInstantiate({
          workspaceId: "workspace",
          sourceFlowName: "source-flow",
          newFlowName: "target-flow",
        }),
      ).resolves.toMatchObject({ flowName: "target-flow", flowDir: targetDir });
    } finally {
      closeDb();
      setDbPathForTests(null);
      nodeFs.rmSync(root, { recursive: true, force: true });
    }
  });
});
