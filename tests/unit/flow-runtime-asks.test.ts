import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createAsk: vi.fn(),
  getLatestSuccessfulFlowBuild: vi.fn(),
  getRun: vi.fn(),
  markCompleted: vi.fn(),
  publishEvent: vi.fn(),
  startArtifactRun: vi.fn(),
  validateJsonSchema: vi.fn(),
  state: {
    parentStatus: "running",
    waitReady: false,
  },
}));

vi.mock("../../easyclaw/src/flowdown/runtime/artifact-runner.js", () => ({
  startArtifactRun: mocks.startArtifactRun,
}));

vi.mock("../../easyclaw/src/flowdown/builds/registry.js", () => ({
  getLatestSuccessfulFlowBuild: mocks.getLatestSuccessfulFlowBuild,
}));

vi.mock("../../easyclaw/src/gateway/easy-registrations/flowRuntimeGateway.js", () => ({
  callAgent: vi.fn(),
  validateJsonSchema: mocks.validateJsonSchema,
}));

vi.mock("../../easyclaw/src/flowdown/runtime/pending-asks.js", () => ({
  createAsk: mocks.createAsk,
  listAsks: vi.fn(() => []),
  markCompleted: mocks.markCompleted,
  markFailed: vi.fn(),
  markTimedOut: vi.fn(),
}));

vi.mock("../../easyclaw/src/flowdown/runtime/event-bus.js", () => ({
  publishEvent: mocks.publishEvent,
}));

vi.mock("../../easyclaw/src/gateway/easy-registrations/runtime/registerRuntimeMethod.js", () => ({
  registerRuntimeMethod: vi.fn(),
}));

vi.mock("../../easyclaw/src/gateway/easy-registrations/runtime/skills-injection.js", () => ({
  parseSkillNames: vi.fn(() => []),
}));

vi.mock("../../easyclaw/src/flowdown/store/runs.js", () => ({
  getRun: mocks.getRun,
}));

vi.mock("../../easyclaw/src/flowdown/runtime/run-waits.js", () => ({
  listOpenWaits: vi.fn(() => mocks.state.waitReady
    ? [{
        waitId: "fixture-wait",
        runId: "parent-run",
        matcher: { kind: "correlation", id: "fixture-correlation" },
        status: "open",
      }]
    : []),
}));

import { askFlow } from "../../easyclaw/src/gateway/easy-registrations/runtime/asks.js";
import { buildAcceptanceAgentFixtureEnvironment } from "../../easyclaw/src/flowdown/builds/acceptance.js";

const api = {} as never;
const resultSchema = {
  type: "object",
  required: ["ok"],
  properties: { ok: { type: "boolean" } },
};

function setParentAcceptanceRun(tape: unknown[], required = true): void {
  mocks.getRun.mockImplementation((runId: string) => runId === "parent-run"
    ? {
        id: runId,
        status: mocks.state.parentStatus,
        workspaceId: "workspace",
        triggeredBy: { kind: "validation", ref: "flow.build.acceptance_smoke" },
        artifactSnapshot: {
          command: process.execPath,
          env: {
            FLOWDOWN_TEST_MODE: "1",
            FLOWDOWN_ACCEPTANCE_SMOKE: "1",
            FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS: "1",
            ...buildAcceptanceAgentFixtureEnvironment({ tape, required }),
          },
        },
      }
    : {
        id: runId,
        status: "completed",
        output: { ok: true },
      });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.state.parentStatus = "running";
  mocks.state.waitReady = false;
  mocks.validateJsonSchema.mockReturnValue({ valid: true, errors: [] });
  mocks.createAsk.mockImplementation((params: Record<string, unknown>) => params);
  mocks.getLatestSuccessfulFlowBuild.mockReturnValue({
    id: "child-build",
    flowName: "quote-child",
    flowPath: "C:/flows/quote-child/FLOW.md",
    workspaceId: "workspace",
    artifact: { command: process.execPath, env: { CHILD_SETTING: "kept" } },
    artifactAvailable: true,
    shape: "state-machine",
    sourceHash: "source-hash",
    entryPointInputSchema: { type: "object" },
  });
  mocks.startArtifactRun.mockResolvedValue({ id: "child-run" });
});

