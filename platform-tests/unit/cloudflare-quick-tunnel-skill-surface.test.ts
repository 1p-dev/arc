import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SKILL_DESCRIPTION_MAX_CHARS } from "../../runtime/src/agents/skills/skill-description-limit.js";

const root = join(__dirname, "../..");
const skills = join(root, "runtime/assets/skills");
const skillData = join(root, "runtime/assets/skill-data");
const read = (name: string) => readFileSync(join(skills, name, "SKILL.md"), "utf8");

describe("cloudflare-quick-tunnel skill surface", () => {
  const skill = read("cloudflare-quick-tunnel");
  const description = /^description: "(.*)"$/m.exec(skill)?.[1] ?? "";

  it("is a searchable deferred skill whose name matches its folder", () => {
    expect(skill).toMatch(/^name: cloudflare-quick-tunnel$/m);
    expect(skill).toMatch(/^tier: deferred$/m);
    expect(existsSync(join(skillData, "cloudflare-quick-tunnel/SKILL.md"))).toBe(false);
  });

  it("says in its description what it is for, within the judge's limit", () => {
    // The description is both what the matcher scores and what the agent reads
    // to decide, so the uses have to be there and not only in the tags.
    for (const use of ["local model", "Ollama", "SSH", "TCP", "webhooks", "paired computer"]) {
      expect(description).toContain(use);
    }
    expect(description).toContain("hosting-router");
    expect(description.length).toBeLessThanOrEqual(SKILL_DESCRIPTION_MAX_CHARS);
  });

  it("is reachable from every router whose question it answers", () => {
    for (const router of ["hosting-router", "sidekick-router", "models-providers"]) {
      expect(read(router)).toContain("`cloudflare-quick-tunnel`");
    }
  });

  it("names only skills that exist", () => {
    const named = [
      "hosting-router",
      "background-services",
      "toolbox",
      "sidekick-router",
      "models-providers",
      "ssh-into-windows",
    ];
    for (const name of named) {
      expect(skill).toContain(`\`${name}\``);
      const found =
        existsSync(join(skills, name, "SKILL.md")) || existsSync(join(skillData, name, "SKILL.md"));
      expect(found, name).toBe(true);
    }
  });
});
