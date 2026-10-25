import { describe, expect, it } from "vitest";
import { isRuntimeLocationEnvVarName } from "../../infra/runtime-location-env.js";
import {
  DEFAULT_OPERATOR_EXTENSIONS_DIR,
  OPERATOR_EXTENSION_DIRS_ENV,
  REQUIRED_EXTENSIONS_ENV,
  resolveOperatorExtensionDirs,
  resolveRequiredExtensionIds,
} from "./env.js";
import type { OperatorExtension, OperatorExtensionSet } from "./load.js";
import { findMissingRequiredExtensions, findRequiredOperatorPluginFailures } from "./required.js";
import { operatorSearchableSkillRoots, operatorSkillLegs } from "./skills.js";

const pkg = (id: string, roots: { skills?: boolean; skillData?: boolean } = {}): OperatorExtension => ({
  id,
  version: "1.0.0",
  gatewayRange: ">=1.0.0",
  root: `/etc/1p/extensions/${id}`,
  forceLoadAdd: [],
  forceLoadReplace: [],
  skillsDir: roots.skills ? `/etc/1p/extensions/${id}/skills` : null,
  skillDataDir: roots.skillData ? `/etc/1p/extensions/${id}/skill-data` : null,
  hasCode: false,
  rangeChecked: true,
});

describe("operator folder and required list", () => {
  it("defaults to the system folder, and an override replaces it rather than adding", () => {
    expect(resolveOperatorExtensionDirs({})).toEqual([DEFAULT_OPERATOR_EXTENSIONS_DIR]);
    expect(resolveOperatorExtensionDirs({ [OPERATOR_EXTENSION_DIRS_ENV]: "/opt/a:/opt/b:/opt/a" })).toEqual([
      "/opt/a",
      "/opt/b",
    ]);
  });

  it("drops relative entries from the override", () => {
    expect(resolveOperatorExtensionDirs({ [OPERATOR_EXTENSION_DIRS_ENV]: "extensions:/opt/a" })).toEqual(["/opt/a"]);
  });

  it("reads the required list split on commas and spaces", () => {
    expect(resolveRequiredExtensionIds({ [REQUIRED_EXTENSIONS_ENV]: " cloud, policy cloud " })).toEqual([
      "cloud",
      "policy",
    ]);
    expect(resolveRequiredExtensionIds({})).toEqual([]);
  });

  it("keeps both names out of the tenant's reach", () => {
    expect(isRuntimeLocationEnvVarName(OPERATOR_EXTENSION_DIRS_ENV)).toBe(true);
    expect(isRuntimeLocationEnvVarName(REQUIRED_EXTENSIONS_ENV)).toBe(true);
    expect(isRuntimeLocationEnvVarName(REQUIRED_EXTENSIONS_ENV.toLowerCase())).toBe(true);
  });
});

describe("required operator extensions", () => {
  const set: OperatorExtensionSet = {
    dirs: ["/etc/1p/extensions"],
    packages: [pkg("cloud")],
    refused: [{ path: "/etc/1p/extensions/policy", id: "policy", reason: "needs gateway >=9.0.0, this is 4.0.12" }],
  };

  it("names each required package that is not loaded, with why", () => {
    expect(findMissingRequiredExtensions(["cloud", "policy", "absent"], set)).toEqual([
      { id: "policy", reason: "needs gateway >=9.0.0, this is 4.0.12" },
      { id: "absent", reason: "not found in /etc/1p/extensions" },
    ]);
  });

  it("passes when everything required is loaded", () => {
    expect(findMissingRequiredExtensions(["cloud"], set)).toEqual([]);
  });
});

describe("operator skill legs", () => {
  it("looks in package id order, searchable skills before load-only children", () => {
    const packages = [pkg("alpha", { skills: true, skillData: true }), pkg("beta", { skillData: true })];

    expect(operatorSkillLegs(packages, "hosting-data-policy")).toEqual([
      { dir: "/etc/1p/extensions/alpha/skills/hosting-data-policy", source: "operator/alpha" },
      { dir: "/etc/1p/extensions/alpha/skill-data/hosting-data-policy", source: "operator/alpha" },
      { dir: "/etc/1p/extensions/beta/skill-data/hosting-data-policy", source: "operator/beta" },
    ]);
    expect(operatorSearchableSkillRoots(packages)).toEqual(["/etc/1p/extensions/alpha/skills"]);
  });
});

describe("required operator packages whose code failed", () => {
  it("names a required operator package whose plugin errored, and nothing else", () => {
    const plugins = [
      { id: "cloud", operatorExtension: true, status: "error", error: "invalid config: greeting" },
      { id: "policy", operatorExtension: true, status: "loaded" },
      { id: "tenant-own", status: "error", error: "broken" },
      { id: "optional", operatorExtension: true, status: "error" },
    ];

    expect(findRequiredOperatorPluginFailures(["cloud", "policy", "tenant-own"], plugins)).toEqual([
      { id: "cloud", reason: "invalid config: greeting" },
    ]);
  });
});