describe("Flowdown ask_flow acceptance isolation", () => {
  it("uses an exact case-local fixture and never starts the child artifact", async () => {
    vi.useFakeTimers();
    try {
      setParentAcceptanceRun([{
        for: "ask_flow:flowName=quote-child:step=request-quote",
        payload: { ok: true },
      }]);

      await expect(askFlow(api, {
        runId: "parent-run",
        flowName: "quote-child",
        input: { requestId: "R-1" },
        schema: resultSchema,
        callerStep: "request-quote",
        idempotencyKey: "fixture-correlation",
      })).resolves.toEqual({ correlationId: "fixture-correlation" });
      await Promise.resolve();

      expect(mocks.startArtifactRun).not.toHaveBeenCalled();
      expect(mocks.markCompleted).not.toHaveBeenCalled();

      mocks.state.waitReady = true;
      mocks.state.parentStatus = "suspended";
      await vi.advanceTimersByTimeAsync(30);

      expect(mocks.markCompleted).toHaveBeenCalledWith("fixture-correlation", { ok: true });
      expect(mocks.publishEvent).toHaveBeenCalledWith(expect.objectContaining({
        type: "ask.completed",
        correlationId: "fixture-correlation",
        payload: expect.objectContaining({ ok: true }),
      }));
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses a valid fixture even when no accepted child build exists", async () => {
    vi.useFakeTimers();
    try {
      setParentAcceptanceRun([{
        for: "ask_flow:flowName=quote-child:step=request-quote",
        payload: { ok: true },
      }]);
      mocks.getLatestSuccessfulFlowBuild.mockReturnValue(null);

      await expect(askFlow(api, {
        runId: "parent-run",
        flowName: "quote-child",
        input: { requestId: "R-no-build" },
        schema: resultSchema,
        callerStep: "request-quote",
        idempotencyKey: "fixture-correlation",
      })).resolves.toEqual({ correlationId: "fixture-correlation" });

      expect(mocks.getLatestSuccessfulFlowBuild).not.toHaveBeenCalled();
      expect(mocks.startArtifactRun).not.toHaveBeenCalled();
      mocks.state.waitReady = true;
      mocks.state.parentStatus = "suspended";
      await vi.advanceTimersByTimeAsync(30);
      expect(mocks.markCompleted).toHaveBeenCalledWith("fixture-correlation", { ok: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails before child/provider dispatch when a modern case has no sub-flow fixture", async () => {
    setParentAcceptanceRun([], true);

    await expect(askFlow(api, {
      runId: "parent-run",
      flowName: "quote-child",
      input: {},
      schema: resultSchema,
      callerStep: "request-quote",
    })).rejects.toThrow(/no exact case-local fixture/i);

    expect(mocks.startArtifactRun).not.toHaveBeenCalled();
    expect(mocks.createAsk).not.toHaveBeenCalled();
  });

  it("rejects a sub-flow fixture that fails the full result schema", async () => {
    setParentAcceptanceRun([{
      for: "ask_flow:flowName=quote-child:step=request-quote",
      payload: { ok: true, detail: { kind: "wrong" } },
    }]);
    mocks.validateJsonSchema.mockReturnValueOnce({
      valid: false,
      errors: ["$.detail.kind must be one of \"quote\""],
    });

    await expect(askFlow(api, {
      runId: "parent-run",
      flowName: "quote-child",
      input: {},
      schema: {
        type: "object",
        required: ["detail"],
        properties: {
          detail: {
            type: "object",
            required: ["kind"],
            properties: { kind: { enum: ["quote"] } },
          },
        },
      },
      callerStep: "request-quote",
    })).rejects.toThrow(/detail\.kind must be one of/i);

    expect(mocks.startArtifactRun).not.toHaveBeenCalled();
    expect(mocks.createAsk).not.toHaveBeenCalled();
  });

  it("propagates acceptance identity and side-effect guards for a legacy child run", async () => {
    setParentAcceptanceRun([], false);

    await askFlow(api, {
      runId: "parent-run",
      flowName: "quote-child",
      input: {},
      schema: resultSchema,
      callerStep: "request-quote",
      idempotencyKey: "legacy-correlation",
    });
    await Promise.resolve();

    expect(mocks.startArtifactRun).toHaveBeenCalledWith(expect.objectContaining({
      parentRunId: "parent-run",
      triggeredBy: { kind: "validation", ref: "flow.build.acceptance_smoke" },
      artifact: expect.objectContaining({
        env: expect.objectContaining({
          CHILD_SETTING: "kept",
          FLOWDOWN_ACCEPTANCE_SMOKE: "1",
          FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS: "1",
        }),
      }),
    }));
  });
});
