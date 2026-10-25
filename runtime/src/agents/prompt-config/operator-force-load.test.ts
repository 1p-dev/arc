/**
 * The install's operator packages applied to the force-loaded lists: an
 * addition goes wherever `nano-guard` goes, at a fixed place a tenant's
 * prompt-config.json cannot move or drop, and joins the shared cache prefix;
 * a persisted nano-* name nothing ships any more is dropped.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getBundledSkillNames, resetBundledSkillNamesForTest } from "../../plugins/operator-extensions/bundled.js";
import { CORE_HOST_RULES } from "../../plugins/operator-extensions/force-load.js";
import { FIXTURE_ADDED_SKILL, writeHostRulesPackage } from "../../plugins/operator-extensions/package.test-fixtures.js";
import { setOperatorExtensionsForTest } from "../../plugins/operator-extensions/state.js";
import {
  getCacheSharedSkillNames,
  getDefaultConfig,
  getDefaultForceLoadedSkills,
  getDefaultForceLoadedSkillsForAgent,
  getEffectiveSkillsConfig,
  PROMPT_CONFIG_FILENAME,
  type PromptConfig,
  reconcilePromptConfigsAtBoot,
  ROLE_FORCE_DEFAULTS,
} from "./config.js";

const EMPTY: PromptConfig = {
  ...getDefaultConfig("worker"),
  skills: { forceLoaded: [], hinted: [] },
  tools: { forceLoaded: [], hinted: [] },
};

const withForceLoaded = (forceLoaded: string[]): PromptConfig => ({ ...EMPTY, skills: { forceLoaded, hinted: [] } });

let base: string;

function installFixturePackage(): void {
  setOperatorExtensionsForTest({ dirs: [base], packages: [writeHostRulesPackage(base)], refused: [] });
}

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "operator-force-load-"));
  setOperatorExtensionsForTest({ dirs: [], packages: [], refused: [] });
});

afterEach(() => {
  setOperatorExtensionsForTest({ dirs: [], packages: [], refused: [] });
  fs.rmSync(base, { recursive: true, force: true });
});

describe("the core host rules", () => {
  it("are in every ordinary role's list and every sandboxed agent's, defaults and tenant lists alike", () => {
    const roles = Object.keys(ROLE_FORCE_DEFAULTS).filter((role) => role !== "engram" && role !== "passthrough");
    for (const role of roles) {
      for (const name of CORE_HOST_RULES) {
        expect(getDefaultForceLoadedSkills(role)).toContain(name);
        expect(getEffectiveSkillsConfig(withForceLoaded(["custom-skill"]), role).forceLoaded).toContain(name);
      }
    }
    for (const name of CORE_HOST_RULES) {
      expect(getDefaultForceLoadedSkillsForAgent("jailed", true)).toContain(name);
      expect(getEffectiveSkillsConfig(withForceLoaded(["custom-jail-skill"]), "jailed", true).forceLoaded).toContain(
        name,
      );
    }
  });
});

describe("the default force-load lists", () => {
  // A skill that leaves the bundle leaves the lists in the same change. Left
  // behind, it is a load miss on every agent, since role defaults are never
  // pruned as stale; a host that still wants it adds it from its package.
  it("name only skills the bundle ships", () => {
    const bundled = getBundledSkillNames();
    expect(bundled).not.toBeNull();
    const defaults = new Set([
      ...Object.keys(ROLE_FORCE_DEFAULTS).flatMap((role) => getDefaultForceLoadedSkills(role)),
      ...getDefaultForceLoadedSkillsForAgent("jailed", true),
    ]);
    for (const name of defaults) {
      expect(bundled?.has(name), `${name} is force-loaded by default but the bundle does not ship it`).toBe(true);
    }
  });
});

describe("an operator package's forceLoad.add", () => {
  it("changes nothing on an install with no packages", () => {
    for (const role of ["main", "coordinator", "coder", "writer"]) {
      expect(getEffectiveSkillsConfig(EMPTY, role).forceLoaded).toEqual(getDefaultForceLoadedSkills(role));
    }
    expect(getCacheSharedSkillNames().forceLoaded.has(FIXTURE_ADDED_SKILL)).toBe(false);
  });

  it("is appended to every ordinary role's list and a sandboxed agent's, after everything else", () => {
    installFixturePackage();

    for (const role of ["main", "coordinator", "coder", "writer", "general", "an-unlisted-agent"]) {
      expect(getEffectiveSkillsConfig(EMPTY, role).forceLoaded).toEqual([
        ...getDefaultForceLoadedSkills(role),
        FIXTURE_ADDED_SKILL,
      ]);
    }
    expect(getEffectiveSkillsConfig(EMPTY, "jailed", true).forceLoaded).toEqual([
      ...getDefaultForceLoadedSkillsForAgent("jailed", true),
      FIXTURE_ADDED_SKILL,
    ]);
  });

  it("cannot be dropped or moved by a tenant's prompt-config.json", () => {
    installFixturePackage();

    const without = getEffectiveSkillsConfig(withForceLoaded(["custom-skill"]), "coder").forceLoaded;
    const namingItFirst = getEffectiveSkillsConfig(
      withForceLoaded([FIXTURE_ADDED_SKILL, "custom-skill"]),
      "coder",
    ).forceLoaded;
    const sandboxedWithout = getEffectiveSkillsConfig(
      withForceLoaded(["custom-jail-skill"]),
      "jailed",
      true,
    ).forceLoaded;
    const sandboxed = getEffectiveSkillsConfig(
      withForceLoaded([FIXTURE_ADDED_SKILL, "custom-jail-skill"]),
      "jailed",
      true,
    ).forceLoaded;

    expect(without.at(-1)).toBe(FIXTURE_ADDED_SKILL);
    expect(namingItFirst).toEqual(without);
    expect(namingItFirst.filter((name) => name === FIXTURE_ADDED_SKILL)).toHaveLength(1);
    expect(sandboxed).toEqual(sandboxedWithout);
    expect(sandboxed[0]).toBe("custom-jail-skill");
    expect(sandboxed.at(-1)).toBe(FIXTURE_ADDED_SKILL);
    expect(sandboxed.filter((name) => name === FIXTURE_ADDED_SKILL)).toHaveLength(1);
  });

  it("never reaches passthrough or Engram's empty default", () => {
    installFixturePackage();

    expect(getEffectiveSkillsConfig(withForceLoaded(["x"]), "passthrough").forceLoaded).toEqual([]);
    expect(getEffectiveSkillsConfig(getDefaultConfig("engram"), "engram").forceLoaded).toEqual([]);
  });

  it("joins the shared cache prefix's names, and leaves the persisted defaults alone", () => {
    installFixturePackage();

    expect(getCacheSharedSkillNames().forceLoaded.has(FIXTURE_ADDED_SKILL)).toBe(true);
    expect(getCacheSharedSkillNames().forceLoaded.has("nano-guard")).toBe(true);
    expect(getDefaultForceLoadedSkills("main")).not.toContain(FIXTURE_ADDED_SKILL);
    expect(getDefaultConfig("sandbox").skills?.forceLoaded).not.toContain(FIXTURE_ADDED_SKILL);
  });
});

describe("a persisted nano-* name that nothing ships", () => {
  it("is dropped, while bundled, packaged and non-nano names stay", () => {
    installFixturePackage();

    const resolved = getEffectiveSkillsConfig(
      withForceLoaded(["nano-retired-rule", "nano-loop", "custom-skill", FIXTURE_ADDED_SKILL]),
      "coder",
    ).forceLoaded;

    expect(resolved).not.toContain("nano-retired-rule");
    expect(resolved).toContain("nano-loop");
    expect(resolved).toContain("custom-skill");
    expect(resolved.at(-1)).toBe(FIXTURE_ADDED_SKILL);
  });

  it("includes a package's addition once the package has left the install", () => {
    const sandboxed = getEffectiveSkillsConfig(
      withForceLoaded(["sandbox-agent-core", FIXTURE_ADDED_SKILL]),
      "jailed",
      true,
    ).forceLoaded;

    expect(sandboxed).toEqual(
      getEffectiveSkillsConfig(withForceLoaded(["sandbox-agent-core"]), "jailed", true).forceLoaded,
    );
    expect(sandboxed).not.toContain(FIXTURE_ADDED_SKILL);
  });

  it("is kept when the bundle cannot be read, since nothing can be judged stale against it", () => {
    process.env.PLAYER_ONE_BUNDLED_SKILLS_DIR = path.join(base, "no-bundle", "skills");
    resetBundledSkillNamesForTest();
    try {
      const resolved = getEffectiveSkillsConfig(withForceLoaded(["nano-retired-rule"]), "coder").forceLoaded;

      expect(resolved).toContain("nano-retired-rule");
    } finally {
      delete process.env.PLAYER_ONE_BUNDLED_SKILLS_DIR;
      resetBundledSkillNamesForTest();
    }
  });

  it("is stripped from the file by the boot pass", async () => {
    const workspace = path.join(base, "workspace");
    fs.mkdirSync(workspace);
    fs.writeFileSync(
      path.join(workspace, PROMPT_CONFIG_FILENAME),
      JSON.stringify(withForceLoaded(["nano-retired-rule", "custom-skill", "nano-loop"])),
    );

    const [outcome] = await reconcilePromptConfigsAtBoot([{ id: "coder", workspace, stripWorkerHints: false }]);
    const written = JSON.parse(fs.readFileSync(path.join(workspace, PROMPT_CONFIG_FILENAME), "utf8")) as PromptConfig;

    expect(outcome.removedForceLoadedSkills).toEqual(["nano-retired-rule"]);
    expect(written.skills?.forceLoaded).toEqual(["custom-skill", "nano-loop"]);
  });
});
