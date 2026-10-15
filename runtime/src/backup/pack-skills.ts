// Split out of pack.ts (chunk 21). Bodies verbatim by line range.
//
// Skills in their three forms: a project-owned skill bundle, a shared custom
// skill, and an operator's NOTES.md refinement of a bundled system skill.
// The roots all three resolve through live here too.

import { readdirSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  playerOneConfigHomePath,
  resolvePlayerOneCustomSkillsDir,
  resolvePlayerOneManagedSkillsDir,
} from "../canon/paths.js";
import {
  getProjectSkill,
  listProjectSkills,
  parseProjectSkillEntityId,
  projectSkillEntityId,
  resolveProjectSkillDirectory,
  type ProjectSkillRef,
} from "../projects/skills-store.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { leftOutAsSecret, walkFilesAsync } from "./pack-files.js";
import { EmptyEntityError } from "./pack-types.js";
import type { EntityPacker, ListedEntity } from "./pack-types.js";
import { countFromAll, listPageFromAll } from "./paging.js";
import { sha256Buffer } from "./zip-stream.js";

export function projectSkillArchiveBase(ref: ProjectSkillRef): string {
  return ["projectSkills", encodeURIComponent(ref.projectId), ref.library, encodeURIComponent(ref.name)].join("/");
}

// ---------------------------------------------------------------------------
// Project-skill packer: a complete project-owned skill bundle plus its
// visibility metadata. Project identity is part of the entity id rather than
// an ordinary project membership because a project skill has exactly one
// owner and may share its name with a skill in another project.
// ---------------------------------------------------------------------------

export const projectSkillPacker: EntityPacker = {
  type: "projectSkill",
  async list(selection, context) {
    if (selection !== "all") {
      return selection.map((id) => {
        const ref = parseProjectSkillEntityId(id);
        return { id, name: ref.name };
      });
    }
    const listed = await Promise.all((context?.projectIds ?? []).map((projectId) => listProjectSkills(projectId)));
    return listed.flat().map((skill) => ({
      id: projectSkillEntityId(skill),
      name: skill.name,
    }));
  },
  listPage: (request, context) => listPageFromAll(projectSkillPacker, request, context),
  count: (context) => countFromAll(projectSkillPacker, context),
  deps() {
    return [];
  },
  async pack(id, ctx) {
    const ref = parseProjectSkillEntityId(id);
    const metadata = await getProjectSkill(ref);
    if (!metadata) {
      throw new Error(`project skill not found: ${id}`);
    }
    const directory = resolveProjectSkillDirectory(ref);
    const basePath = projectSkillArchiveBase(ref);
    const primaryPath = `${basePath}/SKILL.md`;
    let primarySha = "";
    let primaryBytes = 0;
    let anyFile = false;
    for await (const file of walkFilesAsync(directory)) {
      const entryName = `${basePath}/${file.relPath}`;
      if (leftOutAsSecret(ctx, file.relPath, entryName)) {
        continue;
      }
      await ctx.writer.appendFile(file.absPath, entryName);
      anyFile = true;
      if (file.relPath === "SKILL.md") {
        const data = await readFile(file.absPath);
        primarySha = sha256Buffer(data);
        primaryBytes = data.length;
      }
    }
    if (!anyFile || !primarySha) {
      throw new Error(`project skill bundle is missing SKILL.md: ${id}`);
    }
    return {
      type: "projectSkill",
      id,
      name: ref.name,
      path: primaryPath,
      sha256: primarySha,
      bytes: primaryBytes,
      deps: [],
      partNumber: ctx.writer.openPartNumber,
      logicalKey: id,
      projectSkill: {
        sourceProjectId: ref.projectId,
        library: ref.library,
        visibility: metadata.visibility,
      },
    };
  },
};

// ---------------------------------------------------------------------------
// Shared-skill packer: copies a SHARED custom skill dir verbatim. Its roots are
// the custom-skills dir(s) only — bundled system skills are NEVER exported. The
// one exception is their operator refinements, handled by the systemNote packer.
// ---------------------------------------------------------------------------

