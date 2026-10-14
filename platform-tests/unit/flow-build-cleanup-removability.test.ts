import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { DEFAULT_PROJECT_ID } from "player-one/plugin-sdk/projects";
import {
  closeOrchestrationDb as closeDb,
  getOrchestrationDb as getDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";
import { cleanupFlowBuildArtifacts } from "../../runtime/src/flowdown/builds/artifact-cleanup.js";
import { createFlowBuild, getFlowBuild } from "../../runtime/src/flowdown/builds/registry.js";
import { clearRuns, createRun } from "../../runtime/src/flowdown/store/runs.js";

/**
 * A build has to be removable by a supported path.
 *
 * The full shakedown of tenant-1a2b3c4e (2026-09-04, finding F2) proved the trap end
 * to end: with the run history present `flow.builds.cleanup` skips the probe's
 * build `referenced_by_run`; after `flow.runs.clear` it skips
 * `retained_latest_build`; and `keepLatestPerFlow: 0` cannot help because the
 * floor is clamped to one. Seven throwaway probe builds had accumulated on the
 * tenant since 2026-08-23 with no way to remove any of them.
 *
 * The floor of one is right for a LIVE flow -- its latest build is the only
 * thing a run can start without a recompile -- and these pins keep it. What they
 * add is the two cases it was never meant to cover: a flow whose source is gone,
 * and a build the operator names.
 */

let tmpDir: string;
let buildsRoot: string;
let workspaceRoot: string;

const NOW = new Date("2026-09-04T20:30:00.000Z");

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-build-removability-"));
  buildsRoot = nodePath.join(tmpDir, "flowdown-builds");
  workspaceRoot = nodePath.join(tmpDir, "workspace");
  nodeFs.mkdirSync(buildsRoot, { recursive: true });
  nodeFs.mkdirSync(nodePath.join(workspaceRoot, "flows"), { recursive: true });
  setDbPathForTests(nodePath.join(tmpDir, "test.db"));
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

/** A flow source tree on disk: `<workspace>/flows/<name>/FLOW.md`. */
function writeFlowSource(flowName: string): string {
  const dir = nodePath.join(workspaceRoot, "flows", flowName);
  nodeFs.mkdirSync(dir, { recursive: true });
  const flowPath = nodePath.join(dir, "FLOW.md");
  nodeFs.writeFileSync(flowPath, `# Flow: ${flowName}\n`);
  return flowPath;
}

function makeArtifactDir(name: string): string {
  const dir = nodePath.join(buildsRoot, `flow_build_${name}`);
  nodeFs.mkdirSync(dir, { recursive: true });
  nodeFs.writeFileSync(nodePath.join(dir, "artifact.mjs"), "console.log('ok');\n");
  return dir;
}

function createBuild(options: {
  flowName: string;
  flowPath: string;
  acceptedAt?: string;
  status?: "built" | "failed";
  artifactDir?: string;
}) {
  const dir = options.artifactDir ?? makeArtifactDir(`${options.flowName}_${Math.random().toString(36).slice(2, 8)}`);
  return createFlowBuild({
    workspaceId: "ws_shakedown",
    flowName: options.flowName,
    flowPath: options.flowPath,
    sourceText: `# Flow: ${options.flowName}`,
    artifact: {
      command: process.execPath,
      args: ["artifact.mjs"],
      cwd: dir,
    },
    status: options.status ?? "built",
    acceptedAt: options.acceptedAt ?? NOW.toISOString(),
  });
}

function skipReason(
  result: ReturnType<typeof cleanupFlowBuildArtifacts>,
  buildId: string,
): { reason: string; message?: string } | undefined {
  const entry = result.skipped.find((row) => row.buildId === buildId);
  return entry ? { reason: entry.reason, message: entry.message } : undefined;
}

describe("the latest build of a flow that is gone can be swept", () => {
  it("removes it once its source tree is deleted, and says so", () => {
    const flowPath = writeFlowSource("throwaway");
    const build = createBuild({ flowName: "throwaway", flowPath });

    // Control: while the source is on disk the floor holds, so this fixture is
    // the same one the protected case uses and the difference is the deletion.
    const protectedSweep = cleanupFlowBuildArtifacts({
      buildsRoot,
      now: NOW,
      unreferencedOlderThanMs: 0,
    });
    expect(protectedSweep.cleaned).toHaveLength(0);
    expect(skipReason(protectedSweep, build.id)?.reason).toBe("retained_latest_build");

    nodeFs.rmSync(nodePath.dirname(flowPath), { recursive: true, force: true });

    const afterDelete = cleanupFlowBuildArtifacts({
      buildsRoot,
      now: NOW,
      unreferencedOlderThanMs: 0,
    });
    expect(afterDelete.cleaned.map((entry) => entry.buildId)).toEqual([build.id]);
    expect(nodeFs.existsSync(build.artifact.cwd!)).toBe(false);
    expect(getFlowBuild(build.id)?.artifactAvailable).toBe(false);
  });

  it("keeps the floor when the source cannot be read at all, rather than guessing it was deleted", () => {
    // An unmounted workspace answers exactly like a deleted flow through one
    // existsSync. It must not read as one: this is a live flow's only build.
    const unreadable = nodePath.join(tmpDir, "not-a-mount", "flows", "live", "FLOW.md");
    const build = createBuild({ flowName: "live", flowPath: unreadable });

    const result = cleanupFlowBuildArtifacts({ buildsRoot, now: NOW, unreferencedOlderThanMs: 0 });

    expect(result.cleaned).toHaveLength(0);
    expect(skipReason(result, build.id)?.reason).toBe("retained_latest_build");
    expect(nodeFs.existsSync(build.artifact.cwd!)).toBe(true);
  });

  it("keeps the floor for a live flow whose FLOW.md is present", () => {
    const flowPath = writeFlowSource("live-flow");
    const build = createBuild({ flowName: "live-flow", flowPath });

    const result = cleanupFlowBuildArtifacts({
      buildsRoot,
      now: NOW,
      keepLatestPerFlow: 0,
      unreferencedOlderThanMs: 0,
    });

    // keepLatestPerFlow: 0 is clamped to one on purpose, and the refusal says
    // which call does work.
    expect(result.cleaned).toHaveLength(0);
    const skipped = skipReason(result, build.id);
    expect(skipped?.reason).toBe("retained_latest_build");
    expect(skipped?.message).toContain("buildIds");
    expect(nodeFs.existsSync(build.artifact.cwd!)).toBe(true);
  });
});

describe("an operator can name one build", () => {
  it("removes a named unreferenced build even when it is a live flow's only build", () => {
    const flowPath = writeFlowSource("named");
    const build = createBuild({ flowName: "named", flowPath });

    const result = cleanupFlowBuildArtifacts({ buildsRoot, now: NOW, buildIds: [build.id] });

    expect(result.cleaned).toEqual([
      {
        buildId: build.id,
        workspaceId: "ws_shakedown",
        flowName: "named",
        artifactDir: build.artifact.cwd!,
        reason: "removed_by_request",
      },
    ]);
    expect(nodeFs.existsSync(build.artifact.cwd!)).toBe(false);
    expect(getFlowBuild(build.id)?.artifactAvailable).toBe(false);
  });

  it("touches nothing it was not given, including orphan compile directories", () => {
    const flowPath = writeFlowSource("two-builds");
    const older = createBuild({ flowName: "two-builds", flowPath, acceptedAt: "2026-01-01T00:00:00.000Z" });
    const newer = createBuild({ flowName: "two-builds", flowPath, acceptedAt: "2026-08-01T00:00:00.000Z" });
    const orphan = nodePath.join(buildsRoot, "flow_compile_orphan");
    nodeFs.mkdirSync(orphan, { recursive: true });
    nodeFs.writeFileSync(
      nodePath.join(orphan, "compile-state.json"),
      JSON.stringify({ status: "failed", updatedAt: "2026-01-01T00:00:00.000Z" }),
    );

    const result = cleanupFlowBuildArtifacts({ buildsRoot, now: NOW, buildIds: [newer.id] });

    expect(result.cleaned.map((entry) => entry.buildId)).toEqual([newer.id]);
    expect(result.orphanCompileDirsCleaned).toEqual([]);
    expect(nodeFs.existsSync(orphan)).toBe(true);
    expect(nodeFs.existsSync(older.artifact.cwd!)).toBe(true);
    expect(getFlowBuild(older.id)?.artifactAvailable).toBe(true);
    expect(result.skipped.map((entry) => entry.buildId)).not.toContain(older.id);
  });

  it("still refuses a build a run points at, and names the call that clears it", () => {
    const flowPath = writeFlowSource("referenced");
    const build = createBuild({ flowName: "referenced", flowPath });
    createRun({
      flowName: "referenced",
      flowPath,
      inputs: {},
      triggeredBy: { kind: "manual", ref: "test" },
      agentId: "main",
      sessionId: "referenced-build-run",
      workspaceId: "ws_shakedown",
      projectId: DEFAULT_PROJECT_ID,
      buildId: build.id,
      sourceHash: build.sourceHash,
      artifactSnapshot: build.artifact,
    });

    const result = cleanupFlowBuildArtifacts({ buildsRoot, now: NOW, buildIds: [build.id] });

    expect(result.cleaned).toHaveLength(0);
    const skipped = skipReason(result, build.id);
    expect(skipped?.reason).toBe("referenced_by_run");
    expect(skipped?.message).toContain("flow.runs.clear");
    expect(skipped?.message).toContain("ws_shakedown");
    expect(nodeFs.existsSync(build.artifact.cwd!)).toBe(true);
  });

  it("still refuses an artifact directory outside the build root", () => {
    const flowPath = writeFlowSource("outside");
    const outside = nodePath.join(tmpDir, "outside-build-root");
    nodeFs.mkdirSync(outside, { recursive: true });
    const build = createBuild({ flowName: "outside", flowPath, artifactDir: outside });

    const result = cleanupFlowBuildArtifacts({ buildsRoot, now: NOW, buildIds: [build.id] });

    expect(result.cleaned).toHaveLength(0);
    expect(skipReason(result, build.id)?.reason).toBe("artifact_directory_outside_builds_root");
    expect(nodeFs.existsSync(outside)).toBe(true);
  });

  it("answers for an id that matches nothing and for one already cleaned", () => {
    const flowPath = writeFlowSource("answered");
    const build = createBuild({ flowName: "answered", flowPath });
    cleanupFlowBuildArtifacts({ buildsRoot, now: NOW, buildIds: [build.id] });

    const result = cleanupFlowBuildArtifacts({
      buildsRoot,
      now: NOW,
      buildIds: [build.id, "flow_build_does_not_exist"],
    });

    expect(result.cleaned).toHaveLength(0);
    expect(skipReason(result, build.id)?.reason).toBe("artifact_already_cleaned");
    expect(skipReason(result, "flow_build_does_not_exist")?.reason).toBe("build_not_found");
  });
});

describe("the tenant's own sequence, end to end", () => {
  it("goes from unremovable to removed without touching anything else", () => {
    const flowPath = writeFlowSource("shakedown-e2e");
    const build = createBuild({ flowName: "shakedown-e2e", flowPath });
    const bystanderPath = writeFlowSource("bystander");
    const bystander = createBuild({ flowName: "bystander", flowPath: bystanderPath });
    createRun({
      flowName: "shakedown-e2e",
      flowPath,
      inputs: {},
      triggeredBy: { kind: "manual", ref: "test" },
      agentId: "main",
      sessionId: "shakedown-e2e-run",
      workspaceId: "ws_shakedown",
      projectId: DEFAULT_PROJECT_ID,
      buildId: build.id,
      sourceHash: build.sourceHash,
      artifactSnapshot: build.artifact,
    });

    // 1. With run history: referenced_by_run, exactly as the tenant answered.
    const withRuns = cleanupFlowBuildArtifacts({ buildsRoot, now: NOW, unreferencedOlderThanMs: 0 });
    expect(skipReason(withRuns, build.id)?.reason).toBe("referenced_by_run");

    // 2. The refusal's own advice: clear this flow's runs (scoped, as #548
    //    requires), which is what the driver did on the tenant.
    const cleared = finishAndClearRunsForFlow("shakedown-e2e");
    expect(cleared).toBeGreaterThan(0);
    const afterClear = cleanupFlowBuildArtifacts({ buildsRoot, now: NOW, unreferencedOlderThanMs: 0 });
    expect(skipReason(afterClear, build.id)?.reason).toBe("retained_latest_build");

    // 3. Name it. Gone, and the bystanding flow's only build is untouched.
    const named = cleanupFlowBuildArtifacts({ buildsRoot, now: NOW, buildIds: [build.id] });
    expect(named.cleaned.map((entry) => entry.buildId)).toEqual([build.id]);
    expect(nodeFs.existsSync(build.artifact.cwd!)).toBe(false);
    expect(nodeFs.existsSync(bystander.artifact.cwd!)).toBe(true);
    expect(getFlowBuild(bystander.id)?.artifactAvailable).toBe(true);
  });
});

/**
 * The run-history clear the refusal points at, scoped the way #548 requires.
 * `clearRuns` only removes TERMINAL runs, so the run reaches its end first --
 * which is the state the tenant's probe run was in when the driver cleared it.
 */
function finishAndClearRunsForFlow(flowName: string): number {
  getDb()
    .prepare("UPDATE flow_runs SET status = 'completed', completedAt = ? WHERE flowName = ?")
    .run(NOW.toISOString(), flowName);
  return clearRuns({ workspaceId: "ws_shakedown", flowName }).deleted;
}
