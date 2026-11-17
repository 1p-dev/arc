import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deleteAgentEntryFile, listAgentEntryFiles } from "../config/agent-files.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot, type PlayerOneConfig } from "../config/config.js";
import type { LogFields, TaggedLogger } from "../logging/tagged-log.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { clearProjectEntityPresenceChecks } from "../projects/entity-presence.js";
import { DEFAULT_PROJECT_ID, purgeAbsentProjectEntityLinks, setSystemAgentIds } from "../projects/store.js";
import { reconcileTeamsAtBoot } from "./boot.js";
import type { TeamAgentFacts } from "./eligibility.js";
import { onTeamsChanged } from "./events.js";
import {
  agentRegistrationRemoved,
  forgetAgentTeamMemberships,
  sweepTeamMembershipsOfUnregisteredAgents,
  type TeamMembershipSweepResult,
} from "./forget.js";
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
  agents: (): TeamAgentFacts => ({ isRegistered: () => true, jailStatus: () => "not_jailed", profile: () => "worker" }),
  newId: () => `team-${(ids += 1)}`,
};

function team(answer: TeamAnswer): Team {
  if (!answer.ok) {
    throw new Error(`refused: ${answer.code}`);
  }
  return answer.team;
}

function members(teamId: string) {
  return team(getTeam({ id: teamId })).members.map(({ agentId, role }) => ({ agentId, role }));
}

async function legal(): Promise<Team> {
  return team(
    await createTeam(
      {
        name: "Legal",
        members: [
          { agentId: "lead", role: "manager" },
          { agentId: "scout" },
          { agentId: "nova" },
        ],
      },
      deps,
    ),
  );
}

/** The state dir's agents, as the registration reads them: `<state>/agents/<id>/agent.json`. */
function stateEnv(): NodeJS.ProcessEnv {
  return { PLAYER_ONE_STATE_DIR: directory };
}

function writeAgentFile(agentId: string, body: string): void {
  mkdirSync(join(directory, "agents", agentId), { recursive: true });
  writeFileSync(join(directory, "agents", agentId, "agent.json"), body);
}

function registerAgentFiles(agentIds: string[]): void {
  for (const agentId of agentIds) {
    writeAgentFile(agentId, `${JSON.stringify({ schemaVersion: 1, agent: { id: agentId } })}\n`);
  }
}

/** The sweep over this test's state dir: the registration the files compose, and the live gone test. */
function sweepOverFiles(): Promise<TeamMembershipSweepResult> {
  return sweepTeamMembershipsOfUnregisteredAgents({
    registeredAgentIds: () => listAgentEntryFiles(stateEnv()).entries.map((entry) => entry.id),
    agentRemoved: (agentId) => agentRegistrationRemoved(agentId, stateEnv()),
    now: () => "2026-11-12T00:00:00.000Z",
  });
}

