/**
 * The skills the image ships, as operator extensions need to know them: which
 * names are bundled (a package's `forceLoad` is checked against them, and a
 * persisted nano-* name that neither the bundle nor a package provides is
 * stale), and where a host rule's bundled copy lives.
 *
 * The bundle is `<runtime package>/assets`: `skills/`, `skill-data/` and
 * `skills-agent/<role>/`, found through the same resolver the skills sync
 * uses (agents/skills/bundled-dir.ts). It is part of the image and does not
 * change while the process runs, so it is listed once.
 */

import fs from "node:fs";
import path from "node:path";
import { resolveBundledSkillsDir } from "../../agents/skills/bundled-dir.js";

const SKILL_FILE = "SKILL.md";
const SKILL_DATA_DIR = "skill-data";
const ROLE_SKILLS_DIR = "skills-agent";

/** The bundled skills and skill-data folders, in the order a host rule's bundled copy is read. */
export function bundledHostRuleFiles(skillName: string): string[] {
  const skillsDir = resolveBundledSkillsDir();
  if (!skillsDir) {
    return [];
  }
  return [
    path.join(skillsDir, skillName, SKILL_FILE),
    path.join(skillsDir, "..", SKILL_DATA_DIR, skillName, SKILL_FILE),
  ];
}

function listDirs(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

/** The folders under `dir` that hold a SKILL.md. */
function skillFolderNames(dir: string): string[] {
  return listDirs(dir).filter((name) => fs.existsSync(path.join(dir, name, SKILL_FILE)));
}

function readBundledSkillNames(): ReadonlySet<string> | null {
  const skillsDir = resolveBundledSkillsDir();
  if (!skillsDir) {
    return null;
  }
  const root = path.dirname(skillsDir);
  const roleRoot = path.join(root, ROLE_SKILLS_DIR);
  const names = new Set([
    ...skillFolderNames(skillsDir),
    ...skillFolderNames(path.join(root, SKILL_DATA_DIR)),
    ...listDirs(roleRoot).flatMap((role) => skillFolderNames(path.join(roleRoot, role))),
  ]);
  // An empty listing is a bundle this process cannot read, not a bundle with
  // no skills: nothing may be judged stale or unknown against it.
  return names.size > 0 ? names : null;
}

let bundledNames: { names: ReadonlySet<string> | null } | undefined;

/** Every skill name the image ships, or null when the bundle cannot be found or read. */
export function getBundledSkillNames(): ReadonlySet<string> | null {
  bundledNames ??= { names: readBundledSkillNames() };
  return bundledNames.names;
}

/** Test seam: list the bundle again on the next call. */
export function resetBundledSkillNamesForTest(): void {
  bundledNames = undefined;
}