/**
 * The export-side skill roots come from the canon, and are ONE record per
 * process when a caller overrides them.
 *
 * They used to be handed in by `plugin/index.ts`, which built them as
 * `os.homedir()` + a hard-coded `.1p` segment. That is the same fact the
 * runtime's own skill catalogue resolves through `resolvePlayerOneConfigHome()` and
 * `resolvePlayerOneCustomSkillsDir()` (`agents/skills/catalog/wiring.ts`), so this
 * reads it from there instead of taking a second answer on trust.
 *
 * The override still exists because tests need to point the packer at a
 * fixture, and it is a record per process for the same reason the rest of this
 * domain's state is: the plugin reaches this module through
 * `player-one/plugin-sdk/player-one-backup`, so it is evaluated in two graphs.
 */
export interface BackupSkillRoots {
  /** null = not overridden; the canon answers. */
  skillRoots: string[] | null;
  systemSkillRoots: string[] | null;
}

export const SKILL_ROOTS_SLOT = Symbol.for("player-one.backup.skill-roots");

export function skillRootsState(): BackupSkillRoots {
  return resolveGlobalSingleton<BackupSkillRoots>(SKILL_ROOTS_SLOT, () => ({
    skillRoots: null,
    systemSkillRoots: null,
  }));
}

/** Where SHARED custom skills live: `<configHome>/custom-skills`. */
export function effectiveSkillRoots(): string[] {
  return skillRootsState().skillRoots ?? [resolvePlayerOneCustomSkillsDir()];
}

/**
 * Where BUNDLED system skills live: `<configHome>/skills` and
 * `<configHome>/skill-data`, the same two trees skills-sync maintains.
 */
export function effectiveSystemSkillRoots(): string[] {
  return (
    skillRootsState().systemSkillRoots ?? [resolvePlayerOneManagedSkillsDir(), playerOneConfigHomePath("skill-data")]
  );
}

/** The roots the shared-skill packer walks. The canon's answer unless overridden. */
export function backupSkillRoots(): string[] {
  return effectiveSkillRoots();
}

/** The bundled system-skill roots the systemNote packer harvests from. */
export function backupSystemSkillRoots(): string[] {
  return effectiveSystemSkillRoots();
}

/** Override the SHARED custom-skill roots (the "skill" entity). Tests only. */
export function configureSkillRoots(roots: string[]): void {
  skillRootsState().skillRoots = roots.slice();
}

/** Roots for BUNDLED system skills — used ONLY to harvest NOTES.md refinements
 *  (the "systemNote" entity). The skills themselves are never exported.
 *  Since the skill-notes two-home model (2026-07), notes live in the shared
 *  custom-skills home and ride along with the "skill" entity instead — these
 *  roots only yield systemNotes on instances that haven't migrated yet. */
export function configureSystemSkillRoots(roots: string[]): void {
  skillRootsState().systemSkillRoots = roots.slice();
}

/**
 * Drop both overrides so the canon answers again.
 *
 * The state is on a process-wide slot, so `vi.resetModules()` hands a test a
 * fresh module and the SAME record: without this, one suite's fixture roots
 * would be another suite's "canon" answer.
 */
export function clearBackupSkillRootOverridesForTests(): void {
  const state = skillRootsState();
  state.skillRoots = null;
  state.systemSkillRoots = null;
}

export function findSkillDir(id: string): string | null {
  for (const root of effectiveSkillRoots()) {
    const candidate = join(root, id);
    try {
      if (statSync(candidate).isDirectory()) {
        return candidate;
      }
    } catch {
      // not here, try next
    }
  }
  return null;
}

export function listAllSkills(): ListedEntity[] {
  const seen = new Set<string>();
  const out: ListedEntity[] = [];
  for (const root of effectiveSkillRoots()) {
    let entries: string[];
    try {
      entries = readdirSync(root);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (seen.has(name)) {
        continue;
      }
      const abs = join(root, name);
      try {
        if (!statSync(abs).isDirectory()) {
          continue;
        }
      } catch {
        continue;
      }
      seen.add(name);
      out.push({ id: name, name });
    }
  }
  return out.toSorted((a, b) => a.id.localeCompare(b.id));
}

