import { describe, expect, it, vi } from "vitest";

import type { GatewayClient } from "@/gateway/client";
import {
  createTeam,
  deleteTeam,
  getTeam,
  listTeams,
  onTeamsChanged,
  parseTeam,
  removeTeamMember,
  setTeamMember,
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
    { agentId: "lead", role: "manager", title: "Head", summary: "", description: "", reportsTo: null, position: 0, inProject: true },
    { agentId: "helper", role: "worker", title: "", summary: "", description: "", reportsTo: "lead", position: 1, inProject: false },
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
    ["teams.update", (g: GatewayClient) => updateTeam(g, "team-1", { summary: "New" }), "teams.update", { id: "team-1", summary: "New" }],
    ["teams.member.set", (g: GatewayClient) => setTeamMember(g, "team-1", { agentId: "a", reportsTo: null }), "teams.member.set", { teamId: "team-1", agentId: "a", reportsTo: null }],
    ["teams.member.remove", (g: GatewayClient) => removeTeamMember(g, "team-1", "a"), "teams.member.remove", { teamId: "team-1", agentId: "a" }],
  ] as const)("%s", async (_name, run, method, params) => {
    const { gateway, request } = gatewayAnswering({ ok: true, payload: { teams: [WIRE_TEAM], team: WIRE_TEAM } });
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
    const { gateway } = gatewayAnswering({ ok: true, payload: { teams: [WIRE_TEAM] } });
    const [team] = await listTeams(gateway, "p1");
    expect(team.members.map((m) => [m.agentId, m.reportsTo, m.inProject])).toEqual([
      ["lead", null, true],
      ["helper", "lead", false],
    ]);
    const bare = parseTeam({ ...WIRE_TEAM, members: [{ agentId: "x" }] });
    expect(bare?.members[0]).toEqual({ agentId: "x", role: "", title: "", summary: "", description: "", reportsTo: null, position: 0 });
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

describe("a refusal reaches the page in the runtime's own words", () => {
  it("throws the payload's message", async () => {
    const { gateway } = gatewayAnswering({
      ok: false,
      payload: { error: "reports_to_loop", message: "Ana cannot report to Bo: Bo already reports to Ana." },
    });
    await expect(setTeamMember(gateway, "team-1", { agentId: "ana", reportsTo: "bo" })).rejects.toThrow(
      "Ana cannot report to Bo: Bo already reports to Ana.",
    );
  });

  it("falls back to the frame's error message", async () => {
    const { gateway } = gatewayAnswering({ ok: false, error: { code: "INVALID_REQUEST", message: "No team team-9." } });
    await expect(getTeam(gateway, "team-9")).rejects.toThrow("No team team-9.");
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
