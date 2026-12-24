import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { setOrchestrationDbPathForTests as setDbPathForTests, closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, orchestrationDataDir as dataDir, sqlParams } from "../../runtime/src/player-one-db/orchestration-store.js";
import { configureSkillApplyRoot } from "../../runtime/src/backup/apply.js";
import { agentApplier } from "../../runtime/src/backup/apply-entities.js";
import { entityPackContext, startExport } from "../../runtime/src/backup/export.js";
import type { ExportFlags } from "../../runtime/src/backup/manifest.js";
import { isAgentDefinitionFile } from "../../runtime/src/backup/pack-entities.js";
import { fillGuessedAgentProfiles } from "../../runtime/src/agents/agent-profiles/fill.js";
import { invalidateAgentProfileFactsCache } from "../../runtime/src/agents/agent-profiles/guess.js";
import { readAgentProfileRow, recordChosenAgentProfile } from "../../runtime/src/agents/agent-profiles/store.js";
import { agentProfilePath, clearAgentProfileCache } from "../../runtime/src/agents/agent-registry.js";
import {
  getAgentToolConfig,
  loadToolConfigCache,
  setAgentToolConfig,
} from "../../runtime/src/agents/tools/registry/agent-tool-config.js";
// The record type is the registry's; export.js imports it without re-exporting.
import type { ExportRecord } from "../../runtime/src/backup/registry.js";
import {
  applyImport,
  createImportRecord,
  importStagingDir,
  onPartUploaded,
  previewImport,
} from "../../runtime/src/backup/import.js";
import { extractStagedArchive } from "../helpers/backup-archive.js";
import type { Selection } from "../../runtime/src/backup/manifest.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { DEFAULT_PROJECT_ID, linkEntity } from "player-one/plugin-sdk/projects";
import { findA2aSharedAvatar } from "../../runtime/src/a2a/profile/avatar-store.js";
import { readAgentCardName } from "../../runtime/src/flowdown/runtime/agent-card-names.js";
import { setAgentCardPicture } from "../../runtime/src/flowdown/runtime/agent-card-picture.js";
import { deleteAgentCard, ensureAgentCard } from "../../runtime/src/flowdown/runtime/agent-card.js";
import { contactAvatarKey } from "../../runtime/src/flowdown/runtime/contact-avatar-key.js";
import { getContact } from "../../runtime/src/flowdown/runtime/contacts.js";

const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

let tmpDir: string;
let configPath: string;
let agentWs: string;
const prevConfigEnv = process.env.PLAYER_ONE_CONFIG_PATH;
const prevWorkspaceBaseEnv = process.env.WORKSPACE_BASE_PATH;
const prevStateDirEnv = process.env.PLAYER_ONE_STATE_DIR;

function writeConfig(agents: Record<string, unknown>[]): void {
  nodeFs.writeFileSync(configPath, JSON.stringify({ agents: { list: agents } }, null, 2), "utf-8");
}

