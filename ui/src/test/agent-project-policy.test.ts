import { describe, expect, it } from "vitest";

import {
  canManageAgentProjects,
  isRequiredSystemAgentId,
  isSystemAgentTag,
} from "@/lib/agent-project-policy";

describe("agent project policy", () => {
  it("recognises the reserved tag case-insensitively", () => {
    expect(isSystemAgentTag(" System ")).toBe(true);
    expect(isSystemAgentTag("system")).toBe(true);
    expect(isSystemAgentTag("Management")).toBe(false);
  });

  it("hides project management for System and passthrough agents", () => {
    expect(canManageAgentProjects("coordinator", ["System", "Management"])).toBe(false);
    expect(canManageAgentProjects("passthrough", [])).toBe(false);
    expect(canManageAgentProjects("writer", ["Content"])).toBe(true);
  });

  it("hides Projects for any agent that carries the System tag, whatever its id", () => {
    // Projects follows the tag as well as the passthrough id; the Dangerous
    // section follows the fixed ids alone (isRequiredSystemAgentId).
    expect(canManageAgentProjects("dev-fake-1", ["System"])).toBe(false);
    expect(canManageAgentProjects("dev-fake-1", ["Content"])).toBe(true);
    expect(canManageAgentProjects(undefined, [])).toBe(false);
  });

  it("takes a system agent by its id alone, as the gateway does, and never by a tag", () => {
    for (const id of ["passthrough", "coordinator", "flowdown-compiler", "engram"]) {
      expect(isRequiredSystemAgentId(id)).toBe(true);
    }
    for (const id of ["main", "general", "dev-fake-1", "writer", "Passthrough", " coordinator", ""]) {
      expect(isRequiredSystemAgentId(id)).toBe(false);
    }
    expect(isRequiredSystemAgentId(undefined)).toBe(false);
  });
});
