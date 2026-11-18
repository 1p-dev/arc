import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { clearWorkspaceSkillScanCache, searchSkills } from "./sync.js";

/**
 * A request to run, test or install a coding harness on the operator's own
 * computer finds `machines-sidekick`, the skill that does it through Arc's
 * endpoint with a seat's key, among every shipped skill (2026-11-18: an agent
 * asked to install two harnesses on a paired PC loaded only `machines`, then
 * reached for a raw provider key from the Vault). A request worded as setting
 * a harness up ("set up a coding harness on my PC") ranks the setup skills
 * first by their names; each has an "On a paired computer" section that sends
 * it here, so that is one hop, not a miss.
 */

const ASSETS = fileURLToPath(new URL("../../../assets/", import.meta.url));

afterEach(() => {
  clearWorkspaceSkillScanCache();
});

describe("a harness on the operator's own computer", () => {
  it.each([
    "install Kimi Code and Pi on my PC",
    "run Claude Code on my computer",
    "test Codex on my Mac",
    "install OpenCode on my laptop and try it",
    "run the test suite on my computer instead of here",
  ])("finds machines-sidekick among the first three of every shipped skill: %s", async (request) => {
    const found = await searchSkills(request, 3, path.join(ASSETS, "skills"));
    expect(found.map((skill) => skill.name)).toContain("machines-sidekick");
  });
});
