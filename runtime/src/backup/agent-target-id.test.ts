import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readAgentCardName } from "../flowdown/runtime/agent-card-names.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
  sqlParams,
} from "../player-one-db/orchestration-store.js";
import { getProjectLink } from "../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { canonicalAgentTargets } from "./agent-target-id.js";
import { buildPlanForApply } from "./import-plan.js";
import { applyImport, previewImport } from "./import-run.js";
import { createImportRecord, importStagingDir, onPartUploaded } from "./import-staging.js";
import type { EntityDiff } from "./import-types.js";
import type { ManifestEntity, MasterManifestV2 } from "./manifest.js";
import { fixedAgentRefusal, heldAgentRefusal } from "./whole-backup-import.js";
import { ZipPartWriter } from "./zip-stream.js";

/** An archived agent id this instance would not write takes its canonical form, or that agent alone is left out. */

const agent = (id: string): ManifestEntity => ({
  type: "agent",
  id,
  name: id,
  path: `agents/${id}/config.json`,
  sha256: "",
  bytes: 0,
  deps: [],
  partNumber: 1,
});

describe("canonicalAgentTargets", () => {
  it("maps only an id that differs in case, and never onto another agent of the archive", () => {
    expect(canonicalAgentTargets([agent("Writer"), agent("editor"), { type: "workspace", id: "Home" }])).toEqual({
      "agent:Writer": "writer",
    });
    expect(canonicalAgentTargets([agent("Writer"), agent("writer")])).toEqual({});
    expect(canonicalAgentTargets([agent("Writer"), agent("WRITER")])).toEqual({ "agent:Writer": "writer" });
    expect(canonicalAgentTargets([agent("my agent"), agent("../main"), agent(" Main")])).toEqual({});
  });
});

let directory: string;

function useTemporaryInstance(): void {
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "agent-target-id-"));
    setPlayerOneDbPathForTests(join(directory, "1p.db"));
    setOrchestrationDbPathForTests(join(directory, "orchestration.db"));
    writeFileSync(join(directory, "1p.json"), '{"agents":{"list":[]}}\n');
    vi.stubEnv("PLAYER_ONE_STATE_DIR", directory);
    vi.stubEnv("PLAYER_ONE_CONFIG_PATH", join(directory, "1p.json"));
    vi.stubEnv("WORKSPACE_BASE_PATH", join(directory, "workspaces"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    closeOrchestrationDb();
    closePlayerOneDb();
    setOrchestrationDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    rmSync(directory, { recursive: true, force: true });
  });
}

describe("the plan of an archive with such ids", () => {
  useTemporaryInstance();

  function planOf(ids: string[]) {
    const entities = ids.map(agent);
    const manifest = {
      schemaVersion: 2,
      exportId: "exp1",
      partNumber: 1,
      partCount: 1,
      platformVersion: "test",
      createdAt: "2026-01-01T00:00:00.000Z",
      createdBy: {},
      selection: {},
      flags: { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false },
      scope: { kind: "allProjects" },
      projects: [],
      memberships: [],
      entities,
      parts: [],
    } as unknown as MasterManifestV2;
    const diff: EntityDiff[] = entities.map(({ type, id, name }) => ({ type, id, name, action: "new" }));
    return buildPlanForApply(manifest, diff, { perEntity: {}, missingDeps: "abort" });
  }

  it("creates the agent under its canonical id, and maps references to it", () => {
    const plan = planOf(["Writer"]);
    expect(plan.entities).toMatchObject([{ sourceId: "Writer", targetId: "writer", operation: "create" }]);
    expect(plan.entityIdMap["agent:Writer"]).toBe("writer");
  });

  it("skips only the agent whose id has no canonical form of its own", () => {
    const plan = planOf(["my agent", "editor"]);
    const operations = Object.fromEntries(plan.entities.map((entity) => [entity.sourceId, entity.operation]));
    expect(operations).toEqual({ "my agent": "skip", editor: "create" });
    expect(plan.warnings.filter((warning) => warning.blocking)).toEqual([]);
  });
});