function seedWorkspaceRow(): void {
  const db = getDb();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT OR REPLACE INTO workspaces
       (id, slug, name, description, localPath, isDefault, createdAt, updatedAt, agentId, kind)
     VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, 'agent')`,
  ).run(...sqlParams("ws_alice", "alice", "Alice WS", null, agentWs, now, now, "alice"));
}

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "backup-agent-"));
  setDbPathForTests(nodePath.join(tmpDir, "data", "test.db"));
  setPlayerOneDbPathForTests(nodePath.join(tmpDir, "1p.db"));
  configPath = nodePath.join(tmpDir, "1p.json");
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  // The profile lives under the state dir's agents folder; never the developer's own.
  process.env.PLAYER_ONE_STATE_DIR = nodePath.join(tmpDir, "state");
  agentWs = nodePath.join(tmpDir, "agent-ws");
  process.env.WORKSPACE_BASE_PATH = nodePath.join(tmpDir, "target-workspaces");

  // Agent workspace: the definition at the root, the born-configured marker,
  // a pack's knowledge corpus, a per-agent skill under skills/, and working
  // files in a folder of their own.
  nodeFs.mkdirSync(nodePath.join(agentWs, "skills", "alice-skill"), { recursive: true });
  nodeFs.mkdirSync(nodePath.join(agentWs, ".1p"), { recursive: true });
  nodeFs.mkdirSync(nodePath.join(agentWs, "KNOWLEDGE"), { recursive: true });
  nodeFs.mkdirSync(nodePath.join(agentWs, "work", "repo"), { recursive: true });
  nodeFs.writeFileSync(nodePath.join(agentWs, "ROLE.md"), "# Alice\nrole body\n");
  nodeFs.writeFileSync(nodePath.join(agentWs, "notes.txt"), "scratch\n");
  nodeFs.writeFileSync(nodePath.join(agentWs, ".1p", "workspace-state.json"), '{"version":1,"setupCompletedAt":"2026-01-01T00:00:00.000Z"}\n');
  nodeFs.writeFileSync(nodePath.join(agentWs, "KNOWLEDGE", "guide.md"), "# Guide\nseed corpus\n");
  nodeFs.writeFileSync(nodePath.join(agentWs, "work", "repo", "big.bin"), "working bytes\n");
  nodeFs.writeFileSync(
    nodePath.join(agentWs, "skills", "alice-skill", "SKILL.md"),
    "# alice-skill\nper-agent\n",
  );
  nodeFs.mkdirSync(nodePath.dirname(agentProfilePath("alice")), { recursive: true });
  nodeFs.writeFileSync(
    agentProfilePath("alice"),
    `${JSON.stringify({ agentId: "alice", name: "Alice", domain: "research", role: "worker", strengths: "Finds things." })}\n`,
  );

  // Agent entry with a secret-named field (apiKey) to exercise redaction.
  writeConfig([{
    id: "alice",
    name: "Alice",
    workspace: agentWs,
    agentDir: nodePath.join(tmpDir, "agent-dir"),
    skills: [],
    apiKey: "sk-secret-xyz", // secret-scan-ok (test fixture)
  }]);
  seedWorkspaceRow();
  linkEntity("agent", "alice", DEFAULT_PROJECT_ID);

  // Shared-skill apply root (unused here, but configured so the registry is sane).
  configureSkillApplyRoot(nodePath.join(tmpDir, "apply-custom"));
});

afterEach(() => {
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  if (prevConfigEnv === undefined) delete process.env.PLAYER_ONE_CONFIG_PATH;
  else process.env.PLAYER_ONE_CONFIG_PATH = prevConfigEnv;
  if (prevWorkspaceBaseEnv === undefined) delete process.env.WORKSPACE_BASE_PATH;
  else process.env.WORKSPACE_BASE_PATH = prevWorkspaceBaseEnv;
  if (prevStateDirEnv === undefined) delete process.env.PLAYER_ONE_STATE_DIR;
  else process.env.PLAYER_ONE_STATE_DIR = prevStateDirEnv;
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

function runExport(selection: Selection, flags: Partial<ExportFlags> = {}): Promise<ExportRecord> {
  return new Promise((resolve, reject) => {
    try {
      startExport({
        selection,
        scope: { kind: "project", projectId: DEFAULT_PROJECT_ID },
        flags: {
          includeDependencies: false,
          includeWorkspaceFiles: true,
          includeSecrets: false,
          includeAgentSkills: true,
          skipOnError: false,
          ...flags,
        },
        actor: "tester",
        platformVersion: "test",
        onComplete: (rec) =>
          rec.status === "ready" ? resolve(rec) : reject(new Error(rec.error || "export failed")),
      });
    } catch (e) {
      reject(e);
    }
  });
}

describe("agent export -> import round trip", () => {
  it("round-trips config, workspace files, and per-agent skills; redacts secrets", async () => {
    getDb().prepare("UPDATE workspaces SET foldProjectId = 'project-alice', foldSubdir = 'fold'").run();
    const rec = await runExport({ agents: ["alice"] });
    expect(rec.status).toBe("ready");

    const imp = createImportRecord("tester");
    const staging = importStagingDir(imp.id);
    const exportDir = nodePath.join(dataDir(), "backups", "exports", rec.id);
    for (const f of nodeFs.readdirSync(exportDir).filter((f) => f.startsWith("export-") && f.endsWith(".zip"))) {
      nodeFs.copyFileSync(nodePath.join(exportDir, f), nodePath.join(staging, f));
      await onPartUploaded(imp.id, nodePath.join(staging, f), f);
    }

    // Assert the archive's layout, and that the secret was redacted and
    // skills/ is NOT inside the workspace tree (packed separately). The
    // preview reads the parts in place, so the test extracts them to look.
    await previewImport(imp.id);
    await extractStagedArchive(imp.id, staging);
    const cfgInArchive = nodeFs.readFileSync(
      nodePath.join(staging, "agents", "alice", "config.json"),
      "utf-8",
    );
    const workspaceRowInArchive = nodeFs.readFileSync(
      nodePath.join(staging, "agents", "alice", "workspace-row.json"),
      "utf-8",
    );
    expect(cfgInArchive).not.toContain("sk-secret-xyz");
    expect(cfgInArchive).toContain("__REDACTED__");
    expect(JSON.parse(cfgInArchive)).not.toHaveProperty("workspace");
    expect(JSON.parse(cfgInArchive)).not.toHaveProperty("agentDir");
    expect(JSON.parse(workspaceRowInArchive)).not.toHaveProperty("localPath");
    expect(`${cfgInArchive}\n${workspaceRowInArchive}`).not.toContain(tmpDir);
    expect(nodeFs.existsSync(nodePath.join(staging, "agents", "alice", "workspace", "ROLE.md"))).toBe(true);
    expect(nodeFs.existsSync(nodePath.join(staging, "agents", "alice", "workspace", "skills"))).toBe(false);
    expect(
      nodeFs.existsSync(nodePath.join(staging, "agents", "alice", "skills", "alice-skill", "SKILL.md")),
    ).toBe(true);

    // Wipe live state: empty the agent list, drop the workspace row + files.
    writeConfig([]);
    getDb().prepare(`DELETE FROM workspaces`).run();
    nodeFs.rmSync(agentWs, { recursive: true, force: true });

    const result = await applyImport(imp.id, { perEntity: {}, missingDeps: "abort" });
    expect(result.applied).toBeGreaterThanOrEqual(1);

    // 1p.json entry restored; the redacted secret was dropped, not written.
    const restored = JSON.parse(nodeFs.readFileSync(configPath, "utf-8")) as {
      agents: { list: Array<{ id: string; workspace?: string; apiKey?: string }> };
    };
    const alice = restored.agents.list.find((a) => a.id === "alice");
    expect(alice).toBeTruthy();
    expect(alice?.apiKey).toBeUndefined();

    // Workspace row restored.
    const wsRow = getDb()
      .prepare(`SELECT id, localPath, foldProjectId, foldSubdir FROM workspaces WHERE agentId = ?`)
      .get(...sqlParams("alice")) as
      | { id: string; localPath: string; foldProjectId: string | null; foldSubdir: string | null }
      | undefined;
    expect(wsRow?.id).toBe("ws_alice");
    // The Fold binding stays with the instance that made it.
    expect(wsRow).toMatchObject({ foldProjectId: null, foldSubdir: null });
    expect(wsRow?.localPath).toBe(alice?.workspace);
    expect(wsRow?.localPath).not.toBe(agentWs);

    // Workspace files + per-agent skill restored byte-for-byte.
    const restoredWorkspace = wsRow!.localPath;
    expect(nodeFs.readFileSync(nodePath.join(restoredWorkspace, "ROLE.md"), "utf-8")).toContain("role body");
    expect(nodeFs.readFileSync(nodePath.join(restoredWorkspace, "notes.txt"), "utf-8")).toContain("scratch");
    expect(nodeFs.readFileSync(nodePath.join(restoredWorkspace, "work", "repo", "big.bin"), "utf-8")).toContain("working");
    expect(
      nodeFs.readFileSync(nodePath.join(restoredWorkspace, "skills", "alice-skill", "SKILL.md"), "utf-8"),
    ).toContain("per-agent");
  });

  // An agent's name, emoji and picture live on its contact card (2026-10-27),
  // so a pack without the card moved an agent without them.
  it("carries the agent's card, and the import makes it again: name, emoji, and the picture re-encoded", async () => {
    ensureAgentCard({ agentId: "alice", name: "Alice Card", emoji: "🔎" });
    expect((await setAgentCardPicture({ agentId: "alice", bytes: ONE_PIXEL_PNG, source: "operator" })).ok).toBe(true);
    const rec = await runExport({ agents: ["alice"] }, { includeWorkspaceFiles: false, includeAgentSkills: false });
    const imp = createImportRecord("tester");
    const staging = importStagingDir(imp.id);
    const exportDir = nodePath.join(dataDir(), "backups", "exports", rec.id);
    for (const f of nodeFs.readdirSync(exportDir).filter((f) => f.startsWith("export-") && f.endsWith(".zip"))) {
      nodeFs.copyFileSync(nodePath.join(exportDir, f), nodePath.join(staging, f));
      await onPartUploaded(imp.id, nodePath.join(staging, f), f);
    }
    await previewImport(imp.id);
    await extractStagedArchive(imp.id, staging);
    expect(JSON.parse(nodeFs.readFileSync(nodePath.join(staging, "agents", "alice", "card.json"), "utf-8"))).toEqual({
      name: "Alice Card",
      emoji: "🔎",
      pictureSource: "operator",
    });
    expect(nodeFs.existsSync(nodePath.join(staging, "agents", "alice", "card-picture.webp"))).toBe(true);

    // Another instance, as far as the agent goes: no registration, folder, card or picture.
    writeConfig([]);
    getDb().prepare(`DELETE FROM workspaces`).run();
    nodeFs.rmSync(agentWs, { recursive: true, force: true });
    deleteAgentCard("alice");
    nodeFs.rmSync(nodePath.join(tmpDir, "state", "a2a"), { recursive: true, force: true });
    expect(readAgentCardName("alice")).toBeUndefined();

    const result = await applyImport(imp.id, { perEntity: {}, missingDeps: "abort" });
    expect(result.applied).toBeGreaterThanOrEqual(1);

    const card = getContact(readAgentCardName("alice")?.contactId ?? "");
    expect(card).toMatchObject({ displayName: "Alice Card", emoji: "🔎", avatarSource: "operator" });
    expect(card?.avatarRef).toContain(contactAvatarKey(card!.id));
    expect(findA2aSharedAvatar(contactAvatarKey(card!.id))).not.toBeNull();
  });

  // Every path that registers an agent settles what is stored about it
  // (agents/agent-record/settle.ts), and this is the applier's: last, so the
  // worker kind is read from the card the archive brought.
  it("an agent the import registers has its profile row at once, from the card it brought, and nothing an earlier agent of its id left", async () => {
    const rec = await runExport({ agents: ["alice"] }, { includeWorkspaceFiles: false, includeAgentSkills: false });
    const imp = createImportRecord("tester");
    const staging = importStagingDir(imp.id);
    const exportDir = nodePath.join(dataDir(), "backups", "exports", rec.id);
    for (const f of nodeFs.readdirSync(exportDir).filter((f) => f.startsWith("export-") && f.endsWith(".zip"))) {
      nodeFs.copyFileSync(nodePath.join(exportDir, f), nodePath.join(staging, f));
      await onPartUploaded(imp.id, nodePath.join(staging, f), f);
    }
    await previewImport(imp.id);

    // Another instance, where a registration of the same id was taken away
    // by hand: no agent, no card, and a tool group and a chosen row left over.
    writeConfig([]);
    getDb().prepare(`DELETE FROM workspaces`).run();
    nodeFs.rmSync(agentWs, { recursive: true, force: true });
    nodeFs.rmSync(agentProfilePath("alice"), { force: true });
    clearAgentProfileCache("alice");
    invalidateAgentProfileFactsCache();
    loadToolConfigCache();
    await setAgentToolConfig("alice", { group: "coordinator", deny: ["exec"] });
    await recordChosenAgentProfile({ agentId: "alice", profile: "coordinator" });

    const result = await applyImport(imp.id, { perEntity: {}, missingDeps: "abort" });
    expect(result.applied).toBeGreaterThanOrEqual(1);

    expect(getAgentToolConfig("alice")).toBeNull();
    // The card says research, and the row is written after the card is back.
    expect(readAgentProfileRow("alice")).toEqual({
      agentId: "alice",
      profile: "worker",
      workerKind: "researcher",
      provenance: "guessed",
    });
    // It is the row the next boot's fill would write: the fill changes nothing.
    expect(await fillGuessedAgentProfiles()).toMatchObject({ changed: 0, failed: [], registryUnreadable: false });
  });

  // A chat's agent arrived with no role, no profile and no folder, because the
  // Chats tab never ticks Workspace files (operator, 2026-10-09). What defines
  // an agent travels with it always; what it makes travels when ticked.
  it("without Workspace files or skills the agent still travels as itself: profile, role, marker, knowledge, and restores with a folder", async () => {
    const rec = await runExport({ agents: ["alice"] }, { includeWorkspaceFiles: false, includeAgentSkills: false });
    const imp = createImportRecord("tester");
    const staging = importStagingDir(imp.id);
    const exportDir = nodePath.join(dataDir(), "backups", "exports", rec.id);
    for (const f of nodeFs.readdirSync(exportDir).filter((f) => f.startsWith("export-") && f.endsWith(".zip"))) {
      nodeFs.copyFileSync(nodePath.join(exportDir, f), nodePath.join(staging, f));
      await onPartUploaded(imp.id, nodePath.join(staging, f), f);
    }
    await previewImport(imp.id);
    await extractStagedArchive(imp.id, staging);

    const archived = (rel: string) => nodeFs.existsSync(nodePath.join(staging, "agents", "alice", ...rel.split("/")));
    expect(JSON.parse(nodeFs.readFileSync(nodePath.join(staging, "agents", "alice", "profile.json"), "utf-8"))).toMatchObject({
      agentId: "alice",
      role: "worker",
      strengths: "Finds things.",
    });
    expect(archived("workspace/ROLE.md")).toBe(true);
    expect(archived("workspace/notes.txt")).toBe(true);
    expect(archived("workspace/.1p/workspace-state.json")).toBe(true);
    expect(archived("workspace/KNOWLEDGE/guide.md")).toBe(true);
    expect(archived("workspace/work/repo/big.bin")).toBe(false);
    expect(archived("skills")).toBe(false);

    writeConfig([]);
    getDb().prepare(`DELETE FROM workspaces`).run();
    nodeFs.rmSync(agentWs, { recursive: true, force: true });
    nodeFs.rmSync(agentProfilePath("alice"), { force: true });

    const result = await applyImport(imp.id, { perEntity: {}, missingDeps: "abort" });
    expect(result.applied).toBeGreaterThanOrEqual(1);

    const restored = JSON.parse(nodeFs.readFileSync(configPath, "utf-8")) as {
      agents: { list: Array<{ id: string; workspace?: string }> };
    };
    const workspace = restored.agents.list.find((a) => a.id === "alice")?.workspace;
    expect(workspace).toBeTruthy();
    expect(nodeFs.statSync(workspace!).isDirectory()).toBe(true);
    expect(nodeFs.readFileSync(nodePath.join(workspace!, "ROLE.md"), "utf-8")).toContain("role body");
    expect(nodeFs.existsSync(nodePath.join(workspace!, ".1p", "workspace-state.json"))).toBe(true);
    expect(nodeFs.existsSync(nodePath.join(workspace!, "KNOWLEDGE", "guide.md"))).toBe(true);
    expect(nodeFs.existsSync(nodePath.join(workspace!, "work"))).toBe(false);
    expect(nodeFs.existsSync(nodePath.join(workspace!, "skills"))).toBe(false);
    expect(JSON.parse(nodeFs.readFileSync(agentProfilePath("alice"), "utf-8"))).toMatchObject({
      agentId: "alice",
      role: "worker",
    });
  });

  it("an older archive that carried only the registration and the row still restores with a folder", async () => {
    writeConfig([]);
    const staging = nodePath.join(tmpDir, "old-staging");
    nodeFs.mkdirSync(nodePath.join(staging, "agents", "bob"), { recursive: true });
    nodeFs.writeFileSync(nodePath.join(staging, "agents", "bob", "config.json"), JSON.stringify({ id: "bob", name: "Bob", skills: [] }));
    nodeFs.writeFileSync(
      nodePath.join(staging, "agents", "bob", "workspace-row.json"),
      JSON.stringify({ id: "ws_bob", slug: "bob", name: "Bob", description: null, isDefault: 0, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", agentId: "bob", kind: "agent" }),
    );
    const undo: Array<() => void | Promise<void>> = [];

    const wrote = await agentApplier.apply(
      { type: "agent", id: "bob", name: "Bob", path: "agents/bob/config.json", sha256: "", bytes: 0, deps: [], partNumber: 1 },
      { stagingDir: staging, resolution: "overwrite", includeSecrets: false, fsUndo: undo },
    );
    expect(wrote).toBe(true);

    const restored = JSON.parse(nodeFs.readFileSync(configPath, "utf-8")) as {
      agents: { list: Array<{ id: string; workspace?: string }> };
    };
    const workspace = restored.agents.list.find((a) => a.id === "bob")?.workspace;
    expect(workspace).toBeTruthy();
    expect(nodeFs.statSync(workspace!).isDirectory()).toBe(true);
    expect(nodeFs.existsSync(agentProfilePath("bob"))).toBe(false);
    // No card in an older archive: the name its registration carried.
    expect(readAgentCardName("bob")?.name).toBe("Bob");

    // Rolling back takes the empty folder away again.
    for (const step of undo.toReversed()) {
      await step();
    }
    expect(nodeFs.existsSync(workspace!)).toBe(false);
  });

  it("the definition is the root, the marker and the knowledge corpus; skills and anything else in a folder are not", () => {
    for (const file of ["ROLE.md", "AGENTS.md", "prompt-config.json", "avatar.webp", "example-prompts.md", "notes.txt"]) {
      expect(isAgentDefinitionFile(file), file).toBe(true);
    }
    expect(isAgentDefinitionFile(".1p/workspace-state.json")).toBe(true);
    expect(isAgentDefinitionFile("KNOWLEDGE/deep/guide.md")).toBe(true);
    for (const file of [".1p/cache.json", "skills/x/SKILL.md", "work/repo/big.bin", "uploads/a.png"]) {
      expect(isAgentDefinitionFile(file), file).toBe(false);
    }
  });

  it("an agent a chosen item depends on carries its skills whatever the flags say; a chosen agent follows them", () => {
    const ctx = { includeWorkspaceFiles: false, includeAgentSkills: false, includeSecrets: false } as Parameters<typeof entityPackContext>[0];
    const plan = { homeOnlyWorkspaceKeys: new Set<string>() };
    expect(entityPackContext(ctx, plan, { type: "agent", id: "a", addedBy: "dependency" }).includeAgentSkills).toBe(true);
    expect(entityPackContext(ctx, plan, { type: "agent", id: "a", addedBy: "selection" }).includeAgentSkills).toBe(false);
    expect(entityPackContext(ctx, plan, { type: "workspace", id: "w", addedBy: "dependency" }).includeAgentSkills).toBe(false);
  });
});
