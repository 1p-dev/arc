import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getSkillsInvalidationEpoch } from "./invalidation-epoch.js";
import { refreshSkillIndex } from "./sync.js";

/**
 * `skills_refresh` has to drop the OLD loader's per-root memo, not only rebuild
 * the search index (#751).
 *
 * The reporter watched this go wrong from both ends: `skills_refresh` answered
 * "187 skills indexed" while `/admin/skills` stayed empty, because
 * `refreshSkillIndex` cleared the workspace scan memo and the search index and
 * left `sharedSkillListCache` -- which is what the listing, the per-run skill
 * entries and the env overrides all read -- exactly as it was.
 */

const tempRoots: string[] = [];

function makeTempRoot(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("refreshSkillIndex", () => {
  it("bumps the skills invalidation epoch", async () => {
    const root = makeTempRoot("refresh-invalidates-");
    const home = path.join(root, "home");
    const stateDir = path.join(root, "data", "state");
    const managedDir = path.join(home, ".1p", "skills");
    for (const dir of [managedDir, path.join(stateDir, "agents")]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const skillDir = path.join(managedDir, "refresh-fixture");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      ["---", "name: refresh-fixture", "description: refresh fixture.", "---", "", "Body.", ""].join("\n"),
      "utf-8",
    );
    vi.stubEnv("HOME", home);
    vi.stubEnv("PLAYER_ONE_HOME", "");
    vi.stubEnv("PLAYER_ONE_HOME", "");
    vi.stubEnv("PLAYER_ONE_STATE_DIR", stateDir);
    vi.stubEnv("PLAYER_ONE_STATE_DIR", "");

    const before = getSkillsInvalidationEpoch();
    // No bundled roots: discovery falls back to the tree walk over the managed
    // root, which is the whole of this tenant's tree.
    await refreshSkillIndex({ info: () => {}, warn: () => {} }, []);

    expect(getSkillsInvalidationEpoch()).toBeGreaterThan(before);
  });
});
