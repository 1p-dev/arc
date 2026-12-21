import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createAsk: vi.fn(),
  getLatestSuccessfulFlowBuild: vi.fn(),
  getRun: vi.fn(),
  isOperatorBuildlessFlowRun: vi.fn(),
  markCompleted: vi.fn(),
  markFailed: vi.fn(),
  publishEvent: vi.fn(),
  readFlowRunMakerOrigin: vi.fn(),
  readFlowRunStarterOrigin: vi.fn(),
  startArtifactRun: vi.fn(),
  validateJsonSchema: vi.fn(),
  state: {
    parentStatus: "running",
    waitReady: false,
    // The ask row fixture delivery re-reads on every poll.
    askStatus: "open",
    askHardDeadlineMs: 0,
  },
}));

vi.mock("../../runtime/src/flowdown/runtime/artifact-runner.js", () => ({
  startArtifactRun: mocks.startArtifactRun,
}));

vi.mock("../../runtime/src/flowdown/builds/registry.js", () => ({
  getLatestSuccessfulFlowBuild: mocks.getLatestSuccessfulFlowBuild,
}));

vi.mock("../../runtime/src/flowdown/builds/maker-origin.js", () => ({
  isOperatorBuildlessFlowRun: mocks.isOperatorBuildlessFlowRun,
  readFlowRunMakerOrigin: mocks.readFlowRunMakerOrigin,
  readFlowRunStarterOrigin: mocks.readFlowRunStarterOrigin,
}));

vi.mock("../../runtime/src/gateway/player-one-registrations/flowRuntimeGateway.js", () => ({
  callAgent: vi.fn(),
  validateJsonSchema: mocks.validateJsonSchema,
}));

vi.mock("../../runtime/src/flowdown/runtime/pending-asks.js", async (importOriginal) => ({
  createAsk: mocks.createAsk,
  getAskByCorrelationId: (correlationId: string) => ({
    correlationId,
    status: mocks.state.askStatus,
    hardDeadline: new Date(mocks.state.askHardDeadlineMs).toISOString(),
  }),
  isTerminalAskStatus: (await importOriginal<typeof import("../../runtime/src/flowdown/runtime/pending-asks.js")>())
    .isTerminalAskStatus,
  listAsks: vi.fn(() => []),
  markCompleted: mocks.markCompleted,
  markFailed: mocks.markFailed,
  markTimedOut: vi.fn(),
}));

vi.mock("../../runtime/src/flowdown/runtime/event-bus.js", () => ({
  publishEvent: mocks.publishEvent,
}));

vi.mock("../../runtime/src/gateway/player-one-registrations/runtime/registerRuntimeMethod.js", () => ({
  registerRuntimeMethod: vi.fn(),
}));

vi.mock("../../runtime/src/gateway/player-one-registrations/runtime/skills-injection.js", () => ({
  parseSkillNames: vi.fn(() => []),
}));

vi.mock("../../runtime/src/flowdown/store/runs.js", () => ({
  getRun: mocks.getRun,
}));

vi.mock("../../runtime/src/flowdown/runtime/run-waits.js", () => ({
  listOpenWaits: vi.fn(() =>
    mocks.state.waitReady
      ? [
          {
            waitId: "fixture-wait",
            runId: "parent-run",
            matcher: { kind: "correlation", id: "fixture-correlation" },
            status: "open",
          },
        ]
      : [],
  ),
}));

import { buildAcceptanceAgentFixtureEnvironment } from "../../runtime/src/flowdown/builds/acceptance.js";
import { askFlow } from "../../runtime/src/gateway/player-one-registrations/runtime/asks.js";

const api = {} as never;
const resultSchema = {
  type: "object",
  required: ["ok"],
  properties: { ok: { type: "boolean" } },
};

