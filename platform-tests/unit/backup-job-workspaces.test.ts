// A job's Workspaces in a backup.
//
// The `jobs.workspaces` column holds the job's `WorkspaceRef` objects
// (`runtime/src/orchestration/types.ts`), not Workspace ids. The job packer
// read it as a list of ids, so each object became a dependency named
// "workspace:[object Object]": a junk "workspace [object Object]" skip line,
// and a selective job export without the job's own Workspace. The restore
// mapped the column as ids too, so a restored job kept the source machine's
// folder as its Workspace.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";

import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import {
  closeOrchestrationDb as closeDb,
  orchestrationDataDir as dataDir,
  getOrchestrationDb as getDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
  sqlParams,
} from "../../runtime/src/player-one-db/orchestration-store.js";
import { startExport } from "../../runtime/src/backup/export.js";
import type { ExportRecord } from "../../runtime/src/backup/registry.js";
import type { MasterManifest } from "../../runtime/src/backup/manifest.js";
import { jobPacker, jobWorkspaceIds } from "../../runtime/src/backup/pack-entities.js";
import { restoredJobWorkspaces } from "../../runtime/src/backup/apply-entities.js";
import { DEFAULT_PROJECT_ID, linkEntity } from "player-one/plugin-sdk/projects";

let directory = "";
let workspaceRoot = "";

function addWorkspace(id: string, localPath: string): void {
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
    )
    .run(...sqlParams(id, id, id, null, localPath, now, now));
}