function capturingLog(): { log: TaggedLogger; lines: Array<{ level: string; fields: LogFields; msg?: string }> } {
  const lines: Array<{ level: string; fields: LogFields; msg?: string }> = [];
  const at = (level: string) => (fields: LogFields, msg?: string) => lines.push({ level, fields, msg });
  return { lines, log: { info: at("info"), warn: at("warn"), error: at("error"), infoDedup: at("info") } };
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
  it("removes the agent from every team, leaves the other members as they were, and announces each team once", async () => {
    const first = await legal();
    const second = team(await createTeam({ name: "Ops", members: [{ agentId: "scout" }] }, deps));
    const untouched = team(await createTeam({ name: "Quiet", members: [{ agentId: "nova" }] }, deps));
    announced = [];
    expect(await forgetAgentTeamMemberships("Scout")).toEqual({ teamIds: [first.id, second.id].toSorted() });
    expect(members(first.id)).toEqual([
      { agentId: "lead", role: "manager" },
      { agentId: "nova", role: "worker" },
    ]);
    expect(members(second.id)).toEqual([]);
    expect(members(untouched.id)).toEqual([{ agentId: "nova", role: "worker" }]);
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

describe("the boot sweep removes the memberships of agents that are gone, and nothing else", () => {
  it("removes only the unregistered agents that are gone, as stored", async () => {
    const made = await legal();
    announced = [];
    const result = await sweepTeamMembershipsOfUnregisteredAgents({
      registeredAgentIds: () => ["main", "lead", "nova"],
      agentRemoved: () => true,
      now: () => "2026-11-12T00:00:00.000Z",
    });
    expect(result).toEqual({ removedAgentIds: ["scout"], teamIds: [made.id], registryUnreadable: false });
    expect(members(made.id)).toEqual([
      { agentId: "lead", role: "manager" },
      { agentId: "nova", role: "worker" },
    ]);
    expect(announced).toEqual([[made.id]]);
  });

  it("keeps the memberships of an agent whose agent.json does not parse, until it is gone", async () => {
    registerAgentFiles(["main", "lead", "nova"]);
    writeAgentFile("scout", "{ this is not json");
    const made = await legal();
    // The control: the composed registration really does leave scout out.
    expect(listAgentEntryFiles(stateEnv()).entries.map((entry) => entry.id)).not.toContain("scout");
    announced = [];
    expect(await sweepOverFiles()).toEqual({ removedAgentIds: [], teamIds: [], registryUnreadable: false });
    expect(members(made.id)).toEqual([
      { agentId: "lead", role: "manager" },
      { agentId: "scout", role: "worker" },
      { agentId: "nova", role: "worker" },
    ]);
    expect(announced).toEqual([]);
  });

  it("keeps the memberships of an agent whose agent.json fails the schema", async () => {
    registerAgentFiles(["main", "lead", "nova"]);
    writeAgentFile("scout", `${JSON.stringify({ schemaVersion: 1, agent: { id: "someone-else" } })}\n`);
    const made = await legal();
    expect(await sweepOverFiles()).toMatchObject({ removedAgentIds: [] });
    expect(members(made.id)).toHaveLength(3);
  });

  it("keeps the memberships of an agent created after the registration was read", async () => {
    registerAgentFiles(["main", "lead", "nova", "scout"]);
    const made = await legal();
    // The registration as it was read a moment before scout's file was written.
    const result = await sweepTeamMembershipsOfUnregisteredAgents({
      registeredAgentIds: () => ["main", "lead", "nova"],
      agentRemoved: (agentId) => agentRegistrationRemoved(agentId, stateEnv()),
      now: () => "x",
    });
    expect(result.removedAgentIds).toEqual([]);
    expect(members(made.id)).toHaveLength(3);
  });

  it("removes the memberships of an agent deleted through its file, which leaves its tombstone", async () => {
    registerAgentFiles(["main", "lead", "nova", "scout"]);
    const made = await legal();
    deleteAgentEntryFile("scout", stateEnv());
    announced = [];
    expect(await sweepOverFiles()).toEqual({
      removedAgentIds: ["scout"],
      teamIds: [made.id],
      registryUnreadable: false,
    });
    expect(members(made.id)).toEqual([
      { agentId: "lead", role: "manager" },
      { agentId: "nova", role: "worker" },
    ]);
    expect(announced).toEqual([[made.id]]);
  });

  it("removes the memberships of an agent whose directory was removed", async () => {
    registerAgentFiles(["main", "lead", "nova", "scout"]);
    const made = await legal();
    rmSync(join(directory, "agents", "nova"), { recursive: true, force: true });
    expect(await sweepOverFiles()).toMatchObject({ removedAgentIds: ["nova"], teamIds: [made.id] });
    expect(members(made.id)).toEqual([
      { agentId: "lead", role: "manager" },
      { agentId: "scout", role: "worker" },
    ]);
  });

  it("an agent is gone only by its tombstone or its missing directory, and a key that is no agent id is gone", () => {
    registerAgentFiles(["scout"]);
    writeAgentFile("broken", "{");
    expect(agentRegistrationRemoved("scout", stateEnv())).toBe(false);
    expect(agentRegistrationRemoved("broken", stateEnv())).toBe(false);
    expect(agentRegistrationRemoved("never-here", stateEnv())).toBe(true);
    deleteAgentEntryFile("scout", stateEnv());
    expect(agentRegistrationRemoved("scout", stateEnv())).toBe(true);
    expect(agentRegistrationRemoved("../escape", stateEnv())).toBe(true);
    expect(agentRegistrationRemoved("Scout", stateEnv())).toBe(true);
  });

  it("removes nothing when the registration cannot be read", async () => {
    const made = await legal();
    const result = await sweepTeamMembershipsOfUnregisteredAgents({
      registeredAgentIds: () => null,
      agentRemoved: () => true,
      now: () => "x",
    });
    expect(result).toEqual({ removedAgentIds: [], teamIds: [], registryUnreadable: true });
    expect(members(made.id)).toHaveLength(3);
  });

  it("reads an empty composed registration as unreadable, never as every agent gone", async () => {
    const made = await legal();
    vi.stubEnv("PLAYER_ONE_AGENT_FILES", "off");
    // An empty agents dir: nova and scout have no directory, so they are gone once the registration reads.
    vi.stubEnv("PLAYER_ONE_STATE_DIR", directory);
    setRuntimeConfigSnapshot({ agents: { list: [] } } as unknown as PlayerOneConfig);
    expect(await sweepTeamMembershipsOfUnregisteredAgents()).toMatchObject({ registryUnreadable: true });
    setRuntimeConfigSnapshot({ agents: { list: [{ id: "main" }, { id: "lead" }] } } as unknown as PlayerOneConfig);
    expect(await sweepTeamMembershipsOfUnregisteredAgents()).toMatchObject({
      removedAgentIds: ["nova", "scout"],
      registryUnreadable: false,
    });
    expect(members(made.id)).toEqual([{ agentId: "lead", role: "manager" }]);
  });
});

describe("the teams boot step", () => {
  const emptySweep = async (): Promise<TeamMembershipSweepResult> => ({
    removedAgentIds: [],
    teamIds: [],
    registryUnreadable: false,
  });

  it("files a team in no project in the Default Project, as a restored team arrives", async () => {
    const made = await legal();
    getPlayerOneDb().prepare("DELETE FROM project_links WHERE entity_type = 'team'").run();
    const result = await reconcileTeamsAtBoot({
      sweep: () =>
        sweepTeamMembershipsOfUnregisteredAgents({
          registeredAgentIds: () => null,
          agentRemoved: () => true,
          now: () => "x",
        }),
      reconcileLinks: reconcileTeamProjectLinks,
      log: () => capturingLog().log,
    });
    expect(result).toMatchObject({ projectLinksAdded: 1, registryUnreadable: true });
    expect(team(getTeam({ id: made.id })).projectIds).toEqual([DEFAULT_PROJECT_ID]);
  });

  it("names the agents whose memberships it removed in its line", async () => {
    const made = await legal();
    const { log, lines } = capturingLog();
    await reconcileTeamsAtBoot({
      sweep: async () => ({ removedAgentIds: ["nova", "scout"], teamIds: [made.id], registryUnreadable: false }),
      reconcileLinks: () => 0,
      log: () => log,
    });
    expect(lines).toEqual([
      expect.objectContaining({
        level: "warn",
        fields: expect.objectContaining({ evt: "team-orphan-membership-purge", removed: 2, agents: "nova,scout" }),
      }),
    ]);
  });

  it("still files unlinked teams when the sweep throws, and the throw reaches the boot", async () => {
    const reconcileLinks = vi.fn(() => 0);
    await expect(
      reconcileTeamsAtBoot({
        sweep: () => Promise.reject(new Error("1p.db is locked")),
        reconcileLinks,
        log: () => capturingLog().log,
      }),
    ).rejects.toThrow("1p.db is locked");
    expect(reconcileLinks).toHaveBeenCalledOnce();
  });

  it("keeps the sweep's result and line when linking throws, and the throw reaches the boot", async () => {
    const { log, lines } = capturingLog();
    await expect(
      reconcileTeamsAtBoot({
        sweep: async () => ({ removedAgentIds: ["scout"], teamIds: ["t"], registryUnreadable: false }),
        reconcileLinks: () => {
          throw new Error("project_links is locked");
        },
        log: () => log,
      }),
    ).rejects.toThrow("project_links is locked");
    expect(lines.map((line) => line.fields.evt)).toEqual(["team-orphan-membership-purge"]);
  });

  it("keeps both failures when the sweep and the links both throw", async () => {
    const thrown = await reconcileTeamsAtBoot({
      sweep: () => Promise.reject(new Error("the sweep broke")),
      reconcileLinks: () => {
        throw new Error("the links broke");
      },
      log: () => capturingLog().log,
    }).catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(AggregateError);
    expect((thrown as AggregateError).errors.map((error: Error) => error.message)).toEqual([
      "the sweep broke",
      "the links broke",
    ]);
    expect(String(thrown)).toMatch(/the sweep broke.*the links broke/);
  });

  it("answers the sweep and how many teams it filed when both halves work", async () => {
    expect(
      await reconcileTeamsAtBoot({ sweep: emptySweep, reconcileLinks: () => 2, log: () => capturingLog().log }),
    ).toEqual({
      removedAgentIds: [],
      teamIds: [],
      registryUnreadable: false,
      projectLinksAdded: 2,
      reportingLinesCleared: 0,
    });
  });

  it("clears the retired reporting lines an older image or a restore left, says how many, and keeps every other field", async () => {
    const made = await legal();
    const db = getPlayerOneDb();
    db.prepare("UPDATE team_members SET reports_to = 'lead' WHERE agent_id IN ('scout', 'nova')").run();
    const before = db.prepare("SELECT agent_id, role, position, updated_at FROM team_members ORDER BY agent_id").all();
    const { log, lines } = capturingLog();
    const result = await reconcileTeamsAtBoot({ sweep: emptySweep, reconcileLinks: () => 0, log: () => log });
    expect(result.reportingLinesCleared).toBe(2);
    expect(lines).toEqual([
      expect.objectContaining({ level: "info", fields: { evt: "team-reporting-lines-cleared", cleared: 2 } }),
    ]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM team_members WHERE reports_to IS NOT NULL").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT agent_id, role, position, updated_at FROM team_members ORDER BY agent_id").all()).toEqual(
      before,
    );
    expect(members(made.id)).toHaveLength(3);
    const again = await reconcileTeamsAtBoot({ sweep: emptySweep, reconcileLinks: () => 0, log: () => log });
    expect(again.reportingLinesCleared).toBe(0);
  });

  it("still sweeps and files teams when clearing the lines throws, and the throw reaches the boot", async () => {
    const reconcileLinks = vi.fn(() => 0);
    const sweep = vi.fn(emptySweep);
    await expect(
      reconcileTeamsAtBoot({
        clearLines: () => Promise.reject(new Error("team_members is locked")),
        sweep,
        reconcileLinks,
        log: () => capturingLog().log,
      }),
    ).rejects.toThrow("team_members is locked");
    expect(sweep).toHaveBeenCalledOnce();
    expect(reconcileLinks).toHaveBeenCalledOnce();
  });

  it("a removed team's links are purged by the projects store's orphan sweep", async () => {
    const made = await legal();
    getPlayerOneDb().prepare("DELETE FROM teams WHERE id = ?").run(made.id);
    expect(purgeAbsentProjectEntityLinks()).toBe(1);
  });
});
