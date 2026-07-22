import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const testPaths = vi.hoisted(() => ({ home: "" }));

vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  homedir: () => testPaths.home,
}));

import { parseSkillNames } from "../../plugin/src/runtime/skills-injection.js";
import { resolveSkillWithContext } from "../../plugin/src/skill-resolution.js";
import { readCanonicalBundledSkill } from "../../plugin/src/skills-sync.js";

const NAMES = [
  "memory-style-agent-history",
  "memory-style-coding-agent",
  "memory-style-document-archive",
  "memory-style-entity-profile",
  "memory-style-personal-notebook",
  "memory-style-support-kb",
  "memory-style-wiki",
] as const;

beforeEach(() => {
  testPaths.home = mkdtempSync(resolve(tmpdir(), "legacy-memory-style-skills-"));
});

afterEach(() => {
  rmSync(testPaths.home, { recursive: true, force: true });
});

describe("legacy memory-style child skills", () => {
  it("keeps compatibility files loadable by exact name but out of the universal skill catalogue", async () => {
    const index = JSON.parse(
      readFileSync(resolve(process.cwd(), "../plugin/skills-index.json"), "utf8"),
    ) as { skills: Array<{ name: string; kind: string }> };

    for (const name of NAMES) {
      expect(existsSync(resolve(process.cwd(), `../plugin/skills/${name}/SKILL.md`))).toBe(false);
      expect(existsSync(resolve(process.cwd(), `../plugin/skill-data/${name}/SKILL.md`))).toBe(true);
      expect(index.skills).toContainEqual(expect.objectContaining({ name, kind: "child" }));
      await expect(readCanonicalBundledSkill(name)).resolves.toBeNull();
    }
  });

  it("retains exact legacy names for explicit compatibility loading", () => {
    expect(parseSkillNames([
      "memory-style-wiki",
      "memory-system",
      "memory-style-agent-history",
      "memory-system",
    ])).toEqual(["memory-style-wiki", "memory-system", "memory-style-agent-history"]);
  });

  it("resolves an installed hidden child by exact name", async () => {
    const name = "memory-style-wiki";
    const childDir = resolve(testPaths.home, ".openclaw", "skill-data", name);
    mkdirSync(childDir, { recursive: true });
    writeFileSync(
      resolve(childDir, "SKILL.md"),
      readFileSync(resolve(process.cwd(), `../plugin/skill-data/${name}/SKILL.md`), "utf8"),
      "utf8",
    );

    await expect(resolveSkillWithContext(name, { agentId: "main" })).resolves.toMatchObject({
      source: "child",
      dir: childDir,
    });
  });
});
