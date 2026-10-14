import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closePlayerOneDb,
  setPlayerOneDbPathForTests,
} from "../../runtime/src/player-one-db/database.js";
import {
  createProjectSkill,
  deleteProjectSkillPermanently,
  getProjectSkill,
  projectSkillEntityId,
  readProjectSkillFile,
  resolveProjectSkillDirectory,
  setProjectSkillVisibility,
} from "../../runtime/src/plugin-sdk/projects.js";
import {
  addProjectFoldSource,
  createManualFoldSource,
  deleteFoldSource,
  listFoldSources,
  listProjectFoldSources,
  replaceProjectFoldSources,
  upsertFoldSource,
} from "../../runtime/src/plugin-sdk/context-sources.js";
import { closeOrchestrationDb as closeDb, orchestrationDataDir as dataDir, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests, sqlParams } from "../../runtime/src/player-one-db/orchestration-store.js";
import { listSources } from "../../runtime/src/context-sources/service.js";
import { createProject, deleteProject, getProject, linkEntity } from "player-one/plugin-sdk/projects";
import { resolveSelection } from "../../runtime/src/backup/deps.js";
import {
  registerMemorySystem,
  writeSettings,
} from "../../runtime/src/knowledge/memory-systems.js";
import { startExport } from "../../runtime/src/backup/export.js";
// The record type is the registry's; export.js imports it without re-exporting.
import type { ExportRecord } from "../../runtime/src/backup/registry.js";
import { projectSkillArchiveBase } from "../../runtime/src/backup/pack.js";
import {
  applyImport,
  createImportRecord,
  importStagingDir,
  onPartUploaded,
  planImport,
  previewImport,
} from "../../runtime/src/backup/import.js";
import { importExtractDir } from "../../runtime/src/backup/import-staging.js";

let directory: string;
let previousStateDir: string | undefined;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "backup-project-skills-"));
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = join(directory, "state");
  setDbPathForTests(join(directory, "data", "orchestration.db"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  listSources();
});

afterEach(() => {
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  if (previousStateDir === undefined) delete process.env.PLAYER_ONE_STATE_DIR;
  else process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  rmSync(directory, { recursive: true, force: true });
});

function runExport(projectId: string): Promise<ExportRecord> {
  return new Promise((resolve, reject) => {
    startExport({
      selection: { projectSkills: "all" },
      scope: { kind: "project", projectId },
      flags: {
        includeDependencies: true,
        includeWorkspaceFiles: false,
        includeSecrets: false,
      },
      actor: "tester",
      platformVersion: "test",
      onComplete: (record) => {
        if (record.status === "ready") resolve(record);
        else reject(new Error(record.error ?? "project skill export failed"));
      },
    });
  });
}

async function stageExport(record: ExportRecord): Promise<string> {
  const exportDirectory = join(dataDir(), "backups", "exports", record.id);
  const importRecord = createImportRecord("tester");
  const staging = importStagingDir(importRecord.id);
  for (const part of readdirSync(exportDirectory).filter(
    (name) => name.startsWith("export-") && name.endsWith(".zip"),
  )) {
    const destination = join(staging, part);
    copyFileSync(join(exportDirectory, part), destination);
    await onPartUploaded(importRecord.id, destination, part);
  }
  return importRecord.id;
}

