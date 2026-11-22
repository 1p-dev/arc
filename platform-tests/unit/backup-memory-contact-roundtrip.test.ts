import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as nodeFs from "node:fs";
import { createRequire } from "node:module";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";

import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { closeOrchestrationDb as closeDb, orchestrationDataDir as dataDir, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests, sqlParams } from "../../runtime/src/player-one-db/orchestration-store.js";
import { startExport } from "../../runtime/src/backup/export.js";
// The record type is the registry's; export.js imports it without re-exporting.
import type { ExportRecord } from "../../runtime/src/backup/registry.js";
import {
  applyImport,
  createImportRecord,
  importStagingDir,
  onPartUploaded,
  planImport,
  previewImport,
} from "../../runtime/src/backup/import.js";
import { importExtractDir } from "../../runtime/src/backup/import-staging.js";
import type { MasterManifest } from "../../runtime/src/backup/manifest.js";
import {
  getMemorySystem,
  registerMemorySystem,
  writeSettings,
} from "../../runtime/src/knowledge/memory-systems.js";
import {
  addChannel,
  createContact,
  createContactList,
  getContactList,
  listAllContacts,
} from "../../runtime/src/flowdown/runtime/contacts.js";
import {
  DEFAULT_PROJECT_ID,
  bulkMembership,
  deleteLinksForEntity,
  getGlobalLink,
  getProjectLink,
  linkEntity,
  setGlobalLink,
  setProjectLink,
} from "player-one/plugin-sdk/projects";
import {
  configureScheduledTaskAdapter,
  type PortableScheduledTask,
} from "../../runtime/src/backup/scheduled-task-adapter.js";
import { memorySystemApplier, scheduledTaskApplier } from "../../runtime/src/backup/apply.js";
import { memorySpaceTargetRoot } from "../../runtime/src/backup/apply-knowledge.js";
import { flowArchiveSegment } from "../../runtime/src/backup/pack.js";
import {
  configureProjectAvatarStorage,
  installProjectAvatarImage,
  readProjectAvatarImage,
} from "../../runtime/src/projects/avatars.js";

/**
 * A real, small WebP: a project's picture is decoded and written again when it is installed, so a made-up header is
 * refused. What the backup carries is the stored picture, read back with `storedProjectWebp`. `sharp` is the
 * runtime's dependency, so it is resolved from the runtime's own manifest.
 */
let PROJECT_WEBP: Buffer;

beforeAll(async () => {
  const sharp = createRequire(new URL("../../runtime/package.json", import.meta.url))("sharp") as (input: {
    create: { width: number; height: number; channels: 3; background: string };
  }) => { webp(): { toBuffer(): Promise<Buffer> } };
  PROJECT_WEBP = await sharp({ create: { width: 32, height: 32, channels: 3, background: "#4f46e5" } }).webp().toBuffer();
});

async function storedProjectWebp(): Promise<Buffer> {
  const stored = await readProjectAvatarImage(DEFAULT_PROJECT_ID);
  if (!stored) throw new Error("the project picture was not stored");
  return stored;
}

let directory = "";
let workspaceRoot = "";
let memoryRoot = "";
let scheduledTasks: Map<string, PortableScheduledTask>;

