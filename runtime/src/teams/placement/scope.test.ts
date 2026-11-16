/**
 * Who placement considers (private-repo/1p/plans/teams/PLAN.md, "Placing
 * work", the table of what a call names). Pure: the teams and the agents are
 * the fixtures.
 */
import { describe, expect, it } from "vitest";
import { LEGAL, OPS, PROJECT_AGENTS, teamOf } from "./placement.test-helpers.js";
import { findTeam, PLACEMENT_MAX_CANDIDATES, placementScope, type PlacementScopeFacts } from "./scope.js";

const DOCS = teamOf("0a1b2c3d-0000-4000-8000-00000000000c", "Docs", [{ agentId: "dot", role: "writer" }]);

function facts(extra: Partial<PlacementScopeFacts> = {}): PlacementScopeFacts {
  return {
    teams: [LEGAL, OPS, DOCS],
    callerAgentId: "main",
    projectAgents: PROJECT_AGENTS,
    choosable: (agentId) => agentId !== "jailed" && agentId !== "engram",
    ...extra,
  };
}

const ids = (answer: ReturnType<typeof placementScope>) =>
  answer.ok ? answer.scope.candidates.map((candidate) => `${candidate.agentId}@${candidate.team?.name ?? "-"}`) : [];

describe("placement considers", () => {
  it("a named team's members, by its id or by its name in any case", () => {
    for (const ref of [DOCS.id, "docs", "  DOCS "]) {
      const answer = placementScope({ team: ref }, facts());
      expect(answer).toMatchObject({ ok: true, scope: { among: "team", teams: [{ id: DOCS.id, name: "Docs" }] } });
      expect(ids(answer)).toEqual(["dot@Docs"]);
    }
    expect(findTeam([LEGAL], "legal")).toBe(LEGAL);
  });

  it("this chat's team, with each member's role, title and notes there", () => {
    const answer = placementScope({ among: "team" }, facts({ chatTeamId: LEGAL.id }));
    expect(answer.ok && answer.scope.candidates).toEqual([
      {
        agentId: "lex",
        team: { id: LEGAL.id, name: "Legal" },
        role: "reviewer",
        title: "Legal reviewer",
        summary: "Reviews contracts and NDAs.",
      },
      {
        agentId: "opal",
        team: { id: LEGAL.id, name: "Legal" },
        role: "worker",
        summary: "Files and formats documents.",
      },
    ]);
  });

  it("every team the caller is a member of", () => {
    const answer = placementScope({ among: "my_teams" }, facts());
    expect(answer).toMatchObject({ ok: true, scope: { among: "my_teams" } });
    expect(ids(answer)).toEqual(["lex@Legal", "opal@Legal", "dot@Ops"]);
  });

  it("each agent once, from the first of the caller's teams it is found in", () => {
    const deals = teamOf("0a1b2c3d-0000-4000-8000-00000000000e", "Deals", [
      { agentId: "main", role: "worker" },
      { agentId: "lex", role: "advisor" },
      { agentId: "ana", role: "specialist" },
    ]);
    const answer = placementScope({ among: "my_teams" }, facts({ teams: [LEGAL, deals] }));
    expect(ids(answer)).toEqual(["lex@Legal", "opal@Legal"]);
    expect(answer.ok && answer.scope.candidates[0]).toMatchObject({ agentId: "lex", role: "reviewer" });
    // ana is not in the project: named once, from the first team.
    expect(answer.ok && answer.scope.notInProject).toEqual([{ agentId: "ana", team: { id: LEGAL.id, name: "Legal" } }]);
  });

  it("every agent the caller can start in the project, with its roles in the project's teams", () => {
    const answer = placementScope({ among: "any" }, facts());
    expect(answer).toMatchObject({ ok: true, scope: { among: "any", teams: [], wider: [] } });
    expect(answer.ok && answer.scope.candidates).toEqual([
      { agentId: "dot", teamRoles: ["specialist in Ops", "writer in Docs"] },
      { agentId: "general" },
      { agentId: "lex", teamRoles: ["reviewer in Legal"] },
      { agentId: "opal", teamRoles: ["worker in Legal"] },
    ]);
  });

  it("with nothing named, the narrowest that exists: this chat's team, then the caller's teams, then any agent", () => {
    expect(placementScope({}, facts({ chatTeamId: DOCS.id }))).toMatchObject({ scope: { among: "team" } });
    expect(placementScope({}, facts())).toMatchObject({ scope: { among: "my_teams" } });
    expect(placementScope({}, facts({ callerAgentId: "general" }))).toMatchObject({ scope: { among: "any" } });
    // A chat team no longer in the project is not one that exists.
    expect(placementScope({}, facts({ chatTeamId: "gone" }))).toMatchObject({ scope: { among: "my_teams" } });
  });
});

