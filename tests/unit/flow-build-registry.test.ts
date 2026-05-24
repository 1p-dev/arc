import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { createHash } from "node:crypto";
import { setDbPathForTests, closeDb } from "../../plugin/src/db.js";
import {
  cleanupFlowBuildArtifacts,
  createFlowBuild,
  getFlowBuild,
  getLatestSuccessfulFlowBuild,
} from "../../plugin/src/flowBuildRegistry.js";
import { createRun } from "../../plugin/src/flowRegistry.js";

let tmpDir: string;
let buildsRoot: string;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-build-registry-"));
  buildsRoot = nodePath.join(tmpDir, "flowdown-builds");
  nodeFs.mkdirSync(buildsRoot, { recursive: true });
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

function makeArtifactDir(name: string): string {
  const dir = nodePath.join(buildsRoot, name);
  nodeFs.mkdirSync(dir, { recursive: true });
  nodeFs.writeFileSync(nodePath.join(dir, "artifact.mjs"), "console.log('ok');\n");
  return dir;
}

function createBuild(name: string, options: { acceptedAt: string; status?: "built" | "failed" }) {
  const dir = makeArtifactDir(name);
  return createFlowBuild({
    workspaceId: "ws_test",
    flowName: "cleanup-test",
    flowPath: `flows/${name}/FLOW.md`,
    sourceText: `# Flow: ${name}`,
    artifact: {
      command: process.execPath,
      args: ["artifact.mjs"],
      cwd: dir,
    },
    compileReport: {
      sourceGaps: "none",
      assumptions: "none",
      secondSweep: "passed",
    },
    status: options.status ?? "built",
    acceptedAt: options.acceptedAt,
  });
}

