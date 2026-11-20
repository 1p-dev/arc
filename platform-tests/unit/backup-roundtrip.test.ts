import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { spawnSync } from "node:child_process";
import { setOrchestrationDbPathForTests as setDbPathForTests, closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, orchestrationDataDir as dataDir } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  createFlowBuild,
  computeFlowSourceHash,
  getLatestSuccessfulFlowBuild,
} from "../../runtime/src/flowdown/builds/registry.js";
import {
  buildFlowTriggerSubscriptions,
  setFlowTriggerState,
} from "../../runtime/src/flowdown/store/trigger-registry.js";
import { listFlows } from "../../runtime/src/flowdown/list.js";
import { fireCompiledTrigger } from "../../runtime/src/flowdown/runtime/trigger-fire.js";
import { startExport } from "../../runtime/src/backup/export.js";
// The record type is the registry's; export.js imports it without re-exporting.
import type { ExportRecord } from "../../runtime/src/backup/registry.js";
import {
  createImportRecord,
  importStagingDir,
  onPartUploaded,
  previewImport,
  planImport,
  applyImport,
} from "../../runtime/src/backup/import.js";
import { importExtractDir } from "../../runtime/src/backup/import-staging.js";
import { extractStagedArchive } from "../helpers/backup-archive.js";
import {
  assertPortableFlowSourceRoot,
  flowArchiveSegment,
  flowPacker,
} from "../../runtime/src/backup/pack.js";
import { flowApplier } from "../../runtime/src/backup/apply.js";
import type { CollisionResolution } from "../../runtime/src/backup/apply.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { DEFAULT_PROJECT_ID, bulkMembership, linkEntity } from "player-one/plugin-sdk/projects";
import {
  removeFlowBuildArtifactDirectory,
  setFlowBuildArtifactRootForTests,
  stageFlowBuildArtifact,
} from "../../runtime/src/flowdown/builds/artifacts.js";

let tmpDir: string;
let wsDir: string;
let flowDir: string;
let flowPath: string;
const prevWorkspaceBaseEnv = process.env.WORKSPACE_BASE_PATH;

const FLOW_MD = `# Flow: urgent-request-routing

> Triage an urgent inbound request.

## Trigger
When a message arrives tagged urgent.

## Steps

### Classify
Read the message and decide urgency tier.
`;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "backup-rt-"));
  // Keep the DB under a nested dir so dataDir() (its parent) is a clean root for
  // backups/exports + backups/imports.
  setDbPathForTests(nodePath.join(tmpDir, "data", "test.db"));
  setPlayerOneDbPathForTests(nodePath.join(tmpDir, "1p.db"));
  process.env.WORKSPACE_BASE_PATH = nodePath.join(tmpDir, "target-workspaces");
  wsDir = nodePath.join(tmpDir, "ws-local");
  flowDir = nodePath.join(wsDir, "flows", "myflow");
  flowPath = nodePath.join(flowDir, "FLOW.md");
  nodeFs.mkdirSync(flowDir, { recursive: true });
  nodeFs.writeFileSync(flowPath, FLOW_MD, "utf-8");
  // A sibling file proves the whole flow source dir travels (vendored runtime).
  nodeFs.writeFileSync(nodePath.join(flowDir, "notes.txt"), "side file", "utf-8");
  setFlowBuildArtifactRootForTests(nodePath.join(tmpDir, "state", "flowdown-builds"));
});

