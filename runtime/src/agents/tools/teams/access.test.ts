import { describe, expect, it } from "vitest";
import type { TeamMember } from "../../../teams/types.js";
import { TEAM_MANAGER_ROLE, teamChangeRefusal, teamLifecycleRefusal } from "./access.js";

function member(agentId: string, role: string): TeamMember {
  return { agentId, role, title: "", summary: "", description: "", reportsTo: null, position: 0 };
}

const LEGAL = { name: "Legal", members: [member("lead", "manager"), member("scout", "worker")] };
const MAIN = { agentKey: "main", isMain: true };

describe("who may change a team", () => {
  it("the main agent changes any team, member or not, and creates and deletes", () => {
    expect(teamChangeRefusal(MAIN, LEGAL)).toBeNull();
    expect(teamChangeRefusal(MAIN, { name: "Empty", members: [] })).toBeNull();
    expect(teamLifecycleRefusal("create", MAIN)).toBeNull();
    expect(teamLifecycleRefusal("delete", MAIN)).toBeNull();
  });

  it("the main agent may be a member with any role and still changes the team", () => {
    expect(teamChangeRefusal(MAIN, { name: "Legal", members: [member("main", "worker")] })).toBeNull();
  });

  it("a member whose role is manager changes its own team", () => {
    expect(TEAM_MANAGER_ROLE).toBe("manager");
    expect(teamChangeRefusal({ agentKey: "lead", isMain: false }, LEGAL)).toBeNull();
  });

  it("a manager neither creates nor deletes, and is told who can", () => {
    const lead = { agentKey: "lead", isMain: false };
    expect(teamLifecycleRefusal("create", lead)).toMatch(/^Only the main agent can create a team\./);
    expect(teamLifecycleRefusal("delete", lead)).toMatch(/^Only the main agent can delete a team; a team's manager/);
  });

  it("a member with another role is told its role and who can", () => {
    expect(teamChangeRefusal({ agentKey: "scout", isMain: false }, LEGAL)).toBe(
      "Your role in team Legal is worker, not manager, so you cannot change the team. Only the main agent and this team's manager (lead) can change it. Ask one of them, or the operator on the Teams page.",
    );
  });

  it("an agent that is not a member, a manager elsewhere included, is told it is not one", () => {
    expect(teamChangeRefusal({ agentKey: "pip", isMain: false }, LEGAL)).toMatch(/^You are not a member of team Legal/);
  });

  it("the role is compared whatever its case and surrounding space: Manager and MANAGER are manager", () => {
    for (const role of ["Manager", "MANAGER", " manager "]) {
      expect(
        teamChangeRefusal({ agentKey: "pip", isMain: false }, { name: "T", members: [member("pip", role)] }),
      ).toBeNull();
    }
  });

  it("another word is not manager: managers and lead are not", () => {
    for (const role of ["managers", "lead"]) {
      expect(
        teamChangeRefusal({ agentKey: "pip", isMain: false }, { name: "T", members: [member("pip", role)] }),
      ).toContain(`is ${role}, not manager`);
    }
  });

  it("names every manager, and says when there is none", () => {
    const two = { name: "T", members: [member("a", "manager"), member("b", "manager"), member("c", "worker")] };
    expect(teamChangeRefusal({ agentKey: "c", isMain: false }, two)).toContain("this team's manager (a, b)");
    const none = { name: "T", members: [member("c", "worker")] };
    expect(teamChangeRefusal({ agentKey: "c", isMain: false }, none)).toContain(
      "Only the main agent can change it, since it has no member whose role is manager.",
    );
  });

  it("a caller with no agent id is no member", () => {
    expect(teamChangeRefusal({ agentKey: "", isMain: false }, LEGAL)).toMatch(/^You are not a member/);
  });
});
