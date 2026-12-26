/**
 * A skill copied into the install's folders while the gateway runs is found by the next search, as a load finds it,
 * with no restart and no `skills_refresh`. Driven through the boot entry point and the search every caller uses, over
 * a temporary home.
 */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolvePlayerOneCustomSkillsDir, resolvePlayerOneManagedSkillsDir } from "../../canon/paths.js";
import {
  ensureOrchestrationSkills,
  getSearchIndex,
  refreshSkillIndex,
  resetSearchIndexForTest,
  searchSkills,
} from "./sync.js";

const log = { info: () => {}, warn: () => {} };
const ENV = ["PLAYER_ONE_HOME", "PLAYER_ONE_STATE_DIR"] as const;
const saved: Partial<Record<(typeof ENV)[number], string>> = {};
let home: string;
let bundle: string;

const skill = (name: string, description: string) =>
  `---\nname: ${name}\ndescription: ${description}\ntier: deferred\n---\n\n# ${name}\n`;

function put(dir: string, name: string, description: string): void {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, "SKILL.md"), skill(name, description), "utf8");
}

const found = async (query: string) => (await searchSkills(query)).map((s) => s.name);

/** Both folders last changed long ago, so only a change made after this is looked at. */
function settle(): void {
  const old = new Date(Date.now() - 3_600_000);
  for (const dir of [resolvePlayerOneManagedSkillsDir(), resolvePlayerOneCustomSkillsDir()]) {
    utimesSync(dir, old, old);
  }
}

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "skills-new-folders-"));
  for (const key of ENV) {
    saved[key] = process.env[key];
  }
  process.env.PLAYER_ONE_HOME = home;
  process.env.PLAYER_ONE_STATE_DIR = join(home, "state");
  bundle = join(home, "bundle");
  put(join(bundle, "skills"), "skill-router", "routes to skills");
  writeFileSync(
    join(bundle, "skills-index.json"),
    JSON.stringify({
      version: 1,
      retired: ["retired-skill"],
      retiredRole: [],
      skills: [
        { name: "skill-router", kind: "universal", tier: "deferred", description: "routes to skills", tags: [] },
      ],
    }),
    "utf8",
  );
  resetSearchIndexForTest();
  await ensureOrchestrationSkills(log, [bundle]);
});

afterEach(() => {
  resetSearchIndexForTest();
  for (const key of ENV) {
    if (saved[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = saved[key];
    }
  }
  rmSync(home, { recursive: true, force: true });
});

describe("a skill folder copied in while the gateway runs", () => {
  it("is found by the next search, from either folder", async () => {
    settle();
    await refreshSkillIndex(log, [bundle]);
    settle();
    expect(await found("windows powershell")).toEqual([]);

    put(resolvePlayerOneManagedSkillsDir(), "windows-powershell", "run windows powershell commands");
    expect(await found("windows powershell")).toEqual(["windows-powershell"]);

    put(resolvePlayerOneCustomSkillsDir(), "quarterly-invoices", "prepare quarterly invoices");
    expect(await found("quarterly invoices")).toEqual(["quarterly-invoices"]);
  });

  it("is found once its SKILL.md is there, when a search ran between the folder and the file", async () => {
    const dir = resolvePlayerOneManagedSkillsDir();
    mkdirSync(join(dir, "windows-powershell"), { recursive: true });
    expect(await found("windows powershell")).toEqual([]);

    put(dir, "windows-powershell", "run windows powershell commands");
    expect(await found("windows powershell")).toEqual(["windows-powershell"]);
  });

  it("gets one row, however many searches and refreshes look at once", async () => {
    put(resolvePlayerOneManagedSkillsDir(), "windows-powershell", "run windows powershell commands");
    await Promise.all([
      found("windows powershell"),
      found("windows powershell"),
      refreshSkillIndex(log, [bundle]),
      found("windows powershell"),
    ]);
    expect(getSearchIndex().filter((s) => s.name === "windows-powershell")).toHaveLength(1);
  });

  it("stays out when its name is retired", async () => {
    put(resolvePlayerOneManagedSkillsDir(), "retired-skill", "an old retired skill");
    expect(await found("old retired skill")).not.toContain("retired-skill");
  });
});
