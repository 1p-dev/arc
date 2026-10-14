import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { setOrchestrationDbPathForTests as setDbPathForTests, closeOrchestrationDb as closeDb, orchestrationDataDir as dataDir } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  configureSkillRoots,
  configureSystemSkillRoots,
} from "../../runtime/src/backup/pack.js";
import {
  configureSkillApplyRoot,
  configureSystemNoteApplyRoots,
} from "../../runtime/src/backup/apply.js";
import { startExport } from "../../runtime/src/backup/export.js";
// The record type is the registry's; export.js imports it without re-exporting.
import type { ExportRecord } from "../../runtime/src/backup/registry.js";
import {
  applyImport,
  createImportRecord,
  importStagingDir,
  onPartUploaded,
  previewImport,
} from "../../runtime/src/backup/import.js";
import type { MasterManifest, Selection } from "../../runtime/src/backup/manifest.js";
import { listAudit } from "../../runtime/src/backup/audit.js";

let tmpDir: string;
let customDir: string; // source shared custom-skills
let sysDir: string; // source bundled system skills (carry NOTES.md)
let customApplyDir: string; // where shared skills restore
let sysApplyDir: string; // where system notes restore (must contain the skill)

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "backup-skills-"));
  setDbPathForTests(nodePath.join(tmpDir, "data", "test.db"));
  customDir = nodePath.join(tmpDir, "custom-skills");
  sysDir = nodePath.join(tmpDir, "system-skills");
  customApplyDir = nodePath.join(tmpDir, "apply-custom");
  sysApplyDir = nodePath.join(tmpDir, "apply-system");

  // A shared custom skill (source).
  nodeFs.mkdirSync(nodePath.join(customDir, "my-skill"), { recursive: true });
  nodeFs.writeFileSync(nodePath.join(customDir, "my-skill", "SKILL.md"), "# my-skill\nshared body\n");

  // A bundled system skill in both source and target trees; only the source
  // carries an operator NOTES.md refinement.
  for (const root of [sysDir, sysApplyDir]) {
    nodeFs.mkdirSync(nodePath.join(root, "sys-skill"), { recursive: true });
    nodeFs.writeFileSync(nodePath.join(root, "sys-skill", "SKILL.md"), "# sys-skill\nbundled body\n");
  }
  nodeFs.writeFileSync(nodePath.join(sysDir, "sys-skill", "NOTES.md"), "operator refinement\n");

  configureSkillRoots([customDir]);
  configureSystemSkillRoots([sysDir]);
  configureSkillApplyRoot(customApplyDir);
  configureSystemNoteApplyRoots([sysApplyDir]);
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

/** The authoritative sidecar manifest an export writes beside its parts. */
function readMasterManifest(exportId: string): MasterManifest {
  const path = nodePath.join(
    dataDir(),
    "backups",
    "exports",
    exportId,
    `export-${exportId}.master-manifest.json`,
  );
  return JSON.parse(nodeFs.readFileSync(path, "utf-8")) as MasterManifest;
}

