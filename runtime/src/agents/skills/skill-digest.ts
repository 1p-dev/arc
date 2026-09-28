/**
 * One digest per bundled skill folder, over every file in it: SKILL.md and the
 * scripts, references and data beside it.
 *
 * The build writes it into `skills-index.json` (`scripts/build-skills-index.mjs`)
 * and the boot's file sync compares it with the digest recorded when the
 * skill was installed (`installed-skills-manifest.ts`), so an upgrade copies
 * only the skills that changed. Before this the index carried only an md5 of
 * SKILL.md, so a change to a skill's other files alone never made the boot
 * copy that skill again.
 *
 * Stable across machines: files are taken in code-unit order of their
 * `/`-separated relative paths (never the locale's order or the directory's),
 * and each contributes its path, its size and a hash of its bytes. Nothing
 * else: no timestamps, no absolute paths, and no file modes. The boot's copy
 * writes content only, so an installed file never carries the bundle's mode,
 * and git checkouts report modes differently from machine to machine
 * (`core.fileMode`); a mode in the digest would re-copy a skill for a change
 * the copy cannot make.
 *
 * The walk is the copy's own (`syncCompanionFiles` in `sync.ts`): names that
 * start with a dot are skipped, a directory is walked, anything else is read
 * as a file, through a symbolic link if it is one. A directory counts even
 * when it is empty, because the copy creates it.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";

/** Code-unit order: the same on every machine and in every locale. */
function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

async function collect(dir: string, relative: string, lines: string[]): Promise<void> {
  const entries = (await fs.readdir(dir, { withFileTypes: true }))
    .filter((entry) => !entry.name.startsWith("."))
    .toSorted((a, b) => byCodeUnit(a.name, b.name));
  for (const entry of entries) {
    const rel = relative ? `${relative}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      lines.push(`${rel}/\0dir`);
      await collect(full, rel, lines);
      continue;
    }
    try {
      const bytes = await fs.readFile(full);
      lines.push(`${rel}\0${bytes.length}\0${crypto.createHash("sha256").update(bytes).digest("hex")}`);
    } catch {
      // Unreadable (a broken link): the copy cannot install it either.
      lines.push(`${rel}\0unreadable`);
    }
  }
}

/** The digest of a skill folder, as lowercase hex sha256. */
export async function digestSkillDirectory(dir: string): Promise<string> {
  const lines: string[] = [];
  await collect(dir, "", lines);
  return crypto.createHash("sha256").update(lines.join("\n")).digest("hex");
}
