import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The flow-webhooks skill names the files behind the `/webhooks/` route. They
 * moved out of `plugin/src/webhooks/` into the runtime at the plugin
 * migration and the skill kept pointing at the old home, where nothing is.
 * Every file-relative link in it has to resolve, from the skill's own folder.
 */
const skillPath = join(__dirname, "../../runtime/assets/skill-data/flow-webhooks/SKILL.md");
const skill = readFileSync(skillPath, "utf-8");
const fileLinks = [...skill.matchAll(/\]\((\.\.?\/[^)\s#]+)(?:#[^)]*)?\)/g)].map((match) => match[1] ?? "");

describe("flow-webhooks skill links", () => {
  it("links the runtime's webhook files, and every one of them exists", () => {
    // THE CONTROL: the skill really links source files, so an empty list
    // cannot pass for a clean one.
    expect(fileLinks.length).toBeGreaterThanOrEqual(4);
    const missing = fileLinks.filter((link) => !existsSync(resolve(dirname(skillPath), link)));
    expect(missing).toEqual([]);
  });

  it("no longer points at the retired plugin tree", () => {
    expect(skill).not.toContain("plugin/src/webhooks");
  });
});
