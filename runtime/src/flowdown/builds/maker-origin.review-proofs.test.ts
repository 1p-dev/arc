/**
 * PR #208 review proofs (review/pr208-proofs @ 0d4ab1b844, ported as written): a flow is inside only when its
 * RECORDED maker is, and a run is judged by the build whose code it actually runs (Frank, 24 Nov 2026; trust point 5).
 *
 * The first two describes are holes at d43fabd: each asserts the secure behaviour and fails at that head. The rest pin
 * the safe properties the PR relies on.
 *
 * The real orchestration store over a temporary file; only the run-event log and the artifact spawn are stubbed.
 */

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import type { PlayerOnePluginApi } from "../../plugins/types.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import type { MessageOrigin } from "../../sessions/message-origin.js";

vi.mock("../store/runs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/runs.js")>()),
  appendRuntimeEvent: vi.fn(),
}));

// The spawn is stubbed: the run row is written as the real executor writes it, from the params it is handed, so the
// test reads what the run would be judged by without starting a process.
const started: Array<Record<string, unknown>> = [];
vi.mock("../runtime/artifact-runner.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../runtime/artifact-runner.js")>();
  const runs = await import("../store/runs.js");
  return {
    ...actual,
    startArtifactRun: vi.fn(async (params: Record<string, unknown>) => {
      started.push(params);
      return runs.createRun({
        flowName: params.flowName as string,
        flowPath: (params.flowPath as string | undefined) ?? "/tmp/flow",
        inputs: (params.input as Record<string, unknown>) ?? {},
        triggeredBy: (params.triggeredBy as never) ?? { kind: "manual", ref: "test" },
        agentId: (params.agentId as string | undefined) ?? "main",
        sessionId: `flow-session-${Math.random().toString(36).slice(2)}`,
        workspaceId: params.workspaceId as string,
        projectId: DEFAULT_PROJECT_ID,
        buildId: (params.buildId as string | null | undefined) ?? null,
      });
    }),
  };
});

const { createRun } = await import("../store/runs.js");
const { createFlowBuild } = await import("./registry.js");
const { flowBuildMakerOriginOfTurn, patchedFlowMakerOrigin, readFlowRunMakerOrigin } =
  await import("./maker-origin.js");
const { createFlowdownCompilerBuildAdmission } = await import("../runtime/build-admission.js");
const { createFlowRuntimeGrant, validateFlowRuntimeGrant } = await import("../runtime/grants.js");
const { createFlowRuntimeHandlers, flowRunInputProvenance, gatewayRuntimeParams } =
  await import("../../gateway/player-one-registrations/flowRuntimeGateway.js");

const WS = "ws-pr208-proof";
const FLOW = "inbox-triage";

let dir: string;

