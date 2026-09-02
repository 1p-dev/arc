/**
 * The column on the right of a skill row says where the skill came from. It
 * used to carry the store's own words -- "Installed" and "Workspace" -- which
 * answer neither "installed where" nor "whose workspace". Each label now says
 * what it means without anything else on the page to explain it.
 */
import { describe, expect, it } from "vitest";

import { sourceLabel } from "@/pages/Skills";
import type { SkillEntry } from "@/monitors/skills";

function skill(source: string, bundled = false): SkillEntry {
  return {
    name: "example",
    description: "",
    source,
    bundled,
    skillKey: "example",
    always: false,
    disabled: false,
    blockedByAllowlist: false,
    eligible: true,
    requirements: { bins: [], env: [], config: [], os: [] },
    missing: { bins: [], env: [], config: [], os: [] },
    install: [],
  };
}

describe("skill source labels", () => {
  it("says whose workspace a workspace skill belongs to", () => {
    expect(sourceLabel(skill("workspace"))).toBe("One agent's own");
  });

  it("says where an added skill was added", () => {
    expect(sourceLabel(skill("managed"))).toBe("Added here");
  });

  it("leaves a shipped skill as built-in", () => {
    expect(sourceLabel(skill("bundled", true))).toBe("Built-in");
  });

  it("uses none of the store's own words", () => {
    const labels = [skill("workspace"), skill("managed"), skill("bundled", true)].map(sourceLabel);
    expect(labels).not.toContain("Workspace");
    expect(labels).not.toContain("Installed");
  });
});
