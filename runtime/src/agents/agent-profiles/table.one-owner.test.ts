import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_CONFIGS,
  DEPRECATED_FORCE_LOADED_SKILLS,
  DEPRECATED_HINTED_SKILLS,
  RETIRED_HINTED_SKILLS,
  ROLE_FORCE_DEFAULTS,
  ROLE_HINT_DEFAULTS,
  ROLE_TOOL_FORCE_DEFAULTS,
  ROLE_TOOL_HINT_DEFAULTS,
  getDefaultForceLoadedSkills,
} from "../prompt-config/config.js";
import { isKnownGroup } from "../tools/policy/agent-groups.js";
import * as layers from "./layers.js";
import { AGENT_PROFILE_IDS, AGENT_PROFILES, UNKEYED_FORCE_LOADED_SKILLS } from "./table.js";
import { WORKER_KIND_IDS, workerKindForceLoadedSkills, workerKindHintedSkills } from "./worker-kinds.js";

/**
 * One owner for what an agent of each kind starts with: the agent-profile
 * table (table.ts, worker-kinds.ts, layers.ts).
 *
 * Before it, the same facts sat in five places that each kept a list of their
 * own -- the force-loaded and hinted skill defaults, the tool defaults, the
 * default prompt configs and the role-to-group mapping -- and they disagreed.
 * The role tables are still exported, because a great deal reads them, but
 * each is now read off the table. These cases fail when a list is typed back
 * into one of the old homes: a copy that matches today passes every behavior
 * test and drifts tomorrow, which is how the five came to disagree.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const source = (relative: string) => fs.readFileSync(path.resolve(here, "..", relative), "utf8");

describe("the agent-profile table is the one owner of the role lists", () => {
  it("declares no layer or kernel of its own in prompt-config/config.ts", () => {
    const config = source("prompt-config/config.ts");
    // Every list layers.ts exports, by name alone, so a type annotation or a
    // different keyword cannot hide a second declaration.
    const layerNames = Object.entries(layers)
      .filter(([, value]) => Array.isArray(value))
      .map(([name]) => name);
    expect(layerNames).toEqual(
      expect.arrayContaining(["NANO_BASELINE", "NANO_CONFIG", "SECURITY", "SANDBOX_REQUIRED", "LEAN_TOOL_KERNEL"]),
    );
    for (const name of layerNames) {
      expect(config, name).not.toMatch(new RegExp(`\\b(?:const|let|var)\\s+${name}\\b`));
    }
  });

  it("names no skill of the table in prompt-config/config.ts, beyond its own retirement lists", () => {
    const config = source("prompt-config/config.ts");
    const tableSkills = new Set<string>(UNKEYED_FORCE_LOADED_SKILLS);
    for (const id of AGENT_PROFILE_IDS) {
      for (const skill of [...AGENT_PROFILES[id].forceLoadedSkills, ...AGENT_PROFILES[id].hintedSkills]) {
        tableSkills.add(skill);
      }
    }
    for (const kind of WORKER_KIND_IDS) {
      for (const skill of [...workerKindForceLoadedSkills(kind), ...workerKindHintedSkills(kind)]) {
        tableSkills.add(skill);
      }
    }
    expect(tableSkills.size).toBeGreaterThan(30);
    // config.ts still owns which names are retired from stored configs, and a
    // skill the table hints may be one a worker's stored list is stripped of.
    // Each such name may be spelled there once per retirement list, no more:
    // a second spelling is a role's list typed back in.
    const retired = [...DEPRECATED_FORCE_LOADED_SKILLS, ...DEPRECATED_HINTED_SKILLS, ...RETIRED_HINTED_SKILLS];
    for (const skill of tableSkills) {
      const spelled = config.split(`"${skill}"`).length - 1 + (config.split(`'${skill}'`).length - 1);
      expect(spelled, skill).toBe(retired.filter((name) => name === skill).length);
    }
  });

  it("types no list into the role tables: each entry is read off the table", () => {
    const config = source("prompt-config/config.ts").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    for (const table of [
      "ROLE_FORCE_DEFAULTS",
      "ROLE_HINT_DEFAULTS",
      "ROLE_TOOL_FORCE_DEFAULTS",
      "ROLE_TOOL_HINT_DEFAULTS",
    ]) {
      const start = config.indexOf(`export const ${table}`);
      expect(start, table).toBeGreaterThan(-1);
      const body = config.slice(start, config.indexOf("\n};", start));
      expect(body, table).toContain("AGENT_PROFILES");
      // A list whose first element is a string is a literal skill or tool list.
      expect(body, table).not.toMatch(/\[\s*["'`]/);
    }
  });

  it("leaves no tool group named by hand in the role-to-group mapping", () => {
    const policy = source("registry/provision-tool-policy.ts");
    const mapping = policy.slice(
      policy.indexOf("function defaultGroupForRole"),
      policy.indexOf("export function resolveAgentTools"),
    );
    expect(mapping).toContain("AGENT_PROFILES");
    expect(mapping).not.toMatch(/return "(main|coordinator|worker|support|engram|passthrough)"/);
  });

  it("is what the role tables read", () => {
    expect(ROLE_FORCE_DEFAULTS.main).toEqual(AGENT_PROFILES.main.forceLoadedSkills);
    expect(ROLE_FORCE_DEFAULTS.coordinator).toEqual(AGENT_PROFILES.coordinator.forceLoadedSkills);
    expect(ROLE_FORCE_DEFAULTS.sandbox).toEqual(AGENT_PROFILES.public.forceLoadedSkills);
    expect(ROLE_FORCE_DEFAULTS.engram).toEqual(AGENT_PROFILES.engram.forceLoadedSkills);
    expect(ROLE_FORCE_DEFAULTS.passthrough).toEqual(AGENT_PROFILES.passthrough.forceLoadedSkills);
    for (const kind of WORKER_KIND_IDS) {
      expect(ROLE_FORCE_DEFAULTS[kind], kind).toEqual(workerKindForceLoadedSkills(kind));
      expect(ROLE_HINT_DEFAULTS[kind], kind).toEqual(workerKindHintedSkills(kind));
    }
    expect(ROLE_FORCE_DEFAULTS.general).toEqual(AGENT_PROFILES.worker.forceLoadedSkills);
    expect(getDefaultForceLoadedSkills("an-agent-no-role-names")).toEqual(UNKEYED_FORCE_LOADED_SKILLS);
    expect(ROLE_HINT_DEFAULTS.main).toEqual(AGENT_PROFILES.main.hintedSkills);
    expect(ROLE_HINT_DEFAULTS.coordinator).toEqual(AGENT_PROFILES.coordinator.hintedSkills);
    for (const role of ["main", "coordinator", "worker"] as const) {
      expect(ROLE_TOOL_FORCE_DEFAULTS[role], role).toEqual(AGENT_PROFILES[role].forceLoadedTools);
      expect(ROLE_TOOL_HINT_DEFAULTS[role], role).toEqual(AGENT_PROFILES[role].hintedTools);
    }
    expect(ROLE_TOOL_FORCE_DEFAULTS.sandbox).toEqual(AGENT_PROFILES.public.forceLoadedTools);
  });

  it("seeds each role's default prompt config from its profile's shape", () => {
    expect(DEFAULT_CONFIGS.main).toEqual(DEFAULT_CONFIGS.worker);
    expect(DEFAULT_CONFIGS.coordinator).toEqual(DEFAULT_CONFIGS.worker);
    expect(DEFAULT_CONFIGS.engram).toEqual(DEFAULT_CONFIGS.passthrough);
    expect(DEFAULT_CONFIGS.sandbox.skills?.forceLoaded).toEqual(AGENT_PROFILES.public.forceLoadedSkills);
  });

  it("gives every profile a tool group that exists", () => {
    for (const id of AGENT_PROFILE_IDS) {
      expect(isKnownGroup(AGENT_PROFILES[id].toolGroup), id).toBe(true);
    }
  });
});
