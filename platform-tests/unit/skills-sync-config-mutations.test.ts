import { describe, expect, it } from "vitest";
import { applySkillsConfigMutations } from "../../runtime/src/agents/skills/sync.js";

// Issue #88: ensureSkillsEnabled used to read openclaw.json unlocked and write
// it back via raw writeConfigAtomic, racing agent_create and every other config
// writer during forge commits. The mutation body is now a pure function run
// inside mutateConfigFile's critical section; these tests pin its behaviour,
// including the changed:false path that maps to SKIP_WRITE (no write at all).

const noopLog = { info: () => {}, warn: () => {} };

type Skill = {
  name: string;
  tier: "core" | "deferred";
  parent?: string;
};

function skillsMap(entries: Skill[]): Map<string, any> {
  return new Map(entries.map((s) => [s.name, s]));
}

describe("applySkillsConfigMutations (#88)", () => {
  const skills = skillsMap([
    { name: "core-a", tier: "core" },
    { name: "deferred-b", tier: "deferred" },
    { name: "child-c", tier: "core", parent: "core-a" },
  ]);

  it("applies the full mutation set to an empty config and reports changed", () => {
    const config: Record<string, any> = {};
    const res = applySkillsConfigMutations(config, skills, noopLog);

    expect(res.changed).toBe(true);
    expect(res.enabledCount).toBe(2); // core-a + skill-catalogue
    expect(res.deferredCount).toBe(1); // deferred-b (child-c excluded via parent)
    expect(config.skills.limits.maxSkillsInPrompt).toBe(0);
    expect(config.plugins.slots.memory).toBe("none");
    // A missing entry already means enabled, so a core skill and the catalogue
    // get none: writing `{ enabled: true }` changed nothing but the file.
    expect(config.skills.entries["core-a"]).toBeUndefined();
    expect(config.skills.entries["skill-catalogue"]).toBeUndefined();
    expect(config.skills.entries["deferred-b"]).toEqual({ enabled: false });
    expect(config.skills.entries["clawhub"]).toEqual({ enabled: false });
    expect(config.skills.entries["child-c"]).toBeUndefined();
    expect(Array.isArray(config.skills.load.extraDirs)).toBe(true);
    expect(config.skills.load.extraDirs.length).toBe(1);
  });

  it("is idempotent: a second pass over the mutated config reports changed:false", () => {
    const config: Record<string, any> = {};
    applySkillsConfigMutations(config, skills, noopLog);
    const second = applySkillsConfigMutations(config, skills, noopLog);
    // changed:false is what maps to SKIP_WRITE -- no config write on the
    // steady-state boot path.
    expect(second.changed).toBe(false);
  });

  it("preserves unrelated config keys and other skill entries", () => {
    const config: Record<string, any> = {
      agents: { list: [{ id: "main" }] },
      skills: { entries: { "operator-added": { enabled: true } } },
    };
    applySkillsConfigMutations(config, skills, noopLog);
    expect(config.agents.list).toEqual([{ id: "main" }]);
    expect(config.skills.entries["operator-added"]).toEqual({ enabled: true });
  });

  it("removes the retired per-audience catalogues and leaves the operator's entries alone", () => {
    const config: Record<string, any> = {
      skills: {
        entries: {
          "skill-catalogue-coordinator": { enabled: true },
          "skill-catalogue-worker": { enabled: false },
          "core-a": { enabled: false },
          "deferred-b": { enabled: true },
          clawhub: { enabled: true },
        },
      },
    };
    const res = applySkillsConfigMutations(config, skills, noopLog);
    expect(res.changed).toBe(true);
    expect(config.skills.entries["skill-catalogue-coordinator"]).toBeUndefined();
    expect(config.skills.entries["skill-catalogue-worker"]).toBeUndefined();
    // Switched off, switched on, kept: an entry the config has is the
    // operator's, and this runs at every boot.
    expect(config.skills.entries["core-a"]).toEqual({ enabled: false });
    expect(config.skills.entries["deferred-b"]).toEqual({ enabled: true });
    expect(config.skills.entries["clawhub"]).toEqual({ enabled: true });
  });
});