beforeEach(() => {
  directory = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "backup-memory-contact-"));
  setDbPathForTests(nodePath.join(directory, "data", "orchestration.db"));
  setPlayerOneDbPathForTests(nodePath.join(directory, "1p.db"));
  configureProjectAvatarStorage(directory);
  scheduledTasks = new Map([
    ["task-research", {
      id: "task-research",
      name: "Research reminder",
      enabled: true,
      schedule: { kind: "cron", expr: "0 9 * * 1" },
      sessionTarget: "main",
      wakeMode: "now",
      payload: { kind: "systemEvent", text: "Review research" },
      delivery: { mode: "announce", channel: "telegram", accountId: "source-account" },
      createdAtMs: 1,
      updatedAtMs: 2,
      state: { nextRunAtMs: 999, attemptCount: 3 },
    }],
  ]);
  configureScheduledTaskAdapter({
    list: async () => [...scheduledTasks.values()],
    getJob: (id) => scheduledTasks.get(id),
    restorePortable: async (job) => {
      const restored = structuredClone(job);
      scheduledTasks.set(job.id, restored);
      return restored;
    },
    remove: async (id) => ({ removed: scheduledTasks.delete(id) }),
  });
  workspaceRoot = nodePath.join(directory, "workspace");
  memoryRoot = nodePath.join(workspaceRoot, "memories", "research");
  nodeFs.mkdirSync(nodePath.join(memoryRoot, "system"), { recursive: true });
  nodeFs.mkdirSync(nodePath.join(memoryRoot, "memory", "concepts"), { recursive: true });
  nodeFs.mkdirSync(nodePath.join(memoryRoot, ".cache"), { recursive: true });
  nodeFs.writeFileSync(nodePath.join(memoryRoot, "README.md"), "# Research\n\n## Summary\nPortable memory.\n");
  nodeFs.writeFileSync(nodePath.join(memoryRoot, "READ.md"), "Read carefully.\n");
  nodeFs.writeFileSync(nodePath.join(memoryRoot, "WRITE.md"), "Write carefully.\n");
  nodeFs.writeFileSync(
    nodePath.join(memoryRoot, "system", "access.json"),
    JSON.stringify({
      audience: "internal",
      owners: ["main"],
      agents: {
        "*": { r: false, w: false, s: false },
        main: { r: true, w: true, s: true },
      },
    }),
  );
  nodeFs.writeFileSync(nodePath.join(memoryRoot, "memory", "concepts", "portable.md"), "durable\n");
  nodeFs.writeFileSync(nodePath.join(memoryRoot, ".cache", "index.bin"), "transient\n");
  writeSettings(memoryRoot, {
    sleep: { threshold_files: 7, threshold_minutes: 45, enabled: true },
    memory_write_skill: "memory-style-research",
    zones: null,
    // Required since Memory Spaces gained an owner: memory-space-provider
    // branches on `space_kind === "agent" && owner_agent_id`, so a fixture
    // without them silently exercises only the shared-space path.
    space_kind: "shared",
    owner_agent_id: null,
  });

  const now = new Date().toISOString();
  getDb().prepare(
    `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
  ).run(...sqlParams("workspace-research", "research", "Research", null, workspaceRoot, now, now));
  linkEntity("workspace", "workspace-research", DEFAULT_PROJECT_ID);
  registerMemorySystem({
    slug: "research",
    workspace_path: workspaceRoot,
    system_root: memoryRoot,
    fold_project: "source-fold-project",
    fold_project_id: "fold-project-id",
    fold_endpoint_url: "https://fold.invalid",
    fold_token_var: "FOLD_TOKEN",
  });
  setProjectLink({
    projectId: DEFAULT_PROJECT_ID,
    entityType: "memory",
    entityId: "research",
    access: "manage",
  });
  setGlobalLink({ entityType: "memory", entityId: "research", access: "manage" });

  createContactList({ id: "list-research", name: "Research contacts" });
  createContact({
    id: "contact-alice",
    listId: "list-research",
    displayName: "Alice",
    kind: "external",
    tags: ["research"],
  });
  addChannel({
    id: "channel-alice-email",
    contactId: "contact-alice",
    channel: "email",
    address: "alice@example.invalid", // pii-ok (test fixture)
    account: "target-owned-account",
    verified: true,
  });
  linkEntity("scheduled_task", "task-research", DEFAULT_PROJECT_ID);
});

afterEach(() => {
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  configureScheduledTaskAdapter(null);
  nodeFs.rmSync(directory, { recursive: true, force: true });
});

function runExport(
  selection: Parameters<typeof startExport>[0]["selection"] = {
    memorySystems: ["research"],
    contactLists: ["list-research"],
    scheduledTasks: ["task-research"],
  },
): Promise<ExportRecord> {
  return new Promise((resolve, reject) => {
    startExport({
      selection,
      scope: { kind: "project", projectId: DEFAULT_PROJECT_ID },
      flags: {
        includeDependencies: true,
        includeWorkspaceFiles: false,
        includeSecrets: false,
      },
      actor: "tester",
      platformVersion: "test",
      onComplete: (record) => {
        if (record.status === "ready") resolve(record);
        else reject(new Error(record.error ?? "export failed"));
      },
    });
  });
}

async function stageExport(record: ExportRecord): Promise<{
  importId: string;
  staging: string;
}> {
  const exportDir = nodePath.join(dataDir(), "backups", "exports", record.id);
  const importRecord = createImportRecord("tester");
  const staging = importStagingDir(importRecord.id);
  for (const part of nodeFs.readdirSync(exportDir).filter((name) => name.endsWith(".zip"))) {
    const target = nodePath.join(staging, part);
    nodeFs.copyFileSync(nodePath.join(exportDir, part), target);
    await onPartUploaded(importRecord.id, target, part);
  }
  return { importId: importRecord.id, staging };
}

function installStagedManifest(
  record: ExportRecord,
  staging: string,
  transform: (manifest: MasterManifest) => void,
): void {
  const exportDir = nodePath.join(dataDir(), "backups", "exports", record.id);
  const sidecar = nodeFs.readdirSync(exportDir).find((name) =>
    name.endsWith(".master-manifest.json")
  );
  if (!sidecar) throw new Error("export master manifest not found");
  const manifest = JSON.parse(
    nodeFs.readFileSync(nodePath.join(exportDir, sidecar), "utf-8"),
  ) as MasterManifest;
  transform(manifest);
  // A staged sidecar is authoritative. This models an older producer while
  // retaining the real exported ZIP payload and checksums.
  nodeFs.writeFileSync(
    nodePath.join(staging, sidecar),
    JSON.stringify(manifest, null, 2),
  );
}

describe("Memory Space and contact-list backup", () => {
  it("round-trips portable content, disconnects Fold, and restores project links", async () => {
    await installProjectAvatarImage(DEFAULT_PROJECT_ID, PROJECT_WEBP);
    const record = await runExport();
    const { importId, staging } = await stageExport(record);

    getDb().prepare("DELETE FROM memory_systems WHERE slug = ?").run("research");
    getDb().prepare("DELETE FROM contact_channels WHERE listId = ?").run("list-research");
    getDb().prepare("DELETE FROM contacts WHERE listId = ?").run("list-research");
    getDb().prepare("DELETE FROM contact_lists WHERE id = ?").run("list-research");
    createContactList({ id: "list-other", name: "Other contacts" });
    createContact({
      id: "contact-alice",
      listId: "list-other",
      displayName: "Different Alice",
      kind: "external",
    });
    addChannel({
      id: "channel-alice-email",
      contactId: "contact-alice",
      channel: "email",
      address: "different@example.invalid", // pii-ok (test fixture)
    });
    deleteLinksForEntity("memory", "research");
    deleteLinksForEntity("contact_list", "list-research");
    deleteLinksForEntity("scheduled_task", "task-research");
    scheduledTasks.delete("task-research");
    nodeFs.rmSync(memoryRoot, { recursive: true, force: true });
    const targetWorkspaceRoot = nodePath.join(directory, "target-workspace");
    nodeFs.mkdirSync(targetWorkspaceRoot, { recursive: true });
    getDb().prepare("UPDATE workspaces SET localPath = ? WHERE id = ?")
      .run(...sqlParams(targetWorkspaceRoot, "workspace-research"));

    const diff = await previewImport(importId);
    expect(diff.schemaVersion).toBe(7);
    expect(diff.projectMappings).toEqual([
      expect.objectContaining({
        sourceProjectId: DEFAULT_PROJECT_ID,
        targetProjectId: DEFAULT_PROJECT_ID,
        status: "automatic",
      }),
    ]);
    expect(diff.entities.map((entity) => entity.type)).toEqual(
      expect.arrayContaining(["workspace", "memorySystem", "contactList"]),
    );
    expect(nodeFs.existsSync(nodePath.join(importExtractDir(importId), "memorySystems"))).toBe(true);
    const manifest = JSON.parse(
      nodeFs.readFileSync(nodePath.join(staging, "manifest.json"), "utf-8"),
    ) as {
      projects: Array<{
        sourceId: string;
        avatar?: { kind: string };
        avatarAsset?: { path: string; bytes: number; sha256: string };
      }>;
      memberships: Array<{ entityType: string; sourceEntityId: string; access?: string }>;
      globalLinks: Array<{ entityType: string; sourceEntityId: string; access: string }>;
    };
    const exportedProject = manifest.projects.find(
      (candidate) => candidate.sourceId === DEFAULT_PROJECT_ID,
    );
    expect(exportedProject).toMatchObject({
      avatar: { kind: "image" },
      avatarAsset: { bytes: (await storedProjectWebp()).length },
    });
    expect(manifest.memberships).toContainEqual(
      expect.objectContaining({ entityType: "memory", sourceEntityId: "research", access: "manage" }),
    );
    expect(manifest.globalLinks).toEqual([
      { entityType: "memory", sourceEntityId: "research", access: "manage" },
    ]);
    expect(nodeFs.readFileSync(
      nodePath.join(importExtractDir(importId), exportedProject!.avatarAsset!.path),
    )).toEqual(await storedProjectWebp());
    expect(nodeFs.readFileSync(nodePath.join(staging, "manifest.json"), "utf-8"))
      .not.toContain("FOLD_TOKEN");
    expect(nodeFs.readFileSync(
      nodePath.join(importExtractDir(importId), "contactLists", flowArchiveSegment("list-research"), "bundle.json"),
      "utf-8",
    )).not.toContain("target-owned-account");

    const result = await applyImport(importId, { perEntity: {}, missingDeps: "abort" });
    expect(result.applied).toBeGreaterThanOrEqual(2);
    const restoredMemoryRoot = nodePath.join(targetWorkspaceRoot, "memories", "research");
    const restoredPortable = nodePath.join(restoredMemoryRoot, "memory", "concepts", "portable.md");
    expect(nodeFs.readFileSync(restoredPortable, "utf-8")).toBe("durable\n");
    if (process.platform !== "win32") {
      // Fold reads the Space from its own container: a file that kept the staging's 0o600 was listed but never read.
      expect(nodeFs.statSync(restoredPortable).mode & 0o777).toBe(0o644);
    }
    expect(nodeFs.existsSync(nodePath.join(restoredMemoryRoot, ".cache", "index.bin"))).toBe(false);
    expect(getMemorySystem("research")).toMatchObject({
      fold_project: null,
      fold_project_id: null,
      fold_endpoint_url: null,
      fold_token_var: null,
      threshold_files: 7,
      threshold_minutes: 45,
    });
    expect(getContactList("list-research")?.name).toBe("Research contacts");
    expect(listAllContacts({ listId: "list-research" })).toEqual([
      expect.objectContaining({
        displayName: "Alice",
        channels: [expect.objectContaining({
          address: "alice@example.invalid", // pii-ok (test fixture)
          account: null,
        })],
      }),
    ]);
    expect(listAllContacts({ listId: "list-research" })[0]?.id).not.toBe("contact-alice");
    expect(listAllContacts({ listId: "list-research" })[0]?.channels[0]?.id)
      .not.toBe("channel-alice-email");
    // The archive names the space by its slug; on this instance its links name it by its registry id, its memory_id.
    const research = getMemorySystem("research")!.memory_id;
    expect(bulkMembership("memory")[research]).toEqual([DEFAULT_PROJECT_ID]);
    expect(getProjectLink(DEFAULT_PROJECT_ID, "memory", research)?.access).toBe("manage");
    expect(getGlobalLink("memory", research)?.access).toBe("manage");
    expect(bulkMembership("contact_list")["list-research"]).toEqual([DEFAULT_PROJECT_ID]);
    expect(scheduledTasks.get("task-research")).toMatchObject({
      enabled: false,
      delivery: { mode: "announce", channel: "telegram" },
      state: { attemptCount: 3 },
    });
    expect(JSON.stringify(scheduledTasks.get("task-research"))).not.toContain("source-account");
    expect(bulkMembership("scheduled_task")["task-research"]).toEqual([DEFAULT_PROJECT_ID]);
  });

  it("rejects an archive (V7 today) which grants Global access to an unsupported resource type", async () => {
    const record = await runExport();
    const { importId, staging } = await stageExport(record);
    installStagedManifest(record, staging, (manifest) => {
      manifest.globalLinks = [
        {
          entityType: "scheduled_task" as never,
          sourceEntityId: "task-research",
          access: "use",
        },
      ];
    });

    await expect(previewImport(importId)).rejects.toThrow(
      "invalid V7 project link policy section",
    );
  });

  it("rejects a V5 Global link when Memory metadata identifies a primary agent space", async () => {
    const record = await runExport();
    const { importId } = await stageExport(record);
    await previewImport(importId);
    const metadataPath = nodePath.join(
      importExtractDir(importId),
      "memorySystems",
      flowArchiveSegment("research"),
      "metadata.json",
    );
    const metadata = JSON.parse(nodeFs.readFileSync(metadataPath, "utf-8")) as Record<
      string,
      unknown
    >;
    metadata.spaceKind = "agent";
    metadata.ownerAgentId = "main";
    nodeFs.writeFileSync(metadataPath, JSON.stringify(metadata, null, 2));

    await expect(
      applyImport(importId, { perEntity: {}, missingDeps: "abort" }),
    ).rejects.toThrow(
      "invalid global link target: research",
    );
  });

  it("imports a staged V4 archive and defaults legacy project links to use", async () => {
    const record = await runExport();
    const { importId, staging } = await stageExport(record);
    installStagedManifest(record, staging, (manifest) => {
      manifest.schemaVersion = 4;
      for (const membership of manifest.memberships ?? []) delete membership.access;
      delete manifest.globalLinks;
    });

    getDb().prepare("DELETE FROM memory_systems WHERE slug = ?").run("research");
    deleteLinksForEntity("memory", "research");

    const diff = await previewImport(importId);
    expect(diff).toMatchObject({
      schemaVersion: 4,
      schemaVersionOk: true,
      requiresTargetProject: false,
    });
    const resolution = { perEntity: {}, missingDeps: "abort" as const };
    const plan = planImport(importId, resolution);
    expect(plan).not.toBeNull();
    expect(plan!.memberships).toContainEqual(expect.objectContaining({
      sourceProjectId: DEFAULT_PROJECT_ID,
      targetProjectId: DEFAULT_PROJECT_ID,
      entityType: "memory",
      sourceEntityId: "research",
      targetEntityId: "research",
      access: "use",
    }));

    await applyImport(importId, { ...resolution, expectedPlan: plan! });

    expect(getMemorySystem("research")).not.toBeNull();
    // An older archive's links, by slug, are brought forward to the space's registry id.
    const research = getMemorySystem("research")!.memory_id;
    expect(getProjectLink(DEFAULT_PROJECT_ID, "memory", research)?.access).toBe("use");
    expect(getProjectLink(DEFAULT_PROJECT_ID, "memory", "research")).toBeNull();
    expect(getGlobalLink("memory", research)).toBeNull();
  });

  it("imports a staged V1 archive into an explicit project with use access", async () => {
    const record = await runExport();
    const { importId, staging } = await stageExport(record);
    installStagedManifest(record, staging, (manifest) => {
      manifest.schemaVersion = 1;
      delete manifest.scope;
      delete manifest.projects;
      delete manifest.memberships;
      delete manifest.foldSourceConnections;
      delete manifest.globalLinks;
    });
    deleteLinksForEntity("workspace", "workspace-research");

    const diff = await previewImport(importId);
    expect(diff).toMatchObject({
      schemaVersion: 1,
      schemaVersionOk: true,
      requiresTargetProject: true,
      projectMappings: [],
    });
    const resolution = {
      perEntity: {},
      missingDeps: "abort" as const,
      targetProjectId: DEFAULT_PROJECT_ID,
    };
    expect(planImport(importId, resolution)).toBeNull();

    await applyImport(importId, resolution);

    expect(getProjectLink(DEFAULT_PROJECT_ID, "workspace", "workspace-research")?.access)
      .toBe("use");
  });

  it("rewrites scheduled-task identity, agent and persistent session targets", async () => {
    const sourceId = "source-task";
    const stagingDir = nodePath.join(directory, "scheduled-stage");
    const taskDir = nodePath.join(stagingDir, "scheduledTasks", flowArchiveSegment(sourceId));
    nodeFs.mkdirSync(taskDir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(taskDir, "task.json"), JSON.stringify({
      job: {
        id: sourceId,
        name: "Mapped task",
        agentId: "source-agent",
        sessionTarget: "session:source-session",
        enabled: true,
      },
      requiresDeliveryReconnect: false,
    }));

    await scheduledTaskApplier.apply({
      type: "scheduledTask",
      id: sourceId,
      name: "Mapped task",
      path: `scheduledTasks/${flowArchiveSegment(sourceId)}/task.json`,
      sha256: "",
      bytes: 0,
      deps: ["agent:source-agent"],
      partNumber: 1,
      addedBy: "selection",
    }, {
      stagingDir,
      resolution: "overwrite",
      includeSecrets: false,
      targetId: "target-task",
      entityIdMap: {
        "agent:source-agent": "target-agent",
        "chat:source-session": "target-session",
      },
    });

    expect(scheduledTasks.get("source-task")).toBeUndefined();
    expect(scheduledTasks.get("target-task")).toMatchObject({
      id: "target-task",
      agentId: "target-agent",
      sessionTarget: "session:target-session",
    });
  });

  it("rewrites Memory Space access rows to mapped agent ids", async () => {
    const slug = "mapped-access";
    const stagingDir = nodePath.join(directory, "memory-stage");
    const segment = flowArchiveSegment(slug);
    const memoryFilesDir = nodePath.join(stagingDir, "memorySystems", segment, "files");
    const filesDir = nodePath.join(memoryFilesDir, "system");
    nodeFs.mkdirSync(filesDir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(memoryFilesDir, "README.md"), "# Mapped access\n");
    nodeFs.writeFileSync(nodePath.join(memoryFilesDir, "READ.md"), "Read.\n");
    nodeFs.writeFileSync(nodePath.join(memoryFilesDir, "WRITE.md"), "Write.\n");
    nodeFs.writeFileSync(
      nodePath.join(stagingDir, "memorySystems", segment, "metadata.json"),
      JSON.stringify({
        slug,
        workspaceId: "workspace-research",
        rootRelativeToWorkspace: "memories/mapped-access",
        isLegacyEngram: false,
      }),
    );
    nodeFs.writeFileSync(nodePath.join(filesDir, "access.json"), JSON.stringify({
      audience: "internal",
      owners: ["source-agent"],
      agents: {
        "*": { r: false, w: false, s: false },
        "source-agent": { r: true, w: true, s: true },
      },
    }));

    await memorySystemApplier.apply({
      type: "memorySystem",
      id: slug,
      name: "Mapped access",
      path: `memorySystems/${segment}/metadata.json`,
      sha256: "",
      bytes: 0,
      deps: ["workspace:workspace-research"],
      partNumber: 1,
      addedBy: "selection",
    }, {
      stagingDir,
      resolution: "overwrite",
      includeSecrets: false,
      entityIdMap: { "agent:source-agent": "target-agent" },
    });

    const access = JSON.parse(nodeFs.readFileSync(
      nodePath.join(workspaceRoot, "memories", "mapped-access", "system", "access.json"),
      "utf-8",
    )) as { owners: string[]; agents: Record<string, unknown> };
    expect(access.owners).toEqual(["target-agent"]);
    expect(access.agents).toHaveProperty("target-agent");
    expect(access.agents).not.toHaveProperty("source-agent");
  });

  it("round-trips a Space whose folder is its Workspace, as the core agents' own Memory is", async () => {
    // `coordinator-mem` and `general-mem`: the Space's root IS its Workspace
    // folder, so its root relative to the Workspace is "". The packer read ""
    // as outside the Workspace and left both out of every backup.
    const coreRoot = nodePath.join(directory, "core-mem");
    nodeFs.mkdirSync(nodePath.join(coreRoot, "memory", "concepts"), { recursive: true });
    nodeFs.mkdirSync(nodePath.join(coreRoot, ".cache"), { recursive: true });
    nodeFs.writeFileSync(nodePath.join(coreRoot, "README.md"), "# Core\n\n## Summary\nThe agent's own memory.\n");
    nodeFs.writeFileSync(nodePath.join(coreRoot, "READ.md"), "Read.\n");
    nodeFs.writeFileSync(nodePath.join(coreRoot, "WRITE.md"), "Write.\n");
    nodeFs.writeFileSync(nodePath.join(coreRoot, "memory", "concepts", "core.md"), "remembered\n");
    nodeFs.mkdirSync(nodePath.join(coreRoot, "system"), { recursive: true });
    nodeFs.writeFileSync(
      nodePath.join(coreRoot, "system", "access.json"),
      JSON.stringify({ audience: "internal", owners: ["main"], agents: { "*": { r: false, w: false, s: false }, main: { r: true, w: true, s: true } } }),
    );
    nodeFs.writeFileSync(nodePath.join(coreRoot, ".cache", "index.bin"), "transient\n");
    writeSettings(coreRoot, {
      sleep: { threshold_files: 3, threshold_minutes: 30, enabled: true },
      memory_write_skill: null,
      zones: null,
      space_kind: "shared",
      owner_agent_id: null,
    });
    const now = new Date().toISOString();
    getDb().prepare(
      `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
    ).run(...sqlParams("workspace-core-mem", "core-mem", "Core memory", null, coreRoot, now, now));
    linkEntity("workspace", "workspace-core-mem", DEFAULT_PROJECT_ID);
    registerMemorySystem({
      slug: "core-mem",
      workspace_path: coreRoot,
      system_root: coreRoot,
      fold_project: null,
      fold_project_id: null,
      fold_endpoint_url: null,
      fold_token_var: null,
    });
    setProjectLink({ projectId: DEFAULT_PROJECT_ID, entityType: "memory", entityId: "core-mem", access: "manage" });

    const record = await runExport({ memorySystems: ["core-mem"] });
    const { importId } = await stageExport(record);

    // A fresh target: the Space is gone and its Workspace lives somewhere else.
    getDb().prepare("DELETE FROM memory_systems WHERE slug = ?").run("core-mem");
    deleteLinksForEntity("memory", "core-mem");
    nodeFs.rmSync(coreRoot, { recursive: true, force: true });
    const targetRoot = nodePath.join(directory, "target-core-mem");
    nodeFs.mkdirSync(targetRoot, { recursive: true });
    getDb().prepare("UPDATE workspaces SET localPath = ? WHERE id = ?")
      .run(...sqlParams(targetRoot, "workspace-core-mem"));

    const diff = await previewImport(importId);
    expect(diff.entities.map((entity) => `${entity.type}:${entity.id}`)).toEqual(
      expect.arrayContaining(["memorySystem:core-mem", "workspace:workspace-core-mem"]),
    );
    const packed = JSON.parse(nodeFs.readFileSync(
      nodePath.join(importExtractDir(importId), "memorySystems", flowArchiveSegment("core-mem"), "metadata.json"),
      "utf-8",
    )) as { rootRelativeToWorkspace: string };
    expect(packed.rootRelativeToWorkspace).toBe("");

    await applyImport(importId, { perEntity: {}, missingDeps: "abort" });
    expect(nodeFs.readFileSync(nodePath.join(targetRoot, "memory", "concepts", "core.md"), "utf-8")).toBe("remembered\n");
    expect(nodeFs.readFileSync(nodePath.join(targetRoot, "README.md"), "utf-8")).toContain("The agent's own memory.");
    expect(nodeFs.existsSync(nodePath.join(targetRoot, ".cache", "index.bin"))).toBe(false);
    expect(getMemorySystem("core-mem")).toMatchObject({
      workspace_path: targetRoot,
      system_root: targetRoot,
      threshold_files: 3,
      threshold_minutes: 30,
    });
  });

  it("leaves out a Space whose root is a link inside its Workspace pointing elsewhere", async () => {
    const outside = nodePath.join(directory, "outside-secret-tree");
    nodeFs.mkdirSync(outside, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(outside, "README.md"), "# Not the workspace's\n\n## Summary\nElsewhere.\n");
    nodeFs.writeFileSync(nodePath.join(outside, "READ.md"), "Read.\n");
    nodeFs.writeFileSync(nodePath.join(outside, "WRITE.md"), "Write.\n");
    nodeFs.mkdirSync(nodePath.join(outside, "system"), { recursive: true });
    nodeFs.writeFileSync(nodePath.join(outside, "system", "access.json"), JSON.stringify({ audience: "internal", owners: ["main"], agents: { "*": { r: false, w: false, s: false }, main: { r: true, w: true, s: true } } }));
    nodeFs.writeFileSync(nodePath.join(outside, "elsewhere.md"), "outside the workspace\n");
    const linkedRoot = nodePath.join(workspaceRoot, "memories", "linked");
    // Registered as a real folder, then swapped for a link, as an agent with a
    // shell in its Workspace can do: the registry does not register a link root.
    nodeFs.cpSync(outside, linkedRoot, { recursive: true });
    registerMemorySystem({
      slug: "linked",
      workspace_path: workspaceRoot,
      system_root: linkedRoot,
      fold_project: null,
      fold_project_id: null,
      fold_endpoint_url: null,
      fold_token_var: null,
    });
    nodeFs.rmSync(linkedRoot, { recursive: true, force: true });
    nodeFs.symlinkSync(outside, linkedRoot, "dir");
    setProjectLink({ projectId: DEFAULT_PROJECT_ID, entityType: "memory", entityId: "linked", access: "manage" });

    // The control: the same export carries an ordinary Space beside it.
    await expect(runExport({ memorySystems: ["research", "linked"] })).rejects.toThrow(
      "memory space root leaves its workspace through a link",
    );
    const record = await runExport({ memorySystems: ["research"] });
    const { importId } = await stageExport(record);
    const diff = await previewImport(importId);
    expect(diff.entities.map((entity) => `${entity.type}:${entity.id}`)).toContain("memorySystem:research");
  });

  it("restores a Space's folder only inside its Workspace, never through a link or out of it", () => {
    const outside = nodePath.join(directory, "outside");
    nodeFs.mkdirSync(outside, { recursive: true });
    nodeFs.symlinkSync(outside, nodePath.join(workspaceRoot, "linked-dir"), "dir");
    nodeFs.symlinkSync(outside, nodePath.join(workspaceRoot, "memories", "linked-leaf"), "dir");

    // What a restore may write: the Workspace folder itself, or a folder inside it.
    expect(memorySpaceTargetRoot(workspaceRoot, "")).toBe(nodePath.resolve(workspaceRoot));
    expect(memorySpaceTargetRoot(workspaceRoot, "memories/research")).toBe(memoryRoot);
    expect(memorySpaceTargetRoot(workspaceRoot, "memories/not-yet/here")).toBe(
      nodePath.join(workspaceRoot, "memories", "not-yet", "here"),
    );
    for (const hostile of [
      "..",
      "../outside",
      "memories/../../outside",
      ".",
      "./memories",
      "/etc",
      nodePath.join(directory, "outside"),
      "memories\\..\\..\\outside",
      "linked-dir/memory",
      "memories/linked-leaf",
    ]) {
      expect(() => memorySpaceTargetRoot(workspaceRoot, hostile), hostile).toThrow();
    }
    expect(() => memorySpaceTargetRoot(workspaceRoot, undefined)).toThrow("memory space root is missing");
  });

  it("rejects a project avatar asset changed after preview", async () => {
    await installProjectAvatarImage(DEFAULT_PROJECT_ID, PROJECT_WEBP);
    const { importId, staging } = await stageExport(await runExport());
    await previewImport(importId);
    const manifest = JSON.parse(
      nodeFs.readFileSync(nodePath.join(staging, "manifest.json"), "utf-8"),
    ) as {
      projects: Array<{
        sourceId: string;
        avatarAsset?: { path: string };
      }>;
    };
    const asset = manifest.projects.find(
      (project) => project.sourceId === DEFAULT_PROJECT_ID,
    )?.avatarAsset;
    expect(asset).toBeDefined();
    const avatarPath = nodePath.join(importExtractDir(importId), asset!.path);
    const changed = Buffer.from(nodeFs.readFileSync(avatarPath));
    changed[changed.length - 1] ^= 1;
    nodeFs.writeFileSync(avatarPath, changed);

    await expect(applyImport(importId, { perEntity: {}, missingDeps: "abort" })).rejects.toThrow(
      `checksum mismatch for project avatar: ${DEFAULT_PROJECT_ID}`,
    );
  });
});
