import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseFrontmatter } from "./skills/frontmatter.js";

// This asserts on easyclaw/skills/summarize/SKILL.md, which has never existed
// in this repo: the file arrived with the fork-vendoring commit (1a54da81f) and
// the skills/ tree it describes was not vendored with it. Summarising is a tool
// here (summarise_file), not a skill. Guarded rather than deleted so it starts
// working again if that tree is ever vendored; delete it if the answer is that
// it never will be.
const skillPath = path.join(process.cwd(), "skills", "summarize", "SKILL.md");

describe.skipIf(!fs.existsSync(skillPath))("skills/summarize frontmatter", () => {
  it("mentions podcasts, local files, and transcription use cases", () => {
    const raw = fs.readFileSync(skillPath, "utf-8");
    const frontmatter = parseFrontmatter(raw);
    const description = frontmatter.description ?? "";
    expect(description.toLowerCase()).toContain("transcrib");
    expect(description.toLowerCase()).toContain("podcast");
    expect(description.toLowerCase()).toContain("local files");
    expect(description).not.toContain("summarize.sh");
  });
});
