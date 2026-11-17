import { describe, expect, it, vi } from "vitest";

import type { GatewayClient } from "@/gateway/client";
import {
  createTeam,
  deleteTeam,
  duplicateTeam,
  getTeam,
  listTeams,
  onTeamsChanged,
  parseTeam,
  removeTeamMember,
  setTeamMember,
  TeamRefusalError,
  teamRefusalCode,
  updateTeam,
} from "@/gateway/teamsApi";

const WIRE_TEAM = {
  id: "team-1",
  name: "Research",
  summary: "Finds things out",
  description: "",
  createdAt: "2026-11-11T00:00:00.000Z",
  updatedAt: "2026-11-11T00:00:00.000Z",
  members: [
    { agentId: "lead", role: "manager", title: "Head", summary: "", description: "", position: 0, inProject: true },
    { agentId: "helper", role: "worker", title: "", summary: "", description: "", position: 1, inProject: false },
  ],
  projectIds: ["00000000-0000-0000-0000-000000000000"],
};

function gatewayAnswering(answer: { ok: boolean; payload?: unknown; error?: { code: string; message: string } }) {
  const request = vi.fn(async () => ({ type: "res" as const, id: "1", ...answer }));
  return { gateway: { request } as unknown as GatewayClient, request };
}

describe("teams calls use the contract's method names and params", () => {
  it.each([
    ["teams.list with no project", (g: GatewayClient) => listTeams(g), "teams.list", {}],
    ["teams.list in a project", (g: GatewayClient) => listTeams(g, "p1"), "teams.list", { projectId: "p1" }],
    ["teams.get", (g: GatewayClient) => getTeam(g, "team-1", "p1"), "teams.get", { id: "team-1", projectId: "p1" }],
    ["teams.create", (g: GatewayClient) => createTeam(g, { name: "Research", projectIds: ["p1"] }), "teams.create", { name: "Research", projectIds: ["p1"] }],
    [
      "teams.create with the caller's own id",
      (g: GatewayClient) => createTeam(g, { id: "0b9a3c1e-2f4d-4a5b-8c6d-7e8f9a0b1c2d", name: "Research" }),
      "teams.create",
      { id: "0b9a3c1e-2f4d-4a5b-8c6d-7e8f9a0b1c2d", name: "Research" },
    ],
    [
      "teams.duplicate, with the copy's name and the caller's own id",
      (g: GatewayClient) => duplicateTeam(g, "team-1", { id: "0b9a3c1e-2f4d-4a5b-8c6d-7e8f9a0b1c2d", name: "Research copy" }),
      "teams.duplicate",
      { teamId: "team-1", id: "0b9a3c1e-2f4d-4a5b-8c6d-7e8f9a0b1c2d", name: "Research copy" },
    ],
    ["teams.update", (g: GatewayClient) => updateTeam(g, "team-1", { summary: "New" }), "teams.update", { id: "team-1", summary: "New" }],
    ["teams.member.set", (g: GatewayClient) => setTeamMember(g, "team-1", { agentId: "a", role: "manager" }), "teams.member.set", { teamId: "team-1", agentId: "a", role: "manager" }],
    ["teams.member.remove", (g: GatewayClient) => removeTeamMember(g, "team-1", "a"), "teams.member.remove", { teamId: "team-1", agentId: "a" }],
  ] as const)("%s", async (_name, run, method, params) => {
    const { gateway, request } = gatewayAnswering({ ok: true, payload: { ok: true, teams: [WIRE_TEAM], team: WIRE_TEAM } });
    await run(gateway);
    expect(request).toHaveBeenCalledWith(method, params);
  });

  it("teams.delete", async () => {
    const { gateway, request } = gatewayAnswering({ ok: true, payload: { ok: true } });
    await deleteTeam(gateway, "team-1");
    expect(request).toHaveBeenCalledWith("teams.delete", { id: "team-1" });
  });
});

describe("a team is parsed once, at the wire", () => {
  it("keeps the fields and `inProject` only where the runtime sent it", async () => {
    const { gateway } = gatewayAnswering({ ok: true, payload: { ok: true, teams: [WIRE_TEAM] } });
    const [team] = await listTeams(gateway, "p1");
    expect(team.members.map((m) => [m.agentId, m.inProject])).toEqual([
      ["lead", true],
      ["helper", false],
    ]);
    const bare = parseTeam({ ...WIRE_TEAM, members: [{ agentId: "x" }] });
    expect(bare?.members[0]).toEqual({ agentId: "x", role: "", title: "", summary: "", description: "", position: 0 });
  });

  it("reads a member with no reporting line, even from a host that still sends one", () => {
    const parsed = parseTeam({ ...WIRE_TEAM, members: [{ agentId: "x", role: "worker", reportsTo: "lead" }] });
    expect(parsed?.members[0]).not.toHaveProperty("reportsTo");
  });

  it("drops a row with no id and a member with no agent id rather than drawing them", () => {
    expect(parseTeam({ name: "No id" })).toBeNull();
    expect(parseTeam({ id: "t", members: [{ role: "worker" }, null, "x"] })?.members).toEqual([]);
  });

  it("answers no teams for a payload without a list", async () => {
    const { gateway } = gatewayAnswering({ ok: true, payload: {} });
    expect(await listTeams(gateway)).toEqual([]);
  });
});

