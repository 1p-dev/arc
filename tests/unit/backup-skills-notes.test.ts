import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { setDbPathForTests, closeDb, dataDir } from "easy/plugin-sdk/easy-orchestration-db";
import {
  configureSkillRoots,
  configureSystemSkillRoots,
} from "../../easyclaw/src/backup/pack.js";
import {
  configureSkillApplyRoot,
  configureSystemNoteApplyRoots,
} from "../../easyclaw/src/backup/apply.js";
import { startExport } from "../../easyclaw/src/backup/export.js";
// The record type is the registry's; export.js imports it without re-exporting.
import type { ExportRecord } from "../../easyclaw/src/backup/registry.js";
import {
  applyImport,
  createImportRecord,
  importStagingDir,
  onPartUploaded,
  previewImport,
} from "../../easyclaw/src/backup/import.js";
import type { Selection } from "../../easyclaw/src/backup/manifest.js";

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
        onPartFinalized: async ({ filename }) => ({ serveToken: `tok-${filename}` }), // secret-scan-ok (test fixture)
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