function setParentAcceptanceRun(tape: unknown[], required = true): void {
  mocks.getRun.mockImplementation((runId: string) =>
    runId === "parent-run"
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
        },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.state.parentStatus = "running";
  mocks.state.waitReady = false;
  mocks.state.askStatus = "open";
  mocks.state.askHardDeadlineMs = Date.now() + 120_000;
  mocks.validateJsonSchema.mockReturnValue({ valid: true, errors: [] });
  mocks.readFlowRunMakerOrigin.mockReturnValue("operator");
  mocks.readFlowRunStarterOrigin.mockReturnValue(undefined);
  mocks.isOperatorBuildlessFlowRun.mockReturnValue(false);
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
      setParentAcceptanceRun([
        {
          for: "ask_flow:flowName=quote-child:step=request-quote",
          payload: { ok: true },
        },
      ]);

      await expect(
        askFlow(api, {
          runId: "parent-run",
          flowName: "quote-child",
          input: { requestId: "R-1" },
          schema: resultSchema,
          callerStep: "request-quote",
          idempotencyKey: "fixture-correlation",
        }),
      ).resolves.toEqual({ correlationId: "fixture-correlation" });
      await Promise.resolve();

      expect(mocks.startArtifactRun).not.toHaveBeenCalled();
      expect(mocks.markCompleted).not.toHaveBeenCalled();

      mocks.state.waitReady = true;
      mocks.state.parentStatus = "suspended";
      await vi.advanceTimersByTimeAsync(30);

      expect(mocks.markCompleted).toHaveBeenCalledWith("fixture-correlation", { ok: true });
      expect(mocks.publishEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "ask.completed",
          correlationId: "fixture-correlation",
          payload: expect.objectContaining({ ok: true }),
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses a valid fixture even when no accepted child build exists", async () => {
    vi.useFakeTimers();
    try {
      setParentAcceptanceRun([
        {
          for: "ask_flow:flowName=quote-child:step=request-quote",
          payload: { ok: true },
        },
      ]);
      mocks.getLatestSuccessfulFlowBuild.mockReturnValue(null);

      await expect(
        askFlow(api, {
          runId: "parent-run",
          flowName: "quote-child",
          input: { requestId: "R-no-build" },
          schema: resultSchema,
          callerStep: "request-quote",
          idempotencyKey: "fixture-correlation",
        }),
      ).resolves.toEqual({ correlationId: "fixture-correlation" });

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

    await expect(
      askFlow(api, {
        runId: "parent-run",
        flowName: "quote-child",
        input: {},
        schema: resultSchema,
        callerStep: "request-quote",
      }),
    ).rejects.toThrow(/no exact case-local fixture/i);

    expect(mocks.startArtifactRun).not.toHaveBeenCalled();
    expect(mocks.createAsk).not.toHaveBeenCalled();
  });

  it("rejects a sub-flow fixture that fails the full result schema", async () => {
    setParentAcceptanceRun([
      {
        for: "ask_flow:flowName=quote-child:step=request-quote",
        payload: { ok: true, detail: { kind: "wrong" } },
      },
    ]);
    mocks.validateJsonSchema.mockReturnValueOnce({
      valid: false,
      errors: ['$.detail.kind must be one of "quote"'],
    });

    await expect(
      askFlow(api, {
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
      }),
    ).rejects.toThrow(/detail\.kind must be one of/i);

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

    expect(mocks.startArtifactRun).toHaveBeenCalledWith(
      expect.objectContaining({
        parentRunId: "parent-run",
        triggeredBy: { kind: "validation", ref: "flow.build.acceptance_smoke" },
        artifact: expect.objectContaining({
          env: expect.objectContaining({
            CHILD_SETTING: "kept",
            FLOWDOWN_ACCEPTANCE_SMOKE: "1",
            FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS: "1",
          }),
        }),
      }),
    );
  });

  it("carries a restricted parent's origin onto the child run via starterOrigin and leaves owner parents uncapped", async () => {
    mocks.getRun.mockImplementation((runId: string) =>
      runId === "parent-run"
        ? { id: "parent-run", status: "running", workspaceId: "workspace" }
        : { id: runId, status: "completed", output: { ok: true } },
    );

    // 1. Outside-made parent ("contact") -> child receives starterOrigin: "contact"
    mocks.readFlowRunMakerOrigin.mockReturnValue("contact");
    mocks.readFlowRunStarterOrigin.mockReturnValue(undefined);
    await askFlow(api, {
      runId: "parent-run",
      flowName: "quote-child",
      input: {},
      schema: resultSchema,
      idempotencyKey: "cor-contact",
    });
    await Promise.resolve();
    expect(mocks.startArtifactRun).toHaveBeenLastCalledWith(
      expect.objectContaining({ parentRunId: "parent-run", starterOrigin: "contact" }),
    );

    // 2. api-started parent -> child receives starterOrigin: "api"
    mocks.readFlowRunMakerOrigin.mockReturnValue("api");
    mocks.readFlowRunStarterOrigin.mockReturnValue("api");
    await askFlow(api, {
      runId: "parent-run",
      flowName: "quote-child",
      input: {},
      schema: resultSchema,
      idempotencyKey: "cor-api",
    });
    await Promise.resolve();
    expect(mocks.startArtifactRun).toHaveBeenLastCalledWith(
      expect.objectContaining({ parentRunId: "parent-run", starterOrigin: "api" }),
    );

    // 3. Unknown-maker parent -> child fails closed with starterOrigin: "api"
    mocks.readFlowRunMakerOrigin.mockReturnValue(undefined);
    mocks.readFlowRunStarterOrigin.mockReturnValue(undefined);
    await askFlow(api, {
      runId: "parent-run",
      flowName: "quote-child",
      input: {},
      schema: resultSchema,
      idempotencyKey: "cor-unknown",
    });
    await Promise.resolve();
    expect(mocks.startArtifactRun).toHaveBeenLastCalledWith(
      expect.objectContaining({ parentRunId: "parent-run", starterOrigin: "api" }),
    );

    // 4. Operator-made parent -> child receives starterOrigin: null
    mocks.readFlowRunMakerOrigin.mockReturnValue("operator");
    mocks.readFlowRunStarterOrigin.mockReturnValue(undefined);
    await askFlow(api, {
      runId: "parent-run",
      flowName: "quote-child",
      input: {},
      schema: resultSchema,
      idempotencyKey: "cor-owner",
    });
    await Promise.resolve();
    expect(mocks.startArtifactRun).toHaveBeenLastCalledWith(
      expect.objectContaining({ parentRunId: "parent-run", starterOrigin: null }),
    );
  });

  it("an owner's buildless parent run (no build maker, stamped the operator's) leaves its child uncapped", async () => {
    mocks.getRun.mockImplementation((runId: string) =>
      runId === "parent-run"
        ? { id: "parent-run", status: "running", workspaceId: "workspace" }
        : { id: runId, status: "completed", output: { ok: true } },
    );
    mocks.readFlowRunMakerOrigin.mockReturnValue(undefined);
    mocks.readFlowRunStarterOrigin.mockReturnValue("operator");
    mocks.isOperatorBuildlessFlowRun.mockImplementation((runId: string) => runId === "parent-run");
    await askFlow(api, {
      runId: "parent-run",
      flowName: "quote-child",
      input: {},
      schema: resultSchema,
      idempotencyKey: "cor-buildless-owner",
    });
    await Promise.resolve();
    expect(mocks.startArtifactRun).toHaveBeenLastCalledWith(
      expect.objectContaining({ parentRunId: "parent-run", starterOrigin: null }),
    );
  });

  for (const starter of ["api", "contact"] as const) {
    it(`a buildless parent run a non-operator started (${starter}) still caps its child at that origin`, async () => {
      mocks.getRun.mockImplementation((runId: string) =>
        runId === "parent-run"
          ? { id: "parent-run", status: "running", workspaceId: "workspace" }
          : { id: runId, status: "completed", output: { ok: true } },
      );
      mocks.readFlowRunMakerOrigin.mockReturnValue(undefined);
      mocks.readFlowRunStarterOrigin.mockReturnValue(starter);
      mocks.isOperatorBuildlessFlowRun.mockReturnValue(false);
      await askFlow(api, {
        runId: "parent-run",
        flowName: "quote-child",
        input: {},
        schema: resultSchema,
        idempotencyKey: `cor-buildless-${starter}`,
      });
      await Promise.resolve();
      expect(mocks.startArtifactRun).toHaveBeenLastCalledWith(
        expect.objectContaining({ parentRunId: "parent-run", starterOrigin: starter }),
      );
    });
  }
});