describe("project skill backup schema v6", () => {
  it("does not treat a legacy Memory Space writer setting as a project-skill dependency", async () => {
    const first = createProject({ name: "First project" });
    const second = createProject({ name: "Second project" });
    const skillName = "memory-style-project-notes";
    const skillBody = (label: string) =>
      `---\nname: ${skillName}\ndescription: ${label}\n---\n\n# ${label}\n`;
    const firstSkill = { projectId: first.id, library: "skills" as const, name: skillName };
    const secondSkill = { projectId: second.id, library: "skills" as const, name: skillName };
    await createProjectSkill({
      ...firstSkill,
      files: [{ filePath: "SKILL.md", content: skillBody("First writer") }],
    });
    await createProjectSkill({
      ...secondSkill,
      files: [{ filePath: "SKILL.md", content: skillBody("Second writer") }],
    });

    const workspaceRoot = join(directory, "workspace");
    const memoryRoot = join(workspaceRoot, "memories", "project-notes");
    mkdirSync(join(memoryRoot, "system"), { recursive: true });
    writeFileSync(join(memoryRoot, "README.md"), "# Project notes\n");
    writeFileSync(join(memoryRoot, "READ.md"), "Read project notes.\n");
    writeFileSync(join(memoryRoot, "WRITE.md"), "Write project notes.\n");
    writeFileSync(join(memoryRoot, "system", "access.json"), JSON.stringify({
      audience: "internal",
      owners: ["main"],
      agents: { "*": { r: true, w: true, s: true } },
    }));
    writeSettings(memoryRoot, {
      sleep: { threshold_files: 10, threshold_minutes: 60, enabled: true },
      memory_write_skill: skillName,
      zones: null,
      // See the note in backup-memory-contact-roundtrip: without these the
      // fixture only ever exercises the shared-space path.
      space_kind: "shared",
      owner_agent_id: null,
    });
    const now = new Date().toISOString();
    getDb().prepare(
      `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
    ).run(...sqlParams(
      "workspace-project-notes",
      "project-notes",
      "Project notes",
      null,
      workspaceRoot,
      now,
      now,
    ));
    registerMemorySystem({
      slug: "project-notes",
      workspace_path: workspaceRoot,
      system_root: memoryRoot,
    });
    linkEntity("memory", "project-notes", first.id);
    linkEntity("memory", "project-notes", second.id);

    const firstOnly = await resolveSelection(
      { memorySystems: ["project-notes"] },
      true,
      { projectIds: [first.id] },
    );
    const firstOnlyIds = firstOnly.map((entity) => `${entity.type}:${entity.id}`);
    expect(firstOnlyIds).toEqual(expect.arrayContaining([
      "workspace:workspace-project-notes",
      "memorySystem:project-notes",
    ]));
    expect(firstOnlyIds.filter((id) => id.startsWith("projectSkill:"))).toEqual([]);

    const both = await resolveSelection(
      { memorySystems: ["project-notes"] },
      true,
      { projectIds: [first.id, second.id] },
    );
    const bothIds = both.map((entity) => `${entity.type}:${entity.id}`);
    expect(bothIds).toEqual(expect.arrayContaining([
      "workspace:workspace-project-notes",
      "memorySystem:project-notes",
    ]));
    expect(bothIds.filter((id) => id.startsWith("projectSkill:"))).toEqual([]);
  });

  it("restores the project before its complete skill bundle and visibility", async () => {
    const project = createProject({ name: "Portable project" });
    const ref = { projectId: project.id, library: "skills" as const, name: "client-process" };
    await createProjectSkill({
      ...ref,
      files: [
        {
          filePath: "SKILL.md",
          content: "---\nname: client-process\ndescription: Project process.\n---\n\n# Client process\n",
        },
        { filePath: "NOTES.md", content: "- Keep the project-specific hand-off.\n" },
        { filePath: "references/checklist.md", content: "# Checklist\n\n- Confirm scope\n" },
      ],
    });
    await setProjectSkillVisibility({
      projectId: project.id,
      name: ref.name,
      visibility: "force",
    });

    const exported = await runExport(project.id);
    const importId = await stageExport(exported);
    const preview = await previewImport(importId);
    expect(preview.schemaVersion).toBe(7);
    expect(preview.entities).toContainEqual(expect.objectContaining({
      type: "projectSkill",
      id: projectSkillEntityId(ref),
      action: "collision",
    }));

    await deleteProjectSkillPermanently(ref);
    deleteProject(project.id);
    expect(getProject(project.id)).toBeNull();

    const result = await applyImport(importId, { perEntity: {}, missingDeps: "abort" });
    expect(result.applied).toBe(1);
    expect(getProject(project.id)?.name).toBe("Portable project");
    expect(await getProjectSkill(ref)).toEqual(expect.objectContaining({ visibility: "force" }));
    expect((await readProjectSkillFile({ ...ref, filePath: "SKILL.md" })).toString("utf8"))
      .toContain("# Client process");
    expect((await readProjectSkillFile({ ...ref, filePath: "references/checklist.md" })).toString("utf8"))
      .toContain("Confirm scope");
  });

  it("round-trips direct Fold connection intent by UUID without credentials or link replacement", async () => {
    const sourceProject = createProject({ name: "Portable connection project" });
    const sourceRef = {
      projectId: sourceProject.id,
      library: "skills" as const,
      name: "portable-connection-skill",
    };
    await createProjectSkill({
      ...sourceRef,
      files: [{
        filePath: "SKILL.md",
        content: "---\nname: portable-connection-skill\ndescription: Portable fixture.\n---\n",
      }],
    });
    const foldProjectId = "11111111-1111-4111-8111-111111111111";
    createManualFoldSource({
      id: "origin-local-source-id",
      name: "Portable knowledge",
      endpointUrl: "https://origin.fold.invalid",
      foldProjectId,
      config: {
        slug: "portable-knowledge",
        url: "https://origin.fold.invalid",
        rootPath: "C:/private/origin",
        tokenVar: "ORIGIN_FOLD_TOKEN",
      },
    });
    addProjectFoldSource(sourceProject.id, "origin-local-source-id", 7);

    const importId = await stageExport(await runExport(sourceProject.id));
    const preview = await previewImport(importId);
    expect(preview.schemaVersion).toBe(7);
    const manifestText = readFileSync(
      join(importStagingDir(importId), "manifest.json"),
      "utf8",
    );
    const manifest = JSON.parse(manifestText) as {
      foldSourceConnections: Array<Record<string, unknown>>;
    };
    expect(manifest.foldSourceConnections).toEqual([{
      sourceProjectId: sourceProject.id,
      foldProjectId,
      foldProjectSlug: "portable-knowledge",
      sourceName: "Portable knowledge",
      priority: 7,
    }]);
    expect(manifestText).not.toContain("origin-local-source-id");
    expect(manifestText).not.toContain("origin.fold.invalid");
    expect(manifestText).not.toContain("private/origin");
    expect(manifestText).not.toContain("ORIGIN_FOLD_TOKEN");

    await deleteProjectSkillPermanently(sourceRef);
    deleteProject(sourceProject.id);
    deleteFoldSource("origin-local-source-id");

    const targetProject = createProject({ name: "Mapped target project" });
    createManualFoldSource({
      id: "existing-target-source",
      name: "Existing target knowledge",
      endpointUrl: "https://existing.fold.invalid",
      foldProjectId: "22222222-2222-4222-8222-222222222222",
      config: {
        projectId: "22222222-2222-4222-8222-222222222222",
        slug: "existing-target",
      },
    });
    createManualFoldSource({
      id: "target-local-match",
      name: "Locally discovered match",
      endpointUrl: "https://target.fold.invalid",
      foldProjectId,
      config: {
        slug: "renamed-on-target",
        url: "https://target.fold.invalid",
        tokenVar: "TARGET_FOLD_TOKEN",
      },
    });
    upsertFoldSource({
      id: "derived-target-match",
      name: "Memory-derived match",
      endpointUrl: "https://derived.fold.invalid",
      foldProjectId,
      config: {
        slug: "derived-target-match",
        url: "https://derived.fold.invalid",
      },
    });
    addProjectFoldSource(targetProject.id, "existing-target-source", 11);
    const existingConnection = listProjectFoldSources(targetProject.id)[0]!;
    const resolution = {
      perEntity: {},
      missingDeps: "abort" as const,
      projectIdMap: { [sourceProject.id]: targetProject.id },
    };
    const plan = planImport(importId, resolution)!;
    expect(plan.foldSourceConnections).toEqual([expect.objectContaining({
      sourceProjectId: sourceProject.id,
      targetProjectId: targetProject.id,
      targetSourceId: "target-local-match",
      foldProjectId,
      priority: 7,
    })]);

    await applyImport(importId, { ...resolution, expectedPlan: plan });

    expect(listProjectFoldSources(targetProject.id)).toEqual([
      { ...existingConnection, priority: 11 },
      expect.objectContaining({
        projectId: targetProject.id,
        sourceId: "target-local-match",
        priority: 7,
      }),
    ]);
    expect(listFoldSources().map((source) => source.id)).toEqual([
      "existing-target-source",
      "target-local-match",
      "derived-target-match",
    ]);
    expect(await getProjectSkill({ ...sourceRef, projectId: targetProject.id })).not.toBeNull();
  });

  it("rechecks a planned Fold target before import writes a direct project edge", async () => {
    const sourceProject = createProject({ name: "Source race project" });
    const sourceRef = {
      projectId: sourceProject.id,
      library: "skills" as const,
      name: "source-race-skill",
    };
    await createProjectSkill({
      ...sourceRef,
      files: [{
        filePath: "SKILL.md",
        content: "---\nname: source-race-skill\ndescription: Race fixture.\n---\n",
      }],
    });
    const foldProjectId = "44444444-4444-4444-8444-444444444444";
    createManualFoldSource({
      id: "race-origin-source",
      name: "Race origin",
      endpointUrl: "https://race-origin.invalid",
      foldProjectId,
      config: { slug: "race-origin" },
    });
    addProjectFoldSource(sourceProject.id, "race-origin-source", 4);
    const importId = await stageExport(await runExport(sourceProject.id));
    await previewImport(importId);

    await deleteProjectSkillPermanently(sourceRef);
    deleteProject(sourceProject.id);
    deleteFoldSource("race-origin-source");

    const targetProject = createProject({ name: "Target race project" });
    createManualFoldSource({
      id: "race-target-source",
      name: "Race target",
      endpointUrl: "https://race-target.invalid",
      foldProjectId,
      config: { slug: "race-target" },
    });
    const resolution = {
      perEntity: {},
      missingDeps: "abort" as const,
      projectIdMap: { [sourceProject.id]: targetProject.id },
    };
    const plan = planImport(importId, resolution)!;
    expect(plan.foldSourceConnections).toEqual([
      expect.objectContaining({ targetSourceId: "race-target-source" }),
    ]);

    const now = new Date().toISOString();
    getDb().prepare(`INSERT INTO workspaces (
      id, slug, name, description, localPath, isDefault, createdAt, updatedAt,
      kind, foldProjectId
    ) VALUES (?, ?, ?, NULL, ?, 0, ?, ?, 'workspace', ?)`)
      .run(
        "race-workspace",
        "race-workspace",
        "Race Workspace",
        join(directory, "race-workspace"),
        now,
        now,
        foldProjectId,
      );

    await expect(
      applyImport(importId, { ...resolution, expectedPlan: plan }),
    ).rejects.toThrow("import target changed after review");
    expect(listProjectFoldSources(targetProject.id)).toEqual([]);
  });

  it("rolls back project creation and earlier skill writes when a later bundle fails", async () => {
    const project = createProject({ name: "Rollback project" });
    const first = { projectId: project.id, library: "skills" as const, name: "alpha-process" };
    const second = { projectId: project.id, library: "skills" as const, name: "omega-process" };
    for (const ref of [first, second]) {
      await createProjectSkill({
        ...ref,
        files: [{
          filePath: "SKILL.md",
          content: `---\nname: ${ref.name}\ndescription: Rollback fixture.\n---\n\n# ${ref.name}\n`,
        }],
      });
    }
    const firstDirectory = resolveProjectSkillDirectory(first);
    const secondDirectory = resolveProjectSkillDirectory(second);

    const importId = await stageExport(await runExport(project.id));
    await previewImport(importId);
    writeFileSync(
      join(importExtractDir(importId), projectSkillArchiveBase(second), "attack.js"),
      'const value = eval("unsafe");\n',
    );
    await deleteProjectSkillPermanently(first);
    await deleteProjectSkillPermanently(second);
    deleteProject(project.id);
    const retainedProject = createProject({ name: "Retained target project" });
    createManualFoldSource({
      id: "fold-retained",
      name: "Retained context",
      endpointUrl: "https://fold.invalid",
      foldProjectId: "33333333-3333-4333-8333-333333333333",
      config: { tokenVar: "FOLD_TOKEN", url: "https://fold.invalid" },
    });
    replaceProjectFoldSources(retainedProject.id, ["fold-retained"]);
    const retainedConnections = listProjectFoldSources(retainedProject.id);

    await expect(applyImport(importId, { perEntity: {}, missingDeps: "abort" }))
      .rejects.toThrow("project_skill_security_scan_failed");
    expect(getProject(project.id)).toBeNull();
    expect(existsSync(firstDirectory)).toBe(false);
    expect(existsSync(secondDirectory)).toBe(false);
    expect(listProjectFoldSources(retainedProject.id)).toEqual(retainedConnections);
  });
});