function addJob(id: string, workspaces: unknown): void {
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `INSERT INTO jobs (id, title, description, createdAt, updatedAt, workspaces)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(...sqlParams(id, `Job ${id}`, "desc", now, now, JSON.stringify(workspaces)));
}

/** A local ref exactly as `job_create` writes one: the Workspace's root, its id, the job's folder in it. */
function localRef(workspaceId: string | undefined, uri: string): Record<string, unknown> {
  return {
    provider: "local",
    uri,
    label: "Job folder",
    ...(workspaceId ? { workspaceId } : {}),
    path: "jobs/2026/Oct/report",
  };
}

beforeEach(() => {
  directory = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "backup-job-workspaces-"));
  setDbPathForTests(nodePath.join(directory, "data", "orchestration.db"));
  setPlayerOneDbPathForTests(nodePath.join(directory, "1p.db"));
  workspaceRoot = nodePath.join(directory, "ws-job");
  nodeFs.mkdirSync(nodePath.join(workspaceRoot, "jobs", "2026", "Oct", "report"), { recursive: true });
  nodeFs.writeFileSync(nodePath.join(workspaceRoot, "jobs", "2026", "Oct", "report", "plan.md"), "the plan\n");
  addWorkspace("ws-job", workspaceRoot);
});

afterEach(() => {
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  nodeFs.rmSync(directory, { recursive: true, force: true });
});

function runJobExport(jobId: string): Promise<ExportRecord> {
  return new Promise((resolve, reject) => {
    startExport({
      selection: { jobs: [jobId] },
      scope: { kind: "project", projectId: DEFAULT_PROJECT_ID },
      flags: { includeDependencies: true, includeWorkspaceFiles: true, includeSecrets: false, skipOnError: true },
      actor: "tester",
      platformVersion: "test",
      onComplete: (record) => {
        if (record.status === "ready") resolve(record);
        else reject(new Error(record.error ?? "export failed"));
      },
    });
  });
}

function exportedManifest(record: ExportRecord): MasterManifest & {
  skipped?: Array<{ type: string; id: string; reason: string }>;
} {
  const exportDir = nodePath.join(dataDir(), "backups", "exports", record.id);
  const sidecar = nodeFs.readdirSync(exportDir).find((name) => name.endsWith(".master-manifest.json"));
  if (!sidecar) throw new Error("export master manifest not found");
  return JSON.parse(nodeFs.readFileSync(nodePath.join(exportDir, sidecar), "utf-8"));
}

describe("a job's Workspaces when it is backed up", () => {
  it("reads the job's Workspace refs as objects, by id or by folder, and bare ids from older rows", () => {
    addWorkspace("ws-legacy", nodePath.join(directory, "ws-legacy"));
    expect(jobWorkspaceIds(JSON.stringify([localRef("ws-job", workspaceRoot)]))).toEqual(["ws-job"]);
    // A local ref without an id names its Workspace by its folder, however spelled.
    expect(jobWorkspaceIds(JSON.stringify([localRef(undefined, `${workspaceRoot}/`)]))).toEqual(["ws-job"]);
    expect(jobWorkspaceIds(JSON.stringify(["ws-legacy"]))).toEqual(["ws-legacy"]);
    // What names no Workspace names none, never "[object Object]".
    expect(
      jobWorkspaceIds(
        JSON.stringify([
          { provider: "gdrive", uri: "gdrive://folder" },
          localRef(undefined, nodePath.join(directory, "not-a-workspace")),
          { provider: "local", uri: "" },
          null,
          7,
          [],
          "",
        ]),
      ),
    ).toEqual([]);
    expect(jobWorkspaceIds("not json")).toEqual([]);
    expect(jobWorkspaceIds('{"workspaceId":"ws-job"}')).toEqual([]);
    expect(jobWorkspaceIds(null)).toEqual([]);
  });

  it("makes the job depend on its own Workspace", async () => {
    addJob("job-1", [localRef("ws-job", workspaceRoot)]);
    expect(await jobPacker.deps("job-1", { projectIds: [DEFAULT_PROJECT_ID] })).toEqual(["workspace:ws-job"]);
  });

  it("carries the job's Workspace and its files in a selective export of the job, with nothing skipped", async () => {
    addJob("job-1", [localRef("ws-job", workspaceRoot)]);
    linkEntity("job", "job-1", DEFAULT_PROJECT_ID);
    linkEntity("workspace", "ws-job", DEFAULT_PROJECT_ID);

    const manifest = exportedManifest(await runJobExport("job-1"));

    expect(manifest.entities.map((entity) => `${entity.type}:${entity.id}`)).toEqual(
      expect.arrayContaining(["job:job-1", "workspace:ws-job"]),
    );
    expect(manifest.skipped ?? []).toEqual([]);
    expect(JSON.stringify(manifest)).not.toContain("[object Object]");
  });
});

describe("a job's Workspaces when it is restored", () => {
  it("names the target's Workspace and its folder, keeping the job's own folder in it", () => {
    const targetRoot = nodePath.join(directory, "target-ws");
    addWorkspace("ws-target", targetRoot);
    const column = JSON.stringify([localRef("ws-job", "/source/machine/workspaces/ws-job"), "ws-job"]);

    const restored = JSON.parse(
      restoredJobWorkspaces(column, {
        stagingDir: directory,
        resolution: "overwrite",
        includeSecrets: false,
        entityIdMap: { "workspace:ws-job": "ws-target" },
      }),
    ) as unknown[];

    expect(restored).toEqual([
      { provider: "local", uri: targetRoot, label: "Job folder", workspaceId: "ws-target", path: "jobs/2026/Oct/report" },
      "ws-target",
    ]);
  });

  it("finds the Workspace by its folder for a ref without an id, and maps a cloud ref's id only", () => {
    const restored = JSON.parse(
      restoredJobWorkspaces(
        JSON.stringify([localRef(undefined, workspaceRoot), { provider: "gdrive", uri: "gdrive://f", workspaceId: "ws-job" }]),
        { stagingDir: directory, resolution: "overwrite", includeSecrets: false, entityIdMap: {} },
      ),
    ) as Array<Record<string, unknown>>;
    expect(restored[0]).toMatchObject({ workspaceId: "ws-job", uri: workspaceRoot, path: "jobs/2026/Oct/report" });
    expect(restored[1]).toEqual({ provider: "gdrive", uri: "gdrive://f", workspaceId: "ws-job" });
  });

  it("never points a restored job at a folder the archive names", () => {
    // Hostile or simply foreign: a folder that is no Workspace here, by id or by path.
    const restored = JSON.parse(
      restoredJobWorkspaces(
        JSON.stringify([
          localRef("ws-gone", "/etc"),
          localRef(undefined, "/root/.ssh"),
          localRef(undefined, `${workspaceRoot}/../..`),
        ]),
        { stagingDir: directory, resolution: "overwrite", includeSecrets: false, entityIdMap: {} },
      ),
    ) as Array<Record<string, unknown>>;
    for (const ref of restored) {
      expect(ref).toMatchObject({ provider: "local", uri: "", path: "jobs/2026/Oct/report" });
      expect(ref).not.toHaveProperty("workspaceId");
    }
    // A malformed column is kept for the job store's own validation.
    expect(restoredJobWorkspaces("not json", { stagingDir: directory, resolution: "overwrite", includeSecrets: false })).toBe(
      "not json",
    );
  });
});