afterEach(() => {
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  setFlowBuildArtifactRootForTests(null);
  if (prevWorkspaceBaseEnv === undefined) delete process.env.WORKSPACE_BASE_PATH;
  else process.env.WORKSPACE_BASE_PATH = prevWorkspaceBaseEnv;
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

function seedWorkspace(): void {
  const db = getDb();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
  ).run("ws_1", "ws1", "WS One", null, wsDir, now, now);
  linkEntity("workspace", "ws_1", DEFAULT_PROJECT_ID);
  linkEntity("flow", "ws_1::urgent-request-routing", DEFAULT_PROJECT_ID);
}

function createDirectoryLink(target: string, path: string): void {
  nodeFs.symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
}

function runExport(): Promise<ExportRecord> {
  return new Promise((resolve, reject) => {
    try {
      startExport({
        selection: { flows: "all", workspaces: "all" },
        scope: { kind: "project", projectId: DEFAULT_PROJECT_ID },
        flags: {
          includeDependencies: true,
          includeWorkspaceFiles: false,
          includeSecrets: false,
        },
        actor: "tester",
        platformVersion: "test",
        onComplete: (rec) => {
          if (rec.status === "ready") resolve(rec);
          else reject(new Error(rec.error || "export failed"));
        },
      });
    } catch (e) {
      reject(e);
    }
  });
}

describe("backup export -> import round trip (workspace + flow)", () => {
  it("refuses a symlinked flow source root", () => {
    const realFlowDir = nodePath.join(wsDir, "flows", "real-flow");
    nodeFs.renameSync(flowDir, realFlowDir);
    createDirectoryLink(realFlowDir, flowDir);

    expect(() => assertPortableFlowSourceRoot(flowDir, wsDir))
      .toThrow(/flow source root must not be a symbolic link/i);
  });

  it("exports flows + workspace then restores them into a wiped state", async () => {
    seedWorkspace();
    const acceptance = {
      status: "passed" as const,
      runId: "acceptance-run",
      events: 1,
      runs: [
        {
          status: "passed" as const,
          runId: "acceptance-run",
          events: 1,
          runtimeStatus: "completed",
          result: {
            source: "event" as const,
            ok: true,
            code: "routed",
            failureReason: null,
          },
          caseIndex: 0,
          caseName: "urgent inbound",
          inputSource: "trigger-fixture" as const,
        },
      ],
    };
    nodeFs.writeFileSync(
      nodePath.join(flowDir, "flowdown.mjs"),
      "console.log('accepted-v1');\n",
      "utf-8",
    );
    const executableHelperPath = nodePath.join(flowDir, "accepted-helper.sh");
    nodeFs.writeFileSync(executableHelperPath, "#!/bin/sh\nexit 0\n", "utf-8");
    if (process.platform !== "win32") nodeFs.chmodSync(executableHelperPath, 0o755);
    const runtimeDir = nodePath.join(flowDir, "node_modules", "flowdown-runtime");
    nodeFs.mkdirSync(runtimeDir, { recursive: true });
    nodeFs.writeFileSync(
      nodePath.join(runtimeDir, "flowdown-runtime.mjs"),
      "export {};\n",
      "utf-8",
    );
    const stagedArtifact = await stageFlowBuildArtifact({
      command: process.execPath,
      args: ["flowdown.mjs"],
      cwd: flowDir,
    }, flowDir);
    stagedArtifact.createAcceptanceCopy().discard();
    const acceptedArtifact = stagedArtifact.promote();
    stagedArtifact.retain();
    const build = createFlowBuild({
      workspaceId: "ws_1",
      flowName: "urgent-request-routing",
      flowPath,
      executionProjectId: DEFAULT_PROJECT_ID,
      artifact: acceptedArtifact,
      compileReport: {
        triggerSubscriptions: [
          { kind: "event", eventType: "channel.message", channel: "email" },
          { kind: "cron", schedule: "0 * * * *" },
          { kind: "webhook", path: "/urgent-request" },
          { kind: "manual" },
        ],
      },
      acceptance,
    });
    const originalSourceHash = computeFlowSourceHash(flowPath);
    expect(build.sourceHash).toBe(originalSourceHash);
    nodeFs.writeFileSync(
      nodePath.join(flowDir, "flowdown.mjs"),
      "console.log('editable-v2');\n",
      "utf-8",
    );
    // Warm the discovery cache before changing lifecycle state. pack() must
    // still rehydrate declarations and rows at export time.
    await flowPacker.list("all");
    const sourceSubscriptions = buildFlowTriggerSubscriptions({
      workspaceId: "ws_1",
      flowName: "urgent-request-routing",
      flowPath,
      triggerText: "",
    });
    expect(sourceSubscriptions).toHaveLength(4);
    const persistedStates = ["active", "disabled", "unregistered"] as const;
    const expectedStates = ["disabled", "disabled", "unregistered", "active"] as const;
    const fireTimestamps = [
      1_720_000_000_001,
      1_720_000_000_002,
      1_720_000_000_003,
    ];
    const registeredTimestamps = [
      1_710_000_000_001,
      1_710_000_000_002,
      1_710_000_000_003,
    ];
    for (const [index, subscription] of sourceSubscriptions.slice(0, 3).entries()) {
      setFlowTriggerState({
        subscription: {
          ...subscription,
          fireCount: index + 1,
          lastFiredAt: fireTimestamps[index],
          lastRunId: `source-run-${index}`,
          lastError: `source error ${index}`,
          registeredAt: registeredTimestamps[index]!,
        },
        state: persistedStates[index]!,
      });
    }
    expect(
      getDb()
        .prepare(`SELECT id FROM flow_trigger_state WHERE id = ?`)
        .get(sourceSubscriptions[3]!.id),
    ).toBeUndefined();
    const defaultRegisteredAt = Math.trunc(nodeFs.statSync(flowPath).mtimeMs);
    const sourceSubscriptionIds = sourceSubscriptions.map(
      (subscription) => subscription.id,
    );

    // --- Export ---
    const rec = await runExport();
    expect(rec.status).toBe("ready");
    const exportDir = nodePath.join(dataDir(), "backups", "exports", rec.id);
    const partFiles = nodeFs
      .readdirSync(exportDir)
      .filter((f) => f.startsWith("export-") && f.endsWith(".zip"));
    expect(partFiles.length).toBeGreaterThanOrEqual(1);
    removeFlowBuildArtifactDirectory(acceptedArtifact.cwd!);

    // --- Stage an import (mirrors the HTTP upload moving parts into staging) ---
    const imp = createImportRecord("tester");
    const staging = importStagingDir(imp.id);
    for (const f of partFiles) {
      nodeFs.copyFileSync(nodePath.join(exportDir, f), nodePath.join(staging, f));
      await onPartUploaded(imp.id, nodePath.join(staging, f), f);
    }

    // --- Wipe live state (simulate a clean target instance) ---
    const db = getDb();
    db.prepare(`DELETE FROM flow_trigger_state`).run();
    db.prepare(`DELETE FROM flow_builds`).run();
    db.prepare(`DELETE FROM workspaces`).run();
    nodeFs.rmSync(wsDir, { recursive: true, force: true });
    expect(nodeFs.existsSync(flowPath)).toBe(false);
    expect(
      getLatestSuccessfulFlowBuild({ workspaceId: "ws_1", flowName: "urgent-request-routing" }),
    ).toBeNull();

    // --- Preview: everything reads as "new" against the wiped state ---
    const diff = await previewImport(imp.id);
    // The preview reads the parts in place; extract them to inspect the archive.
    const archiveDir = nodePath.join(tmpDir, "archive");
    await extractStagedArchive(imp.id, archiveDir);
    expect(diff.entities.find((e) => e.type === "flow")?.action).toBe("new");
    expect(diff.entities.find((e) => e.type === "workspace")?.action).toBe("new");
    expect(diff.entities.some((e) => e.action === "missing_dep")).toBe(false);
    const exportedWorkspace = JSON.parse(
      nodeFs.readFileSync(
        nodePath.join(archiveDir, "workspaces", "ws_1", "metadata.json"),
        "utf-8",
      ),
    ) as Record<string, unknown>;
    expect(exportedWorkspace).not.toHaveProperty("localPath");
    expect(JSON.stringify(exportedWorkspace)).not.toContain(wsDir);
    const exportedFlowPath = nodePath.join(
      archiveDir,
      "flows",
      flowArchiveSegment("ws_1::urgent-request-routing"),
      "flow.json",
    );
    const exportedFlow = JSON.parse(
      nodeFs.readFileSync(exportedFlowPath, "utf-8"),
    ) as Record<string, unknown>;
    const exportedBuildPath = nodePath.join(
      archiveDir,
      "flows",
      flowArchiveSegment("ws_1::urgent-request-routing"),
      "build.json",
    );
    const exportedBuild = JSON.parse(
      nodeFs.readFileSync(exportedBuildPath, "utf-8"),
    ) as Record<string, unknown>;
    const exportedArtifact = JSON.parse(String(exportedBuild.artifact)) as Record<string, unknown>;
    expect(exportedArtifact.integrityVersion).toBe(2);
    expect(exportedArtifact.executableFiles).toEqual(
      process.platform === "win32" ? [] : ["accepted-helper.sh"],
    );
    expect(exportedFlow.triggerStates).toEqual([
      {
        subscriptionIndex: 0,
        triggerType: "event",
        state: "active",
        fireCount: 1,
        lastFiredAt: fireTimestamps[0],
        registeredAt: registeredTimestamps[0],
      },
      {
        subscriptionIndex: 1,
        triggerType: "cron",
        state: "disabled",
        fireCount: 2,
        lastFiredAt: fireTimestamps[1],
        registeredAt: registeredTimestamps[1],
      },
      {
        subscriptionIndex: 2,
        triggerType: "webhook",
        state: "unregistered",
        fireCount: 3,
        lastFiredAt: fireTimestamps[2],
        registeredAt: registeredTimestamps[2],
      },
      {
        subscriptionIndex: 3,
        triggerType: "manual",
        state: "active",
        fireCount: 0,
        lastFiredAt: null,
        registeredAt: defaultRegisteredAt,
      },
    ]);
    expect(JSON.stringify(exportedFlow)).not.toContain("source-run-");
    expect(JSON.stringify(exportedFlow)).not.toContain("source error");

    // --- Apply ---
    const result = await applyImport(imp.id, { perEntity: {}, missingDeps: "abort" });
    expect(result.applied).toBeGreaterThanOrEqual(2);
    expect(bulkMembership("workspace")["ws_1"]).toEqual([DEFAULT_PROJECT_ID]);
    expect(bulkMembership("flow")["ws_1::urgent-request-routing"]).toEqual([DEFAULT_PROJECT_ID]);

    // workspace row restored
    const wsRow = db
      .prepare(`SELECT id, localPath FROM workspaces WHERE id = ?`)
      .get("ws_1") as { id: string; localPath: string } | undefined;
    expect(wsRow?.id).toBe("ws_1");
    expect(wsRow?.localPath).not.toBe(wsDir);
    const restoredFlowDir = nodePath.join(wsRow!.localPath, "flows", "myflow");
    const restoredFlowPath = nodePath.join(restoredFlowDir, "FLOW.md");

    // flow source restored byte-exact; sourceHash preserved (so triggers survive)
    expect(nodeFs.existsSync(restoredFlowPath)).toBe(true);
    expect(nodeFs.readFileSync(restoredFlowPath, "utf-8")).toBe(FLOW_MD);
    expect(nodeFs.readFileSync(nodePath.join(restoredFlowDir, "notes.txt"), "utf-8")).toBe("side file");
    expect(computeFlowSourceHash(restoredFlowPath)).toBe(originalSourceHash);

    // flow build row restored, re-pathed to this host
    const restoredBuild = getLatestSuccessfulFlowBuild({
      workspaceId: "ws_1",
      flowName: "urgent-request-routing",
    });
    expect(restoredBuild?.executionProjectId).toBe(DEFAULT_PROJECT_ID);
    expect(restoredBuild).not.toBeNull();
    expect(restoredBuild?.sourceHash).toBe(originalSourceHash);
    expect(restoredBuild?.flowPath).toBe(restoredFlowPath);
    expect(restoredBuild?.acceptance).toEqual(acceptance);
    expect(restoredBuild?.artifactAvailable).toBe(true);
    expect(restoredBuild?.artifact.cwd).toMatch(/flowdown-builds[\\/]flow_build_import_/u);
    expect(restoredBuild?.artifact.executableFiles).toEqual(
      process.platform === "win32" ? [] : ["accepted-helper.sh"],
    );
    expect(
      nodeFs.readFileSync(nodePath.join(restoredBuild!.artifact.cwd!, "flowdown.mjs"), "utf-8"),
    ).toContain("accepted-v1");
    if (process.platform !== "win32") {
      expect(
        nodeFs.statSync(
          nodePath.join(restoredBuild!.artifact.cwd!, "accepted-helper.sh"),
        ).mode & 0o111,
      ).toBe(0o111);
    }
    expect(nodeFs.readFileSync(nodePath.join(restoredFlowDir, "flowdown.mjs"), "utf-8"))
      .toContain("editable-v2");

    const restoredProcess = spawnSync(
      restoredBuild!.artifact.command,
      restoredBuild!.artifact.args ?? [],
      {
        cwd: restoredBuild!.artifact.cwd,
        encoding: "utf-8",
        env: {},
      },
    );
    expect(restoredProcess).toMatchObject({
      status: 0,
    });
    expect(restoredProcess.stdout).toContain("accepted-v1");
    expect(restoredProcess.stdout).not.toContain("editable-v2");

    const localNewer = createFlowBuild({
      workspaceId: "ws_1",
      flowName: "urgent-request-routing",
      flowPath: restoredFlowPath,
      artifact: restoredBuild!.artifact,
      acceptance,
    });
    const portableBuildPath = nodePath.join(
      archiveDir,
      "flows",
      flowArchiveSegment("ws_1::urgent-request-routing"),
      "build.json",
    );
    const portableBuild = JSON.parse(
      nodeFs.readFileSync(portableBuildPath, "utf-8"),
    ) as Record<string, unknown>;
    portableBuild.acceptedRevision = 999_999;
    portableBuild.acceptedAt = "2999-01-01T00:00:00.000Z";
    nodeFs.writeFileSync(portableBuildPath, JSON.stringify(portableBuild), "utf-8");
    await flowApplier.apply(
      { id: "ws_1::urgent-request-routing" } as never,
      { stagingDir: archiveDir, resolution: "overwrite", includeSecrets: false },
    );
    const importedAboveHighSourceRevision = getLatestSuccessfulFlowBuild({
      workspaceId: "ws_1",
      flowName: "urgent-request-routing",
    });
    expect(importedAboveHighSourceRevision?.id).toBe(build.id);
    expect(importedAboveHighSourceRevision?.acceptedRevision)
      .toBe((localNewer.acceptedRevision ?? 0) + 1);

    const anotherLocal = createFlowBuild({
      workspaceId: "ws_1",
      flowName: "urgent-request-routing",
      flowPath: restoredFlowPath,
      artifact: importedAboveHighSourceRevision!.artifact,
      acceptance,
    });
    portableBuild.acceptedRevision = 1;
    nodeFs.writeFileSync(portableBuildPath, JSON.stringify(portableBuild), "utf-8");
    await flowApplier.apply(
      { id: "ws_1::urgent-request-routing" } as never,
      { stagingDir: archiveDir, resolution: "overwrite", includeSecrets: false },
    );
    const importedAboveLowSourceRevision = getLatestSuccessfulFlowBuild({
      workspaceId: "ws_1",
      flowName: "urgent-request-routing",
    });
    expect(importedAboveLowSourceRevision?.id).toBe(build.id);
    expect(importedAboveLowSourceRevision?.acceptedRevision)
      .toBe((anotherLocal.acceptedRevision ?? 0) + 1);

    // Trigger ids include the absolute path, so restore must regenerate them
    // while carrying across lifecycle state and safe fire metadata.
    const restoredFlow = (
      await listFlows({
        workspaceId: "ws_1",
        includeUnregisteredTriggers: true,
      })
    ).find((flow) => flow.name === "urgent-request-routing");
    expect(restoredFlow?.triggers.map((trigger) => trigger.state)).toEqual(
      expectedStates,
    );
    expect(restoredFlow?.triggers.map((trigger) => trigger.id)).not.toEqual(
      sourceSubscriptionIds,
    );
    for (const [index, trigger] of restoredFlow!.triggers.entries()) {
      const row = db
        .prepare(
          `SELECT workspaceId, flowName, flowPath, state, fireCount, lastFiredAt,
                  lastRunId, lastError, registeredAt
           FROM flow_trigger_state WHERE id = ?`,
        )
        .get(trigger.id) as Record<string, unknown> | undefined;
      expect(row).toEqual({
        workspaceId: "ws_1",
        flowName: "urgent-request-routing",
        flowPath: restoredFlowPath,
        state: expectedStates[index],
        fireCount: [1, 2, 3, 0][index],
        lastFiredAt: [...fireTimestamps, null][index],
        lastRunId: null,
        lastError: null,
        registeredAt: [...registeredTimestamps, defaultRegisteredAt][index],
      });
    }

    const operatorVisibleFlow = (await listFlows({ workspaceId: "ws_1" })).find(
      (flow) => flow.name === "urgent-request-routing",
    );
    expect(
      operatorVisibleFlow?.triggers.map((trigger) => trigger.state),
    ).toEqual(["disabled", "disabled", "active"]);
    expect(operatorVisibleFlow?.unregisteredTriggerCount).toBe(1);
    const unregistered = restoredFlow!.triggers.find(
      (trigger) => trigger.state === "unregistered",
    )!;
    await expect(
      fireCompiledTrigger(unregistered, {
        reason: "backup-roundtrip",
        payload: {},
      }),
    ).resolves.toMatchObject({ ok: false, code: "inactive" });

    const portableStates = exportedFlow.triggerStates as unknown[];
    const triggerRowsBefore = db
      .prepare(
        `SELECT id, state, fireCount, lastFiredAt, registeredAt
         FROM flow_trigger_state ORDER BY id`,
      )
      .all();
    for (const incomplete of [[], portableStates.slice(0, -1)]) {
      nodeFs.writeFileSync(
        exportedFlowPath,
        JSON.stringify({ ...exportedFlow, triggerStates: incomplete }),
        "utf-8",
      );
      await expect(
        flowApplier.apply(
          { id: "ws_1::urgent-request-routing" } as never,
          { stagingDir: archiveDir, resolution: "overwrite", includeSecrets: false },
        ),
      ).rejects.toThrow(/must cover every restored declaration/i);
      expect(
        db.prepare(
          `SELECT id, state, fireCount, lastFiredAt, registeredAt
           FROM flow_trigger_state ORDER BY id`,
        ).all(),
      ).toEqual(triggerRowsBefore);
    }

    const legacyFlow = { ...exportedFlow };
    delete legacyFlow.triggerStates;
    nodeFs.writeFileSync(exportedFlowPath, JSON.stringify(legacyFlow), "utf-8");
    await expect(
      flowApplier.apply(
        { id: "ws_1::urgent-request-routing" } as never,
        { stagingDir: archiveDir, resolution: "overwrite", includeSecrets: false },
      ),
    ).resolves.toBe(true);
    expect(
      db.prepare(
        `SELECT id, state, fireCount, lastFiredAt, registeredAt
         FROM flow_trigger_state ORDER BY id`,
      ).all(),
    ).toEqual(triggerRowsBefore);

    const secondWorkspaceDir = nodePath.join(tmpDir, "second-workspace");
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
    ).run("ws_2", "ws2", "WS Two", null, secondWorkspaceDir, now, now);
    await expect(
      flowApplier.apply(
        { id: "ws_1::urgent-request-routing" } as never,
        {
          stagingDir: archiveDir,
          resolution: "overwrite",
          includeSecrets: false,
          targetId: "ws_2::urgent-request-routing",
        },
      ),
    ).resolves.toBe(true);
    const secondBuild = getLatestSuccessfulFlowBuild({
      workspaceId: "ws_2",
      flowName: "urgent-request-routing",
    });
    expect(secondBuild?.id).not.toBe(restoredBuild?.id);
    expect(
      db.prepare(`SELECT workspaceId, flowName FROM flow_builds WHERE id = ?`)
        .get(restoredBuild!.id),
    ).toEqual({ workspaceId: "ws_1", flowName: "urgent-request-routing" });

    const buildBeforeRejectedImport = getLatestSuccessfulFlowBuild({
      workspaceId: "ws_1",
      flowName: "urgent-request-routing",
    });
    const artifactRoot = nodePath.join(tmpDir, "state", "flowdown-builds");
    const artifactDirsBefore = nodeFs.readdirSync(artifactRoot).sort();
    const originalPortableBuildText = nodeFs.readFileSync(exportedBuildPath, "utf-8");
    const rejectPortableArtifact = async (
      mutate: (artifact: Record<string, unknown>) => void,
      expectedError: RegExp,
    ): Promise<void> => {
      const invalidBuild = JSON.parse(originalPortableBuildText) as Record<string, unknown>;
      const invalidArtifact = JSON.parse(String(invalidBuild.artifact)) as Record<string, unknown>;
      mutate(invalidArtifact);
      invalidBuild.artifact = JSON.stringify(invalidArtifact);
      nodeFs.writeFileSync(exportedBuildPath, JSON.stringify(invalidBuild), "utf-8");
      await expect(
        flowApplier.apply(
          { id: "ws_1::urgent-request-routing" } as never,
          { stagingDir: archiveDir, resolution: "overwrite", includeSecrets: false },
        ),
      ).rejects.toThrow(expectedError);
      expect(nodeFs.readdirSync(artifactRoot).sort()).toEqual(artifactDirsBefore);
      expect(getLatestSuccessfulFlowBuild({
        workspaceId: "ws_1",
        flowName: "urgent-request-routing",
      })).toEqual(buildBeforeRejectedImport);
    };

    await rejectPortableArtifact((artifact) => delete artifact.command, /artifact\.command is required/i);
    await rejectPortableArtifact(
      (artifact) => { artifact.args = ["flowdown.mjs", 42]; },
      /artifact\.args must be an array of strings/i,
    );
    await rejectPortableArtifact(
      (artifact) => { artifact.cwd = 42; },
      /artifact\.cwd must be a string/i,
    );
    await rejectPortableArtifact(
      (artifact) => { artifact.env = { API_TOKEN: 42 }; },
      /artifact\.env must be an object of string values/i,
    );
    await rejectPortableArtifact(
      (artifact) => { artifact.integrityHash = "not-a-sha-256-digest"; },
      /artifact\.integrityHash must be a SHA-256 digest/i,
    );
    await rejectPortableArtifact(
      (artifact) => { artifact.integrityVersion = 1; },
      /artifact\.integrityVersion must be 2/i,
    );
    await rejectPortableArtifact(
      (artifact) => { delete artifact.executableFiles; },
      /executableFiles must be an array/i,
    );
    await rejectPortableArtifact(
      (artifact) => { artifact.executableFiles = ["../escape.sh"]; },
      /executable path.*canonical/i,
    );

    nodeFs.writeFileSync(exportedBuildPath, originalPortableBuildText, "utf-8");
    nodeFs.writeFileSync(
      nodePath.join(archiveDir, "flows", flowArchiveSegment("ws_1::urgent-request-routing"), "artifact", "flowdown.mjs"),
      "console.log('tampered-after-preview');\n",
      "utf-8",
    );
    await expect(
      flowApplier.apply(
        { id: "ws_1::urgent-request-routing" } as never,
        { stagingDir: archiveDir, resolution: "overwrite", includeSecrets: false },
      ),
    ).rejects.toThrow(/bytes changed after acceptance/i);
    expect(nodeFs.readdirSync(artifactRoot).sort()).toEqual(artifactDirsBefore);
    expect(getLatestSuccessfulFlowBuild({
      workspaceId: "ws_1",
      flowName: "urgent-request-routing",
    })?.id).toBe(buildBeforeRejectedImport?.id);
  });

  it("omits secret-bearing accepted snapshots from no-secrets backups", async () => {
    seedWorkspace();
    nodeFs.writeFileSync(
      nodePath.join(flowDir, "flowdown.mjs"),
      "console.log('accepted');\n",
      "utf-8",
    );
    nodeFs.writeFileSync(nodePath.join(flowDir, ".env"), "SENSITIVE_VALUE=fixture-only\n", "utf-8");
    const stagedArtifact = await stageFlowBuildArtifact({
      command: process.execPath,
      args: ["flowdown.mjs"],
      cwd: flowDir,
    }, flowDir);
    stagedArtifact.createAcceptanceCopy().discard();
    const acceptedArtifact = stagedArtifact.promote();
    stagedArtifact.retain();
    createFlowBuild({
      workspaceId: "ws_1",
      flowName: "urgent-request-routing",
      flowPath,
      artifact: acceptedArtifact,
    });
    const externalSourceDir = nodePath.join(tmpDir, "external-source");
    nodeFs.mkdirSync(externalSourceDir, { recursive: true });
    nodeFs.writeFileSync(
      nodePath.join(externalSourceDir, "innocent-name.txt"),
      "fixture-only-external-bytes\n",
      "utf-8",
    );
    createDirectoryLink(externalSourceDir, nodePath.join(flowDir, "linked-cache"));

    const rec = await runExport();
    const exportDir = nodePath.join(dataDir(), "backups", "exports", rec.id);
    const partFiles = nodeFs
      .readdirSync(exportDir)
      .filter((file) => file.startsWith("export-") && file.endsWith(".zip"));
    const imp = createImportRecord("tester");
    const staging = importStagingDir(imp.id);
    for (const file of partFiles) {
      nodeFs.copyFileSync(nodePath.join(exportDir, file), nodePath.join(staging, file));
      await onPartUploaded(imp.id, nodePath.join(staging, file), file);
    }

    getDb().prepare(`DELETE FROM flow_builds`).run();
    getDb().prepare(`DELETE FROM workspaces`).run();
    nodeFs.rmSync(wsDir, { recursive: true, force: true });
    removeFlowBuildArtifactDirectory(acceptedArtifact.cwd!);
    await previewImport(imp.id);
    await extractStagedArchive(imp.id, staging);

    const flowBase = nodePath.join(
      staging,
      "flows",
      flowArchiveSegment("ws_1::urgent-request-routing"),
    );
    const exportedBuild = JSON.parse(
      nodeFs.readFileSync(nodePath.join(flowBase, "build.json"), "utf-8"),
    ) as Record<string, unknown>;
    expect(exportedBuild.artifactAvailable).toBe(0);
    expect(nodeFs.existsSync(nodePath.join(flowBase, "artifact"))).toBe(false);
    expect(nodeFs.existsSync(nodePath.join(flowBase, "source", ".env"))).toBe(false);
    expect(nodeFs.existsSync(
      nodePath.join(flowBase, "source", "linked-cache", "innocent-name.txt"),
    )).toBe(false);

    await expect(
      applyImport(imp.id, { perEntity: {}, missingDeps: "abort" }),
    ).resolves.toEqual({ applied: 2, skipped: 0 });
    const restoredBuild = getLatestSuccessfulFlowBuild({
      workspaceId: "ws_1",
      flowName: "urgent-request-routing",
    });
    expect(restoredBuild?.artifactAvailable).toBe(false);
    const restoredWorkspace = getDb()
      .prepare(`SELECT localPath FROM workspaces WHERE id = ?`)
      .get("ws_1") as { localPath: string } | undefined;
    expect(nodeFs.existsSync(nodePath.join(
      restoredWorkspace!.localPath,
      "flows",
      "myflow",
      ".env",
    ))).toBe(false);
  });

  it("rejects clone resolution and re-validates integrity at apply time", async () => {
    // A candidate read immediately before creation must not make the following
    // full export omit the new flow through a process-global cache.
    await flowPacker.list("all");
    seedWorkspace();
    createFlowBuild({
      workspaceId: "ws_1",
      flowName: "urgent-request-routing",
      flowPath,
      artifact: { command: process.execPath, args: ["flowdown.mjs"], cwd: flowDir },
    });
    const rec = await runExport();
    const exportDir = nodePath.join(dataDir(), "backups", "exports", rec.id);
    const partFiles = nodeFs
      .readdirSync(exportDir)
      .filter((f) => f.startsWith("export-") && f.endsWith(".zip"));

    const imp = createImportRecord("tester");
    const staging = importStagingDir(imp.id);
    for (const f of partFiles) {
      nodeFs.copyFileSync(nodePath.join(exportDir, f), nodePath.join(staging, f));
      await onPartUploaded(imp.id, nodePath.join(staging, f), f);
    }

    await previewImport(imp.id); // extracts + validates OK, status -> previewed

    const reviewed = planImport(imp.id, { perEntity: {}, missingDeps: "abort" });
    expect(reviewed).not.toBeNull();
    getDb().prepare("DELETE FROM workspaces WHERE id = ?").run("ws_1");
    await expect(applyImport(imp.id, {
      perEntity: {},
      missingDeps: "abort",
      expectedPlan: reviewed!,
    })).rejects.toThrow(/changed after review/i);
    seedWorkspace();

    // clone is rejected up-front, before any write. "clone" is deliberately not a
    // CollisionResolution ("overwrite" | "skip"); the cast is what lets the test
    // hand the runtime the value a stale client would send.
    await expect(
      applyImport(imp.id, {
        perEntity: { "workspace:ws_1": "clone" as CollisionResolution },
        missingDeps: "abort",
      }),
    ).rejects.toThrow(/clone/i);

    // Apply re-validates integrity (it does not re-extract): delete an extracted
    // primary entity file and apply must refuse rather than half-apply.
    nodeFs.rmSync(nodePath.join(importExtractDir(imp.id), "workspaces", "ws_1", "metadata.json"), { force: true });
    await expect(
      applyImport(imp.id, { perEntity: {}, missingDeps: "abort" }),
    ).rejects.toThrow(/changed after its preview \(workspace:ws_1: missing_file\)/);
  });
});
