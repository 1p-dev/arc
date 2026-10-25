/**
 * The install's operator packages applied to the force-loaded lists: an
 * addition goes wherever `nano-guard` goes, at a fixed place a tenant's
 * prompt-config.json cannot move or drop, and joins the shared cache prefix.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CORE_HOST_RULES } from "../../plugins/operator-extensions/force-load.js";
import { FIXTURE_ADDED_SKILL, writeHostRulesPackage } from "../../plugins/operator-extensions/package.test-fixtures.js";
import { setOperatorExtensionsForTest } from "../../plugins/operator-extensions/state.js";
import {
  getCacheSharedSkillNames,
  getDefaultConfig,
  getDefaultForceLoadedSkills,
  getDefaultForceLoadedSkillsForAgent,
  getEffectiveSkillsConfig,
  type PromptConfig,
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
