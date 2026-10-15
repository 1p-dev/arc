// Split out of apply.ts (chunk 21). Bodies verbatim by line range.
//
// Skills in their three forms, and the roots all three resolve through.

import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mergeNoteContents } from "../agents/skills/notes.js";
import {
  playerOneConfigHomePath,
  resolvePlayerOneCustomSkillsDir,
  resolvePlayerOneManagedSkillsDir,
} from "../canon/paths.js";
import {
  createProjectSkill,
  deleteProjectSkillPermanently,
  getProjectSkill,
  parseProjectSkillEntityId,
  projectSkillEntityId,
  resolveProjectSkillDirectory,
  setProjectSkillVisibility,
  updateProjectSkill,
  type ProjectSkillRef,
} from "../projects/skills-store.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { assertUnder, listFilesRel, mergeDirWithUndo } from "./apply-fs.js";
import type { EntityApplier } from "./apply-types.js";
import type { ManifestEntity } from "./manifest.js";
import { projectSkillArchiveBase } from "./pack.js";

// ---------------------------------------------------------------------------
// Skill applier
// ---------------------------------------------------------------------------

/**
 * The import-side skill roots come from the canon, and are ONE record per
 * process when a caller overrides them. Same change and same reasons as
 * `skillRootsState` in `pack.ts`: they used to be handed in by
 * `plugin/index.ts` as `os.homedir()` + a hard-coded `.1p` segment, and
 * the runtime already resolves that fact through the canon.
 *
 * An unconfigured apply root used to be a real state -- the applier threw
 * "skill apply root not configured" -- and it no longer is, because the canon
 * always answers. The throw stays for the override path.
 */
export interface BackupApplyRoots {
  /** null = not overridden; the canon answers. */
  skillApplyRoot: string | null;
  systemNoteApplyRoots: string[] | null;
}

export const APPLY_ROOTS_SLOT = Symbol.for("player-one.backup.apply-roots");

export function applyRootsState(): BackupApplyRoots {
  return resolveGlobalSingleton<BackupApplyRoots>(APPLY_ROOTS_SLOT, () => ({
    skillApplyRoot: null,
    systemNoteApplyRoots: null,
  }));
}

/** Where an imported shared skill is written: `<configHome>/custom-skills`. */
export function effectiveSkillApplyRoot(): string {
  return applyRootsState().skillApplyRoot ?? resolvePlayerOneCustomSkillsDir();
}

/** The bundled system-skill trees, used only to check a skill exists here. */
export function effectiveSystemNoteApplyRoots(): string[] {
  return (
    applyRootsState().systemNoteApplyRoots ?? [
      resolvePlayerOneManagedSkillsDir(),
      playerOneConfigHomePath("skill-data"),
    ]
  );
}

/** Where an imported shared skill lands. The canon's answer unless overridden. */
export function backupSkillApplyRoot(): string {
  return effectiveSkillApplyRoot();
}

/** The bundled system-skill roots the systemNote applier gates on. */
export function backupSystemNoteApplyRoots(): string[] {
  return effectiveSystemNoteApplyRoots();
}

/** Override the directory imported skill folders are written to. Tests only. */
export function configureSkillApplyRoot(root: string): void {
  applyRootsState().skillApplyRoot = root;
}

export const skillApplier: EntityApplier = {
  type: "skill",
  exists(id) {
    const skillApplyRoot = effectiveSkillApplyRoot();
    try {
      return statSync(join(skillApplyRoot, id)).isDirectory();
    } catch {
      return false;
    }
  },
  async apply(entity, ctx) {
    const skillApplyRoot = effectiveSkillApplyRoot();
    if (ctx.resolution === "skip" && this.exists(entity.id)) {
      return false;
    }
    // entity.id comes from a (possibly hostile) manifest and is used as a path
    // segment — guard against traversal out of staging or the skills root.
    const srcDir = assertUnder(join(ctx.stagingDir, "skills"), entity.id);
    const destDir = assertUnder(skillApplyRoot, entity.id);
    mergeDirWithUndo(ctx, destDir, srcDir);
    return true;
  },
};

// ---------------------------------------------------------------------------
// Project-skill applier
// ---------------------------------------------------------------------------

export function projectSkillFilesFromDirectory(directory: string): Array<{
  filePath: string;
  content: Buffer;
}> {
  return listFilesRel(directory).map((filePath) => ({
    filePath,
    content: readFileSync(join(directory, filePath)),
  }));
}

export function validateProjectSkillManifestEntity(entity: ManifestEntity): ProjectSkillRef {
  const source = parseProjectSkillEntityId(entity.id);
  const metadata = entity.projectSkill;
  if (
    !metadata ||
    metadata.sourceProjectId !== source.projectId ||
    metadata.library !== source.library ||
    !["force", "hint", "search", "routed"].includes(metadata.visibility)
  ) {
    throw new Error(`invalid project skill manifest metadata: ${entity.id}`);
  }
  return source;
}

