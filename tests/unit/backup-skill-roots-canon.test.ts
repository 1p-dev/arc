// The backup layer's skill roots come from the canon, not from a literal path.
//
// `plugin/index.ts` used to hand them in, built as
//   nodePath.join(os.homedir(), ".openclaw")
// plus `custom-skills`, `skills` and `skill-data`. The canon resolves the same
// fact under `EASY_HOME` (or its legacy OpenClaw spelling), else `HOME`, and prefers an
// existing `~/.easy` over `~/.openclaw` -- which is what the gateway's own
// skill catalogue has always done (`agents/skills/catalog/wiring.ts`).
//
// On an unsplit host with `~/.openclaw` present and no `~/.easy`, the two
// answers are identical, which is why nothing noticed. These cases are the
// layouts where they diverge: there, shared-skill export read a directory with
// no skills in it and skill/system-note import wrote into a directory the
// platform never reads. Both are silent -- the export succeeds with nothing in
// it and the import reports the entity applied.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { EASY_HOME_ENV, EASY_STATE_DIR_ENV } from "../../easyclaw/src/canon/env-names.js";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import {
  backupSkillRoots,
  backupSystemSkillRoots,
  clearBackupSkillRootOverridesForTests,
  configureSkillRoots,
} from "../../easyclaw/src/backup/pack.js";
import {
  backupSkillApplyRoot,
  backupSystemNoteApplyRoots,
  clearBackupApplyRootOverridesForTests,
  configureSkillApplyRoot,
} from "../../easyclaw/src/backup/apply.js";

let tmpDir: string;
const saved: Record<string, string | undefined> = {};
// Both spellings of each pair, legacy composed from the canon.
const VARS = [
  EASY_HOME_ENV.easy,
  EASY_HOME_ENV.legacy,
  "HOME",
  EASY_STATE_DIR_ENV.easy,
  EASY_STATE_DIR_ENV.legacy,
];

/** What `plugin/index.ts` used to compute, kept here as the thing being replaced. */
function theOldLiteralRoots(): { custom: string; system: string[] } {
  const ocDir = nodePath.join(nodeOs.homedir(), ".openclaw");
  return {
    custom: nodePath.join(ocDir, "custom-skills"),
    system: [nodePath.join(ocDir, "skills"), nodePath.join(ocDir, "skill-data")],
  };
}

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "backup-roots-"));
  for (const v of VARS) saved[v] = process.env[v];
  clearBackupSkillRootOverridesForTests();
  clearBackupApplyRootOverridesForTests();
});

