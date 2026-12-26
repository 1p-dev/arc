/**
 * A version 1 backup is imported whole or not at all: any choice its import
 * would ignore is refused at the plan and again at the apply, with nothing
 * written, and with everything chosen it runs as before. Real stores on disk
 * and the background apply the Backups page uses.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { VERSION } from "../version.js";
import { createImportApplyTool, createImportPlanTool } from "./agent-tools/import-tools.js";
import { clearBackupApplyRootOverridesForTests, configureSkillApplyRoot } from "./apply-skills.js";
import type { ImportResolutionV7 } from "./full-contracts.js";
import { planImportV7, settledBackgroundWork, startApply, startPreview } from "./import-background.js";
import { applyImport } from "./import-run.js";
import { createImportRecord, importStagingDir, onPartUploaded } from "./import-staging.js";
import { getImport } from "./registry.js";
import {
  ENGRAM_WORKSPACE_REFUSAL,
  fixedAgentRefusal,
  heldAgentRefusal,
  MAPPED_WHOLE_BACKUP_REFUSAL,
  PARTIAL_WHOLE_BACKUP_REFUSAL,
  WholeBackupImportRefusal,
} from "./whole-backup-import.js";
import { ZipPartWriter } from "./zip-stream.js";

let tmp: string;
let skills: string;

const whole: ImportResolutionV7 = {
  missingDeps: "skip",
  defaultCollision: "skip",
  selection: { mode: "all", except: [] },
};

const engramRow = {
  slug: "engram",
  name: "Engram",
  agentId: "engram",
  kind: "agent",
  isDefault: 0,
  createdAt: "2026-06-01T00:00:00.000Z",
  updatedAt: "2026-06-01T00:00:00.000Z",
};

type Held = { extraNeeds?: string[]; agents?: string[]; agentNeeds?: string[]; engramWorkspace?: string };

/** Two skills: `ours`, which this instance has too, and `extra`, which it has not. With them, what is held. */
async function previewed(schemaVersion: 1 | 2, held: Held = {}): Promise<string> {
  const { extraNeeds = [], agents = [], agentNeeds = [], engramWorkspace } = held;
  const { id } = createImportRecord("operator", { exportId: "exp1", encrypted: false });
  const writer = new ZipPartWriter({ outDir: importStagingDir(id), exportId: "exp1" });
  const entities = [];
  for (const skill of ["ours", "extra"]) {
    const text = `# ${skill} from the backup\n`;
    const path = `skills/${skill}/SKILL.md`;
    await writer.append(path, text);
    entities.push({
      type: "skill",
      id: skill,
      name: skill,
      path,
      sha256: createHash("sha256").update(text).digest("hex"),
      bytes: Buffer.byteLength(text),
      deps: skill === "extra" ? extraNeeds : [],
      partNumber: 1,
    });
  }
  for (const agent of agents) {
    const text = JSON.stringify({ id: agent, name: agent, model: "backup/model" });
    const path = `agents/${agent}/config.json`;
    await writer.append(path, text);
    entities.push({
      type: "agent",
      id: agent,
      name: agent,
      path,
      sha256: createHash("sha256").update(text).digest("hex"),
      bytes: Buffer.byteLength(text),
      deps: agentNeeds,
      partNumber: 1,
    });
  }
  if (engramWorkspace) {
    const text = JSON.stringify({ ...engramRow, id: engramWorkspace });
    const path = `workspaces/${engramWorkspace}/metadata.json`;
    await writer.append(path, text);
    entities.push({
      type: "workspace",
      id: engramWorkspace,
      name: "Engram",
      path,
      sha256: createHash("sha256").update(text).digest("hex"),
      bytes: Buffer.byteLength(text),
      deps: ["agent:engram"],
      partNumber: 1,
    });
  }
  await writer.append(
    "manifest.json",
    JSON.stringify({
      schemaVersion,
      exportId: "exp1",
      partNumber: 1,
      partCount: 1,
      platformVersion: "test",
      createdAt: "2026-06-01T00:00:00.000Z",
      createdBy: {},
      selection: {},
      flags: { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false },
      ...(schemaVersion === 2 ? { scope: { kind: "global" }, projects: [], memberships: [] } : {}),
      entities,
      parts: [],
    }),
  );
  const [part] = await writer.close();
  await onPartUploaded(id, part.path, part.filename);
  startPreview(id, { runtimeVersion: VERSION, oldestMigrationRelease: null });
  await settledBackgroundWork(id);
  expect(getImport(id)?.status, getImport(id)?.error ?? "").toBe("previewed");
  return id;
}

