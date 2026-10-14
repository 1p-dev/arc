import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { createHash } from "node:crypto";
import { setOrchestrationDbPathForTests as setDbPathForTests, closeOrchestrationDb as closeDb, getOrchestrationDb as getDb } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  createFlowBuild,
  getFlowBuild,
  getLatestSuccessfulFlowBuild,
  markFlowBuildArtifactCleaned,
} from "../../runtime/src/flowdown/builds/registry.js";
// Artifact cleanup stayed in the plugin: it deletes directories through
// flowBuildArtifacts.ts, which has not moved.
import { cleanupFlowBuildArtifacts } from "../../runtime/src/flowdown/builds/artifact-cleanup.js";
import { createRun } from "../../runtime/src/flowdown/store/runs.js";
import { DEFAULT_PROJECT_ID } from "player-one/plugin-sdk/projects";
import {
  getFlowTriggerState,
  registerFlowTriggerStatesForFlow,
  setFlowTriggerState,
  unregisterFlowTriggerStatesForFlow,
} from "../../runtime/src/flowdown/store/trigger-registry.js";
import {
  commitAcceptedFlowBuild,
  commitFlowBuildAndTriggerState,
} from "../../runtime/src/flowdown/builds/commit.js";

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
  it("persists the execution Project sealed onto a build", () => {
    const dir = makeArtifactDir("execution-project");
    const build = createFlowBuild({
      workspaceId: "ws_test",
      flowName: "cleanup-test",
      flowPath: "flows/execution-project/FLOW.md",
      executionProjectId: "project-execution",
      artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: dir },
    });

    expect(build.executionProjectId).toBe("project-execution");
    expect(getFlowBuild(build.id)?.executionProjectId).toBe("project-execution");
  });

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

  it("tracks the current accepted build by monotonic revision", () => {
    const older = createBuild("older", { acceptedAt: "2026-01-01T00:00:00.000Z" });
    const newer = createBuild("newer", { acceptedAt: "2026-02-01T00:00:00.000Z" });

    expect(getLatestSuccessfulFlowBuild({
      workspaceId: "ws_test",
      flowName: "cleanup-test",
    })?.id).toBe(newer.id);
    expect(older.artifactAvailable).toBe(true);
    expect(newer.acceptedAt).toBe("2026-02-01T00:00:00.000Z");
    expect(newer.acceptedRevision).toBeGreaterThan(older.acceptedRevision ?? 0);
  });

  it("backfills zero or missing revisions above existing local authority", () => {
    const existing = createBuild("revision-existing", {
      acceptedAt: "2026-01-01T00:00:00.000Z",
    });
    const legacy = createBuild("revision-legacy", {
      acceptedAt: "2026-02-01T00:00:00.000Z",
    });
    getDb().prepare("UPDATE flow_builds SET acceptedRevision = 10 WHERE id = ?").run(existing.id);
    getDb().prepare("UPDATE flow_builds SET acceptedRevision = 0 WHERE id = ?").run(legacy.id);

    closeDb();
    setDbPathForTests(nodePath.join(tmpDir, "test.db"));

    expect(getFlowBuild(existing.id)?.acceptedRevision).toBe(10);
    expect(getFlowBuild(legacy.id)?.acceptedRevision).toBe(11);
    expect(getLatestSuccessfulFlowBuild({
      workspaceId: "ws_test",
      flowName: "cleanup-test",
    })?.id).toBe(legacy.id);
  });

  it("does not fall back to an older build when the current artifact is unavailable", () => {
    const older = createBuild("available-v1", { acceptedAt: "2026-01-01T00:00:00.000Z" });
    const current = createBuild("missing-v2", { acceptedAt: "2026-02-01T00:00:00.000Z" });
    markFlowBuildArtifactCleaned(current.id, "2026-03-01T00:00:00.000Z");

    const resolved = getLatestSuccessfulFlowBuild({
      workspaceId: "ws_test",
      flowName: "cleanup-test",
    });
    expect(resolved?.id).toBe(current.id);
    expect(resolved?.artifactAvailable).toBe(false);
    expect(resolved?.id).not.toBe(older.id);
  });

  it("round-trips compact per-case acceptance evidence", () => {
    const dir = makeArtifactDir("acceptance-evidence");
    const acceptance = {
      status: "passed" as const,
      runId: "run-first",
      events: 3,
      runs: [
        {
          status: "passed" as const,
          runId: "run-first",
          events: 3,
          runtimeStatus: "completed",
          result: { source: "event" as const, ok: true, code: "sent", failureReason: null },
          caseIndex: 0,
          caseName: "send",
          inputSource: "trigger-fixture" as const,
        },
        {
          status: "passed" as const,
          runId: "run-second",
          events: 2,
          runtimeStatus: "suspended",
          result: { source: "none" as const, ok: null, code: null, failureReason: null },
          caseIndex: 1,
          caseName: "ask",
          inputSource: "case-input" as const,
        },
      ],
    };
    const build = createFlowBuild({
      workspaceId: "ws_test",
      flowName: "acceptance-test",
      flowPath: "flows/acceptance-evidence/FLOW.md",
      artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: dir },
      acceptance,
    });

    expect(build.acceptance).toEqual(acceptance);
    expect(getFlowBuild(build.id)?.acceptance).toEqual(acceptance);
  });

  it("rolls back the accepted build and partial trigger state when registration fails", () => {
    const dir = makeArtifactDir("atomic-trigger-registration");
    expect(() => commitFlowBuildAndTriggerState(
      () => createFlowBuild({
        workspaceId: "ws_test",
        flowName: "atomic-trigger-registration",
        flowPath: "flows/atomic-trigger-registration/FLOW.md",
        artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: dir },
        status: "built",
      }),
      () => {
        setFlowTriggerState({
          subscription: {
            id: "flow_trigger_partial",
            subscriptionId: "flow_trigger_partial",
            workspaceId: "ws_test",
            flowName: "atomic-trigger-registration",
            flowPath: "flows/atomic-trigger-registration/FLOW.md",
            type: "event",
            state: "active",
            declaration: { eventType: "channel.message" },
            registeredAt: Date.now(),
            fireCount: 0,
            nextFireAt: null,
          },
          state: "active",
        });
        throw new Error("injected trigger registration failure");
      },
    )).toThrow("injected trigger registration failure");

    expect(getLatestSuccessfulFlowBuild({
      workspaceId: "ws_test",
      flowName: "atomic-trigger-registration",
    })).toBeNull();
    expect(
      getDb().prepare("SELECT count(*) AS count FROM flow_trigger_state WHERE flowName = ?")
        .get("atomic-trigger-registration"),
    ).toEqual({ count: 0 });
  });

  it("revives an unregistered external declaration inert through the shared accepted-build commit", () => {
    const dir = makeArtifactDir("accepted-build-revival");
    const flowPath = nodePath.join(dir, "FLOW.md");
    nodeFs.writeFileSync(flowPath, "# Flow: accepted-build-revival\n\n## Trigger\n\nWhen an email arrives.\n");
    const compileReport = {
      triggerSubscriptions: [
        {
          type: "event",
          eventType: "channel.message",
          channel: "email",
          filter: { source: "channel", channel: "email", accountId: "primary" },
        },
      ],
    };
    const buildParams = {
      workspaceId: "ws_test",
      flowName: "accepted-build-revival",
      flowPath,
      artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: dir },
      compileReport,
      status: "built" as const,
    };
    createFlowBuild(buildParams);
    const subscription = registerFlowTriggerStatesForFlow({
      workspaceId: "ws_test",
      flowName: "accepted-build-revival",
      flowPath,
    })[0]!;
    unregisterFlowTriggerStatesForFlow({
      workspaceId: "ws_test",
      flowName: "accepted-build-revival",
      subscriptions: [subscription],
    });
    expect(getFlowTriggerState(subscription.id)?.state).toBe("unregistered");

    const committed = commitAcceptedFlowBuild({
      build: buildParams,
      triggers: {
        workspaceId: "ws_test",
        flowName: "accepted-build-revival",
        flowPath,
      },
    });

    expect(committed.triggers).toEqual([
      expect.objectContaining({ id: subscription.id, state: "disabled" }),
    ]);
    expect(getFlowTriggerState(subscription.id)?.state).toBe("disabled");
  });

  it("makes the exact accepted build runtime-latest despite a pre-existing future acceptedAt", () => {
    const dir = makeArtifactDir("exact-accepted-build");
    const flowPath = nodePath.join(dir, "FLOW.md");
    nodeFs.writeFileSync(flowPath, "# Flow: exact-accepted-build\n\n## Trigger\n\nWhen an email arrives.\n");
    const base = {
      workspaceId: "ws_test",
      flowName: "exact-accepted-build",
      flowPath,
      artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: dir },
      status: "built" as const,
    };
    const future = createFlowBuild({
      ...base,
      acceptedAt: "2099-01-01T00:00:00.000Z",
      compileReport: {
        triggerSubscriptions: [{
          kind: "event",
          eventType: "channel.message",
          channel: "email",
          filter: { accountId: "stale-account" },
        }],
      },
    });

    const committed = commitAcceptedFlowBuild({
      build: {
        ...base,
        acceptedAt: "2026-07-30T12:00:00.000Z",
        compileReport: {
          triggerSubscriptions: [{
            kind: "event",
            eventType: "channel.message",
            channel: "email",
            filter: { accountId: "accepted-account" },
          }],
        },
      },
      triggers: {
        workspaceId: base.workspaceId,
        flowName: base.flowName,
        flowPath,
      },
    });

    expect(getLatestSuccessfulFlowBuild({
      workspaceId: base.workspaceId,
      flowName: base.flowName,
    })?.id).toBe(committed.build.id);
    expect(committed.build.id).not.toBe(future.id);
    expect(committed.build.acceptedRevision).toBeGreaterThan(future.acceptedRevision ?? 0);
    expect(Date.parse(committed.build.acceptedAt!)).toBeLessThan(Date.parse(future.acceptedAt!));
    expect(committed.triggers).toEqual([
      expect.objectContaining({
        declaration: expect.objectContaining({
          eventType: "channel.message",
          channel: "email",
          filter: expect.objectContaining({ accountId: "accepted-account" }),
        }),
      }),
    ]);
    expect(committed.triggers[0]?.declaration).not.toMatchObject({
      filter: { accountId: "stale-account" },
    });
  });

  it("cleans only unreferenced expired build directories and tombstones their rows", () => {
    const referenced = createBuild("referenced", { acceptedAt: "2026-01-01T00:00:00.000Z" });
    const expired = createBuild("expired", { acceptedAt: "2026-01-02T00:00:00.000Z" });
    const failed = createBuild("failed", {
      acceptedAt: "2026-01-03T00:00:00.000Z",
      status: "failed",
    });
    const retainedLatest = createBuild("retained-latest", { acceptedAt: "2026-03-01T00:00:00.000Z" });

    createRun({
      flowName: "cleanup-test",
      flowPath: "flows/referenced/FLOW.md",
      inputs: {},
      triggeredBy: { kind: "manual", ref: "test" },
      agentId: "main",
      sessionId: "referenced-build-run",
      workspaceId: "ws_test",
      projectId: DEFAULT_PROJECT_ID,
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
    // Each skip now carries a `message` naming the call that removes the build
    // anyway (the 2026-09-04 shakedown, F2), so the pin is on the pair that
    // decides the behaviour rather than on the whole row.
    expect(result.skipped).toEqual(expect.arrayContaining([
      expect.objectContaining({ buildId: referenced.id, reason: "referenced_by_run" }),
      expect.objectContaining({ buildId: retainedLatest.id, reason: "retained_latest_build" }),
    ]));

    expect(nodeFs.existsSync(expired.artifact.cwd!)).toBe(false);
    expect(nodeFs.existsSync(failed.artifact.cwd!)).toBe(false);
    expect(nodeFs.existsSync(referenced.artifact.cwd!)).toBe(true);
    expect(nodeFs.existsSync(retainedLatest.artifact.cwd!)).toBe(true);
    expect(getFlowBuild(expired.id)?.artifactAvailable).toBe(false);
    expect(getFlowBuild(failed.id)?.cleanedAt).toBe("2026-05-01T00:00:00.000Z");
  });

  it("refuses to clean artifact directories outside the build root", () => {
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
    createBuild("newer-safe-build", { acceptedAt: "2026-03-01T00:00:00.000Z" });

    const result = cleanupFlowBuildArtifacts({
      buildsRoot,
      now: new Date("2026-05-01T00:00:00.000Z"),
      keepLatestPerFlow: 1,
      unreferencedOlderThanMs: 1,
    });

    expect(result.cleaned).toHaveLength(0);
    expect(result.skipped).toContainEqual(
      expect.objectContaining({
        buildId: build.id,
        reason: "artifact_directory_outside_builds_root",
      }),
    );
    expect(nodeFs.existsSync(outside)).toBe(true);
    expect(getFlowBuild(build.id)?.artifactAvailable).toBe(true);
  });

  it("cleans expired unaccepted compile directories but keeps running compile directories", () => {
    const oldOrphan = nodePath.join(buildsRoot, "flow_compile_old_orphan");
    const promotedWithoutRow = nodePath.join(buildsRoot, "flow_build_promoted_without_row");
    const running = nodePath.join(buildsRoot, "flow_compile_running");
    nodeFs.mkdirSync(oldOrphan, { recursive: true });
    nodeFs.mkdirSync(promotedWithoutRow, { recursive: true });
    nodeFs.mkdirSync(running, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(oldOrphan, "compile-state.json"), JSON.stringify({
      status: "failed",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }));
    nodeFs.writeFileSync(nodePath.join(running, "compile-state.json"), JSON.stringify({
      status: "running",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }));
    const oldTime = new Date("2026-01-01T00:00:00.000Z");
    nodeFs.utimesSync(promotedWithoutRow, oldTime, oldTime);

    const result = cleanupFlowBuildArtifacts({
      buildsRoot,
      now: new Date("2026-05-01T00:00:00.000Z"),
      failedOlderThanMs: 7 * 24 * 60 * 60 * 1000,
    });

    expect(result.orphanCompileDirsCleaned.sort()).toEqual([oldOrphan, promotedWithoutRow].sort());
    expect(nodeFs.existsSync(oldOrphan)).toBe(false);
    expect(nodeFs.existsSync(promotedWithoutRow)).toBe(false);
    expect(nodeFs.existsSync(running)).toBe(true);
  });
});