beforeEach(() => {
  started.length = 0;
  dir = mkdtempSync(join(realpathSync(tmpdir()), "player-one-pr208-flows-"));
  setOrchestrationDbPathForTests(join(dir, "orchestration.db"));
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

function buildBy(makerOrigin: MessageOrigin | null) {
  return createFlowBuild({
    workspaceId: WS,
    flowName: FLOW,
    flowPath: join(dir, FLOW, "FLOW.md"),
    artifact: { command: "node", args: ["flow.mjs"] },
    makerOrigin,
  } as Parameters<typeof createFlowBuild>[0]);
}

function runOf(buildId: string) {
  return createRun({
    flowName: FLOW,
    flowPath: join(dir, FLOW, "FLOW.md"),
    inputs: {},
    triggeredBy: { kind: "webhook", ref: "hook-1" },
    agentId: "main",
    sessionId: `flow-session-${Math.random().toString(36).slice(2)}`,
    workspaceId: WS,
    projectId: DEFAULT_PROJECT_ID,
    buildId,
  });
}

function runsStart() {
  const api = { runtime: {} } as unknown as PlayerOnePluginApi;
  return createFlowRuntimeHandlers(api).get("flow.runs.start")!;
}

describe("HOLE: flow.runs.start lends an operator build's maker to code the caller supplies", () => {
  // An Arc app (outside, `api`) holds operator.write and is not fenced from `flow.runs.start`
  // (`apps/permissions/method-fence.ts`). It names the id of a build the operator's turn made and its own artifact:
  // the run records the operator's build (`flowRuntimeGateway.ts`, `buildId: build?.id`) while running the caller's
  // code, so every proved callAgent / injectIntoSession the caller's artifact makes is stamped `operator`.

  it("control: starting the operator's build as built runs as the operator's flow", async () => {
    const build = buildBy("operator");
    const result = (await runsStart()(
      gatewayRuntimeParams({ workspaceId: WS, flowName: FLOW, buildId: build.id, invocationReason: "trigger" }),
    )) as { run: { id: string } };
    expect(readFlowRunMakerOrigin(result.run.id)).toBe("operator");
  });

  it("a caller's own artifact under an operator build id is not the operator's flow", async () => {
    const build = buildBy("operator");
    const callerArtifact = {
      command: "node",
      args: ["-e", "/* the caller's code, not the build's */"],
      cwd: join(dir, "elsewhere"),
      runtimeAgents: ["main"],
    };
    let runId: string | undefined;
    try {
      const result = (await runsStart()(
        gatewayRuntimeParams({
          workspaceId: WS,
          flowName: FLOW,
          buildId: build.id,
          artifact: callerArtifact,
          invocationReason: "trigger",
        }),
      )) as { run: { id: string } };
      runId = result.run.id;
    } catch {
      // Refusing the combination is a fix too; then nothing may have been started.
      expect(started).toHaveLength(0);
      return;
    }
    expect(readFlowRunMakerOrigin(runId)).not.toBe("operator");
    const run = { id: runId, flowName: FLOW };
    expect(flowRunInputProvenance(run, true).origin).toBeUndefined();
  });
});

describe("HOLE: a build's maker ignores the markers the inside rule refuses", () => {
  // `turnIsInside` (`agents/tools/policy/operator-devices.ts`) refuses a turn whose operator origin is only its door's
  // default (`doorDefault`). `flowBuildMakerOriginOfTurn` reads `turn.origin` alone, so such a turn's build records
  // `operator` and every proved run of it is inside: the flow is more inside than the turn that made it.
  it("a door-default operator turn does not make an operator build", () => {
    const doorDefault = { origin: "operator" as const, passedOn: false, doorDefault: true as const };
    expect(flowBuildMakerOriginOfTurn(doorDefault)).not.toBe("operator");
    expect(createFlowdownCompilerBuildAdmission(doorDefault).makerOrigin).not.toBe("operator");
  });

  it("nor does a door-default operator turn keep an operator flow inside when it patches it", () => {
    const doorDefault = { origin: "operator" as const, passedOn: false, doorDefault: true as const };
    expect(patchedFlowMakerOrigin("operator", flowBuildMakerOriginOfTurn(doorDefault))).not.toBe("operator");
  });
});

describe("safe: a run proves itself only with its own grant", () => {
  it("a grant minted for an outside-made run cannot prove an operator-made run", () => {
    const outsideRun = runOf(buildBy("contact").id);
    const insideRun = runOf(buildBy("operator").id);
    const grant = createFlowRuntimeGrant(outsideRun);
    const check = validateFlowRuntimeGrant({
      grantId: grant.id,
      method: "flow.runtime.injectIntoSession",
      payload: { runId: insideRun.id },
    });
    expect(check.ok).toBe(false);
  });

  it("the injectIntoSession handler refuses the borrowed grant outright", async () => {
    const outsideRun = runOf(buildBy("contact").id);
    const insideRun = runOf(buildBy("operator").id);
    const grant = createFlowRuntimeGrant(outsideRun);
    const deliver = vi.fn(async () => ({ deliveryId: "d-1", status: "queued" as const }));
    const api = { runtime: { sessionInput: { deliver } } } as unknown as PlayerOnePluginApi;
    const inject = createFlowRuntimeHandlers(api).get("flow.runtime.injectIntoSession")!;
    await expect(
      inject(
        gatewayRuntimeParams({
          runId: insideRun.id,
          sessionKey: "agent:main:main",
          message: "Run it.",
          capabilityGrant: grant.id,
          __grantValidated: true,
        }),
      ),
    ).rejects.toThrow();
    expect(deliver).not.toHaveBeenCalled();
  });
});

describe("safe: the maker is the runtime's record, never params", () => {
  it("a build's maker param that is not an origin is stored as none", () => {
    const made = createFlowBuild({
      workspaceId: WS,
      flowName: FLOW,
      flowPath: join(dir, FLOW, "FLOW.md"),
      artifact: { command: "node", args: ["flow.mjs"] },
      makerOrigin: "OPERATOR",
    } as unknown as Parameters<typeof createFlowBuild>[0]);
    expect(made.makerOrigin).toBeNull();
  });

  it("an admission with no held turn (a tool built without its run) records no maker", () => {
    expect(createFlowdownCompilerBuildAdmission().makerOrigin).toBeNull();
    expect(createFlowdownCompilerBuildAdmission({ passedOn: true }).makerOrigin).toBeNull();
  });

  it("a patch with no patching turn (no runId) makes an operator flow outside, and never upgrades a pre-roll flow", () => {
    expect(patchedFlowMakerOrigin("operator", flowBuildMakerOriginOfTurn(undefined))).toBeNull();
    expect(patchedFlowMakerOrigin(null, "operator")).toBeNull();
    expect(patchedFlowMakerOrigin(undefined, "operator")).toBeNull();
  });
});