async function planAndApply(id: string, resolution: ImportResolutionV7): Promise<void> {
  const { planDigest } = planImportV7(id, resolution);
  await startApply(id, { resolution, planDigest, actor: "operator" });
  await settledBackgroundWork(id);
  expect(getImport(id)?.status, getImport(id)?.error ?? "").toBe("applied");
}

function skillText(id: string): string | null {
  const file = join(skills, id, "SKILL.md");
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "whole-backup-"));
  skills = join(tmp, "skills");
  mkdirSync(join(tmp, "state"), { recursive: true });
  mkdirSync(join(skills, "ours"), { recursive: true });
  writeFileSync(join(skills, "ours", "SKILL.md"), "# ours, as it is here\n");
  vi.stubEnv("PLAYER_ONE_STATE_DIR", join(tmp, "state"));
  vi.stubEnv("PLAYER_ONE_HOME", join(tmp, "home"));
  vi.stubEnv("PLAYER_ONE_CONFIG_PATH", join(tmp, "state", "1p.json"));
  setOrchestrationDbPathForTests(join(tmp, "data", "orchestration.db"));
  setPlayerOneDbPathForTests(join(tmp, "data", "1p.db"));
  configureSkillApplyRoot(skills);
});

afterEach(() => {
  clearBackupApplyRootOverridesForTests();
  closeOrchestrationDb();
  closePlayerOneDb();
  setOrchestrationDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

describe("a version 1 backup", () => {
  it.each<[string, Partial<ImportResolutionV7>, string]>([
    ["an item is unticked", { selection: { mode: "all", except: ["skill:extra"] } }, PARTIAL_WHOLE_BACKUP_REFUSAL],
    ["only some are ticked", { selection: { mode: "some", ids: ["skill:extra"] } }, PARTIAL_WHOLE_BACKUP_REFUSAL],
    [
      "an existing item stands in for a missing one",
      { entityIdMap: { "agent:gone": "main" } },
      MAPPED_WHOLE_BACKUP_REFUSAL,
    ],
  ])("is refused at the plan and at the apply when %s, and nothing is written", async (_when, choice, message) => {
    const id = await previewed(1);
    const resolution: ImportResolutionV7 = { ...whole, defaultCollision: "overwrite", ...choice };

    expect(() => planImportV7(id, resolution)).toThrow(message);
    // With the digest of a plan that was reviewed: the choices alone refuse it.
    const { planDigest } = planImportV7(id, whole);
    await expect(startApply(id, { resolution, planDigest, actor: "operator" })).rejects.toThrow(message);

    expect(getImport(id)?.status).toBe("previewed");
    expect(skillText("ours")).toBe("# ours, as it is here\n");
    expect(skillText("extra")).toBeNull();
  });

  it("names the way out when only part of it was chosen", () => {
    expect(PARTIAL_WHOLE_BACKUP_REFUSAL).toBe(
      "This backup is in Arc's oldest format, which can only be imported whole. Nothing was imported. To import all of it, select every item.",
    );
  });

  // Such an import fails on these agents once it is under way, so "select every item" must not lead to them.
  it.each<[string, string[], string[], Partial<ImportResolutionV7>, string]>([
    ["Engram, kept", ["engram"], ["engram"], {}, heldAgentRefusal(["engram"])],
    [
      "Engram, unticked",
      ["engram"],
      [],
      { selection: { mode: "all", except: ["agent:engram"] } },
      heldAgentRefusal(["engram"]),
    ],
    ["main, overwritten", ["main"], ["main"], { defaultCollision: "overwrite" }, fixedAgentRefusal(["main"])],
    [
      "main, added to the project",
      ["main"],
      ["main"],
      { linkExistingToProjects: ["agent:main"] },
      fixedAgentRefusal(["main"]),
    ],
    ["main, not registered here", ["main"], [], {}, heldAgentRefusal(["main"])],
    [
      "Passthrough, overwritten",
      ["passthrough"],
      ["passthrough"],
      { defaultCollision: "overwrite" },
      fixedAgentRefusal(["passthrough"]),
    ],
    [
      "two of them",
      ["main", "passthrough"],
      ["main", "passthrough"],
      { defaultCollision: "overwrite" },
      "overwrite main, passthrough from it or add them to a project",
    ],
  ])("is refused before anything is written when it holds %s", async (_what, held, here, choice, message) => {
    const list = here.map((id) => ({ id, model: "ours/model" }));
    const config = JSON.stringify({ agents: { list } });
    writeFileSync(join(tmp, "state", "1p.json"), config);
    const id = await previewed(1, { agents: held });

    expect(() => planImportV7(id, { ...whole, targetProjectId: DEFAULT_PROJECT_ID, ...choice })).toThrow(message);

    expect(getImport(id)?.status).toBe("previewed");
    expect(readFileSync(join(tmp, "state", "1p.json"), "utf8")).toBe(config);
    expect(skillText("extra")).toBeNull();
  });

  it("comes in whole once main is kept, with everything else overwritten", async () => {
    writeFileSync(
      join(tmp, "state", "1p.json"),
      JSON.stringify({ agents: { list: [{ id: "main", model: "ours/model" }] } }),
    );
    const id = await previewed(1, { agents: ["main"] });
    await planAndApply(id, {
      ...whole,
      targetProjectId: DEFAULT_PROJECT_ID,
      defaultCollision: "overwrite",
      collisionExceptions: { "agent:main": "skip" },
    });
    expect(readFileSync(join(tmp, "state", "1p.json"), "utf8")).toContain("ours/model");
    expect(skillText("ours")).toBe("# ours from the backup\n");
    expect(skillText("extra")).toBe("# extra from the backup\n");
  });

  it("is not refused for main when Arc leaves it out itself, because something it needs is missing", async () => {
    const config = JSON.stringify({ agents: { list: [] } });
    writeFileSync(join(tmp, "state", "1p.json"), config);
    const id = await previewed(1, { agents: ["main"], agentNeeds: ["skill:gone"] });
    await planAndApply(id, { ...whole, targetProjectId: DEFAULT_PROJECT_ID, defaultCollision: "overwrite" });
    expect(readFileSync(join(tmp, "state", "1p.json"), "utf8")).toBe(config);
    expect(skillText("extra")).toBe("# extra from the backup\n");
  });

  // The preview calls Engram's workspace already here whatever its id, but the import only finds it under the backup's.
  it.each<[string, string, "skip" | "overwrite", string | null]>([
    ["under another id, kept", "theirs", "skip", heldAgentRefusal(["Engram's workspace"])],
    ["under the same id, overwritten", "ours", "overwrite", ENGRAM_WORKSPACE_REFUSAL],
    ["under the same id, kept", "ours", "skip", null],
  ])(
    "with Engram's workspace and no agents, %s: refused only where the import would fail",
    async (_how, held, rule, message) => {
      writeFileSync(join(tmp, "state", "1p.json"), JSON.stringify({ agents: { list: [{ id: "engram" }] } }));
      const row = { ...engramRow, id: "ours", localPath: join(tmp, "engram") };
      const columns = Object.keys(row);
      getOrchestrationDb()
        .prepare(`INSERT INTO workspaces (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
        .run(...Object.values(row));
      const id = await previewed(1, { engramWorkspace: held });
      const resolution = { ...whole, targetProjectId: DEFAULT_PROJECT_ID, defaultCollision: rule };

      if (message) {
        expect(() => planImportV7(id, resolution)).toThrow(message);
        expect(getImport(id)?.status).toBe("previewed");
        return;
      }
      await planAndApply(id, resolution);
      expect(skillText("extra")).toBe("# extra from the backup\n");
    },
  );

  it("is refused by the apply itself, whoever calls it", async () => {
    const id = await previewed(1);
    const partial = { perEntity: {}, missingDeps: "skip" as const, selectedEntityKeys: ["skill:extra"] };
    await expect(applyImport(id, partial)).rejects.toThrow(WholeBackupImportRefusal);
    expect(getImport(id)?.status).toBe("previewed");
    expect(skillText("extra")).toBeNull();
  });

  it.each<[string, ImportResolutionV7["selection"]]>([
    ["Select all", { mode: "all", except: [] }],
    ["every item ticked by hand", { mode: "some", ids: ["skill:ours", "skill:extra"] }],
  ])("comes in whole with %s, keeping what is here", async (_how, selection) => {
    const id = await previewed(1);
    await planAndApply(id, { ...whole, targetProjectId: DEFAULT_PROJECT_ID, selection });
    expect(skillText("ours")).toBe("# ours, as it is here\n");
    expect(skillText("extra")).toBe("# extra from the backup\n");
  });

  it("follows Overwrite, and Keep for a single item", async () => {
    const over = await previewed(1);
    await planAndApply(over, {
      ...whole,
      defaultCollision: "overwrite",
      collisionExceptions: { "skill:ours": "skip" },
    });
    expect(skillText("ours")).toBe("# ours, as it is here\n");

    const all = await previewed(1);
    await planAndApply(all, { ...whole, defaultCollision: "overwrite" });
    expect(skillText("ours")).toBe("# ours from the backup\n");
  });

  it("is not refused for an item that Arc leaves out itself, because something it needs is missing", async () => {
    const id = await previewed(1, { extraNeeds: ["skill:gone"] });
    await planAndApply(id, { ...whole, defaultCollision: "overwrite" });
    expect(skillText("ours")).toBe("# ours from the backup\n");
    expect(skillText("extra")).toBeNull();
  });

  it("says in its plan that it is imported whole", async () => {
    expect(planImportV7(await previewed(1), whole).wholeBackup).toBe(true);
    expect(planImportV7(await previewed(2), whole)).not.toHaveProperty("wholeBackup");
  });

  it("is refused to an agent at import_plan and at import_apply, before any card", async () => {
    const id = await previewed(1);
    const tools = [
      createImportPlanTool({ sessionKey: "agent:main:aa:ask" }),
      createImportApplyTool({ sessionKey: "agent:main:aa:ask", platformVersion: VERSION }),
    ];
    for (const tool of tools) {
      const answer = JSON.stringify(await tool.execute("call", { importId: id }));
      expect(answer).toContain("oldest format, which an agent can't import");
      expect(answer).toContain("No tool imports this backup");
      expect(answer).not.toContain("Adds nothing");
    }
    expect(getImport(id)?.status).toBe("previewed");
    expect(skillText("extra")).toBeNull();
  });
});

describe("a later backup", () => {
  it("still brings only what is ticked", async () => {
    const id = await previewed(2);
    await planAndApply(id, {
      ...whole,
      defaultCollision: "overwrite",
      selection: { mode: "some", ids: ["skill:extra"] },
    });
    expect(skillText("ours")).toBe("# ours, as it is here\n");
    expect(skillText("extra")).toBe("# extra from the backup\n");
  });
});
