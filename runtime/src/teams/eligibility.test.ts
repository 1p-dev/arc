import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invalidateAgentProfileFactsCache } from "../agents/agent-profiles/guess.js";
import { recordChosenAgentProfile } from "../agents/agent-profiles/store.js";
import {
  invalidateAgentLocalResourcePrincipalCache,
  readAgentJailStatus,
} from "../agents/policy/local-resource-principal.js";
import { clearRuntimeConfigSnapshot } from "../config/config.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { liveTeamAgentFacts, teamMemberAgentRefusal, type TeamAgentFacts } from "./eligibility.js";
import { registerAgentsForTeamsTest } from "./registration.test-helpers.js";

function facts(
  registered: string[],
  jailed: string[] = [],
  unknown: string[] = [],
  customerFacing: string[] = [],
): TeamAgentFacts {
  return {
    isRegistered: (agentId) => registered.includes(agentId),
    jailStatus: (agentId) =>
      jailed.includes(agentId) ? "jailed" : unknown.includes(agentId) ? "unknown" : "not_jailed",
    profile: (agentId) => (customerFacing.includes(agentId) ? "public" : "worker"),
  };
}

describe("which agents may be team members", () => {
  // Plan `harness-agents`, part 2: a harness takes part in no core team.
  it("a harness agent is refused, with where to reach it instead", () => {
    const harnessFacts: TeamAgentFacts = { ...facts(["main", "robin"]), profile: () => "harness" };
    expect(teamMemberAgentRefusal("robin", harnessFacts)).toMatchObject({
      ok: false,
      code: "team_agent_not_eligible",
      message: expect.stringContaining("teammate start"),
    });
  });

  it("a registered agent may, the main agent among them", () => {
    expect(teamMemberAgentRefusal("scout", facts(["main", "scout"]))).toBeNull();
    expect(teamMemberAgentRefusal("main", facts(["main", "scout"]))).toBeNull();
  });

  it("an agent id that is not registered is refused", () => {
    expect(teamMemberAgentRefusal("ghost", facts(["main"]))).toMatchObject({
      ok: false,
      code: "team_agent_not_registered",
    });
  });

  it.each(["engram", "passthrough", "flowdown-compiler", "coordinator"])(
    "the system agent %s is refused even though it is registered",
    (agentId) => {
      expect(teamMemberAgentRefusal(agentId, facts(["main", agentId]))).toMatchObject({
        ok: false,
        code: "team_agent_not_eligible",
      });
    },
  );

  it("a sandboxed agent is refused, and one whose jail cannot be read is refused too", () => {
    expect(teamMemberAgentRefusal("kiosk", facts(["kiosk"], ["kiosk"]))).toMatchObject({
      code: "team_agent_not_eligible",
    });
    expect(teamMemberAgentRefusal("blur", facts(["blur"], [], ["blur"]))).toMatchObject({
      code: "team_agent_not_eligible",
    });
  });

  it("an agent of the public profile is refused though it is not sandboxed, with a sentence that says it is customer-facing", () => {
    const refused = teamMemberAgentRefusal("helpdesk", facts(["helpdesk"], [], [], ["helpdesk"]));
    expect(refused).toMatchObject({ ok: false, code: "team_agent_not_eligible" });
    expect(refused?.message).toMatch(/customer-facing/);
    expect(teamMemberAgentRefusal("scout", facts(["scout", "helpdesk"], [], [], ["helpdesk"]))).toBeNull();
  });
});

describe("the live facts read the composed registration", () => {
  let directory = "";

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "player-one-teams-eligibility-"));
    setPlayerOneDbPathForTests(join(directory, "1p.db"));
  });

  afterEach(() => {
    clearRuntimeConfigSnapshot();
    vi.unstubAllEnvs();
    invalidateAgentLocalResourcePrincipalCache();
    invalidateAgentProfileFactsCache();
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    rmSync(directory, { recursive: true, force: true });
  });

  it("an agent on a connected instance may be a member; a sandboxed one may not", async () => {
    await registerAgentsForTeamsTest(directory, [
      { id: "main", default: true },
      { id: "peer-bot", runtime: { type: "a2a" } },
      { id: "kiosk", sandbox: { mode: "all" } },
    ]);
    // The fixture is what it says: the jail projection sees the sandbox.
    expect(readAgentJailStatus("kiosk")).toBe("jailed");
    const live = liveTeamAgentFacts();
    expect(teamMemberAgentRefusal("peer-bot", live)).toBeNull();
    expect(teamMemberAgentRefusal("kiosk", live)).toMatchObject({ code: "team_agent_not_eligible" });
    expect(teamMemberAgentRefusal("ghost", live)).toMatchObject({ code: "team_agent_not_registered" });
  });

  it("an agent somebody chose the public profile for may not be a member, though it is not sandboxed", async () => {
    await registerAgentsForTeamsTest(directory, [{ id: "main", default: true }, { id: "helpdesk" }, { id: "scout" }]);
    invalidateAgentProfileFactsCache();
    await recordChosenAgentProfile({ agentId: "helpdesk", profile: "public" });
    expect(readAgentJailStatus("helpdesk")).toBe("not_jailed");
    const live = liveTeamAgentFacts();
    expect(teamMemberAgentRefusal("helpdesk", live)).toMatchObject({
      code: "team_agent_not_eligible",
      message: expect.stringMatching(/customer-facing/),
    });
    expect(teamMemberAgentRefusal("scout", live)).toBeNull();
  });
});
