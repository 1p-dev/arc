import { describe, expect, it } from "vitest";

import type { AgentEntry } from "@/monitors/agents";
import { canBeTeamMember } from "@/pages/teams/team-members";

const agent = (id: string, sandbox = false) => ({ id, sandbox }) as unknown as AgentEntry;

describe("the member picker", () => {
  it("offers an ordinary agent and the main agent", () => {
    expect(canBeTeamMember(agent("scout"))).toBe(true);
    expect(canBeTeamMember(agent("main"))).toBe(true);
  });

  it("leaves out a sandboxed agent", () => {
    expect(canBeTeamMember(agent("kiosk", true))).toBe(false);
  });

  it.each(["engram", "passthrough", "flowdown-compiler", "coordinator"])("leaves out the system agent %s", (id) => {
    expect(canBeTeamMember(agent(id))).toBe(false);
  });
});
