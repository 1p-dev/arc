import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readSkillLinks } from "../../runtime/src/agents/skills/pairings/links.js";

const root = join(__dirname, "../..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

// Frank, 2026-11-08: these former hidden children answer briefs on their own,
// so they moved from skill-data to the searchable library the way work-router
// did. Each needs a judge summary, and neither the index builder nor the boot
// sync may list it as retired, or the prune deletes the copy it just installed.
// team-management moved too, and was retired with team pages on 2026-11-11
// (team-skills.test.ts).
const moved = ["flow-test", "panels", "vault-use", "pdf-read"];

describe("former hidden children in the searchable library", () => {
  /** The array literal that follows `const <name> = [`, up to its closing `];`. */
  const listIn = (text: string, name: string) => {
    const start = text.indexOf(`const ${name} = [`);
    expect(start, name).toBeGreaterThan(-1);
    return text.slice(start, text.indexOf("];", start));
  };
  const builder = listIn(read("runtime/scripts/build-skills-index.mjs"), "RETIRED_UNIVERSAL");
  const sync = listIn(read("runtime/src/agents/skills/sync.ts"), "RETIRED_UNIVERSAL_SKILLS");

  it.each(moved)("%s ships searchable, with its description as its one text, and is not retired", (name) => {
    expect(existsSync(join(root, "runtime/assets/skills", name, "SKILL.md"))).toBe(true);
    expect(existsSync(join(root, "runtime/assets/skill-data", name))).toBe(false);
    const skill = read(`runtime/assets/skills/${name}/SKILL.md`);
    expect(skill).toMatch(new RegExp(`^name: ${name}$`, "m"));
    expect(skill).toMatch(/^description: ".{80,1200}"$/m);
    expect(skill).not.toMatch(/"summary": "|^\s+summary: "/m);
    expect(skill).toContain("disable-model-invocation: true");
    expect(builder).not.toContain(`"${name}"`);
    expect(sync).not.toContain(`"${name}"`);
  });

  it("keeps the tools panels and vault-use declare, so the search attaches them", () => {
    // panels is the guide for the panels tool, and a guide's tools are its tools too (pairings/links.ts).
    expect(readSkillLinks(read("runtime/assets/skills/panels/SKILL.md")).tools).toContain("panels");
    expect(readSkillLinks(read("runtime/assets/skills/vault-use/SKILL.md")).tools).toContain("oc_vault");
  });
});
