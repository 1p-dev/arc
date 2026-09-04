/**
 * The export surface of the three large backup modules, pinned name by name.
 *
 * `apply.ts`, `pack.ts` and `import.ts` are each over the 800-line rule of
 * thumb and are being split into sibling modules, with the original file left
 * as the entry point that re-exports them. A split's characteristic failures
 * are both invisible to everything else in the ladder:
 *
 *   - a GAINED export, when a helper that was private has to be exported so a
 *     sibling can reach it, quietly widening the module's public surface
 *   - a LOST export, when a name follows its body into a sibling and nobody
 *     re-exports it (three did exactly that in chunk 20's split)
 *
 * The seam-parity test does not see either, because these modules are not the
 * seam. The import-graph budget does not see either, because the module count
 * is about reach, not names. The type-check only sees a lost export if some
 * file still imports it, and a gained one never.
 *
 * So the surface is written down here BEFORE the cut, and any change to it has
 * to be a deliberate edit to this file.
 */
import { describe, expect, it } from "vitest";
import * as apply from "./apply.js";
import * as importer from "./import.js";
import * as pack from "./pack.js";

/** Runtime exports only: `import * as` cannot see type-only ones. */
function surfaceOf(module: object): string[] {
  return Object.keys(module).toSorted();
}

const APPLY_SURFACE = [
  "agentApplier",
  "backupSkillApplyRoot",
  "backupSystemNoteApplyRoots",
  "chatApplier",
  "clearBackupApplyRootOverridesForTests",
  "configureSkillApplyRoot",
  "configureSystemNoteApplyRoots",
  "contactListApplier",
  "flowApplier",
  "flowProviderApplier",
  "getApplier",
  "hasApplier",
  "jobApplier",
  "memorySystemApplier",
  "projectSkillApplier",
  "rewriteSessionKeyAgent",
  "scheduledTaskApplier",
  "skillApplier",
  "systemNoteApplier",
  "workspaceApplier",
];

const PACK_SURFACE = [
  "CHAT_BUNDLE_VERSION",
  "EmptyEntityError",
  "agentPacker",
  "assertPortableFlowSourceRoot",
  "backupSkillRoots",
  "backupSystemSkillRoots",
  "chatPacker",
  "clearBackupSkillRootOverridesForTests",
  "configureSkillRoots",
  "configureSystemSkillRoots",
  "contactListPacker",
  "flowArchiveSegment",
  "flowPacker",
  "flowProviderPacker",
  "getPacker",
  "hasPacker",
  "jobPacker",
  "listEntityCandidates",
  "maskBundleStrings",
  "memorySystemPacker",
  "portableChatRuntime",
  "projectSkillArchiveBase",
  "projectSkillPacker",
  "scheduledTaskPacker",
  "skillPacker",
  "splitFlowId",
  "systemNotePacker",
  // Generator functions. They are on the surface, and a grep for
  // `export function <name>` does not see `export function*` -- which is how
  // they were missing from this list on its first run.
  "walkFiles",
  "walkFilesAsync",
  "workspacePacker",
];

const IMPORT_SURFACE = [
  "applyImport",
  "createImportRecord",
  "importStagingDir",
  "onPartUploaded",
  "planImport",
  "previewImport",
  "safeStagingPath",
];

describe("the backup modules' export surfaces are fixed across the splits", () => {
  it("apply.ts exports exactly these names", () => {
    expect(surfaceOf(apply)).toEqual(APPLY_SURFACE);
  });

  it("pack.ts exports exactly these names", () => {
    expect(surfaceOf(pack)).toEqual(PACK_SURFACE);
  });

  it("import.ts exports exactly these names", () => {
    expect(surfaceOf(importer)).toEqual(IMPORT_SURFACE);
  });

  it("every applier and packer the registries can hand back is on the surface", () => {
    // A second route to the same answer. The lists above are hand-written, so
    // a name dropped from a list AND from the module would agree with itself;
    // the registries are built from the module's own values, so they catch it.
    for (const type of [
      "agent",
      "skill",
      "projectSkill",
      "systemNote",
      "workspace",
      "job",
      "flow",
      "flowProvider",
      "memorySystem",
      "scheduledTask",
      "contactList",
      "chat",
    ] as const) {
      expect(pack.hasPacker(type), `packer for ${type}`).toBe(true);
      expect(apply.hasApplier(type), `applier for ${type}`).toBe(true);
      expect(PACK_SURFACE, `packer for ${type} on the surface`).toContain(`${type}Packer`);
      expect(APPLY_SURFACE, `applier for ${type} on the surface`).toContain(`${type}Applier`);
    }
  });

  it("the entry points keep their identity: a re-export is the same object", () => {
    // After the split these names come from siblings. `toBe` rather than
    // `toBeDefined`, because the failure that matters is a name re-exported
    // from the wrong place, or a second copy of a registry.
    expect(pack.getPacker("agent")).toBe(pack.agentPacker);
    expect(apply.getApplier("agent")).toBe(apply.agentApplier);
    expect(pack.getPacker("flow")).toBe(pack.flowPacker);
    expect(apply.getApplier("flow")).toBe(apply.flowApplier);
  });
});
