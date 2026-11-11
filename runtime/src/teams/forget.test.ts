import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot, type PlayerOneConfig } from "../config/config.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { clearProjectEntityPresenceChecks } from "../projects/entity-presence.js";
import { DEFAULT_PROJECT_ID, purgeAbsentProjectEntityLinks, setSystemAgentIds } from "../projects/store.js";
import { reconcileTeamsAtBoot } from "./boot.js";
import type { TeamAgentFacts } from "./eligibility.js";
import { onTeamsChanged } from "./events.js";
import { forgetAgentTeamMemberships, sweepTeamMembershipsOfUnregisteredAgents } from "./forget.js";
import { reconcileTeamProjectLinks, registerTeamProjectEntityPresenceCheck } from "./project-links.js";
import { getTeam } from "./read.js";
import type { Team, TeamAnswer } from "./types.js";
import { createTeam, type TeamWriteDeps } from "./write.js";

let directory = "";
let announced: string[][] = [];
let stopListening: () => void = () => {};
let ids = 0;

const deps: TeamWriteDeps = {
  now: () => "2026-11-11T12:00:00.000Z",
  agents: (): TeamAgentFacts => ({ isRegistered: () => true, jailStatus: () => "not_jailed" }),
  newId: () => `team-${(ids += 1)}`,
};

function team(answer: TeamAnswer): Team {
  if (!answer.ok) {
    throw new Error(`refused: ${answer.code}`);
  }
  return answer.team;
}

function members(teamId: string) {
  return team(getTeam({ id: teamId })).members.map(({ agentId, reportsTo }) => ({ agentId, reportsTo }));
}

async function legal(): Promise<Team> {
  return team(
    await createTeam(
      {
        name: "Legal",
        members: [
          { agentId: "lead" },
          { agentId: "scout", reportsTo: "lead" },
          { agentId: "nova", reportsTo: "scout" },
        ],
      },
      deps,
    ),
  );
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-teams-forget-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setSystemAgentIds([]);
  registerTeamProjectEntityPresenceCheck();
  announced = [];
  ids = 0;
  stopListening = onTeamsChanged((change) => announced.push(change.teamIds));
});

afterEach(() => {
  stopListening();
  clearProjectEntityPresenceChecks();
  clearRuntimeConfigSnapshot();
  vi.unstubAllEnvs();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("forgetAgentTeamMemberships", () => {
  it("removes the agent from every team, clears every reportsTo that named it, and announces each team once", async () => {
    const first = await legal();
    const second = team(await createTeam({ name: "Ops", members: [{ agentId: "scout" }] }, deps));
    const untouched = team(await createTeam({ name: "Quiet", members: [{ agentId: "nova" }] }, deps));
    announced = [];
    expect(await forgetAgentTeamMemberships("Scout")).toEqual({ teamIds: [first.id, second.id].toSorted() });
    expect(members(first.id)).toEqual([
      { agentId: "lead", reportsTo: null },
      { agentId: "nova", reportsTo: null },
    ]);
    expect(members(second.id)).toEqual([]);
    expect(members(untouched.id)).toEqual([{ agentId: "nova", reportsTo: null }]);
    expect(announced).toEqual([[first.id, second.id].toSorted()]);
  });

  it("is safe to repeat, on empty tables, and on an id that is not an agent id", async () => {
    expect(await forgetAgentTeamMemberships("scout")).toEqual({ teamIds: [] });
    await legal();
    await forgetAgentTeamMemberships("scout");
    announced = [];
    expect(await forgetAgentTeamMemberships("scout")).toEqual({ teamIds: [] });
    expect(await forgetAgentTeamMemberships("../etc")).toEqual({ teamIds: [] });
    expect(announced).toEqual([]);
  });
});

describe("the boot sweep removes the memberships of agents that are no longer registered", () => {
  it("removes only the unregistered, as stored, and clears what reported to them", async () => {
    const made = await legal();
    announced = [];
    const result = await sweepTeamMembershipsOfUnregisteredAgents({
      registeredAgentIds: () => ["main", "lead", "nova"],
      now: () => "2026-11-12T00:00:00.000Z",
    });
    expect(result).toEqual({ removedAgentIds: ["scout"], teamIds: [made.id], registryUnreadable: false });
    expect(members(made.id)).toEqual([
      { agentId: "lead", reportsTo: null },
      { agentId: "nova", reportsTo: null },
    ]);
    expect(announced).toEqual([[made.id]]);
  });

  it("removes nothing when the registration cannot be read", async () => {
    const made = await legal();
    const result = await sweepTeamMembershipsOfUnregisteredAgents({ registeredAgentIds: () => null, now: () => "x" });
    expect(result).toEqual({ removedAgentIds: [], teamIds: [], registryUnreadable: true });
    expect(members(made.id)).toHaveLength(3);
  });

  it("reads an empty composed registration as unreadable, never as every agent gone", async () => {
    const made = await legal();
    vi.stubEnv("PLAYER_ONE_AGENT_FILES", "off");
    setRuntimeConfigSnapshot({ agents: { list: [] } } as unknown as PlayerOneConfig);
    expect(await sweepTeamMembershipsOfUnregisteredAgents()).toMatchObject({ registryUnreadable: true });
    setRuntimeConfigSnapshot({ agents: { list: [{ id: "main" }, { id: "lead" }] } } as unknown as PlayerOneConfig);
    expect(await sweepTeamMembershipsOfUnregisteredAgents()).toMatchObject({
      removedAgentIds: ["nova", "scout"],
      registryUnreadable: false,
    });
    expect(members(made.id)).toEqual([{ agentId: "lead", reportsTo: null }]);
  });
});

describe("the teams boot step", () => {
  it("files a team in no project in the Default Project, as a restored team arrives", async () => {
    const made = await legal();
    getPlayerOneDb().prepare("DELETE FROM project_links WHERE entity_type = 'team'").run();
    const result = await reconcileTeamsAtBoot({
      sweep: () => sweepTeamMembershipsOfUnregisteredAgents({ registeredAgentIds: () => null, now: () => "x" }),
      reconcileLinks: reconcileTeamProjectLinks,
    });
    expect(result).toMatchObject({ projectLinksAdded: 1, registryUnreadable: true });
    expect(team(getTeam({ id: made.id })).projectIds).toEqual([DEFAULT_PROJECT_ID]);
  });

  it("still files unlinked teams when the sweep throws, and the throw reaches the boot", async () => {
    const reconcileLinks = vi.fn(() => 0);
    await expect(
      reconcileTeamsAtBoot({ sweep: () => Promise.reject(new Error("1p.db is locked")), reconcileLinks }),
    ).rejects.toThrow("1p.db is locked");
    expect(reconcileLinks).toHaveBeenCalledOnce();
  });

  it("a removed team's links are purged by the projects store's orphan sweep", async () => {
    const made = await legal();
    getPlayerOneDb().prepare("DELETE FROM teams WHERE id = ?").run(made.id);
    expect(purgeAbsentProjectEntityLinks()).toBe(1);
  });
});