/** The oldest archives name no projects, so they are applied without a plan. */
describe("a version 1 archive with such ids", () => {
  useTemporaryInstance();

  async function stageV1(
    entries: Array<{ type: string; id: string; path: string; body: unknown; deps?: string[] }>,
    extraFiles: Array<{ path: string; text: string }> = [],
  ): Promise<string> {
    const now = "2026-06-01T00:00:00.000Z";
    const files = entries.map(({ body, ...entity }) => ({ ...entity, text: JSON.stringify(body) }));
    const manifest = {
      schemaVersion: 1,
      exportId: "exp1",
      partNumber: 1,
      partCount: 1,
      platformVersion: "test",
      createdAt: now,
      createdBy: {},
      selection: {},
      flags: { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false },
      entities: files.map(({ type, id, path, text, deps }) => ({
        type,
        id,
        name: id,
        path,
        sha256: createHash("sha256").update(text).digest("hex"),
        bytes: Buffer.byteLength(text),
        deps: deps ?? [],
        partNumber: 1,
      })),
      parts: [],
    };
    const record = createImportRecord("tester", { exportId: "exp1", encrypted: false });
    const writer = new ZipPartWriter({ outDir: importStagingDir(record.id), exportId: "exp1" });
    for (const { path, text } of files) {
      await writer.append(path, text);
    }
    for (const { path, text } of extraFiles) {
      await writer.append(path, text);
    }
    await writer.append("manifest.json", JSON.stringify(manifest));
    const [part] = await writer.close();
    await onPartUploaded(record.id, part.path, part.filename);
    return record.id;
  }

  function stageDefaultV1(): Promise<string> {
    const now = "2026-06-01T00:00:00.000Z";
    return stageV1([
      { type: "agent", id: "Writer", path: "agents/Writer/config.json", body: { id: "Writer", name: "Copywriter" } },
      {
        type: "agent",
        id: "my agent",
        path: "agents/my agent/config.json",
        body: { id: "my agent", name: "Drafting" },
      },
      {
        type: "workspace",
        id: "ws-writer",
        path: "workspaces/ws-writer/metadata.json",
        deps: ["agent:Writer"],
        body: {
          id: "ws-writer",
          slug: "writer",
          name: "Writer files",
          description: null,
          isDefault: 0,
          agentId: "Writer",
          kind: "agent",
          createdAt: now,
          updatedAt: now,
        },
      },
      {
        type: "job",
        id: "job-1",
        path: "jobs/job-1/bundle.json",
        deps: ["agent:Writer"],
        body: {
          job: {
            id: "job-1",
            title: "Draft the notes",
            description: "A finished job.",
            status: "completed",
            createdByAgent: "Writer",
            createdAt: now,
            updatedAt: now,
          },
          runs: [],
          tasks: [],
          activities: [],
          messages: [],
        },
      },
    ]);
  }

  function registeredIds(): string[] {
    const config = JSON.parse(readFileSync(join(directory, "1p.json"), "utf8")) as {
      agents: { list: Array<{ id: string }> };
    };
    return config.agents.list.map((entry) => entry.id);
  }

  it("imports the agent under its canonical id with what refers to it, and leaves out only the other", async () => {
    const importId = await stageDefaultV1();
    await previewImport(importId);
    const result = await applyImport(importId, {
      perEntity: {},
      missingDeps: "abort",
      targetProjectId: DEFAULT_PROJECT_ID,
    });

    expect(result).toMatchObject({ applied: 3, skipped: 1 });
    expect(registeredIds()).toEqual(["writer"]);
    expect(readAgentCardName("writer")?.name).toBe("Copywriter");
    expect(getProjectLink(DEFAULT_PROJECT_ID, "agent", "writer")).not.toBeNull();
    expect(getOrchestrationDb().prepare("SELECT createdByAgent FROM jobs WHERE id = 'job-1'").get()).toEqual({
      createdByAgent: "writer",
    });
    expect(getOrchestrationDb().prepare("SELECT agentId FROM workspaces WHERE id = 'ws-writer'").get()).toEqual({
      agentId: "writer",
    });
  });

  it("previews it as already here when this instance has the agent, and keeps ours when asked to", async () => {
    writeFileSync(join(directory, "1p.json"), '{"agents":{"list":[{"id":"writer","model":"ours/model"}]}}\n');
    const importId = await stageDefaultV1();

    const preview = await previewImport(importId);
    expect(preview.entities.find((entity) => entity.id === "Writer")?.action).toBe("collision");

    await applyImport(importId, {
      perEntity: { "agent:Writer": "skip" },
      missingDeps: "abort",
      targetProjectId: DEFAULT_PROJECT_ID,
    });
    expect(readFileSync(join(directory, "1p.json"), "utf8")).toContain("ours/model");
    expect(registeredIds()).toEqual(["writer"]);
  });

  it("refuses a capitalized fixed-project agent like Main using the whole-backup rules", async () => {
    const importMissingId = await stageV1([
      { type: "agent", id: "Main", path: "agents/Main/config.json", body: { id: "Main", name: "Main" } },
    ]);
    await previewImport(importMissingId);
    await expect(
      applyImport(importMissingId, {
        perEntity: {},
        missingDeps: "abort",
        targetProjectId: DEFAULT_PROJECT_ID,
      }),
    ).rejects.toThrow(heldAgentRefusal(["Main"]));

    writeFileSync(join(directory, "1p.json"), '{"agents":{"list":[{"id":"main","model":"ours/model"}]}}\n');
    const importPresentId = await stageV1([
      { type: "agent", id: "Main", path: "agents/Main/config.json", body: { id: "Main", name: "Main" } },
    ]);
    const preview = await previewImport(importPresentId);
    expect(preview.entities.find((entity) => entity.id === "Main")?.action).toBe("collision");
    await expect(
      applyImport(importPresentId, {
        perEntity: { "agent:Main": "overwrite" },
        missingDeps: "abort",
        targetProjectId: DEFAULT_PROJECT_ID,
      }),
    ).rejects.toThrow(fixedAgentRefusal(["Main"]));

    const kept = await applyImport(importPresentId, {
      perEntity: { "agent:Main": "skip" },
      missingDeps: "abort",
      targetProjectId: DEFAULT_PROJECT_ID,
    });
    expect(kept).toMatchObject({ applied: 0, skipped: 1 });
    expect(readFileSync(join(directory, "1p.json"), "utf8")).toContain("ours/model");
  });

  it("keeps filled old folders untouched for both remapped and lowercase agents when applying without a plan", async () => {
    const now = "2026-06-01T00:00:00.000Z";
    const oldWriterDir = join(directory, "old-writer");
    const oldEditorDir = join(directory, "old-editor");
    mkdirSync(oldWriterDir, { recursive: true });
    mkdirSync(oldEditorDir, { recursive: true });
    writeFileSync(join(oldWriterDir, "ROLE.md"), "our writer role");
    writeFileSync(join(oldEditorDir, "ROLE.md"), "our editor role");
    getOrchestrationDb()
      .prepare(
        `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, agentId, kind, createdAt, updatedAt)
         VALUES (?, ?, ?, NULL, ?, 0, ?, 'agent', ?, ?)`,
      )
      .run(...sqlParams("old-writer-ws", "writer", "Old Writer", oldWriterDir, "writer", now, now));
    getOrchestrationDb()
      .prepare(
        `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, agentId, kind, createdAt, updatedAt)
         VALUES (?, ?, ?, NULL, ?, 0, ?, 'agent', ?, ?)`,
      )
      .run(...sqlParams("old-editor-ws", "editor", "Old Editor", oldEditorDir, "editor", now, now));

    const importId = await stageV1(
      [
        { type: "agent", id: "Writer", path: "agents/Writer/config.json", body: { id: "Writer", name: "Copywriter" } },
        { type: "agent", id: "editor", path: "agents/editor/config.json", body: { id: "editor", name: "Editor" } },
      ],
      [
        {
          path: "agents/Writer/workspace-row.json",
          text: JSON.stringify({
            id: "src-writer-ws",
            slug: "writer",
            name: "Backup Writer",
            description: null,
            isDefault: 0,
            agentId: "Writer",
            kind: "agent",
            createdAt: now,
            updatedAt: now,
          }),
        },
        { path: "agents/Writer/workspace/ROLE.md", text: "backup writer role" },
        {
          path: "agents/editor/workspace-row.json",
          text: JSON.stringify({
            id: "src-editor-ws",
            slug: "editor",
            name: "Backup Editor",
            description: null,
            isDefault: 0,
            agentId: "editor",
            kind: "agent",
            createdAt: now,
            updatedAt: now,
          }),
        },
        { path: "agents/editor/workspace/ROLE.md", text: "backup editor role" },
      ],
    );

    await previewImport(importId);
    const result = await applyImport(importId, {
      perEntity: { "agent:Writer": "skip", "agent:editor": "skip" },
      missingDeps: "abort",
      targetProjectId: DEFAULT_PROJECT_ID,
    });

    expect(result).toMatchObject({ applied: 2, skipped: 0 });
    expect(readFileSync(join(oldWriterDir, "ROLE.md"), "utf8")).toBe("our writer role");
    expect(readFileSync(join(oldEditorDir, "ROLE.md"), "utf8")).toBe("our editor role");
    const config = JSON.parse(readFileSync(join(directory, "1p.json"), "utf8")) as {
      agents: { list: Array<{ id: string; workspace?: string }> };
    };
    const writerEntry = config.agents.list.find((entry) => entry.id === "writer");
    const editorEntry = config.agents.list.find((entry) => entry.id === "editor");
    expect(writerEntry?.workspace).toBeTruthy();
    expect(writerEntry?.workspace).not.toBe(oldWriterDir);
    expect(readFileSync(join(writerEntry!.workspace!, "ROLE.md"), "utf8")).toBe("backup writer role");
    expect(editorEntry?.workspace).toBeTruthy();
    expect(editorEntry?.workspace).not.toBe(oldEditorDir);
    expect(readFileSync(join(editorEntry!.workspace!, "ROLE.md"), "utf8")).toBe("backup editor role");
    expect(getOrchestrationDb().prepare("SELECT agentId FROM workspaces WHERE id = 'src-writer-ws'").get()).toEqual({
      agentId: "writer",
    });
    expect(getOrchestrationDb().prepare("SELECT agentId FROM workspaces WHERE id = 'src-editor-ws'").get()).toEqual({
      agentId: "editor",
    });
  });
});
