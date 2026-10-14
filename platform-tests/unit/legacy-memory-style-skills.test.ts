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

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { parseSkillNames } from "../../runtime/src/gateway/player-one-registrations/runtime/skills-injection.js";
import { resolveSkillWithContext } from "../../runtime/src/agents/skills/resolution.js";
import { readCanonicalBundledSkill as readCanonicalBundledSkillWithRoots } from "../../runtime/src/agents/skills/sync.js";
import { resolvePlayerOneBundledContentDir } from "../../runtime/src/canon/bundled-content-dir.js";

// The plugin's skills-sync shim retired with boot/init.ts (chunk 23); the
// canon answers the bundled root the shim used to carry.
const readCanonicalBundledSkill = (name: string) =>
  readCanonicalBundledSkillWithRoots(name, [resolvePlayerOneBundledContentDir("")]);

const NAMES = [
  "memory-style-agent-history",
  "memory-style-coding-agent",
  "memory-style-document-archive",
  "memory-style-entity-profile",
  "memory-style-personal-notebook",
  "memory-style-support-kb",
  "memory-style-wiki",
] as const;

/**
 * The config home is chosen by the canon resolver, and the canon reads
 * `PLAYER_ONE_HOME` (either spelling) first, then `HOME`, then `USERPROFILE`, and only
 * then `os.homedir()`. Mocking `node:os` therefore never bit here: the test
 * process already has `HOME` set, so the resolver answered the real `~`, where
 * no child skill had been written. Steer the home through the env pair the
 * canon owns instead -- which is also rule 4 (one resolver, never
 * `os.homedir()`).
 */
let home: string;
let previousHome: string | undefined;

beforeEach(() => {
  home = mkdtempSync(resolve(tmpdir(), "legacy-memory-style-skills-"));
  previousHome = process.env.PLAYER_ONE_HOME;
  process.env.PLAYER_ONE_HOME = home;
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.PLAYER_ONE_HOME;
  else process.env.PLAYER_ONE_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

describe("legacy memory-style child skills", () => {
  it("keeps compatibility files loadable by exact name but out of the universal skill catalogue", async () => {
    const index = JSON.parse(
      readFileSync(resolve(process.cwd(), "../runtime/assets/skills-index.json"), "utf8"),
    ) as { skills: Array<{ name: string; kind: string }> };

    for (const name of NAMES) {
      expect(existsSync(resolve(process.cwd(), `../runtime/assets/skills/${name}/SKILL.md`))).toBe(false);
      expect(existsSync(resolve(process.cwd(), `../runtime/assets/skill-data/${name}/SKILL.md`))).toBe(true);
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
    const childDir = resolve(home, ".1p", "skill-data", name);
    mkdirSync(childDir, { recursive: true });
    writeFileSync(
      resolve(childDir, "SKILL.md"),
      readFileSync(resolve(process.cwd(), `../runtime/assets/skill-data/${name}/SKILL.md`), "utf8"),
      "utf8",
    );

    await expect(resolveSkillWithContext(name, { agentId: "main" })).resolves.toMatchObject({
      source: "child",
      dir: childDir,
    });
  });
});
