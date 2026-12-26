import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseFrontmatter } from "./frontmatter.js";

/**
 * A skill's `parent:` is prompt text the agent reads when the skill loads. A
 * nano skill is the base prompt, not a skill to load, so naming one as a
 * parent sends the agent to `skills_load` something that answers "skipped"
 * (operator ruling, 2026-09-16: never a nano skill as a parent). Every
 * bundled skill and child skill is read here.
 */
const assetsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../assets");

function bundledSkillFiles(): string[] {
  const files: string[] = [];
  for (const dir of ["skills", "skill-data"]) {
    const root = path.join(assetsDir, dir);
    if (!fs.existsSync(root)) {
      continue;
    }
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      const skillFile = path.join(root, entry.name, "SKILL.md");
      if (fs.existsSync(skillFile)) {
        files.push(skillFile);
      }
    }
  }
  return files;
}

describe("bundled skill front matter", () => {
  it("never names a nano skill as a parent", () => {
    const files = bundledSkillFiles();
    expect(files.length).toBeGreaterThan(20);
    const offenders = files
      .map((file) => ({
        file: path.relative(assetsDir, file),
        parent: String(parseFrontmatter(fs.readFileSync(file, "utf8")).parent ?? ""),
      }))
      .filter((row) => row.parent && row.parent.startsWith("nano-"));
    expect(offenders).toEqual([]);
  });
});
