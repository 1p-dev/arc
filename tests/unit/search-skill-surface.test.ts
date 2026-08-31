import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(__dirname, "../..");

describe("search skill surface", () => {
  it("exposes one search router and keeps source management as its hidden child", () => {
    const router = readFileSync(join(root, "easyclaw/assets/skills/search-router/SKILL.md"), "utf8");
    const loop = readFileSync(join(root, "easyclaw/assets/skill-data/nano-loop/SKILL.md"), "utf8");

    expect(existsSync(join(root, "easyclaw/assets/skills/context-sources/SKILL.md"))).toBe(false);
    expect(existsSync(join(root, "easyclaw/assets/skill-data/context-sources/SKILL.md"))).toBe(true);
    expect(router).toContain("`context-sources`");
    expect(loop).toContain("**Default first call: `context_search`.**");
    expect(loop).not.toContain("`context-sources`");
  });

  it("retires the old universal copy so it cannot shadow the hidden child", () => {
    const builder = readFileSync(join(root, "easyclaw/scripts/build-skills-index.mjs"), "utf8");
    // The retired-name lists moved with the sync engine: the plugin file is
    // now a thin wrapper that only resolves the bundle roots.
    const runtime = readFileSync(
      join(root, "easyclaw/src/agents/skills/sync.ts"),
      "utf8",
    );

    expect(builder).toContain('"context-sources"');
    expect(runtime).toContain('"context-sources"');
  });
});