export const projectSkillApplier: EntityApplier = {
  type: "projectSkill",
  exists(id) {
    try {
      return existsSync(resolveProjectSkillDirectory(parseProjectSkillEntityId(id)));
    } catch {
      return false;
    }
  },
  async apply(entity, ctx) {
    const source = validateProjectSkillManifestEntity(entity);
    const target = parseProjectSkillEntityId(ctx.targetId ?? entity.id);
    const sourceDirectory = assertUnder(ctx.stagingDir, projectSkillArchiveBase(source));
    const incomingFiles = projectSkillFilesFromDirectory(sourceDirectory);
    if (!incomingFiles.some((file) => file.filePath === "SKILL.md")) {
      throw new Error(`project skill archive is missing SKILL.md: ${entity.id}`);
    }

    const existed = this.exists(projectSkillEntityId(target));
    if (ctx.resolution === "skip" && existed) {
      return false;
    }
    const targetDirectory = resolveProjectSkillDirectory(target);
    const priorFiles = existed ? projectSkillFilesFromDirectory(targetDirectory) : null;
    const priorMetadata = existed ? await getProjectSkill(target) : null;
    ctx.fsUndo?.push(async () => {
      if (priorFiles) {
        await updateProjectSkill({ ...target, files: priorFiles });
        if (priorMetadata) {
          await setProjectSkillVisibility({
            projectId: target.projectId,
            name: target.name,
            visibility: priorMetadata.visibility,
          });
        }
      } else {
        try {
          await deleteProjectSkillPermanently(target);
        } catch {
          // The forward write may have failed before creating the target.
        }
      }
    });

    if (existed) {
      await updateProjectSkill({ ...target, files: incomingFiles });
    } else {
      await createProjectSkill({ ...target, files: incomingFiles });
    }
    await setProjectSkillVisibility({
      projectId: target.projectId,
      name: target.name,
      visibility: entity.projectSkill!.visibility,
    });
    return true;
  },
};

// ---------------------------------------------------------------------------
// System-note applier: restore an operator NOTES.md refinement for a BUNDLED
// system skill. The gate stays "only if that skill is present on this
// instance" (checked against the bundled dirs), but the restore destination
// is the SHARED notes home (`<skillApplyRoot>/<id>/NOTES.md`, i.e.
// custom-skills) — never the deploy-managed skill dir itself, which
// skills-sync overwrites and which loaders no longer read notes from. An
// existing shared NOTES.md is merged, not clobbered.
// ---------------------------------------------------------------------------

/** Directories holding bundled system skills (the config home's `skills` and
 *  `skill-data`) — used only to check the skill exists here. */
export function clearBackupApplyRootOverridesForTests(): void {
  const state = applyRootsState();
  state.skillApplyRoot = null;
  state.systemNoteApplyRoots = null;
}

export function configureSystemNoteApplyRoots(roots: string[]): void {
  applyRootsState().systemNoteApplyRoots = roots.slice();
}

/** The system-skill dir for `id` across the apply roots, or null if absent. */
export function findSystemSkillDirForApply(id: string): string | null {
  for (const root of effectiveSystemNoteApplyRoots()) {
    const dir = join(root, id);
    try {
      if (statSync(dir).isDirectory()) {
        return dir;
      }
    } catch {
      // try next root
    }
  }
  return null;
}

export const systemNoteApplier: EntityApplier = {
  type: "systemNote",
  exists(id) {
    // Notes live in the shared home now — that's what a restore would touch.
    const skillApplyRoot = effectiveSkillApplyRoot();
    try {
      return statSync(join(assertUnder(skillApplyRoot, id), "NOTES.md")).isFile();
    } catch {
      return false;
    }
  },
  async apply(entity, ctx) {
    if (ctx.resolution === "skip" && this.exists(entity.id)) {
      return false;
    }
    // assertUnder validates the (untrusted) id can't escape the staging dir.
    const srcFile = join(assertUnder(join(ctx.stagingDir, "system-notes"), entity.id), "NOTES.md");
    if (!existsSync(srcFile)) {
      return false;
    }
    // Only attach notes for a bundled system skill that exists on this instance.
    if (!findSystemSkillDirForApply(entity.id)) {
      return false;
    }
    const skillApplyRoot = effectiveSkillApplyRoot();
    const destDir = assertUnder(skillApplyRoot, entity.id);
    const destFile = join(destDir, "NOTES.md");
    const prior = existsSync(destFile) ? readFileSync(destFile) : null;
    ctx.fsUndo?.push(() => {
      try {
        if (prior == null) {
          rmSync(destFile, { force: true });
        } else {
          writeFileSync(destFile, prior);
        }
      } catch {
        // best effort
      }
    });
    mkdirSync(destDir, { recursive: true });
    if (prior != null && ctx.resolution === "overwrite") {
      // Merge rather than clobber: the shared file may hold newer lessons
      // saved since the backup was taken.
      writeFileSync(destFile, mergeNoteContents(prior.toString("utf-8"), readFileSync(srcFile, "utf-8")));
    } else {
      copyFileSync(srcFile, destFile);
    }
    return true;
  },
};
