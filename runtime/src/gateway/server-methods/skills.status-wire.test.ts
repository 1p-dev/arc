import { describe, expect, it } from "vitest";
import { formatSkillStatusEntryForWire } from "./skills.js";

type StatusEntry = Parameters<typeof formatSkillStatusEntryForWire>[0];

function entry(overrides: Partial<StatusEntry>): StatusEntry {
  return {
    name: "example",
    description: "Example skill",
    source: "player-one-managed",
    bundled: false,
    filePath: "/state/skills/example/SKILL.md",
    baseDir: "/state/skills/example",
    skillKey: "example",
    always: false,
    disabled: false,
    blockedByAllowlist: false,
    eligible: true,
    requirements: { bins: [], env: [], config: [], os: [] },
    missing: { bins: [], env: [], config: [], os: [] },
    configChecks: [],
    install: [],
    ...overrides,
  } as StatusEntry;
}

describe("skills.status wire entries", () => {
  it("replaces project filesystem paths with logical ownership metadata", () => {
    const result = formatSkillStatusEntryForWire(
      entry({
        source: "player-one-project",
        baseDir: "/state/projects/project-a/skills/example",
        filePath: "/state/projects/project-a/skills/example/SKILL.md",
      }),
      [{ projectId: "project-a", dir: "/state/projects/project-a/skills" }],
    );

    expect(result).toMatchObject({
      name: "example",
      source: "player-one-project",
      projectId: "project-a",
      library: "skills",
    });
    expect(result).not.toHaveProperty("baseDir");
    expect(result).not.toHaveProperty("filePath");
  });

  it("names the level that owns an inherited project skill, not the project asked about", () => {
    const libraries = [
      { projectId: "acme", dir: "/state/projects/acme/skills" },
      { projectId: "europe", dir: "/state/projects/europe/skills" },
      { projectId: "g1", dir: "/state/projects/g1/skills" },
    ];
    const status = (owner: string) =>
      formatSkillStatusEntryForWire(
        entry({
          source: "player-one-project",
          baseDir: `/state/projects/${owner}/skills/example`,
          filePath: `/state/projects/${owner}/skills/example/SKILL.md`,
        }),
        libraries,
      );

    expect(status("acme")).toMatchObject({ projectId: "acme", library: "skills" });
    expect(status("g1")).toMatchObject({ projectId: "g1", library: "skills" });
    expect(status("g1")).not.toHaveProperty("baseDir");
    expect(status("elsewhere")).not.toHaveProperty("projectId");
  });

  it("preserves filesystem fields for non-project skills", () => {
    const result = formatSkillStatusEntryForWire(entry({}));

    expect(result).toMatchObject({
      baseDir: "/state/skills/example",
      filePath: "/state/skills/example/SKILL.md",
    });
  });
});
