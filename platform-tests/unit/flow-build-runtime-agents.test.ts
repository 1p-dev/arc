import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
/**
 * #919: which named agents a compiled flow may call is decided by the build,
 * from the sealed FLOW.md, and never by the compiler.
 *
 * Every `agent:<id>` the sealed source declares under `## Requires` lands on
 * the accepted artifact as `runtimeAgents`, which the runner adds to each run's
 * grant. Whatever the compiler put there is dropped, and a declared agent that
 * does not exist refuses the build before acceptance spends a run on it.
 *
 * Subject: `runFlowBuild` (`runtime/src/flowdown/runtime/build-run.ts`), the
 * mutation boundary behind the `flow_build` tool. The artifact runner and the
 * run store are doubles, as in `flow-acceptance-project-context.test.ts`;
 * staging, sealing, promotion and the build registry are real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  startArtifactRun: vi.fn(),
  getRun: vi.fn(),
  listEvents: vi.fn(),
  getAgentProfile: vi.fn(),
}));

vi.mock("../../runtime/src/flowdown/runtime/artifact-runner.js", () => ({
  FLOWDOWN_ACCEPTANCE_ATTEMPT_ENV: "FLOWDOWN_ACCEPTANCE_ATTEMPT_ID",
  FLOWDOWN_VAULT_BINDINGS_ENV: "FLOWDOWN_VAULT_BINDINGS_JSON",
  cleanupFlowdownAcceptanceAppData: vi.fn(),
  startArtifactRun: mocks.startArtifactRun,
  stopArtifactRun: vi.fn(),
  vendorRuntimeIntoFlow: vi.fn(() => ({ runtimeVersion: "test-runtime" })),
  instantiateAgentFlowArtifact: vi.fn(),
  parseFlowVaultBindingDefinitions: () => [],
}));

vi.mock("../../runtime/src/flowdown/store/runs.js", () => ({
  appendRuntimeEvent: vi.fn(),
  clearRuns: vi.fn(),
  countRuns: vi.fn(),
  getRun: mocks.getRun,
  listEvents: mocks.listEvents,
  listRuns: vi.fn(),
  newId: vi.fn(() => `test-id-${Math.random().toString(16).slice(2)}`),
  saveRunResult: vi.fn(),
}));

vi.mock("../../runtime/src/agents/registry/profiles.js", async (io) => ({
  ...(await io<typeof import("../../runtime/src/agents/registry/profiles.js")>()),
  getAgentProfile: mocks.getAgentProfile,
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
vi.mock("../../runtime/src/flowdown/runtime/run-waits.js", () => ({ listOpenWaits: vi.fn(() => []) }));
vi.mock("../../runtime/src/flowdown/runtime/pending-asks.js", () => ({ listAsks: vi.fn(() => []) }));

import { DEFAULT_PROJECT_ID } from "player-one/plugin-sdk/projects";
import {
  removeFlowBuildArtifactDirectory,
  setFlowBuildArtifactRootForTests,
} from "../../runtime/src/flowdown/builds/artifacts.js";
import { computeFlowSourceHash, getFlowBuild } from "../../runtime/src/flowdown/builds/registry.js";
import { resolveSealedRuntimeAgents } from "../../runtime/src/flowdown/runtime/build-run.js";
import {
  createFlowdownCompilerBuildAdmission,
  runFlowBuild,
  runFlowPatchConfig,
} from "../../runtime/src/gateway/player-one-registrations/flowRuntimeGateway.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";

const REGISTERED = new Set(["zz-919-reviewer", "main", "passthrough"]);

let root: string;
let artifactRoot: string;
let flowDir: string;
let flowPath: string;

function writeFlow(requires: string[]): void {
  nodeFs.writeFileSync(
    flowPath,
    [
      "# Flow: zz-named-agent",
      "",
      "> Have a named agent review a note.",
      "",
      ...(requires.length > 0 ? ["## Requires", "", ...requires, ""] : []),
      "## Steps",
      "",
      "### Review the note",
      "Ask the reviewer to review the note.",
      "",
    ].join("\n"),
  );
}

function build(overrides: Record<string, unknown> = {}) {
  return runFlowBuild(
    {
      workspaceId: "workspace",
      flowName: "zz-named-agent",
      flowPath,
      executionProjectId: DEFAULT_PROJECT_ID,
      // A hand-written backbone shape: it skips the codegen validators, which
      // are not what this suite is about, and still runs real acceptance.
      shape: "llm-stepped",
      artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: flowDir },
      smokeRuns: [{ name: "review", input: { note: "hello" }, tape: [] }],
      ...overrides,
    },
    createFlowdownCompilerBuildAdmission(),
  );
}

beforeEach(() => {
  root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-build-runtime-agents-"));
  artifactRoot = nodePath.join(root, "builds");
  flowDir = nodePath.join(root, "flows", "zz-named-agent");
  flowPath = nodePath.join(flowDir, "FLOW.md");
  nodeFs.mkdirSync(flowDir, { recursive: true });
  nodeFs.writeFileSync(nodePath.join(flowDir, "artifact.mjs"), "process.exit(0);\n");
  setFlowBuildArtifactRootForTests(artifactRoot);
  setPlayerOneDbPathForTests(nodePath.join(root, "1p.db"));
  setOrchestrationDbPathForTests(nodePath.join(root, "orchestration.db"));
  mocks.startArtifactRun.mockReset().mockResolvedValue({ id: "validation-run" });
  mocks.getRun.mockReset().mockReturnValue({ id: "validation-run", status: "completed", terminalReason: null });
  mocks.listEvents
    .mockReset()
    .mockReturnValue([{ kind: "result_saved", payload: { result: { ok: true, code: "reviewed" } } }]);
  mocks.getAgentProfile
    .mockReset()
    .mockImplementation((id: string) => (REGISTERED.has(id.toLowerCase()) ? { agentId: id.toLowerCase() } : undefined));
});

afterEach(() => {
  closeOrchestrationDb();
  closePlayerOneDb();
  setOrchestrationDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  setFlowBuildArtifactRootForTests(null);
  removeFlowBuildArtifactDirectory(artifactRoot);
  nodeFs.rmSync(root, { recursive: true, force: true });
});

function acceptanceArtifact(): Record<string, unknown> {
  return mocks.startArtifactRun.mock.calls[0]?.[0].artifact as Record<string, unknown>;
}

describe("runFlowBuild: runtimeAgents come from the sealed FLOW.md (#919)", () => {
  it("writes the declared agents onto the accepted build and its acceptance run, ignoring the compiler's list", async () => {
    writeFlow(["- `agent:zz-919-reviewer` - Does the review."]);

    const accepted = await build({
      artifact: {
        command: process.execPath,
        args: ["artifact.mjs"],
        cwd: flowDir,
        runtimeAgents: ["main", "zz-something-the-compiler-wanted"],
      },
    });

    expect(acceptanceArtifact().runtimeAgents).toEqual(["zz-919-reviewer"]);
    expect(accepted.build.artifact.runtimeAgents).toEqual(["zz-919-reviewer"]);
    // What the runner reads back is the persisted row, not the return value.
    expect(getFlowBuild(accepted.build.id)?.artifact.runtimeAgents).toEqual(["zz-919-reviewer"]);
  });

  it("grants no named agent to a flow that declares none, whatever the compiler supplied", async () => {
    writeFlow(["- `skill:zz-note-style` - How notes are written."]);

    const accepted = await build({
      artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: flowDir, runtimeAgents: ["main"] },
    });

    expect(acceptanceArtifact().runtimeAgents).toEqual([]);
    expect(getFlowBuild(accepted.build.id)?.artifact.runtimeAgents).toEqual([]);
  });

  it("admits a declared agent under its written and its registered spelling", async () => {
    writeFlow(["- `agent:ZZ-919-Reviewer` - Does the review."]);

    const accepted = await build();

    expect([...(accepted.build.artifact.runtimeAgents ?? [])].sort()).toEqual(["ZZ-919-Reviewer", "zz-919-reviewer"]);
  });

  it("refuses a declared agent that does not exist before acceptance spends a run on it", async () => {
    writeFlow(["- `agent:zz-919-reviewer` - Does the review.", "- `agent:zz-919-ghost` - Writes the synthesis."]);

    await expect(build()).rejects.toThrow(/`agent:zz-919-ghost`.*no such agent exists/s);

    expect(mocks.startArtifactRun).not.toHaveBeenCalled();
    const rows = getOrchestrationDb().prepare("SELECT COUNT(*) AS n FROM flow_builds").get() as { n: number };
    expect(rows.n).toBe(0);
  });

  it("reads its agents only from the FLOW.md bytes the build hashed", () => {
    // A source swapped after hashing could otherwise grant an agent the sealed
    // source never named, and swap back before the end-of-build hash check.
    writeFlow(["- `agent:zz-919-reviewer` - Does the review."]);
    const sealed = computeFlowSourceHash(flowPath)!;
    expect(resolveSealedRuntimeAgents({ flowName: "zz-named-agent", flowPath, sourceHash: sealed })).toEqual([
      "zz-919-reviewer",
    ]);

    writeFlow(["- `agent:zz-919-reviewer` - Does the review.", "- `agent:main` - Swapped in."]);
    expect(() => resolveSealedRuntimeAgents({ flowName: "zz-named-agent", flowPath, sourceHash: sealed })).toThrow(
      /source changed during the build/,
    );
  });

  it("keeps no compiler-supplied runtimeAgents on a failed build either", async () => {
    writeFlow(["- `agent:zz-919-reviewer` - Does the review."]);

    const failed = await runFlowBuild(
      {
        workspaceId: "workspace",
        flowName: "zz-named-agent",
        flowPath,
        status: "failed",
        artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: flowDir, runtimeAgents: ["main"] },
      },
      createFlowdownCompilerBuildAdmission(),
    );

    expect(getFlowBuild(failed.build.id)?.artifact).not.toHaveProperty("runtimeAgents");
  });

  it("threads makerOrigin into acceptance smoke grants for both runFlowBuild and runFlowPatchConfig", async () => {
    writeFlow([]);

    await runFlowBuild(
      {
        workspaceId: "workspace",
        flowName: "zz-named-agent",
        flowPath,
        executionProjectId: DEFAULT_PROJECT_ID,
        shape: "llm-stepped",
        artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: flowDir },
        smokeRuns: [{ name: "owner", input: {}, tape: [] }],
      },
      createFlowdownCompilerBuildAdmission({ origin: "operator", passedOn: false }),
    );
    expect(mocks.startArtifactRun).toHaveBeenLastCalledWith(
      expect.objectContaining({
        starterOrigin: "operator",
        runtimeGrant: { enforceAskAgentGrant: false },
      }),
    );

    await runFlowBuild(
      {
        workspaceId: "workspace",
        flowName: "zz-named-agent",
        flowPath,
        executionProjectId: DEFAULT_PROJECT_ID,
        shape: "llm-stepped",
        artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: flowDir },
        smokeRuns: [{ name: "outside", input: {}, tape: [] }],
      },
      createFlowdownCompilerBuildAdmission({ origin: "contact", passedOn: true }),
    );
    expect(mocks.startArtifactRun).toHaveBeenLastCalledWith(
      expect.objectContaining({
        starterOrigin: null,
        runtimeGrant: { enforceAskAgentGrant: true },
      }),
    );

    // Seed an accepted operator state-machine build with bindings.json and verify runFlowPatchConfig
    // passes the patched maker origin into smoke.
    nodeFs.writeFileSync(nodePath.join(flowDir, "bindings.json"), JSON.stringify({ label: "v1" }, null, 2));
    const { commitAcceptedFlowBuild } = await import("../../runtime/src/flowdown/builds/commit.js");
    const { stageFlowBuildArtifact } = await import("../../runtime/src/flowdown/builds/artifacts.js");
    const staged = await stageFlowBuildArtifact(
      { command: process.execPath, args: ["artifact.mjs"], cwd: flowDir, runtimeAgents: [] },
      flowDir,
    );
    const copy = staged.createAcceptanceCopy();
    copy.discard();
    const promoted = staged.promote();
    commitAcceptedFlowBuild({
      build: {
        workspaceId: "workspace",
        flowName: "zz-named-agent",
        flowPath,
        executionProjectId: DEFAULT_PROJECT_ID,
        shape: "state-machine",
        expectedSourceHash: computeFlowSourceHash(flowPath) ?? undefined,
        artifact: promoted,
        compileReport: {
          smokeRuns: [{ name: "patch", input: {}, tape: [], expectedResult: { code: "reviewed" } }],
        },
        entryPointInputSchema: { type: "object" },
        status: "built",
        makerOrigin: "operator",
      },
      triggers: { workspaceId: "workspace", flowName: "zz-named-agent", flowPath },
    });
    staged.retain();

    await runFlowPatchConfig({
      workspaceId: "workspace",
      flowName: "zz-named-agent",
      set: { label: "v2" },
      patchingTurn: { origin: "operator", passedOn: false },
    });
    expect(mocks.startArtifactRun).toHaveBeenLastCalledWith(
      expect.objectContaining({
        starterOrigin: "operator",
        runtimeGrant: { enforceAskAgentGrant: false },
      }),
    );

    await runFlowPatchConfig({
      workspaceId: "workspace",
      flowName: "zz-named-agent",
      set: { label: "v3" },
      patchingTurn: { origin: "contact", passedOn: true },
    });
    expect(mocks.startArtifactRun).toHaveBeenLastCalledWith(
      expect.objectContaining({
        starterOrigin: null,
        runtimeGrant: { enforceAskAgentGrant: true },
      }),
    );
  });
});
