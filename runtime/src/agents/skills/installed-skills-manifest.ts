/**
 * What the boot's skill sync installed: one record per bundled skill it
 * copied, with the digest of the bundled folder it copied from
 * (`skill-digest.ts`) and the md5 of the SKILL.md it wrote.
 *
 * The sync compares these digests with the ones in `skills-index.json`, so an
 * upgrade boot copies only the skills whose folders changed, removes the ones
 * the bundle dropped, and leaves every other skill alone. It used to decide
 * with one hash over every SKILL.md: any change re-read and re-compared all
 * ~430 skills, and a change to a skill's other files alone changed nothing
 * and was never copied.
 *
 * The file lives in the config home beside the directories it describes
 * (`skills/`, `skill-data/`, `skills-<role>/`), not in the state dir, so the
 * two share a fate: a replaced home volume takes the record with the skills
 * and the next boot installs everything again, where a record kept elsewhere
 * would vouch for skills that are gone. (The sync also lists each directory,
 * so a skill missing from disk is copied again whatever the record says.)
 *
 * Reading is forgiving by design. A missing file is the first boot after this
 * landed; an unreadable one, or one of another version, reads as empty; a
 * record that is malformed is dropped on its own. Each of those costs a full
 * copy of the skills it covers, never a wrong skip. The keys are checked
 * against the only shapes the sync writes, because a key names a folder the
 * sync may delete.
 */

import * as fs from "node:fs/promises";
import { playerOneConfigHomePath } from "../../canon/paths.js";
import { writeJsonAtomic } from "../../infra/json-files.js";

export const INSTALLED_SKILLS_MANIFEST_BASENAME = "skills-installed.json";

export type InstalledSkillRecord = {
  /** `skill-digest.ts` digest of the bundled folder this copy came from. */
  digest: string;
  /** md5 of the SKILL.md written, so a removal can tell our copy from a replacement. */
  md5: string;
};

export type InstalledSkillsManifestRead = {
  /** absent: no file (first boot); unreadable: not JSON, or not this version; present: read. */
  state: "absent" | "unreadable" | "present";
  /** Keyed `<install dir>/<skill name>`, the install dir relative to the config home. */
  skills: Map<string, InstalledSkillRecord>;
  /** Records dropped as malformed: their skills are copied in full. */
  dropped: number;
};

const HEX64 = /^[0-9a-f]{64}$/;
const HEX32 = /^[0-9a-f]{32}$/;
/** The install dirs the sync writes, and a folder name inside one. Nothing else is ever a key. */
const KEY = /^(skills|skill-data|skills-(main|worker|coordinator|sandbox))\/[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function isInstalledSkillKey(key: string): boolean {
  return KEY.test(key) && !key.includes("..");
}

export function installedSkillsManifestPath(): string {
  return playerOneConfigHomePath(INSTALLED_SKILLS_MANIFEST_BASENAME);
}

export async function readInstalledSkillsManifest(
  file = installedSkillsManifestPath(),
): Promise<InstalledSkillsManifestRead> {
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf-8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return { state: code === "ENOENT" ? "absent" : "unreadable", skills: new Map(), dropped: 0 };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { state: "unreadable", skills: new Map(), dropped: 0 };
  }
  const body = parsed as { version?: unknown; skills?: unknown } | null;
  if (!body || body.version !== 1 || !body.skills || typeof body.skills !== "object" || Array.isArray(body.skills)) {
    return { state: "unreadable", skills: new Map(), dropped: 0 };
  }
  const skills = new Map<string, InstalledSkillRecord>();
  let dropped = 0;
  for (const [key, value] of Object.entries(body.skills as Record<string, unknown>)) {
    const record = value as Partial<InstalledSkillRecord> | null;
    if (
      isInstalledSkillKey(key) &&
      record &&
      typeof record.digest === "string" &&
      HEX64.test(record.digest) &&
      typeof record.md5 === "string" &&
      HEX32.test(record.md5)
    ) {
      skills.set(key, { digest: record.digest, md5: record.md5 });
    } else {
      dropped += 1;
    }
  }
  return { state: "present", skills, dropped };
}

/** Whether writing `next` would change what `read` holds. */
export function installedSkillsManifestChanged(
  read: InstalledSkillsManifestRead,
  next: ReadonlyMap<string, InstalledSkillRecord>,
): boolean {
  if (read.state !== "present" || read.dropped > 0 || read.skills.size !== next.size) {
    return true;
  }
  for (const [key, record] of next) {
    const had = read.skills.get(key);
    if (!had || had.digest !== record.digest || had.md5 !== record.md5) {
      return true;
    }
  }
  return false;
}

/** Replace the manifest in one step, keys sorted so the bytes follow the content. */
export async function writeInstalledSkillsManifest(
  skills: ReadonlyMap<string, InstalledSkillRecord>,
  file = installedSkillsManifestPath(),
): Promise<void> {
  const sorted = Object.fromEntries([...skills].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  await writeJsonAtomic(file, { version: 1, skills: sorted }, { trailingNewline: true });
}