describe(`placement weighs at most ${PLACEMENT_MAX_CANDIDATES}`, () => {
  it("and says how many there were when more could have been considered", () => {
    const many = new Set(Array.from({ length: 60 }, (_, index) => `agent-${String(index).padStart(2, "0")}`));
    const capped = placementScope({ among: "any" }, facts({ projectAgents: many }));
    expect(capped.ok && capped.scope.candidates).toHaveLength(PLACEMENT_MAX_CANDIDATES);
    expect(capped.ok && capped.scope.candidates[0]).toEqual({ agentId: "agent-00" });
    expect(capped).toMatchObject({ scope: { uncapped: 60 } });
    // Under the cap, nothing is said.
    expect(placementScope({ among: "any" }, facts())).not.toHaveProperty("scope.uncapped");
  });
});

describe("placement never considers", () => {
  it("the caller, a sandboxed agent or a system agent, wherever they are listed", () => {
    const withAll = teamOf("0a1b2c3d-0000-4000-8000-00000000000d", "Mixed", [
      { agentId: "main" },
      { agentId: "jailed" },
      { agentId: "engram" },
      { agentId: "lex" },
    ]);
    expect(ids(placementScope({ team: "Mixed" }, facts({ teams: [withAll] })))).toEqual(["lex@Mixed"]);
    expect(ids(placementScope({ among: "any" }, facts()))).toEqual(["dot@-", "general@-", "lex@-", "opal@-"]);
  });

  it("a member whose agent is not in the project, which it names instead", () => {
    const answer = placementScope({ team: "Legal" }, facts());
    expect(ids(answer)).not.toContain("ana@Legal");
    expect(answer.ok && answer.scope.notInProject).toEqual([{ agentId: "ana", team: { id: LEGAL.id, name: "Legal" } }]);
  });
});

describe("placement is refused, with a sentence, when", () => {
  it("team names no team in the project, pointing to arcDivision for an arc's own division", () => {
    expect(placementScope({ team: "team-ui" }, facts())).toEqual({
      ok: false,
      message:
        "There is no team \"team-ui\" in this chat's project: team takes a team's id or name from team_list. An arc's own division is arcDivision, not team. No session was created.",
    });
  });

  it("among names a scope that does not exist for this chat", () => {
    expect(placementScope({ among: "team" }, facts())).toMatchObject({
      ok: false,
      message: expect.stringMatching(/^This chat works in no team/),
    });
    expect(placementScope({ among: "my_teams" }, facts({ callerAgentId: "general" }))).toMatchObject({
      ok: false,
      message: expect.stringMatching(/^You are a member of no team in this project/),
    });
  });
});

describe("placement never widens by itself", () => {
  it("but names what is wider: the caller's teams when they hold another team, then any agent", () => {
    expect(placementScope({ among: "team" }, facts({ chatTeamId: DOCS.id }))).toMatchObject({
      scope: { wider: ["my_teams", "any"] },
    });
    // The chat's team is the caller's only team: asking for the caller's teams adds no one.
    expect(placementScope({ team: "Legal" }, facts({ teams: [LEGAL] }))).toMatchObject({ scope: { wider: ["any"] } });
    expect(placementScope({ among: "my_teams" }, facts())).toMatchObject({ scope: { wider: ["any"] } });
  });
});