function runExport(selection: Selection): Promise<ExportRecord> {
  return new Promise((resolve, reject) => {
    try {
      startExport({
        selection,
        scope: { kind: "global" },
        flags: {
          includeDependencies: false,
          includeWorkspaceFiles: false,
          includeSecrets: false,
          skipOnError: false,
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

describe("shared-skill + system-note backup", () => {
  it("exports only custom skills (not the system skill) and the system note", async () => {
    const rec = await runExport({ skills: "all", systemNotes: "all" });
    expect(rec.status).toBe("ready");

    const imp = createImportRecord("tester");
    const staging = importStagingDir(imp.id);
    const exportDir = nodePath.join(dataDir(), "backups", "exports", rec.id);
    for (const f of nodeFs.readdirSync(exportDir).filter((f) => f.startsWith("export-") && f.endsWith(".zip"))) {
      nodeFs.copyFileSync(nodePath.join(exportDir, f), nodePath.join(staging, f));
      await onPartUploaded(imp.id, nodePath.join(staging, f), f);
    }

    const diff = await previewImport(imp.id);
    // The shared custom skill and the system note travel; the bundled system
    // skill itself ("sys-skill" as a "skill") does NOT.
    expect(diff.entities.some((e) => e.type === "skill" && e.id === "my-skill")).toBe(true);
    expect(diff.entities.some((e) => e.type === "systemNote" && e.id === "sys-skill")).toBe(true);
    expect(diff.entities.some((e) => e.type === "skill" && e.id === "sys-skill")).toBe(false);

    const result = await applyImport(imp.id, { perEntity: {}, missingDeps: "abort" });
    expect(result.applied).toBeGreaterThanOrEqual(2);

    // Shared skill restored into the custom-skills apply root.
    expect(nodeFs.readFileSync(nodePath.join(customApplyDir, "my-skill", "SKILL.md"), "utf-8")).toContain(
      "shared body",
    );
    // System note restored into the SHARED notes home (custom-skills apply root),
    // NOT the deploy-managed system skill dir (skills-sync would overwrite that).
    expect(
      nodeFs.readFileSync(nodePath.join(customApplyDir, "sys-skill", "NOTES.md"), "utf-8"),
    ).toContain("operator refinement");
    // The bundled system skill body stays untouched in the system apply root.
    expect(nodeFs.readFileSync(nodePath.join(sysApplyDir, "sys-skill", "SKILL.md"), "utf-8")).toContain(
      "bundled body",
    );
  });

  it("skips a system note when the matching skill is absent on the target", async () => {
    const rec = await runExport({ systemNotes: "all" });
    expect(rec.status).toBe("ready");

    // Target system tree WITHOUT sys-skill present.
    const emptySysApply = nodePath.join(tmpDir, "apply-system-empty");
    nodeFs.mkdirSync(emptySysApply, { recursive: true });
    configureSystemNoteApplyRoots([emptySysApply]);

    const imp = createImportRecord("tester");
    const staging = importStagingDir(imp.id);
    const exportDir = nodePath.join(dataDir(), "backups", "exports", rec.id);
    for (const f of nodeFs.readdirSync(exportDir).filter((f) => f.startsWith("export-") && f.endsWith(".zip"))) {
      nodeFs.copyFileSync(nodePath.join(exportDir, f), nodePath.join(staging, f));
      await onPartUploaded(imp.id, nodePath.join(staging, f), f);
    }
    await previewImport(imp.id);
    const result = await applyImport(imp.id, { perEntity: {}, missingDeps: "abort" });
    // Nothing attaches; the note is skipped, not an error.
    expect(result.applied).toBe(0);
    expect(nodeFs.existsSync(nodePath.join(emptySysApply, "sys-skill"))).toBe(false);
  });
});

describe("a custom-skills folder with no SKILL.md", () => {
  // Live on the test instance, 2026-10-01: a real instance's custom-skills
  // holds folders with only the operator's NOTES.md for a bundled skill (the
  // two-home notes model; a restored system note lands there too). The packer
  // recorded each as `skills/<name>/SKILL.md`, a file the archive did not
  // hold, and every preview of the instance's backup failed on it.
  it("is recorded by a file it really holds, previews, and restores as its files", async () => {
    nodeFs.mkdirSync(nodePath.join(customDir, "bundled-notes", "refs"), { recursive: true });
    nodeFs.writeFileSync(nodePath.join(customDir, "bundled-notes", "NOTES.md"), "only the operator's notes\n");
    nodeFs.writeFileSync(nodePath.join(customDir, "bundled-notes", "refs", "a.txt"), "a reference\n");
    const rec = await runExport({ skills: "all" });

    const recorded = readMasterManifest(rec.id).entities.find((e) => e.type === "skill" && e.id === "bundled-notes");
    expect(recorded).toMatchObject({ path: "skills/bundled-notes/NOTES.md", bytes: "only the operator's notes\n".length });
    expect(recorded?.sha256).toMatch(/^[0-9a-f]{64}$/);
    // A folder with a SKILL.md is still recorded by it.
    expect(readMasterManifest(rec.id).entities.find((e) => e.id === "my-skill")?.path).toBe("skills/my-skill/SKILL.md");

    const imp = createImportRecord("tester");
    const staging = importStagingDir(imp.id);
    const exportDir = nodePath.join(dataDir(), "backups", "exports", rec.id);
    for (const f of nodeFs.readdirSync(exportDir).filter((f) => f.startsWith("export-") && f.endsWith(".zip"))) {
      nodeFs.copyFileSync(nodePath.join(exportDir, f), nodePath.join(staging, f));
      await onPartUploaded(imp.id, nodePath.join(staging, f), f);
    }
    const diff = await previewImport(imp.id);
    expect(diff.itemProblems).toEqual([]);
    expect(diff.entities.map((e) => e.id).toSorted()).toEqual(["bundled-notes", "my-skill"]);

    await applyImport(imp.id, { perEntity: {}, missingDeps: "abort" });
    expect(nodeFs.readFileSync(nodePath.join(customApplyDir, "bundled-notes", "NOTES.md"), "utf-8")).toBe(
      "only the operator's notes\n",
    );
    expect(nodeFs.readFileSync(nodePath.join(customApplyDir, "bundled-notes", "refs", "a.txt"), "utf-8")).toBe(
      "a reference\n",
    );
    expect(nodeFs.existsSync(nodePath.join(customApplyDir, "bundled-notes", "SKILL.md"))).toBe(false);
  });
});

describe("an empty skill directory does not abort the export", () => {
  // verify-65, live on mai: one empty directory under custom-skills
  // (`acp-router`) made `backup.export.start` with selection {skills:"all"}
  // fail outright, so the instance could not be backed up at all. An empty
  // skill directory is an empty artefact, not a packer failure.
  it("skips the empty skill, packs the others, and records what it left out", async () => {
    nodeFs.mkdirSync(nodePath.join(customDir, "empty-skill"), { recursive: true });

    const rec = await runExport({ skills: "all" });
    expect(rec.status).toBe("ready");

    const master = readMasterManifest(rec.id);
    // The real skill is in the archive.
    expect(master.entities.filter((e) => e.type === "skill").map((e) => e.id)).toEqual([
      "my-skill",
    ]);
    // And the empty one is named, with a reason, rather than silently absent.
    expect(master.skipped).toEqual([
      { type: "skill", id: "empty-skill", reason: "skill directory is empty: empty-skill" },
    ]);
  });

  it("records the skip in the export.ready audit entry, which the status RPC reads", async () => {
    nodeFs.mkdirSync(nodePath.join(customDir, "empty-skill"), { recursive: true });

    const rec = await runExport({ skills: "all" });
    const [ready] = listAudit(1, 0, { action: "export.ready", targetId: rec.id });

    expect(ready.details?.skippedCount).toBe(1);
    expect(ready.details?.skipped).toEqual([
      { type: "skill", id: "empty-skill", reason: "skill directory is empty: empty-skill" },
    ]);
  });

  it("skips it even with skipOnError false, which is the flag that used to decide", async () => {
    // runExport sets skipOnError:false. Before the fix that flag was the only
    // thing standing between an empty directory and an aborted export, and it
    // defaults off -- so the default path was the broken one.
    nodeFs.mkdirSync(nodePath.join(customDir, "empty-skill"), { recursive: true });
    await expect(runExport({ skills: "all" })).resolves.toMatchObject({ status: "ready" });
  });

  it("CONTROL: with no empty directory nothing is skipped", async () => {
    // The skip is about the empty directory and not a general suppression. If
    // this case ever reported a skip, the fix would be hiding real failures.
    nodeFs.mkdirSync(nodePath.join(customDir, "second-skill"), { recursive: true });
    nodeFs.writeFileSync(
      nodePath.join(customDir, "second-skill", "SKILL.md"),
      "# second-skill\nbody\n",
    );

    const rec = await runExport({ skills: "all" });
    const master = readMasterManifest(rec.id);

    expect(master.skipped).toBeUndefined();
    expect(master.entities.filter((e) => e.type === "skill").map((e) => e.id).sort()).toEqual([
      "my-skill",
      "second-skill",
    ]);
  });

  it("CONTROL: a real packer failure still aborts when skipOnError is false", async () => {
    // The narrow point of the change: an EMPTY entity is always skipped, a
    // FAILING one still obeys the flag. Selecting a skill that is not on disk
    // at all is a failure, not an empty artefact.
    await expect(runExport({ skills: ["no-such-skill"] })).rejects.toThrow(
      /skill not found: no-such-skill/,
    );
  });
});