/**
 * The runtime answers a refusal as a SUCCESSFUL frame whose payload is
 * `{ ok: false, code, message, field? }` (`runtime/src/teams/rpc.ts`), the
 * shape `shares.*` answers in. Every call must throw it, never read it as data.
 */
describe("a refusal in a successful frame is thrown with its sentence, code and field", () => {
  const refusal = (code: string, message: string, field?: string) => ({
    ok: true,
    payload: { ok: false, code, message, ...(field ? { field } : {}) },
  });

  it.each([
    ["teams.list for an unknown project", (g: GatewayClient) => listTeams(g, "nope"), "project_not_found"],
    ["teams.get outside the project named", (g: GatewayClient) => getTeam(g, "team-1", "p2"), "team_not_in_project"],
    ["teams.create with too long a name", (g: GatewayClient) => createTeam(g, { name: "x".repeat(81) }), "team_text_invalid"],
    ["teams.update of an unknown team", (g: GatewayClient) => updateTeam(g, "team-9", { name: "x" }), "team_not_found"],
    ["teams.delete of an unknown team", (g: GatewayClient) => deleteTeam(g, "team-9"), "team_not_found"],
    ["teams.member.set naming an agent that cannot be a member", (g: GatewayClient) => setTeamMember(g, "team-1", { agentId: "ana" }), "team_agent_not_eligible"],
    ["teams.member.remove of a non-member", (g: GatewayClient) => removeTeamMember(g, "team-1", "zed"), "team_member_not_found"],
  ] as const)("%s", async (_name, run, code) => {
    const { gateway } = gatewayAnswering(refusal(code, `Refused: ${code}.`));
    const error = await run(gateway).then(() => null, (cause: unknown) => cause);
    expect(error).toBeInstanceOf(TeamRefusalError);
    expect(teamRefusalCode(error)).toBe(code);
    expect((error as Error).message).toBe(`Refused: ${code}.`);
  });

  it("carries the name field on a duplicate refused a name a team in its projects has", async () => {
    const { gateway } = gatewayAnswering(refusal("team_name_taken", "Alpha already has a team named Research copy.", "name"));
    const error = await duplicateTeam(gateway, "team-1", { name: "Research copy" }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(TeamRefusalError);
    expect(error).toMatchObject({ code: "team_name_taken", field: "name", message: "Alpha already has a team named Research copy." });
  });

  it("carries the field a text refusal names", async () => {
    const { gateway } = gatewayAnswering(refusal("team_text_invalid", "The title is too long.", "title"));
    const error = await setTeamMember(gateway, "team-1", { agentId: "ana", title: "x" }).catch((cause: unknown) => cause);
    expect((error as TeamRefusalError).field).toBe("title");
  });

  it("does not read a refused delete as done", async () => {
    const { gateway } = gatewayAnswering(refusal("team_not_found", "There is no team team-9."));
    await expect(deleteTeam(gateway, "team-9")).rejects.toThrow("There is no team team-9.");
  });

  it("does not read a refused list as no teams", async () => {
    const { gateway } = gatewayAnswering(refusal("project_not_found", "There is no project nope."));
    await expect(listTeams(gateway, "nope")).rejects.toThrow("There is no project nope.");
  });

  it("throws a failed frame with the frame's message and code", async () => {
    const { gateway } = gatewayAnswering({ ok: false, error: { code: "UNAVAILABLE", message: "The teams store is not open." } });
    const error = await getTeam(gateway, "team-9").catch((cause: unknown) => cause);
    expect((error as Error).message).toBe("The teams store is not open.");
    expect(teamRefusalCode(error)).toBe("UNAVAILABLE");
  });

  it("refuses a write that answers no team", async () => {
    const { gateway } = gatewayAnswering({ ok: true, payload: {} });
    await expect(updateTeam(gateway, "team-1", { name: "x" })).rejects.toThrow("teams.update answered without a team");
  });
});

describe("teams.changed", () => {
  it("hands the handler the named team ids, and only strings", () => {
    let listener: ((payload: unknown) => void) | undefined;
    const on = vi.fn((event: string, handler: (payload: unknown) => void) => {
      expect(event).toBe("teams.changed");
      listener = handler;
      return () => undefined;
    });
    const handler = vi.fn();
    onTeamsChanged({ on } as unknown as GatewayClient, handler);
    listener?.({ teamIds: ["t1", 2, "", "t2"] });
    listener?.(null);
    expect(handler.mock.calls).toEqual([[["t1", "t2"]], [[]]]);
  });
});
