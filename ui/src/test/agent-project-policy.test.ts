import { describe, expect, it } from "vitest";

import {
  canManageAgentProjects,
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
});
