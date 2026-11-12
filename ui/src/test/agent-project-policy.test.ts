import { describe, expect, it } from "vitest";

import {
  canManageAgentProjects,
  isSystemAgent,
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

  it("takes the passthrough agent by id and any other system agent by its tag", () => {
    expect(isSystemAgent("passthrough", [])).toBe(true);
    expect(isSystemAgent("coordinator", ["System"])).toBe(true);
    expect(isSystemAgent("flowdown-compiler", [" system "])).toBe(true);
    expect(isSystemAgent("writer", ["Content"])).toBe(false);
    expect(isSystemAgent(undefined, [])).toBe(false);
  });
});