/** Locate a bundled system skill's NOTES.md across the system roots. */
export function findSystemNoteFile(id: string): string | null {
  for (const root of effectiveSystemSkillRoots()) {
    const candidate = join(root, id, "NOTES.md");
    try {
      if (statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // not here, try next
    }
  }
  return null;
}

/** List bundled system skills that carry an operator NOTES.md refinement. */
export function listSkillsWithNotes(): ListedEntity[] {
  const seen = new Set<string>();
  const out: ListedEntity[] = [];
  for (const root of effectiveSystemSkillRoots()) {
    let entries: string[];
    try {
      entries = readdirSync(root);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (seen.has(name)) {
        continue;
      }
      try {
        if (!statSync(join(root, name, "NOTES.md")).isFile()) {
          continue;
        }
      } catch {
        continue;
      }
      seen.add(name);
      out.push({ id: name, name });
    }
  }
  return out.toSorted((a, b) => a.id.localeCompare(b.id));
}

/** A shared skill's primary file, by preference; any other file the folder holds comes after these. */
const SKILL_PRIMARY_FILES: readonly string[] = ["SKILL.md", "_meta.json", "NOTES.md"];

export const skillPacker: EntityPacker = {
  type: "skill",
  list(selection) {
    if (selection === "all") {
      return listAllSkills();
    }
    return selection.map((id) => ({ id, name: id }));
  },
  listPage: (request, context) => listPageFromAll(skillPacker, request, context),
  count: (context) => countFromAll(skillPacker, context),
  deps() {
    return [];
  },
  async pack(id, ctx) {
    const dir = findSkillDir(id);
    if (!dir) {
      throw new Error(`skill not found: ${id}`);
    }
    const basePath = `skills/${id}`;
    // The entity's primary file is one the folder really holds: its SKILL.md,
    // else its _meta.json, else its NOTES.md, else the first file written. A
    // custom-skills folder may hold only an operator's NOTES.md for a bundled
    // skill (the two-home notes model), and it travels as files all the same:
    // naming a SKILL.md it does not have made every restore of the backup fail
    // its preview ("missing entity file in archive").
    let primary: { rank: number; entryName: string; absPath: string } | null = null;
    for await (const f of walkFilesAsync(dir)) {
      // Same redaction gate every other file-tree packer applies: never ship a
      // secret-named file (.env, *.pem, credentials, ...) without includeSecrets.
      const entryName = `${basePath}/${f.relPath}`;
      if (leftOutAsSecret(ctx, f.relPath, entryName)) {
        continue;
      }
      await ctx.writer.appendFile(f.absPath, entryName);
      const rank = SKILL_PRIMARY_FILES.indexOf(f.relPath);
      const ranked = rank < 0 ? SKILL_PRIMARY_FILES.length : rank;
      if (!primary || ranked < primary.rank) {
        primary = { rank: ranked, entryName, absPath: f.absPath };
      }
    }
    if (!primary) {
      // Not a failure: an empty skill directory is an empty artefact. It used
      // to throw a plain Error, which aborted the WHOLE export -- one stray
      // empty directory under custom-skills and an instance could not be backed
      // up at all (verify-65 on mai: `acp-router`).
      throw new EmptyEntityError("skill", id, `skill directory is empty: ${id}`);
    }
    const primaryContent = await readFile(primary.absPath);
    return {
      type: "skill",
      id,
      name: id,
      path: primary.entryName,
      sha256: sha256Buffer(primaryContent),
      bytes: primaryContent.length,
      deps: [],
      partNumber: ctx.writer.openPartNumber,
    };
  },
};

// ---------------------------------------------------------------------------
// System-note packer: an operator NOTES.md refinement saved onto a BUNDLED
// system skill. The skill itself is never exported — only the NOTES.md travels.
// id = the system skill's name.
// ---------------------------------------------------------------------------

export const systemNotePacker: EntityPacker = {
  type: "systemNote",
  list(selection) {
    if (selection === "all") {
      return listSkillsWithNotes();
    }
    return selection.map((id) => ({ id, name: id }));
  },
  listPage: (request, context) => listPageFromAll(systemNotePacker, request, context),
  count: (context) => countFromAll(systemNotePacker, context),
  deps() {
    return [];
  },
  async pack(id, ctx) {
    const file = findSystemNoteFile(id);
    if (!file) {
      throw new Error(`system note (NOTES.md) not found for skill: ${id}`);
    }
    const { readFile } = await import("node:fs/promises");
    const buf = await readFile(file);
    const path = `system-notes/${id}/NOTES.md`;
    await ctx.writer.append(path, buf);
    return {
      type: "systemNote",
      id,
      name: id,
      path,
      sha256: sha256Buffer(buf),
      bytes: buf.length,
      deps: [],
      partNumber: ctx.writer.openPartNumber,
    };
  },
};