describe("flow build registry", () => {
  it("stores the on-disk FLOW.md hash, not the (possibly normalised) sourceText hash", () => {
    // Regression guard for the trigger-vanish bug: the trigger registry compares
    // build.sourceHash against sha256(on-disk FLOW.md), so createFlowBuild must store
    // THAT — not sha256(sourceText), which the compiler may have CRLF/whitespace
    // -normalised. Here the on-disk bytes (CRLF) differ from the sourceText (LF).
    const dir = makeArtifactDir("ondisk");
    const flowPath = nodePath.join(dir, "FLOW.md");
    const onDisk = "# Flow: ondisk\r\n\r\nbody line\r\n";       // on-disk bytes (CRLF)
    const sourceText = "# Flow: ondisk\n\nbody line\n";          // compiler's normalised copy (LF)
    nodeFs.writeFileSync(flowPath, onDisk);
    const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

    const build = createFlowBuild({
      workspaceId: "ws_test",
      flowName: "cleanup-test",
      flowPath,
      sourceText,
      artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: dir },
      status: "built",
      acceptedAt: "2026-01-01T00:00:00.000Z",
    });

    expect(build.sourceHash).toBe(sha256(onDisk));        // on-disk bytes win
    expect(build.sourceHash).not.toBe(sha256(sourceText)); // NOT the normalised sourceText
  });

  it("tracks latest available accepted build by acceptedAt", () => {
    const older = createBuild("older", { acceptedAt: "2026-01-01T00:00:00.000Z" });
    const newer = createBuild("newer", { acceptedAt: "2026-02-01T00:00:00.000Z" });

    expect(getLatestSuccessfulFlowBuild({
      workspaceId: "ws_test",
      flowName: "cleanup-test",
    })?.id).toBe(newer.id);
    expect(older.artifactAvailable).toBe(true);
    expect(newer.acceptedAt).toBe("2026-02-01T00:00:00.000Z");
  });

  it("cleans only unreferenced expired build directories and tombstones their rows", () => {
    const referenced = createBuild("referenced", { acceptedAt: "2026-01-01T00:00:00.000Z" });
    const retainedLatest = createBuild("retained-latest", { acceptedAt: "2026-03-01T00:00:00.000Z" });
    const expired = createBuild("expired", { acceptedAt: "2026-01-02T00:00:00.000Z" });
    const failed = createBuild("failed", {
      acceptedAt: "2026-01-03T00:00:00.000Z",
      status: "failed",
    });

    createRun({
      flowName: "cleanup-test",
      flowPath: "flows/referenced/FLOW.md",
      inputs: {},
      triggeredBy: { kind: "manual", ref: "test" },
      agentId: "main",
      sessionId: "referenced-build-run",
      workspaceId: "ws_test",
      buildId: referenced.id,
      sourceHash: referenced.sourceHash,
      artifactSnapshot: referenced.artifact,
    });

    const result = cleanupFlowBuildArtifacts({
      buildsRoot,
      now: new Date("2026-05-01T00:00:00.000Z"),
      keepLatestPerFlow: 1,
      unreferencedOlderThanMs: 30 * 24 * 60 * 60 * 1000,
      failedOlderThanMs: 7 * 24 * 60 * 60 * 1000,
    });

    expect(result.cleaned.map((entry) => entry.buildId).sort()).toEqual([expired.id, failed.id].sort());
    expect(result.skipped).toEqual(expect.arrayContaining([
      { buildId: referenced.id, reason: "referenced_by_run" },
      { buildId: retainedLatest.id, reason: "retained_latest_build" },
    ]));

    expect(nodeFs.existsSync(expired.artifact.cwd!)).toBe(false);
    expect(nodeFs.existsSync(failed.artifact.cwd!)).toBe(false);
    expect(nodeFs.existsSync(referenced.artifact.cwd!)).toBe(true);
    expect(nodeFs.existsSync(retainedLatest.artifact.cwd!)).toBe(true);
    expect(getFlowBuild(expired.id)?.artifactAvailable).toBe(false);
    expect(getFlowBuild(failed.id)?.cleanedAt).toBe("2026-05-01T00:00:00.000Z");
  });

  it("refuses to clean artifact directories outside the build root", () => {
    createBuild("newer-safe-build", { acceptedAt: "2026-03-01T00:00:00.000Z" });
    const outside = nodePath.join(tmpDir, "outside-build-root");
    nodeFs.mkdirSync(outside, { recursive: true });
    const build = createFlowBuild({
      workspaceId: "ws_test",
      flowName: "cleanup-test",
      flowPath: "flows/outside/FLOW.md",
      sourceText: "# Flow: outside",
      artifact: {
        command: process.execPath,
        args: ["artifact.mjs"],
        cwd: outside,
      },
      status: "built",
      acceptedAt: "2026-01-01T00:00:00.000Z",
    });

    const result = cleanupFlowBuildArtifacts({
      buildsRoot,
      now: new Date("2026-05-01T00:00:00.000Z"),
      keepLatestPerFlow: 1,
      unreferencedOlderThanMs: 1,
    });

    expect(result.cleaned).toHaveLength(0);
    expect(result.skipped).toContainEqual({
      buildId: build.id,
      reason: "artifact_directory_outside_builds_root",
    });
    expect(nodeFs.existsSync(outside)).toBe(true);
    expect(getFlowBuild(build.id)?.artifactAvailable).toBe(true);
  });

  it("cleans expired unaccepted compile directories but keeps running compile directories", () => {
    const oldOrphan = nodePath.join(buildsRoot, "flow_compile_old_orphan");
    const running = nodePath.join(buildsRoot, "flow_compile_running");
    nodeFs.mkdirSync(oldOrphan, { recursive: true });
    nodeFs.mkdirSync(running, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(oldOrphan, "compile-state.json"), JSON.stringify({
      status: "failed",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }));
    nodeFs.writeFileSync(nodePath.join(running, "compile-state.json"), JSON.stringify({
      status: "running",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }));

    const result = cleanupFlowBuildArtifacts({
      buildsRoot,
      now: new Date("2026-05-01T00:00:00.000Z"),
      failedOlderThanMs: 7 * 24 * 60 * 60 * 1000,
    });

    expect(result.orphanCompileDirsCleaned).toEqual([oldOrphan]);
    expect(nodeFs.existsSync(oldOrphan)).toBe(false);
    expect(nodeFs.existsSync(running)).toBe(true);
  });
});