afterEach(() => {
  for (const v of VARS) {
    if (saved[v] === undefined) delete process.env[v];
    else process.env[v] = saved[v];
  }
  clearBackupSkillRootOverridesForTests();
  clearBackupApplyRootOverridesForTests();
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

/** Point every home variable at `home`, so only the canon's own rungs decide. */
function useHome(home: string): void {
  // Both spellings of each pair, composed from the canon.
  delete process.env[EASY_HOME_ENV.easy];
  delete process.env[EASY_HOME_ENV.legacy];
  delete process.env[EASY_STATE_DIR_ENV.easy];
  delete process.env[EASY_STATE_DIR_ENV.legacy];
  process.env.HOME = home;
}

describe("the backup skill roots come from the canon", () => {
  it("resolves the four roots under the config home, with no configuration at all", () => {
    const home = nodePath.join(tmpDir, "home");
    nodeFs.mkdirSync(nodePath.join(home, ".openclaw"), { recursive: true });
    useHome(home);

    const configHome = nodePath.join(home, ".openclaw");
    expect(backupSkillRoots()).toEqual([nodePath.join(configHome, "custom-skills")]);
    expect(backupSystemSkillRoots()).toEqual([
      nodePath.join(configHome, "skills"),
      nodePath.join(configHome, "skill-data"),
    ]);
    expect(backupSkillApplyRoot()).toBe(nodePath.join(configHome, "custom-skills"));
    expect(backupSystemNoteApplyRoots()).toEqual([
      nodePath.join(configHome, "skills"),
      nodePath.join(configHome, "skill-data"),
    ]);
  });

  it("follows EASY_HOME, where the old literal read the real home directory", () => {
    const easyHome = nodePath.join(tmpDir, "easy-home");
    nodeFs.mkdirSync(nodePath.join(easyHome, ".openclaw"), { recursive: true });
    useHome(nodePath.join(tmpDir, "home"));
    process.env.EASY_HOME = easyHome;

    const expected = nodePath.join(easyHome, ".openclaw", "custom-skills");
    expect(backupSkillRoots()).toEqual([expected]);
    expect(backupSkillApplyRoot()).toBe(expected);

    // The defect, stated: the old literal answered somewhere else entirely, so
    // an export read an empty tree and an import wrote where nothing looks.
    expect(theOldLiteralRoots().custom).not.toBe(expected);
  });

  it("follows EASY_HOME, where the old literal read the real home directory", () => {
    const ocHome = nodePath.join(tmpDir, "oc-home");
    nodeFs.mkdirSync(nodePath.join(ocHome, ".openclaw"), { recursive: true });
    useHome(nodePath.join(tmpDir, "home"));
    process.env.EASY_HOME = ocHome;

    const expected = nodePath.join(ocHome, ".openclaw", "custom-skills");
    expect(backupSkillRoots()).toEqual([expected]);
    expect(backupSkillApplyRoot()).toBe(expected);
    expect(theOldLiteralRoots().custom).not.toBe(expected);
  });

  it("prefers an existing ~/.easy over ~/.openclaw, which the old literal could not", () => {
    const home = nodePath.join(tmpDir, "renamed-home");
    nodeFs.mkdirSync(nodePath.join(home, ".easy"), { recursive: true });
    useHome(home);

    const expected = nodePath.join(home, ".easy", "custom-skills");
    expect(backupSkillRoots()).toEqual([expected]);
    expect(backupSystemSkillRoots()).toEqual([
      nodePath.join(home, ".easy", "skills"),
      nodePath.join(home, ".easy", "skill-data"),
    ]);
    expect(backupSkillApplyRoot()).toBe(expected);

    // The old literal was hard-coded to `.openclaw`, so after the home rename
    // it named a directory that need not exist at all.
    expect(theOldLiteralRoots().custom).toContain(".openclaw");
    expect(expected).toContain(".easy");
  });

  it("CONTROL: on an unsplit host the canon and the old literal agree", () => {
    // This is mai's shape, and the reason the defect was invisible. If this
    // case ever failed, the fix would be changing behaviour where it should
    // not, rather than only where the two answers diverge.
    const home = nodePath.join(tmpDir, "unsplit");
    nodeFs.mkdirSync(nodePath.join(home, ".openclaw"), { recursive: true });
    useHome(home);

    const asTheLiteralWouldHave = nodePath.join(home, ".openclaw", "custom-skills");
    expect(backupSkillRoots()).toEqual([asTheLiteralWouldHave]);
    expect(backupSystemSkillRoots()).toEqual([
      nodePath.join(home, ".openclaw", "skills"),
      nodePath.join(home, ".openclaw", "skill-data"),
    ]);
  });

  it("an explicit override still wins, and clearing it hands the canon back", () => {
    const home = nodePath.join(tmpDir, "home");
    nodeFs.mkdirSync(nodePath.join(home, ".openclaw"), { recursive: true });
    useHome(home);
    const canonAnswer = backupSkillRoots();

    configureSkillRoots(["/fixture/skills"]);
    configureSkillApplyRoot("/fixture/apply");
    expect(backupSkillRoots()).toEqual(["/fixture/skills"]);
    expect(backupSkillApplyRoot()).toBe("/fixture/apply");

    clearBackupSkillRootOverridesForTests();
    clearBackupApplyRootOverridesForTests();
    expect(backupSkillRoots()).toEqual(canonAnswer);
    expect(backupSkillApplyRoot()).toBe(canonAnswer[0]);
  });

  it("re-reads the environment on every call, never caching the first answer", () => {
    // The roots are resolved per call rather than at module load. Cached, a
    // process whose home is set after the first import would keep answering
    // from whatever the environment happened to be at import time.
    const first = nodePath.join(tmpDir, "first");
    nodeFs.mkdirSync(nodePath.join(first, ".openclaw"), { recursive: true });
    useHome(first);
    expect(backupSkillRoots()[0]).toContain(nodePath.join("first", ".openclaw"));

    const second = nodePath.join(tmpDir, "second");
    nodeFs.mkdirSync(nodePath.join(second, ".openclaw"), { recursive: true });
    useHome(second);
    expect(backupSkillRoots()[0]).toContain(nodePath.join("second", ".openclaw"));
  });
});