// Fixture delivery waits for the parent to suspend on the ask. The parent has
// to receive the askFlow reply and register its wait first, and that took 9 s
// on a customer instance, past the fixed 5 s delivery used to allow (#891).
describe("ask_flow acceptance fixture delivery lasts as long as the ask", () => {
  const fixtureTape = [{ for: "ask_flow:flowName=quote-child:step=request-quote", payload: { ok: true } }];

  async function askForFixture(): Promise<void> {
    await askFlow(api, {
      runId: "parent-run",
      flowName: "quote-child",
      input: {},
      schema: resultSchema,
      callerStep: "request-quote",
      hardTimeoutMs: 120_000,
      idempotencyKey: "fixture-correlation",
    });
  }

  function parentSuspendsOnTheAsk(): void {
    mocks.state.waitReady = true;
    mocks.state.parentStatus = "suspended";
  }

  it("delivers to a parent that takes longer than the old 5 s, and than a 10 s sweep, to suspend", async () => {
    vi.useFakeTimers();
    try {
      setParentAcceptanceRun(fixtureTape);
      mocks.state.askHardDeadlineMs = Date.now() + 120_000;
      await askForFixture();

      await vi.advanceTimersByTimeAsync(12_000);
      expect(mocks.markFailed).not.toHaveBeenCalled();
      expect(mocks.markCompleted).not.toHaveBeenCalled();
      expect(mocks.publishEvent).not.toHaveBeenCalled();

      parentSuspendsOnTheAsk();
      await vi.advanceTimersByTimeAsync(300);
      expect(mocks.markCompleted).toHaveBeenCalledTimes(1);
      expect(mocks.markCompleted).toHaveBeenCalledWith("fixture-correlation", { ok: true });
      expect(mocks.publishEvent).toHaveBeenCalledTimes(1);
      expect(mocks.publishEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "ask.completed",
          correlationId: "fixture-correlation",
        }),
      );
      expect(mocks.markFailed).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops without an event once the ask's hard deadline has passed, leaving that timeout to the sweep", async () => {
    vi.useFakeTimers();
    try {
      setParentAcceptanceRun(fixtureTape);
      mocks.state.askHardDeadlineMs = Date.now() + 2_000;
      await askForFixture();

      await vi.advanceTimersByTimeAsync(3_000);
      parentSuspendsOnTheAsk();
      await vi.advanceTimersByTimeAsync(1_000);

      expect(mocks.markCompleted).not.toHaveBeenCalled();
      expect(mocks.markFailed).not.toHaveBeenCalled();
      expect(mocks.publishEvent).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops without an event when the ask was settled some other way", async () => {
    vi.useFakeTimers();
    try {
      setParentAcceptanceRun(fixtureTape);
      await askForFixture();
      await vi.advanceTimersByTimeAsync(100);

      mocks.state.askStatus = "cancelled";
      parentSuspendsOnTheAsk();
      await vi.advanceTimersByTimeAsync(1_000);

      expect(mocks.markCompleted).not.toHaveBeenCalled();
      expect(mocks.markFailed).not.toHaveBeenCalled();
      expect(mocks.publishEvent).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails the ask when the parent run ends before it suspends on the ask", async () => {
    vi.useFakeTimers();
    try {
      setParentAcceptanceRun(fixtureTape);
      await askForFixture();
      mocks.state.parentStatus = "failed";
      await vi.advanceTimersByTimeAsync(1_000);

      expect(mocks.markCompleted).not.toHaveBeenCalled();
      expect(mocks.markFailed).toHaveBeenCalledWith("fixture-correlation", "acceptance_fixture_delivery_failed", {
        error: expect.stringMatching(/ended before awaiting sub-flow fixture/),
      });
      expect(mocks.publishEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "ask.failed",
          correlationId: "fixture-correlation",
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });
});
